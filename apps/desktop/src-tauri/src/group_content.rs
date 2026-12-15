use crate::{
    commands::workspace::{ipc, now},
    error::{IpcError, IpcResult},
    ota::Updates,
    state::AppState,
    workspace_engine::evaluate,
};

fn update_platform(value: &str) -> tm_workgroup::Result<crate::ota_package::Platform> {
    crate::ota_package::Platform::parse(value)
        .ok_or_else(|| tm_workgroup::WorkgroupError::Invalid("不支持的客户端更新平台".into()))
}
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::sync::Arc;
use tauri::State;
use tm_core::{device::DeviceId, error::DomainError};
use tm_storage::{
    db::SqliteStore,
    workspace::{WorkspaceDocument, WorkspaceRecord},
};
use tm_workgroup::{ContentPeer, ContentRequest, ContentService, WorkgroupError};

pub struct GroupContent {
    pub store: Arc<SqliteStore>,
    pub updates: Arc<Updates>,
    pub device_id: DeviceId,
    pub device_key: Option<Arc<tm_identity::device_key::DeviceKey>>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Reply<T> {
    Ok { value: T },
    Error { error: IpcError },
}

pub fn encode<T: Serialize>(result: IpcResult<T>) -> tm_workgroup::Result<Vec<u8>> {
    let reply = match result {
        Ok(value) => Reply::Ok { value },
        Err(error) => Reply::Error { error },
    };
    serde_json::to_vec(&reply).map_err(|_| WorkgroupError::Storage("响应编码失败".into()))
}

pub async fn request<T: DeserializeOwned>(
    state: &AppState,
    request: ContentRequest,
) -> IpcResult<T> {
    let bytes = state.workgroup.request_content(request).await.map_err(IpcError::from)?;
    decode(&bytes)
}

pub(crate) async fn request_for_group<T: DeserializeOwned>(state: &AppState, group: &str, request: ContentRequest) -> IpcResult<T> {
    let bytes = state.workgroup.request_content_in_group(group, request).await.map_err(IpcError::from)?;
    decode(&bytes)
}

pub(crate) fn decode<T: DeserializeOwned>(bytes: &[u8]) -> IpcResult<T> {
    match serde_json::from_slice(bytes)
        .map_err(|_| IpcError::new("invalid_response", "管理员响应格式无效", false))?
    {
        Reply::Ok { value } => Ok(value),
        Reply::Error { error } => Err(error),
    }
}

const UNLINKED_ACTOR: &str = "未关联成员";

fn rows<'a>(data: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    data[key].as_array().into_iter().flatten()
}

fn person_name<'a>(data: &'a Value, person_id: &str) -> Option<&'a str> {
    rows(data, "people").find(|person| person["id"].as_str() == Some(person_id))?["name"].as_str()
}

fn binding<'a>(data: &'a Value, device_id: &str) -> Option<&'a str> {
    rows(data, "deviceBindings")
        .find(|binding| binding["deviceId"].as_str() == Some(device_id))?["personId"]
        .as_str()
        .filter(|id| !id.is_empty())
}

pub(crate) fn actor<'a>(data: &'a Value, device: &str) -> (Option<&'a str>, &'a str) {
    let person = binding(data, device);
    (
        person,
        person
            .and_then(|id| person_name(data, id))
            .unwrap_or(UNLINKED_ACTOR),
    )
}

fn legacy_actor_device(actor: &Value) -> Option<String> {
    let (_, device) = actor.as_str()?.rsplit_once(" · ")?;
    let canonical = DeviceId::parse(device).ok()?.to_string();
    (device == canonical).then_some(canonical)
}

fn capture_legacy_actor(activity: &mut Value, data: Option<&Value>) {
    if activity.get("actorDeviceId").is_none()
        && let Some(device) = legacy_actor_device(&activity["actor"])
    {
        let (person, name) = data.map_or((None, UNLINKED_ACTOR), |data| actor(data, &device));
        activity["actor"] = json!(name);
        activity["actorDeviceId"] = json!(device);
        activity["actorPersonId"] = json!(person);
    }
}

const WORKSPACE_FEATURES: &[&str] = &[
    "peerOperations", "marketPin", "taskRisk", "taskCustomFields", "tableFields", "projectType",
    "planningTools", "dispatches", "dispatchOptionalDetails", "dispatchExecution",
    "dispatchInlineExecution", "dispatchMultipleOwners", "dispatchArchive", "dispatchMarkComplete",
    "dispatchRowActions", "dispatchEditDetails", "dispatchDeadlineEdit", "tableInsertAt", "taskInsertBefore",
];

fn with_workspace_features(mut envelope: Value) -> Value {
    for flag in WORKSPACE_FEATURES {
        envelope[*flag] = json!(true);
    }
    envelope
}

pub(crate) fn visible(mut record: WorkspaceRecord) -> Value {
    let daily_revision = record.document.effective_daily_revision();
    let mut deleted_dispatches = Vec::new();
    if let Some(dispatches) = record.document.data.get_mut("dispatches").and_then(Value::as_array_mut) {
        dispatches.retain(|item| {
            if item["deletedAt"].is_string() {
                deleted_dispatches.push(item.clone());
                false
            } else {
                true
            }
        });
    }
    let data = &record.document.data;
    for activity in &mut record.document.activities {
        capture_legacy_actor(activity, None);
        if let Some(person_id) = activity["actorPersonId"].as_str() {
            if let Some(name) = person_name(data, person_id) {
                activity["actor"] = json!(name);
            }
        }
    }
    with_workspace_features(json!({"revision":record.revision,"revisionAt":record.document.revision_at,"dailyRevision":daily_revision,"deletedDispatches":deleted_dispatches,"data":data,"activities":record.document.activities}))
}

fn seed_bindings(data: &mut Value, local: &Value, devices: &[DeviceId]) {
    let bindings: Vec<_> = devices
        .iter()
        .filter_map(|device| {
            let device_id = device.to_string();
            let link = rows(local, "deviceBindings")
                .find(|link| link["deviceId"].as_str() == Some(device_id.as_str()))?;
            let person = link["personId"].as_str()?;
            (person.is_empty() || person_name(data, person).is_some())
                .then(|| json!({"deviceId":device_id,"personId":person}))
        })
        .collect();
    data["deviceBindings"] = json!(bindings);
}

fn projection(
    local: Option<WorkspaceDocument>,
    devices: &[DeviceId],
) -> Result<WorkspaceDocument, DomainError> {
    let data = match local {
        Some(local) => {
            let mut data = evaluate(json!({"kind":"share","data":local.data}))?;
            seed_bindings(&mut data, &local.data, devices);
            data
        }
        None => json!({"people":[],"projects":[],"tasks":[],"procurements":[],"deviceBindings":[]}),
    };
    Ok(WorkspaceDocument {
        data,
        activities: Vec::new(),
        imports: Default::default(),
        revision_at: None,
        daily_revision: None,
    })
}

pub(crate) fn task_field_capability(
    action: &str,
    payload: &Value,
) -> Option<(&'static str, &'static str)> {
    match action {
        "save_project" if payload.get("projectTypeValue").is_some() => {
            Some(("projectType", "table-fields"))
        }
        "save_task" | "save_task_with_fields" if payload.get("beforeTaskId").is_some() => {
            Some(("taskInsertBefore", "task-fields"))
        }
        "save_procurement" if payload.get("afterProcurementId").is_some() => {
            Some(("tableInsertAt", "procurement-insert"))
        }
        "change_dispatch" if payload["operation"] == "issue" && payload.get("afterDispatchId").is_some() => {
            Some(("tableInsertAt", "dispatches"))
        }
        "change_dispatch" if payload["operation"] == "mark_complete" => {
            Some(("dispatchMarkComplete", "dispatches"))
        }
        "change_dispatch" if payload["operation"] == "set_deadline" => {
            Some(("dispatchDeadlineEdit", "dispatches"))
        }
        "change_dispatch"
            if matches!(payload["operation"].as_str(), Some("set_goal" | "set_owners")) =>
        {
            Some(("dispatchEditDetails", "dispatches"))
        }
        "change_dispatch"
            if matches!(payload["operation"].as_str(), Some("delete" | "restore_deleted")) =>
        {
            Some(("dispatchRowActions", "dispatches"))
        }
        "change_dispatch"
            if matches!(payload["operation"].as_str(), Some("archive" | "restore_archive")) =>
        {
            Some(("dispatchArchive", "dispatches"))
        }
        "change_dispatch" if payload["operation"] == "set_inline_execution" => {
            Some(("dispatchInlineExecution", "dispatches"))
        }
        "change_dispatch" if payload["operation"] == "set_execution" => {
            Some(("dispatchExecution", "dispatches"))
        }
        "change_dispatch" if payload["operation"] == "issue" && payload.get("ownerIds").is_some() => {
            Some(("dispatchMultipleOwners", "dispatches"))
        }
        "change_dispatch"
            if payload["operation"] == "issue"
                && ["dueDate", "criteria"].iter().any(|key| {
                    payload[*key]
                        .as_str()
                        .is_none_or(|value| value.trim().is_empty())
                }) =>
        {
            Some(("dispatchOptionalDetails", "dispatches"))
        }
        "change_dispatch" => Some(("dispatches", "dispatches")),
        "save_project_template" | "delete_project_template" | "create_project_from_template" | "add_tasks" => Some(("planningTools", "planning-tools")),
        "change_table_column" | "set_table_cell" => Some(("tableFields", "table-fields")),
        "save_task_column" | "set_task_field" | "save_task_with_fields" => {
            Some(("taskCustomFields", "task-fields"))
        }
        "save_task" if payload.get("riskLevel").is_some() => Some(("taskRisk", "task-risk")),
        _ => None,
    }
}

pub(crate) fn allowed_edit(peer: &ContentPeer, action: &str, payload: &mut Value) -> IpcResult<()> {
    match action {
        "change_table_column" if peer.is_admin => {}
        "change_table_column" => {
            return Err(IpcError::new("not_admin", "仅管理员可设置共享列", false));
        }
        "enable_task_risk" | "save_task_column" if peer.is_admin => {}
        "enable_task_risk" | "save_task_column" => {
            return Err(IpcError::new("not_admin", "仅管理员可设置共享任务列", false));
        }
        "bind_device_person" | "save_team_profile" if peer.is_admin => {}
        "bind_device_person" | "save_team_profile" => {
            return Err(IpcError::new("not_admin", "仅管理员可关联成员姓名", false));
        }
        "claim_device_person" if !peer.is_admin => {
            let person_id = payload["personId"]
                .as_str()
                .filter(|id| tm_core::ids::ProjectId::parse(id).is_ok())
                .filter(|_| payload.as_object().is_some_and(|object| object.len() == 1))
                .ok_or_else(|| IpcError::new("invalid_edit", "请选择有效的本人姓名", false))?;
            *payload = json!({"deviceId":peer.device_id.to_string(),"personId":person_id});
        }
        "save_device_avatar" => {
            let avatar = payload["avatarId"]
                .as_str()
                .ok_or_else(|| IpcError::new("invalid_edit", "头像格式无效", false))?;
            *payload = json!({"deviceId":peer.device_id.to_string(),"avatarId":avatar});
        }
        "save_person" => {
            let object = payload
                .as_object_mut()
                .ok_or_else(|| IpcError::new("invalid_edit", "人员资料格式无效", false))?;
            // 联系邮箱与账号关联属于人员资料，随共享工作台同步。
            // `link_current` 需要已登录的云端账号，桌面端没有该登录态，收到时移除该动作；
            // `unlink` 与预留邮箱（accountEmail）需要保留。
            if object.get("accountAction").and_then(Value::as_str) == Some("link_current") {
                object.remove("accountAction");
            }
        }
        "reorder_rows" => {
            if !matches!(
                payload["kind"].as_str(),
                Some("projects" | "tasks" | "people" | "procurements" | "marketOpportunities")
            ) {
                return Err(IpcError::new(
                    "invalid_edit",
                    "共享工作台不支持此类排序",
                    false,
                ));
            }
        }
        "save_project"
        | "change_dispatch"
        | "save_project_template"
        | "delete_project_template"
        | "create_project_from_template"
        | "add_tasks"
        | "set_project_progress"
        | "save_task"
        | "save_task_with_fields"
        | "set_task_field"
        | "set_table_cell"
        | "save_procurement"
        | "delete_project"
        | "restore_project"
        | "delete_task"
        | "restore_task"
        | "delete_person"
        | "restore_person"
        | "archive"
        | "restore"
        | "add_update"
        | "save_market"
        | "set_market_pin"
        | "delete_market"
        | "restore_market" => {}
        _ => {
            return Err(IpcError::new(
                "invalid_edit",
                "共享工作台不支持此操作",
                false,
            ));
        }
    }
    Ok(())
}

impl GroupContent {
    pub(crate) fn certified_snapshot(&self, group: &str, record: WorkspaceRecord) -> Value {
        let mut snapshot = visible(record);
        self.sign_snapshot(group, &mut snapshot);
        snapshot
    }

    fn sign_snapshot(&self, group: &str, snapshot: &mut Value) {
        if let Some(key) = &self.device_key {
            if let Some(revision) = snapshot["revision"].as_u64()
                && let Ok((head,receipts)) = self.store.recent_workspace_operation_receipts(group,revision) {
                snapshot["peerReceiptHead"] = json!(head);
                snapshot["peerReceipts"] = json!(receipts);
            }
            crate::workspace_sync::sign_baseline(key, group, snapshot);
        }
    }
    pub(crate) fn workspace(&self, peer: &ContentPeer) -> IpcResult<Option<WorkspaceRecord>> {
        let group = &peer.group_id;
        let Some(mut record) = self.store.shared_workspace_read(group).map_err(ipc)? else {
            return Ok(None);
        };
        if record.document.data.get("deviceBindings").is_some() {
            return Ok(Some(record));
        }
        // Import the administrator's previous local links once. Paired IDs must both
        // belong to this group, and local choices on other devices are never consulted.
        let local = self.store.workspace_read().map_err(ipc)?.document.data;
        seed_bindings(&mut record.document.data, &local, &peer.active_devices);
        for activity in &mut record.document.activities {
            capture_legacy_actor(activity, Some(&record.document.data));
        }
        self.store
            .shared_workspace_change(group, record.revision, |_| Ok(Some(record.document)))
            .map(Some)
            .map_err(ipc)
    }

    fn initialize(&self, peer: &ContentPeer, copy: bool) -> IpcResult<Value> {
        if !peer.is_admin {
            return Err(IpcError::new(
                "not_admin",
                "仅管理员可开启共享工作台",
                false,
            ));
        }
        let local = copy
            .then(|| self.store.workspace_read().map(|r| r.document))
            .transpose()
            .map_err(ipc)?;
        let record = self
            .store
            .shared_workspace_change(&peer.group_id, 0, |_| {
                projection(local, &peer.active_devices).map(Some)
            })
            .map_err(ipc)?;
        Ok(self.certified_snapshot(&peer.group_id,record))
    }

    fn edit(
        &self,
        peer: &ContentPeer,
        revision: u64,
        action: String,
        payload: Value,
    ) -> IpcResult<Value> {
        self.edit_request(peer, revision, action, payload, None)
    }

    fn edit_request(
        &self,
        peer: &ContentPeer,
        revision: u64,
        action: String,
        mut payload: Value,
        request_id: Option<String>,
    ) -> IpcResult<Value> {
        allowed_edit(peer, &action, &mut payload)?;
        let self_claim = action == "claim_device_person";
        if self_claim && request_id.is_some() {
            return Err(IpcError::new(
                "invalid_edit",
                "选择本人姓名需要连接管理员",
                false,
            ));
        }
        if action == "change_dispatch" && request_id.is_some() {
            return Err(IpcError::new("invalid_edit", "交办操作需要在线提交", false));
        }
        let device = peer.device_id.to_string();
        // Retain the existing task receipts for deployed clients. The new action names
        // already reject on older authorities, so they use the normal receipt bucket.
        let receipt_key = match task_field_capability(&action, &payload) {
            Some((_, suffix @ ("task-fields" | "task-risk"))) => format!("offline:{device}:{suffix}"),
            _ => format!("offline:{device}"),
        };
        let current = self.workspace(peer)?;
        if let Some(ref id) = request_id {
            if tm_core::ids::ProjectId::parse(id).is_err() {
                return Err(IpcError::new("invalid_edit", "离线提交标识无效", false));
            }
            if let Some(current) = current
                && current
                    .document
                    .imports
                    .get(&receipt_key)
                    .is_some_and(|ids| ids.contains(id))
            {
                return Ok(self.certified_snapshot(&peer.group_id,current));
            }
        }
        let known_devices: Vec<_> = if matches!(action.as_str(), "bind_device_person" | "change_dispatch") {
            peer.active_devices
                .iter()
                .map(ToString::to_string)
                .collect()
        } else if self_claim || action == "save_device_avatar" {
            vec![device.clone()]
        } else {
            Vec::new()
        };
        let at = now().map_err(ipc)?;
        let record = self.store.shared_workspace_change(&peer.group_id, revision, |current| {
            let Some(current) = current else { return Err(DomainError::ConstraintViolation("管理员尚未开启共享工作台".into())); };
            if self_claim {
                let person_id = &payload["personId"];
                if binding(&current.data, &device).is_some() {
                    return Err(DomainError::ConstraintViolation("本机已有姓名关联，请联系管理员修改".into()));
                }
                if !rows(&current.data, "people").any(|person| person["id"] == *person_id && person["active"] == true && person["deletedAt"].is_null()) {
                    return Err(DomainError::ConstraintViolation("该姓名不可选，请联系管理员".into()));
                }
                if rows(&current.data, "deviceBindings").any(|link| link["personId"] == *person_id) {
                    return Err(DomainError::ConstraintViolation("该人员已关联其他设备，请联系管理员".into()));
                }
                if rows(&current.data, "dispatches").any(|item| {
                    item["issuerId"] == *person_id
                        || (item["stage"] != "closed"
                            && (item["ownerId"] == *person_id
                                || item["ownerIds"].as_array().is_some_and(|ids| ids.contains(person_id))))
                })
                {
                    return Err(DomainError::ConstraintViolation("该姓名关联了交办，请联系管理员重新绑定".into()));
                }
            }
            let (actor_id, actor) = actor(&current.data, &device);
            let mutation_action = if self_claim { "bind_device_person" } else { &action };
            let next = evaluate(json!({"kind":"mutate","data":current.data,"revision":revision,"action":mutation_action,"payload":payload,"createSeed":request_id.as_ref().filter(|_|payload["id"].is_null()).map(|id|format!("{}:{id}:{device}",peer.group_id)),"actor":actor,"at":at,"knownDeviceIds":known_devices,"actorPersonId":actor_id}))?;
            let mut activity = next["activity"].clone();
            activity["actorDeviceId"] = json!(device);
            activity["actorPersonId"] = json!(actor_id);
            let mut document = current.clone();
            if let Some(id) = request_id {
                let ids = document.imports.entry(receipt_key).or_default();
                ids.push(id);
                if ids.len()>128 {ids.remove(0);}
            }
            document.data = next["data"].clone();
            document.activities.insert(0, activity);
            document.activities.truncate(100);
            Ok(Some(document))
        }).map_err(ipc)?;
        Ok(self.certified_snapshot(&peer.group_id,record))
    }

    fn import_local_market(&self, peer: &ContentPeer, revision: u64) -> IpcResult<Value> {
        if !peer.is_admin {
            return Err(IpcError::new(
                "not_admin",
                "仅管理员可导入本机市场资料",
                false,
            ));
        }
        self.workspace(peer)?;
        let local = self.store.workspace_read().map_err(ipc)?.document.data;
        let device = peer.device_id.to_string();
        let at = now().map_err(ipc)?;
        let mut counts = (0, 0);
        let record = self.store.shared_workspace_change(&peer.group_id, revision, |current| {
            let current = current.ok_or_else(|| DomainError::ConstraintViolation("管理员尚未开启共享工作台".into()))?;
            let next = evaluate(json!({"kind":"share_local_market","data":current.data,"local":local}))?;
            counts = (next["added"].as_u64().unwrap_or(0), next["skipped"].as_u64().unwrap_or(0));
            if counts.0 == 0 { return Ok(None); }
            let mut document = current.clone();
            document.data = next["data"].clone();
            let (actor_id, actor) = actor(&current.data, &device);
            document.activities.insert(0,json!({"id":tm_core::ids::ProjectId::new().to_string(),"actor":actor,"actorDeviceId":device,"actorPersonId":actor_id,"action":"导入市场开发","target":format!("新增 {} 条，跳过 {} 条",counts.0,counts.1),"at":at}));
            document.activities.truncate(100);
            Ok(Some(document))
        }).map_err(ipc)?;
        Ok(json!({"snapshot":self.certified_snapshot(&peer.group_id,record),"added":counts.0,"skipped":counts.1}))
    }
}

impl ContentService for GroupContent {
    fn handle(&self, peer: ContentPeer, request: ContentRequest) -> tm_workgroup::Result<Vec<u8>> {
        match request {
            ContentRequest::PeerOperations { known } => encode(crate::workspace_sync::offer(&self.store, &peer, known)),
            ContentRequest::PeerBaseline { known_revision, known_receipt } => encode(crate::workspace_sync::offer_baseline(&self.store, &peer, (known_revision,known_receipt))),
            ContentRequest::OperationStatus { known_revision, known_receipt, keys } => encode(crate::workspace_sync::status(self, &peer, (known_revision,known_receipt), keys)),
            ContentRequest::ApplyOperation { operation } => encode(crate::workspace_sync::commit(self, &peer, operation)),
            ContentRequest::WithdrawOperation { operation } => encode(crate::workspace_sync::withdraw(self, &peer, operation)),
            ContentRequest::PeerMessages => encode(crate::collaboration::own_messages(
                &self.store,
                &peer.group_id,
                self.device_id,
            )),
            ContentRequest::Initialize {
                copy_local_projects,
            } => encode(self.initialize(&peer, copy_local_projects)),
            ContentRequest::Workspace { known_revision } => {
                encode(self.workspace(&peer).map(|record| {
                    let enabled = record.is_some();
                    let snapshot = record.filter(|record| Some(record.revision) != known_revision)
                        .map(|record| self.certified_snapshot(&peer.group_id, record));
                    let result = with_workspace_features(json!({"enabled":enabled,"snapshot":snapshot,
                        "offlineEdits":true,"projectProgress":true,"deviceAvatars":true,"customAvatars":true,
                        "selfBinding":true,"dailyVersion":true}));
                    result
                }))
            }
            ContentRequest::Edit {
                revision,
                action,
                payload,
            } => encode(self.edit(&peer, revision, action, payload)),
            ContentRequest::UploadEdit {
                revision,
                action,
                payload,
                request_id,
            } => encode(self.edit_request(&peer, revision, action, payload, Some(request_id))),
            ContentRequest::ImportLocalMarket { revision } => {
                encode(self.import_local_market(&peer, revision))
            }
            ContentRequest::UpdateOffer => encode(self.updates.offer(crate::ota_package::Platform::legacy_windows())),
            ContentRequest::UpdateChunk { digest, offset } => self.updates.chunk(crate::ota_package::Platform::legacy_windows(), &digest, offset),
            ContentRequest::UpdateOfferFor { platform } => encode(self.updates.offer(update_platform(&platform)?)),
            ContentRequest::UpdateChunkFor { platform, digest, offset } => self.updates.chunk(update_platform(&platform)?, &digest, offset),
            ContentRequest::UpdateCacheOffer { platform } => {
                encode(self.updates.shared_offer(&peer.group_id, update_platform(&platform)?))
            }
            ContentRequest::UpdateCacheChunk { platform, digest, offset } => {
                self.updates.shared_chunk(&peer.group_id, update_platform(&platform)?, &digest, offset)
            }
        }
    }
}

#[tauri::command]
pub async fn get_shared_workspace(
    state: State<'_, AppState>,
    known_revision: Option<u64>,
) -> IpcResult<Value> {
    let (peer, requested_base) = {
        let _gate = state.collaboration_gate.lock().await;
        let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
        let version = crate::collaboration::confirmed_base(&state, &peer)?.as_ref().map(crate::workspace_sync::snapshot_version).unwrap_or_default();
        (peer, version)
    };
    let mut value: Value = request_for_group(&state, &peer.group_id, ContentRequest::Workspace { known_revision }).await?;
    let _gate = state.collaboration_gate.lock().await;
    let peer = crate::collaboration::same_peer(&state, &peer)?;
    crate::collaboration::remember_capabilities(&state, &peer, &value)?;
    let received = value["snapshot"].take();
    value["snapshot"] = crate::collaboration::merge_authority_response(&state, &peer, requested_base, received)?;
    Ok(value)
}

#[tauri::command]
pub async fn initialize_shared_workspace(
    state: State<'_, AppState>,
    copy_local_projects: bool,
) -> IpcResult<Value> {
    let _gate = state.collaboration_gate.lock().await;
    let snapshot = request(
        &state,
        ContentRequest::Initialize {
            copy_local_projects,
        },
    )
    .await?;
    if let Err(error) = crate::collaboration::remember(&state, &snapshot) {
        tracing::warn!(code=%error.code,"更新初始数据版本失败");
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn edit_shared_workspace(
    state: State<'_, AppState>,
    revision: u64,
    action: String,
    payload: Value,
    request_id: Option<String>,
) -> IpcResult<Value> {
    perform_edit(&state, revision, action, payload, request_id).await
}

pub(crate) async fn perform_edit(state: &AppState, revision: u64, action: String, payload: Value, request_id: Option<String>) -> IpcResult<Value> {
    let gate = state.collaboration_gate.lock().await;
    let peer = state.workgroup.local_content_peer().map_err(IpcError::from)?;
    if crate::collaboration::has_pending(state)? {
        return Err(IpcError::new(
            "offline_workspace",
            "请先提交或处理本机待提交修改",
            false,
        ));
    }
    let requested_base = crate::collaboration::confirmed_base(state, &peer)?.as_ref().map(crate::workspace_sync::snapshot_version).unwrap_or_default();
    drop(gate);
    let retransmit = request_id
        .as_ref()
        .map(|id| (id.clone(), action.clone(), payload.clone()));
    let capability = task_field_capability(&action, &payload).map(|(flag, _)| flag);
    let request_body = if let Some(request_id) = request_id {
        ContentRequest::UploadEdit {
            revision,
            action,
            payload,
            request_id,
        }
    } else {
        ContentRequest::Edit {
            revision,
            action,
            payload,
        }
    };
    let response = async {
        if let Some(flag) = capability {
            let status: Value = request_for_group(
                state,
                &peer.group_id,
                ContentRequest::Workspace {
                    known_revision: Some(revision),
                },
            )
            .await?;
            if status[flag] != true {
                return Err(IpcError::new(
                    "unsupported",
                    if flag == "dispatchOptionalDetails" {
                        "管理员端升级后，交办可以留空截止日期和验收标准"
                    } else {
                        "管理员端尚不支持此操作，请升级后重试"
                    },
                    false,
                ));
            }
        }
        request_for_group(state, &peer.group_id, request_body).await
    }
    .await;
    let _gate = state.collaboration_gate.lock().await;
    let peer = crate::collaboration::same_peer(state, &peer)?;
    let snapshot: Value = match response {
        Err(error)
            if matches!(
                error.code.as_str(),
                "workgroup_network" | "workgroup_timeout"
            ) && let Some((id, action, payload)) = retransmit =>
        {
            crate::collaboration::queue_edit(state, revision, action, payload, Some(id))?;
            return Err(IpcError::new("offline_queued", "修改已保存在本机", false));
        }
        other => other?,
    };
    if capability.is_some_and(|flag| snapshot[flag] != true) {
        return Err(IpcError::new(
            "unsupported",
            "管理员端尚不支持此操作，请升级后重试",
            false,
        ));
    }
    state.nas.workspace_edited();
    crate::collaboration::merge_authority_response(state, &peer, requested_base, snapshot)
}

#[tauri::command]
pub async fn import_local_market(state: State<'_, AppState>, revision: u64) -> IpcResult<Value> {
    request(&state, ContentRequest::ImportLocalMarket { revision }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_claim_uses_the_authenticated_device_and_checks_availability_at_commit() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        tm_storage::migrations::migrate(&store).unwrap();
        let admin_device = DeviceId::from_bytes([1; 32]);
        let first_device = DeviceId::from_bytes([2; 32]);
        let second_device = DeviceId::from_bytes([3; 32]);
        let peer = |device_id| ContentPeer {
            group_id: "group-a".into(),
            device_id,
            is_admin: device_id == admin_device,
            active_devices: vec![admin_device, first_device, second_device],
        };
        let service = GroupContent {
            store,
            updates: Arc::new(Updates::new(dir.path())),
            device_id: admin_device,
            device_key: None,
        };
        let admin = peer(admin_device);
        let first = peer(first_device);
        let second = peer(second_device);
        let mut snapshot = service.initialize(&admin, false).unwrap();
        assert!(snapshot["revisionAt"].is_string());
        assert_eq!(snapshot["activities"], json!([]));
        for (name, active) in [("可选人员", true), ("停用人员", false), ("删除人员", true)]
        {
            snapshot = service
                .edit(
                    &admin,
                    snapshot["revision"].as_u64().unwrap(),
                    "save_person".into(),
                    json!({"name":name,"role":"","department":"","email":"","active":active}),
                )
                .unwrap();
        }
        let selectable = snapshot["data"]["people"][0]["id"].clone();
        let inactive = snapshot["data"]["people"][1]["id"].clone();
        let deleted = snapshot["data"]["people"][2]["id"].clone();
        snapshot = service
            .edit(
                &admin,
                snapshot["revision"].as_u64().unwrap(),
                "delete_person".into(),
                json!({"id":deleted}),
            )
            .unwrap();
        let revision = snapshot["revision"].as_u64().unwrap();
        let claim = |peer: &ContentPeer, revision, person: &Value| {
            service.edit(
                peer,
                revision,
                "claim_device_person".into(),
                json!({"personId":person}),
            )
        };
        assert!(claim(&first, revision, &inactive).is_err());
        assert!(claim(&first, revision, &deleted).is_err());
        assert!(claim(&admin, revision, &selectable).is_err());
        assert!(
            service
                .edit_request(
                    &first,
                    revision,
                    "claim_device_person".into(),
                    json!({"personId":selectable}),
                    Some(tm_core::ids::ProjectId::new().to_string())
                )
                .is_err()
        );
        let claimed = claim(&first, revision, &selectable).unwrap();
        assert_eq!(
            claimed["data"]["deviceBindings"],
            json!([{"deviceId":first_device.to_string(),"personId":selectable}])
        );
        assert_eq!(
            claimed["activities"][0]["actorDeviceId"],
            first_device.to_string()
        );
        assert!(claimed["activities"][0]["actorPersonId"].is_null());
        assert_eq!(
            claim(&second, revision, &selectable).unwrap_err().code,
            "conflict"
        );
        assert!(claim(&second, revision + 1, &selectable).is_err());
        assert!(claim(&first, revision + 1, &selectable).is_err());
        let persisted = visible(service.workspace(&admin).unwrap().unwrap());
        assert_eq!(persisted, claimed);
    }

    #[test]
    fn shared_name_migration_and_audit_identity_use_stable_ids() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        tm_storage::migrations::migrate(&store).unwrap();
        let service = GroupContent {
            store: store.clone(),
            updates: Arc::new(Updates::new(dir.path())),
            device_id: DeviceId::from_bytes([1; 32]),
            device_key: None,
        };
        let admin_device = DeviceId::from_bytes([1; 32]);
        let member_device = DeviceId::from_bytes([2; 32]);
        let external_device = DeviceId::from_bytes([3; 32]);
        let local_person = "e1a3d220-14ed-4b97-8e8c-6ebbdb6e6a81";
        let linked_person = "e1a3d220-14ed-4b97-8e8c-6ebbdb6e6a82";
        let another_person = "e1a3d220-14ed-4b97-8e8c-6ebbdb6e6a83";
        let peer = |device_id| ContentPeer {
            group_id: "group-a".into(),
            device_id,
            is_admin: device_id == admin_device,
            active_devices: vec![admin_device, member_device],
        };
        let admin = peer(admin_device);
        let member = peer(member_device);
        let person = |id, name| json!({"id":id,"name":name,"role":"","department":"","email":"","active":true});
        let project = |id, code| json!({"id":id,"name":"原有项目","code":code,"description":"","ownerId":"","memberIds":[],"status":"active","priority":"medium","startDate":"","dueDate":"","budget":0,"archived":false,"createdAt":"2026-11-01T00:00:00Z","updatedAt":"2026-11-01T00:00:00Z"});
        // Older edits compared project codes without trimming existing imported codes.
        let projects = json!([
            project("e1a3d220-14ed-4b97-8e8c-6ebbdb6e6a84", " X "),
            project("e1a3d220-14ed-4b97-8e8c-6ebbdb6e6a85", "X")
        ]);
        let shared_data = json!({"people":[person(linked_person, "团队成员"),person(another_person, "其他成员")],"projects":projects,"tasks":[],"procurements":[]});
        let legacy_actor = format!("旧设备 · 测试终端 · {member_device}");
        let legacy = json!({"id": "old-record", "actor": legacy_actor, "action": "保存项目", "target": "旧项目", "at": "2026-11-01T00:00:00Z"});
        let local = store
            .workspace_change(0, |old| {
                let mut document = old.clone();
                document.data = shared_data.clone();
                document.data["people"]
                    .as_array_mut()
                    .unwrap()
                    .push(person(local_person, "本机人员"));
                document.data["deviceBindings"] = json!([
                    {"deviceId":member_device.to_string(),"personId":linked_person},
                    {"deviceId":external_device.to_string(),"personId":linked_person},
                    {"deviceId":admin_device.to_string(),"personId":local_person}
                ]);
                Ok(Some(document))
            })
            .unwrap();
        store
            .shared_workspace_change(&admin.group_id, 0, |_| {
                Ok(Some(WorkspaceDocument {
                    data: shared_data,
                    activities: vec![legacy.clone()],
                    imports: Default::default(),
                    revision_at: None,
                    daily_revision: None,
                }))
            })
            .unwrap();
        // A member editing from a pre-upgrade snapshot must refresh after migration.
        let stale = service.edit(
            &member,
            1,
            "save_person".into(),
            person(linked_person, "旧版草稿"),
        );
        assert_eq!(stale.unwrap_err().code, "conflict");
        let migrated = service.workspace(&member).unwrap().unwrap();
        assert_eq!(migrated.revision, 2);
        assert_eq!(migrated.document.data["projects"], projects);
        assert_eq!(
            visible(migrated.clone())["activities"][0]["actor"],
            "团队成员"
        );
        let migrated_activity = &migrated.document.activities[0];
        assert_eq!(migrated_activity["id"], legacy["id"]);
        assert_eq!(migrated_activity["at"], legacy["at"]);
        assert_eq!(
            migrated_activity["actorDeviceId"],
            member_device.to_string()
        );
        assert_eq!(migrated_activity["actorPersonId"], linked_person);
        assert_eq!(
            migrated.document.data["deviceBindings"],
            json!([{"deviceId":member_device.to_string(),"personId":linked_person}])
        );
        assert_eq!(
            service.workspace(&admin).unwrap().unwrap().revision,
            migrated.revision
        );
        assert_eq!(
            store.workspace_read().unwrap().document.data,
            local.document.data
        );

        let bind =
            |device: DeviceId, person| json!({"deviceId":device.to_string(),"personId":person});
        assert!(
            service
                .edit(
                    &member,
                    2,
                    "bind_device_person".into(),
                    bind(member_device, another_person)
                )
                .is_err()
        );
        assert!(
            service
                .edit(
                    &admin,
                    2,
                    "bind_device_person".into(),
                    bind(external_device, linked_person)
                )
                .is_err()
        );
        let changed = service
            .edit(
                &member,
                2,
                "save_person".into(),
                person(linked_person, "团队成员改名"),
            )
            .unwrap();
        assert_eq!(changed["activities"][0]["actor"], "团队成员改名");
        assert_eq!(
            changed["activities"][0]["actorDeviceId"],
            member_device.to_string()
        );
        assert_eq!(changed["activities"][0]["actorPersonId"], linked_person);
        assert!(
            service
                .edit(
                    &admin,
                    2,
                    "bind_device_person".into(),
                    bind(member_device, another_person)
                )
                .is_err()
        );
        let rebound = service
            .edit(
                &admin,
                3,
                "bind_device_person".into(),
                bind(member_device, another_person),
            )
            .unwrap();
        assert_eq!(rebound["activities"][1]["actor"], "团队成员改名");
        assert_eq!(rebound["activities"][2]["actor"], "团队成员改名");
        let cleared = service
            .edit(
                &admin,
                4,
                "bind_device_person".into(),
                bind(member_device, ""),
            )
            .unwrap();
        assert_eq!(cleared["activities"][1]["actor"], UNLINKED_ACTOR);
        assert_eq!(cleared["activities"][3]["actor"], "团队成员改名");
        assert_eq!(
            service.workspace(&admin).unwrap().unwrap().document.data["deviceBindings"][0]["personId"],
            ""
        );
    }
}
