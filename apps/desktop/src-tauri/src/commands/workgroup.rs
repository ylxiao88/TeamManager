use crate::{
    error::{IpcError, IpcResult},
    state::AppState,
};
use serde::Serialize;
use tauri::State;
use tm_core::device::DeviceId;

#[derive(Serialize)]
pub struct WorkgroupDeviceDto {
    device_id: String,
    member_id: String,
    display_name: String,
    role: &'static str,
    revoked: bool,
    connected: bool,
    address: Option<String>,
    software_version: Option<String>,
    data_version: Option<String>,
    operating_system: Option<String>,
}

#[derive(Serialize)]
pub struct WorkgroupStatusDto {
    configured: bool,
    group_id: Option<String>,
    name: Option<String>,
    role: Option<&'static str>,
    running: bool,
    port: u16,
    local_member_id: Option<String>,
    local_operating_system: Option<String>,
    addresses: Vec<String>,
    devices: Vec<WorkgroupDeviceDto>,
    last_error: Option<String>,
    revision: Option<u64>,
    expires_at_ms: Option<i64>,
    authorization_does_not_expire: bool,
    quarantined: bool,
    endpoint_started: bool,
    address_ready: bool,
    connected_peer_count: usize,
    last_stage: String,
    candidate_addresses: Vec<String>,
}

fn status(state: &AppState) -> IpcResult<WorkgroupStatusDto> {
    let s = state.workgroup.status().map_err(IpcError::from)?;
    let addresses = s
        .members
        .iter()
        .find(|m| m.device_id == state.device_id)
        .map(|m| m.addresses.iter().map(ToString::to_string).collect())
        .unwrap_or_default();
    Ok(WorkgroupStatusDto {
        configured: s.configured,
        group_id: s.group_id,
        name: s.name,
        role: s
            .configured
            .then_some(if s.is_admin { "admin" } else { "member" }),
        running: s.running,
        port: s.port,
        local_member_id: s.local_member_id.map(|id| id.to_string()),
        local_operating_system: s.local_versions.operating_system.clone(),
        addresses,
        devices: s
            .members
            .into_iter()
            .map(|m| {
                let versions = if m.device_id == state.device_id {
                    Some(&s.local_versions)
                } else {
                    s.peer_versions.get(&m.device_id)
                };
                WorkgroupDeviceDto {
                    device_id: m.device_id.to_string(),
                    member_id: m.member_id.to_string(),
                    display_name: m.name,
                    role: if Some(m.device_id) == s.admin {
                        "admin"
                    } else {
                        "member"
                    },
                    revoked: m.revoked,
                    connected: s.connected_peers.contains(&m.device_id),
                    address: m.addresses.first().map(ToString::to_string),
                    software_version: versions.and_then(|v| v.software.clone()),
                    data_version: versions.and_then(|v| v.data.clone()),
                    operating_system: versions.and_then(|v| v.operating_system.clone()),
                }
            })
            .collect(),
        last_error: if s.quarantined {
            Some("备份恢复后的工作组已隔离，需要安全恢复授权；本地项目仍可使用".into())
        } else {
            s.last_error
        },
        revision: s.configured.then_some(s.revision),
        expires_at_ms: s.valid_until_ms,
        authorization_does_not_expire: s.authorization_does_not_expire,
        quarantined: s.quarantined,
        endpoint_started: s.endpoint_started,
        address_ready: s.address_ready,
        connected_peer_count: s.connected_peers.len(),
        last_stage: s.last_stage.to_string(),
        candidate_addresses: s
            .candidate_addresses
            .iter()
            .map(ToString::to_string)
            .collect(),
    })
}

fn effective_display_name(name: Option<String>) -> String {
    name.filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| std::env::var("COMPUTERNAME").unwrap_or_else(|_| "本机".into()))
}

#[derive(Serialize)]
pub struct InvitationDto {
    name: String,
    key: String,
}

#[tauri::command]
pub fn get_workgroup_status(state: State<'_, AppState>) -> IpcResult<WorkgroupStatusDto> {
    status(&state)
}

#[tauri::command]
pub async fn create_workgroup(
    state: State<'_, AppState>,
    name: String,
    display_name: Option<String>,
    port: Option<u16>,
) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    let mut legacy = state.network.lock().await;
    state.ensure_legacy_mode()?;
    legacy.shutdown().await;
    state
        .workgroup
        .set_port(port.unwrap_or(47840))
        .await
        .map_err(IpcError::from)?;
    state
        .workgroup
        .create(name, effective_display_name(display_name))
        .await
        .map_err(IpcError::from)?;
    state.workgroup.start().await.map_err(IpcError::from)?;
    status(&state)
}

#[tauri::command]
pub async fn join_workgroup(
    state: State<'_, AppState>,
    name: Option<String>,
    key: String,
    display_name: Option<String>,
    port: Option<u16>,
) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    let mut legacy = state.network.lock().await;
    state.ensure_legacy_mode()?;
    legacy.shutdown().await;
    state
        .workgroup
        .set_port(port.unwrap_or(47840))
        .await
        .map_err(IpcError::from)?;
    state
        .workgroup
        .join_with_invitation(name, effective_display_name(display_name), key)
        .await
        .map_err(invitation_error)?;
    status(&state)
}

#[tauri::command]
pub async fn get_workgroup_invitation(state: State<'_, AppState>) -> IpcResult<InvitationDto> {
    let _permit = state.nas.member_permit().await?;
    let key = state.workgroup.invitation().await.map_err(IpcError::from)?;
    Ok(InvitationDto {
        name: state
            .workgroup
            .status()
            .map_err(IpcError::from)?
            .name
            .unwrap_or_default(),
        key,
    })
}

#[tauri::command]
pub async fn rotate_workgroup_key(state: State<'_, AppState>) -> IpcResult<InvitationDto> {
    let _permit = state.nas.member_permit().await?;
    let key = state.workgroup.rotate().await.map_err(IpcError::from)?;
    Ok(InvitationDto {
        name: state
            .workgroup
            .status()
            .map_err(IpcError::from)?
            .name
            .unwrap_or_default(),
        key,
    })
}

#[tauri::command]
pub async fn revoke_workgroup_device(
    state: State<'_, AppState>,
    device_id: String,
) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    state
        .workgroup
        .revoke(DeviceId::parse(&device_id).map_err(IpcError::from)?)
        .await
        .map_err(IpcError::from)?;
    status(&state)
}

#[tauri::command]
pub async fn start_workgroup(state: State<'_, AppState>) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    if !state.workgroup.has_group() {
        return Err(IpcError::new("no_workgroup", "请先创建或加入工作组", false));
    }
    state.workgroup.start().await.map_err(IpcError::from)?;
    status(&state)
}

#[tauri::command]
pub async fn stop_workgroup(state: State<'_, AppState>) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    state.workgroup.stop().await.map_err(IpcError::from)?;
    status(&state)
}

#[tauri::command]
pub async fn refresh_workgroup_entry(
    state: State<'_, AppState>,
    name: Option<String>,
    key: String,
) -> IpcResult<WorkgroupStatusDto> {
    let _permit = state.nas.member_permit().await?;
    let name = match name {
        Some(name) => name,
        None => state
            .workgroup
            .status()
            .map_err(IpcError::from)?
            .name
            .ok_or_else(|| IpcError::new("no_workgroup", "请先加入工作组", false))?,
    };
    state
        .workgroup
        .refresh_entry(name, key)
        .await
        .map_err(invitation_error)?;
    status(&state)
}

fn invitation_error(error: tm_workgroup::WorkgroupError) -> IpcError {
    if matches!(error, tm_workgroup::WorkgroupError::Timeout) {
        IpcError::new("workgroup_timeout", "连接管理员超时。请在管理员在线且 UDP 端口可达时重试邀请验证。", true)
    } else {
        error.into()
    }
}
