use crate::error::{IpcError, IpcResult};
use crate::state::AppState;
use serde::Serialize;
use tauri::State;
use tm_app::member_service::MemberService;
use tm_core::member::MemberRole;
use tm_core::repo::MemberRepository;
use tm_storage::repo_impl::SqliteRepo;

#[derive(Serialize)]
pub struct MemberDto {
    pub id: String,
    pub display_name: String,
    pub role: String,
}

#[tauri::command]
pub fn list_members(state: State<'_, AppState>) -> IpcResult<Vec<MemberDto>> {
    let repo = SqliteRepo::new(&state.store);
    Ok(repo
        .list_active()
        .map_err(IpcError::from)?
        .into_iter()
        .map(|m| MemberDto {
            id: m.id.to_string(),
            display_name: m.display_name,
            role: m.role.as_str().to_string(),
        })
        .collect())
}

#[tauri::command]
pub async fn create_member(
    state: State<'_, AppState>,
    display_name: String,
    role: String,
) -> IpcResult<String> {
    let _network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    let svc = MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let role = MemberRole::parse(&role).map_err(IpcError::from)?;
    let m = svc.create(display_name, role).map_err(IpcError::from)?;
    Ok(m.id.to_string())
}

#[tauri::command]
pub async fn register_member(
    state: State<'_, AppState>,
    id: String,
    display_name: String,
    role: String,
) -> IpcResult<()> {
    let _network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock)
        .register_member(
            tm_core::ids::MemberId::parse(&id).map_err(IpcError::from)?,
            display_name,
            MemberRole::parse(&role).map_err(IpcError::from)?,
        )
        .map_err(IpcError::from)
}

#[tauri::command]
pub async fn rename_member(
    state: State<'_, AppState>,
    id: String,
    display_name: String,
) -> IpcResult<()> {
    let _network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock)
        .rename(
            tm_core::ids::MemberId::parse(&id).map_err(IpcError::from)?,
            display_name,
        )
        .map_err(IpcError::from)
}

#[tauri::command]
pub async fn delete_member(state: State<'_, AppState>, id: String) -> IpcResult<()> {
    // Serialize binding/deletion with network start/stop so the advertised identity cannot race.
    let _network = state.network.lock().await;
    state.ensure_legacy_mode()?;
    let repo = SqliteRepo::new(&state.store);
    MemberService::new(&repo, &repo, &state.store, state.device_id, &state.clock)
        .delete(tm_core::ids::MemberId::parse(&id).map_err(IpcError::from)?)
        .map_err(IpcError::from)
}
