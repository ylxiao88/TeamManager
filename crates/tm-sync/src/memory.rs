//! 内存同步引擎。
//!
//! 不是玩具：它完整实现了同步契约（幂等、收敛、版本校验、载荷校验），
//! 使接口边界在第一阶段就被测试固定下来。第二阶段的
//! `AutomergeSyncEngine` 必须通过同一组契约测试。

use crate::{ChangeId, PROTOCOL_VERSION, Result, SyncEngine, SyncEnvelope, SyncProgress};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use tm_core::device::DeviceId;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Change {
    id: ChangeId,
    body: Vec<u8>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Snapshot {
    changes: Vec<Change>,
}

/// 由变更内容派生的变更标识（id）。
///
/// 这是第一阶段内存实现的**测试替身**，用来在不引入 automerge 的前提下
/// 稳定地去重与自检 `ChangeId ↔ body` 一致性；真实实现里 id 是 automerge
/// 的 `ChangeHash`。
///
/// 它**不是密码学哈希，也不构成任何安全边界**：
/// - 底层只用标准库的 `DefaultHasher`（SipHash-1-3，64 位），没有抗碰撞、
///   抗原像保证，刻意构造相同 id 是可行的；
/// - 因此出现碰撞只是本地去重语义的一处正确性问题（会把两条不同变更
///   误判为同一条），**不涉及伪造或鉴权**，也不得据此做任何安全判断；
/// - 四段各以不同的域分隔标签哈希，故 32 字节中除各段自身的 64 位外不再
///   有重复的字节副本，但这并不把它的强度提升到 256 位。
///
/// 第二阶段的 `AutomergeSyncEngine` 会改用 automerge 的真实 `ChangeHash` 取代它。
fn hash_body(body: &[u8]) -> ChangeId {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut out = [0u8; 32];
    for (chunk_index, chunk) in out.chunks_mut(8).enumerate() {
        // 每段混入不同的段序号，使各段摘要彼此独立，而非复制同一输出。
        let mut hasher = DefaultHasher::new();
        chunk_index.hash(&mut hasher);
        body.hash(&mut hasher);
        b"tm-sync-phase1-change-id".hash(&mut hasher);
        chunk.copy_from_slice(&hasher.finish().to_be_bytes());
    }
    ChangeId(out)
}

/// 校验一条变更的 id 与其内容一致，防止对端（或快照提供方）伪造 id
/// 破坏去重语义。
///
/// `receive_message` 与 `import_snapshot` 共用本函数：两条摄入变更的路径
/// 必须做同一项检查，否则畸形数据会从较宽松的那条路径混进来。
fn verify_change(change: &Change) -> Result<()> {
    if hash_body(&change.body) != change.id {
        return Err(crate::SyncError::Inconsistent(
            "变更标识与内容不匹配".to_string(),
        ));
    }
    Ok(())
}

pub struct InMemorySyncEngine {
    /// 本地持有的全部变更，按 id 去重。
    changes: BTreeMap<ChangeId, Vec<u8>>,
    /// 已视为「该对端已持有」的变更集合。
    ///
    /// 本端发出某变更时即记入（发送即视为已推送）；对端发来的变更也会记入
    /// （对端能发出它，就证明它已持有）。注意：**不会**因为只是收到一条对端
    /// 消息，就把本端独有的、尚未发出的变更记在对端名下。
    ///
    /// 由于它是「发送即确认」，与某对端（重）建连接时**必须**调用
    /// [`SyncEngine::reset_peer_progress`]：上一次连接里已发出但未送达的变更
    /// 需要重新提供，否则对该对端永久单向分叉。
    peer_acknowledged: BTreeMap<DeviceId, BTreeSet<ChangeId>>,
}

impl Default for InMemorySyncEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemorySyncEngine {
    pub fn new() -> Self {
        Self {
            changes: BTreeMap::new(),
            peer_acknowledged: BTreeMap::new(),
        }
    }

    /// 记录一条本地变更（阶段二由 `sync_op_log` 驱动）。
    pub fn record_local_change(&mut self, body: &[u8]) -> ChangeId {
        let id = hash_body(body);
        self.changes.insert(id, body.to_vec());
        id
    }

    pub fn import_snapshot(bytes: &[u8]) -> Result<Self> {
        let snap: Snapshot =
            serde_json::from_slice(bytes).map_err(|e| crate::SyncError::Decode(e.to_string()))?;
        // 先整批校验，再落库：与 `receive_message` 一样，畸形快照必须被整体
        // 拒绝，绝不能把 id 与内容不符的变更插入本地状态后继续向外传播。
        for change in &snap.changes {
            verify_change(change)?;
        }
        Ok(Self {
            changes: snap.changes.into_iter().map(|c| (c.id, c.body)).collect(),
            peer_acknowledged: BTreeMap::new(),
        })
    }
}

impl SyncEngine for InMemorySyncEngine {
    fn heads(&self) -> Result<Vec<ChangeId>> {
        Ok(self.changes.keys().copied().collect())
    }

    fn generate_message(&mut self, peer: &DeviceId) -> Result<Option<SyncEnvelope>> {
        let empty = BTreeSet::new();
        let acked = self.peer_acknowledged.get(peer).unwrap_or(&empty);
        let missing: Vec<Change> = self
            .changes
            .iter()
            .filter(|(id, _)| !acked.contains(id))
            .map(|(id, body)| Change {
                id: *id,
                body: body.clone(),
            })
            .collect();

        if missing.is_empty() {
            return Ok(None);
        }
        let payload =
            serde_json::to_vec(&missing).map_err(|e| crate::SyncError::Internal(e.to_string()))?;
        // 信封携带本端此刻持有的 heads，接收方据此得知对端真实进度。
        let sender_heads = self.heads()?;

        // 在**发送**时记录确认：本端一经把这批变更发给该对端，即视为已推送，
        // 下一轮不再重复。这正是「对端已是最新」得以成立的地方（见上面的空判）。
        // 这也意味着调用方必须把本信封送达；否则须调用 `reset_peer_progress`。
        let acknowledged = self.peer_acknowledged.entry(*peer).or_default();
        for change in &missing {
            acknowledged.insert(change.id);
        }

        Ok(Some(SyncEnvelope {
            protocol_version: PROTOCOL_VERSION,
            sender_heads,
            payload,
        }))
    }

    fn receive_message(&mut self, peer: &DeviceId, msg: SyncEnvelope) -> Result<SyncProgress> {
        if msg.protocol_version != PROTOCOL_VERSION {
            return Err(crate::SyncError::VersionMismatch {
                local: PROTOCOL_VERSION,
                remote: msg.protocol_version,
            });
        }
        // 记录应用前的本地 heads：`local_heads_changed` 必须由它判定，而不是
        // 由 `applied` 推断（真实 CRDT 引擎可能应用了变更却不改变 heads）。
        let heads_before = self.heads()?;
        let incoming: Vec<Change> = serde_json::from_slice(&msg.payload)
            .map_err(|e| crate::SyncError::Decode(e.to_string()))?;

        // 原子性：先校验**整批**再改动本地状态。否则 `[有效, 无效]` 会先插入
        // 第一条（已改动 heads）再返回 Err，留下部分应用的中间状态。
        for change in &incoming {
            verify_change(change)?;
        }

        let mut applied = 0usize;
        let mut from_peer = Vec::with_capacity(incoming.len());
        for c in incoming {
            from_peer.push(c.id);
            if let std::collections::btree_map::Entry::Vacant(slot) = self.changes.entry(c.id) {
                slot.insert(c.body);
                applied += 1;
            }
        }

        // 只记录「对端确实已持有」的变更：对端能把它发出来，就证明它本地有。
        // 绝不能顺手把本端独有的变更记在对端名下——那会让本端自己的变更
        // 永不外发，破坏收敛（这正是本实现修正前的缺陷）。
        let acknowledged = self.peer_acknowledged.entry(*peer).or_default();
        for id in from_peer {
            acknowledged.insert(id);
        }

        let heads_after = self.heads()?;
        Ok(SyncProgress {
            applied,
            local_heads_changed: heads_before != heads_after,
            // 对端真实持有的 heads 来自信封，而不是本地状态：合并后本地
            // 通常是它的超集，用本地冒充会夸大对端进度。
            peer_heads: msg.sender_heads,
        })
    }

    fn reset_peer_progress(&mut self, peer: &DeviceId) {
        // 丢弃该对端的推送进度：在新连接上重新提供此前已发出但未确认送达的变更。
        self.peer_acknowledged.remove(peer);
    }

    fn export_snapshot(&self) -> Result<Vec<u8>> {
        let snap = Snapshot {
            changes: self
                .changes
                .iter()
                .map(|(id, body)| Change {
                    id: *id,
                    body: body.clone(),
                })
                .collect(),
        };
        serde_json::to_vec(&snap).map_err(|e| crate::SyncError::Internal(e.to_string()))
    }
}
