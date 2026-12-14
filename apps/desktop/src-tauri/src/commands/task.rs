use crate::error::{IpcError, IpcResult};
use crate::state::AppState;
use serde::Serialize;
use tauri::State;
use tm_app::task_service::TaskService;
use tm_core::ids::{ProjectId, TaskId};
use tm_core::task::TaskStatus;
use tm_storage::repo_impl::SqliteRepo;

#[derive(Serialize)]
pub struct TaskDto {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: u8,
    pub assignee_member_id: Option<String>,
    pub due_at_ms: Option<i64>,
    pub updated_at_ms: i64,
}

/// 写操作结果。`conflicts` 非空时，前端必须展示复核提示。
#[derive(Serialize)]
pub struct TaskWriteResult {
    pub task: TaskDto,
    pub conflicts: Vec<ConflictDto>,
}

#[derive(Serialize)]
pub struct ConflictDto {
    pub severity: String,
    pub description: String,
}

fn to_dto(t: &tm_core::task::Task) -> TaskDto {
    TaskDto {
        id: t.id.to_string(),
        project_id: t.project_id.to_string(),
        title: t.title.clone(),
        description: t.description.clone(),
        status: t.status.as_str().to_string(),
        priority: t.priority.value(),
        assignee_member_id: t.assignee.map(|m| m.to_string()),
        due_at_ms: t.due_at_ms,
        updated_at_ms: t.updated_at_ms,
    }
}

fn to_conflicts(cs: Vec<tm_core::conflict::BusinessConflict>) -> Vec<ConflictDto> {
    cs.into_iter()
        .map(|c| ConflictDto {
            severity: match c.severity() {
                tm_core::conflict::Severity::High => "high",
                tm_core::conflict::Severity::Medium => "medium",
                tm_core::conflict::Severity::Low => "low",
            }
            .to_string(),
            description: c.describe(),
        })
        .collect()
}

#[tauri::command]
pub fn set_task_description(
    state: State<'_, AppState>,
    id: String,
    description: Option<String>,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let result = svc
        .set_description(TaskId::parse(&id).map_err(IpcError::from)?, description)
        .map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&result.task),
        conflicts: to_conflicts(result.conflicts),
    })
}

#[tauri::command]
pub fn set_task_priority(
    state: State<'_, AppState>,
    id: String,
    priority: i32,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let result = svc
        .set_priority(TaskId::parse(&id).map_err(IpcError::from)?, priority)
        .map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&result.task),
        conflicts: to_conflicts(result.conflicts),
    })
}

#[tauri::command]
pub fn list_tasks(state: State<'_, AppState>, project_id: String) -> IpcResult<Vec<TaskDto>> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let pid = ProjectId::parse(&project_id).map_err(IpcError::from)?;
    Ok(svc
        .list(pid)
        .map_err(IpcError::from)?
        .iter()
        .map(to_dto)
        .collect())
}

#[tauri::command]
pub fn create_task(
    state: State<'_, AppState>,
    project_id: String,
    title: String,
) -> IpcResult<TaskDto> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let pid = ProjectId::parse(&project_id).map_err(IpcError::from)?;
    Ok(to_dto(
        &svc.create(pid, title, None).map_err(IpcError::from)?,
    ))
}

#[tauri::command]
pub fn set_task_status(
    state: State<'_, AppState>,
    id: String,
    status: String,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = TaskId::parse(&id).map_err(IpcError::from)?;
    let status = TaskStatus::parse(&status).map_err(IpcError::from)?;
    let outcome = svc.set_status(id, status).map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&outcome.task),
        conflicts: to_conflicts(outcome.conflicts),
    })
}

#[tauri::command]
pub fn rename_task(
    state: State<'_, AppState>,
    id: String,
    title: String,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = TaskId::parse(&id).map_err(IpcError::from)?;
    let outcome = svc.rename(id, title).map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&outcome.task),
        conflicts: to_conflicts(outcome.conflicts),
    })
}

#[tauri::command]
pub fn delete_task(state: State<'_, AppState>, id: String) -> IpcResult<()> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = TaskId::parse(&id).map_err(IpcError::from)?;
    svc.delete(id).map_err(IpcError::from)?;
    Ok(())
}

#[tauri::command]
pub fn set_task_due_date(
    state: State<'_, AppState>,
    id: String,
    due_at_ms: Option<i64>,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = TaskId::parse(&id).map_err(IpcError::from)?;
    let outcome = svc.set_due_date(id, due_at_ms).map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&outcome.task),
        conflicts: to_conflicts(outcome.conflicts),
    })
}

#[tauri::command]
pub fn set_task_assignee(
    state: State<'_, AppState>,
    id: String,
    member_id: Option<String>,
) -> IpcResult<TaskWriteResult> {
    let repo = SqliteRepo::new(&state.store);
    let svc = TaskService::new(&repo, &repo, &state.store, state.device_id, &state.clock);
    let id = TaskId::parse(&id).map_err(IpcError::from)?;
    let member = member_id
        .map(|m| tm_core::ids::MemberId::parse(&m))
        .transpose()
        .map_err(IpcError::from)?;
    let outcome = svc.assign(id, member).map_err(IpcError::from)?;
    Ok(TaskWriteResult {
        task: to_dto(&outcome.task),
        conflicts: to_conflicts(outcome.conflicts),
    })
}
