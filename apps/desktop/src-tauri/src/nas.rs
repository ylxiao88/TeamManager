use crate::{
    WorkspaceWindowState,
    error::{IpcError, IpcResult},
    ota_package,
    state::AppState,
};
use reqwest::{Certificate, Client, RequestBuilder, StatusCode, Url, header};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Read, Write},
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak, atomic::{AtomicU8, Ordering}},
    time::Duration,
};
use tauri::{AppHandle, Manager, State};
use tm_core::{clock::Clock, device::DeviceId};
use tm_workgroup::nas_tunnel::{self, Forward};
use tokio::sync::Notify;
use tokio_util::io::ReaderStream;
use zeroize::Zeroizing;

const BACKUP_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const RETRY_INTERVAL: Duration = Duration::from_secs(5 * 60);
const TUNNEL_CHECK_INTERVAL: Duration = Duration::from_secs(5);
const MAX_BACKUP: u64 = 1024 * 1024 * 1024;
const MAX_CA_FILE: usize = 64 * 1024;
const MAX_TUNNEL_ADDRESSES: usize = 8;

fn error(message: impl Into<String>, retryable: bool) -> IpcError {
    IpcError::new("nas", message, retryable)
}

#[derive(Serialize, Deserialize)]
struct Settings {
    endpoint: String,
    username: String,
    password: Zeroizing<String>,
    group_id: String,
    backup: bool,
    #[serde(default)]
    workspace_sync: bool,
    #[serde(default)]
    ca_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tunnel: Option<TunnelSettings>,
}

#[derive(Serialize, Deserialize)]
struct TunnelSettings {
    device_id: DeviceId,
    addresses: Vec<SocketAddr>,
}

impl Settings {
    fn tunnel_device(&self) -> Option<DeviceId> {
        self.tunnel.as_ref().map(|tunnel| tunnel.device_id)
    }

    fn validate_target(&self) -> IpcResult<Url> {
        let base = endpoint(&self.endpoint)?;
        if let Some(tunnel) = &self.tunnel {
            validate_tunnel(tunnel)?;
            if base.scheme() != "https" || base.host_str() != Some("127.0.0.1") {
                return Err(error("QUIC 隧道的服务地址须为 https://127.0.0.1", false));
            }
            if self.ca_sha256.is_none() {
                return Err(error("请导入 NAS 的可信私有 CA 公共证书", false));
            }
        }
        Ok(base)
    }
}

#[derive(Default)]
struct Runtime {
    recovered_during_sync: bool,
    retry_at: Option<i64>,
    sync_at: Option<i64>,
    sync_error: Option<String>,
    stored: std::collections::BTreeMap<String, i64>,
    sync_running: bool,
    published: Option<(u64,u64)>,
    admin_page: Vec<String>,
    settings_revision: u64,
    settings: Option<Arc<Settings>>,
    settings_error: Option<&'static str>,
    backup_error: Option<String>,
    backup_pause: Option<BackupPause>,
    running: bool,
    uploaded_at_ms: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    group_id: String,
    endpoint: String,
    username: String,
    device_id: DeviceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tunnel_device: Option<DeviceId>,
    uploaded_at_ms: Option<i64>,
    #[serde(default)]
    backup_pause: Option<BackupPause>,
}

#[derive(Clone, Serialize, Deserialize)]
struct BackupPause {
    message: String,
    retry_at_ms: Option<i64>,
}

impl BackupPause {
    fn from_failure(failure: &IpcError, now: i64) -> Option<Self> {
        if failure.code == "nas_storage_full" || !failure.retryable {
            return Some(Self {
                message: failure.message.clone(),
                retry_at_ms: (failure.code == "nas_storage_full")
                    .then_some(now + BACKUP_INTERVAL_MS),
            });
        }
        None
    }

    fn blocks(&self, now: i64) -> bool {
        self.retry_at_ms.is_none_or(|retry_at| retry_at > now)
    }
}

#[derive(Serialize)]
pub(crate) struct NasStatus {
    retry_at: Option<i64>,
    paused: bool,
    nas_paused: bool,
    sync_running: bool,
    device_auth: bool,
    probe_result: Option<ProbeResult>,
    device_id: DeviceId,
    settings_revision: u64,
    endpoint: Option<String>,
    username: Option<String>,
    updates_enabled: bool,
    workspace_sync: bool,
    sync_at: Option<i64>,
    sync_error: Option<String>,
    backup_enabled: bool,
    can_backup: bool,
    backup_running: bool,
    uploaded_at_ms: Option<i64>,
    settings_error: Option<&'static str>,
    backup_error: Option<String>,
    backup_paused: bool,
    retry_at_ms: Option<i64>,
    private_ca: bool,
    tunnel_device_id: Option<DeviceId>,
    transport_path: Option<String>,
    tunnel_addresses: Vec<SocketAddr>,
}

// Session-only switches. Keep a pre-existing NAS-only pause across "pause all".
const PAUSE_NAS: u8 = 1;
const PAUSE_ALL: u8 = 2;
const RESTART_GROUP: u8 = 4;

#[derive(Serialize)]
struct ProbeResult {
    updates: String,
    backup: String,
    warning: bool,
}

pub(crate) struct Nas {
    paused: AtomicU8,
    network: Arc<tokio::sync::RwLock<()>>,
    resume: Notify,
    edited: Notify,
    root: PathBuf,
    device: DeviceId,
    persistent: bool,
    operation: tokio::sync::Mutex<()>,
    forward: tokio::sync::Mutex<Option<ActiveTunnel>>,
    wake: Notify,
    runtime: Mutex<Runtime>,
}

struct ActiveTunnel {
    settings: Weak<Settings>,
    forward: Arc<Forward>,
}

pub(crate) struct Connection {
    client: Client,
    base: Url,
    settings: Arc<Settings>,
    signer: Option<Arc<tm_identity::device_key::DeviceKey>>,
    beta_signer: Option<Arc<tm_identity::device_key::DeviceKey>>,
    _forward: Option<Arc<Forward>>,
    _network: tokio::sync::OwnedRwLockReadGuard<()>,
}

fn allows_http_for_testing() -> bool {
    cfg!(test)
        || cfg!(feature = "acceptance") && std::env::args_os().any(|arg| arg == "--acceptance")
}

fn loopback(address: &Url) -> bool {
    address.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost")
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}

fn endpoint(value: &str) -> IpcResult<Url> {
    if value.len() > 512 {
        return Err(error("NAS 服务地址过长", false));
    }
    let address =
        Url::parse(value.trim()).map_err(|_| error("请输入有效的 NAS 服务地址", false))?;
    if address.host().is_none()
        || !(address.scheme() == "https"
            || address.scheme() == "http" && allows_http_for_testing() && loopback(&address))
        || !address.username().is_empty()
        || address.password().is_some()
        || address.query().is_some()
        || address.fragment().is_some()
    {
        return Err(error(
            "NAS 服务地址须使用 HTTPS，且只能包含主机、端口和路径",
            false,
        ));
    }
    Ok(address)
}

fn validate_tunnel(tunnel: &TunnelSettings) -> IpcResult<()> {
    if tunnel.addresses.is_empty() || tunnel.addresses.len() > MAX_TUNNEL_ADDRESSES {
        return Err(error("请输入 1 到 8 个 NAS UDP 入口地址", false));
    }
    if tunnel
        .addresses
        .iter()
        .any(|addr| !nas_tunnel::valid_candidate(*addr))
    {
        return Err(error(
            "NAS UDP 入口须使用有效的 IPv4 或 IPv6 单播地址和端口",
            false,
        ));
    }
    nas_tunnel::destination(tunnel.device_id, tunnel.addresses.clone())
        .map_err(|_| error("NAS 节点公钥无效", false))?;
    Ok(())
}

fn parse_tunnel(
    device: Option<&str>,
    input: Option<&str>,
    local_device: DeviceId,
) -> IpcResult<Option<TunnelSettings>> {
    let device = device.unwrap_or_default().trim();
    let input = input.unwrap_or_default().trim();
    if device.is_empty() && input.is_empty() {
        return Ok(None);
    }
    if device.len() != 52 || input.len() > 512 {
        return Err(error("NAS 节点标识或 UDP 入口格式无效", false));
    }
    let device_id =
        DeviceId::parse(device).map_err(|_| error("请输入 NAS 节点的设备标识", false))?;
    if device_id == local_device {
        return Err(error("NAS 节点须使用独立设备标识", false));
    }
    let mut addresses = input
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，'))
        .filter(|value| !value.is_empty())
        .map(|value| {
            value.parse::<SocketAddr>().map_err(|_| {
                error(
                    "请输入 IP:端口 格式的 NAS UDP 入口，IPv6 地址须用方括号",
                    false,
                )
            })
        })
        .collect::<IpcResult<Vec<_>>>()?;
    addresses.sort_unstable();
    addresses.dedup();
    let tunnel = TunnelSettings {
        device_id,
        addresses,
    };
    validate_tunnel(&tunnel)?;
    Ok(Some(tunnel))
}

fn signal_options(settings:&Settings, tunnel:&TunnelSettings) -> (bool,Option<IpAddr>) {
        let enabled = if cfg!(test) {
            std::env::var("TM_SOLO_SIGNALS").as_deref()==Ok("1")
        } else {
            option_env!("TM_NAS_PUBLIC_PROFILE")
                .and_then(|s|serde_json::from_str::<PublicProfile>(s).ok())
                .is_some_and(|p|p.service==tunnel.device_id && p.group==settings.group_id)
        };
        let mut source = None;
        if cfg!(test) && enabled && std::env::var_os("TM_QA_LIVE_ROAM").is_none() {
            source = Some(std::env::var("TM_QA_SIGNAL_SOURCE").expect("QA source").parse().expect("QA IP"));
        }
    (enabled,source)
}

impl Connection {
    async fn new(settings: Arc<Settings>, root: &Path, state: &AppState) -> IpcResult<Self> {
        Self::open(settings, root, state, false).await
    }

    async fn open(settings: Arc<Settings>, root: &Path, state: &AppState, checking: bool) -> IpcResult<Self> {
        let permit = state.nas.network.clone().read_owned().await;
        if state.nas.nas_paused() {
            return Err(error("NAS 通信已暂停", false));
        }
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let mut base = settings.validate_target()?;
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .read_timeout(Duration::from_secs(12));
        if loopback(&base) {
            builder = builder.no_proxy();
        }
        let mut beta_device_auth = false;
        if let Some(digest) = &settings.ca_sha256 {
            if base.scheme() != "https" {
                return Err(error("私有 CA 证书需要 HTTPS 地址", false));
            }
            let mut pem = Vec::new();
            File::open(ca_path(root, digest)?)
                .and_then(|file| file.take(MAX_CA_FILE as u64 + 1).read_to_end(&mut pem))
                .map_err(|_| error("无法读取此 NAS 地址的私有 CA，请重新导入证书", false))?;
            if pem.len() > MAX_CA_FILE
                || ota_package::hash(pem.as_slice()).ok().as_deref() != Some(digest)
            {
                return Err(error("私有 CA 证书已变化，请重新导入可信证书", false));
            }
            builder = builder.tls_certs_only(parse_ca(&pem)?);
            beta_device_auth = option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta") &&
                option_env!("TM_NAS_PUBLIC_PROFILE")
                    .and_then(|s|serde_json::from_str::<PublicProfile>(s).ok())
                    .is_some_and(|p| p.group == settings.group_id &&
                        settings.tunnel.as_ref().is_none_or(|t| t.device_id == p.service) &&
                        same_ca_set(&pem, p.ca.as_bytes()));
        }
        let forward = if let Some(tunnel) = &settings.tunnel {
            let forward = if checking {
                // Check prospective credentials without changing the current profile or pin.
                let ep = state.workgroup.direct_endpoint().filter(|ep| !ep.is_closed())
                    .ok_or_else(|| error("请先启动工作组直连，再验证备份权限", true))?;
                let (enabled,source) = signal_options(&settings,tunnel);
                Arc::new(nas_tunnel::forward_with_signals(ep, tunnel.device_id, tunnel.addresses.clone(),
                    state.workgroup.nas_inbox(), enabled.then(||state.device_key.clone()), source)
                    .await.map_err(|_|error("无法建立备份验证隧道", true))?)
            } else {
                state.nas.maintain_tunnel(state, Some(&settings)).await?
                    .ok_or_else(|| error("NAS 隧道暂不可用，请检查工作组网络", true))?
            };
            let addr = forward.addr();
            if addr.ip() != IpAddr::from([127, 0, 0, 1]) || addr.port() == 0 {
                return Err(error("NAS 隧道没有建立本机回环监听", true));
            }
            base.set_port(Some(addr.port()))
                .map_err(|_| error("NAS 隧道 HTTPS 地址无效", false))?;
            Some(forward)
        } else {
            None
        };
        if let Some(f)=&forward{
            let budget=f.request_timeout(Duration::from_secs(4));
            builder=builder.pool_max_idle_per_host(0).connect_timeout(budget)
                .read_timeout(budget.max(Duration::from_secs(12)));
        }
        let client=builder.build().map_err(|_|error("无法初始化 NAS HTTPS 连接",false))?;
        Ok(Self {
            client,
            base,
            signer: (settings.password.is_empty() && settings.username==state.device_key.device_id().to_string() && settings.tunnel.is_some()).then(||state.device_key.clone()),
            beta_signer: beta_device_auth.then(||state.device_key.clone()),
            settings,
            _forward: forward,
            _network: permit,
        })
    }

    fn route(&self, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("validated HTTPS URL")
            .pop_if_empty()
            .extend(segments.iter().copied());
        url
    }

    pub(crate) fn request(&self, method: reqwest::Method, segments: &[&str]) -> RequestBuilder {
        self.client
            .request(method, self.route(segments))
            .basic_auth(
                &self.settings.username,
                Some(self.settings.password.as_str()),
            )
    }

    pub(crate) fn request_timeout(&self,secs:u64)->Duration{
        let base=Duration::from_secs(secs);
        self._forward.as_ref().map_or(base,|f|f.request_timeout(base))
    }
    async fn probe(&self) -> IpcResult<()> {
        if let Some(forward) = &self._forward
            && !forward.wait_ready(forward.request_timeout(Duration::from_secs(25))).await
        {
            return Err(error("未建立 NAS 连接，请检查工作组连接和网络", true));
        }
        let mut response = self
            .client
            .get(self.route(&["healthz"]))
            .timeout(self.request_timeout(15))
            .send()
            .await
            .map_err(connection_error)?;
        if response.status() != StatusCode::OK {
            return Err(http_error(response.status()));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(connection_error)? {
            if chunk.len() > 3 - body.len() {
                return Err(error("NAS 健康检查返回了意外内容", false));
            }
            body.extend_from_slice(&chunk);
        }
        if !matches!(body.as_slice(), b"ok" | b"ok\n") {
            return Err(error("NAS 健康检查返回了意外内容", false));
        }
        Ok(())
    }


    pub(crate) async fn authenticated(&self, method:reqwest::Method, segments:&[&str],body:&[u8])->IpcResult<RequestBuilder>{
        let Some(key)=&self.signer else {return Ok(self.request(method,segments))};
        self.device_authenticated(key,method,segments,body).await
    }

    pub(crate) async fn device_authenticated(&self,key:&tm_identity::device_key::DeviceKey,method:reqwest::Method,segments:&[&str],body:&[u8])->IpcResult<RequestBuilder>{
        let challenge=self.client.get(self.route(&["device-challenge"])).timeout(self.request_timeout(10))
            .send().await.map_err(connection_error)?;
        if challenge.status()!=StatusCode::NO_CONTENT {return Err(http_error(challenge.status()))}
        let nonce=challenge.headers().get("X-TM-Challenge").and_then(|s|s.to_str().ok())
            .filter(|s|s.len()==64 && s.bytes().all(|b|b.is_ascii_hexdigit()))
            .ok_or_else(||error("NAS 身份验证响应无效",false))?;
        let url=self.route(segments);
        let id=key.device_id().to_string();
        let digest=ota_package::hash(body).map_err(|_|error("请求摘要计算失败",false))?;
        let msg=format!("tm-nas-request-v1\n{}\n{id}\n{nonce}\n{method}\n{}\n{digest}",self.settings.group_id,url.path());
        let signature:String=key.sign(msg.as_bytes()).iter().map(|b|format!("{b:02x}")).collect();
        Ok(self.client.request(method,url).header("X-TM-Device",id)
            .header("X-TM-Body",digest).header("X-TM-Challenge",nonce).header("X-TM-Signature",signature))
    }

    pub(crate) async fn get_update(&self, release: &str) -> IpcResult<RequestBuilder> {
        let segments = std::iter::once("updates")
            .chain((option_env!("TM_NAS_UPDATE_CHANNEL")==Some("beta")).then_some("beta"))
            .chain(release.split('/'))
            .collect::<Vec<_>>();
        let request=if let Some(key)=&self.beta_signer{
            self.device_authenticated(key,reqwest::Method::GET,&segments,&[]).await?
        }else{
            self.authenticated(reqwest::Method::GET,&segments,&[]).await?
        };
        Ok(request.header(header::ACCEPT_ENCODING, "identity"))
    }

    // HEAD on the recovery index checks the same account/device ACL as PUT.
    // No snapshot or backup list is transferred.
    async fn check_backup(&self, device: DeviceId) -> IpcResult<()> {
        if self.settings.password.is_empty() {
            return Err(error("设备签名仅用于同步与更新。备份需要获准备份本机的 NAS 账号和密码", false));
        }
        if let Some(forward) = &self._forward
            && !forward.wait_ready(forward.request_timeout(Duration::from_secs(25))).await
        {
            return Err(error("未建立 NAS 连接，暂时无法核验备份权限", true));
        }
        let response = self.request(reqwest::Method::HEAD, &["recovery", &device.to_string()])
            .timeout(self.request_timeout(15)).send().await.map_err(connection_error)?;
        match response.status() {
            StatusCode::OK if response.headers().get(header::CONTENT_TYPE)
                .and_then(|v|v.to_str().ok()).is_some_and(|v|v.split(';').next()==Some("application/json")) => Ok(()),
            StatusCode::UNAUTHORIZED => Err(error("备份账号或密码无效，原设置已保留", false)),
            StatusCode::FORBIDDEN => Err(error("此账号没有本机备份权限，原设置已保留", false)),
            _ => Err(error("无法验证本机备份权限，请检查 NAS 服务和访问地址", true)),
        }
    }

    async fn upload(&self, device: DeviceId, snapshot: Snapshot) -> IpcResult<()> {
        let file = tokio::fs::File::open(&snapshot.path)
            .await
            .map_err(|_| error("无法读取 NAS 备份暂存文件", true))?;
        let response = self
            .request(
                reqwest::Method::PUT,
                &[
                    "backups",
                    &device.to_string(),
                    &format!("{}.sqlite3", snapshot.digest),
                ],
            )
            .timeout(Duration::from_secs(15 * 60))
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_LENGTH, snapshot.size)
            .body(reqwest::Body::wrap_stream(ReaderStream::new(file)))
            .send()
            .await
            .map_err(connection_error)?;
        match response.status() {
            StatusCode::CREATED | StatusCode::NO_CONTENT => Ok(()),
            status => Err(http_error(status)),
        }
    }
}

fn same_ca_set(a: &[u8], b: &[u8]) -> bool {
    use rustls::pki_types::{CertificateDer, pem::PemObject};
    let decode = |pem: &[u8]| CertificateDer::pem_slice_iter(pem)
        .map(|c| c.map(|der| der.as_ref().to_vec()))
        .collect::<Result<std::collections::BTreeSet<_>, _>>();
    matches!((decode(a), decode(b)), (Ok(x), Ok(y)) if !x.is_empty() && x == y)
}

fn parse_ca(pem: &[u8]) -> IpcResult<Vec<Certificate>> {
    use rustls::pki_types::{CertificateDer, pem::PemObject};

    if pem.is_empty()
        || pem.len() > MAX_CA_FILE
        || !pem.starts_with(b"-----BEGIN CERTIFICATE-----")
        || pem
            .windows(b"PRIVATE KEY-----".len())
            .any(|bytes| bytes == b"PRIVATE KEY-----")
    {
        return Err(error("请选择不超过 64 KiB 的 PEM 公共 CA 证书", false));
    }
    let invalid = |_| error("私有 CA 证书格式无效", false);
    let mut roots = rustls::RootCertStore::empty();
    let certificates = CertificateDer::pem_slice_iter(pem)
        .map(|der| {
            let der = der.map_err(invalid)?;
            let certificate = Certificate::from_der(der.as_ref())
                .map_err(|_| error("私有 CA 证书格式无效", false))?;
            roots
                .add(der)
                .map_err(|_| error("私有 CA 证书格式无效", false))?;
            Ok(certificate)
        })
        .collect::<IpcResult<Vec<_>>>()?;
    if certificates.is_empty() {
        return Err(error("私有 CA 证书文件为空", false));
    }
    Ok(certificates)
}

fn ca_path(root: &Path, digest: &str) -> IpcResult<PathBuf> {
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(error("已保存的 NAS 私有 CA 标识无效", false));
    }
    Ok(root.join(format!("ca-{digest}.pem")))
}

pub(crate) fn connection_error(_: reqwest::Error) -> IpcError {
    error("NAS 服务连接失败，请检查网络与 HTTPS 证书", true)
}

pub(crate) fn http_error(status: StatusCode) -> IpcError {
    match status {
        StatusCode::TOO_MANY_REQUESTS => error("NAS 正忙，请稍后重试",true),
        StatusCode::UNAUTHORIZED => error("NAS 身份验证失败", false),
        StatusCode::FORBIDDEN => error("NAS 账号没有此项权限", false),
        StatusCode::PAYLOAD_TOO_LARGE => error("数据超过 NAS 服务允许的大小", false),
        StatusCode::INSUFFICIENT_STORAGE => IpcError::new(
            "nas_storage_full",
            "NAS 备份空间不足，请释放空间后重试",
            true,
        ),
        _ => error(
            format!("NAS 服务返回 HTTP {}", status.as_u16()),
            status.is_server_error(),
        ),
    }
}

impl Nas {
    pub(crate) fn new(root: &Path, device: DeviceId) -> Self {
        Self {
            root: root.join("nas"),
            device,
            persistent: false,
            paused: AtomicU8::new(0),
            network: Default::default(),
            resume: Notify::new(),
            edited: Notify::new(),
            operation: Default::default(),
            forward: Default::default(),
            wake: Notify::new(),
            runtime: Mutex::new(Runtime::default()),
        }
    }

    fn entry(&self) -> keyring::Result<keyring::Entry> {
        keyring::Entry::new("TeamManager NAS", &self.device.to_string())
    }

    fn store_credentials(&self, settings: &Settings) -> IpcResult<()> {
        let raw = Zeroizing::new(
            serde_json::to_vec(settings).map_err(|_| error("无法保存 NAS 设置", false))?,
        );
        self.entry()
            .and_then(|entry| entry.set_secret(&raw))
            .map_err(|_| error("无法保存 NAS 设置到系统凭据库", false))
    }

    pub(crate) fn load_credentials(&mut self) {
        self.persistent = true;
        match self.entry().and_then(|entry| entry.get_secret()) {
            Ok(raw) => {
                let raw = Zeroizing::new(raw);
                match serde_json::from_slice::<Settings>(&raw) {
                    Ok(settings)
                        if settings.validate_target().is_ok()
                            && settings.tunnel_device() != Some(self.device) =>
                    {
                        self.apply_settings(Some(settings), true);
                    }
                    _ => {
                        self.runtime.lock().unwrap().settings_error =
                            Some("NAS 设置无效，请重新保存")
                    }
                }
            }
            Err(keyring::Error::NoEntry) => {}
            Err(_) => {
                self.runtime.lock().unwrap().settings_error =
                    Some("无法读取系统凭据库中的 NAS 设置")
            }
        }
    }

    fn receipt_path(&self) -> PathBuf {
        self.root.join("last-upload.json")
    }

    fn apply_settings(&self, settings: Option<Settings>, restore_pause: bool) {
        let receipt = settings.as_ref().and_then(|settings| {
            let raw = std::fs::read(self.receipt_path()).ok()?;
            let receipt: Receipt = serde_json::from_slice(&raw).ok()?;
            (receipt.endpoint == settings.endpoint
                && receipt.username == settings.username
                && receipt.group_id == settings.group_id
                && receipt.device_id == self.device
                && receipt.tunnel_device == settings.tunnel_device())
            .then_some(receipt)
        });
        let uploaded_at_ms = receipt.as_ref().and_then(|receipt| receipt.uploaded_at_ms);
        let backup_pause =
            receipt.and_then(|receipt| restore_pause.then_some(receipt.backup_pause).flatten());
        let backup_error = backup_pause.as_ref().map(|pause| pause.message.clone());
        let mut runtime = self.runtime.lock().unwrap();
        *runtime = Runtime {
            settings_revision: runtime.settings_revision + 1,
            settings: settings.map(Arc::new),
            uploaded_at_ms,
            backup_pause,
            backup_error,
            ..Default::default()
        };
        self.wake.notify_one();
        self.resume.notify_one();
    }

    fn settings(&self) -> Option<Arc<Settings>> {
        self.runtime.lock().unwrap().settings.clone()
    }

    /// Register the service with the current authorized workgroup and keep its
    /// direct QUIC connection available for callbacks between requests.
    async fn maintain_tunnel(
        &self,
        state: &AppState,
        expected: Option<&Arc<Settings>>,
    ) -> IpcResult<Option<Arc<Forward>>> {
        let mut active = self.forward.lock().await;
        if self.nas_paused() || state
            .workspace_sync_stopping
            .load(std::sync::atomic::Ordering::Acquire)
        {
            state.workgroup.set_nas_service(None);
            *active = None;
            return Ok(None);
        }
        let settings = self.settings();
        if let Some(expected) = expected
            && !settings
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(expected, current))
        {
            return Err(error("NAS 设置已更新，请重试", true));
        }
        let Some((settings, tunnel)) = settings
            .as_ref()
            .and_then(|settings| settings.tunnel.as_ref().map(|tunnel| (settings, tunnel)))
        else {
            state.workgroup.set_nas_service(None);
            *active = None;
            return Ok(None);
        };
        let eligible = eligible_group(state, false);
        if !matches!(&eligible, Ok(Some(group)) if group == &settings.group_id) {
            state.workgroup.set_nas_service(None);
            *active = None;
            return eligible.map(|_| None);
        }
        state.workgroup.set_nas_service(Some(tunnel.device_id));
        let Some(endpoint) = state
            .workgroup
            .direct_endpoint()
            .filter(|endpoint| !endpoint.is_closed())
        else {
            *active = None;
            return Ok(None);
        };
        if let Some(current) = active.as_ref()
            && current.settings.as_ptr() == Arc::as_ptr(settings)
            && current.forward.is_running()
        {
            return Ok(Some(current.forward.clone()));
        }
        *active = None;
        let (enabled,source) = signal_options(settings,tunnel);
        let forward = nas_tunnel::forward_with_signals(
            endpoint,
            tunnel.device_id,
            tunnel.addresses.clone(),
            state.workgroup.nas_inbox(),
            enabled.then(||state.device_key.clone()),
            source,
        )
        .await
        .map_err(|_| error("NAS 隧道暂不可用，请检查设备标识和 UDP 入口", true))?;
        let forward = Arc::new(forward);
        *active = Some(ActiveTunnel {
            settings: Arc::downgrade(settings),
            forward: forward.clone(),
        });
        Ok(Some(forward))
    }

    #[cfg(test)]
    pub(crate) fn configure_test(&self, endpoint: String, group_id: String, backup: bool) {
        self.apply_settings(
            Some(Settings {
                endpoint,
                group_id,
                backup,
                workspace_sync: false,
                username: "test-user".into(),
                password: Zeroizing::new("test-password".into()),
                ca_sha256: None,
                tunnel: None,
            }),
            false,
        );
    }

    #[cfg(test)]
    #[cfg(windows)]
    pub(crate) fn enroll_verified_admin(&self, pem: &[u8], id: &str, addresses: &str) -> IpcResult<()> {
        let verified = self.settings().ok_or_else(|| error("尚未验证", false))?;
        let root = dirs::data_local_dir().ok_or_else(|| error("本机数据路径不可用", false))?;
        let nas = Nas::new(&root.join("TeamManager"), self.device);
        let tunnel = parse_tunnel(Some(id), Some(addresses), self.device)?
            .ok_or_else(|| error("请指定直连设备", false))?;
        if !matches!(nas.entry().and_then(|e| e.get_secret()), Err(keyring::Error::NoEntry)) {
            return Err(error("已有配置或凭据库不可用，未覆盖", false));
        }
        let settings = Settings {
            endpoint: "https://127.0.0.1:18766/".into(),
            username: verified.username.clone(),
            password: verified.password.clone(),
            group_id: verified.group_id.clone(),
            backup: false,
            workspace_sync: true,
            ca_sha256: Some(nas.store_ca(pem)?),
            tunnel: Some(tunnel),
        };
        settings.validate_target()?;
        nas.store_credentials(&settings)
    }

    #[cfg(test)]
    pub(crate) fn configure_sync_test(&self, endpoint:String, group_id:String, username:String,
        password:String, ca:&[u8]) -> IpcResult<()> {
        let ca_sha256 = Some(self.store_ca(ca)?);
        self.apply_settings(Some(Settings { endpoint,group_id,username,password:Zeroizing::new(password),
            backup:false, workspace_sync:true, ca_sha256,tunnel:None }),false);
        Ok(())
    }


    fn all_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire) & PAUSE_ALL != 0
    }

    fn nas_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire) & (PAUSE_NAS | PAUSE_ALL) != 0
    }

    pub(crate) async fn member_permit(&self) -> IpcResult<tokio::sync::OwnedRwLockReadGuard<()>> {
        let permit = self.network.clone().read_owned().await;
        if self.all_paused() {
            return Err(error("工作组通信已暂停，请先恢复通信", false));
        }
        Ok(permit)
    }

    async fn change_pause(&self, state: &AppState, all: bool, pause: bool) -> IpcResult<NasStatus> {
        let _operation = self.operation.try_lock()
            .map_err(|_| error("NAS 操作正在进行，请完成后再试", true))?;
        // Drain current requests. Report success only after the last HTTP client has exited.
        let _drain = tokio::time::timeout(Duration::from_secs(15), self.network.write()).await
            .map_err(|_|error("仍有传输进行中，暂停状态未改变，请稍后重试", true))?;
        let group = state.workgroup.status().map_err(IpcError::from)?;
        if !group.configured { return Err(error("请先加入工作组", false)); }
        let old = self.paused.load(Ordering::Acquire);
        let next = if all {
            if pause {
                if group.running { state.workgroup.stop().await.map_err(IpcError::from)?; }
                old | PAUSE_ALL | if group.running { RESTART_GROUP } else { 0 }
            } else {
                if old & RESTART_GROUP != 0 {
                    state.workgroup.start().await.map_err(IpcError::from)?;
                }
                old & PAUSE_NAS
            }
        } else if old & PAUSE_ALL != 0 {
            return Err(error("请先恢复工作组通信", false));
        } else if pause { old | PAUSE_NAS } else { old & !PAUSE_NAS };
        self.paused.store(next, Ordering::Release);
        {
            let mut rt = self.runtime.lock().unwrap();
            rt.settings_revision += 1;
            rt.sync_running = false;
            rt.recovered_during_sync = false;
            rt.retry_at = None;
        }
        if self.nas_paused() {
            let mut active = self.forward.lock().await;
            state.workgroup.set_nas_service(None);
            if let Some(tunnel) = active.take() {
                tunnel.forward.shutdown().await;
            }
        } else {
            self.resume.notify_one();
            self.wake.notify_one();
        }
        self.status(state)
    }

    // Reuse the one exchange loop. Multiple wakeups coalesce, never run in parallel.
    fn retry_pending(&self, recovered: bool) -> bool {
        let mut rt = self.runtime.lock().unwrap();
        if self.nas_paused() { return false; }
        if rt.sync_running {
            rt.recovered_during_sync |= recovered;
            return false;
        }
        if rt.retry_at.take().is_none() {
            return false;
        }
        self.resume.notify_one();
        true
    }

    pub(crate) fn sync_enabled(&self) -> bool {
        !self.nas_paused() && self.settings().is_some_and(|s|s.workspace_sync)
    }

    pub(crate) fn workspace_edited(&self) {
        self.edited.notify_one();
    }

    pub(crate) fn prefers_journal(&self) -> bool {
        // A failed response might follow a successful NAS write. Keep the
        // configured write path, even while retrying or temporarily paused.
        self.settings().is_some_and(|settings| settings.workspace_sync)
    }

    pub(crate) fn acknowledged(&self, key:&str) -> bool {
        self.runtime.lock().unwrap().stored.contains_key(key)
    }

    pub(crate) fn upload_due(&self, key: &str, now: i64) -> bool {
        self.runtime.lock().unwrap().stored.get(key)
            .is_none_or(|at| now < *at || now.saturating_sub(*at) >= 120_000)
    }

    pub(crate) fn admin_page(&self) -> Vec<String> {
        self.runtime.lock().unwrap().admin_page.clone()
    }

    pub(crate) fn advance_page(&self, connection:&Connection, page:Vec<String>) {
        let mut rt = self.runtime.lock().unwrap();
        if rt.settings.as_ref().is_some_and(|s|Arc::ptr_eq(s,&connection.settings)) {
            if page.is_empty() || rt.admin_page.len() + page.len() > 512 {
                rt.admin_page.clear();
            } else {
                rt.admin_page.extend(page);
            }
        }
    }

    pub(crate) fn published(&self) -> Option<(u64,u64)> {
        self.runtime.lock().unwrap().published
    }

    pub(crate) fn sync_current(&self, connection:&Connection, group:&str)->bool {
        self.settings().is_some_and(|s|s.workspace_sync && s.group_id==group && Arc::ptr_eq(&s,&connection.settings))
    }

    pub(crate) fn sync_done(&self, connection:&Connection, stored:Vec<String>, version:Option<(u64,u64)>, at:i64, pending:Option<&std::collections::BTreeSet<String>>) {
        let mut rt=self.runtime.lock().unwrap();
        if rt.settings.as_ref().is_some_and(|s|Arc::ptr_eq(s,&connection.settings)) {
            rt.sync_at=Some(at);
            rt.sync_error=None;
            rt.retry_at=None;
            if let Some(keys) = pending {
                rt.stored.retain(|key, _| keys.contains(key));
                for key in stored {
                    if keys.contains(&key) { rt.stored.insert(key, at); }
                }
            } else {
                rt.stored.clear();
            }
            rt.published=version;
        }
    }

    pub(crate) async fn update_connection(
        &self,
        state: &AppState,
    ) -> IpcResult<Option<Connection>> {
        if self.nas_paused() { return Ok(None); }
        let Some(settings) = self.settings() else {
            return Ok(None);
        };
        if eligible_group(state, false)?.as_ref() != Some(&settings.group_id) {
            return Ok(None);
        }
        Connection::new(settings, &self.root, state).await.map(Some)
    }

    fn status(&self, state: &AppState) -> IpcResult<NasStatus> {
        let group = eligible_group(state, false)?;
        let can_backup = eligible_group(state, true)?.is_some();
        let runtime = self.runtime.lock().unwrap();
        let settings = runtime.settings.as_deref();
        Ok(NasStatus {
            probe_result: None,
            retry_at: runtime.retry_at,
            paused: self.all_paused(),
            nas_paused: self.nas_paused(),
            sync_running: runtime.sync_running,
            device_auth: settings.is_some_and(|s|s.password.is_empty()),
            device_id: self.device,
            settings_revision: runtime.settings_revision,
            endpoint: settings.map(|settings| settings.endpoint.clone()),
            username: settings.map(|settings| settings.username.clone()),
            workspace_sync: settings.is_some_and(|s| s.workspace_sync && group.as_ref() == Some(&s.group_id)),
            sync_at: runtime.sync_at,
            sync_error: runtime.sync_error.clone(),
            updates_enabled: !self.nas_paused() && settings
                .is_some_and(|settings| group.as_ref() == Some(&settings.group_id)),
            backup_enabled: can_backup
                && settings.is_some_and(|settings| {
                    settings.backup && group.as_ref() == Some(&settings.group_id)
                }),
            can_backup,
            backup_running: runtime.running,
            uploaded_at_ms: runtime.uploaded_at_ms,
            settings_error: runtime.settings_error,
            backup_error: runtime.backup_error.clone(),
            backup_paused: runtime
                .backup_pause
                .as_ref()
                .is_some_and(|pause| pause.blocks(state.clock.now_ms())),
            retry_at_ms: runtime
                .backup_pause
                .as_ref()
                .and_then(|pause| pause.retry_at_ms),
            private_ca: settings.is_some_and(|settings| settings.ca_sha256.is_some()),
            transport_path: self.forward.try_lock().ok().and_then(|guard|{
                let f=&guard.as_ref()?.forward;
                f.ready_path_id()?;
                Some(match f.relay_info(){
                    Some((region,rtt))=>format!("Iroh 加密中继 · {region} · {rtt} ms"),
                    None=>"QUIC 直连".to_string(),
                })
            }),
            tunnel_device_id: settings.and_then(Settings::tunnel_device),
            tunnel_addresses: settings
                .and_then(|settings| settings.tunnel.as_ref())
                .map(|tunnel| tunnel.addresses.clone())
                .unwrap_or_default(),
        })
    }

    async fn backup(&self, state: &AppState, manual: bool) -> IpcResult<()> {
        if self.nas_paused() {
            return if manual { Err(error("请先恢复 NAS 通信", false)) } else { Ok(()) };
        }
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| error("已有 NAS 操作正在进行，请稍后重试", true))?;
        let settings = self.settings().filter(|settings| settings.backup);
        let group = eligible_group(state, true)?;
        let Some(settings) = settings.filter(|settings| group.as_ref() == Some(&settings.group_id))
        else {
            return if manual {
                Err(error("需在本工作组的管理员设备上启用 NAS 备份", false))
            } else {
                Ok(())
            };
        };
        {
            let mut runtime = self.runtime.lock().unwrap();
            let now = state.clock.now_ms();
            if !manual
                && (runtime
                    .backup_pause
                    .as_ref()
                    .is_some_and(|pause| pause.blocks(now))
                    || runtime
                        .uploaded_at_ms
                        .is_some_and(|at| at <= now && now - at < BACKUP_INTERVAL_MS))
            {
                return Ok(());
            }
            runtime.running = true;
        }
        let result = self.snapshot_and_upload(state, settings.clone()).await;
        {
            let mut runtime = self.runtime.lock().unwrap();
            let now = state.clock.now_ms();
            runtime.running = false;
            runtime.backup_error = result.as_ref().err().map(|e| e.message.clone());
            runtime.backup_pause = result
                .as_ref()
                .err()
                .and_then(|e| BackupPause::from_failure(e, now));
            if result.is_ok() {
                runtime.uploaded_at_ms = Some(now);
            }
        }
        self.persist_status(&settings);
        result
    }

    async fn snapshot_and_upload(
        &self,
        state: &AppState,
        settings: Arc<Settings>,
    ) -> IpcResult<()> {
        let connection = Connection::new(settings.clone(), &self.root, state).await?;
        let store = Arc::clone(&state.store);
        let root = self.root.clone();
        let group = settings.group_id.clone();
        let device = self.device;
        let snapshot =
            tokio::task::spawn_blocking(move || Snapshot::create(&root, &store, &group, device))
                .await
                .map_err(|_| error("无法生成 NAS 数据库备份", true))??;
        if state
            .workspace_sync_stopping
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(error("本机正在关闭，本次备份已停止", true));
        }
        if eligible_group(state, true)?.as_ref() != Some(&settings.group_id) {
            return Err(error("本机已失去工作组备份权限", false));
        }
        connection.upload(self.device, snapshot).await
    }

    fn persist_status(&self, settings: &Settings) {
        let runtime = self.runtime.lock().unwrap();
        let receipt = Receipt {
            group_id: settings.group_id.clone(),
            endpoint: settings.endpoint.clone(),
            username: settings.username.clone(),
            device_id: self.device,
            tunnel_device: settings.tunnel_device(),
            uploaded_at_ms: runtime.uploaded_at_ms,
            backup_pause: runtime.backup_pause.clone(),
        };
        drop(runtime);
        if self.save_receipt(&receipt).is_err() {
            tracing::warn!(target: "tm_desktop::diagnostics", event = "nas_backup_receipt_save_failed");
        }
    }

    fn save_receipt(&self, receipt: &Receipt) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.root)?;
        let file = tempfile::NamedTempFile::new_in(&self.root)?;
        serde_json::to_writer(file.as_file(), receipt)?;
        file.as_file().sync_all()?;
        file.persist(self.receipt_path()).map_err(|err| err.error)?;
        Ok(())
    }

    fn store_ca(&self, pem: &[u8]) -> IpcResult<String> {
        parse_ca(pem)?;
        let digest = ota_package::hash(pem).expect("hashing an in-memory CA cannot fail");
        let failed = |_| error("无法保存此 NAS 地址的私有 CA 证书", false);
        std::fs::create_dir_all(&self.root).map_err(failed)?;
        let mut staged = tempfile::NamedTempFile::new_in(&self.root).map_err(failed)?;
        staged
            .write_all(pem)
            .and_then(|()| staged.as_file().sync_all())
            .map_err(failed)?;
        staged
            .persist(ca_path(&self.root, &digest)?)
            .map_err(|err| failed(err.error))?;
        Ok(digest)
    }
}


#[derive(Deserialize, Serialize)]
pub(crate) struct PublicProfile {
    pub group: String,
    pub admin: DeviceId,
    pub service: DeviceId,
    pub addresses: String,
    pub ca: String,
}

impl Nas {
    fn disabled_path(&self) -> PathBuf {
        self.root.join(format!("no-auto-{}", self.device))
    }

    pub(crate) fn attach_profile(&self, state: &AppState, profile: &PublicProfile) -> IpcResult<()> {
        let Ok(_guard) = self.operation.try_lock() else {return Ok(())};
        if self.settings().is_some() || self.runtime.lock().unwrap().settings_error.is_some()
            || self.disabled_path().try_exists().unwrap_or(true)
            || eligible_group(state,false)?.as_deref()!=Some(profile.group.as_str()) {
            return Ok(())
        }
        let signed = state.workgroup.sync_roster().map_err(IpcError::from)?;
        if signed.roster.admin != profile.admin || signed.roster.group_id != profile.group
            || signed.active_member(self.device).is_none() || self.device!=state.device_key.device_id() {
            return Ok(())
        }
        let tunnel=parse_tunnel(Some(&profile.service.to_string()),Some(&profile.addresses),self.device)?;
        let target=Settings{
            endpoint:"https://127.0.0.1:18766/".into(),
            username:self.device.to_string(),
            password:Zeroizing::new(String::new()),
            group_id:profile.group.clone(),backup:false,workspace_sync:true,
            ca_sha256:Some(self.store_ca(profile.ca.as_bytes())?),tunnel,
        };
        target.validate_target()?;
        self.apply_settings(Some(target),false);
        Ok(())
    }

}
#[cfg(all(test,windows))]
#[test]
#[ignore = "export only public connection pins from local administrator"]
fn export_profile_for_release(){
    let admin=DeviceId::parse(&std::env::var("TM_LOCAL_ADMIN").unwrap()).unwrap();
    let root=dirs::data_local_dir().unwrap().join("TeamManager");
    let mut nas=Nas::new(&root,admin);
    nas.load_credentials();
    let s=nas.settings().unwrap();
    let tunnel=s.tunnel.as_ref().unwrap();
    let ca=std::fs::read_to_string(ca_path(&nas.root,s.ca_sha256.as_ref().unwrap()).unwrap()).unwrap();
    assert_eq!(ota_package::hash(ca.as_bytes()).unwrap(),*s.ca_sha256.as_ref().unwrap());
    parse_ca(ca.as_bytes()).unwrap();
    let profile=PublicProfile{admin,group:s.group_id.clone(),service:tunnel.device_id,
        addresses:tunnel.addresses.iter().map(|a|a.to_string()).collect::<Vec<_>>().join(","),ca};
    std::fs::write(std::env::var_os("TM_PROFILE_OUT").unwrap(),serde_json::to_vec(&profile).unwrap()).unwrap();
}

fn eligible_group(state: &AppState, admin: bool) -> IpcResult<Option<String>> {
    let status = state.workgroup.status().map_err(IpcError::from)?;
    let current = status.authorization_does_not_expire
        || status
            .valid_until_ms
            .is_some_and(|until| until > state.clock.now_ms());
    Ok(status.group_id.filter(|_| {
        status.configured
            && !status.quarantined
            && status.local_member_id.is_some()
            && current
            && (!admin || status.is_admin)
    }))
}

struct Snapshot {
    _stage: tempfile::TempDir,
    path: PathBuf,
    digest: String,
    size: u64,
}

impl Snapshot {
    fn create(
        root: &Path,
        store: &tm_storage::db::SqliteStore,
        group: &str,
        device: DeviceId,
    ) -> IpcResult<Self> {
        let failed = |_| error("无法写入 NAS 备份暂存文件", true);
        std::fs::create_dir_all(root).map_err(failed)?;
        let stage = tempfile::Builder::new()
            .prefix(".backup-")
            .tempdir_in(root)
            .map_err(failed)?;
        let path = tm_storage::backup::backup(store, stage.path())
            .map_err(|_| error("无法生成并验证 NAS 数据库快照", true))?;
        let file = File::open(&path).map_err(failed)?;
        let size = file.metadata().map_err(failed)?.len();
        if size > MAX_BACKUP {
            return Err(error("数据库备份超过 NAS 服务允许的 1 GiB", false));
        }
        let identity_error = |_| error("备份快照中的工作组或管理员身份与本机不符", false);
        let conn = rusqlite::Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(identity_error)?;
        let (snapshot_group, admin, is_local, quarantined): (String, String, bool, bool) = conn.query_row(
            "SELECT group_id, json_extract(public_json, '$.roster.admin'),
                    EXISTS(SELECT 1 FROM devices WHERE is_local=1 AND device_id=?1 AND trust_status='trusted'),
                    EXISTS(SELECT 1 FROM workgroup_quarantine)
               FROM workgroup_state WHERE singleton=1",
            [device.to_string()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).map_err(identity_error)?;
        if snapshot_group != group || admin != device.to_string() || !is_local || quarantined {
            return Err(error("备份快照中的工作组或管理员身份与本机不符", false));
        }
        let digest = ota_package::hash(file).map_err(failed)?;
        Ok(Self {
            _stage: stage,
            path,
            digest,
            size,
        })
    }
}

#[tauri::command]
pub(crate) async fn set_communication_paused(state: State<'_, AppState>, all: bool, paused: bool) -> IpcResult<NasStatus> {
    state.nas.change_pause(&state, all, paused).await
}

#[tauri::command]
pub(crate) fn get_nas_status(state: State<'_, AppState>) -> IpcResult<NasStatus> {
    state.nas.status(&state)
}

#[tauri::command]
pub(crate) async fn save_nas_settings(
    state: State<'_, AppState>,
    endpoint_url: String,
    username: String,
    password: String,
    backup: bool,
    workspace_sync: Option<bool>,
    ca_pem: Option<String>,
    reset_ca: Option<bool>,
    tunnel_device_id: Option<String>,
    tunnel_addresses: Option<String>,
) -> IpcResult<NasStatus> {
    let password = Zeroizing::new(password);
    let _operation = state
        .nas
        .operation
        .try_lock()
        .map_err(|_| error("已有 NAS 操作正在进行，请稍后重试", true))?;
    let group_id = eligible_group(&state, backup)?.ok_or_else(|| {
        error(
            "当前工作组授权不可用，只有管理员设备可以开启 NAS 备份",
            false,
        )
    })?;
    let address = endpoint(&endpoint_url)?;
    let endpoint = address.to_string();
    let tunnel = parse_tunnel(
        tunnel_device_id.as_deref(),
        tunnel_addresses.as_deref(),
        state.nas.device,
    )?;
    let target_device = tunnel.as_ref().map(|tunnel| tunnel.device_id);
    let username = username.trim().to_owned();
    let password = if password.is_empty() {
        state
            .nas
            .settings()
            .filter(|prior| {
                prior.endpoint == endpoint
                    && prior.username == username
                    && prior.group_id == group_id
                    && prior.tunnel_device() == target_device
            })
            .map(|prior| prior.password.clone())
            .ok_or_else(|| error("请输入 NAS 账号密码", false))?
    } else {
        password
    };
    if username.is_empty()
        || username.len() > 128
        || username.contains(':')
        || !username.bytes().all(|byte| byte.is_ascii_graphic())
        || password.len() > 512
        || password.chars().any(char::is_control)
    {
        return Err(error("NAS 账号或密码格式无效", false));
    }
    let ca_sha256 = if let Some(pem) = ca_pem {
        if address.scheme() != "https" {
            return Err(error("私有 CA 证书需要 HTTPS 地址", false));
        }
        Some(state.nas.store_ca(pem.trim_start().as_bytes())?)
    } else if reset_ca.unwrap_or_default() {
        None
    } else {
        state
            .nas
            .settings()
            .filter(|prior| prior.endpoint == endpoint && prior.tunnel_device() == target_device)
            .and_then(|prior| prior.ca_sha256.clone())
    };
    let settings = Settings {
        endpoint,
        username,
        password,
        group_id,
        backup,
        workspace_sync: workspace_sync.unwrap_or(false),
        ca_sha256,
        tunnel,
    };
    settings.validate_target()?;
    let settings = if backup {
        if settings.password.is_empty() {
            return Err(error("请填写有本机备份权限的 NAS 账号和密码。设备签名仅支持同步与更新", false));
        }
        let candidate = Arc::new(settings);
        Connection::open(candidate.clone(), &state.nas.root, &state, true).await?
            .check_backup(state.nas.device).await?;
        Arc::try_unwrap(candidate).map_err(|_|error("请重试备份权限验证", true))?
    } else { settings };
    if state.nas.persistent {
        state.nas.store_credentials(&settings)?;
    }
    state.nas.apply_settings(Some(settings), false);
    let _ = state.nas.maintain_tunnel(&state, None).await;
    if let Some(settings) = state.nas.settings() {
        state.nas.persist_status(&settings);
    }
    state.nas.status(&state)
}

#[tauri::command]
pub(crate) async fn clear_nas_settings(state: State<'_, AppState>) -> IpcResult<NasStatus> {
    let _operation = state
        .nas
        .operation
        .try_lock()
        .map_err(|_| error("已有 NAS 操作正在进行，请稍后重试", true))?;
    if state.nas.persistent {
        std::fs::create_dir_all(&state.nas.root).and_then(|_|std::fs::write(state.nas.disabled_path(),b"disabled"))
            .map_err(|_|error("无法停用自动接入",false))?;
        match state
            .nas
            .entry()
            .and_then(|entry| entry.delete_credential())
        {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err(error("无法清除系统凭据库中的 NAS 设置", false)),
        }
    }
    state.nas.apply_settings(None, false);
    let _ = state.nas.maintain_tunnel(&state, None).await;
    state.nas.status(&state)
}

#[tauri::command]
pub(crate) async fn backup_to_nas_now(state: State<'_, AppState>) -> IpcResult<NasStatus> {
    state.nas.backup(&state, true).await?;
    state.nas.status(&state)
}

#[tauri::command]
pub(crate) async fn retry_nas_sync(state: State<'_, AppState>) -> IpcResult<NasStatus> {
    if state.nas.status(&state)?.workspace_sync {
        state.nas.retry_pending(false);
    }
    state.nas.status(&state)
}

#[tauri::command]
pub(crate) async fn test_nas_connection(state: State<'_, AppState>) -> IpcResult<NasStatus> {
    let _operation = state
        .nas
        .operation
        .try_lock()
        .map_err(|_| error("已有 NAS 操作正在进行，请稍后重试", true))?;
    let connection = state
        .nas
        .update_connection(&state)
        .await?
        .ok_or_else(|| error("请先为当前工作组保存 NAS 设置", false))?;
    connection.probe().await?;
    let mut warning = false;
    let backup = if connection.settings.backup && eligible_group(&state, true)?.as_ref() == Some(&connection.settings.group_id) {
        match connection.check_backup(state.nas.device).await {
            Ok(()) => "本机备份权限已验证".to_owned(),
            Err(e) => { warning=true; e.message }
        }
    } else { "未开启，未验证上传权限".to_owned() };
    let updates = match crate::ota::verify_nas_updates(&connection).await {
        Ok(Some(v)) => format!("已验证 {v} 的签名清单"),
        Ok(None) => "暂无本平台更新包，无法验证清单".to_owned(),
        Err(e) => { warning=true; e.message }
    };
    // A background sync may finish while the permission checks are in flight.
    let mut status = state.nas.status(&state)?;
    status.probe_result = Some(ProbeResult {updates,backup,warning});
    Ok(status)
}

pub(crate) async fn run_backups(app: AppHandle) {
    let state = app.state::<AppState>();
    let mut timer =
        tokio::time::interval_at(tokio::time::Instant::now() + RETRY_INTERVAL, RETRY_INTERVAL);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tunnel_timer = tokio::time::interval(TUNNEL_CHECK_INTERVAL);
    tunnel_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let maintenance = async {
        let mut previous = None;
        let mut checked = std::time::SystemTime::now();
        loop {
            tunnel_timer.tick().await;
            let resumed = checked.elapsed().is_ok_and(|gap| gap >= Duration::from_secs(30));
            checked = std::time::SystemTime::now();
            let current = state.nas.maintain_tunnel(&state, None).await.ok().flatten()
                .and_then(|forward| forward.ready_path_id());
            if (resumed || (current.is_some() && previous != current)) && state.nas.sync_enabled() {
                state.nas.retry_pending(true);
            }
            previous = current;
        }
    };
    let uploads = async {
        loop {
            tokio::select! {
                _ = timer.tick() => {},
                _ = state.nas.wake.notified() => {},
            }
            if !app.state::<WorkspaceWindowState>().closing.load(std::sync::atomic::Ordering::Acquire) {
                let _ = state.nas.backup(&state, false).await;
            }
        }
    };
    let sync = run_workspace_exchanges(&state);
    tokio::join!(maintenance, uploads, sync);
}

pub(crate) async fn run_workspace_exchanges(state: &AppState) {
        let profile = option_env!("TM_NAS_PUBLIC_PROFILE")
            .and_then(|raw|serde_json::from_str::<PublicProfile>(raw).ok());
        let mut wait = Duration::ZERO;
        let mut failures = 0u32;
        loop {
            tokio::select! {
                _ = tokio::time::sleep(wait) => {},
                _ = state.nas.resume.notified() => { failures = 0; },
                // A single permit also survives an in-flight exchange. Do not
                // bypass the offline retry delay on every keystroke.
                _ = state.nas.edited.notified(), if failures == 0 => {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                },
            }
            wait = Duration::from_secs(5);
            if state.nas.persistent && state.nas.settings().is_none() && let Some(p)=profile.as_ref() {
                let _=state.nas.attach_profile(state,p);
            }
            if !state.nas.sync_enabled() || state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) {continue;}
            let revision = {
                let mut rt=state.nas.runtime.lock().unwrap();
                rt.sync_running=true;
                rt.recovered_during_sync=false;
                rt.retry_at=None;
                rt.settings_revision
            };
            let outcome = crate::workspace_sync::nas_round(state).await;
            let mut rt=state.nas.runtime.lock().unwrap();
            if rt.settings_revision != revision {continue;}
            rt.sync_running=false;
            let recovered = std::mem::take(&mut rt.recovered_during_sync);
            if let Err(error) = outcome {
                failures = (failures + 1).min(5);
                wait = Duration::from_secs((5u64 << (failures-1)).min(60));
                #[cfg(feature = "installed-preview")]
                tracing::warn!(target: "tm_desktop::diagnostics", event="preview_sync_retry");
                if recovered {
                    wait = Duration::ZERO;
                    failures = 0;
                } else {
                    rt.retry_at = Some(state.clock.now_ms().saturating_add(wait.as_millis() as i64));
                }
                rt.sync_error = Some(error.message);
                rt.published = None;
            } else {
                drop(rt);
                failures = 0;
                #[cfg(feature = "installed-preview")]
                if let Some((revision, _)) = state.nas.published() {
                    tracing::info!(target: "tm_desktop::diagnostics", event="preview_sync_ack", revision);
                }
            }
        }
    }

#[cfg(test)]
pub(crate) mod tests {
    #[test]
    fn beta_ca_matches_der_not_pem_formatting() {
        let a = "-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----\n";
        let b = a.replace("AQID", "BAUG");
        assert!(super::same_ca_set(a.as_bytes(), a.replace('\n', "\r\n").as_bytes()));
        assert!(!super::same_ca_set(a.as_bytes(), format!("{a}{b}").as_bytes()));
        assert!(!super::same_ca_set(b"", b""));
    }
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::{TcpListener, TcpStream},
    };
    use tm_identity::store::MemoryKeyProvider;
    use tm_workgroup::{MemoryGroupSecretStore, NetworkConfig};

    #[test]
    fn tunnel_config_requires_a_separate_identity_and_ca() {
        let local = DeviceId::from_bytes([1; 32]);
        let server = tm_identity::device_key::DeviceKey::from_seed_bytes(&[2; 32])
            .device_id()
            .to_string();
        let tunnel = parse_tunnel(
            Some(&server),
            Some("192.168.0.10:18765，[2001:db8::1]:18765\n192.168.0.10:18765"),
            local,
        )
        .unwrap()
        .unwrap();
        assert_eq!(tunnel.addresses.len(), 2);
        assert!(parse_tunnel(Some(&server), Some("0.0.0.0:18765"), local).is_err());
        assert!(parse_tunnel(Some(&server), Some("[fe80::1%2]:18765"), local).is_err());
        assert!(parse_tunnel(Some(&server), None, local).is_err());
        assert!(parse_tunnel(Some(&local.to_string()), Some("192.168.0.10:18765"), local).is_err());

        let mut settings: Settings = serde_json::from_value(serde_json::json!({
            "endpoint": "https://127.0.0.1:18766",
            "username": "example",
            "password": "example-password",
            "group_id": "example-group",
            "backup": false,
        }))
        .unwrap();
        assert!(settings.tunnel.is_none());
        assert!(settings.validate_target().is_ok());
        settings.tunnel = Some(tunnel);
        assert!(settings.validate_target().is_err());
        settings.ca_sha256 = Some("a".repeat(64));
        assert!(settings.validate_target().is_ok());
        settings.endpoint = "https://nas.example.com:18766".into();
        assert!(settings.validate_target().is_err());
    }

    #[tokio::test]
    async fn edits_during_upload_schedule_one_follow_up() {
        let dir = tempfile::tempdir().unwrap();
        let state = workspace(dir.path());
        let nas = &state.nas;
        nas.runtime.lock().unwrap().sync_running = true;
        for _ in 0..10 { nas.workspace_edited(); }
        nas.runtime.lock().unwrap().sync_running = false;
        tokio::time::timeout(Duration::from_millis(100), nas.edited.notified()).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(30), nas.edited.notified()).await.is_err());
    }

    #[tokio::test]
    async fn early_retry_consumes_only_a_pending_failure() {
        let dir = tempfile::tempdir().unwrap();
        let state = workspace(dir.path());
        let nas = &state.nas;
        assert!(!nas.retry_pending(true));
        nas.runtime.lock().unwrap().retry_at = Some(60_000);
        nas.paused.store(PAUSE_NAS, std::sync::atomic::Ordering::Release);
        assert!(!nas.retry_pending(true));
        nas.paused.store(0, std::sync::atomic::Ordering::Release);
        nas.runtime.lock().unwrap().sync_running = true;
        assert!(!nas.retry_pending(false));
        assert!(!nas.runtime.lock().unwrap().recovered_during_sync);
        assert!(!nas.retry_pending(true));
        assert!(nas.runtime.lock().unwrap().recovered_during_sync);
        nas.runtime.lock().unwrap().sync_running = false;
        assert!(nas.retry_pending(false));
        assert!(!nas.retry_pending(true));
        tokio::time::timeout(Duration::from_millis(100), nas.resume.notified()).await.unwrap();
    }

    #[tokio::test]
    async fn backup_acl_is_checked_without_uploading_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let state = workspace(dir.path());
        state.workgroup.create("acl".into(), "admin".into()).await.unwrap();
        let group = state.workgroup.status().unwrap().group_id.unwrap();
        let id = state.nas.device;
        let (base, worker) = mock_server(4, move |n, headers, body, stream| {
            assert!(headers.starts_with(&format!("HEAD /tm/recovery/{id} HTTP/1.1")));
            assert!(body.is_empty());
            let code = ["401 Unauthorized", "403 Forbidden", "200 OK", "200 OK"][n];
            let mime = if n == 2 { "text/html" } else { "application/json" };
            write!(stream,"HTTP/1.1 {code}\r\nContent-Type: {mime}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        state.nas.configure_test(base, group, true);
        let conn = state.nas.update_connection(&state).await.unwrap().unwrap();
        for expected in [false,false,false,true] {
            assert_eq!(conn.check_backup(id).await.is_ok(), expected);
        }
        worker.await.unwrap();
        drop(conn);
        let mut settings = serde_json::from_value::<Settings>(serde_json::to_value(&*state.nas.settings().unwrap()).unwrap()).unwrap();
        settings.password.clear();
        let candidate = Connection::open(Arc::new(settings), &state.nas.root, &state, true).await.unwrap();
        assert!(!candidate.check_backup(id).await.unwrap_err().retryable);
        state.workgroup.stop().await.unwrap();
    }

    #[tokio::test]
    async fn pause_drains_http_preserves_manual_stop_and_rechecks_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let state = workspace(dir.path());
        state.workgroup.create("pause".into(), "admin".into()).await.unwrap();
        let group = state.workgroup.status().unwrap().group_id.unwrap();
        state.nas.configure_test("http://127.0.0.1:18000".into(), group, true);
        let conn = state.nas.update_connection(&state).await.unwrap().unwrap();
        let keys = std::collections::BTreeSet::from(["a".to_owned(),"b".to_owned()]);
        state.nas.sync_done(&conn,vec!["a".to_owned()],None,1000,Some(&keys));
        state.nas.sync_done(&conn,vec!["b".to_owned()],None,2000,Some(&keys));
        assert!(state.nas.acknowledged("a") && state.nas.acknowledged("b"));
        assert!(!state.nas.upload_due("a",120999));
        assert!(state.nas.upload_due("a",121000) && state.nas.upload_due("b",999));
        state.nas.sync_done(&conn,vec![],None,3000,Some(&Default::default()));
        assert!(!state.nas.acknowledged("a"));
        let pause = state.nas.change_pause(&state,false,true);
        tokio::pin!(pause);
        assert!(tokio::time::timeout(Duration::from_millis(25), &mut pause).await.is_err());
        drop(conn);
        assert!(pause.await.unwrap().nas_paused);
        assert!(state.workgroup.status().unwrap().running);
        assert!(state.nas.update_connection(&state).await.unwrap().is_none());
        assert!(state.nas.backup(&state,true).await.is_err());
        assert!(state.nas.change_pause(&state,true,true).await.unwrap().paused);
        assert!(!state.workgroup.status().unwrap().running);
        assert!(state.nas.member_permit().await.is_err());
        let restored = state.nas.change_pause(&state,true,false).await.unwrap();
        assert!(restored.nas_paused && !restored.paused);
        assert!(state.workgroup.status().unwrap().running);
        state.nas.change_pause(&state,false,false).await.unwrap();
        assert!(state.nas.update_connection(&state).await.unwrap().is_some());
        state.workgroup.stop().await.unwrap();
        state.nas.change_pause(&state,true,true).await.unwrap();
        state.nas.change_pause(&state,true,false).await.unwrap();
        assert!(!state.workgroup.status().unwrap().running);
    }

    #[tokio::test]
    async fn health_probe_checks_service_without_sending_account_credentials() {
        let local = tempfile::tempdir().unwrap();
        let state = workspace(local.path());
        state
            .workgroup
            .create("NAS probe".into(), "admin".into())
            .await
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!("http://{}/tm", listener.local_addr().unwrap());
        let worker = tokio::task::spawn_blocking(move || {
            let started = std::time::Instant::now();
            let (mut stream, _) = loop {
                match listener.accept() {
                    Ok(conn) => break conn,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            started.elapsed() < Duration::from_secs(5),
                            "probe timed out"
                        );
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("{error}"),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut reader = BufReader::new(&mut stream);
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                request.push(line);
            }
            assert!(request[0].starts_with("GET /tm/healthz "));
            assert!(
                !request
                    .iter()
                    .any(|line| line.to_ascii_lowercase().starts_with("authorization:"))
            );
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nok\n")
                .unwrap();
        });
        let group_id = state.workgroup.status().unwrap().group_id.unwrap();
        state.nas.configure_test(endpoint, group_id, false);
        let connection = state.nas.update_connection(&state).await.unwrap().unwrap();
        connection.probe().await.unwrap();
        worker.await.unwrap();
        state.workgroup.stop().await.unwrap();
    }

    #[tokio::test]
    async fn tunnel_stays_available_between_requests_and_restarts_with_workgroup() {
        let local = tempfile::tempdir().unwrap();
        let state = workspace(local.path());
        state
            .workgroup
            .create("NAS tunnel".into(), "admin".into())
            .await
            .unwrap();
        let group_id = state.workgroup.status().unwrap().group_id.unwrap();
        let service = tm_identity::device_key::DeviceKey::from_seed_bytes(&[3; 32]).device_id();
        state.nas.apply_settings(
            Some(Settings {
                endpoint: "https://127.0.0.1:18766".into(),
                username: "test-user".into(),
                password: Zeroizing::new("test-password".into()),
                group_id,
                backup: false,
                workspace_sync: false,
                ca_sha256: Some("a".repeat(64)),
                tunnel: Some(TunnelSettings {
                    device_id: service,
                    addresses: vec!["[::1]:18765".parse().unwrap()],
                }),
            }),
            false,
        );
        let first = state
            .nas
            .maintain_tunnel(&state, None)
            .await
            .unwrap()
            .unwrap();
        let second = state
            .nas
            .maintain_tunnel(&state, None)
            .await
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(state.workgroup.status().unwrap().connected_peers.len(), 0);
        state.workgroup.stop().await.unwrap();
        assert!(
            state
                .nas
                .maintain_tunnel(&state, None)
                .await
                .unwrap()
                .is_none()
        );
        state.workgroup.start().await.unwrap();
        let restarted = state
            .nas
            .maintain_tunnel(&state, None)
            .await
            .unwrap()
            .unwrap();
        assert!(!Arc::ptr_eq(&first, &restarted));
        drop((first,second));
        state.nas.change_pause(&state,false,true).await.unwrap();
        assert!(tokio::net::TcpStream::connect(restarted.addr()).await.is_err());
        assert!(state.nas.maintain_tunnel(&state,None).await.unwrap().is_none());
        state.nas.change_pause(&state,false,false).await.unwrap();
        assert!(state.nas.maintain_tunnel(&state,None).await.unwrap().is_some());
        state.nas.apply_settings(None, false);
        assert!(
            state
                .nas
                .maintain_tunnel(&state, None)
                .await
                .unwrap()
                .is_none()
        );
        state.workgroup.stop().await.unwrap();
    }

    pub(crate) fn workspace(root: &Path) -> AppState {
        // A workspace bootstraps SQLite before opening its QUIC socket. Windows
        // can otherwise reissue that ephemeral port to a parallel test.
        static ASSIGNED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<u16>>> =
            std::sync::OnceLock::new();
        let assigned = ASSIGNED.get_or_init(Default::default);
        let mut reservations = Vec::new();
        let port = loop {
            let socket = std::net::UdpSocket::bind("[::1]:0").unwrap();
            let port = socket.local_addr().unwrap().port();
            if assigned.lock().unwrap().insert(port) {
                break port;
            }
            reservations.push(socket);
        };
        AppState::bootstrap_with_group_provider(
            &root.join("teammanager.db"),
            &MemoryKeyProvider::new(),
            Arc::new(MemoryGroupSecretStore::default()),
            NetworkConfig {
                port,
                bind_ip: std::net::Ipv6Addr::LOCALHOST,
                advertised_ip: Some(std::net::Ipv6Addr::LOCALHOST),
                allow_loopback: true,
                ..Default::default()
            },
        )
        .unwrap()
    }

    pub(crate) fn request(stream: &mut TcpStream) -> (String, Vec<u8>) {
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        let mut reader = BufReader::new(stream);
        let mut request = String::new();
        let mut size = 0;
        loop {
            let mut line = String::new();
            assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                size = value.trim().parse().unwrap();
            }
            request.push_str(&line);
        }
        assert!(request.contains("authorization: Basic dGVzdC11c2VyOnRlc3QtcGFzc3dvcmQ=\r\n"));
        let mut body = vec![0; size];
        reader.read_exact(&mut body).unwrap();
        (request, body)
    }

    pub(crate) fn mock_server(
        count: usize,
        mut respond: impl FnMut(usize, &str, Vec<u8>, &mut TcpStream) + Send + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}/tm", listener.local_addr().unwrap());
        let worker = tokio::task::spawn_blocking(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            for index in 0..count {
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(std::time::Instant::now() < deadline, "request timed out");
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("{error}"),
                    }
                };
                let (headers, body) = request(&mut stream);
                respond(index, &headers, body, &mut stream);
            }
        });
        (base, worker)
    }

    #[tokio::test]
    async fn nas_backup_retries_valid_snapshot_and_checks_admin_identity() {
        let temp = tempfile::tempdir().unwrap();
        let state = workspace(&temp.path().join("admin"));
        state
            .workgroup
            .create("NAS 测试".into(), "管理员".into())
            .await
            .unwrap();
        let group_id = eligible_group(&state, true).unwrap().unwrap();
        let expected_group = group_id.clone();
        let device = state.device_id;
        let (base, server) = mock_server(2, move |index, headers, body, stream| {
            let digest = ota_package::hash(body.as_slice()).unwrap();
            assert!(headers.starts_with(&format!("PUT /tm/backups/{device}/{digest}.sqlite3 ")));
            assert!(headers.contains("content-type: application/octet-stream"));
            let mut uploaded = tempfile::NamedTempFile::new().unwrap();
            uploaded.write_all(&body).unwrap();
            tm_storage::backup::validate_file(uploaded.path()).unwrap();
            let database = rusqlite::Connection::open(uploaded.path()).unwrap();
            let actual_group: String = database
                .query_row(
                    "SELECT group_id FROM workgroup_state WHERE singleton=1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(actual_group, expected_group);
            let status = if index == 0 {
                "503 Service Unavailable"
            } else {
                "201 Created"
            };
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        state
            .nas
            .configure_test(base.clone(), group_id.clone(), true);
        assert!(state.nas.backup(&state, false).await.is_err());
        assert!(state.nas.status(&state).unwrap().backup_error.is_some());
        state.nas.backup(&state, false).await.unwrap();
        server.await.unwrap();
        let status = state.nas.status(&state).unwrap();
        assert!(status.uploaded_at_ms.is_some());
        assert!(status.backup_error.is_none());
        state
            .nas
            .configure_test(base.clone(), group_id.clone(), true);
        assert_eq!(
            state.nas.status(&state).unwrap().uploaded_at_ms,
            status.uploaded_at_ms
        );
        state.nas.backup(&state, false).await.unwrap();
        let member = workspace(&temp.path().join("member"));
        member
            .workgroup
            .join_with_invitation(
                None,
                "成员".into(),
                state.workgroup.invitation().await.unwrap(),
            )
            .await
            .unwrap();
        member.nas.configure_test(base, group_id.clone(), true);
        assert!(member.nas.status(&member).unwrap().updates_enabled);
        assert!(!member.nas.status(&member).unwrap().backup_enabled);
        assert!(member.nas.backup(&member, true).await.is_err());
        assert!(Snapshot::create(temp.path(), &member.store, &group_id, member.device_id).is_err());
        member.shutdown().await.unwrap();
        state.shutdown().await.unwrap();
    }

    #[test]
    fn endpoints_disallow_plaintext_remote_and_embedded_secrets() {
        assert!(endpoint("https://nas.example.com:18766/team").is_ok());
        assert!(endpoint("http://127.0.0.1:18766").is_ok());
        assert!(endpoint("http://192.168.1.2:18766").is_err());
        assert!(endpoint("https://user:secret@nas.example.com").is_err());
        assert!(endpoint("https://nas.example.com/?token=secret").is_err());
        assert!(parse_ca(b"-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----").is_err());
        assert!(ca_path(Path::new("nas"), "../unsafe").is_err());
    }

    #[tokio::test]
    async fn nas_backup_pauses_persistent_failures_and_allows_manual_retry() {
        let temp = tempfile::tempdir().unwrap();
        let state = workspace(temp.path());
        state
            .workgroup
            .create("备份重试".into(), "管理员".into())
            .await
            .unwrap();
        let group_id = eligible_group(&state, true).unwrap().unwrap();
        let (base, server) = mock_server(4, move |index, _, _, stream| {
            let status = [
                "401 Unauthorized",
                "403 Forbidden",
                "507 Insufficient Storage",
                "204 No Content",
            ][index];
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        state.nas.configure_test(base, group_id, true);
        let assert_paused = |retry_at| {
            let status = state.nas.status(&state).unwrap();
            assert!(status.backup_paused);
            assert!(status.backup_error.is_some());
            assert_eq!(status.retry_at_ms.is_some(), retry_at);
        };
        assert!(state.nas.backup(&state, false).await.is_err());
        assert_paused(false);
        let settings = state.nas.settings().unwrap();
        let serialized = serde_json::to_vec(settings.as_ref()).unwrap();
        state
            .nas
            .apply_settings(Some(serde_json::from_slice(&serialized).unwrap()), true);
        assert_paused(false);
        state.nas.backup(&state, false).await.unwrap();
        assert!(state.nas.backup(&state, true).await.is_err());
        assert_paused(false);
        state.nas.backup(&state, false).await.unwrap();
        assert!(state.nas.backup(&state, true).await.is_err());
        assert_paused(true);
        state.nas.backup(&state, false).await.unwrap();
        state.nas.backup(&state, true).await.unwrap();
        server.await.unwrap();
        let status = state.nas.status(&state).unwrap();
        assert!(!status.backup_paused);
        assert!(status.uploaded_at_ms.is_some());
        state.shutdown().await.unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a normal Windows user credential store"]
    fn nas_windows_credentials_roundtrip() {
        let root = tempfile::tempdir().unwrap();
        let device = tm_identity::device_key::DeviceKey::generate().device_id();
        let nas = Nas::new(root.path(), device);
        struct Cleanup(DeviceId);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = keyring::Entry::new("TeamManager NAS", &self.0.to_string())
                    .and_then(|entry| entry.delete_credential());
            }
        }
        assert!(matches!(
            nas.entry().unwrap().get_secret(),
            Err(keyring::Error::NoEntry)
        ));
        let _cleanup = Cleanup(device);
        nas.store_credentials(&Settings {
            endpoint: "https://localhost:18766/".into(),
            username: "nas-validation".into(),
            password: Zeroizing::new("disposable-keyring-validation".into()),
            group_id: "disposable".into(),
            backup: true,
            workspace_sync: false,
            ca_sha256: Some("a".repeat(64)),
            tunnel: None,
        })
        .unwrap();
        let mut restarted = Nas::new(root.path(), device);
        restarted.load_credentials();
        let settings = restarted.settings().unwrap();
        assert!(restarted.persistent);
        assert_eq!(settings.username, "nas-validation");
        assert!(settings.password.as_str() == "disposable-keyring-validation");
        assert_eq!(settings.ca_sha256.as_deref(), Some("a".repeat(64).as_str()));
    }
}

#[cfg(all(test,windows))]
#[tokio::test]
#[ignore="requires the existing administrator identity and a pinned production profile"]
async fn signed_production_readback(){
    use tm_identity::store::{KeyringKeyProvider,SecretKeyProvider};
    let profile:PublicProfile=serde_json::from_str(option_env!("TM_NAS_PUBLIC_PROFILE").unwrap()).unwrap();
    let signer=KeyringKeyProvider::team_manager_default().load().unwrap().unwrap();
    assert_eq!(signer.device_id(),profile.admin);
    let _=rustls::crypto::ring::default_provider().install_default();
    // Optional remote readback. Use the existing device's NAS transport on a
    // private copy, without starting the normal sync, backup or update workers.
    let mut remote=None;
    let mut channel=None;
    let base;
    if let Some(db)=std::env::var_os("TM_READBACK_SNAPSHOT") {
        let tmp=tempfile::tempdir().unwrap();
        let path=tmp.path().join("teammanager.db");
        std::fs::copy(db,&path).unwrap();
        let state=AppState::bootstrap(&path).unwrap();
        assert_eq!(state.device_key.device_id(),profile.admin);
        let tunnel=parse_tunnel(Some(&profile.service.to_string()),Some(&profile.addresses),profile.admin).unwrap().unwrap();
        state.workgroup.set_nas_service(Some(profile.service));
        state.workgroup.start().await.unwrap();
        let forward=nas_tunnel::forward_with_signals(
            state.workgroup.direct_endpoint().unwrap(),profile.service,tunnel.addresses,
            state.workgroup.nas_inbox(),Some(state.device_key.clone()),None
        ).await.unwrap();
        assert!(forward.addr().ip().is_loopback());
        assert!(forward.wait_ready(Duration::from_secs(65)).await,"QUIC not connected");
        base=endpoint(&format!("https://127.0.0.1:{}/",forward.addr().port())).unwrap();
        channel=Some(Arc::new(forward));
        remote=Some((state,tmp));
        eprintln!("Authenticated QUIC channel ready");
    } else {
        base=endpoint(&std::env::var("TM_READBACK_URL").expect("Set TM_READBACK_URL for direct HTTPS readback")).unwrap();
    }
    let settings=Settings{endpoint:base.to_string(),username:profile.admin.to_string(),password:Zeroizing::new(String::new()),
        group_id:profile.group.clone(),backup:false,workspace_sync:true,ca_sha256:None,tunnel:None};
    let conn=Connection{
        client:Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .tls_certs_only(parse_ca(profile.ca.as_bytes()).unwrap()).timeout(Duration::from_secs(150)).build().unwrap(),
        base,settings:Arc::new(settings),signer:Some(Arc::new(signer)),beta_signer:None,_forward:channel,_network:Arc::new(tokio::sync::RwLock::new(())).read_owned().await
    };
    let bytes=serde_json::to_vec(&serde_json::json!({"device":profile.admin,"version":[0,0],"known":[],"operations":[]})).unwrap();
    let reply=conn.authenticated(reqwest::Method::POST,&["sync",&profile.group],&bytes).await.unwrap()
        .header("Content-Type","application/json").body(bytes).send().await.unwrap().error_for_status().unwrap();
    let doc:serde_json::Value=serde_json::from_slice(&reply.bytes().await.unwrap()).unwrap();
    let roster:serde_json::Value=serde_json::from_str(doc["roster"].as_str().unwrap()).unwrap();
    assert_eq!(roster["admin"],profile.admin.to_string());
    if std::env::var("TM_SIGNED_SHA").as_deref() == Ok("preflight") {
        assert!(remote.is_none());
        return;
    }
    let raw=doc["base"].as_str().unwrap();
    let base:serde_json::Value=serde_json::from_str(raw).unwrap();
    eprintln!("device-only readback roster={} revision={} sha256={}",roster["revision"],base["revision"],ota_package::hash(raw.as_bytes()).unwrap());
    let mut packages = vec![("release.tmupdate", std::env::var("TM_SIGNED_SHA").unwrap())];
    if let Ok(digest) = std::env::var("TM_SIGNED_LINUX_SHA") {
        packages.push(("linux-x86_64/release.tmupdate", digest));
    }
    for (path, digest) in packages {
        let part = conn.get_update(path).await.unwrap().header(header::RANGE, "bytes=0-255")
            .send().await.unwrap();
        assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
        let prefix = part.bytes().await.unwrap();
        let pkg = conn.get_update(path).await.unwrap().send().await.unwrap()
            .error_for_status().unwrap().bytes().await.unwrap();
        assert_eq!(prefix.as_ref(), &pkg[..256]);
        assert_eq!(ota_package::hash(pkg.as_ref()).unwrap(), digest);
        eprintln!("device-only OTA {path} range and complete {} bytes match", pkg.len());
    }
    if let Some((state,_tmp))=remote { state.workgroup.stop().await.unwrap(); }
}
