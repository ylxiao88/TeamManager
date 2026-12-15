use crate::{
    diagnostics,
    error::{IpcError, IpcResult},
    state::AppState,
};
use serde::{Deserialize, Serialize};
use std::{net::IpAddr, time::Duration};
use tauri::State;

#[derive(Deserialize)]
struct RawInterface {
    interface_index: u32,
    interface_name: String,
    address: String,
    address_state: String,
    skip_as_source: bool,
    #[serde(default)]
    operational_status: String,
}
#[derive(Deserialize)]
struct RawSnapshot {
    interfaces: Vec<RawInterface>,
    ipv6_default_route: Option<bool>,
    inspection_error: Option<String>,
}

#[derive(Serialize)]
pub struct InterfaceDto {
    interface_name: String,
    address: String,
    address_kind: &'static str,
    operational_status: String,
    preferred: bool,
    eligible: bool,
    reason: &'static str,
}

#[derive(Serialize)]
pub struct NetworkDiagnosticsDto {
    endpoint_started: bool,
    address_ready: bool,
    connected_peer_count: usize,
    reachability: &'static str,
    candidate_addresses: Vec<String>,
    last_stage: String,
    last_error: Option<String>,
    interfaces: Vec<InterfaceDto>,
    ipv6_default_route: Option<bool>,
    inspection_error: Option<String>,
    checked_at_ms: i64,
    log_directory: String,
    logging_error: Option<String>,
}

fn address_kind(value: &str) -> &'static str {
    // Windows link-local addresses may include a numeric scope suffix.
    let address = value.split('%').next().unwrap_or(value);
    match address.parse::<IpAddr>() {
        Ok(IpAddr::V4(_)) => "ipv4",
        Ok(IpAddr::V6(ip)) if ip.is_loopback() => "loopback",
        Ok(IpAddr::V6(ip)) if ip.segments()[0] & 0xfe00 == 0xfc00 => "ula",
        Ok(IpAddr::V6(ip)) if ip.segments()[0] & 0xffc0 == 0xfe80 => "link_local",
        Ok(IpAddr::V6(ip)) if ip.segments()[0] & 0xe000 == 0x2000 => "global",
        _ => "other",
    }
}
fn interface(raw: RawInterface) -> InterfaceDto {
    let kind = address_kind(&raw.address);
    let preferred = raw.address_state.eq_ignore_ascii_case("preferred");
    let usable = kind == "global" || (kind == "ipv4" && raw.address.parse::<IpAddr>()
        .is_ok_and(|ip| tm_workgroup::NetworkConfig::default().accepts_address((ip, 47840).into())));
    let reason = if !usable {
        match kind {
            "ula" => "本地私有 IPv6，当前公网直连方案不使用",
            "link_local" => "链路本地 IPv6，只能用于同一链路",
            "loopback" => "回环地址，仅供本机测试",
            "ipv4" => "此 IPv4 地址不适合直连",
            _ => "不属于当前支持的全局 IPv6 地址范围",
        }
    } else if !preferred {
        "地址尚未就绪或已弃用"
    } else if raw.skip_as_source {
        "此地址被系统标为不用于源地址"
    } else if !raw.operational_status.is_empty()
        && !raw.operational_status.eq_ignore_ascii_case("up")
    {
        "网卡当前未启用连接"
    } else {
        "发现直连候选；需端点识别和对端握手验证"
    };
    let eligible = usable
        && preferred
        && !raw.skip_as_source
        && (raw.operational_status.is_empty() || raw.operational_status.eq_ignore_ascii_case("up"));
    // No raw interface alias, shell output or arbitrary error text is persisted.
    let log_address = raw.address.split('%').next().unwrap_or(&raw.address);
    tracing::info!(target: "tm_desktop::diagnostics", event = "interface_address", interface_index = raw.interface_index, address = log_address, reason = reason, accepted = eligible);
    InterfaceDto {
        interface_name: raw.interface_name,
        address: raw.address,
        address_kind: kind,
        operational_status: raw.operational_status,
        preferred,
        eligible,
        reason,
    }
}

#[cfg(windows)]
async fn inspect() -> Result<RawSnapshot, &'static str> {
    use std::os::windows::process::CommandExt;
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$items = @(); $route = $null; $issue = $null; $adapters = @{}
try { Get-NetAdapter -IncludeHidden | ForEach-Object { $adapters["$($_.ifIndex)"] = $_.Status.ToString() } }
catch { $issue = '无法确认网卡连接状态，请检查系统网络诊断权限' }
try { $items = @(Get-NetIPAddress | Select-Object -First 128 | ForEach-Object {
    @{interface_index=[uint32]$_.InterfaceIndex; interface_name=$_.InterfaceAlias; address=$_.IPAddress;
      address_state=$_.AddressState.ToString(); skip_as_source=[bool]$_.SkipAsSource; operational_status=[string]$adapters["$($_.InterfaceIndex)"]}
}) } catch { $issue = '无法读取本机网卡地址，请检查系统网络诊断权限' }
try { $route = @(Get-NetRoute -AddressFamily IPv6 -ErrorAction Stop | Where-Object { $_.DestinationPrefix -eq '::/0' }).Count -gt 0 }
catch { $issue = '无法确认 IPv6 默认路由，请检查系统网络诊断权限' }
@{interfaces=@($items); ipv6_default_route=$route; inspection_error=$issue} | ConvertTo-Json -Depth 4 -Compress
"#;
    let mut command = tokio::process::Command::new("powershell.exe");
    command
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            SCRIPT,
        ])
        .kill_on_drop(true);
    command.as_std_mut().creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = tokio::time::timeout(Duration::from_secs(8), command.output())
        .await
        .map_err(|_| "网卡诊断超时，请稍后刷新")?
        .map_err(|_| "无法启动本机网络诊断")?;
    if !output.status.success() {
        return Err("系统网络诊断未成功执行");
    }
    if output.stdout.len() > 256 * 1024 {
        return Err("本机网络诊断结果过大");
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "无法解析系统网络诊断结果")
}
#[cfg(not(windows))]
async fn inspect() -> Result<RawSnapshot, &'static str> {
    Err("当前系统暂不支持网卡诊断")
}

#[tauri::command]
pub async fn get_network_diagnostics(
    state: State<'_, AppState>,
) -> IpcResult<NetworkDiagnosticsDto> {
    let began = std::time::Instant::now();
    tracing::info!(target: "tm_desktop::diagnostics", event = "network_inspection_started");
    let (interfaces, route, inspection_error) = match inspect().await {
        Ok(snapshot) => (
            snapshot
                .interfaces
                .into_iter()
                .take(128)
                .map(interface)
                .collect(),
            snapshot.ipv6_default_route,
            snapshot.inspection_error,
        ),
        Err(reason) => {
            tracing::warn!(target: "tm_desktop::diagnostics", event = "network_inspection_failed", error_code = "system_inspection_failed");
            (vec![], None, Some(reason.into()))
        }
    };
    let status = state.workgroup.status().map_err(IpcError::from)?;
    let connected = status.connected_peers.len();
    tracing::info!(target: "tm_desktop::diagnostics", event = "network_inspection_complete", elapsed_ms = began.elapsed().as_millis() as u64,
        endpoint_started = status.endpoint_started, address_ready = status.address_ready, connected_count = connected);
    if let Some(route) = route {
        tracing::info!(target: "tm_desktop::diagnostics", event = "ipv6_route", ipv6_default_route = route);
    }
    Ok(NetworkDiagnosticsDto {
        endpoint_started: status.endpoint_started,
        address_ready: status.address_ready,
        connected_peer_count: connected,
        reachability: if connected > 0 {
            "peer_verified"
        } else {
            "unverified"
        },
        candidate_addresses: status
            .candidate_addresses
            .iter()
            .map(ToString::to_string)
            .collect(),
        last_stage: status.last_stage.to_string(),
        last_error: status.last_error,
        interfaces,
        ipv6_default_route: route,
        inspection_error,
        checked_at_ms: (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64,
        log_directory: diagnostics::directory(&state.db_path).display().to_string(),
        logging_error: diagnostics::logging_error(),
    })
}

#[tauri::command]
pub fn open_log_directory(state: State<'_, AppState>) -> IpcResult<()> {
    let dir = diagnostics::directory(&state.db_path);
    std::fs::create_dir_all(&dir)
        .map_err(|_| IpcError::new("log_directory", "无法创建日志目录", true))?;
    #[cfg(windows)]
    std::process::Command::new("explorer.exe")
        .arg(&dir)
        .spawn()
        .map_err(|_| {
            IpcError::new(
                "log_directory",
                "无法打开日志目录，请复制路径后手动打开",
                true,
            )
        })?;
    #[cfg(not(windows))]
    return Err(IpcError::new(
        "log_directory",
        "请复制路径手动打开日志目录",
        false,
    ));
    #[cfg(windows)]
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ula_link_local_or_route_presence_do_not_mean_global_ipv6() {
        assert_eq!(address_kind("fd62:388d:fc72:4e00::1"), "ula");
        assert_eq!(address_kind("fe80::1%14"), "link_local");
        assert_eq!(address_kind("::1"), "loopback");
        assert_eq!(address_kind("2001:db8::1"), "global");
        let raw = |address: &str, state: &str| RawInterface {
            interface_index: 14,
            interface_name: "WLAN".into(),
            address: address.into(),
            address_state: state.into(),
            skip_as_source: false,
            operational_status: "Up".into(),
        };
        assert!(interface(raw("192.168.1.2", "Preferred")).eligible);
        assert!(!interface(raw("fd62::1", "Preferred")).eligible);
        assert!(!interface(raw("2001:db8::1", "Deprecated")).eligible);
        assert!(interface(raw("2001:db8::1", "Preferred")).eligible);
    }
}
