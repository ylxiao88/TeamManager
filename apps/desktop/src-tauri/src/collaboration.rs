use crate::{
    commands::workspace::{ipc, now},
    error::{IpcError, IpcResult},
    group_content::{self, Reply},
    state::AppState,
    workspace_engine::evaluate,
    workspace_sync::{add_diagnostics, record_attempt, SyncStage},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::time::Instant;
use tauri::State;
use tm_core::{device::DeviceId, ids::ProjectId};
use tm_storage::db::SqliteStore;
use tm_storage::workspace::DailyRevision;
use tm_storage::workspace::{MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES, WORKSPACE_OPERATIONS_QUEUE};
use tm_workgroup::ContentRequest;

const MESSAGES: &str = "messages";
const OUTBOX: &str = "offline_workspace";
const LOCAL_HISTORY: usize = 40;
const SHARED_HISTORY: usize = 500;

fn failure(message: impl Into<String>) -> IpcError {
    IpcError::new("offline_workspace", message, false)
}

pub(crate) fn read<T: Default + DeserializeOwned>(
    store: &SqliteStore,
    group: &str,
    kind: &str,
) -> IpcResult<T> {
    store
        .collaboration_local_get(group, kind)
        .map_err(ipc)?
        .map(|json| serde_json::from_str(&json).map_err(|_| failure("无法读取本机协作记录")))
        .transpose()
        .map(Option::unwrap_or_default)
}

pub(crate) fn write<T: Serialize>(store: &SqliteStore, group: &str, kind: &str, data: &T) -> IpcResult<()> {
    let data = serde_json::to_string(data).map_err(|_| failure("无法保存本机协作记录"))?;
    let limit = if kind == WORKSPACE_OPERATIONS_QUEUE {
        MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES
    } else {
        12_000_000
    };
    if data.len() > limit {
        return Err(failure("本机待提交或共享记录已达容量上限"));
    }
    store
        .collaboration_local_put(group, kind, &data)
        .map_err(ipc)
}

#[derive(Default, Serialize, Deserialize)]
struct Outbox {
    base: Option<Value>,
    preview: Option<Value>,
    edits: Vec<Edit>,
    conflict: Option<String>,
    #[serde(default)]
    upgrade_required: bool,
    #[serde(default)]
    legacy_offline_supported: bool,
    #[serde(default)]
    last_successful_confirmation_at: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Edit {
    id: String,
    action: String,
    payload: Value,
}

impl Outbox {
    fn view(&self) -> Value {
        let issue = self.conflict.as_deref().or(self
            .upgrade_required
            .then_some("管理员客户端需要升级后才能接收离线修改。"));
        json!({"snapshot":self.preview.as_ref().or(self.base.as_ref()),"confirmedAt":self.base.as_ref().and_then(|base| base["revisionAt"].as_str()),"confirmedRevision":self.base.as_ref().and_then(|base| base["dailyRevision"].as_object()),"edits":self.edits,"conflict":issue})
    }

    fn member_view(&self, state: &AppState, peer: &tm_workgroup::ContentPeer) -> Value {
        let mut view = self.view();
        add_diagnostics(state, peer, &mut view, (self.edits.len(), 0), self.last_successful_confirmation_at.as_deref());
        view
    }

    fn still_sending(&self, base: (u64, u64), edit: &Edit) -> bool {
        self.conflict.is_none()
            && self.edits.first() == Some(edit)
            && self.base.as_ref().map(crate::workspace_sync::snapshot_version) == Some(base)
    }
}

pub(crate) fn peer_base(state: &AppState, peer: &tm_workgroup::ContentPeer) -> IpcResult<Option<Value>> {
    let outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    Ok(outbox.edits.is_empty().then_some(outbox.base).flatten())
}

pub(crate) fn confirmed_base(state: &AppState, peer: &tm_workgroup::ContentPeer) -> IpcResult<Option<Value>> {
    if peer.is_admin { return Ok(None); }
    let outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    Ok(outbox.base)
}

pub(crate) fn merge_authority_response(state: &AppState, peer: &tm_workgroup::ContentPeer, requested_base: (u64,u64), snapshot: Value) -> IpcResult<Value> {
    if snapshot.is_null() { return Ok(snapshot); }
    let version = crate::workspace_sync::snapshot_version(&snapshot);
    if version < requested_base {
        return Err(IpcError::new("workspace_rollback","管理员的数据版本早于成员已确认版本，已保留本机数据",false));
    }
    if let Some(latest) = confirmed_base(state, peer)?
        && crate::workspace_sync::snapshot_version(&latest) > version
    { return Ok(latest); }
    remember(state, &snapshot)?;
    Ok(snapshot)
}

pub(crate) fn remember_capabilities(state: &AppState, peer: &tm_workgroup::ContentPeer, reply: &Value) -> IpcResult<()> {
    if peer.is_admin { return Ok(()); }
    let mut outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    let supports = reply["offlineEdits"] == true;
    if outbox.legacy_offline_supported != supports {
        outbox.legacy_offline_supported = supports;
        write(&state.store, &peer.group_id, OUTBOX, &outbox)?;
    }
    Ok(())
}

pub(crate) fn same_peer(state: &AppState, previous: &tm_workgroup::ContentPeer) -> IpcResult<tm_workgroup::ContentPeer> {
    let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
    if peer.group_id != previous.group_id || peer.device_id != previous.device_id || peer.is_admin != previous.is_admin {
        return Err(failure("工作组已变化，请刷新后重试"));
    }
    Ok(peer)
}

pub(crate) fn has_pending(state: &AppState) -> IpcResult<bool> {
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if peer.is_admin {
        return Ok(false);
    }
    let waiting: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    Ok(!waiting.edits.is_empty())
}

fn report_data_version(state: &AppState, group: &str, snapshot: &Value) {
    let daily = &snapshot["dailyRevision"];
    let date = daily["date"]
        .as_str()
        .filter(|date| date.len() == 8 && date.bytes().all(|digit| digit.is_ascii_digit()));
    let version = date
        .zip(daily["sequence"].as_u64().filter(|sequence| *sequence > 0))
        .map(|(date, sequence)| format!("{date}.{sequence}"))
        .or_else(|| {
            snapshot["revision"]
                .as_u64()
                .map(|revision| revision.to_string())
        });
    if let Some(version) = version {
        state.workgroup.remember_data_version(group, version);
    }
}

// Caller holds the local collaboration gate. Never replace an active draft with a server read.
pub(crate) fn remember(state: &AppState, snapshot: &Value) -> IpcResult<()> {
    if snapshot.is_null() {
        return Ok(());
    }
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if peer.is_admin {
        report_data_version(state, &peer.group_id, snapshot);
        return Ok(());
    }
    crate::workspace_sync::remember_baseline(state,&peer,snapshot)?;
    let mut box_: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    if box_.base.as_ref().is_some_and(|base|crate::workspace_sync::snapshot_version(base)>crate::workspace_sync::snapshot_version(snapshot)) {
        return Err(IpcError::new("workspace_rollback","管理员的数据版本早于成员已确认版本，已保留本机数据",false));
    }
    // A client upgrade can add metadata to an otherwise unchanged authority revision.
    if box_.edits.is_empty() && box_.base.as_ref() != Some(snapshot) {
        box_.base = Some(snapshot.clone());
        write(&state.store, &peer.group_id, OUTBOX, &box_)?;
    }
    if let Some(base) = &box_.base {
        report_data_version(state, &peer.group_id, base);
    }
    Ok(())
}

#[tauri::command]
pub async fn save_offline_edit(
    state: State<'_, AppState>,
    revision: u64,
    action: String,
    payload: Value,
    request_id: Option<String>,
) -> IpcResult<Value> {
    let _gate = state.collaboration_gate.lock().await;
    let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
    let waiting: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    if !peer.is_admin && waiting.edits.is_empty() && let Some(base) = waiting.base.filter(|base| base["peerOperations"] == true) {
        let staged = crate::workspace_sync::queue(&state, &peer, &base, revision, action, payload)?;
        let network = state.workgroup.status().map_err(IpcError::from)?;
        if network.admin.is_some_and(|admin| network.connected_peers.contains(&admin)) {
            drop(_gate);
            return crate::workspace_sync::poll(&state, &peer, true, false).await;
        }
        return Ok(staged);
    }
    queue_edit(&state, revision, action, payload, request_id)
}

fn legacy_edit(action: &str, payload: &Value) -> bool {
    payload["id"].is_string() && matches!(action,
        "save_project" | "set_project_progress" | "save_task" | "set_task_field" |
        "set_table_cell" | "save_person" | "save_market" | "set_market_pin" | "save_procurement")
}

fn legacy_commit_revision(snapshot: &Value, base_revision: u64) -> Result<u64, &'static str> {
    let revision = snapshot["revision"].as_u64().filter(|revision| *revision > 0)
        .ok_or("invalid_response")?;
    if !snapshot["data"].is_object() {
        return Err("invalid_response");
    }
    if revision <= base_revision {
        return Err("workspace_rollback");
    }
    Ok(revision)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_upload_requires_a_newer_data_snapshot_before_dequeue() {
        assert_eq!(legacy_commit_revision(&json!({"revision":2,"data":{}}), 3), Err("workspace_rollback"));
        assert_eq!(legacy_commit_revision(&json!({"revision":3,"data":{}}), 3), Err("workspace_rollback"));
        assert_eq!(legacy_commit_revision(&json!({"revision":4}), 3), Err("invalid_response"));
        assert_eq!(legacy_commit_revision(&json!({"revision":4,"data":{}}), 3), Ok(4));
    }

    #[test]
    fn legacy_upload_revalidates_the_queue_without_blocking_new_drafts() {
        let edit = Edit { id: "one".into(), action: "save_task".into(), payload: json!({"title":"One"}) };
        let mut outbox = Outbox {
            base: Some(json!({"revision":3,"peerReceiptHead":7})),
            edits: vec![edit.clone()],
            ..Default::default()
        };
        outbox.edits.push(Edit { id: "two".into(), action: "save_task".into(), payload: json!({}) });
        assert!(outbox.still_sending((3, 7), &edit));
        assert!(!outbox.still_sending((3, 6), &edit));
        outbox.edits[0].payload["title"] = json!("Changed");
        assert!(!outbox.still_sending((3, 7), &edit));
        outbox.edits.clear();
        assert!(!outbox.still_sending((3, 7), &edit));
    }
}

#[tauri::command]
pub async fn save_workspace_action(state: State<'_, AppState>, revision: u64, action: String, payload: Value, draft_id: Option<String>) -> IpcResult<Value> {
    let gate = state.collaboration_gate.lock().await;
    if state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) { return Err(failure("程序正在退出")); }
    let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
    let network = state.workgroup.status().map_err(IpcError::from)?;
    let admin_connected = network.admin.is_some_and(|admin| network.connected_peers.contains(&admin));
    if draft_id.is_some() && (payload.get("id").is_some_and(|v| !v.is_null()) ||
        !matches!(action.as_str(),"save_task"|"save_task_with_fields"|"save_project"|"save_procurement"|"save_market"|"save_person") ||
        draft_id.as_deref().is_some_and(|id| ProjectId::parse(id).is_err())) { return Err(failure("新行标识无效")); }
    let mut request_id = draft_id;
    if !peer.is_admin {
        let outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
        if outbox.edits.is_empty() && crate::workspace_sync::supports(&action)
            && let Some(base) = outbox.base.as_ref().filter(|base| base["peerOperations"] == true)
        {
            let result = crate::workspace_sync::queue_draft(&state, &peer, base, revision, action, payload, request_id)?;
            return Ok(result);
        }
        if request_id.is_none() && legacy_edit(&action, &payload) && outbox.legacy_offline_supported {
            request_id = Some(ProjectId::new().to_string());
        }
        if !admin_connected || !outbox.edits.is_empty() {
            return queue_edit(&state, revision, action, payload, request_id);
        }
    }
    drop(gate);
    match group_content::perform_edit(&state, revision, action, payload, request_id).await {
        Ok(snapshot) => Ok(json!({"confirmedAt":snapshot["revisionAt"],"confirmedRevision":snapshot["dailyRevision"],"snapshot":snapshot,"edits":[],"conflict":null})),
        Err(error) if error.code == "offline_queued" => cached_workspace(&state).await,
        Err(error) => Err(error),
    }
}

async fn cached_workspace(state: &AppState) -> IpcResult<Value> {
    let _gate = state.collaboration_gate.lock().await;
    let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
    if peer.is_admin { return Ok(Outbox::default().view()); }
    let outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    if outbox.edits.is_empty() && let Some(base) = outbox.base.as_ref().filter(|base| base["peerOperations"] == true) {
        let mut view = crate::workspace_sync::cached_view(state, &peer, base)?;
        // The last legacy edit can carry the baseline that enables signed operations.
        if view["diagnostics"]["lastSuccessfulConfirmationAt"].is_null() {
            view["diagnostics"]["lastSuccessfulConfirmationAt"] = json!(outbox.last_successful_confirmation_at);
        }
        return Ok(view);
    }
    Ok(outbox.member_view(state, &peer))
}

#[tauri::command]
pub async fn read_workspace_sync(state: State<'_, AppState>) -> IpcResult<Value> {
    cached_workspace(&state).await
}

pub(crate) fn queue_edit(
    state: &AppState,
    revision: u64,
    action: String,
    mut payload: Value,
    request_id: Option<String>,
) -> IpcResult<Value> {
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if peer.is_admin {
        return Err(failure("管理员的工作台可以直接保存"));
    }
    let collection = match action.as_str() {
        "save_project" | "set_project_progress" => "projects",
        "save_task" | "set_task_field" => "tasks",
        "save_person" => "people",
        "save_market" | "set_market_pin" => "marketOpportunities",
        "save_procurement" => "procurements",
        "set_table_cell" => match payload["table"].as_str() {
            Some("projects") => "projects",
            Some("people") => "people",
            Some("marketOpportunities") => "marketOpportunities",
            Some("procurements") => "procurements",
            _ => return Err(failure("离线时只可编辑已有记录")),
        },
        _ => return Err(failure("该操作需要连接管理员。离线时可编辑已有记录。")),
    };
    group_content::allowed_edit(&peer, &action, &mut payload)?;
    let mut box_: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    if box_.conflict.is_some() || box_.edits.len() >= 32 {
        return Err(failure("请先处理本机待提交的修改"));
    }
    let current = box_
        .preview
        .as_ref()
        .or(box_.base.as_ref())
        .ok_or_else(|| failure("请先连接管理员读取团队数据"))?;
    let id = payload["id"]
        .as_str()
        .ok_or_else(|| failure("离线时只可编辑已有记录"))?;
    if current["revision"].as_u64() != Some(revision)
        || !current["data"][collection]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["id"] == id))
    {
        return Err(IpcError::new(
            "conflict",
            "本机离线数据已变化，请刷新后重试",
            true,
        ));
    }
    let at = now().map_err(ipc)?;
    let next=evaluate(json!({"kind":"mutate","data":current["data"],"revision":revision,"action":action,"payload":payload,"actor":"本机待提交","at":at})).map_err(ipc)?;
    let mut preview = current.clone();
    preview["data"] = next["data"].clone();
    preview["revisionAt"] = json!(at);
    if let Some(previous) = current.get("dailyRevision") {
        let previous: Option<DailyRevision> = serde_json::from_value(previous.clone())
            .map_err(|_| failure("本机缓存版本格式无效"))?;
        preview["dailyRevision"] = json!(DailyRevision::next(&at, previous.as_ref()).map_err(ipc)?);
    }
    preview["revision"] = json!(
        revision
            .checked_add(1)
            .filter(|value| *value <= 9_007_199_254_740_991)
            .ok_or_else(|| failure("离线版本已达上限"))?
    );
    box_.preview = Some(preview);
    let edit_id = request_id.unwrap_or_else(|| ProjectId::new().to_string());
    if ProjectId::parse(&edit_id).is_err() || box_.edits.iter().any(|edit| edit.id == edit_id) {
        return Err(failure("待提交标识无效"));
    }
    box_.edits.push(Edit {
        id: edit_id,
        action,
        payload,
    });
    write(&state.store, &peer.group_id, OUTBOX, &box_)?;
    state.workspace_sync_wake.notify_one();
    Ok(box_.member_view(state, &peer))
}

#[tauri::command]
pub async fn offline_workspace(state: State<'_, AppState>, sync: bool) -> IpcResult<Value> {
    let poll = state.workspace_sync_gate.lock().await;
    if state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) {
        return Err(failure("程序正在退出"));
    }
    let gate = state.collaboration_gate.lock().await;
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if peer.is_admin {
        return Ok(Outbox::default().view());
    }
    let mut box_: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    // A poll sends at most one edit, so the UI can stay responsive during reconnection.
    if let Some(base) = &box_.base {
        report_data_version(&state, &peer.group_id, base);
    }
    if box_.edits.is_empty() && (box_.base.as_ref().is_some_and(|base| base["peerOperations"] == true) || !sync) {
        drop(gate);
        drop(poll);
        return crate::workspace_sync::poll(&state, &peer, sync, true).await;
    }
    if sync
        && box_.conflict.is_none()
        && let Some(edit) = box_.edits.first().cloned()
    {
        let requested_base = box_
            .base
            .as_ref()
            .map(crate::workspace_sync::snapshot_version)
            .filter(|(revision, _)| *revision > 0)
            .ok_or_else(|| failure("待提交数据缺少基础版本"))?;
        let revision = requested_base.0;
        let capability =
            group_content::task_field_capability(&edit.action, &edit.payload).map(|(flag, _)| flag);
        drop(gate);
        let started = Instant::now();
        let authority = group_content::request_for_group::<Value>(
            &state,
            &peer.group_id,
            ContentRequest::Workspace {
                known_revision: Some(revision),
            },
        )
        .await;
        let elapsed = started.elapsed();
        let gate = state.collaboration_gate.lock().await;
        let peer = same_peer(&state, &peer)?;
        box_ = read(&state.store, &peer.group_id, OUTBOX)?;
        if !box_.still_sending(requested_base, &edit) {
            return Ok(box_.member_view(&state, &peer));
        }
        match authority {
            Ok(reply)
                if reply["offlineEdits"] == true
                    && (edit.action != "set_project_progress"
                        || reply["projectProgress"] == true)
                    && (edit.action != "set_market_pin" || reply["marketPin"] == true)
                    && capability.is_none_or(|flag| reply[flag] == true) =>
            {
                if box_.upgrade_required {
                    box_.upgrade_required = false;
                    write(&state.store, &peer.group_id, OUTBOX, &box_)?;
                }
            }
            Ok(_) => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, Some(("upgrade_required", false)));
                if !box_.upgrade_required {
                    box_.upgrade_required = true;
                    write(&state.store, &peer.group_id, OUTBOX, &box_)?;
                }
                return Ok(box_.member_view(&state, &peer));
            }
            Err(error) => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, Some((&error.code, error.retryable)));
                if error.retryable { return Ok(box_.member_view(&state, &peer)); }
                return Err(error);
            }
        }
        drop(gate);
        let started = Instant::now();
        let answer = group_content::request_for_group::<Value>(
            &state,
            &peer.group_id,
            ContentRequest::UploadEdit {
                revision,
                action: edit.action.clone(),
                payload: edit.payload.clone(),
                request_id: edit.id.clone(),
            },
        )
        .await;
        let elapsed = started.elapsed();
        let _gate = state.collaboration_gate.lock().await;
        let peer = same_peer(&state, &peer)?;
        box_ = read(&state.store, &peer.group_id, OUTBOX)?;
        if !box_.still_sending(requested_base, &edit) {
            return Ok(box_.member_view(&state, &peer));
        }
        match answer {
            Ok(snapshot) if capability.is_some_and(|flag| snapshot[flag] != true) => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, Some(("invalid_response", false)));
                box_.conflict = Some("管理员端未确认任务字段保存，请核对后重新提交。".into());
                write(&state.store, &peer.group_id, OUTBOX, &box_)?;
            }
            Ok(snapshot) => {
                let committed = match legacy_commit_revision(&snapshot, revision) {
                    Ok(committed) => committed,
                    Err(reason) => {
                        record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, Some((reason, false)));
                        return Ok(box_.member_view(&state, &peer));
                    }
                };
                crate::workspace_sync::remember_baseline(&state,&peer,&snapshot)?;
                box_.edits.remove(0);
                if let Ok(at) = now() { box_.last_successful_confirmation_at = Some(at); }
                if box_.edits.is_empty() {
                    box_.preview = None;
                } else if committed != revision + 1 {
                    box_.conflict = Some("团队数据已变化，请对照后重新应用剩余修改。".into());
                }
                box_.base = Some(snapshot);
                write(&state.store, &peer.group_id, OUTBOX, &box_)?;
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, None);
                if let Some(base) = &box_.base {
                    report_data_version(&state, &peer.group_id, base);
                }
            }
            Err(error) => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, Some((&error.code, error.retryable)));
                if !error.retryable || error.code == "conflict" {
                    box_.conflict = Some(error.message);
                    write(&state.store, &peer.group_id, OUTBOX, &box_)?;
                }
            }
        }
    }
    Ok(box_.member_view(&state, &peer))
}

#[tauri::command]
pub async fn discard_offline_edits(state: State<'_, AppState>) -> IpcResult<()> {
    // A legacy upload can be accepted while its response is in flight.
    let _poll = state.workspace_sync_gate.lock().await;
    let _gate = state.collaboration_gate.lock().await;
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    let outbox: Outbox = read(&state.store, &peer.group_id, OUTBOX)?;
    if outbox.edits.is_empty() && outbox.base.as_ref().is_some_and(|base| base["peerOperations"]==true) {
        return Err(failure("成员间的待同步修改须逐项处理"));
    }
    write(
        &state.store,
        &peer.group_id,
        OUTBOX,
        &Outbox {
            base: outbox.base,
            legacy_offline_supported: outbox.legacy_offline_supported,
            last_successful_confirmation_at: outbox.last_successful_confirmation_at,
            ..Default::default()
        },
    )
}

pub(crate) async fn run_workspace_sync(app: tauri::AppHandle) {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(3));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = timer.tick() => {},
            _ = state.workspace_sync_wake.notified() => {},
        }
        if state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) { continue; }
        let Ok(network) = state.workgroup.status() else { continue; };
        if !network.configured || network.is_admin || network.connected_peers.is_empty() { continue; }
        let Ok(peer) = state.workgroup.local_content_peer() else { continue; };
        let online = network.admin.is_some_and(|admin| network.connected_peers.contains(&admin));
        if online && !peer_base(&state, &peer).ok().flatten().is_some_and(|base| base["peerOperations"] == true) {
            if has_pending(&state).unwrap_or(false) && let Err(error) = offline_workspace(app.state(), true).await {
                tracing::debug!(code=%error.code, "兼容模式同步暂未完成");
            }
            continue;
        }
        if let Err(error) = crate::workspace_sync::poll(&state, &peer, online, true).await {
            tracing::debug!(code=%error.code, "同步工作台暂未完成");
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Message {
    id: String,
    text: String,
    at: String,
}

fn valid_message(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 6000
        && text
            .chars()
            .all(|ch| !ch.is_control() || matches!(ch, '\n' | '\r' | '\t'))
}

#[derive(Serialize, Deserialize)]
struct Post {
    device_id: DeviceId,
    message: Message,
}

pub(crate) fn own_messages(
    store: &SqliteStore,
    group: &str,
    local: DeviceId,
) -> IpcResult<Vec<Message>> {
    let messages: Vec<Post> = read(store, group, MESSAGES)?;
    Ok(messages
        .into_iter()
        .filter(|post| post.device_id == local)
        .map(|post| post.message)
        .collect())
}

#[tauri::command]
pub async fn post_group_message(state: State<'_, AppState>, text: String) -> IpcResult<()> {
    let text = text.trim();
    if !valid_message(text) {
        return Err(failure("请输入 1–6000 字节的有效留言"));
    }
    let _gate = state.collaboration_gate.lock().await;
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    let mut posts: Vec<Post> = read(&state.store, &peer.group_id, MESSAGES)?;
    posts.insert(
        0,
        Post {
            device_id: state.device_id,
            message: Message {
                id: ProjectId::new().to_string(),
                text: text.into(),
                at: now().map_err(ipc)?,
            },
        },
    );
    let mut owned = 0;
    posts.retain(|post| {
        if post.device_id == state.device_id {
            owned += 1;
            owned <= LOCAL_HISTORY
        } else {
            true
        }
    });
    posts.truncate(SHARED_HISTORY);
    write(&state.store, &peer.group_id, MESSAGES, &posts)
}

#[tauri::command]
pub async fn list_group_messages(state: State<'_, AppState>) -> IpcResult<Value> {
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    let status = state.workgroup.status().map_err(IpcError::from)?;
    let candidates: Vec<_> = status
        .connected_peers
        .into_iter()
        .filter(|id| peer.active_devices.contains(id) && *id != state.device_id)
        .collect();
    let mut received = Vec::new();
    for batch in candidates.chunks(4) {
        let mut requests = tokio::task::JoinSet::new();
        for &device in batch {
            let manager = state.workgroup.clone();
            requests.spawn(async move { (device, manager.request_peer_messages(device).await) });
        }
        while let Some(result) = requests.join_next().await {
            let Ok((device, Ok(bytes))) = result else {
                continue;
            };
            if let Ok(Reply::Ok { value }) = serde_json::from_slice::<Reply<Vec<Message>>>(&bytes) {
                received.extend(
                    value
                        .into_iter()
                        .take(LOCAL_HISTORY)
                        .filter(|message| {
                            ProjectId::parse(&message.id).is_ok()
                                && valid_message(&message.text)
                                && time::OffsetDateTime::parse(
                                    &message.at,
                                    &time::format_description::well_known::Rfc3339,
                                )
                                .is_ok()
                        })
                        .map(|message| Post {
                            device_id: device,
                            message,
                        }),
                );
            }
        }
    }
    let _gate = state.collaboration_gate.lock().await;
    let current = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if current.group_id != peer.group_id {
        return Err(failure("工作组已变化，请重试"));
    }
    let mut posts: Vec<Post> = read(&state.store, &peer.group_id, MESSAGES)?;
    let mut changed = false;
    for post in received {
        if current.active_devices.contains(&post.device_id)
            && !posts
                .iter()
                .any(|row| row.device_id == post.device_id && row.message.id == post.message.id)
        {
            posts.push(post);
            changed = true;
        }
    }
    if changed {
        posts.sort_by(|a, b| b.message.at.cmp(&a.message.at));
        // Preserve local outgoing history when the receive history reaches its limit.
        let mut incoming = 0;
        posts.retain(|post| {
            if post.device_id == state.device_id {
                true
            } else {
                incoming += 1;
                incoming <= SHARED_HISTORY - LOCAL_HISTORY
            }
        });
        write(&state.store, &peer.group_id, MESSAGES, &posts)?;
    }
    Ok(json!(posts))
}
