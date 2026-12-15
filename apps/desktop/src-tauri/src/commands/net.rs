use crate::{
    error::{IpcError, IpcResult},
    state::AppState,
};
use serde::Serialize;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tauri::State;
use tm_core::{
    device::DeviceId,
    repo::{DeviceRepository, MemberRepository},
};
use tm_net::{Node, RelayPolicy, Session};
use tm_storage::repo_impl::SqliteRepo;

#[derive(Default)]
pub struct NetworkState {
    node: Option<Arc<Node>>,
    sessions: HashMap<DeviceId, Session>,
}

impl NetworkState {
    pub async fn shutdown(&mut self) {
        if let Some(node) = self.node.take() {
            node.shutdown().await;
        }
        self.sessions.clear();
    }

    async fn status(&self, device_id: DeviceId) -> IpcResult<NetStatusDto> {
        let (running, listen_addrs, connections) = match &self.node {
            None => (false, vec![], vec![]),
            Some(node) => (
                true,
                node.direct_addrs()
                    .await
                    .map_err(IpcError::from)?
                    .into_iter()
                    .map(|a| a.to_string())
                    .collect(),
                node.connected_peers()
                    .into_iter()
                    .map(|(peer, member)| ConnectResultDto {
                        peer_device_id: peer.to_string(),
                        peer_member_id: member.to_string(),
                        connected: true,
                    })
                    .collect(),
            ),
        };
        Ok(NetStatusDto {
            running,
            device_id: device_id.to_string(),
            listen_addrs,
            relay_enabled: false,
            mdns_enabled: false,
            connections,
        })
    }
}

#[derive(Serialize)]
pub struct NetStatusDto {
    running: bool,
    device_id: String,
    listen_addrs: Vec<String>,
    relay_enabled: bool,
    mdns_enabled: bool,
    connections: Vec<ConnectResultDto>,
}

#[derive(Serialize)]
pub struct ConnectResultDto {
    peer_device_id: String,
    peer_member_id: String,
    connected: bool,
}

#[tauri::command]
pub async fn start_network(state: State<'_, AppState>) -> IpcResult<NetStatusDto> {
    let mut network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    if network.node.is_some() {
        return network.status(state.device_id).await;
    }
    let repo = SqliteRepo::new(&state.store);
    let local = DeviceRepository::local_device(&repo)
        .map_err(IpcError::from)?
        .ok_or_else(|| IpcError::new("no_local_device", "本机设备记录缺失", false))?;
    let member = local.member_id.ok_or_else(|| {
        IpcError::new(
            "local_member_required",
            "请先创建成员，并在设备列表将本机绑定到该成员，再启动网络",
            false,
        )
    })?;
    if !MemberRepository::get(&repo, member)
        .map_err(IpcError::from)?
        .is_some_and(|m| !m.is_deleted())
    {
        return Err(IpcError::new(
            "local_member_required",
            "本机绑定的成员已失效，请重新绑定",
            false,
        ));
    }
    let node = Node::start(
        Arc::new(tm_app::RepositoryAuthz::new(Arc::clone(&state.store))),
        Arc::clone(&state.device_key),
        local.display_name,
        member,
        RelayPolicy::Disabled,
    )
    .await
    .map_err(IpcError::from)?;
    // Keep a successfully started node even if address collection is not ready yet.
    network.node = Some(Arc::new(node));
    network.status(state.device_id).await
}

#[tauri::command]
pub async fn get_network_status(state: State<'_, AppState>) -> IpcResult<NetStatusDto> {
    state.network.lock().await.status(state.device_id).await
}

#[tauri::command]
pub async fn stop_network(state: State<'_, AppState>) -> IpcResult<NetStatusDto> {
    let mut network = state.network.lock().await;
    network.shutdown().await;
    network.status(state.device_id).await
}

#[tauri::command]
pub async fn connect_to_peer(
    state: State<'_, AppState>,
    device_id: String,
    addr: String,
) -> IpcResult<ConnectResultDto> {
    let target = DeviceId::parse(&device_id).map_err(IpcError::from)?;
    if target == state.device_id {
        return Err(IpcError::new("self_connection", "不能连接本机设备", false));
    }
    let sock = addr.parse::<std::net::SocketAddr>().map_err(|_| {
        IpcError::new(
            "bad_addr",
            "地址格式应为 IP:端口，例如 192.168.1.5:45678 或 [IPv6]:端口",
            false,
        )
    })?;
    // 只在取 Node 引用时持锁；拨号期间释放锁，避免阻塞其它网络命令。
    let node = {
        let network = state.network.lock().await;
        state.ensure_legacy_mode()?;
        network
            .node
            .as_ref()
            .map(Arc::clone)
            .ok_or_else(|| IpcError::from(tm_net::NetError::NotStarted))?
    };
    let repo = SqliteRepo::new(&state.store);
    let peer = DeviceRepository::get(&repo, target)
        .map_err(IpcError::from)?
        .ok_or_else(|| IpcError::new("unknown_device", "请先登记对端设备", false))?;
    if peer.member_id.is_none() {
        return Err(IpcError::new(
            "member_binding_mismatch",
            "请先为对端设备绑定成员",
            false,
        ));
    }
    let session =
        tokio::time::timeout(Duration::from_secs(20), node.connect_to(target, vec![sock]))
            .await
            .map_err(|_| {
                IpcError::new(
                    "connect_timeout",
                    "连接超时，请核对地址、防火墙和对端网络状态",
                    true,
                )
            })?
            .map_err(IpcError::from)?;
    let result = ConnectResultDto {
        peer_device_id: session.peer_device_id.to_string(),
        peer_member_id: session.claimed_member_id.to_string(),
        connected: true,
    };
    state.network.lock().await.sessions.insert(target, session);
    Ok(result)
}

#[tauri::command]
pub async fn disconnect_peer(state: State<'_, AppState>, device_id: String) -> IpcResult<()> {
    let peer = DeviceId::parse(&device_id).map_err(IpcError::from)?;
    let mut network = state.network.lock().await;
    if let Some(node) = &network.node {
        node.disconnect_peer(peer);
    }
    if let Some(session) = network.sessions.remove(&peer) {
        session.close().await;
    }
    Ok(())
}
