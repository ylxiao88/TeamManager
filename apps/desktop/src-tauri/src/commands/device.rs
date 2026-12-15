use crate::error::{IpcError, IpcResult};
use crate::state::AppState;
use serde::Serialize;
use tauri::State;
use tm_app::member_service::MemberService;
use tm_core::device::{DeviceId, TrustStatus};
use tm_core::ids::MemberId;
use tm_core::repo::DeviceRepository;
use tm_storage::repo_impl::SqliteRepo;

#[derive(Serialize)]
pub struct DeviceDto {
    pub device_id: String,
    pub display_name: String,
    pub member_id: Option<String>,
    pub trust_status: String,
    pub is_local: bool,
    pub last_seen_at_ms: Option<i64>,
}

#[tauri::command]
pub fn get_local_device(state: State<'_, AppState>) -> IpcResult<DeviceDto> {
    let repo = SqliteRepo::new(&state.store);
    let rec = repo
        .local_device()
        .map_err(IpcError::from)?
        .ok_or_else(|| IpcError::new("no_local_device", "本机设备记录缺失", false))?;
    Ok(DeviceDto {
        device_id: rec.device_id.to_string(),
        display_name: rec.display_name,
        member_id: rec.member_id.map(|m| m.to_string()),
        trust_status: rec.trust_status.as_str().to_string(),
        is_local: rec.is_local,
        last_seen_at_ms: rec.last_seen_at_ms,
    })
}

#[tauri::command]
pub fn list_devices(state: State<'_, AppState>) -> IpcResult<Vec<DeviceDto>> {
    let repo = SqliteRepo::new(&state.store);
    Ok(repo
        .list()
        .map_err(IpcError::from)?
        .into_iter()
        .map(|r| DeviceDto {
            device_id: r.device_id.to_string(),
            display_name: r.display_name,
            member_id: r.member_id.map(|m| m.to_string()),
            trust_status: r.trust_status.as_str().to_string(),
            is_local: r.is_local,
            last_seen_at_ms: r.last_seen_at_ms,
        })
        .collect())
}

#[tauri::command]
pub async fn register_peer_device(
    state: State<'_, AppState>,
    device_id: String,
    display_name: String,
) -> IpcResult<()> {
    let _network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    let svc = MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = DeviceId::parse(&device_id).map_err(IpcError::from)?;
    svc.register_peer_device(id, display_name, None)
        .map_err(IpcError::from)?;
    Ok(())
}

#[tauri::command]
pub async fn set_device_trust(
    state: State<'_, AppState>,
    device_id: String,
    trust_status: String,
) -> IpcResult<()> {
    let mut network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    let svc = MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = DeviceId::parse(&device_id).map_err(IpcError::from)?;
    let status = TrustStatus::parse(&trust_status).map_err(IpcError::from)?;
    let current = DeviceRepository::get(&repo, id)
        .map_err(IpcError::from)?
        .ok_or_else(|| IpcError::new("not_found", "设备不存在", false))?;
    if current.is_local {
        return Err(IpcError::new("local_device", "不能修改本机信任状态", false));
    }
    // Close the endpoint first, including pending inbound handshakes. Updating the DB then
    // closing known sessions would leave a race with a handshake not yet in the session map.
    network.shutdown().await;
    svc.set_trust(id, status).map_err(IpcError::from)?;
    Ok(())
}

#[tauri::command]
pub async fn bind_device_member(
    state: State<'_, AppState>,
    device_id: String,
    member_id: Option<String>,
) -> IpcResult<()> {
    let mut network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    let id = DeviceId::parse(&device_id).map_err(IpcError::from)?;
    let member = member_id
        .map(|m| MemberId::parse(&m))
        .transpose()
        .map_err(IpcError::from)?;
    if let Some(mid) = member {
        use tm_core::repo::MemberRepository;
        if !MemberRepository::get(&repo, mid)
            .map_err(IpcError::from)?
            .is_some_and(|m| !m.is_deleted())
        {
            return Err(IpcError::new("not_found", "成员不存在或已删除", false));
        }
    }
    if DeviceRepository::get(&repo, id)
        .map_err(IpcError::from)?
        .is_none()
    {
        return Err(IpcError::new("not_found", "设备不存在", false));
    }
    network.shutdown().await;
    MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock)
        .bind_device_member(id, member)
        .map_err(IpcError::from)
}
