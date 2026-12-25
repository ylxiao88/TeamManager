use crate::{
    content::{self, ContentPeer, ContentRequest, ContentService},
    edit_presence::PresenceLease,
    model::{AUTHORIZATION_WITHOUT_EXPIRY, Invitation, MAX_MEMBERS, MAX_MESSAGE, now_ms, validate_name},
    *,
};
use iroh::{
    Endpoint, EndpointAddr, Watcher,
    endpoint::{Connection, RelayMode, presets},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tm_core::{device::DeviceId, ids::MemberId};
use tm_identity::device_key::DeviceKey;
use tm_storage::{db::SqliteStore, workgroup::GroupBinding};
use tokio::sync::{Notify, Semaphore};
use zeroize::Zeroizing;

mod nas_profile;
pub use nas_profile::NasProfile;
use nas_profile::{ProfileCache, SignedProfile};

// Leave the legacy roster budget intact even for a 64 KiB PEM with escaped newlines.
const MAX_GROUP_FRAME: usize = MAX_MESSAGE + 136 * 1024;
const PEER_VERSION_CACHE: &str = "peer_versions";

#[derive(Clone, Debug, Serialize)]
pub struct WorkgroupStatus {
    pub configured: bool,
    pub running: bool,
    pub endpoint_started: bool,
    pub address_ready: bool,
    pub candidate_addresses: Vec<SocketAddr>,
    pub last_stage: String,
    pub quarantined: bool,
    pub port: u16,
    pub group_id: Option<String>,
    pub name: Option<String>,
    pub admin: Option<DeviceId>,
    pub is_admin: bool,
    pub revision: u64,
    pub valid_until_ms: Option<i64>,
    pub authorization_does_not_expire: bool,
    pub local_member_id: Option<MemberId>,
    pub members: Vec<GroupMember>,
    pub connected_peers: Vec<DeviceId>,
    pub peer_versions: HashMap<DeviceId, ClientVersions>,
    pub local_versions: ClientVersions,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ClientVersions {
    pub software: Option<String>,
    pub data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operating_system: Option<String>,
}

fn operating_system_label(value: &str) -> Option<&'static str> {
    match value {
        "Windows" => Some("Windows"),
        "Ubuntu" => Some("Ubuntu"),
        "Linux" => Some("Linux"),
        _ => None,
    }
}

impl ClientVersions {
    fn parse(value: &serde_json::Value) -> Self {
        let version = |key, max_len| {
            value
                .get(key)
                .and_then(serde_json::Value::as_str)
                .filter(|text| {
                    !text.is_empty()
                        && text.len() <= max_len
                        && text
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'+'))
                })
                .map(str::to_owned)
        };
        Self {
            software: version("software", 40),
            data: version("data", 32),
            operating_system: value.get("operating_system")
                .and_then(serde_json::Value::as_str)
                .and_then(operating_system_label)
                .map(str::to_owned),
        }
    }

    fn load(store: &SqliteStore, roster: &SignedRoster) -> HashMap<DeviceId, Self> {
        let raw = match store.collaboration_local_get(&roster.roster.group_id, PEER_VERSION_CACHE) {
            Ok(Some(raw)) => raw,
            Ok(None) => return HashMap::new(),
            Err(error) => {
                tracing::warn!(%error, "读取设备版本缓存失败");
                return HashMap::new();
            }
        };
        let Ok(entries) = serde_json::from_str::<serde_json::Value>(&raw) else {
            tracing::warn!("设备版本缓存格式无效");
            return HashMap::new();
        };
        roster
            .roster
            .members
            .iter()
            .filter(|member| !member.revoked)
            .filter_map(|member| {
                let versions = Self::parse(entries.get(member.device_id.to_string())?);
                (versions.software.is_some() || versions.data.is_some() || versions.operating_system.is_some())
                    .then_some((member.device_id, versions))
            })
            .collect()
    }
}

#[derive(Default)]
struct LocalVersions {
    software: Option<String>,
    data: Option<(String, String)>,
    operating_system: Option<String>,
}

impl LocalVersions {
    fn for_group(&self, group: Option<&str>) -> ClientVersions {
        ClientVersions {
            software: self.software.clone(),
            operating_system: self.operating_system.clone(),
            data: self
                .data
                .as_ref()
                .filter(|(id, _)| Some(id.as_str()) == group)
                .map(|(_, version)| version.clone()),
        }
    }
}

struct DialGuard<'a>(&'a Manager, u64, DeviceId);
impl Drop for DialGuard<'_> {
    fn drop(&mut self) {
        self.0.dialing.lock().unwrap().remove(&(self.1, self.2));
    }
}

struct PeerSession {
    initiator: DeviceId,
    connection: Connection,
    edit_presence: Option<PresenceLease>,
}

pub struct Manager {
    store: Arc<SqliteStore>,
    key: Arc<DeviceKey>,
    secrets: Arc<dyn GroupSecretStore>,
    config: Mutex<NetworkConfig>,
    state: Mutex<Option<SignedRoster>>,
    endpoint: Mutex<Option<Endpoint>>,
    nas_inbox: Arc<nas_tunnel::Inbox>,
    discovery: Mutex<discovery::Discovery>,
    profile: Mutex<ProfileCache>,
    nas_service: Mutex<Option<DeviceId>>,
    sessions: Mutex<HashMap<DeviceId, PeerSession>>,
    dialing: Mutex<std::collections::HashSet<(u64, DeviceId)>>,
    dial_cursor: AtomicU64,
    peer_version_cache: Mutex<HashMap<DeviceId, ClientVersions>>,
    versions: Mutex<LocalVersions>,
    edit_presence: Mutex<(u64, Option<(String, PresenceLease)>)>,
    edit_presence_changed: tokio::sync::watch::Sender<()>,
    lifecycle: tokio::sync::Mutex<()>,
    operation: Arc<tokio::sync::Mutex<()>>,
    content: Mutex<Option<Arc<dyn ContentService>>>,
    content_limits: Arc<Semaphore>,
    content_connections: Mutex<HashMap<usize, (DeviceId, Connection)>>,
    background: Mutex<Option<tokio::task::JoinHandle<()>>>,
    generation: AtomicU64,
    profile_retry: Mutex<HashMap<DeviceId, (Instant, Duration)>>,
    admin_redial: std::sync::atomic::AtomicBool,
    limits: Arc<Semaphore>,
    rate: Mutex<(i64, u32)>,
    wake: Notify,
    last_error: Mutex<Option<String>>,
    last_stage: Mutex<&'static str>,
}

#[derive(Serialize, Deserialize)]
struct Enrollment {
    #[serde(default)]
    accepts_profile: bool,
    group_id: String,
    name: String,
    epoch: u64,
    secret: [u8; 32],
    device_id: DeviceId,
    member_id: MemberId,
    display_name: String,
    addresses: Vec<SocketAddr>,
    #[serde(default)]
    refresh_only: bool,
}
impl Drop for Enrollment {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.secret.zeroize();
    }
}
#[derive(Serialize, Deserialize)]
struct EnrollmentReply {
    #[serde(flatten)]
    signed: SignedRoster,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nas: Option<SignedProfile>,
}
#[derive(Serialize, Deserialize)]
struct GroupWire {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nas_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nas: Option<SignedProfile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    hints: Vec<discovery::Hint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    callback: Option<discovery::Hint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    via: Vec<discovery::Hint>,
    device_id: DeviceId,
    member_id: MemberId,
    roster: SignedRoster,
    #[serde(default)]
    local_addresses: Vec<SocketAddr>,
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    versions: serde_json::Value,
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    edit_presence: serde_json::Value,
}

struct ContentConnection<'a> {
    manager: &'a Manager,
    id: usize,
}

impl Drop for ContentConnection<'_> {
    fn drop(&mut self) {
        self.manager
            .content_connections
            .lock()
            .unwrap()
            .remove(&self.id);
    }
}

impl Manager {
    pub fn new(
        store: Arc<SqliteStore>,
        key: Arc<DeviceKey>,
        secrets: Arc<dyn GroupSecretStore>,
        mut config: NetworkConfig,
    ) -> Result<Arc<Self>> {
        if let Some(port) = store.workgroup_port()? {
            config.port = port;
        }
        Self::validate_config(&config)?;
        let state = store
            .load_workgroup()?
            .map(|json| {
                serde_json::from_str::<SignedRoster>(&json)
                    .map_err(|_| WorkgroupError::Storage("工作组授权记录损坏".into()))
            })
            .transpose()?;
        if let Some(s) = &state {
            s.verify(s.roster.admin, &s.roster.group_id, &config)?;
        }
        let profile = state.as_ref().map(|s| ProfileCache::load(&store, &s.roster))
            .transpose()?.unwrap_or_default();
        let peer_version_cache = state
            .as_ref()
            .map(|roster| ClientVersions::load(&store, roster))
            .unwrap_or_default();
        Ok(Arc::new(Self {
            store,
            key,
            secrets,
            config: Mutex::new(config),
            state: Mutex::new(state),
            endpoint: Mutex::new(None),
            nas_inbox: Arc::default(),
            discovery: Mutex::default(),
            profile: Mutex::new(profile),
            nas_service: Mutex::default(),
            sessions: Mutex::new(HashMap::new()),
            dialing: Mutex::default(),
            dial_cursor: AtomicU64::new(0),
            peer_version_cache: Mutex::new(peer_version_cache),
            versions: Mutex::default(),
            edit_presence: Mutex::default(),
            edit_presence_changed: tokio::sync::watch::Sender::new(()),
            lifecycle: tokio::sync::Mutex::new(()),
            operation: Arc::new(tokio::sync::Mutex::new(())),
            content: Mutex::new(None),
            content_limits: Arc::new(Semaphore::new(4)),
            content_connections: Mutex::new(HashMap::new()),
            background: Mutex::new(None),
            generation: AtomicU64::new(0),
            profile_retry: Mutex::default(),
            admin_redial: false.into(),
            limits: Arc::new(Semaphore::new(MAX_MEMBERS)),
            rate: Mutex::new((0, 0)),
            wake: Notify::new(),
            last_error: Mutex::new(None),
            last_stage: Mutex::new("stopped"),
        }))
    }
    fn validate_config(c: &NetworkConfig) -> Result<()> {
        if c.port == 0
            || c.retry_interval < Duration::from_millis(50)
            || c.authorization_ttl.is_some_and(|ttl| {
                ttl < Duration::from_secs(1) || ttl > Duration::from_secs(30 * 86400)
            })
        {
            return Err(WorkgroupError::Invalid("工作组网络配置无效".into()));
        }
        if !c.bind_ip.is_unspecified()
            && !c.accepts_address(SocketAddr::new(c.bind_ip.into(), c.port))
        {
            return Err(WorkgroupError::Invalid("仅允许全局 IPv6 地址".into()));
        }
        if c.advertised_ip
            .is_some_and(|ip| !c.accepts_address(SocketAddr::new(ip.into(), c.port)))
        {
            return Err(WorkgroupError::Invalid("公告地址必须为全局 IPv6".into()));
        }
        Ok(())
    }
    pub fn set_nas_service(&self, service: Option<DeviceId>) {
        let mut current = self.nas_service.lock().unwrap();
        if *current != service {
            self.discovery.lock().unwrap().clear_callbacks();
            *current = service;
        }
    }
    pub fn direct_endpoint(&self) -> Option<Endpoint> {
        self.endpoint.lock().unwrap().clone()
    }
    pub fn nas_inbox(&self) -> Arc<nas_tunnel::Inbox> {
        self.nas_inbox.clone()
    }

    #[cfg(feature = "test-support")]
    pub fn bind_test_interface(&self, ip: std::net::Ipv6Addr) -> Result<()> {
        assert!(self.direct_endpoint().is_none());
        let mut c = self.config();
        c.bind_ip = ip;
        c.advertised_ip = Some(ip);
        Self::validate_config(&c)?;
        *self.config.lock().unwrap() = c;
        Ok(())
    }

    #[cfg(feature = "test-support")]
    pub fn test_nas_path(&self) -> Option<SocketAddr> {
        let pin = (*self.nas_service.lock().unwrap())?;
        self.nas_inbox.active(pin)?.paths().iter().find_map(|p| match p.remote_addr() {
            iroh::TransportAddr::Ip(a) if p.is_selected() => Some(*a),
            _ => None,
        })
    }

    #[cfg(feature = "test-support")]
    pub fn test_callback_attempt(&self, id: DeviceId, addr: SocketAddr) -> bool {
        self.discovery.lock().unwrap().attempted(id, addr)
    }

    fn config(&self) -> NetworkConfig {
        self.config.lock().unwrap().clone()
    }
    fn state(&self) -> Result<SignedRoster> {
        self.state
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| WorkgroupError::Invalid("尚未创建或加入工作组".into()))
    }
    fn check_quarantine(&self) -> Result<()> {
        if self.store.workgroup_is_quarantined()? {
            Err(WorkgroupError::Quarantined)
        } else {
            Ok(())
        }
    }
    pub fn has_group(&self) -> bool {
        self.state.lock().unwrap().is_some()
    }
    pub fn set_content_service(&self, service: Arc<dyn ContentService>) {
        *self.content.lock().unwrap() = Some(service);
    }

    pub fn set_software_version(&self, version: &str) {
        self.versions.lock().unwrap().software = Some(version.to_owned());
    }

    /// A resident administrator may also initiate normal authenticated group sessions.
    pub fn enable_admin_redial(&self) {
        self.admin_redial.store(true, Ordering::Relaxed);
    }

    pub fn set_operating_system(&self, name: &str) {
        self.versions.lock().unwrap().operating_system =
            operating_system_label(name).map(str::to_owned);
    }

    pub fn remember_data_version(&self, group: &str, version: String) {
        self.versions.lock().unwrap().data = Some((group.to_owned(), version));
    }

    fn content_peer(
        &self,
        peer: DeviceId,
        generation: u64,
        peer_transfer: bool,
    ) -> Result<ContentPeer> {
        self.check_quarantine()?;
        let signed = self.state()?;
        if self.generation.load(Ordering::SeqCst) != generation
            || (!peer_transfer && signed.roster.admin != self.key.device_id())
            || !signed.roster.authorization_is_current()
            || signed.active_member(self.key.device_id()).is_none()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        signed
            .active_member(peer)
            .ok_or(WorkgroupError::Unauthorized)?;
        Ok(ContentPeer {
            group_id: signed.roster.group_id.clone(),
            device_id: peer,
            is_admin: peer == signed.roster.admin,
            active_devices: signed
                .roster
                .members
                .iter()
                .filter(|member| !member.revoked)
                .map(|member| member.device_id)
                .collect(),
        })
    }

    pub fn sync_roster(&self) -> Result<SignedRoster> {
        Ok(self.wire()?.roster)
    }

    pub async fn receive_sync_roster(&self, incoming: SignedRoster) -> Result<()> {
        let _gate = self.operation.lock().await;
        let current = self.sync_roster()?;
        if !incoming.roster.authorization_is_current()
            || incoming.roster.group_id != current.roster.group_id
            || incoming.roster.admin != current.roster.admin {
            return Err(WorkgroupError::Unauthorized);
        }
        self.publish(incoming)?;
        self.local_content_peer().map(|_| ())
    }

    pub fn local_content_peer(&self) -> Result<ContentPeer> {
        self.content_peer(
            self.key.device_id(),
            self.generation.load(Ordering::SeqCst),
            true,
        )
    }

    pub async fn set_edit_presence(&self, group: &str, sequence: u64, cell: Option<PresenceCell>) -> Result<bool> {
        let _gate = self.operation.lock().await;
        let peer = self.local_content_peer()?;
        if peer.group_id != group || cell.as_ref().is_some_and(|cell| !cell.valid()) {
            return Err(WorkgroupError::Unauthorized);
        }
        let now = Instant::now();
        let mut current = self.edit_presence.lock().unwrap();
        if sequence <= current.0 {
            return Ok(false);
        }
        let changed = current.1.as_ref().filter(|(id, _)| id == group)
            .and_then(|(_, lease)| lease.report(now)).map(|report| report.cell) != cell;
        *current = (sequence, cell.map(|cell| (group.to_owned(), PresenceLease::local(cell, now))));
        if changed {
            self.edit_presence_changed.send_replace(());
        }
        Ok(true)
    }

    pub fn peer_edit_presence(&self, group: &str) -> Result<Vec<(DeviceId, PresenceReport)>> {
        self.check_quarantine()?;
        let state = self.state.lock().unwrap();
        let roster = state.as_ref().filter(|roster| roster.roster.group_id == group
            && roster.roster.authorization_is_current()
            && roster.active_member(self.key.device_id()).is_some()).ok_or(WorkgroupError::Unauthorized)?;
        let now = Instant::now();
        Ok(self.sessions.lock().unwrap().iter().filter_map(|(id, session)| {
            roster.active_member(*id)?;
            let report = session.edit_presence.as_ref()?.report(now)?;
            Some((*id, report))
        }).collect())
    }

    // Hold the same gate as roster/revocation changes through the authoritative commit,
    // including if the caller disconnects or stops waiting for the worker.
    async fn handle_content(
        &self,
        peer: DeviceId,
        generation: u64,
        request: ContentRequest,
    ) -> Result<Vec<u8>> {
        let gate = self.operation.clone().lock_owned().await;
        let peer = self.content_peer(
            peer,
            generation,
            request.permits_member_target(),
        )?;
        let service = self
            .content
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| WorkgroupError::Invalid("工作组内容服务未启用".into()))?;
        tokio::task::spawn_blocking(move || {
            let _gate = gate;
            service.handle(peer, request)
        })
        .await
        .map_err(|_| WorkgroupError::Storage("工作组内容处理失败".into()))?
    }

    pub async fn request_content(&self, request: ContentRequest) -> Result<Vec<u8>> {
        self.request_content_to(None, None, request).await
    }

    pub async fn request_content_in_group(&self, group: &str, request: ContentRequest) -> Result<Vec<u8>> {
        self.request_content_to(Some(group), None, request).await
    }

    pub async fn request_peer_messages(&self, device: DeviceId) -> Result<Vec<u8>> {
        self.request_content_to(None, Some(device), ContentRequest::PeerMessages)
            .await
    }

    pub async fn request_peer_operations(&self, device: DeviceId, known: Vec<String>) -> Result<Vec<u8>> {
        self.request_content_to(None, Some(device), ContentRequest::PeerOperations { known }).await
    }

    pub async fn request_peer_baseline(&self, device: DeviceId, known_revision: u64, known_receipt: u64) -> Result<Vec<u8>> {
        self.request_content_to(None, Some(device), ContentRequest::PeerBaseline { known_revision, known_receipt }).await
    }

    pub async fn request_update_from_peer(&self, device: DeviceId, request: ContentRequest) -> Result<Vec<u8>> {
        if !request.permits_update_peer() {
            return Err(WorkgroupError::Unauthorized);
        }
        self.request_content_to(None, Some(device), request).await
    }

    async fn request_content_to(
        &self,
        group: Option<&str>,
        target: Option<DeviceId>,
        request: ContentRequest,
    ) -> Result<Vec<u8>> {
        self.check_quarantine()?;
        let roster = self.state()?;
        if group.is_some_and(|group| group != roster.roster.group_id) {
            return Err(WorkgroupError::Unauthorized);
        }
        let local = self.key.device_id();
        let generation = self.generation.load(Ordering::SeqCst);
        let target = target.unwrap_or(roster.roster.admin);
        if target == local {
            return self.handle_content(local, generation, request).await;
        }
        if !roster.roster.authorization_is_current() || roster.active_member(local).is_none() {
            return Err(WorkgroupError::Unauthorized);
        }
        let recipient = roster
            .active_member(target)
            .ok_or(WorkgroupError::Unauthorized)?;
        let bytes = serde_json::to_vec(&request)
            .map_err(|_| WorkgroupError::Invalid("请求编码失败".into()))?;
        if bytes.len() > content::REQUEST_LIMIT {
            return Err(WorkgroupError::Invalid("共享编辑请求过大".into()));
        }
        let conn = self
            .connect(recipient.device_id, &recipient.addresses, content::ALPN)
            .await?;
        let response = tokio::time::timeout(Duration::from_secs(30), async {
            let (mut send, mut recv) = conn.open_bi().await.map_err(|_| content_network_error())?;
            send.write_all(&bytes)
                .await
                .map_err(|_| content_network_error())?;
            send.finish().map_err(|_| content_network_error())?;
            recv.read_to_end(content::RESPONSE_LIMIT)
                .await
                .map_err(|_| content_network_error())
        })
        .await
        .map_err(|_| WorkgroupError::Timeout)?;
        conn.close(0u8.into(), b"content received");
        let response = response?;
        self.check_quarantine()?;
        let latest = self.state()?;
        if self.generation.load(Ordering::SeqCst) != generation
            || latest.roster.group_id != roster.roster.group_id
            || !latest.roster.authorization_is_current()
            || latest.active_member(local).is_none()
            || latest.active_member(target).is_none()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        Ok(response)
    }

    async fn serve_content(&self, conn: Connection, peer: DeviceId, generation: u64) -> Result<()> {
        let _connection = {
            let _gate = self.operation.lock().await;
            self.content_peer(peer, generation, true)?;
            let id = conn.stable_id();
            self.content_connections
                .lock()
                .unwrap()
                .insert(id, (peer, conn.clone()));
            ContentConnection { manager: self, id }
        };
        let _permit = self
            .content_limits
            .try_acquire()
            .map_err(|_| content_network_error())?;
        let (mut send, mut recv) = tokio::time::timeout(Duration::from_secs(5), conn.accept_bi())
            .await
            .map_err(|_| WorkgroupError::Timeout)?
            .map_err(|_| content_network_error())?;
        let bytes = tokio::time::timeout(
            Duration::from_secs(5),
            recv.read_to_end(content::REQUEST_LIMIT),
        )
        .await
        .map_err(|_| WorkgroupError::Timeout)?
        .map_err(|_| content_network_error())?;
        let request: ContentRequest =
            serde_json::from_slice(&bytes).map_err(|_| WorkgroupError::Unauthorized)?;
        let peer_transfer = request.permits_member_target();
        let response = self.handle_content(peer, generation, request).await?;
        self.content_peer(peer, generation, peer_transfer)?;
        if response.len() > content::RESPONSE_LIMIT {
            return Err(WorkgroupError::Invalid("共享响应超过容量".into()));
        }
        let roster = self.state()?.roster;
        let send_deadline = if roster.authorization_does_not_expire() {
            Duration::from_secs(25)
        } else {
            let remaining_ms = roster.valid_until_ms.saturating_sub(now_ms()).clamp(0, 25_000);
            Duration::from_millis(remaining_ms as u64)
        };
        tokio::time::timeout(send_deadline, send.write_all(&response))
            .await
            .map_err(|_| WorkgroupError::Timeout)?
            .map_err(|_| content_network_error())?;
        send.finish().map_err(|_| content_network_error())?;
        let _ = tokio::time::timeout(Duration::from_secs(3), send.stopped()).await;
        Ok(())
    }
    pub fn record_error(&self, message: String) {
        *self.last_error.lock().unwrap() = Some(message);
    }
    pub fn quarantine_after_recovery(&self) -> Result<()> {
        self.store.quarantine_workgroup()?;
        self.close_all();
        Ok(())
    }
    pub fn status(&self) -> Result<WorkgroupStatus> {
        let state = self.state.lock().unwrap();
        let r = state.as_ref().map(|s| &s.roster);
        let quarantined = self.store.workgroup_is_quarantined()?;
        let sessions = self.sessions.lock().unwrap();
        let endpoint_started = self.endpoint.lock().unwrap().is_some();
        let candidate_addresses = self.candidates();
        let address_ready = candidate_addresses
            .iter()
            .any(|a| self.config().accepts_address(*a));
        let mut error = self.last_error.lock().unwrap().clone();
        if quarantined {
            error = Some(WorkgroupError::Quarantined.to_string());
        } else if let Some(s) = state.as_ref() {
            if s.active_member(self.key.device_id()).is_none() {
                error = Some("管理员已撤销本机的工作组授权".into());
            } else if !s.roster.authorization_is_current() {
                error = Some("旧工作组授权已过期，请使用管理员的最新邀请更新连接入口".into());
            }
        }
        let peer_versions = state
            .as_ref()
            .filter(|s| !quarantined && s.active_member(self.key.device_id()).is_some())
            .map(|s| {
                let cache = self.peer_version_cache.lock().unwrap();
                s.roster
                    .members
                    .iter()
                    .filter(|member| !member.revoked)
                    .filter_map(|member| {
                        let device = member.device_id;
                        cache.get(&device).cloned().map(|report| (device, report))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(WorkgroupStatus {
            configured: r.is_some(),
            running: endpoint_started,
            endpoint_started,
            address_ready,
            candidate_addresses,
            last_stage: self.last_stage.lock().unwrap().to_string(),
            quarantined,
            port: self.config().port,
            group_id: r.map(|r| r.group_id.clone()),
            name: r.map(|r| r.name.clone()),
            admin: r.map(|r| r.admin),
            is_admin: r.is_some_and(|r| r.admin == self.key.device_id()),
            revision: r.map_or(0, |r| r.revision),
            valid_until_ms: r.map(|r| r.valid_until_ms),
            authorization_does_not_expire: r.is_some_and(Roster::authorization_does_not_expire),
            local_member_id: state
                .as_ref()
                .and_then(|s| s.active_member(self.key.device_id()))
                .map(|m| m.member_id),
            members: r.map_or_else(Vec::new, |r| r.members.clone()),
            connected_peers: sessions
                .iter()
                .filter(|(_, session)| session.connection.close_reason().is_none())
                .map(|(d, _)| *d)
                .collect(),
            peer_versions,
            local_versions: self
                .versions
                .lock()
                .unwrap()
                .for_group(r.map(|r| r.group_id.as_str())),
            last_error: error,
        })
    }
    pub async fn set_port(&self, port: u16) -> Result<()> {
        let _op = self.operation.lock().await;
        let _life = self.lifecycle.lock().await;
        self.check_quarantine()?;
        if self.endpoint.lock().unwrap().is_some() || self.has_group() {
            return Err(WorkgroupError::Invalid(
                "工作组已配置或运行，不能更改端口".into(),
            ));
        }
        let mut c = self.config();
        c.port = port;
        Self::validate_config(&c)?;
        self.store.save_workgroup_port(port)?;
        *self.config.lock().unwrap() = c;
        Ok(())
    }
    pub async fn create(
        self: &Arc<Self>,
        group_name: String,
        display_name: String,
    ) -> Result<WorkgroupStatus> {
        let result = self.create_inner(group_name, display_name).await;
        if result.is_err() && !self.has_group() {
            let _ = self.stop().await;
        }
        if let Err(e) = &result {
            self.record_error(e.to_string());
            tracing::warn!(target: "tm_workgroup::diagnostics", event = "create_failed", stage = "create_failed", error_code = error_code(e));
        }
        result
    }
    async fn create_inner(
        self: &Arc<Self>,
        group_name: String,
        display_name: String,
    ) -> Result<WorkgroupStatus> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        if self.has_group() {
            return Err(WorkgroupError::AlreadyConfigured);
        }
        validate_name(&group_name)?;
        validate_name(&display_name)?;
        self.start_inner(false).await?;
        let addresses = self.addresses_ready().await?;
        let member_id = self
            .store
            .workgroup_device_member(self.key.device_id())?
            .unwrap_or_default();
        let roster = Roster {
            group_id: MemberId::new().to_string(),
            name: group_name.trim().into(),
            admin: self.key.device_id(),
            revision: 1,
            invitation_epoch: 1,
            valid_until_ms: self.expiry(),
            members: vec![GroupMember {
                device_id: self.key.device_id(),
                member_id,
                name: display_name.trim().into(),
                addresses,
                revoked: false,
            }],
        };
        let secret = random_secret()?;
        // Credential first: a DB failure leaves an unused random UUID credential, never a configured group without its key.
        self.secrets.store(&roster.group_id, &secret)?;
        self.publish(SignedRoster::sign(roster, &self.key)?)?;
        self.store.save_workgroup_port(self.config().port)?;
        self.wake.notify_one();
        self.status()
    }
    pub async fn join(
        self: &Arc<Self>,
        group_name: String,
        display_name: String,
        invitation: String,
    ) -> Result<WorkgroupStatus> {
        self.join_with_invitation(Some(group_name), display_name, invitation)
            .await
    }
    pub async fn join_with_invitation(
        self: &Arc<Self>,
        group_name: Option<String>,
        display_name: String,
        invitation: String,
    ) -> Result<WorkgroupStatus> {
        let result = self.join_inner(group_name, display_name, invitation).await;
        if result.is_err() && !self.has_group() {
            let _ = self.stop().await;
        }
        if let Err(e) = &result {
            self.record_error(e.to_string());
            tracing::warn!(target: "tm_workgroup::diagnostics", event = "join_failed", stage = "join_failed", error_code = error_code(e));
        }
        result
    }
    async fn join_inner(
        self: &Arc<Self>,
        group_name: Option<String>,
        display_name: String,
        invitation: String,
    ) -> Result<WorkgroupStatus> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        if self.has_group() {
            return Err(WorkgroupError::AlreadyConfigured);
        }
        if let Some(name) = &group_name {
            validate_name(name)?;
        }
        validate_name(&display_name)?;
        let invitation = Zeroizing::new(invitation);
        let invite = Invitation::parse(&invitation, &self.config())?;
        if group_name.is_some_and(|name| name.trim() != invite.name) {
            return Err(WorkgroupError::Unauthorized);
        }
        self.start_inner(false).await?;
        let req = Enrollment {
            group_id: invite.group_id.clone(),
            name: invite.name.clone(),
            epoch: invite.epoch,
            secret: invite.secret,
            device_id: self.key.device_id(),
            member_id: self
                .store
                .workgroup_device_member(self.key.device_id())?
                .unwrap_or_default(),
            display_name: display_name.trim().into(),
            addresses: self.addresses_ready().await?,
            accepts_profile: true,
            refresh_only: false,
        };
        let conn = self
            .connect(invite.admin, &invite.addresses, ENROLL_ALPN)
            .await?;
        let result = tokio::time::timeout(
            Duration::from_secs(8),
            request::<_, EnrollmentReply>(&conn, &req),
        )
        .await
        .map_err(|_| WorkgroupError::Timeout)?;
        conn.close(0u8.into(), b"enrollment complete");
        let EnrollmentReply { signed: roster, nas } = result?;
        roster.verify(invite.admin, &invite.group_id, &self.config())?;
        let original = self.store.workgroup_device_member(self.key.device_id())?;
        if roster.roster.name != invite.name
            || roster
                .active_member(self.key.device_id())
                .is_none_or(|m| original.is_some_and(|id| m.member_id != id))
            || !roster.roster.authorization_is_current()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        self.publish(roster)?;
        self.receive_profile(invite.admin, nas);
        self.store.save_workgroup_port(self.config().port)?;
        self.wake.notify_one();
        self.status()
    }
    /// Refresh only the already pinned group; an invitation never clears quarantine or revocation.
    pub async fn refresh_entry(
        self: &Arc<Self>,
        group_name: String,
        key: String,
    ) -> Result<WorkgroupStatus> {
        let _op = self.operation.lock().await;
        let was_running = self.endpoint.lock().unwrap().is_some();
        let result = self.refresh_entry_inner(group_name, key).await;
        if let Err(e) = &result {
            if !was_running {
                let _ = self.stop_inner().await;
            }
            self.record_error(e.to_string());
            *self.last_stage.lock().unwrap() = "entry_refresh_failed";
            tracing::warn!(target: "tm_workgroup::diagnostics", event = "entry_refresh_result", stage = "entry_refresh_failed", error_code = error_code(e));
        } else {
            tracing::info!(target: "tm_workgroup::diagnostics", event = "entry_refresh_result", stage = "entry_refreshed");
        }
        result
    }
    async fn refresh_entry_inner(
        self: &Arc<Self>,
        group_name: String,
        key: String,
    ) -> Result<WorkgroupStatus> {
        self.check_quarantine()?;
        validate_name(&group_name)?;
        let key = Zeroizing::new(key);
        let invite = Invitation::parse(&key, &self.config())?;
        let pinned = self.state()?;
        if invite.group_id != pinned.roster.group_id
            || invite.admin != pinned.roster.admin
            || invite.name != pinned.roster.name
            || group_name.trim() != invite.name
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let local = pinned
            .active_member(self.key.device_id())
            .ok_or(WorkgroupError::Unauthorized)?;
        if pinned.roster.admin == self.key.device_id() {
            return Err(WorkgroupError::Invalid(
                "管理员请直接复制最新工作组 key".into(),
            ));
        }
        self.start_inner(true).await?;
        let addresses = self.addresses_ready().await?;
        *self.last_stage.lock().unwrap() = "entry_refresh";
        let req = Enrollment {
            group_id: invite.group_id.clone(),
            name: invite.name.clone(),
            epoch: invite.epoch,
            secret: invite.secret,
            device_id: self.key.device_id(),
            member_id: local.member_id,
            display_name: local.name.clone(),
            addresses,
            accepts_profile: true,
            refresh_only: true,
        };
        let conn = self
            .connect(invite.admin, &invite.addresses, ENROLL_ALPN)
            .await?;
        let result = tokio::time::timeout(
            Duration::from_secs(8),
            request::<_, EnrollmentReply>(&conn, &req),
        )
        .await;
        conn.close(0u8.into(), b"entry refresh complete");
        let EnrollmentReply { signed: roster, nas } = result.map_err(|_| WorkgroupError::Timeout)??;
        roster.verify(pinned.roster.admin, &pinned.roster.group_id, &self.config())?;
        if roster.roster.name != pinned.roster.name
            || !roster.roster.authorization_is_current()
            || roster
                .active_member(self.key.device_id())
                .is_none_or(|m| m.member_id != local.member_id)
        {
            return Err(WorkgroupError::Unauthorized);
        }
        self.publish(roster)?;
        self.receive_profile(invite.admin, nas);
        *self.last_error.lock().unwrap() = None;
        *self.last_stage.lock().unwrap() = "entry_refreshed";
        self.wake.notify_one();
        self.status()
    }
    fn update_admin_roster(&self, addresses: Option<Vec<SocketAddr>>) -> Result<()> {
        let mut state = self.admin_state()?;
        let addresses = addresses.filter(|a| compatible_addresses(&state.roster, a));
        let renewal = self.authorization_needs_renewal(&state.roster);
        let admin = state
            .roster
            .members
            .iter_mut()
            .find(|m| m.device_id == state.roster.admin && !m.revoked)
            .ok_or(WorkgroupError::Unauthorized)?;
        let address_changed = addresses.as_ref().is_some_and(|addresses| admin.addresses != *addresses);
        if !address_changed && !renewal {
            return Ok(());
        }
        if let Some(addresses) = addresses {
            admin.addresses = addresses;
        }
        state.roster.revision = next_revision(state.roster.revision)?;
        state.roster.valid_until_ms = self.expiry();
        self.publish(SignedRoster::sign(state.roster, &self.key)?)?;
        if address_changed {
            tracing::info!(target: "tm_workgroup::diagnostics", event = "admin_address_updated", stage = "address_ready", peer = %self.key.device_id());
        }
        self.wake.notify_one();
        Ok(())
    }
    pub async fn invitation(&self) -> Result<String> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        let addresses = self.addresses_ready().await?;
        self.update_admin_roster(Some(addresses))?;
        self.current_invitation()
    }
    fn current_invitation(&self) -> Result<String> {
        let s = self.admin_state()?;
        let secret = self
            .secrets
            .load(&s.roster.group_id)?
            .ok_or_else(|| WorkgroupError::Storage("工作组 key 缺失；拒绝重新生成".into()))?;
        let admin = s
            .active_member(s.roster.admin)
            .ok_or(WorkgroupError::Unauthorized)?;
        Invitation {
            version: 1,
            group_id: s.roster.group_id.clone(),
            name: s.roster.name.clone(),
            admin: s.roster.admin,
            addresses: admin.addresses.clone(),
            epoch: s.roster.invitation_epoch,
            secret: *secret,
        }
        .encode()
    }
    pub async fn rotate(&self) -> Result<String> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        // Refuse before invalidating an existing invitation when the endpoint is stopped.
        let addresses = self.addresses_ready().await?;
        self.update_admin_roster(Some(addresses))?;
        let mut s = self.admin_state()?;
        s.roster.revision = next_revision(s.roster.revision)?;
        s.roster.invitation_epoch = next_revision(s.roster.invitation_epoch)?;
        s.roster.valid_until_ms = self.expiry();
        // Persist a fresh secret before publishing the new epoch; enrollment serialises on operation.
        self.secrets.store(&s.roster.group_id, &*random_secret()?)?;
        self.publish(SignedRoster::sign(s.roster, &self.key)?)?;
        self.wake.notify_one();
        self.current_invitation()
    }
    pub async fn revoke(&self, device_id: DeviceId) -> Result<WorkgroupStatus> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        let mut s = self.admin_state()?;
        if device_id == s.roster.admin {
            return Err(WorkgroupError::Invalid("管理员不能撤销自身".into()));
        }
        let m = s
            .roster
            .members
            .iter_mut()
            .find(|m| m.device_id == device_id)
            .ok_or(WorkgroupError::Unauthorized)?;
        m.revoked = true;
        s.roster.revision = next_revision(s.roster.revision)?;
        s.roster.valid_until_ms = self.expiry();
        self.publish(SignedRoster::sign(s.roster, &self.key)?)?;
        self.wake.notify_one();
        self.status()
    }
    fn admin_state(&self) -> Result<SignedRoster> {
        let s = self.state()?;
        if s.roster.admin != self.key.device_id() {
            return Err(WorkgroupError::Unauthorized);
        }
        Ok(s)
    }
    fn expiry(&self) -> i64 {
        self.config().authorization_ttl.map_or(AUTHORIZATION_WITHOUT_EXPIRY, |ttl| {
            now_ms().saturating_add(ttl.as_millis() as i64)
        })
    }
    fn authorization_needs_renewal(&self, roster: &Roster) -> bool {
        match self.config().authorization_ttl {
            None => !roster.authorization_does_not_expire(),
            Some(ttl) => roster.valid_until_ms <= now_ms().saturating_add((ttl.as_millis() / 2) as i64),
        }
    }
    fn candidates(&self) -> Vec<SocketAddr> {
        let c = self.config();
        let Some(ep) = self.endpoint.lock().unwrap().clone() else {
            return Vec::new();
        };
        let mut addresses = if let Some(ip) = c.advertised_ip {
            vec![SocketAddr::new(ip.into(), c.port)]
        } else {
            ep.addr().ip_addrs().copied().collect()
        };
        addresses.sort();
        addresses.dedup();
        addresses
    }
    fn addresses(&self) -> Result<Vec<SocketAddr>> {
        let mut addresses = self.candidates();
        // Keep dual-stack rosters readable by IPv6-only releases.
        if addresses.iter().any(|a| a.is_ipv6() && self.config().accepts_address(*a)) {
            addresses.retain(SocketAddr::is_ipv6);
        }
        let addresses: Vec<_> = addresses
            .into_iter()
            .filter(|a| self.config().accepts_address(*a))
            .take(8)
            .collect();
        if addresses.is_empty() {
            return Err(WorkgroupError::Network(
                "未发现可用的 IPv4 或公网 IPv6 地址".into(),
            ));
        }
        Ok(addresses)
    }
    async fn addresses_ready(&self) -> Result<Vec<SocketAddr>> {
        let started = std::time::Instant::now();
        *self.last_stage.lock().unwrap() = "address_observation";
        let mut observed = Vec::new();
        for _ in 0..20 {
            for address in self.candidates() {
                if !observed.contains(&address) {
                    observed.push(address);
                    let accepted = self.config().accepts_address(address);
                    tracing::info!(target: "tm_workgroup::diagnostics", event = "address_candidate", stage = "address_observation", %address, accepted, reason = address_reason(address, accepted));
                }
            }
            match self.addresses() {
                Ok(addresses) => {
                    *self.last_stage.lock().unwrap() = "address_ready";
                    tracing::info!(target: "tm_workgroup::diagnostics", event = "address_observation_complete", stage = "address_ready", address_ready = true, elapsed_ms = started.elapsed().as_millis() as u64);
                    return Ok(addresses);
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
        *self.last_stage.lock().unwrap() = "address_unavailable";
        tracing::warn!(target: "tm_workgroup::diagnostics", event = "address_observation_complete", stage = "address_unavailable", address_ready = false, reason = "no_accepted_address", elapsed_ms = started.elapsed().as_millis() as u64);
        self.addresses()
    }
    pub async fn start(self: &Arc<Self>) -> Result<()> {
        let _op = self.operation.lock().await;
        let result = self.start_inner(false).await;
        if let Err(e) = &result {
            self.record_error(e.to_string());
            tracing::warn!(target: "tm_workgroup::diagnostics", event = "endpoint_start_failed", stage = "endpoint_start_failed", error_code = error_code(e));
        }
        result
    }
    async fn start_inner(self: &Arc<Self>, restricted_refresh: bool) -> Result<()> {
        let _life = self.lifecycle.lock().await;
        self.check_quarantine()?;
        if self.endpoint.lock().unwrap().is_some() {
            return Ok(());
        }
        let c = self.config();
        Self::validate_config(&c)?;
        *self.last_stage.lock().unwrap() = "endpoint_binding";
        tracing::info!(target: "tm_workgroup::diagnostics", event = "endpoint_start", stage = "endpoint_binding", bind_addr = %SocketAddr::new(c.bind_ip.into(), c.port), port = c.port);
        if let Ok(s) = self.state()
            && s.roster.admin != self.key.device_id()
            && ((!restricted_refresh && !s.roster.authorization_is_current())
                || s.active_member(self.key.device_id()).is_none())
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let secret = iroh::SecretKey::from_bytes(&self.key.to_seed_bytes());
        let builder = Endpoint::builder(presets::Minimal)
            .secret_key(secret)
            .alpns(vec![
                ENROLL_ALPN.to_vec(),
                GROUP_ALPN.to_vec(),
                content::ALPN.to_vec(),
                nas_tunnel::ALPN.to_vec(),
            ])
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports();
        let mut builder = builder;
        // A wildcard remains valid when Windows rotates an IPv6 address or the
        // hotspot changes its prefix while the process is running.
        let dual = c.bind_ip.is_unspecified() && c.advertised_ip.is_none();
        builder = builder.bind_addr_with_opts(SocketAddr::new(c.bind_ip.into(), c.port),
            iroh::endpoint::BindOpts::default().set_is_required(!dual))
            .map_err(|_| WorkgroupError::Network("IPv6 绑定配置无效".into()))?;
        if dual {
            builder = builder.bind_addr_with_opts(SocketAddr::from(([0,0,0,0], c.port)),
                iroh::endpoint::BindOpts::default().set_is_required(false))
                .map_err(|_| WorkgroupError::Network("IPv4 绑定配置无效".into()))?;
        }
        let ep = builder
            .bind()
            .await
            .map_err(|e| WorkgroupError::Network(format!("UDP 绑定失败：{e}")))?;
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *self.endpoint.lock().unwrap() = Some(ep.clone());
        *self.last_error.lock().unwrap() = None;
        *self.last_stage.lock().unwrap() = "endpoint_started";
        tracing::info!(target: "tm_workgroup::diagnostics", event = "endpoint_started", stage = "endpoint_started", endpoint_started = true, generation);
        // Refresh administrator addresses and legacy authorization on restart. Existing members must still reach
        // this administrator through a cached address; exporting a fresh invitation is explicit.
        if self.admin_state().is_ok() {
            let addresses = match self.addresses_ready().await {
                Ok(a) => a,
                Err(e) => {
                    self.endpoint.lock().unwrap().take();
                    ep.close().await;
                    // Preserve the last signed endpoints when offline. The admin can still
                    // re-sign its current roster without learning a new network address.
                    if c.authorization_ttl.is_none() {
                        self.update_admin_roster(None)?;
                    }
                    return Err(e);
                }
            };
            if let Err(e) = self.update_admin_roster(Some(addresses)) {
                self.endpoint.lock().unwrap().take();
                ep.close().await;
                return Err(e);
            }
        }
        let manager = Arc::clone(self);
        *self.background.lock().unwrap() = Some(tokio::spawn(async move {
            manager.run(ep, generation).await;
        }));
        Ok(())
    }
    pub async fn stop(&self) -> Result<()> {
        let _op = self.operation.lock().await;
        self.stop_inner().await
    }
    async fn stop_inner(&self) -> Result<()> {
        let _life = self.lifecycle.lock().await;
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.edit_presence.lock().unwrap().1 = None;
        *self.discovery.lock().unwrap() = discovery::Discovery::default();
        let task = self.background.lock().unwrap().take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
        self.close_all();
        self.profile_retry.lock().unwrap().clear();
        let ep = self.endpoint.lock().unwrap().take();
        if let Some(ep) = ep {
            ep.close().await;
        }
        *self.last_stage.lock().unwrap() = "stopped";
        tracing::info!(target: "tm_workgroup::diagnostics", event = "endpoint_stopped", stage = "stopped", endpoint_started = false);
        Ok(())
    }
    fn close_all(&self) {
        for (_, session) in self.sessions.lock().unwrap().drain() {
            session
                .connection
                .close(1u8.into(), b"authorization closed");
        }
        for (_, (_, conn)) in self.content_connections.lock().unwrap().drain() {
            conn.close(1u8.into(), b"authorization closed");
        }
    }
    fn publish(&self, incoming: SignedRoster) -> Result<()> {
        self.check_quarantine()?;
        let c = self.config();
        let mut state = self.state.lock().unwrap();
        if let Some(old) = state.as_ref() {
            incoming.verify(old.roster.admin, &old.roster.group_id, &c)?;
            if incoming.roster.name != old.roster.name {
                return Err(WorkgroupError::Unauthorized);
            }
            if incoming.roster.revision < old.roster.revision {
                return Ok(());
            }
            if incoming.roster.revision == old.roster.revision {
                if incoming != *old {
                    return Err(WorkgroupError::Unauthorized);
                }
                return Ok(());
            }
            // Revocation is a tombstone. No signed future roster may secretly revive or rebind a device.
            for previous in &old.roster.members {
                if incoming
                    .roster
                    .members
                    .iter()
                    .find(|m| m.device_id == previous.device_id)
                    .is_none_or(|m| {
                        m.member_id != previous.member_id || (previous.revoked && !m.revoked)
                    })
                {
                    return Err(WorkgroupError::Unauthorized);
                }
            }
        } else {
            incoming.verify(incoming.roster.admin, &incoming.roster.group_id, &c)?;
        }
        let json = serde_json::to_string(&incoming)
            .map_err(|_| WorkgroupError::Storage("工作组编码失败".into()))?;
        let bindings: Vec<_> = incoming
            .roster
            .members
            .iter()
            .map(|m| GroupBinding {
                device_id: m.device_id,
                member_id: m.member_id,
                name: m.name.clone(),
                revoked: m.revoked,
                is_admin: m.device_id == incoming.roster.admin,
            })
            .collect();
        self.store.commit_workgroup(
            &incoming.roster.group_id,
            incoming.roster.revision,
            &json,
            &bindings,
            self.key.device_id(),
            now_ms(),
        )?;
        let mut sessions = self.sessions.lock().unwrap();
        sessions.retain(|peer, session| {
            let allowed = incoming.roster.authorization_is_current()
                && incoming.active_member(self.key.device_id()).is_some()
                && incoming.active_member(*peer).is_some();
            if !allowed {
                session
                    .connection
                    .close(1u8.into(), b"authorization revoked");
            }
            allowed
        });
        self.content_connections
            .lock()
            .unwrap()
            .retain(|_, (peer, conn)| {
                let allowed = incoming.roster.authorization_is_current()
                    && incoming.active_member(self.key.device_id()).is_some()
                    && incoming.active_member(*peer).is_some();
                if !allowed {
                    conn.close(1u8.into(), b"authorization revoked");
                }
                allowed
            });
        *state = Some(incoming);
        Ok(())
    }
    fn wire(&self) -> Result<GroupWire> {
        self.check_quarantine()?;
        let roster = self.state()?;
        if !roster.roster.authorization_is_current() {
            return Err(WorkgroupError::Unauthorized);
        }
        let member = roster
            .active_member(self.key.device_id())
            .ok_or(WorkgroupError::Unauthorized)?;
        Ok(GroupWire {
            nas_revision: None,
            nas: None,
            hints: vec![],
            callback: None,
            via: vec![],
            device_id: self.key.device_id(),
            member_id: member.member_id,
            local_addresses: self.addresses().ok().filter(|a| compatible_addresses(&roster.roster, a)).unwrap_or_default(),
            roster,
            versions: serde_json::Value::Null,
            edit_presence: serde_json::Value::Null,
        })
    }

    fn wire_for_exchange(&self, peer: DeviceId, known: Option<u64>) -> Result<GroupWire> {
        let mut wire = self.wire()?;
        if wire.roster.active_member(peer).is_none() {
            return Ok(wire);
        }
        if self.key.device_id() != wire.roster.roster.admin {
            wire.nas_revision = Some(self.profile.lock().unwrap().revision(&wire.roster.roster.group_id));
        }
        if peer != wire.roster.roster.admin && let Some(revision) = known {
            wire.nas = self.outgoing_profile(&wire.roster, peer).filter(|p| p.revision > revision);
        }
        let versions = self
            .versions
            .lock()
            .unwrap()
            .for_group(Some(&wire.roster.roster.group_id));
        if versions.software.is_some() || versions.data.is_some() || versions.operating_system.is_some() {
            wire.versions = serde_json::json!(versions);
        }
        if let Some(report) = self.edit_presence.lock().unwrap().1.as_ref()
            .filter(|(group, _)| group == &wire.roster.roster.group_id)
            .and_then(|(_, lease)| lease.report(Instant::now()))
        {
            wire.edit_presence = serde_json::json!(report);
        }
        let config = self.config();
        let mut candidates: Vec<_> = self.candidates().into_iter()
            .filter(|a| config.accepts_address(*a)).collect();
        if let Some(service) = *self.nas_service.lock().unwrap() {
            wire.callback = discovery::Hint::callback(&self.key, service, &candidates);
            // A stale QUIC session can still appear active during a network change.
            wire.via = self.discovery.lock().unwrap().for_helper(&wire.roster, peer, service);
        }
        candidates.truncate(8);
        wire.hints = self.discovery.lock().unwrap().exchange(&wire.roster, &self.key, peer, candidates);
        Ok(wire)
    }
    async fn authorize(&self, remote: DeviceId, wire: GroupWire, generation: u64) -> Result<()> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        if self.generation.load(Ordering::SeqCst) != generation
            || self.endpoint.lock().unwrap().is_none()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        // Network group frames may refresh an already pinned group, never establish a new pin.
        let pinned = self.state()?;
        if pinned.active_member(self.key.device_id()).is_none() {
            return Err(WorkgroupError::Unauthorized);
        }
        if wire.device_id != remote {
            return Err(WorkgroupError::Unauthorized);
        }
        self.publish(wire.roster)?;
        let current = self.wire()?;
        if current
            .roster
            .active_member(remote)
            .is_none_or(|m| m.member_id != wire.member_id)
        {
            return Err(WorkgroupError::Unauthorized);
        }
        self.receive_profile(remote, wire.nas);
        if !wire.local_addresses.is_empty() {
            if wire.local_addresses.len() > 8
                || wire
                    .local_addresses
                    .iter()
                    .any(|a| !self.config().accepts_address(*a))
            {
                return Err(WorkgroupError::Unauthorized);
            }
            if current.roster.roster.admin == self.key.device_id() && compatible_addresses(&current.roster.roster, &wire.local_addresses) {
                let mut latest = self.admin_state()?;
                let member = latest
                    .roster
                    .members
                    .iter_mut()
                    .find(|m| m.device_id == remote && m.member_id == wire.member_id && !m.revoked)
                    .ok_or(WorkgroupError::Unauthorized)?;
                let mut addresses = wire.local_addresses;
                addresses.sort();
                addresses.dedup();
                if member.addresses != addresses {
                    member.addresses = addresses;
                    latest.roster.revision = next_revision(latest.roster.revision)?;
                    latest.roster.valid_until_ms = self.expiry();
                    self.publish(SignedRoster::sign(latest.roster, &self.key)?)?;
                    tracing::info!(target: "tm_workgroup::diagnostics", event = "member_address_updated", stage = "authenticated", peer = %remote);
                    self.wake.notify_one();
                }
            }
        }
        if let Some(service) = *self.nas_service.lock().unwrap() {
            self.discovery.lock().unwrap().remember_callbacks(
                &current.roster, self.key.device_id(), remote, service, wire.callback, wire.via,
            );
            self.flush_callbacks(&current.roster, service);
        }
        if self.discovery.lock().unwrap().receive(&current.roster, self.key.device_id(), &self.config(), wire.hints) {
            self.wake.notify_one();
        }
        tracing::info!(target: "tm_workgroup::diagnostics", event = "peer_authenticated", stage = "authenticated", peer = %remote);
        Ok(())
    }
    fn flush_callbacks(&self, roster: &SignedRoster, service: DeviceId) {
        if let Some(conn) = self.nas_inbox.active(service) {
            let due = self.discovery.lock().unwrap().due(roster, service);
            for hint in due {
                hint.forward(service, conn.clone());
            }
        }
    }
    fn register(&self, peer: DeviceId, conn: Connection, generation: u64, initiator: DeviceId) -> Result<()> {
        // Same lock order as publish: a revocation cannot land between the latest check and insertion.
        let state = self.state.lock().unwrap();
        let s = state.as_ref().ok_or(WorkgroupError::Unauthorized)?;
        if self.generation.load(Ordering::SeqCst) != generation
            || !s.roster.authorization_is_current()
            || s.active_member(self.key.device_id()).is_none()
            || s.active_member(peer).is_none()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(old) = sessions.get(&peer)
            && old.connection.close_reason().is_none()
        {
            // Both ends must keep the same QUIC session when simultaneous dials cross.
            if old.initiator <= initiator {
                return Err(WorkgroupError::Invalid("已有连接".into()));
            }
            old.connection.close(0u8.into(), b"simultaneous dial");
        }
        self.profile_retry.lock().unwrap().remove(&peer);
        sessions.insert(
            peer,
            PeerSession {
                initiator,
                connection: conn,
                edit_presence: None,
            },
        );
        *self.last_stage.lock().unwrap() = "connected";
        if s.roster.members.iter().filter(|m| !m.revoked).count() == 2 {
            *self.last_error.lock().unwrap() = None;
        }
        tracing::info!(target: "tm_workgroup::diagnostics", event = "peer_connected", stage = "connected", peer = %peer, connected_count = sessions.len());
        Ok(())
    }

    fn record_peer_report(&self, peer: DeviceId, conn: &Connection, versions: serde_json::Value, edit_presence: serde_json::Value) {
        // Match publish's lock order so a superseded connection cannot cache an old report.
        let state = self.state.lock().unwrap();
        let Some(roster) = state.as_ref().filter(|s| {
            s.roster.authorization_is_current()
                && s.active_member(self.key.device_id()).is_some()
                && s.active_member(peer).is_some()
        }) else {
            return;
        };
        let mut sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions
            .get_mut(&peer)
            .filter(|session| session.connection.stable_id() == conn.stable_id())
        else {
            return;
        };
        let report = ClientVersions::parse(&versions);
        session.edit_presence = serde_json::from_value(edit_presence).ok()
            .and_then(|report| PresenceLease::received(report, Instant::now()));
        if report == ClientVersions::default() {
            return;
        }
        let mut cache = self.peer_version_cache.lock().unwrap();
        let previous = cache.get(&peer).cloned().unwrap_or_default();
        let next = ClientVersions {
            software: report.software.or_else(|| previous.software.clone()),
            data: report.data.or_else(|| previous.data.clone()),
            operating_system: report.operating_system.or_else(|| previous.operating_system.clone()),
        };
        if next != previous {
            cache.insert(peer, next);
            let saved = serde_json::to_string(&*cache)
                .map_err(|error| error.to_string())
                .and_then(|json| {
                    self.store
                        .collaboration_local_put(&roster.roster.group_id, PEER_VERSION_CACHE, &json)
                        .map_err(|error| error.to_string())
                });
            if let Err(error) = saved {
                tracing::warn!(%error, "保存设备版本缓存失败");
            }
        }
    }
    async fn connect(
        &self,
        peer: DeviceId,
        addresses: &[SocketAddr],
        alpn: &[u8],
    ) -> Result<Connection> {
        let config = self.config();
        if addresses.is_empty() || addresses.iter().any(|a| !config.accepts_address(*a)) {
            return Err(WorkgroupError::Unauthorized);
        }
        let id = iroh::PublicKey::from_bytes(peer.as_bytes())
            .map_err(|_| WorkgroupError::Unauthorized)?;
        let local = self.candidates();
        let mut targets = addresses.to_vec();
        if alpn != ENROLL_ALPN && let Ok(s) = self.state() {
            targets.extend(self.discovery.lock().unwrap().addresses(&s, peer));
        }
        targets.retain(|a| discovery::reachable_scope(*a, &local));
        if targets.is_empty() {
            return Err(WorkgroupError::Network("没有同网段或公网候选地址".into()));
        }
        let addr = EndpointAddr::new(id)
            .with_addrs(targets.into_iter().map(iroh::TransportAddr::Ip));
        let ep = self
            .endpoint
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| WorkgroupError::Network("工作组未运行".into()))?;
        if alpn == content::ALPN {
            return tokio::time::timeout(Duration::from_secs(5), ep.connect(addr, alpn))
                .await
                .map_err(|_| WorkgroupError::Timeout)?
                .map_err(|_| content_network_error());
        }
        let started = std::time::Instant::now();
        *self.last_stage.lock().unwrap() = "peer_dial";
        tracing::info!(target: "tm_workgroup::diagnostics", event = "peer_dial_start", stage = "peer_dial", peer = %peer);
        let result = tokio::time::timeout(Duration::from_secs(5), ep.connect(addr, alpn))
            .await
            .map_err(|_| WorkgroupError::Timeout)
            .and_then(|result| {
                result
                    .map_err(|_| WorkgroupError::Network("对端 UDP 不可达或身份不匹配".into()))
            });
        match &result {
            Ok(_) => {
                tracing::info!(target: "tm_workgroup::diagnostics", event = "peer_dial_result", stage = "transport_connected", peer = %peer, elapsed_ms = started.elapsed().as_millis() as u64)
            }
            Err(e) => {
                tracing::warn!(target: "tm_workgroup::diagnostics", event = "peer_dial_result", stage = "peer_dial_failed", peer = %peer, error_code = error_code(e), elapsed_ms = started.elapsed().as_millis() as u64)
            }
        }
        result
    }
    async fn run(self: Arc<Self>, ep: Endpoint, generation: u64) {
        let mut interval = tokio::time::interval(self.config().retry_interval);
        let mut addresses = ep.watch_addr();
        loop {
            tokio::select! {
                change = addresses.updated() => {
                    if change.is_err() { break; }
                    // Refresh the admin entry or retry disconnected peers on the new route.
                    self.maintenance(generation).await;
                }
                incoming=ep.accept()=>{let Some(incoming)=incoming else{break;};
                    let bridge=match incoming.remote_addr(){
                        iroh::endpoint::IncomingAddr::Ip(addr) if addr.ip().is_loopback()=>
                            (*self.nas_service.lock().unwrap()).and_then(|pin|self.nas_inbox.bridge_ticket(pin,addr)),
                        _=>None
                    };
                    if bridge.is_none() && !matches!(incoming.remote_addr(),iroh::endpoint::IncomingAddr::Ip(addr) if self.config().accepts_address(addr)){
                        tracing::warn!(target: "tm_workgroup::diagnostics", event = "incoming_rejected", stage = "transport_rejected", reason = "unaccepted_source_address");
                        incoming.refuse();continue;
                    }
                    let Ok(permit)=self.limits.clone().try_acquire_owned() else{incoming.refuse();continue;};
                    let manager=Arc::clone(&self);tokio::spawn(async move{let _permit=permit;
                        let conn=match tokio::time::timeout(Duration::from_secs(5),incoming).await {Ok(Ok(c))=>c,_=>{
                            tracing::warn!(target: "tm_workgroup::diagnostics", event = "incoming_handshake_failed", stage = "transport_failed", reason = "handshake_failure_or_timeout");
                            return
                        }};
                        if bridge.is_some() && conn.alpn()!=nas_tunnel::ALPN {
                            conn.close(1u8.into(),b"NAS transport only");
                            return;
                        }
                        if conn.alpn() == nas_tunnel::ALPN {
                            drop(_permit);
                            let remote = DeviceId::from_bytes(*conn.remote_id().as_bytes());
                            let authorized = || manager.generation.load(Ordering::SeqCst) == generation
                                && *manager.nas_service.lock().unwrap() == Some(remote)
                                && manager.wire().is_ok();
                            if !authorized() || manager.nas_inbox.accept_from(conn.clone(), authorized,bridge).await.is_err() {
                                conn.close(1u8.into(), b"NAS rejected");
                            }
                            return;
                        }
                        let is_content = conn.alpn() == content::ALPN;
                        if let Err(e)=manager.serve(conn.clone(),generation).await {
                            tracing::warn!(target: "tm_workgroup::diagnostics", event = "peer_request_rejected", stage = "authorization_failed", error_code = error_code(&e));
                            if conn.alpn() == GROUP_ALPN {
                                let peer = DeviceId::from_bytes(*conn.remote_id().as_bytes());
                                manager.record_dial_error(peer, generation, e);
                            } else if !is_content {
                                manager.record_error(e.to_string());
                            }
                            conn.close(1u8.into(),b"request rejected");
                        }
                    });
                },
                _=interval.tick()=>{self.maintenance(generation).await;},
                _=self.wake.notified()=>{self.maintenance(generation).await;},
            }
        }
    }
    fn record_dial_error(&self, peer: DeviceId, generation: u64, error: WorkgroupError) {
        // Maintenance probes every eligible peer, including offline members. A
        // timeout describes one route, not group availability or NAS sync.
        if matches!(error, WorkgroupError::Timeout) {
            tracing::debug!(target: "tm_workgroup::diagnostics", event = "background_peer_timeout", peer = %peer);
            return;
        }
        // A losing simultaneous dial must not overwrite a successful authenticated session.
        let sessions = self.sessions.lock().unwrap();
        if generation == self.generation.load(Ordering::SeqCst)
            && !sessions.get(&peer).is_some_and(|s| s.connection.close_reason().is_none())
        {
            self.record_error(error.to_string());
        }
    }
    async fn maintenance(self: &Arc<Self>, generation: u64) {
        if self.check_quarantine().is_err() {
            self.close_all();
            return;
        }
        if let Ok(s) = self.state()
            && s.roster.admin == self.key.device_id()
        {
            let _op = self.operation.lock().await;
            if self.generation.load(Ordering::SeqCst) != generation {
                return;
            }
            if let Ok(addresses) = self.addresses() {
                if let Err(e) = self.update_admin_roster(Some(addresses)) {
                    self.record_error(e.to_string());
                }
            } else {
                *self.last_stage.lock().unwrap() = "address_unavailable";
            }
        }
        let s = match self.wire() {
            Ok(w) => w.roster,
            Err(_) => {
                self.close_all();
                return;
            }
        };
        if let Some(service) = *self.nas_service.lock().unwrap() {
            self.flush_callbacks(&s, service);
        }
        self.sessions
            .lock()
            .unwrap()
            .retain(|_, session| session.connection.close_reason().is_none());
        // The member may still have an old admin address after an upgrade.
        // A holder of a published profile can reach back via the signed roster.
        let recover = self.profile.lock().unwrap().needs_bootstrap_dial(
            &s.roster.group_id, self.key.device_id() == s.roster.admin,
        );
        let count = s.roster.members.len();
        let start = self.dial_cursor.fetch_add(11, Ordering::Relaxed) as usize % count.max(1);
        for member in s.roster.members.iter().cycle().skip(start).take(count).cloned() {
            if member.device_id == self.key.device_id()
                || member.revoked
                || self
                    .sessions
                    .lock()
                    .unwrap()
                    .contains_key(&member.device_id)
            {
                continue;
            }
            // One direction per pair prevents simultaneous dial replacing a valid session.
            // Admin is always dialled by guests so a later guest can refresh its roster.
            let should_dial = if self.key.device_id() == s.roster.admin {
                self.admin_redial.load(Ordering::Relaxed)
            } else {
                member.device_id == s.roster.admin || self.key.device_id() <= member.device_id
            };
            // A signed address from a mutual peer lets both endpoints open their UDP path.
            let bootstrap = !should_dial && self.discovery.lock().unwrap().addresses(&s, member.device_id).is_empty();
            if bootstrap && !recover {
                continue;
            }
            {
                let mut pending = self.dialing.lock().unwrap();
                if pending.len() >= 12 || pending.contains(&(generation, member.device_id)) {
                    continue;
                }
                if bootstrap {
                    let retry = self.profile_retry.lock().unwrap();
                    if retry.get(&member.device_id).is_some_and(|(at, wait)| at.elapsed() < *wait) {
                        continue;
                    }
                }
                pending.insert((generation, member.device_id));
            }
            let manager = Arc::clone(self);
            tokio::spawn(async move {
                let peer = member.device_id;
                let guard = DialGuard(&manager, generation, peer);
                if !should_dial {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                }
                if manager.generation.load(Ordering::SeqCst) != generation
                    || manager.sessions.lock().unwrap().contains_key(&peer)
                    || !manager.state().is_ok_and(|s| s.active_member(peer).is_some()) {
                    return;
                }
                if let Err(e) = manager.dial_member(member, generation, guard, bootstrap).await {
                    manager.record_dial_error(peer, generation, e);
                }
            });
        }
    }
    async fn dial_member(self: &Arc<Self>, member: GroupMember, generation: u64, guard: DialGuard<'_>, bootstrap: bool) -> Result<()> {
        let permit = self
            .limits
            .clone()
            .try_acquire_owned()
            .map_err(|_| WorkgroupError::Network("并发连接达到上限".into()))?;
        if bootstrap {
            // Only charge attempts that obtained a permit. Back off for offline devices.
            let sessions = self.sessions.lock().unwrap();
            let mut retry = self.profile_retry.lock().unwrap();
            if self.generation.load(Ordering::SeqCst) != generation
                || sessions.contains_key(&member.device_id)
            {
                return Ok(());
            }
            let delay = retry.get(&member.device_id)
                .map_or(Duration::from_secs(60), |(_, wait)| (*wait * 2).min(Duration::from_secs(300)));
            retry.insert(member.device_id, (Instant::now(), delay));
        }
        let conn = self
            .connect(member.device_id, &member.addresses, GROUP_ALPN)
            .await?;
        // Subscribe before taking the initial snapshot so changes during the handshake are retained.
        let mut addresses = self
            .endpoint
            .lock()
            .unwrap()
            .as_ref()
            .ok_or(WorkgroupError::Unauthorized)?
            .watch_addr();
        let mut edit_presence_changed = self.edit_presence_changed.subscribe();
        let wire = self.wire_for_exchange(member.device_id, None)?;
        let mut reply = tokio::time::timeout(
            Duration::from_secs(8),
            request::<_, GroupWire>(&conn, &wire),
        )
        .await
        .map_err(|_| WorkgroupError::Timeout)??;
        let mut known = reply.nas_revision;
        // On a reverse dial the first reply advertises the member's revision.
        // Send the missing profile immediately, without waiting for a heartbeat.
        let mut send_profile = known.is_some_and(|revision| {
            self.profile.lock().unwrap().revision(&wire.roster.roster.group_id) > revision
        });
        let versions = std::mem::take(&mut reply.versions);
        let edit_presence = std::mem::take(&mut reply.edit_presence);
        if let Err(e) = self
            .authorize(member.device_id, reply, generation)
            .await
            .and_then(|_| self.register(member.device_id, conn.clone(), generation, self.key.device_id()))
        {
            conn.close(1u8.into(), b"unauthorized");
            return Err(e);
        }
        drop(guard);
        self.record_peer_report(member.device_id, &conn, versions, edit_presence);
        drop(permit);
        *self.last_error.lock().unwrap() = None;
        loop {
            tokio::select! {
                _ = std::future::ready(()), if send_profile => {},
                _ = conn.closed() => break,
                change = addresses.updated() => if change.is_err() { break; },
                change = edit_presence_changed.changed() => if change.is_err() { break; },
                _ = tokio::time::sleep(self.config().retry_interval) => {}
            }
            send_profile = false;
            let req = match self.wire_for_exchange(member.device_id, known) {
                Ok(w) => w,
                Err(_) => break,
            };
            match tokio::time::timeout(Duration::from_secs(8), request::<_, GroupWire>(&conn, &req))
                .await
            {
                Ok(Ok(mut reply)) => {
                    known = reply.nas_revision;
                    let versions = std::mem::take(&mut reply.versions);
                    let edit_presence = std::mem::take(&mut reply.edit_presence);
                    if self
                        .authorize(member.device_id, reply, generation)
                        .await
                        .is_err()
                    {
                        break;
                    }
                    self.record_peer_report(member.device_id, &conn, versions, edit_presence);
                }
                _ => break,
            }
        }
        conn.close(0u8.into(), b"session ended");
        Ok(())
    }
    async fn serve(self: &Arc<Self>, conn: Connection, generation: u64) -> Result<()> {
        let peer = DeviceId::from_bytes(*conn.remote_id().as_bytes());
        if conn.alpn() == content::ALPN {
            return self.serve_content(conn, peer, generation).await;
        }
        if conn.alpn() == ENROLL_ALPN {
            {
                let mut rate = self.rate.lock().unwrap();
                let now = now_ms();
                if now - rate.0 > 60_000 {
                    *rate = (now, 0);
                }
                if rate.1 >= 30 {
                    return Err(WorkgroupError::Unauthorized);
                }
                rate.1 += 1;
            }
            let (mut send, mut recv) =
                tokio::time::timeout(Duration::from_secs(8), conn.accept_bi())
                    .await
                    .map_err(|_| WorkgroupError::Timeout)?
                    .map_err(|_| WorkgroupError::Network("接收入组流失败".into()))?;
            let bytes = Zeroizing::new(
                tokio::time::timeout(Duration::from_secs(8), recv.read_to_end(8192))
                    .await
                    .map_err(|_| WorkgroupError::Timeout)?
                    .map_err(|_| WorkgroupError::Unauthorized)?,
            );
            let request: Enrollment =
                serde_json::from_slice(&bytes).map_err(|_| WorkgroupError::Unauthorized)?;
            let accepts = request.accepts_profile;
            let response = self.enroll(peer, request, generation).await?;
            let nas = if accepts { self.outgoing_profile(&response, peer) } else { None };
            write_json(&mut send, &EnrollmentReply { signed: response, nas }).await?;
            // Retain the sole connection handle until the response FIN is acknowledged.
            let _ = tokio::time::timeout(Duration::from_secs(3), send.stopped()).await;
            return Ok(());
        }
        if conn.alpn() != GROUP_ALPN {
            return Err(WorkgroupError::Unauthorized);
        }
        let mut registered = false;
        loop {
            let (mut send, mut recv) =
                tokio::time::timeout(Duration::from_secs(30), conn.accept_bi())
                    .await
                    .map_err(|_| WorkgroupError::Timeout)?
                    .map_err(|_| WorkgroupError::Network("工作组会话已关闭".into()))?;
            let bytes = tokio::time::timeout(Duration::from_secs(8), recv.read_to_end(MAX_GROUP_FRAME))
                .await
                .map_err(|_| WorkgroupError::Timeout)?
                .map_err(|_| WorkgroupError::Unauthorized)?;
            let mut wire: GroupWire =
                serde_json::from_slice(&bytes).map_err(|_| WorkgroupError::Unauthorized)?;
            let known = wire.nas_revision;
            let versions = std::mem::take(&mut wire.versions);
            let edit_presence = std::mem::take(&mut wire.edit_presence);
            if let Err(error) = self.authorize(peer, wire, generation).await {
                // A dropped send stream implicitly finishes with an empty success frame.
                let _ = send.reset(1u8.into());
                return Err(error);
            }
            if !registered {
                self.register(peer, conn.clone(), generation, peer)?;
                registered = true;
            }
            self.record_peer_report(peer, &conn, versions, edit_presence);
            write_json(&mut send, &self.wire_for_exchange(peer, known)?).await?;
        }
    }
    async fn enroll(
        &self,
        peer: DeviceId,
        request: Enrollment,
        generation: u64,
    ) -> Result<SignedRoster> {
        let _op = self.operation.lock().await;
        self.check_quarantine()?;
        let mut state = self.admin_state()?;
        if self.generation.load(Ordering::SeqCst) != generation
            || self.endpoint.lock().unwrap().is_none()
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let r = &mut state.roster;
        if peer != request.device_id
            || request.group_id != r.group_id
            || request.name != r.name
            || request.epoch != r.invitation_epoch
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let secret = self
            .secrets
            .load(&r.group_id)?
            .ok_or(WorkgroupError::Unauthorized)?;
        let mismatch = secret
            .iter()
            .zip(request.secret.iter())
            .fold(0u8, |a, (x, y)| a | (x ^ y));
        if mismatch != 0 {
            return Err(WorkgroupError::Unauthorized);
        }
        validate_name(&request.display_name)?;
        if request.addresses.is_empty()
            || request.addresses.len() > 8
            || request
                .addresses
                .iter()
                .any(|a| !self.config().accepts_address(*a))
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let compatible = compatible_addresses(r, &request.addresses);
        let renew = self.authorization_needs_renewal(r);
        if let Some(existing) = r.members.iter_mut().find(|m| m.device_id == peer) {
            if existing.revoked || (request.refresh_only && existing.member_id != request.member_id)
            {
                return Err(WorkgroupError::Unauthorized);
            }
            let mut addresses = if compatible { request.addresses.clone() } else { existing.addresses.clone() };
            addresses.sort();
            addresses.dedup();
            if existing.addresses != addresses || renew {
                existing.addresses = addresses;
                r.revision = next_revision(r.revision)?;
                r.valid_until_ms = self.expiry();
                let response = SignedRoster::sign(state.roster, &self.key)?;
                self.publish(response.clone())?;
                self.wake.notify_one();
                tracing::info!(target: "tm_workgroup::diagnostics", event = "enrollment_address_updated", stage = "authenticated", peer = %peer);
                return Ok(response);
            }
            return Ok(state);
        }
        if !compatible {
            return Err(WorkgroupError::Invalid("旧版 IPv6 名册暂不接收仅有 IPv4 的新成员".into()));
        }
        if request.refresh_only
            || r.members.len() >= MAX_MEMBERS
            || r.members.iter().any(|m| m.member_id == request.member_id)
        {
            return Err(WorkgroupError::Unauthorized);
        }
        let mut addresses = request.addresses.clone();
        addresses.sort();
        addresses.dedup();
        r.members.push(GroupMember {
            device_id: peer,
            member_id: request.member_id,
            name: request.display_name.clone(),
            addresses,
            revoked: false,
        });
        r.revision = next_revision(r.revision)?;
        r.valid_until_ms = self.expiry();
        let response = SignedRoster::sign(state.roster, &self.key)?;
        self.publish(response.clone())?;
        self.wake.notify_one();
        Ok(response)
    }
}
// Older releases reject the entire signed roster if any member has an IPv4 address.
// Keep their last IPv6 record while the device advertises IPv4 through signed hints.
fn compatible_addresses(roster: &Roster, addresses: &[SocketAddr]) -> bool {
    addresses.iter().all(SocketAddr::is_ipv6)
        || roster.members.iter().any(|m| m.addresses.iter().any(SocketAddr::is_ipv4))
}

fn address_reason(address: SocketAddr, accepted: bool) -> &'static str {
    if accepted {
        if address.is_ipv4() { "accepted_ipv4" } else { "accepted_ipv6" }
    } else if address.port() == 0 {
        "zero_port"
    } else {
        match address.ip() {
            std::net::IpAddr::V4(_) => "invalid_ipv4",
            std::net::IpAddr::V6(ip) if ip.is_loopback() => "loopback_disabled",
            std::net::IpAddr::V6(ip) if ip.is_unspecified() => "unspecified",
            std::net::IpAddr::V6(ip) if ip.is_unicast_link_local() => "link_local",
            std::net::IpAddr::V6(ip) if ip.segments()[0] & 0xfe00 == 0xfc00 => "unique_local",
            _ => "outside_global_ipv6_prefix",
        }
    }
}
fn content_network_error() -> WorkgroupError {
    WorkgroupError::Network("共享服务暂不可用，请确认管理员在线并已更新客户端".into())
}

fn error_code(error: &WorkgroupError) -> &'static str {
    match error {
        WorkgroupError::Unauthorized => "unauthorized",
        WorkgroupError::Timeout => "timeout",
        WorkgroupError::Quarantined => "quarantined",
        WorkgroupError::AlreadyConfigured => "already_configured",
        WorkgroupError::Network(_) => "network_failure",
        WorkgroupError::Storage(_) => "storage_failure",
        WorkgroupError::Invalid(_) => "invalid_input",
    }
}
fn random_secret() -> Result<Zeroizing<[u8; 32]>> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|_| WorkgroupError::Storage("随机源不可用".into()))?;
    Ok(bytes)
}
fn next_revision(rev: u64) -> Result<u64> {
    rev.checked_add(1)
        .filter(|v| *v <= i64::MAX as u64)
        .ok_or(WorkgroupError::Unauthorized)
}
async fn write_json<T: Serialize>(send: &mut iroh::endpoint::SendStream, value: &T) -> Result<()> {
    let bytes = Zeroizing::new(
        serde_json::to_vec(value).map_err(|_| WorkgroupError::Invalid("消息编码失败".into()))?,
    );
    if bytes.len() > MAX_GROUP_FRAME {
        return Err(WorkgroupError::Invalid("工作组消息过大".into()));
    }
    send.write_all(&bytes)
        .await
        .map_err(|_| WorkgroupError::Network("发送工作组消息失败".into()))?;
    send.finish()
        .map_err(|_| WorkgroupError::Network("结束工作组消息失败".into()))?;
    Ok(())
}
async fn request<T: Serialize, R: serde::de::DeserializeOwned>(
    conn: &Connection,
    value: &T,
) -> Result<R> {
    let (mut send, mut recv) = conn
        .open_bi()
        .await
        .map_err(|_| WorkgroupError::Network("打开工作组流失败".into()))?;
    write_json(&mut send, value).await?;
    let bytes=Zeroizing::new(recv.read_to_end(MAX_GROUP_FRAME).await.map_err(|e|{
        use iroh::endpoint::{ReadToEndError,ReadError,ConnectionError};
        let rejected=match &e {
            ReadToEndError::Read(ReadError::ConnectionLost(ConnectionError::ApplicationClosed(close)))=>close.error_code.into_inner()==1,
            _=>matches!(conn.close_reason(),Some(ConnectionError::ApplicationClosed(close)) if close.error_code.into_inner()==1),
        };
        if rejected {WorkgroupError::Unauthorized}else{WorkgroupError::Network(format!("读取工作组响应失败；请核对 key、名称及管理员在线状态：{e}"))}
    })?);
    serde_json::from_slice(&bytes).map_err(|_| WorkgroupError::Unauthorized)
}

#[cfg(all(test, feature = "test-support"))]
mod tests {
    use super::*;
    pub(super) fn new_admin() -> Arc<Manager> {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        tm_storage::migrations::migrate(&store).unwrap();
        let socket = std::net::UdpSocket::bind("[::1]:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        drop(socket);
        let c = NetworkConfig {
            port,
            bind_ip: std::net::Ipv6Addr::LOCALHOST,
            advertised_ip: Some(std::net::Ipv6Addr::LOCALHOST),
            allow_loopback: true,
            ..NetworkConfig::default()
        };
        Manager::new(
            store,
            Arc::new(DeviceKey::generate()),
            Arc::new(MemoryGroupSecretStore::default()),
            c,
        )
        .unwrap()
    }
    async fn wait_for(m: &Manager, check: impl Fn(&WorkgroupStatus) -> bool) {
        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                if check(&m.status().unwrap()) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn stale_admin_entry_receives_signed_nas_without_invitation() {
        const CA: &str = "-----BEGIN CERTIFICATE-----
MIIBSDCB76ADAgECAghUuntD7Pu4tjAKBggqhkjOPQQDAjAgMR4wHAYDVQQDExVU
ZWFtTWFuYWdlciBUZXN0IE9ubHkwHhcNMjYxMjIwMDI1NTM5WhcNMzYxMjIxMDI1
NTM5WjAgMR4wHAYDVQQDExVUZWFtTWFuYWdlciBUZXN0IE9ubHkwWTATBgcqhkjO
PQIBBggqhkjOPQMBBwNCAARBLdLQ5dHxG1kk73TJUSDQnqMeQ7kLK1OmTFWUVFf0
Y5T0shszZoRvw9q8A28g4iB2oAirOHp/5wzRNPILZazFoxMwETAPBgNVHRMBAf8E
BTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIAblAVUZSCy7s04qDGrPLX+ABLkCfKqE
kmwo9q1c5kfpAiEA/NO3xT+kwUb7Ul/V5qgcrqCnpFL/ZoA0bCGnGT7BFUA=
-----END CERTIFICATE-----";
        let a = new_admin();
        let b = new_admin();
        a.create("upgrade".into(), "admin".into()).await.unwrap();
        b.join("upgrade".into(), "member".into(), a.invitation().await.unwrap()).await.unwrap();
        b.stop().await.unwrap();
        a.stop().await.unwrap();
        let port = change_port(&a);
        let service = DeviceKey::from_seed_bytes(&[23; 32]).device_id();
        a.publish_nas_profile(Some(NasProfile {
            service, addresses: vec![([127,0,0,1], 18761).into()], ca: CA.into(),
        })).unwrap();
        assert!(b.nas_profile().unwrap().is_none());
        b.start().await.unwrap();
        a.start().await.unwrap();
        wait_for(&b, |_| b.nas_profile().unwrap().is_some()).await;
        assert_eq!(b.nas_profile().unwrap().unwrap().1.unwrap().service, service);
        assert_eq!(b.state().unwrap().active_member(a.key.device_id()).unwrap().addresses[0].port(), port);
        a.stop().await.unwrap();
        b.stop().await.unwrap();
    }

    fn change_port(m: &Manager) -> u16 {
        let socket = std::net::UdpSocket::bind("[::1]:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        drop(socket);
        m.config.lock().unwrap().port = port;
        m.store.save_workgroup_port(port).unwrap();
        port
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn authenticated_peer_edit_presence_releases_and_expires() {
        let admin = new_admin();
        let guest = new_admin();
        for manager in [&admin, &guest] {
            manager.config.lock().unwrap().retry_interval = Duration::from_millis(150);
        }
        admin.create("编辑提示".into(), "A".into()).await.unwrap();
        guest.join("编辑提示".into(), "B".into(), admin.invitation().await.unwrap()).await.unwrap();
        let group = admin.sync_roster().unwrap().roster.group_id;
        wait_for(&guest, |s| s.connected_peers.len() == 1).await;

        let cell = PresenceCell { table: "tasks".into(), record: "task-1".into(), field: "executionNote".into(), child: None };
        let remote = guest.key.device_id();
        let wait_for_report = async |expected: bool| {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let reports = admin.peer_edit_presence(&group).unwrap();
                    if !expected && reports.is_empty() {
                        return;
                    }
                    if expected && reports.iter().any(|(device, report)| *device == remote && report.cell == cell && report.remaining_ms <= 15_000) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }).await.unwrap();
        };
        assert!(guest.set_edit_presence("other-group", 1, Some(cell.clone())).await.is_err());
        assert!(guest.set_edit_presence(&group, 1, Some(cell.clone())).await.unwrap());
        wait_for_report(true).await;
        assert!(guest.set_edit_presence(&group, 2, None).await.unwrap());
        wait_for_report(false).await;
        assert!(!guest.set_edit_presence(&group, 1, Some(cell.clone())).await.unwrap());

        assert!(guest.set_edit_presence(&group, 3, Some(cell.clone())).await.unwrap());
        wait_for_report(true).await;
        guest.edit_presence.lock().unwrap().1 = Some((group.clone(), PresenceLease::local(cell.clone(), Instant::now() - Duration::from_secs(15))));
        wait_for_report(false).await;

        guest.set_edit_presence(&group, 4, Some(cell)).await.unwrap();
        admin.revoke(remote).await.unwrap();
        assert!(admin.peer_edit_presence(&group).unwrap().is_empty());
        guest.stop().await.unwrap();
        admin.stop().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn nas_callbacks_have_bounded_scope_and_follow_revocation() {
        let admin = new_admin();
        let a = new_admin();
        let b = new_admin();
        admin.create("callback".into(), "admin".into()).await.unwrap();
        for (guest, name) in [(&a, "A"), (&b, "B")] {
            guest.join("callback".into(), name.into(), admin.invitation().await.unwrap()).await.unwrap();
        }
        let roster = admin.state().unwrap();
        let (sender, helper, next) = (a.key.device_id(), b.key.device_id(), admin.key.device_id());
        let service = DeviceKey::generate().device_id();
        let hint = discovery::Hint::callback(&a.key, service, &["[2400::123]:47840".parse().unwrap()]).unwrap();
        let mut queue = discovery::Discovery::default();
        queue.remember_callbacks(&roster, helper, next, service, Some(hint.clone()), vec![]);
        assert!(queue.due(&roster, service).is_empty());
        queue.remember_callbacks(&roster, helper, sender, service, Some(hint.clone()), vec![]);
        assert!(queue.for_helper(&roster, sender, service).is_empty());
        assert!(queue.due(&roster, next).is_empty());
        let via = queue.for_helper(&roster, next, service);
        assert_eq!(via.len(), 1);
        let mut receiver = discovery::Discovery::default();
        receiver.remember_callbacks(&roster, next, helper, service, None, via);
        assert!(receiver.for_helper(&roster, helper, service).is_empty());
        assert_eq!(receiver.due(&roster, service).len(), 1);
        assert!(receiver.due(&roster, service).is_empty());
        admin.revoke(sender).await.unwrap();
        assert!(queue.due(&admin.state().unwrap(), service).is_empty());
        assert!(queue.due(&roster, service).is_empty());
        for node in [a, b, admin] { node.stop().await.unwrap(); }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nas_bridge_uses_production_source_filter() {
        use crate::ipv4_path::tests::mapping;
        tokio::time::timeout(Duration::from_secs(15), async {
            let peer = new_admin();
            {
                let mut config = peer.config.lock().unwrap();
                config.advertised_ip = None;
                config.bind_ip = std::net::Ipv6Addr::UNSPECIFIED;
            }
            peer.start().await.unwrap();
            peer.create("test".into(), "member".into()).await.unwrap();
            peer.config.lock().unwrap().allow_loopback = false;
            let client = peer.direct_endpoint().unwrap();
            let nas = Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Disabled)
                .clear_ip_transports()
                .bind_addr("127.0.0.1:0").unwrap()
                .bind().await.unwrap();
            let id = DeviceId::from_bytes(*nas.id().as_bytes());
            peer.set_nas_service(Some(id));
            let a = mapping(&client).await;
            let b = mapping(&nas).await;
            let aa = a.address;
            let ca = a.bridge(b.address).await.unwrap();
            let cb = b.bridge(aa).await.unwrap();
            let source = ca.local;
            assert!(!peer.config().accepts_address(source));
            let guard = peer.nas_inbox.test_route(id, ca);
            let dest = nas_tunnel::destination(peer.key.device_id(), vec![cb.local]).unwrap();
            let conn = nas.connect(dest, nas_tunnel::ALPN).await.unwrap();
            nas_tunnel::announce_callback(&conn).await.unwrap();
            while peer.nas_inbox.active(id).is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            drop(guard);
            assert!(peer.nas_inbox.bridge_ticket(id, source).is_none());
            peer.stop().await.unwrap();
            nas.close().await;
        }).await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn crossed_dials_converge_and_preserve_legacy_roster() {
        let a = new_admin();
        let b = new_admin();
        let (admin, guest) = if a.key.device_id() < b.key.device_id() { (a,b) } else { (b,a) };
        admin.create("双向拨号".into(), "A".into()).await.unwrap();
        guest.join("双向拨号".into(), "B".into(), admin.invitation().await.unwrap()).await.unwrap();
        wait_for(&guest, |s| s.connected_peers.len() == 1).await;
        let remote = guest.key.device_id();
        let local = admin.key.device_id();
        let initial = admin.state().unwrap();
        assert!(!compatible_addresses(&initial.roster, &["192.168.1.3:47840".parse().unwrap()]));
        let mut wire = guest.wire_for_exchange(local, None).unwrap();
        wire.local_addresses = vec!["192.168.1.3:47840".parse().unwrap()];
        let generation = admin.generation.load(Ordering::SeqCst);
        admin.authorize(remote, wire, generation).await.unwrap();
        assert_eq!(admin.state().unwrap(),initial);
        let member = initial.active_member(remote).unwrap().clone();
        let sender = admin.clone();
        let attempt = tokio::spawn(async move {
            let guard = DialGuard(&sender, generation, remote);
            sender.dial_member(member, generation, guard, false).await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let chosen = |m:&Manager, id| m.sessions.lock().unwrap().get(&id)
                    .is_some_and(|s|s.initiator == local && s.connection.close_reason().is_none());
                if chosen(&admin,remote) && chosen(&guest,local) { break; }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap();
        assert!(!attempt.is_finished());
        guest.stop().await.unwrap();
        admin.stop().await.unwrap();
        attempt.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn dual_stack_ipv4_quic_and_forwarded_callback() {
        let client = new_admin();
        let peer = new_admin();
        for node in [&client, &peer] {
            {
                let mut config = node.config.lock().unwrap();
                config.advertised_ip = None;
                config.bind_ip = std::net::Ipv6Addr::UNSPECIFIED;
            }
            node.start().await.unwrap();
        }
        peer.create("独立服务".into(), "B".into()).await.unwrap();
        let service = DeviceKey::generate();
        let identity = service.device_id();
        peer.set_nas_service(Some(identity));
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(iroh::SecretKey::from_bytes(&service.to_seed_bytes()))
            .alpns(vec![nas_tunnel::ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports().bind_addr("127.0.0.1:0").unwrap().bind().await.unwrap();
        let target = SocketAddr::from(([127,0,0,1], peer.config().port));
        let pin = peer.key.device_id();
        let forward = nas_tunnel::forward(peer.direct_endpoint().unwrap(), identity, vec![], peer.nas_inbox()).await.unwrap();
        let conn = tokio::time::timeout(Duration::from_secs(5), endpoint.connect(
            EndpointAddr::new(iroh::PublicKey::from_bytes(pin.as_bytes()).unwrap()).with_ip_addr(target),nas_tunnel::ALPN
        )).await.unwrap().unwrap();
        nas_tunnel::announce_callback(&conn).await.unwrap();
        let session = tokio::time::timeout(Duration::from_secs(3),async {
            loop {
                if let Some(c) = peer.nas_inbox.active(identity) { break c; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap();
        let candidate = "[2400::1234]:47840".parse().unwrap();
        discovery::Hint::callback(&client.key,identity,&[candidate]).unwrap()
            .forward(identity,session);
        let stream = tokio::time::timeout(Duration::from_secs(3),conn.accept_uni()).await.unwrap().unwrap();
        assert_eq!(discovery::read_nas_hints(stream,pin,identity).await,vec![(client.key.device_id(),candidate)]);
        assert!(peer.status().unwrap().connected_peers.is_empty());
        drop(forward);
        endpoint.close().await;
        peer.stop().await.unwrap();
        client.stop().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn late_dial_failure_does_not_mask_a_live_peer() {
        let admin = new_admin();
        let guest = new_admin();
        admin.create("回拨测试".into(), "A".into()).await.unwrap();
        let invite = admin.invitation().await.unwrap();
        guest.join("回拨测试".into(), "B".into(), invite).await.unwrap();
        let peer = admin.key.device_id();
        wait_for(&guest, |s| s.connected_peers.contains(&peer)).await;
        let generation = guest.generation.load(Ordering::SeqCst);
        guest.record_dial_error(peer, generation, WorkgroupError::Timeout);
        assert!(guest.status().unwrap().last_error.is_none());
        guest.record_dial_error(peer, generation, WorkgroupError::Unauthorized);
        assert!(guest.status().unwrap().last_error.is_none());
        guest.stop().await.unwrap();
        guest.record_dial_error(peer, generation, WorkgroupError::Unauthorized);
        assert!(guest.status().unwrap().last_error.is_none());
        let current = guest.generation.load(Ordering::SeqCst);
        guest.record_dial_error(peer, current, WorkgroupError::Timeout);
        assert!(guest.status().unwrap().last_error.is_none());
        guest.record_dial_error(peer, current, WorkgroupError::Unauthorized);
        guest.record_dial_error(peer, current, WorkgroupError::Timeout);
        assert_eq!(guest.status().unwrap().last_error, Some(WorkgroupError::Unauthorized.to_string()));
        admin.stop().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn real_ipv6_address_updates_propagate_and_new_entry_preserves_pins() {
        let a = new_admin();
        let b = new_admin();
        let c = new_admin();
        let other = new_admin();
        a.create("更新组".into(), "A".into()).await.unwrap();
        let initial_key = a.invitation().await.unwrap();
        b.join("更新组".into(), "B".into(), initial_key.clone())
            .await
            .unwrap();
        c.join("更新组".into(), "C".into(), initial_key.clone())
            .await
            .unwrap();
        wait_for(&a, |s| s.connected_peers.len() == 2).await;
        let member = b.status().unwrap().local_member_id.unwrap();
        let original_revision = a.status().unwrap().revision;
        b.stop().await.unwrap();
        let guest_port = change_port(&b);
        b.start().await.unwrap();
        wait_for(&a, |s| {
            s.members
                .iter()
                .any(|m| m.device_id == b.key.device_id() && m.addresses[0].port() == guest_port)
        })
        .await;
        wait_for(&c, |s| {
            s.members
                .iter()
                .any(|m| m.device_id == b.key.device_id() && m.addresses[0].port() == guest_port)
        })
        .await;
        assert!(a.status().unwrap().revision > original_revision);
        // A different group with the same display name must not change either pinned identity.
        other.create("更新组".into(), "Other".into()).await.unwrap();
        let pinned = b.state().unwrap();
        assert!(matches!(
            b.refresh_entry("更新组".into(), other.invitation().await.unwrap())
                .await,
            Err(WorkgroupError::Unauthorized)
        ));
        assert_eq!(b.state().unwrap(), pinned);
        a.stop().await.unwrap();
        b.stop().await.unwrap();
        c.stop().await.unwrap();
        let admin_port = change_port(&a);
        a.start().await.unwrap();
        let new_key = a.invitation().await.unwrap();
        assert_ne!(new_key, initial_key);
        b.refresh_entry("更新组".into(), new_key.clone())
            .await
            .unwrap();
        wait_for(&b, |s| s.connected_peers.contains(&a.key.device_id())).await;
        assert_eq!(b.status().unwrap().local_member_id, Some(member));
        assert_eq!(
            b.state()
                .unwrap()
                .active_member(a.key.device_id())
                .unwrap()
                .addresses[0]
                .port(),
            admin_port
        );
        c.refresh_entry("更新组".into(), new_key).await.unwrap();
        wait_for(&a, |s| s.connected_peers.len() == 2).await;
        b.stop().await.unwrap();
        c.stop().await.unwrap();
        a.stop().await.unwrap();
        other.stop().await.unwrap();
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn expired_entry_can_refresh_but_revocation_and_quarantine_cannot() {
        let a = new_admin();
        let b = new_admin();
        a.config.lock().unwrap().authorization_ttl = Some(Duration::from_secs(1));
        a.create("短授权".into(), "A".into()).await.unwrap();
        b.join("短授权".into(), "B".into(), a.invitation().await.unwrap())
            .await
            .unwrap();
        let member = b.status().unwrap().local_member_id;
        b.stop().await.unwrap();
        a.stop().await.unwrap();
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(b.start().await.is_err());
        assert!(!b.status().unwrap().endpoint_started);
        let old_revision = a.state().unwrap().roster.revision;
        a.config.lock().unwrap().authorization_ttl = None;
        a.start().await.unwrap();
        let upgraded = a.state().unwrap();
        assert_eq!(upgraded.roster.revision, old_revision + 1);
        assert_eq!(upgraded.roster.valid_until_ms, AUTHORIZATION_WITHOUT_EXPIRY);
        let key = a.invitation().await.unwrap();
        assert_eq!(a.state().unwrap(), upgraded);
        b.refresh_entry("短授权".into(), key.clone()).await.unwrap();
        assert_eq!(b.status().unwrap().local_member_id, member);
        assert!(b.status().unwrap().authorization_does_not_expire);
        wait_for(&b, |s| s.connected_peers.len() == 1).await;
        b.stop().await.unwrap();
        a.revoke(b.key.device_id()).await.unwrap();
        let before = b.state().unwrap();
        assert!(b.refresh_entry("短授权".into(), key.clone()).await.is_err());
        assert_eq!(b.state().unwrap(), before);
        assert!(!b.status().unwrap().endpoint_started);
        b.quarantine_after_recovery().unwrap();
        assert!(matches!(
            b.refresh_entry("短授权".into(), key).await,
            Err(WorkgroupError::Quarantined)
        ));
        assert!(b.status().unwrap().quarantined);
        a.stop().await.unwrap();
    }
    #[tokio::test]
    async fn live_candidate_endpoint_and_connection_states_are_separate() {
        let m = new_admin();
        assert!(!m.status().unwrap().endpoint_started);
        m.start().await.unwrap();
        let s = m.status().unwrap();
        assert!(s.endpoint_started && s.address_ready);
        assert!(!s.configured && s.connected_peers.is_empty());
        m.config.lock().unwrap().allow_loopback = false;
        let started = std::time::Instant::now();
        let s = m.status().unwrap();
        assert!(started.elapsed() < Duration::from_millis(100));
        assert!(s.endpoint_started && !s.address_ready && !s.candidate_addresses.is_empty());
        m.stop().await.unwrap();
        let s = m.status().unwrap();
        assert!(!s.endpoint_started && !s.address_ready && s.candidate_addresses.is_empty());
    }
    #[tokio::test]
    async fn tombstones_monotonic_revisions_and_stopped_enrollment_are_enforced() {
        let a = new_admin();
        a.create("测试".into(), "管理员".into()).await.unwrap();
        let invite = Invitation::parse(&a.invitation().await.unwrap(), &a.config()).unwrap();
        let peer = DeviceKey::generate();
        let member = MemberId::new();
        let request = || Enrollment {
            group_id: invite.group_id.clone(),
            name: invite.name.clone(),
            epoch: invite.epoch,
            secret: invite.secret,
            device_id: peer.device_id(),
            member_id: member,
            display_name: "成员".into(),
            addresses: vec!["[::1]:50005".parse().unwrap()],
            accepts_profile: true,
            refresh_only: false,
        };
        let generation = a.generation.load(Ordering::SeqCst);
        let old = a
            .enroll(peer.device_id(), request(), generation)
            .await
            .unwrap();
        // A response lost by a fresh install can be retried with another proposed UUID.
        let mut retry = request();
        retry.member_id = MemberId::new();
        assert_eq!(
            a.enroll(peer.device_id(), retry, generation).await.unwrap(),
            old
        );
        a.revoke(peer.device_id()).await.unwrap();
        let revoked = a.state().unwrap();
        a.publish(old.clone()).unwrap();
        assert_eq!(a.state().unwrap(), revoked);
        let mut conflict = revoked.roster.clone();
        conflict.valid_until_ms += 1;
        assert!(
            a.publish(SignedRoster::sign(conflict, &a.key).unwrap())
                .is_err()
        );
        let mut resurrection = old.roster;
        resurrection.revision = revoked.roster.revision + 1;
        assert!(
            a.publish(SignedRoster::sign(resurrection, &a.key).unwrap())
                .is_err()
        );
        assert!(
            a.enroll(peer.device_id(), request(), generation)
                .await
                .is_err()
        );
        a.stop().await.unwrap();
        let fresh = DeviceKey::generate();
        let mut delayed = request();
        delayed.device_id = fresh.device_id();
        delayed.member_id = MemberId::new();
        assert!(
            a.enroll(fresh.device_id(), delayed, generation)
                .await
                .is_err()
        );
        assert_eq!(a.state().unwrap(), revoked);
    }
    #[tokio::test]
    async fn stopped_rotation_preserves_current_invitation() {
        let a = new_admin();
        a.create("测试".into(), "管理员".into()).await.unwrap();
        let before = a.invitation().await.unwrap();
        a.stop().await.unwrap();
        assert!(a.rotate().await.is_err());
        a.start().await.unwrap();
        assert_eq!(before, a.invitation().await.unwrap());
        a.stop().await.unwrap();
    }

    #[tokio::test]
    async fn rotation_commit_failure_invalidates_old_join_key_without_publishing_partial_epoch() {
        let a = new_admin();
        a.create("测试".into(), "管理员".into()).await.unwrap();
        let old = a.invitation().await.unwrap();
        let before = a.state().unwrap();
        // Freeze the DB at a conflicting higher revision to induce an actual atomic commit failure.
        let bindings: Vec<_> = before
            .roster
            .members
            .iter()
            .map(|m| GroupBinding {
                device_id: m.device_id,
                member_id: m.member_id,
                name: m.name.clone(),
                revoked: m.revoked,
                is_admin: true,
            })
            .collect();
        a.store
            .commit_workgroup(
                &before.roster.group_id,
                before.roster.revision + 1,
                &serde_json::to_string(&before).unwrap(),
                &bindings,
                a.key.device_id(),
                now_ms(),
            )
            .unwrap();
        assert!(a.rotate().await.is_err());
        assert_eq!(a.state().unwrap(), before);
        let invite = Invitation::parse(&old, &a.config()).unwrap();
        let peer = DeviceKey::generate();
        let req = Enrollment {
            group_id: invite.group_id.clone(),
            name: invite.name.clone(),
            epoch: invite.epoch,
            secret: invite.secret,
            device_id: peer.device_id(),
            member_id: MemberId::new(),
            display_name: "成员".into(),
            addresses: vec!["[::1]:50005".parse().unwrap()],
            accepts_profile: true,
            refresh_only: false,
        };
        assert!(matches!(
            a.enroll(peer.device_id(), req, a.generation.load(Ordering::SeqCst))
                .await,
            Err(WorkgroupError::Unauthorized)
        ));
        assert_ne!(a.invitation().await.unwrap(), old);
        a.stop().await.unwrap();
    }
}
