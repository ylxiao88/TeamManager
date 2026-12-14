use crate::error::{IpcError, IpcResult};
use crate::state::AppState;
use serde::Serialize;
use tauri::State;
use tm_app::project_service::ProjectService;
use tm_core::ids::ProjectId;
use tm_storage::repo_impl::SqliteRepo;

#[derive(Serialize)]
pub struct ProjectDto {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub task_count: usize,
    pub done_count: usize,
    pub created_at_ms: i64,
}

#[tauri::command]
pub fn list_projects(state: State<'_, AppState>) -> IpcResult<Vec<ProjectDto>> {
    let repo = SqliteRepo::new(&state.store);
    let svc = ProjectService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let summaries = svc.list_with_stats().map_err(IpcError::from)?;
    Ok(summaries
        .into_iter()
        .map(|s| ProjectDto {
            id: s.project.id.to_string(),
            name: s.project.name,
            description: s.project.description,
            task_count: s.task_count,
            done_count: s.done_count,
            created_at_ms: s.project.created_at_ms,
        })
        .collect())
}

#[tauri::command]
pub fn create_project(
    state: State<'_, AppState>,
    name: String,
    description: Option<String>,
) -> IpcResult<String> {
    let repo = SqliteRepo::new(&state.store);
    let svc = ProjectService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let p = svc.create(name, None).map_err(IpcError::from)?;
    // 走服务方法而非直接改仓储：保证这次描述变更也进入操作日志
    let p = svc
        .set_description(p.id, description)
        .map_err(IpcError::from)?;
    Ok(p.id.to_string())
}

#[tauri::command]
pub fn rename_project(state: State<'_, AppState>, id: String, name: String) -> IpcResult<()> {
    let repo = SqliteRepo::new(&state.store);
    let svc = ProjectService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = ProjectId::parse(&id).map_err(IpcError::from)?;
    svc.rename(id, name).map_err(IpcError::from)?;
    Ok(())
}

#[tauri::command]
pub fn set_project_description(
    state: State<'_, AppState>,
    id: String,
    description: Option<String>,
) -> IpcResult<()> {
    let repo = SqliteRepo::new(&state.store);
    let svc = ProjectService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    svc.set_description(ProjectId::parse(&id).map_err(IpcError::from)?, description)
        .map_err(IpcError::from)?;
    Ok(())
}

#[tauri::command]
pub fn delete_project(state: State<'_, AppState>, id: String) -> IpcResult<()> {
    let repo = SqliteRepo::new(&state.store);
    let svc = ProjectService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = ProjectId::parse(&id).map_err(IpcError::from)?;
    svc.delete(id).map_err(IpcError::from)?;
    Ok(())
}
