use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tm_core::{device::DeviceId, error::DomainError, ids::ProjectId};
use tm_identity::device_key::DeviceKey;
use tm_storage::db::SqliteStore;
use tm_workgroup::{ContentPeer, ContentRequest};

use crate::{
    collaboration::{read, write},
    commands::workspace::{ipc, now},
    error::{IpcError, IpcResult},
    group_content::{self, GroupContent, Reply},
    state::AppState,
    workspace_engine::evaluate,
};

mod nas_exchange;
pub(crate) use nas_exchange::nas_round;
#[cfg(test)]
mod nas_e2e;

const STORE: &str = "workspace_operations_v1";
const DIAGNOSTICS: &str = "workspace_sync_diagnostics_v1";
// Keep each wire exchange within beta1's existing limits. Local authors and
// relayed authors have independent budgets so a relay cannot block local edits.
const MAX_PENDING_PER_SOURCE: usize = 48;
const MAX_PENDING_PER_EXCHANGE: usize = 48;
const MAX_PENDING: usize = 2 * MAX_PENDING_PER_SOURCE;
const MAX_SETTLED: usize = 256;
const MAX_OPERATION: usize = 850_000;
const MAX_PENDING_BYTES_PER_SOURCE: usize = 4_000_000;
const MAX_EXCHANGE_BYTES: usize = 4_000_000;
// The signed packet wraps the operation in JSON with 64 signature bytes.
const PACKET_OVERHEAD: usize = 350;
const DOMAIN: &[u8] = b"teammanager/workspace-operation/1\0";
const BASELINE: &str = "workspace_certified_baseline_v1";
const BASELINE_DOMAIN: &[u8] = b"teammanager/workspace-baseline/1\0";
const FIRST_PREVIEW_REVISION: u64 = 1 << 52;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    group: String,
    author: DeviceId,
    actor: Option<String>,
    id: String,
    at: String,
    action: String,
    payload: Value,
    changes: Value,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SignedOperation {
    operation: Operation,
    signature: Vec<u8>,
}

#[derive(Default, Serialize, Deserialize)]
struct Queue {
    pending: BTreeMap<String, SignedOperation>,
    // Durable member-signed journal. Keep packets for replay against later
    // checkpoints, but do not charge published changes to the offline outbox.
    #[serde(default)]
    nas_journal: BTreeSet<String>,
    #[serde(default)]
    journal_order: Vec<String>,
    #[serde(default)]
    accepted_team: BTreeSet<String>,
    #[serde(default)]
    nas_archive: Option<nas_exchange::ArchiveCursor>,
    // Link only edits made locally after seeing a conflict. Keep the original
    // packet until checkpoint reconciliation; never infer intent from a peer.
    #[serde(default)]
    corrections: BTreeMap<String, String>,
    #[serde(default)]
    rejected: BTreeSet<String>,
    // Rejected edits already proven absent from the complete NAS active journal.
    // Keeps a confirmed conflict from triggering a full archive replay on every poll.
    #[serde(default)]
    rejected_inactive: BTreeSet<String>,
    settled: BTreeMap<String, String>,
    issues: BTreeMap<String, String>,
    preview: Option<Value>,
    base_revision: Option<u64>,
    active: Vec<DeviceId>,
    #[serde(default)]
    apply_order: Vec<String>,
    #[serde(default)]
    authority_issues: BTreeMap<String, String>,
    #[serde(default)]
    authority_revision: Option<u64>,
    #[serde(default)]
    view_revision: u64,
    #[serde(default)]
    equivalent_view_revision: Option<u64>,
    #[serde(default)]
    last_successful_confirmation_at: Option<String>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingCapacity {
    remaining_items: usize,
    remaining_bytes: usize,
}

impl PendingCapacity {
    const fn empty_queue() -> Self {
        Self {
            remaining_items: MAX_PENDING_PER_SOURCE,
            remaining_bytes: MAX_PENDING_BYTES_PER_SOURCE,
        }
    }

    fn admit(&mut self, size: usize) -> bool {
        if self.remaining_items == 0 || size > self.remaining_bytes {
            return false;
        }
        self.record(size);
        true
    }

    fn record(&mut self, size: usize) {
        self.remaining_items = self.remaining_items.saturating_sub(1);
        self.remaining_bytes = self.remaining_bytes.saturating_sub(size);
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SyncStage {
    PeerFetch,
    AuthorityStatus,
    AuthoritySubmit,
    AuthoritySnapshot,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SyncDiagnostics {
    last_attempt_at: Option<String>,
    stage: Option<SyncStage>,
    reason: Option<String>,
    retryable: Option<bool>,
    elapsed_ms: Option<u64>,
    consecutive_failures: u64,
}

impl SyncDiagnostics {
    fn record(
        &mut self,
        stage: SyncStage,
        at: Option<String>,
        elapsed_ms: u64,
        failure: Option<(&str, bool)>,
    ) {
        self.last_attempt_at = at;
        self.stage = Some(stage);
        self.elapsed_ms = Some(elapsed_ms);
        self.reason = failure.map(|(code, _)| {
            if !code.is_empty()
                && code.len() <= 48
                && code.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_' || byte.is_ascii_digit())
            {
                code.to_owned()
            } else {
                "request_failed".to_owned()
            }
        });
        self.retryable = failure.map(|(_, retryable)| retryable);
        self.consecutive_failures = if failure.is_some() {
            self.consecutive_failures.saturating_add(1)
        } else {
            0
        };
    }
}

pub(crate) fn record_attempt(
    store: &SqliteStore,
    group: &str,
    stage: SyncStage,
    elapsed: Duration,
    failure: Option<(&str, bool)>,
) {
    let elapsed_ms = elapsed.as_millis().try_into().unwrap_or(u64::MAX);
    let mut diagnostics: SyncDiagnostics = read(store, group, DIAGNOSTICS).unwrap_or_default();
    diagnostics.record(stage, now().ok(), elapsed_ms, failure);
    tracing::debug!(
        ?stage,
        elapsed_ms,
        consecutive_failures = diagnostics.consecutive_failures,
        reason = diagnostics.reason.as_deref(),
        "工作台同步阶段结束"
    );
    if let Err(error) = write(store, group, DIAGNOSTICS, &diagnostics) {
        tracing::debug!(code = %error.code, "无法保存工作台同步诊断");
    }
}

pub(crate) fn add_diagnostics(
    state: &AppState,
    peer: &ContentPeer,
    view: &mut Value,
    (queued_local, queued_relay): (usize, usize),
    confirmed_at: Option<&str>,
) {
    let snapshot: SyncDiagnostics = read(&state.store, &peer.group_id, DIAGNOSTICS)
        .unwrap_or_default();
    let awaiting_authority = (queued_local > 0 || queued_relay > 0)
        && state.workgroup.status().is_ok_and(|network| {
            network.admin.is_none_or(|admin| !network.connected_peers.contains(&admin))
        });
    let mut diagnostics = json!(snapshot);
    diagnostics["queuedLocal"] = json!(queued_local);
    diagnostics["queuedRelay"] = json!(queued_relay);
    diagnostics["lastSuccessfulConfirmationAt"] = json!(confirmed_at);
    diagnostics["awaitingAuthority"] = json!(awaiting_authority);
    view["diagnostics"] = diagnostics;
}

fn failure(message: impl Into<String>) -> IpcError {
    IpcError::new("workspace_sync", message, false)
}

fn baseline_digest(group: &str, snapshot: &Value) -> Option<[u8; 32]> {
    let mut digest = Sha256::new();
    digest.update(BASELINE_DOMAIN);
    digest.update(group.as_bytes());
    digest.update([0]);
    digest.update(serde_json::to_vec(snapshot).ok()?);
    Some(digest.finalize().into())
}

pub(crate) fn sign_baseline(key: &DeviceKey, group: &str, snapshot: &mut Value) {
    if let Some(digest) = baseline_digest(group, snapshot) {
        snapshot["peerProof"] = json!(key.sign(&digest).to_vec());
    }
}

fn verify_baseline(snapshot: &Value, group: &str, admin: DeviceId) -> bool {
    let mut unsigned = snapshot.clone();
    let Some(proof) = unsigned
        .as_object_mut()
        .and_then(|value| value.remove("peerProof"))
    else {
        return false;
    };
    let Ok(proof) = serde_json::from_value::<Vec<u8>>(proof) else {
        return false;
    };
    let Ok(signature) = <[u8; 64]>::try_from(proof.as_slice()) else {
        return false;
    };
    unsigned["peerOperations"] == true
        && unsigned["revision"]
            .as_u64()
            .is_some_and(|revision| revision > 0)
        && baseline_digest(group, &unsigned)
            .is_some_and(|digest| DeviceKey::verify(admin.as_bytes(), &digest, &signature).is_ok())
}

pub(crate) fn remember_baseline(
    state: &AppState,
    peer: &ContentPeer,
    snapshot: &Value,
) -> IpcResult<()> {
    if snapshot.get("peerProof").is_none() {
        return Ok(());
    }
    let cached: Value = read(&state.store, &peer.group_id, BASELINE)?;
    if snapshot_version(&cached) >= snapshot_version(snapshot) {
        return Ok(());
    }
    let status = state.workgroup.status().map_err(IpcError::from)?;
    if status
        .admin
        .is_some_and(|admin| verify_baseline(snapshot, &peer.group_id, admin))
    {
        write(&state.store, &peer.group_id, BASELINE, snapshot)?;
    }
    Ok(())
}

pub(crate) fn snapshot_version(snapshot: &Value) -> (u64, u64) {
    (
        snapshot["revision"].as_u64().unwrap_or_default(),
        snapshot["peerReceiptHead"].as_u64().unwrap_or_default(),
    )
}

pub(crate) fn offer_baseline(
    store: &SqliteStore,
    peer: &ContentPeer,
    known: (u64, u64),
) -> IpcResult<Value> {
    let snapshot: Value = read(store, &peer.group_id, BASELINE)?;
    if snapshot_version(&snapshot) > known {
        return Ok(snapshot);
    }
    Ok(Value::Null)
}

fn rotating_devices(devices: &mut [DeviceId]) {
    devices.sort_unstable();
    if !devices.is_empty() {
        let offset = time::OffsetDateTime::now_utc()
            .unix_timestamp()
            .div_euclid(5) as usize
            % devices.len();
        devices.rotate_left(offset);
    }
}

#[derive(Default)]
struct PeerRequests {
    elapsed: Duration,
    replies: usize,
    failure: Option<(&'static str, bool)>,
}

type PeerReply = Result<
    Result<Result<Vec<u8>, tm_workgroup::WorkgroupError>, tokio::time::error::Elapsed>,
    tokio::task::JoinError,
>;

impl PeerRequests {
    fn parse<T: DeserializeOwned>(&mut self, reply: PeerReply) -> Option<T> {
        let failure = match reply {
            Ok(Ok(Ok(bytes))) => match serde_json::from_slice::<Reply<T>>(&bytes) {
                Ok(Reply::Ok { value }) => return Some(value),
                _ => ("invalid_response", false),
            },
            Ok(Err(_)) | Ok(Ok(Err(tm_workgroup::WorkgroupError::Timeout))) => ("timeout", true),
            Ok(Ok(Err(_))) | Err(_) => ("peer_request", true),
        };
        self.failure.get_or_insert(failure);
        None
    }

    fn report(&self, store: &SqliteStore, group: &str, stage: SyncStage) {
        if self.replies > 0 || self.failure.is_some() {
            let failure = if self.replies > 0 { None } else { self.failure };
            record_attempt(store, group, stage, self.elapsed, failure);
        }
    }
}

async fn pull_baseline(
    state: &AppState,
    peer: &ContentPeer,
    known: (u64, u64),
) -> IpcResult<(Option<Value>, PeerRequests)> {
    let started = Instant::now();
    let mut metrics = PeerRequests::default();
    let status = state.workgroup.status().map_err(IpcError::from)?;
    let Some(admin) = status.admin else {
        return Ok((None, metrics));
    };
    let mut devices: Vec<_> = status
        .connected_peers
        .into_iter()
        .filter(|id| *id != admin && peer.active_devices.contains(id))
        .collect();
    rotating_devices(&mut devices);
    let mut requests = tokio::task::JoinSet::new();
    for device in devices.into_iter().take(3) {
        let network = state.workgroup.clone();
        requests.spawn(async move {
            tokio::time::timeout(
                Duration::from_secs(2),
                network.request_peer_baseline(device, known.0, known.1),
            )
            .await
        });
    }
    let mut latest = None::<Value>;
    let mut newest = known;
    while let Some(result) = requests.join_next().await {
        let Some(value) = metrics.parse::<Value>(result) else {
            continue;
        };
        if value.is_null() {
            metrics.replies += 1;
        } else if !verify_baseline(&value, &peer.group_id, admin) {
            metrics.failure.get_or_insert(("invalid_response", false));
        } else {
            metrics.replies += 1;
            if snapshot_version(&value) <= newest { continue; }
            newest = snapshot_version(&value);
            latest = Some(value);
        }
    }
    metrics.elapsed = started.elapsed();
    Ok((latest, metrics))
}

pub(crate) fn supports(action: &str) -> bool {
    matches!(
        action,
        "save_project"
            | "set_project_progress"
            | "save_task"
            | "save_task_with_fields"
            | "set_task_field"
            | "set_table_cell"
            | "save_person"
            | "save_market"
            | "set_market_pin"
            | "save_procurement"
            | "change_dispatch"
            | "reorder_rows"
            | "save_project_template"
            | "delete_project_template"
            | "create_project_from_template"
            | "add_tasks"
            | "delete_project"
            | "restore_project"
            | "delete_task"
            | "restore_task"
            | "delete_person"
            | "restore_person"
            | "archive"
            | "restore"
            | "add_update"
            | "delete_market"
            | "restore_market"
            | "save_device_avatar"
    )
}

impl Operation {
    fn covers_fields_of(&self, previous: &Operation) -> bool {
        if self.author != previous.author || self.actor != previous.actor || self.group != previous.group {
            return false;
        }
        let (Some(old), Some(new)) = (previous.changes.as_array(), self.changes.as_array()) else {
            return false;
        };
        !old.is_empty() && old.iter().all(|a| {
            a["id"].is_string() && a["table"].is_string()
                && a["path"].as_array().is_some_and(|p| !p.is_empty())
                && new.iter().any(|b| a["table"] == b["table"] && a["id"] == b["id"] && a["path"] == b["path"])
        })
    }

    fn key(&self) -> String {
        format!("{}:{}", self.id, self.author)
    }

    fn bytes(&self) -> IpcResult<Vec<u8>> {
        let mut bytes = DOMAIN.to_vec();
        bytes.extend(serde_json::to_vec(self).map_err(|_| failure("无法编码待同步修改"))?);
        if bytes.len() > MAX_OPERATION {
            return Err(failure("待同步修改超过单次容量，请分批提交"));
        }
        Ok(bytes)
    }

    fn run(&self, data: &Value, peer: &ContentPeer, prepare: bool) -> Result<Value, DomainError> {
        let error = |message: &str| DomainError::ConstraintViolation(message.to_owned());
        let origin = ContentPeer {
            group_id: peer.group_id.clone(),
            device_id: self.author,
            is_admin: false,
            active_devices: peer.active_devices.clone(),
        };
        let mut payload = self.payload.clone();
        group_content::allowed_edit(&origin, &self.action, &mut payload)
            .map_err(|e| error(&e.message))?;
        let (actor_id, name) = group_content::actor(data, &self.author.to_string());
        if !prepare && actor_id != self.actor.as_deref() {
            return Err(error("修改发起人的成员绑定已变化"));
        }
        evaluate(
            json!({"kind":if prepare { "prepare_sync" } else { "apply_sync" },
            "data":data,"operation":{"action":self.action,"payload":payload,"changes":self.changes,"at":self.at},
            "actor":name,"actorPersonId":actor_id,"knownDeviceIds":peer.active_devices,
            "seed":format!("{}:{}",self.group,self.key())}),
        )
    }
}

impl SignedOperation {
    fn verify(&self, peer: &ContentPeer) -> IpcResult<String> {
        self.verified_bytes(peer).map(|bytes| format!("{:x}", Sha256::digest(bytes)))
    }

    fn verified_bytes(&self, peer: &ContentPeer) -> IpcResult<Vec<u8>> {
        let op = &self.operation;
        if op.group != peer.group_id
            || !peer.active_devices.contains(&op.author)
            || !supports(&op.action)
            || !ProjectId::parse(&op.id).is_ok_and(|id| id.to_string() == op.id)
            || !op.changes.is_array()
            || op.at.len() > 40
            || time::OffsetDateTime::parse(&op.at, &time::format_description::well_known::Rfc3339)
                .is_err()
        {
            return Err(failure("待同步修改的身份、权限或格式无效"));
        }
        let signed: [u8; 64] = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| failure("待同步修改签名无效"))?;
        let bytes = op.bytes()?;
        DeviceKey::verify(op.author.as_bytes(), &bytes, &signed)
            .map_err(|_| failure("待同步修改签名无效"))?;
        Ok(bytes)
    }
}

pub(crate) fn offer(
    store: &SqliteStore,
    peer: &ContentPeer,
    known: Vec<String>,
) -> IpcResult<Vec<SignedOperation>> {
    let known: BTreeSet<_> = known.into_iter().take(512 + MAX_PENDING + MAX_SETTLED).collect();
    let queue: Queue = read(store, &peer.group_id, STORE)?;
    let ack_key = peer_ack_key(peer.device_id);
    let previous: Vec<String> = read(store, &peer.group_id, &ack_key)?;
    let received: Vec<_> = queue.pending.keys().filter(|key| known.contains(*key) || previous.contains(*key)).cloned().collect();
    if received != previous {
        write(store, &peer.group_id, &ack_key, &received)?;
    }
    let mut remaining = 3_500_000usize;
    let mut offered = Vec::new();
    for (key, signed) in queue.pending.iter().filter(|(k,_)| !queue.nas_journal.contains(*k))
        .chain(queue.pending.iter().filter(|(k,_)| queue.nas_journal.contains(*k))) {
        if offered.len() == MAX_PENDING_PER_EXCHANGE {
            break;
        }
        if known.contains(key) || queue.issues.contains_key(key)
            || queue.authority_issues.contains_key(key) || !peer.active_devices.contains(&signed.operation.author) {
            continue;
        }
        let size = signed.operation.bytes()?.len() + PACKET_OVERHEAD;
        if size > remaining {
            break;
        }
        remaining -= size;
        offered.push(signed.clone());
    }
    Ok(offered)
}

fn peer_ack_key(device: DeviceId) -> String { format!("workspace_peer_ack_v1:{device}") }

pub(crate) fn status(
    service: &GroupContent,
    peer: &ContentPeer,
    known: (u64, u64),
    keys: Vec<String>,
) -> IpcResult<Value> {
    let keys: Vec<_> = keys
        .into_iter()
        .take(MAX_PENDING)
        .filter(|key| key.len() == 89)
        .collect();
    let receipts = service
        .store
        .workspace_operation_receipts(&peer.group_id, &keys)
        .map_err(ipc)?;
    let current = service.workspace(peer)?;
    let revision_at_authority = current.as_ref().map_or(0, |record| record.revision);
    let (receipt_head, _) = service
        .store
        .recent_workspace_operation_receipts(&peer.group_id, revision_at_authority)
        .map_err(ipc)?;
    let snapshot = current
        .filter(|record| (record.revision, receipt_head) > known)
        .map(|record| service.certified_snapshot(&peer.group_id, record));
    Ok(
        json!({"snapshot":snapshot,"receipts":receipts,"revision":revision_at_authority,"peerReceiptHead":receipt_head}),
    )
}

fn field_conflict(error: &DomainError) -> bool {
    matches!(error, DomainError::ConstraintViolation(reason)
        if reason == "关联记录或字段已变化，保留原修改供核对" || reason == "新增记录的标识已存在，保留原修改供核对")
}

pub(crate) fn commit(service: &GroupContent, peer: &ContentPeer, raw: Value) -> IpcResult<Value> {
    let signed: SignedOperation =
        serde_json::from_value(raw).map_err(|_| failure("待同步修改格式无效"))?;
    let digest = signed.verify(peer)?;
    let op = signed.operation;
    let record = service
        .store
        .apply_workspace_operation(&peer.group_id, &op.key(), &digest, |current| {
            let current = current.ok_or_else(|| {
                DomainError::ConstraintViolation("管理员尚未开启共享工作台".into())
            })?;
            let next = op.run(&current.data, peer, false)?;
            if next.get("activity").is_none() {
                return Ok(None);
            }
            let mut document = current.clone();
            document.data = next["data"].clone();
            if let Some(mut activity) = next.get("activity").cloned() {
                activity["actorDeviceId"] = json!(op.author);
                activity["actorPersonId"] = json!(op.actor);
                activity["operationId"] = json!(op.id);
                activity["source"] = json!("P2P");
                document.activities.insert(0, activity);
                document.activities.truncate(100);
            }
            Ok(Some(document))
        });
    let record = match record {
        // Only the local checkpoint writer processing the ordered NAS page can
        // finalize a field mismatch. Never turn a transport/engine failure or
        // a speculative remote submission into a permanent rejection.
        Err(error) if peer.is_admin && field_conflict(&error) => {
            service.store.withdraw_workspace_operation(&peer.group_id, &op.key(), &digest).map_err(ipc)?;
            service.workspace(peer)?.ok_or_else(|| failure("工作台快照不可用"))?
        }
        other => other.map_err(ipc)?,
    };
    Ok(service.certified_snapshot(&peer.group_id, record))
}

pub(crate) fn withdraw(service: &GroupContent, peer: &ContentPeer, raw: Value) -> IpcResult<Value> {
    let signed: SignedOperation =
        serde_json::from_value(raw).map_err(|_| failure("待同步修改格式无效"))?;
    if peer.device_id != signed.operation.author {
        return Err(failure("仅修改发起人可以撤回待同步修改"));
    }
    let digest = signed.verify(peer)?;
    let receipt = service
        .store
        .withdraw_workspace_operation(&peer.group_id, &signed.operation.key(), &digest)
        .map_err(ipc)?;
    let snapshot = service
        .workspace(peer)?
        .map(|record| service.certified_snapshot(&peer.group_id, record));
    Ok(json!({"snapshot":snapshot,"receipt":receipt}))
}

#[tauri::command]
pub async fn accept_workspace_team_value(state:tauri::State<'_,AppState>,id:String,revision:u64)->IpcResult<()>{
    let _gate=state.collaboration_gate.lock().await;
    let peer=state.workgroup.local_content_peer().map_err(IpcError::from)?;
    let mut queue:Queue=read(&state.store,&peer.group_id,STORE)?;
    let key=format!("{id}:{}",peer.device_id);
    if queue.preview.as_ref().and_then(|v|v["revision"].as_u64())!=Some(revision)
        || !queue.issues.contains_key(&key) || !queue.pending.contains_key(&key)
        || !(queue.rejected.contains(&key) || queue.nas_journal.contains(&key)) {
        return Err(failure("修改尚未确认冲突或版本已变化，请刷新核对"));
    }
    queue.accepted_team.insert(key);
    write(&state.store,&peer.group_id,STORE,&queue)
}

#[tauri::command]
pub async fn withdraw_workspace_edit(
    state: tauri::State<'_, AppState>,
    id: String,
) -> IpcResult<()> {
    withdraw_own(&state, id, None).await
}

async fn withdraw_own(state: &AppState, id: String, correction_group: Option<&str>) -> IpcResult<()> {
    let gate = state.collaboration_gate.lock().await;
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    let queue: Queue = read(&state.store, &peer.group_id, STORE)?;
    let key = format!("{id}:{}", peer.device_id);
    if let Some(group) = correction_group {
        if group != peer.group_id || !queue.corrected(&key) || !queue.issues.contains_key(&key) {
            return Ok(());
        }
    }
    let signed = queue
        .pending
        .get(&key)
        .ok_or_else(|| failure("修改已处理，或当前成员无权撤回"))?;
    let digest = signed.verify(&peer)?;
    let operation = json!(signed);
    drop(gate);
    let response = tokio::time::timeout(
        Duration::from_secs(5),
        group_content::request_for_group::<Value>(
            state, &peer.group_id,
            ContentRequest::WithdrawOperation {
                operation,
            },
        ),
    )
    .await
    .map_err(|_| failure("请连接管理员后撤回待同步修改"))??;
    let receipt = response["receipt"]
        .as_str()
        .ok_or_else(|| failure("管理员未确认操作结果"))?;
    if receipt.strip_prefix("withdrawn:").unwrap_or(receipt) != digest {
        return Err(failure("管理员确认信息与本机修改不一致"));
    }
    let snapshot = response["snapshot"]
        .as_object()
        .ok_or_else(|| failure("管理员未返回当前团队数据"))?;
    let _gate = state.collaboration_gate.lock().await;
    let peer = crate::collaboration::same_peer(&state, &peer)?;
    let base = crate::collaboration::peer_base(&state, &peer)?.unwrap_or_default();
    let base = save_newer_base(&state, base, &Value::Object(snapshot.clone()))?;
    let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
    queue.settle(key, receipt.to_owned());
    queue.rebuild(&base, &peer);
    write(&state.store, &peer.group_id, STORE, &queue)?;
    if receipt == digest {
        return Err(failure("该修改已经同步，请在表格中重新编辑"));
    }
    Ok(())
}

fn engine_data(snapshot: &Value) -> Value {
    let mut data = snapshot["data"].clone();
    if let Some(deleted) = snapshot["deletedDispatches"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    {
        if let Some(existing) = data["dispatches"].as_array_mut() {
            existing.extend(deleted.iter().cloned());
        }
    }
    data
}

fn put_data(snapshot: &mut Value, mut data: Value) {
    let mut deleted = Vec::new();
    if let Some(rows) = data.get_mut("dispatches").and_then(Value::as_array_mut) {
        rows.retain(|row| {
            if row["deletedAt"].is_string() {
                deleted.push(row.clone());
                return false;
            }
            true
        });
    }
    snapshot["data"] = data;
    snapshot["deletedDispatches"] = json!(deleted);
}

fn conflict_title_field(table: &str) -> Option<&'static str> {
    match table {
        "projects" | "people" | "projectTemplates" => Some("name"),
        "tasks" | "procurements" => Some("title"),
        "marketOpportunities" => Some("customer"),
        "dispatches" => Some("goal"),
        _ => None,
    }
}

fn comparable_conflict_path(table: &str, path: &[&str]) -> bool {
    match (table, path) {
        ("projects", [field]) => matches!(*field, "name" | "code" | "description" | "status" | "priority" | "budget" | "progress" | "startDate" | "dueDate" | "ownerId" | "memberIds" | "archived" | "deletedAt"),
        ("tasks", [field]) => matches!(*field, "title" | "description" | "executionNote" | "status" | "priority" | "progress" | "riskLevel" | "startDate" | "dueDate" | "ownerId" | "collaboratorIds" | "projectId" | "parentTaskId" | "dependencyIds" | "milestone" | "archived" | "deletedAt"),
        ("people", [field]) => matches!(*field, "name" | "role" | "department" | "active" | "deletedAt"),
        ("procurements", [field]) => matches!(*field, "title" | "description" | "status" | "supplier" | "amount" | "dueDate" | "ownerId" | "projectId" | "archived"),
        ("marketOpportunities", [field]) => matches!(*field, "customer" | "importance" | "requirement" | "ownerIds" | "status" | "pinned" | "deletedAt"),
        ("dispatches", [field]) => matches!(*field, "goal" | "stage" | "dueDate" | "ownerId" | "ownerIds" | "archivedAt" | "deletedAt"),
        ("projectTemplates", ["name" | "description" | "priority"]) => true,
        ("procurements", ["steps", id, field]) => {
            id.strip_prefix('@').is_some_and(|id| ProjectId::parse(id).is_ok())
                && matches!(*field, "name" | "ownerId" | "status" | "dueDate" | "note")
        }
        _ => false,
    }
}

fn conflict_scalar(value: &Value) -> Option<Value> {
    match value {
        Value::String(value) => {
            let mut characters = value.chars();
            let mut summary: String = characters.by_ref().take(160).collect();
            if characters.next().is_some() {
                summary.push('…');
            }
            Some(json!(summary))
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => Some(value.clone()),
        _ => None,
    }
}

fn conflict_value(value: &Value) -> Option<Value> {
    if let Some(items) = value.as_array() {
        let mut summary = items.iter().take(8).map(|value| {
            let id = value.as_str().filter(|id| ProjectId::parse(id).is_ok())?;
            Some(id)
        }).collect::<Option<Vec<_>>>()?;
        if items.len() > 8 {
            summary.push("…");
        }
        Some(json!(summary))
    } else {
        conflict_scalar(value)
    }
}

fn conflict_details(base: &Value, operation: &Operation) -> Option<Value> {
    let mut title = None;
    let mut conflicting = Vec::new();
    let mut fallback = Vec::new();
    for change in operation.changes.as_array()?.iter().take(64) {
        let Some(table) = change["table"].as_str() else { continue; };
        let Some(title_field) = conflict_title_field(table) else { continue; };
        let Some(id) = change["id"].as_str().filter(|id| ProjectId::parse(id).is_ok()) else { continue; };
        let Some(path) = change["path"].as_array().filter(|path| path.len() <= 3)
            .and_then(|path| path.iter().map(Value::as_str).collect::<Option<Vec<_>>>()) else { continue; };
        let deleted_dispatches = (table == "dispatches")
            .then(|| base["deletedDispatches"].as_array())
            .flatten();
        let confirmed_row = base["data"][table].as_array().into_iter()
            .chain(deleted_dispatches).flatten()
            .find(|row| row["id"].as_str() == Some(id));
        let local = change.get("after");
        if title.is_none() {
            let named = confirmed_row.and_then(|row| row.get(title_field)).or_else(|| {
                match path.as_slice() {
                    [] => local.and_then(|row| row.get(title_field)),
                    [field] if *field == title_field => local,
                    _ => None,
                }
            });
            title = named.filter(|value| value.as_str().is_some_and(|text| !text.trim().is_empty()))
                .and_then(conflict_scalar);
        }
        if !comparable_conflict_path(table, &path) { continue; }
        let team = path.iter().fold(confirmed_row, |row, key| {
            let row = row?;
            if let Some(id) = key.strip_prefix('@') {
                row.as_array()?.iter().find(|item| item["id"].as_str() == Some(id))
            } else {
                row.get(*key)
            }
        });
        if team == local { continue; }
        let selected = if team != change.get("before") { &mut conflicting } else { &mut fallback };
        if selected.len() >= 4 { continue; }
        let team = team.and_then(conflict_value);
        let local = local.and_then(conflict_value);
        if team.is_none() && local.is_none() { continue; }
        let mut comparison = json!({"table":table,"recordId":id,"path":path,"teamAvailable":team.is_some()});
        if let Some(before) = change.get("before").and_then(conflict_value) { comparison["before"] = before; }
        if let Some(local) = local { comparison["local"] = local; }
        if let Some(team) = team { comparison["team"] = team; }
        selected.push(comparison);
        if conflicting.len() == 4 { break; }
    }
    let fields: Vec<_> = conflicting.into_iter().chain(fallback).take(4).collect();
    if title.is_none() && fields.is_empty() {
        return None;
    }
    let mut details = json!({"fields":fields});
    if let Some(title) = title {
        details["recordTitle"] = title;
    }
    Some(details)
}

impl Queue {
    fn defer_direct_commit(&self, state: &AppState) -> bool {
        // Peer exchange still distributes signed packets during an outage.
        // A direct checkpoint write must not jump ahead of an ordered prefix.
        !self.nas_journal.is_empty() || state.nas.prefers_journal()
    }

    fn corrected(&self, key: &str) -> bool {
        self.accepted_team.contains(key) || self.corrections.get(key).is_some_and(|new| {
            self.published(new) || self.settled.get(new).is_some_and(|digest| !digest.starts_with("withdrawn:"))
        })
    }

    fn published(&self, key: &str) -> bool {
        self.nas_journal.contains(key) && !self.issues.contains_key(key)
            && !self.authority_issues.contains_key(key) && self.apply_order.iter().any(|k| k == key)
    }

    // Reconcile against a complete active server order. The caller must only
    // pass an order that includes every active operation (never a delta that
    // omits keys the client already knows).
    fn apply_full_journal(&mut self, order: Vec<String>, device: DeviceId) -> bool {
        let current: BTreeSet<_> = order.iter().collect();
        let mut changed = false;
        let retired: Vec<_> = self.nas_journal.iter().filter(|key| !current.contains(*key))
            .cloned().collect();
        changed |= !retired.is_empty();
        for key in retired {
            self.nas_journal.remove(&key);
            if self.pending.get(&key).is_some_and(|packet| packet.operation.author == device) {
                // An old published local edit lacking an administrator receipt
                // still requires the author's decision after a checkpoint change.
                changed |= self.rejected.insert(key.clone());
                changed |= self.rejected_inactive.insert(key);
            } else {
                changed |= self.pending.remove(&key).is_some();
            }
        }
        // An active key in the complete order proves the server still holds it,
        // including edits that a partial archive page had previously hidden.
        for key in &order {
            if self.pending.contains_key(key) && self.nas_journal.insert(key.clone()) {
                changed = true;
            }
            if self.rejected.remove(key) {
                changed = true;
            }
            if self.rejected_inactive.remove(key) {
                changed = true;
            }
        }
        for key in self.rejected.clone() {
            if self.pending.contains_key(&key) && !current.contains(&key)
                && self.rejected_inactive.insert(key)
            {
                changed = true;
            }
        }
        changed |= self.journal_order != order;
        self.journal_order = order;
        changed
    }

    #[cfg(test)]
    fn pending_counts(&self, device: DeviceId) -> (usize, usize) {
        let local = self.pending.values().filter(|packet| packet.operation.author == device).count();
        (local, self.pending.len() - local)
    }

    fn capacity(&self, device: DeviceId) -> IpcResult<(PendingCapacity, PendingCapacity)> {
        let mut local = PendingCapacity::empty_queue();
        let mut relay = PendingCapacity::empty_queue();
        for (key, packet) in &self.pending {
            if self.nas_journal.contains(key) || self.corrected(key) { continue; }
            let capacity = if packet.operation.author == device {
                &mut local
            } else {
                &mut relay
            };
            capacity.record(packet.operation.bytes()?.len() + PACKET_OVERHEAD);
        }
        Ok((local, relay))
    }

    fn admit_received(
        &mut self,
        peer: &ContentPeer,
        packets: impl IntoIterator<Item = SignedOperation>,
    ) -> IpcResult<bool> {
        let (mut local, mut relay) = self.capacity(peer.device_id)?;
        let mut changed = false;
        for packet in packets {
            let key = packet.operation.key();
            if self.pending.contains_key(&key) || self.settled.contains_key(&key) {
                continue;
            }
            let capacity = if packet.operation.author == peer.device_id {
                &mut local
            } else {
                &mut relay
            };
            if capacity.remaining_items > 0
                && capacity.admit(packet.verified_bytes(peer)?.len() + PACKET_OVERHEAD)
            {
                self.pending.insert(key, packet);
                changed = true;
            }
        }
        Ok(changed)
    }

    fn view(&self, base: &Value, device: DeviceId) -> Value {
        let edits: Vec<_> = self.pending.iter().map(|(key, packet)| {
            let op = &packet.operation;
            let issue = self.issues.get(key).or_else(||self.authority_issues.get(key));
            let mut edit = json!({"id":op.id,"action":op.action,"payload":op.payload,"own":op.author==device,"issue":issue});
            if issue.is_some() && let Some(details) = conflict_details(base, op) {
                edit["details"] = details;
            }
            edit
        }).collect();
        let conflicts = self
            .issues
            .keys()
            .chain(self.authority_issues.keys())
            .collect::<BTreeSet<_>>()
            .len();
        let conflict = (conflicts > 0)
            .then(|| format!("有 {conflicts} 项待同步修改需要核对，其他修改仍会继续提交。"));
        json!({"snapshot":self.preview.as_ref().unwrap_or(base),"edits":edits,"conflict":conflict,"peerSync":true})
    }

    fn settle(&mut self, key: String, digest: String) {
        self.rejected.remove(&key);
        self.rejected_inactive.remove(&key);
        self.corrections.remove(&key);
        self.accepted_team.remove(&key);
        self.nas_journal.remove(&key);
        self.journal_order.retain(|k| k != &key);
        if self.pending.remove(&key).is_some() && !digest.starts_with("withdrawn:") {
            if let Ok(at) = now() {
                self.last_successful_confirmation_at = Some(at);
            }
        }
        self.authority_issues.remove(&key);
        self.settled.insert(key, digest);
        if self.settled.len() > MAX_SETTLED {
            self.settled.pop_first();
        }
    }

    fn take_receipts(&mut self, receipts: &Value, peer: &ContentPeer) -> bool {
        let Some(receipts) = receipts.as_array() else {
            return false;
        };
        let mut changed = false;
        for receipt in receipts {
            let Some((key, digest)) = receipt[0].as_str().zip(receipt[1].as_str()) else {
                continue;
            };
            if self
                .pending
                .get(key)
                .and_then(|packet| packet.verify(peer).ok())
                .as_deref()
                == Some(digest.strip_prefix("withdrawn:").unwrap_or(digest))
            {
                if digest.starts_with("withdrawn:") && self.pending[key].operation.author == peer.device_id
                    && !self.corrected(key) {
                    // Keep the author's original payload for comparison and
                    // re-editing even if they missed the initial conflict.
                    changed |= self.rejected.insert(key.to_owned());
                    self.rejected_inactive.insert(key.to_owned());
                    self.nas_journal.remove(key);
                    continue;
                }
                self.settle(key.to_owned(), digest.to_owned());
                changed = true;
            }
        }
        changed
    }

    fn rebuild(&mut self, base: &Value, peer: &ContentPeer) {
        let compatible = self.active == peer.active_devices;
        if self.base_revision != base["revision"].as_u64() || !compatible {
            self.equivalent_view_revision = None;
        }
        if !compatible { self.preview = None; }
        self.base_revision = base["revision"].as_u64();
        self.active = peer.active_devices.clone();
        self.issues.clear();
        self.apply_order.clear();
        if self.pending.is_empty() {
            if let Some(preview) = self.preview.take() {
                self.equivalent_view_revision = (compatible && same_view_data(&preview, base))
                    .then(|| preview["revision"].as_u64()).flatten();
            }
            return;
        }
        let mut data = engine_data(base);
        let mut recent = std::collections::VecDeque::new();
        // First materialize the shared journal independently of this device's
        // private outbox. A local draft must never make a remote edit look valid.
        for published in [true, false] {
            let mut waiting: Vec<_> = self.pending.iter()
                .filter(|(key, _)| !self.accepted_team.contains(*key) && !self.rejected.contains(*key) && self.nas_journal.contains(*key) == published).collect();
            if published && !self.journal_order.is_empty() {
                let order: BTreeMap<_,_> = self.journal_order.iter().enumerate()
                    .map(|(i,k)| (k,i)).collect();
                waiting.sort_by_key(|(k,_)| order.get(*k).copied().unwrap_or(usize::MAX));
            }
            loop {
                let before = waiting.len();
                waiting.retain(|(key, signed)| {
                    let op = &signed.operation;
                    let result = if peer.active_devices.contains(&op.author) {
                        op.run(&data, peer, false)
                    } else {
                        Err(DomainError::ConstraintViolation(
                            "修改发起人已失去成员权限".into(),
                        ))
                    };
                    match result {
                        Ok(next) => {
                            data = next["data"].clone();
                            if published {
                                if let Some(mut activity) = next.get("activity").cloned() {
                                    activity["actorDeviceId"] = json!(op.author);
                                    activity["actorPersonId"] = json!(op.actor);
                                    activity["operationId"] = json!(op.id);
                                    activity["source"] = json!("NAS");
                                    recent.push_front(activity);
                                    recent.truncate(100);
                                }
                            }
                            self.issues.remove(*key);
                            self.apply_order.push((*key).clone());
                            false
                        }
                        Err(error) => {
                            self.issues.insert((*key).clone(), error.to_string());
                            !(published && field_conflict(&error))
                        }
                    }
                });
                if before == waiting.len() || waiting.is_empty() {
                    break;
                }
            }
        }
        for key in self.rejected.iter().chain(self.accepted_team.iter()) {
            self.issues.insert(key.clone(), "团队字段已变化，请核对后重新编辑".into());
        }
        let mut preview = base.clone();
        if !recent.is_empty() {
            if let Some(old) = base["activities"].as_array() {
                recent.extend(old.iter().take(100-recent.len()).cloned());
            }
            preview["activities"] = json!(recent);
        }
        put_data(&mut preview, data);
        self.replace_preview(preview);
    }

    fn replace_preview(&mut self, mut preview: Value) {
        if let Some(current) = &self.preview {
            if same_view_data(current, &preview) {
                preview["revision"] = current["revision"].clone();
                self.preview = Some(preview);
                return;
            }
        }
        self.equivalent_view_revision = None;
        self.view_revision = self
            .view_revision
            .saturating_add(1)
            .max(FIRST_PREVIEW_REVISION);
        preview["revision"] = json!(self.view_revision);
        self.preview = Some(preview);
    }
}

fn same_view_data(left: &Value, right: &Value) -> bool {
    left["data"] == right["data"] && left["deletedDispatches"] == right["deletedDispatches"]
}

pub(crate) fn queue(
    state: &AppState,
    peer: &ContentPeer,
    base: &Value,
    revision: u64,
    action: String,
    payload: Value,
) -> IpcResult<Value> {
    queue_draft(state,peer,base,revision,action,payload,None)
}

pub(crate) fn queue_draft(state:&AppState,peer:&ContentPeer,base:&Value,revision:u64,action:String,mut payload:Value,draft_id:Option<String>)->IpcResult<Value>{
    if !supports(&action) {
        return Err(failure("该修改需要连接管理员"));
    }
    let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
    group_content::allowed_edit(peer, &action, &mut payload)?;
    // Signed with the edit. Older clients omitted status from the parent diff,
    // so an unmarked whole-row payload cannot prove that status was untouched.
    if action == "save_task" && payload["id"].is_string() {
        payload["_explicitStatusDiff"] = json!(true);
    }
    if let Some(id) = draft_id.as_deref() {
        let key = format!("{id}:{}",peer.device_id);
        if let Some(prior) = queue.pending.get(&key) {
            if prior.operation.action != action || prior.operation.payload != payload {
                return Err(failure("此前的新行已提交，请核对原记录，草稿已保留"));
            }
            return cached_view(state,peer,base);
        }
        if queue.settled.contains_key(&key) {
            return Err(failure("这条新行已处理，请先核对已有记录"));
        }
    }
    let (local, _) = queue.capacity(peer.device_id)?;
    if local.remaining_items == 0 {
        return Err(failure("本机待同步修改已达上限，请先同步现有修改"));
    }
    if queue.base_revision != base["revision"].as_u64() || queue.active != peer.active_devices {
        queue.rebuild(base, peer);
    }
    let current = queue.preview.as_ref().unwrap_or(base);
    if current["revision"].as_u64() != Some(revision)
        && !(queue.preview.is_none() && queue.equivalent_view_revision == Some(revision))
    {
        return Err(IpcError::new(
            "conflict",
            "团队数据视图已更新，请刷新后重试",
            true,
        ));
    }
    let data = engine_data(current);
    let (actor, _) = group_content::actor(&data, &peer.device_id.to_string());
    let mut op = Operation {
        group: peer.group_id.clone(),
        author: peer.device_id,
        actor: actor.map(str::to_owned),
        id: draft_id.unwrap_or_else(||ProjectId::new().to_string()),
        at: now().map_err(ipc)?,
        action,
        payload,
        changes: Value::Null,
    };
    let next = op.run(&data, peer, true).map_err(ipc)?;
    op.changes = next["changes"].clone();
    let bytes = op.bytes()?;
    if bytes.len() + PACKET_OVERHEAD > local.remaining_bytes {
        return Err(failure("本机待同步修改已达容量上限，请先同步现有修改"));
    }
    let signature = state.device_key.sign(&bytes).to_vec();
    let mut preview = current.clone();
    put_data(&mut preview, next["data"].clone());
    queue.replace_preview(preview);
    let key = op.key();
    for previous in queue.issues.keys().chain(queue.authority_issues.keys()) {
        if queue.pending.get(previous).is_some_and(|p| op.covers_fields_of(&p.operation)) {
            queue.corrections.insert(previous.clone(), key.clone());
        }
    }
    let submitted_id = op.id.clone();
    queue.apply_order.push(key.clone());
    queue.pending.insert(
        key,
        SignedOperation {
            operation: op,
            signature,
        },
    );
    write(&state.store, &peer.group_id, STORE, &queue)?;
    state.workspace_sync_wake.notify_one();
    state.nas.workspace_edited();
    let mut view = cached_view(state, peer, base)?;
    view["submittedOperationId"] = json!(submitted_id);
    Ok(view)
}

fn normalize_queue(state: &AppState, peer: &ContentPeer, base: &Value, queue: &mut Queue, mut changed: bool) -> IpcResult<()> {
    if queue.active != peer.active_devices {
        queue.pending.retain(|_, packet| peer.active_devices.contains(&packet.operation.author));
        queue.nas_journal.retain(|key| queue.pending.contains_key(key));
        queue.rejected.retain(|key| queue.pending.contains_key(key));
        queue.rejected_inactive.retain(|key| queue.pending.contains_key(key));
        queue.corrections.retain(|key, _| queue.pending.contains_key(key));
        queue.authority_issues.retain(|key, _| queue.pending.contains_key(key));
        changed = true;
    }
    let revision = base["revision"].as_u64();
    if queue.authority_revision != revision {
        queue.authority_revision = revision;
        queue.authority_issues.clear();
        changed = true;
    }
    changed |= queue.take_receipts(&base["peerReceipts"], peer);
    if changed || queue.base_revision != revision {
        queue.rebuild(base, peer);
        write(&state.store, &peer.group_id, STORE, queue)?;
    }
    Ok(())
}

pub(crate) fn cached_view(state: &AppState, peer: &ContentPeer, base: &Value) -> IpcResult<Value> {
    let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
    normalize_queue(state, peer, base, &mut queue, false)?;
    let mut view = queue.view(base, peer.device_id);
    for device in peer.active_devices.iter().filter(|id| !queue.pending.is_empty() && **id != peer.device_id) {
        let received: Vec<String> = read(&state.store, &peer.group_id, &peer_ack_key(*device))?;
        if let Some(edits) = view["edits"].as_array_mut() {
            for (edit, key) in edits.iter_mut().zip(queue.pending.keys()) {
                if received.contains(key) {
                    edit["peerCopies"] = json!(edit["peerCopies"].as_u64().unwrap_or_default() + 1);
                }
            }
        }
    }
    let mut published = 0;
    let mut counts = (0, 0);
    let mut issues = 0;
    if let Some(edits) = view["edits"].as_array_mut() {
        let mut keys = queue.pending.keys();
        edits.retain_mut(|edit| {
            let key = keys.next().expect("one view entry per signed operation");
            if queue.published(key) {
                published += 1;
                return false;
            }
            let own = edit["own"] == true;
            if !edit["issue"].is_null() {
                if !own || queue.corrected(key) { return false; }
                issues += 1;
                if let Some(details) = conflict_details(queue.preview.as_ref().unwrap_or(base), &queue.pending[key].operation) {
                    let changes = queue.pending[key].operation.changes.as_array();
                    let single = changes.filter(|items|items.len()==1).map(|items|&items[0]);
                    let resolver = (queue.rejected.contains(key)||queue.nas_journal.contains(key)) && single.is_some_and(|change| {
                        let field=&details["fields"][0];
                        field["teamAvailable"]==true && field["local"]==change["after"]
                            && field["before"]==change["before"] && field["path"]==change["path"]
                            && !field["team"].as_str().is_some_and(|s|s.ends_with('…'))
                            && !field["team"].as_array().is_some_and(|v|v.len()>8)
                    });
                    edit["canResolve"] = json!(resolver);
                    edit["details"] = details;
                }
            }
            if own { counts.0 += 1; } else { counts.1 += 1; }
            edit["nasStored"] = json!(queue.nas_journal.contains(key) || state.nas.acknowledged(key));
            true
        });
    }
    view["nasMerged"] = json!(published);
    view["conflict"] = json!((issues > 0).then(|| format!("你的 {issues} 项修改存在冲突，请核对团队当前值后重新编辑。")));
    view["confirmedAt"] = base["revisionAt"].clone();
    view["confirmedRevision"] = base["dailyRevision"].clone();
    add_diagnostics(
        state,
        peer,
        &mut view,
        counts,
        queue.last_successful_confirmation_at.as_deref(),
    );
    view["diagnostics"]["localCapacity"] = json!(queue.capacity(peer.device_id)?.0);
    Ok(view)
}

async fn fetch_operations(
    state: &AppState,
    peer: &ContentPeer,
    known: Vec<String>,
) -> IpcResult<(Vec<SignedOperation>, PeerRequests)> {
    let started = Instant::now();
    let mut metrics = PeerRequests::default();
    let status = state.workgroup.status().map_err(IpcError::from)?;
    let mut devices: Vec<_> = status.connected_peers.into_iter().filter(|id| peer.active_devices.contains(id)).collect();
    rotating_devices(&mut devices);
    let mut requests = tokio::task::JoinSet::new();
    for device in devices.into_iter().take(8) {
        let network = state.workgroup.clone();
        let known = known.clone();
        requests.spawn(async move {
            tokio::time::timeout(Duration::from_secs(2), network.request_peer_operations(device, known)).await
        });
    }
    let mut packets = Vec::new();
    let mut seen: BTreeSet<String> = known.into_iter().collect();
    let mut remaining = MAX_EXCHANGE_BYTES;
    while let Some(result) = requests.join_next().await {
        let Some(value) = metrics.parse::<Vec<SignedOperation>>(result) else { continue; };
        let mut invalid = false;
        for packet in value.into_iter().take(MAX_PENDING_PER_EXCHANGE) {
            let key = packet.operation.key();
            if seen.contains(&key) { continue; }
            let Ok(bytes) = packet.verified_bytes(peer) else {
                invalid = true;
                continue;
            };
            let size = bytes.len() + PACKET_OVERHEAD;
            if size <= remaining {
                remaining -= size;
                seen.insert(key);
                packets.push(packet);
            }
        }
        if invalid {
            metrics.failure.get_or_insert(("invalid_response", false));
        } else {
            metrics.replies += 1;
        }
    }
    metrics.elapsed = started.elapsed();
    Ok((packets, metrics))
}

fn save_newer_base(state: &AppState, mut base: Value, candidate: &Value) -> IpcResult<Value> {
    if candidate.is_object() && snapshot_version(candidate) > snapshot_version(&base) {
        crate::collaboration::remember(state, candidate)?;
        base = candidate.clone();
    }
    Ok(base)
}

fn check_submission_receipt(
    snapshot: &Value,
    requested_base: (u64, u64),
    key: &str,
    digest: &str,
) -> Result<(), (&'static str, bool)> {
    let version = snapshot_version(snapshot);
    if version.0 == 0 || !snapshot["data"].is_object() {
        return Err(("invalid_response", false));
    }
    if version < requested_base {
        return Err(("workspace_rollback", false));
    }
    let confirmed = snapshot["peerReceipts"].as_array().is_some_and(|receipts| {
        receipts.iter().any(|receipt| receipt[0].as_str() == Some(key) && receipt[1].as_str() == Some(digest))
    });
    if !confirmed {
        // The next status request asks for this exact key even if it has aged out of the snapshot.
        return Err(("receipt_missing", true));
    }
    Ok(())
}

fn status_snapshot(
    answer: &Value,
    requested_base: (u64, u64),
    current_base: (u64, u64),
) -> Result<Option<&Value>, (&'static str, bool)> {
    if answer["revision"].as_u64().is_none() || !answer["receipts"].is_array() {
        return Err(("invalid_response", false));
    }
    let version = snapshot_version(answer);
    if version < requested_base {
        return Err(("workspace_rollback", false));
    }
    if version <= current_base {
        return Ok(None);
    }
    let snapshot = &answer["snapshot"];
    let snapshot_version = snapshot_version(snapshot);
    // The receipt head may advance while the authority signs a snapshot of the same data revision.
    if snapshot_version.0 != version.0 || snapshot_version < version || !snapshot["data"].is_object() {
        return Err(("snapshot_missing", true));
    }
    Ok(Some(snapshot))
}

pub(crate) async fn poll(state: &AppState, previous: &ContentPeer, admin_online: bool, pull: bool) -> IpcResult<Value> {
    let _poll = state.workspace_sync_gate.lock().await;
    if state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) {
        return Err(failure("程序正在退出"));
    }
    // Compact superseded conflicts opportunistically. The replacement has
    // already been merged and does not depend on this maintenance request.
    if admin_online {
        let corrected = {
            let _gate = state.collaboration_gate.lock().await;
            let peer = crate::collaboration::same_peer(state, previous)?;
            let queue: Queue = read(&state.store, &peer.group_id, STORE)?;
            queue.corrections.keys().chain(queue.accepted_team.iter()).find_map(|key| {
                let op = &queue.pending.get(key)?.operation;
                (op.author == peer.device_id && (!queue.nas_journal.contains(key) || queue.accepted_team.contains(key))
                    && queue.issues.contains_key(key) && queue.corrected(key))
                    .then(|| op.id.clone())
            })
        };
        if let Some(id) = corrected {
            let _ = withdraw_own(state, id, Some(&previous.group_id)).await;
        }
    }
    let (initial, known) = {
        let _gate = state.collaboration_gate.lock().await;
        let peer = crate::collaboration::same_peer(state, previous)?;
        let Some(base) = crate::collaboration::peer_base(state, &peer)? else {
            if admin_online || !pull { return Ok(json!({"snapshot":null,"edits":[],"conflict":null})); }
            drop(_gate);
            let (candidate, metrics) = pull_baseline(state, &peer, (0, 0)).await?;
            let _gate = state.collaboration_gate.lock().await;
            let peer = crate::collaboration::same_peer(state, previous)?;
            metrics.report(&state.store, &peer.group_id, SyncStage::AuthoritySnapshot);
            if let Some(candidate) = candidate {
                let base = crate::collaboration::peer_base(state, &peer)?.unwrap_or_default();
                let base = save_newer_base(state, base, &candidate)?;
                return cached_view(state, &peer, &base);
            }
            return Ok(json!({"snapshot":null,"edits":[],"conflict":null}));
        };
        let queue: Queue = read(&state.store, &peer.group_id, STORE)?;
        let known = queue.pending.keys().filter(|k| !queue.nas_journal.contains(*k))
            .chain(queue.nas_journal.iter()).chain(queue.settled.keys()).cloned().collect();
        (base, known)
    };

    let baseline = if pull && !admin_online {
        let (candidate, metrics) = pull_baseline(state, previous, snapshot_version(&initial)).await?;
        Some((candidate, metrics))
    } else { None };
    let fetched = if pull { Some(fetch_operations(state, previous, known).await?) } else { None };

    let (request, status_version) = {
        let _gate = state.collaboration_gate.lock().await;
        let peer = crate::collaboration::same_peer(state, previous)?;
        let Some(mut base) = crate::collaboration::peer_base(state, &peer)? else {
            return Ok(json!({"snapshot":null,"edits":[],"conflict":null}));
        };
        let baseline_metrics = if let Some((candidate, metrics)) = baseline {
            if let Some(candidate) = candidate { base = save_newer_base(state, base, &candidate)?; }
            Some(metrics)
        } else { None };
        if base["peerOperations"] != true {
            return Ok(json!({"snapshot":base,"edits":[],"conflict":null}));
        }
        let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
        normalize_queue(state, &peer, &base, &mut queue, false)?;
        let mut changed = false;
        let fetch_metrics = if let Some((packets, metrics)) = fetched {
            // The signed roster may have changed while the fetch was in flight.
            let active = packets.into_iter()
                .filter(|packet| peer.active_devices.contains(&packet.operation.author));
            changed = queue.admit_received(&peer, active)?;
            Some(metrics)
        } else { None };
        normalize_queue(state, &peer, &base, &mut queue, changed)?;
        if !admin_online && !queue.pending.is_empty() {
            if let Some(metrics) = baseline_metrics.filter(|metrics| metrics.replies == 0 && metrics.failure.is_some()) {
                metrics.report(&state.store, &peer.group_id, SyncStage::AuthoritySnapshot);
            } else if let Some(metrics) = fetch_metrics {
                metrics.report(&state.store, &peer.group_id, SyncStage::PeerFetch);
            }
        }
        if !admin_online || queue.pending.is_empty() { return cached_view(state, &peer, &base); }
        let (known_revision, known_receipt) = snapshot_version(&base);
        // Older administrators cap this query at 48 keys. Keep local edits first.
        let keys = queue.pending.iter()
            .filter(|(_, packet)| packet.operation.author == peer.device_id)
            .chain(queue.pending.iter().filter(|(_, packet)| packet.operation.author != peer.device_id))
            .map(|(key, _)| key.clone())
            .collect();
        (ContentRequest::OperationStatus { known_revision, known_receipt, keys }, (known_revision, known_receipt))
    };

    let started = Instant::now();
    let answer = tokio::time::timeout(Duration::from_secs(3), group_content::request_for_group::<Value>(state, &previous.group_id, request)).await;
    let elapsed = started.elapsed();
    let candidates = {
        let _gate = state.collaboration_gate.lock().await;
        let peer = crate::collaboration::same_peer(state, previous)?;
        let Some(mut base) = crate::collaboration::peer_base(state, &peer)? else { return Ok(json!({"snapshot":null,"edits":[],"conflict":null})); };
        let answer = match answer {
            Ok(Ok(answer)) => answer,
            error => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, response_failure(&error));
                return cached_view(state, &peer, &base);
            }
        };
        match status_snapshot(&answer, status_version, snapshot_version(&base)) {
            Ok(Some(snapshot)) => {
                let admin = state.workgroup.status().map_err(IpcError::from)?.admin;
                if !admin.is_some_and(|admin| verify_baseline(snapshot, &peer.group_id, admin)) {
                    record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, Some(("invalid_response", false)));
                    return cached_view(state, &peer, &base);
                }
                base = save_newer_base(state, base, snapshot)?;
            }
            Ok(None) => {}
            Err(reason) => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, Some(reason));
                return cached_view(state, &peer, &base);
            }
        }
        let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
        let changed = queue.take_receipts(&answer["receipts"], &peer);
        normalize_queue(state, &peer, &base, &mut queue, changed)?;
        if queue.defer_direct_commit(state) { return cached_view(state, &peer, &base); }
        let candidates = queue.apply_order.iter().filter(|key| !queue.authority_issues.contains_key(*key)).take(4).cloned().collect::<Vec<_>>();
        if candidates.is_empty() {
            record_attempt(&state.store, &peer.group_id, SyncStage::AuthorityStatus, elapsed, None);
        }
        candidates
    };

    for key in candidates {
        if state.workspace_sync_stopping.load(std::sync::atomic::Ordering::Acquire) { break; }
        let packet = {
            let _gate = state.collaboration_gate.lock().await;
            let peer = crate::collaboration::same_peer(state, previous)?;
            let queue: Queue = read(&state.store, &peer.group_id, STORE)?;
            if queue.defer_direct_commit(state) || !queue.apply_order.contains(&key) { break; }
            let Some(packet) = queue.pending.get(&key) else { continue; };
            let Some(base) = crate::collaboration::peer_base(state, &peer)? else { continue; };
            let digest = packet.verify(&peer)?;
            (json!(packet), digest, snapshot_version(&base))
        };
        let request = ContentRequest::ApplyOperation { operation: packet.0 };
        let started = Instant::now();
        let response = tokio::time::timeout(Duration::from_secs(3), group_content::request_for_group::<Value>(state, &previous.group_id, request)).await;
        let elapsed = started.elapsed();
        let _gate = state.collaboration_gate.lock().await;
        let peer = crate::collaboration::same_peer(state, previous)?;
        let Some(mut base) = crate::collaboration::peer_base(state, &peer)? else { break; };
        let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
        match response {
            Ok(Ok(snapshot)) => {
                if let Err(reason) = check_submission_receipt(&snapshot, packet.2, &key, &packet.1) {
                    record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, Some(reason));
                    break;
                }
                base = save_newer_base(state, base, &snapshot)?;
                if queue.pending.contains_key(&key) {
                    queue.settle(key, packet.1);
                    // Persist each receipt immediately. The projected view can be rebuilt once
                    // after the batch, or on demand when a reader or editor needs a fresh view.
                    if queue.pending.is_empty() || queue.base_revision == base["revision"].as_u64() {
                        normalize_queue(state, &peer, &base, &mut queue, true)?;
                    } else {
                        write(&state.store, &peer.group_id, STORE, &queue)?;
                    }
                }
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, None);
            }
            Ok(Err(error)) if !error.retryable => {
                record_attempt(&state.store, &peer.group_id, SyncStage::AuthoritySubmit, elapsed, Some((&error.code, false)));
                if queue.pending.contains_key(&key) {
                    normalize_queue(state, &peer, &base, &mut queue, false)?;
                    queue.authority_issues.insert(key, error.message);
                    write(&state.store, &peer.group_id, STORE, &queue)?;
                }
            }
            error => {
                record_attempt(
                    &state.store,
                    &peer.group_id,
                    SyncStage::AuthoritySubmit,
                    elapsed,
                    response_failure(&error),
                );
                break;
            }
        }
    }
    let _gate = state.collaboration_gate.lock().await;
    let peer = crate::collaboration::same_peer(state, previous)?;
    let Some(base) = crate::collaboration::peer_base(state, &peer)? else { return Ok(json!({"snapshot":null,"edits":[],"conflict":null})); };
    cached_view(state, &peer, &base)
}

fn response_failure(
    response: &Result<IpcResult<Value>, tokio::time::error::Elapsed>,
) -> Option<(&str, bool)> {
    match response {
        Ok(Ok(_)) => None,
        Ok(Err(error)) => Some((&error.code, error.retryable)),
        Err(_) => Some(("timeout", true)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_relay_queue_preserves_local_edits_after_reopen() {
        use tm_identity::store::MemoryKeyProvider;

        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("teammanager.db");
        let keys = MemoryKeyProvider::new();
        let state = AppState::bootstrap_with_provider(&database, &keys).unwrap();
        let remote = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: "test-team".into(),
            device_id: state.device_key.device_id(),
            is_admin: false,
            active_devices: vec![state.device_key.device_id(), remote.device_id()],
        };
        let base = json!({
            "revision":1,
            "peerOperations":true,
            "data":{"people":[],"projects":[],"tasks":[],"procurements":[]}
        });
        let mut full = Queue {
            authority_revision: Some(1),
            base_revision: Some(1),
            active: peer.active_devices.clone(),
            ..Queue::default()
        };
        let relay = (0..=MAX_PENDING_PER_SOURCE).map(|_| {
            let operation = Operation {
                group: peer.group_id.clone(),
                author: remote.device_id(),
                actor: None,
                id: ProjectId::new().to_string(),
                at: "2026-12-03T00:00:00Z".into(),
                action: "save_project".into(),
                payload: json!({}),
                changes: json!([]),
            };
            let signature = remote.sign(&operation.bytes().unwrap()).to_vec();
            SignedOperation { operation, signature }
        });
        assert!(full.admit_received(&peer, relay).unwrap());
        assert_eq!(full.pending_counts(peer.device_id), (0, MAX_PENDING_PER_SOURCE));
        let (local, relay) = full.capacity(peer.device_id).unwrap();
        assert_eq!(local.remaining_bytes, MAX_PENDING_BYTES_PER_SOURCE);
        assert_eq!(relay.remaining_items, 0);
        write(&state.store, &peer.group_id, STORE, &full).unwrap();

        let saved = queue(
            &state,
            &peer,
            &base,
            1,
            "save_project".into(),
            json!({
                "name":"离线记录","code":"LOCAL","description":"",
                "ownerId":"","memberIds":[],"status":"active","priority":"medium",
                "startDate":"","dueDate":"","budget":0
            }),
        ).unwrap();
        assert_eq!(saved["diagnostics"]["localCapacity"]["remainingItems"], MAX_PENDING_PER_SOURCE - 1);
        drop(state);

        let state = AppState::bootstrap_with_provider(&database, &keys).unwrap();
        let reopened: Queue = read(&state.store, &peer.group_id, STORE).unwrap();
        assert_eq!(reopened.pending_counts(peer.device_id), (1, MAX_PENDING_PER_SOURCE));
        let (key, packet) = reopened.pending.iter()
            .find(|(_, packet)| packet.operation.author == peer.device_id).unwrap();
        let receipt = packet.verify(&peer).unwrap();
        let key = key.clone();
        let mut reopened = reopened;
        assert!(reopened.take_receipts(&json!([[key, receipt]]), &peer));
        assert_eq!(reopened.pending_counts(peer.device_id), (0, MAX_PENDING_PER_SOURCE));
    }

    #[test]
    fn submit_acknowledgement_must_match_operation_and_confirmed_revision() {
        let unchanged = json!({"revision":7,"peerReceiptHead":10,"data":{},"peerReceipts":[]});
        assert_eq!(check_submission_receipt(&unchanged, (7, 10), "key", "digest"), Err(("receipt_missing", true)));
        let wrong = json!({"revision":8,"peerReceiptHead":11,"data":{},"peerReceipts":[["other","digest"],["key","withdrawn:digest"]]});
        assert_eq!(check_submission_receipt(&wrong, (7, 10), "key", "digest"), Err(("receipt_missing", true)));
        let stale = json!({"revision":6,"peerReceiptHead":9,"data":{},"peerReceipts":[["key","digest"]]});
        assert_eq!(check_submission_receipt(&stale, (7, 10), "key", "digest"), Err(("workspace_rollback", false)));
        let no_op = json!({"revision":7,"peerReceiptHead":11,"data":{},"peerReceipts":[["key","digest"]]});
        assert_eq!(check_submission_receipt(&no_op, (7, 10), "key", "digest"), Ok(()));
    }

    #[test]
    fn status_receipts_require_a_snapshot_covering_the_announced_version() {
        let mut answer = json!({"revision":8,"peerReceiptHead":12,"receipts":[["key","digest"]],"snapshot":null});
        assert_eq!(status_snapshot(&answer, (7, 10), (7, 10)), Err(("snapshot_missing", true)));
        assert_eq!(status_snapshot(&answer, (7, 10), (8, 12)), Ok(None));
        assert_eq!(status_snapshot(&answer, (9, 15), (9, 15)), Err(("workspace_rollback", false)));
        answer["snapshot"] = json!({"revision":8,"peerReceiptHead":11,"data":{}});
        assert_eq!(status_snapshot(&answer, (7, 10), (7, 10)), Err(("snapshot_missing", true)));
        answer["snapshot"]["peerReceiptHead"] = json!(13);
        assert_eq!(status_snapshot(&answer, (7, 10), (7, 10)), Ok(Some(&answer["snapshot"])));
    }

    #[test]
    fn full_archive_order_keeps_published_edits_and_clears_false_rejections() {
        let local = DeviceKey::generate();
        let remote = DeviceKey::generate();
        let device = local.device_id();
        let peer = ContentPeer {
            group_id: "team".into(),
            device_id: device,
            is_admin: false,
            active_devices: vec![device, remote.device_id()],
        };
        let operation = |author: &DeviceKey| {
            let op = Operation {
                group: peer.group_id.clone(),
                author: author.device_id(),
                actor: None,
                id: ProjectId::new().to_string(),
                at: "2026-12-03T00:00:00Z".into(),
                action: "save_task".into(),
                payload: json!({}),
                changes: json!([]),
            };
            SignedOperation { signature: author.sign(&op.bytes().unwrap()).to_vec(), operation: op }
        };
        let active = operation(&local);
        let active_key = active.operation.key();
        let falsely_rejected = operation(&local);
        let falsely_rejected_key = falsely_rejected.operation.key();
        let withdrawn = operation(&local);
        let withdrawn_key = withdrawn.operation.key();
        let relayed = operation(&remote);
        let relayed_key = relayed.operation.key();
        let mut queue = Queue {
            nas_journal: [active_key.clone(), relayed_key.clone(), withdrawn_key.clone()]
                .into_iter().collect(),
            rejected: [falsely_rejected_key.clone(), withdrawn_key.clone()].into_iter().collect(),
            ..Queue::default()
        };
        for packet in [active, falsely_rejected, withdrawn, relayed] {
            queue.pending.insert(packet.operation.key(), packet);
        }

        assert!(queue.apply_full_journal(vec![active_key.clone(), falsely_rejected_key.clone(), relayed_key.clone()], device));
        assert!(queue.nas_journal.contains(&active_key));
        assert!(queue.nas_journal.contains(&falsely_rejected_key));
        assert!(queue.nas_journal.contains(&relayed_key));
        assert!(!queue.rejected.contains(&falsely_rejected_key));
        assert!(!queue.nas_journal.contains(&withdrawn_key));
        assert!(queue.rejected.contains(&withdrawn_key));
        assert!(queue.rejected_inactive.contains(&withdrawn_key));
        assert_eq!(queue.journal_order, vec![active_key, falsely_rejected_key, relayed_key]);
        // The same complete order remains stable and does not mark live edits inactive.
        assert!(!queue.apply_full_journal(queue.journal_order.clone(), device));
        assert!(queue.rejected_inactive.iter().all(|key| key == &withdrawn_key));
    }

    #[test]
    fn conflict_details_use_confirmed_fields_and_omit_account_data() {
        let id = ProjectId::new().to_string();
        let person_id = ProjectId::new().to_string();
        let base = json!({"data":{
            "tasks": [{"id":id,"title":"Team title","dueDate":"2026-12-11","executionNote":null}],
            "people": [{"id":person_id,"name":"Person","accountEmail":"team@example.test"}]
        }});
        let author = DeviceKey::generate().device_id();
        let operation = Operation {
            group: "team".into(), author, actor: None, id: ProjectId::new().to_string(),
            at: "2026-12-03T00:00:00Z".into(), action: "save_task".into(), payload: json!({"id":id}),
            changes: json!([
                {"table":"tasks","id":id,"path":["startDate"],"after":"2026-12-02"},
                {"table":"tasks","id":id,"path":["dueDate"],"before":"2026-12-01","after":"2026-12-12"},
                {"table":"tasks","id":id,"path":["executionNote"],"before":"Old","after":"New"},
                {"table":"people","id":person_id,"path":["accountEmail"],"after":"local@example.test"}
            ]),
        };
        let key = operation.key();
        let mut queue = Queue {
            preview: Some(json!({"data":{"tasks":[{"id":id,"title":"Preview title","dueDate":"2026-12-12"}]}})),
            ..Default::default()
        };
        queue.issues.insert(key.clone(), "conflict".into());
        queue.pending.insert(key, SignedOperation { operation, signature: Vec::new() });
        let view = queue.view(&base, author);
        let details = &view["edits"][0]["details"];
        assert_eq!(details["recordTitle"], "Team title");
        let fields = details["fields"].as_array().unwrap();
        assert_eq!(fields.len(), 3);
        assert_eq!(fields[0]["path"], json!(["dueDate"]));
        assert_eq!(fields[0]["team"], "2026-12-11");
        assert_eq!(fields[0]["local"], "2026-12-12");
        assert_eq!(fields[1]["teamAvailable"], true);
        assert_eq!(fields[1].get("team"), Some(&Value::Null));
        assert_eq!(fields[2]["teamAvailable"], false);
        assert!(fields[2].get("team").is_none());
        assert!(!details.to_string().contains("example.test"));
    }

    #[test]
    fn conflict_details_include_authority_tombstones() {
        let task = ProjectId::new().to_string();
        let dispatch = ProjectId::new().to_string();
        let base = json!({
            "data":{"tasks":[{"id":task,"title":"Confirmed deleted task","deletedAt":"2026-12-05"}],"dispatches":[]},
            "deletedDispatches":[{"id":dispatch,"goal":"Confirmed deleted dispatch","deletedAt":"2026-12-06"}]
        });
        let mut operation = Operation {
            group: "team".into(), author: DeviceKey::generate().device_id(), actor: None,
            id: ProjectId::new().to_string(), at: "2026-12-03T00:00:00Z".into(),
            action: "save_task".into(), payload: json!({}), changes: json!([]),
        };
        for (table, record, date, title) in [
            ("tasks", task, "2026-12-05", "Confirmed deleted task"),
            ("dispatches", dispatch, "2026-12-06", "Confirmed deleted dispatch"),
        ] {
            operation.changes = json!([{"table":table,"id":record,"path":["deletedAt"],"before":"2026-12-03"}]);
            let details = conflict_details(&base, &operation).unwrap();
            assert_eq!(details["recordTitle"], title);
            assert_eq!(details["fields"][0]["teamAvailable"], true);
            assert_eq!(details["fields"][0]["team"], date);
            assert!(details["fields"][0].get("local").is_none());
        }
    }

    #[test]
    fn diagnostics_and_queue_survive_timeout_and_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("workspace.sqlite");
        let store = SqliteStore::open(&database).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        let local = DeviceKey::generate();
        let remote = DeviceKey::generate();
        let mut queue = Queue::default();
        let peer = ContentPeer {
            group_id: "team".into(),
            device_id: local.device_id(),
            is_admin: false,
            active_devices: vec![local.device_id(), remote.device_id()],
        };
        for author in [&local, &remote] {
            let operation = Operation {
                group: peer.group_id.clone(),
                author: author.device_id(),
                actor: None,
                id: ProjectId::new().to_string(),
                at: "2026-12-03T00:00:00Z".into(),
                action: "save_task".into(),
                payload: json!({"title":"Pending"}),
                changes: json!([]),
            };
            let signature = author.sign(&operation.bytes().unwrap()).to_vec();
            queue.pending.insert(operation.key(), SignedOperation { operation, signature });
        }
        let mut old_queue = json!(queue);
        old_queue.as_object_mut().unwrap().remove("last_successful_confirmation_at");
        write(&store, &peer.group_id, STORE, &old_queue).unwrap();
        for _ in 0..2 {
            record_attempt(&store, &peer.group_id, SyncStage::AuthoritySubmit, Duration::from_secs(3), Some(("timeout", true)));
        }
        drop(store);

        let store = SqliteStore::open(&database).unwrap();
        let mut queue: Queue = read(&store, &peer.group_id, STORE).unwrap();
        assert_eq!(queue.pending_counts(peer.device_id), (1, 1));
        assert_eq!(queue.last_successful_confirmation_at, None);
        let diagnostics: SyncDiagnostics = read(&store, &peer.group_id, DIAGNOSTICS).unwrap();
        assert!(matches!(diagnostics.stage, Some(SyncStage::AuthoritySubmit)));
        assert_eq!(diagnostics.elapsed_ms, Some(3000));
        assert_eq!(diagnostics.reason.as_deref(), Some("timeout"));
        assert_eq!(diagnostics.retryable, Some(true));
        assert_eq!(diagnostics.consecutive_failures, 2);
        assert!(diagnostics.last_attempt_at.is_some());
        assert!(read::<SyncDiagnostics>(&store, "other", DIAGNOSTICS).unwrap().last_attempt_at.is_none());

        let (key, packet) = queue.pending.iter().find(|(_, packet)| packet.operation.author == peer.device_id).unwrap();
        let key = key.clone();
        let digest = packet.verify(&peer).unwrap();
        assert!(!queue.take_receipts(&json!([[key,"wrong"]]), &peer));
        assert_eq!(queue.last_successful_confirmation_at, None);
        let (relay_key, relay_packet) = queue.pending.iter().find(|(_, packet)| packet.operation.author == remote.device_id()).unwrap();
        let withdrawn = format!("withdrawn:{}", relay_packet.verify(&peer).unwrap());
        assert!(queue.take_receipts(&json!([[relay_key, withdrawn]]), &peer));
        assert_eq!(queue.last_successful_confirmation_at, None);
        assert!(queue.take_receipts(&json!([[key,digest]]), &peer));
        write(&store, &peer.group_id, STORE, &queue).unwrap();
        drop(store);

        let store = SqliteStore::open(&database).unwrap();
        let queue: Queue = read(&store, &peer.group_id, STORE).unwrap();
        assert_eq!(queue.pending_counts(peer.device_id), (0, 0));
        assert!(queue.last_successful_confirmation_at.is_some());
    }

    #[test]
    fn baseline_proof_is_bound_to_admin_group_and_contents() {
        let admin = DeviceKey::generate();
        let member = DeviceKey::generate();
        let mut snapshot =
            json!({"revision":7,"peerOperations":true,"data":{"tasks":[]},"peerReceipts":[]});
        sign_baseline(&admin, "one", &mut snapshot);
        assert!(verify_baseline(&snapshot, "one", admin.device_id()));
        assert!(!verify_baseline(&snapshot, "two", admin.device_id()));
        assert!(!verify_baseline(&snapshot, "one", member.device_id()));
        snapshot["revision"] = json!(8);
        assert!(!verify_baseline(&snapshot, "one", admin.device_id()));
    }

    #[test]
    fn relayed_operation_requires_unmodified_signature_and_current_origin() {
        let origin = DeviceKey::generate();
        let relay = DeviceKey::generate();
        let mut peer = ContentPeer {
            group_id: "team".into(),
            device_id: relay.device_id(),
            is_admin: false,
            active_devices: vec![origin.device_id(), relay.device_id()],
        };
        let operation = Operation {
            group: peer.group_id.clone(),
            author: origin.device_id(),
            actor: None,
            id: ProjectId::new().to_string(),
            at: "2026-12-03T00:00:00Z".into(),
            action: "save_task".into(),
            payload: json!({"title":"Signed update"}),
            changes: json!([]),
        };
        let mut packet = SignedOperation {
            signature: origin.sign(&operation.bytes().unwrap()).to_vec(),
            operation,
        };
        let digest = packet.verify(&peer).unwrap();
        let round_trip: SignedOperation = serde_json::from_value(json!(packet)).unwrap();
        assert_eq!(round_trip.verify(&peer).unwrap(), digest);
        packet.operation.payload["title"] = json!("Changed");
        assert!(packet.verify(&peer).is_err());
        peer.active_devices
            .retain(|device| *device != origin.device_id());
        assert!(round_trip.verify(&peer).is_err());
    }
}
