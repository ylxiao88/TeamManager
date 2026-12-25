//! Members replay the NAS journal over the last signed checkpoint. A storage
//! receipt alone never bypasses local signature, role or field validation.
use super::*;
use crate::nas::{Connection, connection_error, http_error};
use tm_core::clock::Clock;

#[derive(Clone, Serialize)]
struct Exchange {
    device: DeviceId,
    roster: String,
    roster_signature: Vec<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proof: Option<Vec<u8>>,
    operations: Vec<SignedOperation>,
    known: Vec<String>,
    // Skip local copies on legacy servers. An ordered server must still
    // supply the signed packet before we count such a copy as published.
    #[serde(skip)]
    unpublished: BTreeSet<String>,
    version: (u64, u64),
    #[serde(skip_serializing_if = "Option::is_none")]
    archive: Option<ArchiveCursor>,
}

#[derive(Deserialize)]
struct Answer {
    roster: String,
    roster_signature: Vec<u8>,
    base: Option<String>,
    proof: Option<Vec<u8>>,
    operations: Option<Vec<SignedOperation>>,
    stored: Option<Vec<String>>,
    journal: Option<Vec<String>>,
    archive: Option<ArchiveProof>,
}

const ARCHIVE_PERMIT_DOMAIN: &str = "teammanager/workspace-archive-permit/1\0";
const ARCHIVE_PAGE_DOMAIN: &str = "teammanager/workspace-archive-page/1\0";
const MAX_ARCHIVE_REPLAY_ITEMS: usize = 4096;
const MAX_ARCHIVE_REPLAY_BYTES: usize = 128 * 1024 * 1024;
const ARCHIVE_STAGE: &str = "workspace_archive_stage_v1";

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct ArchiveCursor {
    context: String,
    after: u64,
    previous: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    until: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Deserialize)]
struct ArchivePermit {
    group: String,
    signer: DeviceId,
    signature: Vec<u8>,
}

#[derive(Deserialize)]
struct ArchiveProof {
    permit: ArchivePermit,
    page: String,
    signature: Vec<u8>,
}

#[derive(Deserialize)]
struct ArchiveItem {
    key: String,
    digest: String,
    sequence: u64,
}

#[derive(Deserialize)]
struct ArchivePage {
    group: String,
    context: String,
    after: u64,
    until: u64,
    complete: bool,
    items: Vec<ArchiveItem>,
    version: (u64, u64),
}

struct ArchiveDelta {
    cursor: ArchiveCursor,
    reset: bool,
    more: bool,
}

#[derive(Default, Deserialize, Serialize)]
struct ArchiveStage {
    origin: ArchiveCursor,
    cursor: ArchiveCursor,
    version: (u64, u64),
    pages: usize,
    items: usize,
    bytes: usize,
    // The staged replay starts at sequence zero and returns the complete active order.
    #[serde(default)]
    full: bool,
}

enum ArchiveRead {
    Staged,
    Ready(ArchiveDelta),
}

fn invalid() -> IpcError {
    failure("NAS 工作台签名或同步响应无效")
}

async fn exchange(connection: &Connection, group: &str, request: &Exchange, device:Option<&tm_identity::device_key::DeviceKey>) -> IpcResult<Answer> {
    let bytes = serde_json::to_vec(request).map_err(|_| invalid())?;
    let path: &[&str] = if request.archive.is_some() {
        &["sync", group, "archive"]
    } else {
        &["sync", group]
    };
    let mut response = connection
        .authenticated(reqwest::Method::POST, path, &bytes).await?
        .header("Content-Type", "application/json")
        .timeout(connection.request_timeout(20))
        .body(bytes.clone())
        .send()
        .await
        .map_err(connection_error)?;
    if request.archive.is_some() && response.status()==reqwest::StatusCode::UNAUTHORIZED
        && response.headers().get("X-TM-Require-Device").is_some_and(|v|v=="1")
        && let Some(key)=device {
        response=connection.device_authenticated(key,reqwest::Method::POST,path,&bytes).await?
            .header("Content-Type","application/json").timeout(connection.request_timeout(20))
            .body(bytes).send().await.map_err(connection_error)?;
        if response.status()==reqwest::StatusCode::UNAUTHORIZED {
            return Err(failure("NAS 归档设备认证失败，请核对成员授权"));
        }
    }
    if response.status() != reqwest::StatusCode::OK {
        if request.archive.is_some() {
            match response.status() {
                reqwest::StatusCode::PRECONDITION_FAILED => return Err(IpcError::new(
                    "nas_archive_cursor_mismatch",
                    "NAS 归档缺少本机已验证的日志位置。本机修改已保留，点对点同步可以继续。请恢复包含缺失增量的归档卷。",
                    false,
                )),
                reqwest::StatusCode::RESET_CONTENT => return Err(IpcError::new(
                    "nas_archive_context_changed",
                    "NAS 归档的工作台基线已更新，将从新基线读取。",
                    true,
                )),
                _ => {}
            }
        }
        if request.archive.is_some() && matches!(response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::UNAUTHORIZED)
        {
            return Err(IpcError::new("nas_archive_unsupported", "NAS 不支持独立工作台归档", false));
        }
        return Err(http_error(response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(connection_error)? {
        if body.len() + chunk.len() > 16 * 1024 * 1024 {
            return Err(invalid());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| invalid())
}

fn current(
    state: &AppState,
    connection: &Connection,
    peer: &ContentPeer,
) -> IpcResult<ContentPeer> {
    if state
        .workspace_sync_stopping
        .load(std::sync::atomic::Ordering::Acquire)
        || !state.nas.sync_current(connection, &peer.group_id)
    {
        return Err(failure("同步配置已变化"));
    }
    crate::collaboration::same_peer(state, peer)
}

fn operations_to_upload(
    peer: &ContentPeer,
    pending: &BTreeMap<String, SignedOperation>,
    mut upload_due: impl FnMut(&str) -> bool,
) -> Vec<SignedOperation> {
    let own = |packet: &SignedOperation| packet.operation.author == peer.device_id;
    let mut remaining = MAX_EXCHANGE_BYTES;
    let mut operations = Vec::new();
    for (key, packet) in pending.iter().filter(|(_, packet)| own(packet))
        .chain(pending.iter().filter(|(_, packet)| !own(packet)))
    {
        if operations.len() == MAX_PENDING_PER_EXCHANGE {
            break;
        }
        if !upload_due(key) {
            continue;
        }
        if let Ok(bytes) = packet.verified_bytes(peer) {
            let size = bytes.len() + PACKET_OVERHEAD;
            if size <= remaining {
                operations.push(packet.clone());
                remaining -= size;
            }
        }
    }
    operations
}

#[cfg(test)]
pub(super) async fn queued_upload_count(state:&AppState) -> usize {
    let peer = state.workgroup.local_content_peer().unwrap();
    prepare(state,&peer).await.unwrap().operations.len()
}

async fn prepare(state: &AppState, peer: &ContentPeer) -> IpcResult<Exchange> {
    let signed = state.workgroup.sync_roster().map_err(IpcError::from)?;
    if signed.roster.group_id != peer.group_id {
        return Err(invalid());
    }
    let mut req = Exchange {
        device: peer.device_id,
        roster: serde_json::to_string(&signed.roster).map_err(|_| invalid())?,
        roster_signature: signed.signature,
        base: None,
        proof: None,
        operations: vec![],
        known: vec![],
        unpublished: BTreeSet::new(),
        version: (0, 0),
        archive: Some(ArchiveCursor::default()),
    };
    if peer.is_admin {
        req.known = state.nas.admin_page();
        let (known_revision, known_receipt) = state.nas.published().unwrap_or_default();
        let mut status: Value = group_content::request_for_group(
            state,
            &peer.group_id,
            ContentRequest::OperationStatus {
                known_revision,
                known_receipt,
                keys: vec![],
            },
        )
        .await?;
        req.version = snapshot_version(&status);
        if req.version.0 == 0 {
            return Err(failure("请先开启共享工作台"));
        }
        if let Some(snapshot) = status.get_mut("snapshot").filter(|v| v.is_object()) {
            if !verify_baseline(snapshot, &peer.group_id, peer.device_id) {
                return Err(invalid());
            }
            let proof = snapshot
                .as_object_mut()
                .and_then(|o| o.remove("peerProof"))
                .ok_or_else(invalid)?;
            req.base = Some(serde_json::to_string(snapshot).map_err(|_| invalid())?);
            req.proof = Some(serde_json::from_value(proof).map_err(|_| invalid())?);
        }
    } else {
        let _gate = state.collaboration_gate.lock().await;
        let local = crate::collaboration::same_peer(state, peer)?;
        if crate::collaboration::has_pending(state)? {
            return Err(failure("请先完成旧版离线修改的提交"));
        }
        if let Some(base) = crate::collaboration::peer_base(state, &local)?
            && verify_baseline(&base, &peer.group_id, signed.roster.admin)
        {
            req.version = snapshot_version(&base);
        }
        let q: Queue = read(&state.store, &peer.group_id, STORE)?;
        let committed = q.nas_archive.clone().unwrap_or_default();
        let stage: ArchiveStage = read(&state.store, &peer.group_id, ARCHIVE_STAGE)?;
        if stage.pages != 0 && stage.origin == committed && stage.version >= req.version {
            req.archive = Some(stage.cursor);
            return Ok(req);
        }
        req.archive = Some(committed);
        req.set_known(&q);
        let now = state.clock.now_ms();
        req.operations = operations_to_upload(&local, &q.pending, |key| {
            !q.accepted_team.contains(key) && !q.nas_journal.contains(key) && !q.issues.contains_key(key) && !q.authority_issues.contains_key(key)
                && state.nas.upload_due(key, now)
        });
    }
    Ok(req)
}

impl Exchange {
    fn set_known(&mut self, q: &Queue) {
        self.unpublished = q.pending.keys().filter(|k| !q.nas_journal.contains(*k)).cloned().collect();
        self.known = q.nas_journal.iter().chain(&self.unpublished)
            .chain(q.settled.keys()).take(512).cloned().collect();
    }

    fn confirmed_keys(&self, stored: &[String]) -> BTreeSet<String> {
        self.known.iter().filter(|k| !self.unpublished.contains(*k))
            .chain(stored).cloned().collect()
    }
}

fn merge(
    state: &AppState,
    peer: &ContentPeer,
    admin: DeviceId,
    reply: &mut Answer,
    sent: &[SignedOperation],
    stored: &[String],
    archive: Option<ArchiveDelta>,
) -> IpcResult<BTreeSet<String>> {
    if crate::collaboration::has_pending(state)? {
        return Err(failure("保留旧版离线修改，暂缓 NAS 同步"));
    }
    let mut base = crate::collaboration::peer_base(state, peer)?.unwrap_or_default();
    if let Some(raw) = reply.base.take() {
        let mut candidate: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        let object = candidate.as_object_mut().ok_or_else(invalid)?;
        object.insert(
            "peerProof".into(),
            json!(reply.proof.take().ok_or_else(invalid)?),
        );
        if !verify_baseline(&candidate, &peer.group_id, admin) {
            return Err(invalid());
        }
        base = save_newer_base(state, base, &candidate)?;
    }
    if !verify_baseline(&base, &peer.group_id, admin) {
        return Err(invalid());
    }
    let mut queue: Queue = read(&state.store, &peer.group_id, STORE)?;
    normalize_queue(state, peer, &base, &mut queue, false)?;
    // Old services have no arrival order. Preserve their storage receipts
    // without representing an unordered batch as a finalized merge.
    if reply.journal.is_none() {
        let changed = queue.admit_received(peer, reply.operations.take().unwrap_or_default())?;
        normalize_queue(state, peer, &base, &mut queue, changed)?;
        return Ok(queue.pending.keys().cloned().collect());
    }
    let mut changed = false;
    let ordered_archive = archive.is_some();
    if let Some(delta) = archive {
        let order = reply.journal.take().ok_or_else(invalid)?;
        if delta.reset {
            changed |= queue.apply_full_journal(order, peer.device_id);
        } else {
            let present: BTreeSet<_> = queue.journal_order.iter().collect();
            if order.iter().any(|key| present.contains(key)) {
                return Err(invalid());
            }
            changed |= !order.is_empty();
            queue.journal_order.extend(order);
        }
        if queue.nas_archive.as_ref() != Some(&delta.cursor) {
            queue.nas_archive = Some(delta.cursor);
            changed = true;
        }
    }
    if let Some(order) = reply.journal.take() {
        if order.len() > 512 || order.iter().any(|key| key.len() != 89)
            || order.iter().collect::<BTreeSet<_>>().len() != order.len() {
            return Err(invalid());
        }
        if queue.journal_order != order {
            // 有序日志收缩（例如 NAS 状态从旧备份恢复）时，丢失的 key 必须退场，
            // 否则它们仍被当作已发布而永不重传，还占用待同步容量。
            changed |= queue.apply_full_journal(order, peer.device_id);
        }
    }
    let current_order = &queue.journal_order;
    let accepted = sent.iter().filter(|p| {
        let key = p.operation.key();
        stored.contains(&key) && (!ordered_archive || current_order.contains(&key))
    }).cloned().collect::<Vec<_>>();
    for packet in reply.operations.take().unwrap_or_default().into_iter().chain(accepted) {
        let key = packet.operation.key();
        if queue.settled.contains_key(&key) { continue; }
        let digest = packet.verify(peer)?;
        if let Some(previous) = queue.pending.get(&key) {
            if previous.verify(peer)? != digest { return Err(invalid()); }
        } else {
            queue.pending.insert(key.clone(), packet);
        }
        changed |= queue.nas_journal.insert(key);
    }
    if changed {
        let mut bytes = 0;
        for key in &queue.nas_journal {
            bytes += queue.pending.get(key).ok_or_else(invalid)?.operation.bytes()?.len();
        }
        let (items, limit) = if ordered_archive {
            (MAX_ARCHIVE_REPLAY_ITEMS, MAX_ARCHIVE_REPLAY_BYTES)
        } else {
            (512, 25 * 1024 * 1024)
        };
        if queue.nas_journal.len() > items || bytes > limit {
            return Err(failure("共享修改日志已达容量上限，请先同步最新团队快照"));
        }
    }
    normalize_queue(state, peer, &base, &mut queue, changed)?;
    Ok(queue.pending.keys().cloned().collect())
}

fn verify_archive_page(request: &Exchange, reply: &Answer, group: &str, admin: DeviceId) -> IpcResult<ArchivePage> {
    let proof = reply.archive.as_ref().ok_or_else(invalid)?;
    let permit = &proof.permit;
    let permit_message = format!("{ARCHIVE_PERMIT_DOMAIN}{group}\0{}", permit.signer);
    if permit.group != group || permit.signer == admin ||
        DeviceKey::verify(admin.as_bytes(), permit_message.as_bytes(),
            permit.signature.as_slice().try_into().map_err(|_| invalid())?).is_err()
    {
        return Err(invalid());
    }
    let message = format!("{ARCHIVE_PAGE_DOMAIN}{}", proof.page);
    if DeviceKey::verify(permit.signer.as_bytes(), message.as_bytes(),
        proof.signature.as_slice().try_into().map_err(|_| invalid())?).is_err()
    {
        return Err(invalid());
    }
    let page: ArchivePage = serde_json::from_str(&proof.page).map_err(|_| invalid())?;
    if page.version < request.version {
        return Err(IpcError::new("nas_archive_checkpoint_behind", "NAS 归档的基线早于本机已验证版本", true));
    }
    if page.version > request.version && reply.base.is_none() {
        return Err(invalid());
    }
    let cursor = request.archive.as_ref().ok_or_else(invalid)?;
    let context_changed = page.context != cursor.context;
    let expected = if context_changed { 0 } else { cursor.after };
    let packets = reply.operations.as_deref().ok_or_else(invalid)?;
    let keys = reply.journal.as_deref().ok_or_else(invalid)?;
    if page.group != group || page.context.len() != 64 || page.after != expected ||
        page.until < page.after || (cursor.until != 0 && (page.until != cursor.until || context_changed)) ||
        page.items.len() != packets.len() || page.items.len() != keys.len() ||
        page.items.len() > MAX_PENDING_PER_EXCHANGE || (!page.complete && page.items.is_empty())
    {
        return Err(invalid());
    }
    if let Some(base) = &reply.base {
        let parsed = serde_json::from_str(base).map_err(|_| invalid())?;
        if snapshot_version(&parsed) != page.version {
            return Err(invalid());
        }
        let mut hash = Sha256::new();
        hash.update(reply.roster.as_bytes());
        hash.update([0]);
        hash.update(base.as_bytes());
        if format!("{:x}", hash.finalize()) != page.context {
            return Err(invalid());
        }
    }
    let mut sequence = page.after;
    for ((item, packet), key) in page.items.iter().zip(packets).zip(keys) {
        if item.sequence <= sequence || item.sequence > page.until || &item.key != key ||
            item.key != packet.operation.key() ||
            item.digest != format!("{:x}", Sha256::digest(packet.operation.bytes()?)) ||
            packet.operation.author == permit.signer
        {
            return Err(invalid());
        }
        sequence = item.sequence;
    }
    Ok(page)
}

fn archive_local_capacity() -> IpcError {
    IpcError::new(
        "nas_archive_local_capacity",
        "桌面端已达到归档回放容量。本机修改和已读取进度保留，NAS 可继续收存。同步新的管理员快照后可继续读取。",
        false,
    )
}

fn archive_stage_page(index: usize) -> String {
    format!("workspace_archive_stage_page_v1_{index}")
}

fn discard_archive_stage(store: &SqliteStore, group: &str, pages: usize) -> IpcResult<()> {
    // Clear the durable pointer first, so interrupted cleanup cannot resume
    // a stage whose pages have already been erased.
    write(store, group, ARCHIVE_STAGE, &ArchiveStage::default())?;
    for index in 0..pages {
        write(store, group, &archive_stage_page(index), &Option::<SignedOperation>::None)?;
    }
    Ok(())
}

fn read_archive_page(
    store: &SqliteStore, peer: &ContentPeer, request: &Exchange, reply: &mut Answer, page: ArchivePage,
) -> IpcResult<ArchiveRead> {
    let group = &peer.group_id;
    let queue: Queue = read(store, group, STORE)?;
    let committed = queue.nas_archive.unwrap_or_default();
    let requested = request.archive.as_ref().ok_or_else(invalid)?;
    let mut stage: ArchiveStage = read(store, group, ARCHIVE_STAGE)?;
    let continues_stage = stage.pages != 0 && stage.origin == committed &&
        stage.cursor.context == page.context && stage.cursor.after == page.after &&
        stage.version == page.version;
    if stage.pages != 0 && !continues_stage {
        discard_archive_stage(store, group, stage.pages)?;
        stage = ArchiveStage::default();
    }
    // A replay starting at sequence zero (context change or explicit full
    // refresh) must collect every page before it can replace the journal order.
    let full = page.context != committed.context || page.after == 0
        || (continues_stage && stage.full);
    let mut cursor = if page.context == requested.context && page.after != 0 {
        requested.clone()
    } else {
        ArchiveCursor::default()
    };
    cursor.context = page.context;
    cursor.until = if page.complete { 0 } else { page.until };
    if let Some(last) = page.items.last() {
        cursor.after = last.sequence;
        cursor.previous.clone_from(&last.digest);
    }
    let packets = reply.operations.as_deref().ok_or_else(invalid)?;
    let bytes = packets.iter().try_fold(0usize, |total, packet| {
        Ok::<usize, IpcError>(total + packet.verified_bytes(peer)?.len())
    })?;
    let keys = reply.journal.as_deref().ok_or_else(invalid)?;
    if keys.iter().collect::<BTreeSet<_>>().len() != keys.len() {
        return Err(invalid());
    }
    if !full {
        return Ok(ArchiveRead::Ready(ArchiveDelta { cursor, reset: false, more: !page.complete }));
    }
    if stage.items + packets.len() > MAX_ARCHIVE_REPLAY_ITEMS ||
        stage.bytes + bytes > MAX_ARCHIVE_REPLAY_BYTES
    {
        return Err(archive_local_capacity());
    }
    if !page.complete {
        write(store, group, &archive_stage_page(stage.pages), &packets)?;
        stage.origin = committed;
        stage.cursor = cursor;
        stage.version = page.version;
        stage.pages += 1;
        stage.items += packets.len();
        stage.bytes += bytes;
        stage.full = full;
        write(store, group, ARCHIVE_STAGE, &stage)?;
        return Ok(ArchiveRead::Staged);
    }
    if stage.pages != 0 {
        let mut complete = Vec::<SignedOperation>::with_capacity(stage.items + packets.len());
        for index in 0..stage.pages {
            complete.extend(read::<Vec<SignedOperation>>(store, group, &archive_stage_page(index))?);
        }
        if complete.len() != stage.items {
            return Err(invalid());
        }
        complete.extend(reply.operations.take().ok_or_else(invalid)?);
        let keys: Vec<_> = complete.iter().map(|packet| packet.operation.key()).collect();
        if keys.iter().collect::<BTreeSet<_>>().len() != keys.len() {
            return Err(invalid());
        }
        reply.operations = Some(complete);
        reply.journal = Some(keys);
    }
    Ok(ArchiveRead::Ready(ArchiveDelta { cursor, reset: full, more: false }))
}

fn verified_stored(reply: &mut Answer, request: &Exchange) -> IpcResult<Vec<String>> {
    let mut sent: BTreeSet<_> = request.operations.iter().map(|packet| packet.operation.key()).collect();
    let stored = reply.stored.take().unwrap_or_default();
    if stored.iter().any(|key| !sent.remove(key)) {
        // A storage receipt can suppress retries only for an operation sent in this request.
        return Err(invalid());
    }
    Ok(stored)
}

// A late upload may have an earlier UUID. Fetch the whole preceding journal
// before publishing its effect. Do not mix pages across a checkpoint change.
async fn complete_pages(
    connection: &Connection, group: &str, request: &Exchange, reply: &mut Answer, stored: &[String],
) -> IpcResult<()> {
    let Some(order) = reply.journal.as_ref() else { return Ok(()); };
    if order.len() > 512 { return Err(invalid()); }
    let mut known = request.confirmed_keys(stored);
    let mut packets = reply.operations.take().unwrap_or_default();
    let mut total = 0;
    loop {
        for packet in packets.drain(..) {
            if !known.insert(packet.operation.key()) { return Err(invalid()); }
            total += packet.operation.bytes()?.len();
            if total > 25 * 1024 * 1024 { return Err(invalid()); }
            reply.operations.get_or_insert_with(Vec::new).push(packet);
        }
        if order.iter().all(|key| known.contains(key)) { break; }
        let mut page = request.clone();
        page.operations.clear();
        page.known = order.iter().filter(|k| known.contains(*k)).cloned().collect();
        let next = exchange(connection, group, &page,None).await?;
        if next.journal != reply.journal || next.base != reply.base || next.roster != reply.roster {
            return Err(failure("同步期间工作台已更新，将自动重新读取"));
        }
        packets = next.operations.unwrap_or_default();
        if packets.is_empty() { return Err(invalid()); }
    }
    Ok(())
}

pub(crate) async fn nas_round(state: &AppState) -> IpcResult<()> {
    if !state.nas.sync_enabled() {
        return Ok(());
    }
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    let connection = state
        .nas
        .update_connection(state)
        .await?
        .ok_or_else(|| failure("NAS 工作台未绑定当前工作组"))?;
    // A second exchange publishes receipts after local authoritative commits.
    for pass in 0..2 {
        let local = current(state, &connection, &peer)?;
        let mut req = prepare(state, &local).await?;
        current(state, &connection, &peer)?;
        let admin = state.workgroup.status().map_err(IpcError::from)?.admin.ok_or_else(invalid)?;
        let mut rejected = None;
        let mut result = exchange(&connection, &peer.group_id, &req,Some(&state.device_key)).await;
        if result.as_ref().is_err_and(|error| error.code == "nas_archive_unsupported") &&
            req.archive.as_ref().is_some_and(|cursor| cursor.context.is_empty())
        {
            req.archive = None;
            result = exchange(&connection, &peer.group_id, &req,Some(&state.device_key)).await;
        }
        if result.as_ref().is_err_and(|error| error.code == "nas_archive_context_changed")
            && let Some(cursor) = req.archive.as_mut()
        {
            cursor.until = 0;
            result = exchange(&connection, &peer.group_id, &req,Some(&state.device_key)).await;
        }
        let mut reply = match result {
            Err(e) if !e.retryable && e.code != "nas_archive_cursor_mismatch" && !req.operations.is_empty() => {
                // A relayed author may have been revoked. Learn the new signed roster
                // even when this batch was rejected and do not acknowledge the upload.
                rejected = Some(e);
                req.operations.clear();
                current(state, &connection, &peer)?;
                exchange(&connection, &peer.group_id, &req,Some(&state.device_key)).await?
            }
            result => result?,
        };
        current(state, &connection, &peer)?;
        if !peer.is_admin && req.archive.is_some() && verify_archive_page(&req, &reply, &peer.group_id, admin)
            .is_err_and(|error| error.code == "nas_archive_checkpoint_behind")
        {
            let base = {
                let _gate = state.collaboration_gate.lock().await;
                let local = current(state, &connection, &peer)?;
                crate::collaboration::peer_base(state, &local)?.ok_or_else(invalid)?
            };
            if !verify_baseline(&base, &peer.group_id, admin) || snapshot_version(&base) != req.version {
                return Err(invalid());
            }
            let mut base = base;
            let proof = base.as_object_mut().and_then(|object| object.remove("peerProof")).ok_or_else(invalid)?;
            req.base = Some(serde_json::to_string(&base).map_err(|_| invalid())?);
            req.proof = Some(serde_json::from_value(proof).map_err(|_| invalid())?);
            reply = exchange(&connection, &peer.group_id, &req,Some(&state.device_key)).await?;
            current(state, &connection, &peer)?;
        }
        let stored = verified_stored(&mut reply, &req)?;
        let mut archive = if req.archive.is_some() {
            Some(verify_archive_page(&req, &reply, &peer.group_id, admin)?)
        } else {
            if !peer.is_admin {
            complete_pages(&connection, &peer.group_id, &req, &mut reply, &stored).await?;
            }
            None
        };
        if !peer.is_admin && let Some(page) = archive.as_ref() {
            let context_changed = req.archive.as_ref()
                .is_some_and(|cursor| cursor.context != page.context);
            let needs_reconcile = {
                let _gate = state.collaboration_gate.lock().await;
                let queue: Queue = read(&state.store, &peer.group_id, STORE)?;
                queue.rejected.iter().any(|key| {
                    queue.pending.contains_key(key) && !queue.rejected_inactive.contains(key)
                })
            };
            // Archive pages omit keys listed in `known`. A context change or a
            // conflict reconciliation needs the complete active order, so replay
            // once with an empty known set instead of treating known edits as gone.
            if (context_changed && !req.known.is_empty()) || needs_reconcile {
                let mut fetch = req.clone();
                fetch.operations.clear();
                fetch.known.clear();
                fetch.archive = Some(ArchiveCursor::default());
                reply = exchange(&connection, &peer.group_id, &fetch, Some(&state.device_key)).await?;
                current(state, &connection, &peer)?;
                archive = Some(verify_archive_page(&fetch, &reply, &peer.group_id, admin)?);
            }
        }
        let roster: tm_workgroup::Roster =
            serde_json::from_str(&reply.roster).map_err(|_| invalid())?;
        let admin = roster.admin;
        state
            .workgroup
            .receive_sync_roster(tm_workgroup::SignedRoster {
                roster,
                signature: reply.roster_signature.clone(),
            })
            .await
            .map_err(IpcError::from)?;
        let mut advanced = false;
        let mut more_archive = false;
        let pending = if peer.is_admin {
            if reply.base.is_some() {
                return Err(failure("NAS 上已有更新的管理员快照，请核查本机版本"));
            }
            if pass == 0 {
                let operations = reply.operations.take().unwrap_or_default();
                let mut applied = Vec::new();
                for op in operations {
                    let local = current(state, &connection, &peer)?;
                    op.verify(&local)?;
                    let key = op.operation.key();
                    let request = ContentRequest::ApplyOperation {
                        operation: serde_json::to_value(op).map_err(|_| invalid())?,
                    };
                    // The ordinary authoritative transaction checks roles, data conflicts,
                    // operation digest and existing receipts under the revocation gate.
                    if let Ok(snapshot) =
                        group_content::request_for_group::<Value>(state, &peer.group_id, request)
                            .await
                    {
                        advanced |= snapshot_version(&snapshot) > req.version;
                        // 只确认真正应用成功的操作。失败的操作保留在 NAS 待重试，
                        // 否则会被当作已确认而永不回执、永不重传。
                        applied.push(key);
                    }
                }
                if !applied.is_empty() {
                    state.nas.advance_page(&connection, applied);
                }
            }
            None
        } else {
            let _gate = state.collaboration_gate.lock().await;
            let local = current(state, &connection, &peer)?;
            let delta = match archive {
                Some(page) => match read_archive_page(&state.store, &local, &req, &mut reply, page)? {
                    ArchiveRead::Staged => {
                        state.nas.workspace_edited();
                        return Ok(());
                    }
                    ArchiveRead::Ready(delta) => {
                        more_archive = delta.more;
                        Some(delta)
                    }
                },
                None => None,
            };
            let cleanup_stage = delta.as_ref().is_some_and(|delta| delta.reset && !delta.more);
            let pending = merge(state, &local, admin, &mut reply, &req.operations, &stored, delta)?;
            if cleanup_stage {
                let stage: ArchiveStage = read(&state.store, &peer.group_id, ARCHIVE_STAGE)?;
                if stage.pages != 0 {
                    discard_archive_stage(&state.store, &peer.group_id, stage.pages)?;
                }
            }
            Some(pending)
        };
        if let Some(e) = rejected {
            return Err(e);
        }
        state.nas.sync_done(
            &connection,
            stored,
            peer.is_admin.then_some(req.version),
            state.clock.now_ms(),
            pending.as_ref(),
        );
        if more_archive {
            state.nas.workspace_edited();
        }
        if !advanced {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(peer: &ContentPeer, author: &DeviceKey) -> SignedOperation {
        let operation = Operation {
            group: peer.group_id.clone(),
            author: author.device_id(),
            actor: None,
            id: ProjectId::new().to_string(),
            at: "2026-12-13T00:00:00Z".into(),
            action: "save_project".into(),
            payload: json!({}),
            changes: json!([]),
        };
        let signature = author.sign(&operation.bytes().unwrap()).to_vec();
        SignedOperation { operation, signature }
    }

    #[test]
    fn upload_prefers_local_work_and_respects_beta1_limits() {
        let local = DeviceKey::generate();
        let remote = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: "test-team".into(),
            device_id: local.device_id(),
            is_admin: false,
            active_devices: vec![local.device_id(), remote.device_id()],
        };
        let local_packet = packet(&peer, &local);
        let local_key = local_packet.operation.key();
        let pending = std::iter::once(local_packet)
            .chain((0..MAX_PENDING_PER_SOURCE).map(|_| packet(&peer, &remote)))
            .map(|item| (item.operation.key(), item))
            .collect();
        let batch = operations_to_upload(&peer, &pending, |_| true);
        assert_eq!(batch.len(), MAX_PENDING_PER_EXCHANGE);
        assert_eq!(batch[0].operation.key(), local_key);
        let receipts: BTreeSet<_> = batch.iter().map(|item| item.operation.key()).collect();
        let delta = operations_to_upload(&peer, &pending, |key| !receipts.contains(key));
        assert_eq!(delta.len(), 1);
        assert_eq!(delta[0].operation.author, remote.device_id());
    }

    #[test]
    fn a_receipt_applies_only_to_a_unique_operation_in_this_request() {
        let key = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: "test-team".into(),
            device_id: key.device_id(),
            is_admin: false,
            active_devices: vec![key.device_id()],
        };
        let sent = packet(&peer, &key);
        let id = sent.operation.key();
        let request = Exchange {
            device: key.device_id(),
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: vec![sent],
            known: vec![],
            unpublished: BTreeSet::new(),
            version: (1, 0),
            archive: None,
        };
        let mut request = request;
        let mut queue = Queue::default();
        queue.pending.insert(id.clone(), request.operations[0].clone());
        request.set_known(&queue);
        assert_eq!(request.known, vec![id.clone()]);
        assert!(request.confirmed_keys(&[]).is_empty());
        assert!(request.confirmed_keys(std::slice::from_ref(&id)).contains(&id));
        let mut response = Answer {
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: None,
            stored: Some(vec![id.clone()]),
            journal: None,
            archive: None,
        };
        assert_eq!(verified_stored(&mut response, &request).unwrap(), vec![id.clone()]);
        response.stored = Some(vec![String::from("not-sent")]);
        assert!(verified_stored(&mut response, &request).is_err());
        response.stored = Some(vec![id.clone(), id]);
        assert!(verified_stored(&mut response, &request).is_err());
    }

    #[test]
    fn archive_proof_is_bound_to_group_checkpoint_order_and_operation_bytes() {
        let admin = DeviceKey::generate();
        let archive = DeviceKey::generate();
        let actor = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: ProjectId::new().to_string(),
            device_id: actor.device_id(),
            is_admin: false,
            active_devices: vec![actor.device_id(), admin.device_id()],
        };
        let packet = packet(&peer, &actor);
        let key = packet.operation.key();
        let roster = "signed-roster";
        let base = r#"{"revision":3,"peerReceiptHead":1}"#;
        let context = format!("{:x}", Sha256::digest(format!("{roster}\0{base}")));
        let page = format!("{}\n", json!({
            "group": peer.group_id, "context": context, "version":[3,1],
            "after": 0, "until": 1, "complete": true,
            "items": [{"key": key, "digest": format!("{:x}", Sha256::digest(packet.operation.bytes().unwrap())), "sequence": 1}],
        }));
        let permit_message = format!("{ARCHIVE_PERMIT_DOMAIN}{}\0{}", peer.group_id, archive.device_id());
        let message = format!("{ARCHIVE_PAGE_DOMAIN}{page}");
        let mut reply = Answer {
            roster: roster.into(),
            roster_signature: vec![],
            base: Some(base.into()),
            proof: None,
            operations: Some(vec![packet]),
            stored: None,
            journal: Some(vec![key]),
            archive: Some(ArchiveProof {
                permit: ArchivePermit {
                    group: peer.group_id.clone(),
                    signer: archive.device_id(),
                    signature: admin.sign(permit_message.as_bytes()).to_vec(),
                },
                page,
                signature: archive.sign(message.as_bytes()).to_vec(),
            }),
        };
        let mut request = Exchange {
            device: peer.device_id,
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: vec![],
            known: vec![],
            unpublished: BTreeSet::new(),
            version: (2, 0),
            archive: Some(ArchiveCursor::default()),
        };
        assert!(verify_archive_page(&request, &reply, &peer.group_id, admin.device_id()).is_ok());
        request.version = (4, 0);
        assert_eq!(verify_archive_page(&request, &reply, &peer.group_id, admin.device_id())
            .err().unwrap().code, "nas_archive_checkpoint_behind");
        request.version = (2, 0);
        assert!(verify_archive_page(&request, &reply, "another-group", admin.device_id()).is_err());
        assert!(verify_archive_page(&request, &reply, &peer.group_id, actor.device_id()).is_err());
        reply.operations.as_mut().unwrap()[0].operation.action = "delete_project".into();
        assert!(verify_archive_page(&request, &reply, &peer.group_id, admin.device_id()).is_err());
    }

    #[test]
    fn new_archive_context_stages_a_page_and_resumes_after_reopening_sqlite() {
        let device = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: ProjectId::new().to_string(),
            device_id: device.device_id(),
            is_admin: false,
            active_devices: vec![device.device_id()],
        };
        let make_page = |sequence, complete| {
            let packet = packet(&peer, &device);
            let key = packet.operation.key();
            let item = ArchiveItem {
                key: key.clone(),
                digest: format!("{:x}", Sha256::digest(packet.operation.bytes().unwrap())),
                sequence,
            };
            let reply = Answer {
                roster: String::new(),
                roster_signature: vec![],
                base: None,
                proof: None,
                operations: Some(vec![packet]),
                stored: None,
                journal: Some(vec![key]),
                archive: None,
            };
            let page = ArchivePage {
                group: peer.group_id.clone(),
                context: "isolated-context".into(),
                after: sequence - 1,
                until: 2,
                complete,
                items: vec![item],
                version: (1, 0),
            };
            (reply, page)
        };
        let mut request = Exchange {
            device: device.device_id(),
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: vec![],
            known: vec![],
            unpublished: BTreeSet::new(),
            version: (1, 0),
            archive: Some(ArchiveCursor::default()),
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("isolated-archive.db");
        let store = SqliteStore::open(&path).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        let (mut first, page) = make_page(1, false);
        let first_key = first.journal.as_ref().unwrap()[0].clone();
        assert!(matches!(
            read_archive_page(&store, &peer, &request, &mut first, page).unwrap(),
            ArchiveRead::Staged
        ));
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        let stage: ArchiveStage = read(&store, &peer.group_id, ARCHIVE_STAGE).unwrap();
        assert_eq!(stage.cursor.after, 1);
        assert_eq!(stage.cursor.until, 2);
        let still_unpublished: Queue = read(&store, &peer.group_id, STORE).unwrap();
        assert!(still_unpublished.nas_archive.is_none());
        request.archive = Some(stage.cursor);
        let (mut second, page) = make_page(2, true);
        let second_key = second.journal.as_ref().unwrap()[0].clone();
        let ArchiveRead::Ready(delta) = read_archive_page(&store, &peer, &request, &mut second, page).unwrap() else {
            panic!("expected the recovered archive stage to be complete");
        };
        assert!(delta.reset);
        assert!(!delta.more);
        assert_eq!(delta.cursor.after, 2);
        assert_eq!(second.journal.unwrap(), vec![first_key, second_key]);
    }

    #[test]
    fn full_archive_replay_rebuilds_order_without_a_context_change() {
        let device = DeviceKey::generate();
        let peer = ContentPeer {
            group_id: ProjectId::new().to_string(),
            device_id: device.device_id(),
            is_admin: false,
            active_devices: vec![device.device_id()],
        };
        let packet = packet(&peer, &device);
        let key = packet.operation.key();
        let digest = format!("{:x}", Sha256::digest(packet.operation.bytes().unwrap()));
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteStore::open(&dir.path().join("replay.db")).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        let cursor = ArchiveCursor {
            context: "current".into(),
            after: 5,
            previous: "previous".into(),
            until: 0,
        };
        let queue = Queue {
            nas_archive: Some(cursor.clone()),
            ..Queue::default()
        };
        write(&store, &peer.group_id, STORE, &queue).unwrap();
        let mut reply = Answer {
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: Some(vec![packet]),
            stored: None,
            journal: Some(vec![key.clone()]),
            archive: None,
        };
        let page = ArchivePage {
            group: peer.group_id.clone(),
            context: "current".into(),
            after: 0,
            until: 1,
            complete: true,
            items: vec![ArchiveItem { key: key.clone(), digest, sequence: 1 }],
            version: (1, 0),
        };
        let request = Exchange {
            device: peer.device_id,
            roster: String::new(),
            roster_signature: vec![],
            base: None,
            proof: None,
            operations: vec![],
            known: vec![],
            unpublished: BTreeSet::new(),
            version: (1, 0),
            archive: Some(cursor),
        };
        let ArchiveRead::Ready(delta) = read_archive_page(&store, &peer, &request, &mut reply, page).unwrap() else {
            panic!("complete full replay must be ready");
        };
        assert!(delta.reset);
        assert_eq!(delta.cursor.after, 1);
        assert_eq!(reply.journal.unwrap(), vec![key]);
    }
}

// Explicitly invoked against a freshly verified, private administrator backup.
// No P2P listener and no mutations to the source database.
#[cfg(all(test, windows))]
#[tokio::test]
#[ignore = "requires an authorized signed workspace, CA and credentials on stdin"]
async fn verify_admin_nas_snapshot() {
    use std::{env, fs, path::PathBuf};
    use tm_identity::store::{KeyringKeyProvider, SecretKeyProvider};
    let root = PathBuf::from(env::var_os("TM_ADMIN_CHECK_DIR").unwrap());
    let temp = tempfile::tempdir_in(&root).unwrap();
    let path = temp.path().join("teammanager.db");
    fs::copy(root.join("installed.db"), &path).unwrap();
    let provider = KeyringKeyProvider::team_manager_default();
    let key = provider.load().unwrap().expect("existing administrator identity");
    let state = AppState::bootstrap_with_provider(&path, &provider).unwrap();
    let peer = state.workgroup.local_content_peer().unwrap();
    assert!(peer.is_admin && peer.device_id == key.device_id());
    let ca = fs::read(root.join("ca.crt")).unwrap();
    let url = env::var("TM_ADMIN_CHECK_URL").unwrap();
    assert!(url.starts_with("https://"));
    let mut input = zeroize::Zeroizing::new(String::new());
    std::io::stdin().read_line(&mut input).unwrap();
    assert!(input.trim().len() >= 32);
    state.nas.configure_sync_test(url, peer.group_id.clone(),
        env::var("TM_ADMIN_CHECK_USER").unwrap(), input.trim().into(), &ca).unwrap();
    let mut request = prepare(&state,&peer).await.unwrap();
    let original = request.base.clone().expect("signed baseline");
    let proof = request.proof.clone().unwrap();
    let revision = request.version.0;
    assert_eq!(revision.to_string(),env::var("TM_ADMIN_REVISION").unwrap());
    eprintln!("{} authorized administrator ready, revision {}, signed bytes {}",env!("CARGO_PKG_VERSION"),revision,original.len());
    assert!(request.operations.is_empty());
    let conn = state.nas.update_connection(&state).await.unwrap().unwrap();
    if env::var("TM_ADMIN_MODE").unwrap()=="publish" {
        exchange(&conn, &peer.group_id, &request,None).await.expect("publish signed snapshot");
    }
    let roster=std::mem::take(&mut request.roster);
    let signature=std::mem::take(&mut request.roster_signature);
    request.version=(0,0);
    request.base=None;
    request.proof=None;
    let reply = exchange(&conn, &peer.group_id, &request,None).await.expect("read back signed snapshot");
    assert!(reply.base.as_ref() == Some(&original) && reply.proof.as_ref() == Some(&proof));
    assert!(reply.roster == roster && reply.roster_signature == signature);
    eprintln!("MATCH revision={revision} roster=true proof=true SHA256={:x}",Sha256::digest(original.as_bytes()));
    if env::var("TM_ADMIN_MODE").unwrap()=="enroll" {
        state.nas.enroll_verified_admin(&ca, &env::var("TM_DIRECT_PUBLIC").unwrap(),
            &env::var("TM_DIRECT_ENDPOINTS").unwrap()).unwrap();
    }
}
