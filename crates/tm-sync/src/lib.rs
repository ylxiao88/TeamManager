//! CRDT 同步接口。
//!
//! 第一阶段只提供接口与内存实现，用于固定边界与验证契约。
//! 第二阶段实现 `AutomergeSyncEngine` 时复用同一套契约测试。
//!
//! 设计要点：接口刻意不使用 automerge 的类型，因此第一阶段
//! 完全不依赖 automerge；实现内部自行完成 ChangeId ↔ ChangeHash 互转。

pub mod memory;

pub use memory::InMemorySyncEngine;

use serde::{Deserialize, Serialize};
use tm_core::device::DeviceId;
use tm_core::error::DomainError;

/// 同步协议版本。
pub const PROTOCOL_VERSION: u16 = 1;

/// 不透明变更标识。与 automerge 的 ChangeHash 同构（32 字节），
/// 但刻意定义为自有类型，避免 automerge 的 pre-1.0 接口泄漏到本接口。
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ChangeId(pub [u8; 32]);

impl std::fmt::Debug for ChangeId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "ChangeId({})",
            data_encoding::BASE32_NOPAD.encode(&self.0)
        )
    }
}

/// 一次同步传输的载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncEnvelope {
    pub protocol_version: u16,
    /// 发送方在构造该消息时持有的 heads。
    /// 接收方据此得知对端的真实进度，而不是用本地状态冒充。
    pub sender_heads: Vec<ChangeId>,
    pub payload: Vec<u8>,
}

/// 接收一次同步消息后的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncProgress {
    /// 本次实际应用的新变更数量。
    pub applied: usize,
    /// 本地 heads 是否因本次接收而变化。
    ///
    /// 由「应用前本地 heads」与「应用后本地 heads」是否相同判定，
    /// **不是**由 `applied` 推断：真实 CRDT 引擎可能应用了一条变更，
    /// 却因为 heads 本身未变（例如仅补齐祖先）而保持 heads 不变。
    pub local_heads_changed: bool,
    /// 发送方（对端）在构造该消息时持有的 heads，取自信封的 `sender_heads`。
    ///
    /// 这是对端的**真实**进度，不是本地状态：合并后本地 heads 通常是它的
    /// 超集，用本地状态冒充会夸大对端已有的内容。
    pub peer_heads: Vec<ChangeId>,
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("同步协议版本不匹配：本地 {local}，对端 {remote}")]
    VersionMismatch { local: u16, remote: u16 },
    #[error("同步载荷无法解析：{0}")]
    Decode(String),
    #[error("同步数据不一致：{0}")]
    Inconsistent(String),
    #[error("同步内部错误：{0}")]
    Internal(String),
}

impl From<SyncError> for DomainError {
    fn from(e: SyncError) -> Self {
        // 同步失败不是存储错误：用专门的 Sync 变体承载，保留每个 SyncError
        // 变体的原文（含 VersionMismatch 的 local/remote 数字），避免 IPC 层
        // 把协议/一致性问题渲染成「数据存储错误：…」。
        DomainError::Sync(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, SyncError>;

/// 同步引擎接口。
///
/// 实现必须是 `Send + Sync`：它会被网络层与命令层共享。
///
/// # 可靠投递义务
///
/// `generate_message` 返回 `Some` 时，**调用方有义务把该信封送达对端**：
/// 引擎在**发出**时即把其中的变更记为该对端已持有，此后不会再重复提供这批
/// 变更（下一次 `generate_message(&peer)` 可能返回 `None`）。本接口据此假定
/// 连接内**可靠、有序**投递（Automerge 同步协议亦如此假定，QUIC 在单条存活
/// 流上提供该保证）。
///
/// 若信封被丢弃（连接中断、调用方弃用、对端不可达），这批变更将不再被重新
/// 提供，**导致该对端永久单向分叉**，直到调用
/// [`reset_peer_progress`](SyncEngine::reset_peer_progress) 清除进度。
/// 因此与某个对端**新建连接时必须调用** `reset_peer_progress`。
///
/// # 契约测试复用
///
/// 第二阶段实现 `AutomergeSyncEngine` 时，必须让它通过本模块 `tests` 中以
/// `contract_*` 命名、对 `impl SyncEngine` 泛型的同一套契约测试；不得只对
/// 具体类型测试，否则「同一套契约」只是名义上的。
pub trait SyncEngine: Send + Sync {
    /// 本地当前持有的变更 heads。
    fn heads(&self) -> Result<Vec<ChangeId>>;

    /// 为指定对端生成下一条待发送消息。
    /// 返回 `None` 表示本端已无新内容可发（对端已是最新）。
    ///
    /// 取 `&mut self`：确认信息在**发送**时记录（本端一经发出某变更，
    /// 即视为已推送给该对端），因此本方法会更新每个对端的推送进度。
    ///
    /// # 返回 `Some` 即产生可靠投递义务
    ///
    /// 返回 `Some(envelope)` 后，调用方**必须**把该信封送达 `peer`：引擎已把
    /// 其中的变更记为对端已持有，**不会再重复提供**。丢弃该信封（连接中断、
    /// 调用方弃用、对端不可达）会让这批变更对该对端**永久单向分叉**。
    /// 引擎假定连接内可靠、有序投递。连接（重）建后若要重新提供未送达的
    /// 变更，必须先调用 [`reset_peer_progress`](SyncEngine::reset_peer_progress)。
    fn generate_message(&mut self, peer: &DeviceId) -> Result<Option<SyncEnvelope>>;

    /// 接收并应用对端消息。
    fn receive_message(&mut self, peer: &DeviceId, msg: SyncEnvelope) -> Result<SyncProgress>;

    /// 导出完整快照，用于新设备首次全量同步。
    fn export_snapshot(&self) -> Result<Vec<u8>>;

    /// 清除对该对端的推送进度。**必须在与某对端新建连接时调用**：
    /// 上一次连接中已发出但未被确认送达的变更，需要在新连接上重新提供。
    /// 不调用它意味着上次连接丢失的变更永远不会被重传。
    fn reset_peer_progress(&mut self, peer: &DeviceId);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tm_core::device::DeviceId;

    fn dev(b: u8) -> DeviceId {
        DeviceId::from_bytes([b; 32])
    }

    // ---------------------------------------------------------------------
    // 契约测试：泛型于 `impl SyncEngine`，参数化一个「记录本地变更」的闭包。
    //
    // 它们只使用 trait 表面（另有 `import_snapshot` 因刻意不在 trait 上而
    // 以闭包注入），因此可原样跑在第二阶段 `AutomergeSyncEngine` 或任何
    // 其它实现上，而不是只针对 `InMemorySyncEngine`。
    // ---------------------------------------------------------------------

    fn contract_new_engine_has_no_heads<E: SyncEngine>(e: &E) {
        assert!(e.heads().unwrap().is_empty());
    }

    fn contract_generate_message_none_when_peer_up_to_date<E: SyncEngine>(
        e: &mut E,
        peer: DeviceId,
        record: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record(e, b"change-1");
        // 第一次生成有内容
        assert!(e.generate_message(&peer).unwrap().is_some());
        // 对端已确认后不应再生成
        assert!(e.generate_message(&peer).unwrap().is_none());
    }

    fn contract_receiving_advances_peer_state<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record_a(a, b"c1");
        let sender_heads = a.heads().unwrap();
        let msg = a.generate_message(&dev_b).unwrap().unwrap();

        let progress = b.receive_message(&dev_a, msg).unwrap();
        assert_eq!(progress.applied, 1);
        assert!(progress.local_heads_changed);
        assert_eq!(b.heads().unwrap().len(), 1);
        assert_eq!(
            progress.peer_heads, sender_heads,
            "peer_heads 必须来自信封的 sender_heads，而不是本地状态"
        );
    }

    /// peer_heads 语义：合并后本地 heads 是对端的超集，peer_heads 不得取本地。
    fn contract_peer_heads_reflect_sender_not_local<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
        record_b: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record_a(a, b"a1");
        record_b(b, b"b1");
        let b_heads = b.heads().unwrap();

        let msg = b.generate_message(&dev_a).unwrap().unwrap();
        let progress = a.receive_message(&dev_b, msg).unwrap();

        assert_eq!(
            progress.peer_heads, b_heads,
            "peer_heads 必须等于发送方（B）的真实 heads"
        );
        let local = a.heads().unwrap();
        assert!(
            progress.peer_heads.len() < local.len(),
            "合并后本地 heads 是发送方的超集；peer_heads 不得用本地状态冒充"
        );
    }

    fn contract_applying_the_same_envelope_twice_is_idempotent<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record_a(a, b"c1");
        let msg = a.generate_message(&dev_b).unwrap().unwrap();

        b.receive_message(&dev_a, msg.clone()).unwrap();
        let second = b.receive_message(&dev_a, msg).unwrap();
        assert_eq!(second.applied, 0, "重复应用不得产生新变更");
        assert!(!second.local_heads_changed);
        assert_eq!(b.heads().unwrap().len(), 1);
    }

    fn contract_rejects_unsupported_protocol_version<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        // 用一条**本可正常解析**的载荷，确保拒绝来自版本校验而非解码失败。
        record_a(a, b"version-probe");
        let good = a.generate_message(&dev_b).unwrap().unwrap();
        let env = SyncEnvelope {
            protocol_version: 999,
            sender_heads: good.sender_heads.clone(),
            payload: good.payload.clone(),
        };
        let err = b.receive_message(&dev_a, env).unwrap_err();
        assert!(
            matches!(
                &err,
                SyncError::VersionMismatch { local, remote }
                    if *local == PROTOCOL_VERSION && *remote == 999
            ),
            "版本不匹配必须由版本校验拒绝，并带上 local/remote：{err:?}"
        );
    }

    fn contract_rejects_garbage_payload<E: SyncEngine>(b: &mut E, dev_a: DeviceId) {
        let env = SyncEnvelope {
            protocol_version: PROTOCOL_VERSION,
            sender_heads: Vec::new(),
            payload: vec![0xff, 0x00, 0x13],
        };
        assert!(
            b.receive_message(&dev_a, env).is_err(),
            "无法解析的载荷必须报错，不能静默忽略"
        );
    }

    fn contract_snapshot_roundtrips<E: SyncEngine>(
        a: &mut E,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
        import: &dyn Fn(&[u8]) -> Result<E>,
    ) {
        record_a(a, b"c1");
        record_a(a, b"c2");
        let snap = a.export_snapshot().unwrap();
        let b = import(&snap).unwrap();
        assert_eq!(b.heads().unwrap().len(), 2);
    }

    fn contract_sync_is_bidirectional_and_converges<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
        record_b: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record_a(a, b"a1");
        record_b(b, b"b1");

        // a → b
        if let Some(m) = a.generate_message(&dev_b).unwrap() {
            b.receive_message(&dev_a, m).unwrap();
        }
        // b → a
        if let Some(m) = b.generate_message(&dev_a).unwrap() {
            a.receive_message(&dev_b, m).unwrap();
        }
        // a 把剩余部分再推一次
        if let Some(m) = a.generate_message(&dev_b).unwrap() {
            b.receive_message(&dev_a, m).unwrap();
        }

        let mut ha: Vec<_> = a.heads().unwrap().into_iter().map(|c| c.0).collect();
        let mut hb: Vec<_> = b.heads().unwrap().into_iter().map(|c| c.0).collect();
        ha.sort();
        hb.sort();
        assert_eq!(ha, hb, "双向同步后两端必须收敛到相同 heads");
        assert_eq!(ha.len(), 2);
    }

    /// revision-9 不变量，直接验证：**接收**一条对端消息，绝不能把本端独有的、
    /// 尚未发出的变更标记为对端已知，否则本端变更永不外发。
    fn contract_receive_does_not_acknowledge_local_changes<E: SyncEngine>(
        a: &mut E,
        b: &mut E,
        dev_a: DeviceId,
        dev_b: DeviceId,
        record_a: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
        record_b: &mut dyn FnMut(&mut E, &[u8]) -> ChangeId,
    ) {
        record_a(a, b"a1");
        record_b(b, b"b1");

        // B 发给 A 一条消息，A 只是接收。
        let from_b = b.generate_message(&dev_a).unwrap().unwrap();
        a.receive_message(&dev_b, from_b).unwrap();

        // A 必须仍在下一轮把 a1 提供给 B。
        let offer = a.generate_message(&dev_b).unwrap();
        assert!(
            offer.is_some(),
            "接收消息不得确认本端独有变更，否则 a1 将永久不再外发"
        );
        let progress = b.receive_message(&dev_a, offer.unwrap()).unwrap();
        assert_eq!(progress.applied, 1, "B 应新收到且仅新收到 a1");
        assert_eq!(b.heads().unwrap().len(), 2, "B 最终应同时持有 a1 与 b1");
    }

    // ---------------------------------------------------------------------
    // 针对 InMemorySyncEngine 的契约测试入口。
    // ---------------------------------------------------------------------

    #[test]
    fn new_engine_has_no_heads() {
        contract_new_engine_has_no_heads(&InMemorySyncEngine::new());
    }

    #[test]
    fn generate_message_is_none_when_peer_is_up_to_date() {
        let mut e = InMemorySyncEngine::new();
        let mut record = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_generate_message_none_when_peer_up_to_date(&mut e, dev(1), &mut record);
    }

    #[test]
    fn receiving_advances_peer_state() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_receiving_advances_peer_state(&mut a, &mut b, dev(1), dev(2), &mut record_a);
    }

    #[test]
    fn peer_heads_reflect_sender_not_local() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        let mut record_b = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_peer_heads_reflect_sender_not_local(
            &mut a,
            &mut b,
            dev(1),
            dev(2),
            &mut record_a,
            &mut record_b,
        );
    }

    #[test]
    fn applying_the_same_envelope_twice_is_idempotent() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_applying_the_same_envelope_twice_is_idempotent(
            &mut a,
            &mut b,
            dev(1),
            dev(2),
            &mut record_a,
        );
    }

    #[test]
    fn rejects_unsupported_protocol_version() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_rejects_unsupported_protocol_version(
            &mut a,
            &mut b,
            dev(1),
            dev(2),
            &mut record_a,
        );
    }

    #[test]
    fn rejects_garbage_payload() {
        let mut b = InMemorySyncEngine::new();
        contract_rejects_garbage_payload(&mut b, dev(1));
    }

    #[test]
    fn snapshot_roundtrips() {
        let mut a = InMemorySyncEngine::new();
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        let import = |bytes: &[u8]| InMemorySyncEngine::import_snapshot(bytes);
        contract_snapshot_roundtrips(&mut a, &mut record_a, &import);
    }

    #[test]
    fn sync_is_bidirectional_and_converges() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        let mut record_b = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_sync_is_bidirectional_and_converges(
            &mut a,
            &mut b,
            dev(1),
            dev(2),
            &mut record_a,
            &mut record_b,
        );
    }

    #[test]
    fn receive_does_not_acknowledge_local_changes() {
        let (mut a, mut b) = (InMemorySyncEngine::new(), InMemorySyncEngine::new());
        let mut record_a = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        let mut record_b = |e: &mut InMemorySyncEngine, body: &[u8]| e.record_local_change(body);
        contract_receive_does_not_acknowledge_local_changes(
            &mut a,
            &mut b,
            dev(1),
            dev(2),
            &mut record_a,
            &mut record_b,
        );
    }

    // ---------------------------------------------------------------------
    // 具体实现专属测试（载荷格式 / 具体 API，非契约表面）。
    // ---------------------------------------------------------------------

    #[test]
    fn rejects_change_whose_id_does_not_match_its_body() {
        let mut b = InMemorySyncEngine::new();
        let payload = serde_json::to_vec(&serde_json::json!([
            { "id": vec![0u8; 32], "body": vec![1u8, 2, 3] }
        ]))
        .unwrap();
        let env = SyncEnvelope {
            protocol_version: PROTOCOL_VERSION,
            sender_heads: Vec::new(),
            payload,
        };
        let err = b.receive_message(&dev(1), env).unwrap_err();
        assert!(
            matches!(&err, SyncError::Inconsistent(_)),
            "id 与内容不匹配必须报 Inconsistent：{err:?}"
        );
        assert!(b.heads().unwrap().is_empty(), "畸形变更不得落库");
    }

    #[test]
    fn rejects_inconsistent_batch_atomically() {
        let mut src = InMemorySyncEngine::new();
        src.record_local_change(b"valid-1");
        let good = src.generate_message(&dev(9)).unwrap().unwrap();

        // 一条真实有效的变更，后接一条 id 与内容不符的变更。
        let mut batch: Vec<serde_json::Value> = serde_json::from_slice(&good.payload).unwrap();
        batch.push(serde_json::json!({ "id": vec![0u8; 32], "body": vec![9u8, 9, 9] }));
        let payload = serde_json::to_vec(&batch).unwrap();

        let mut b = InMemorySyncEngine::new();
        let env = SyncEnvelope {
            protocol_version: PROTOCOL_VERSION,
            sender_heads: good.sender_heads,
            payload,
        };
        let err = b.receive_message(&dev(1), env).unwrap_err();
        assert!(
            matches!(&err, SyncError::Inconsistent(_)),
            "[有效, 无效] 批次必须整体拒绝：{err:?}"
        );
        assert!(
            b.heads().unwrap().is_empty(),
            "整批校验失败时不得留下部分应用（原子性）"
        );
    }

    #[test]
    fn import_snapshot_rejects_id_content_mismatch() {
        // 构造一个「字段合法、但 id 与 body 不符」的快照，必须整体拒绝。
        let snap = serde_json::json!({
            "changes": [
                { "id": vec![0u8; 32], "body": vec![7u8, 7, 7] }
            ]
        });
        let bytes = serde_json::to_vec(&snap).unwrap();
        match InMemorySyncEngine::import_snapshot(&bytes) {
            Ok(_) => panic!("畸形快照必须被拒绝，不能静默接受"),
            Err(err) => assert!(
                matches!(&err, SyncError::Inconsistent(_)),
                "快照中 id 与内容不匹配必须报 Inconsistent：{err:?}"
            ),
        }
    }

    #[test]
    fn reset_peer_progress_re_offers_undelivered_changes() {
        let mut e = InMemorySyncEngine::new();
        e.record_local_change(b"a1");
        let peer = dev(7);
        let other = dev(8);

        assert!(
            e.generate_message(&peer).unwrap().is_some(),
            "首次应有内容可发"
        );
        assert!(
            e.generate_message(&peer).unwrap().is_none(),
            "发出后不重复提供"
        );
        assert!(e.generate_message(&other).unwrap().is_some());

        // 模拟与 peer 重建连接：上次已发出但可能未送达的变更必须重新提供。
        e.reset_peer_progress(&peer);
        assert!(
            e.generate_message(&peer).unwrap().is_some(),
            "重置后必须重新提供未确认送达的变更，否则该对端永久分叉"
        );
        assert!(
            e.generate_message(&other).unwrap().is_none(),
            "重置只影响指定对端，不得波及他人"
        );
    }

    #[test]
    fn sync_error_maps_to_domain_sync_variant() {
        let err = SyncError::VersionMismatch {
            local: PROTOCOL_VERSION,
            remote: 999,
        };
        let domain: DomainError = err.into();
        assert_eq!(
            domain,
            DomainError::Sync("同步协议版本不匹配：本地 1，对端 999".to_string()),
            "SyncError 必须映射到 DomainError::Sync，并保留变体原文（含 local/remote）"
        );
        assert_eq!(
            domain.to_string(),
            "同步失败：同步协议版本不匹配：本地 1，对端 999"
        );
    }

    // ---------------------------------------------------------------------
    // 第二种引擎类型：证明契约测试只依赖 trait 表面，可真正复用。
    // ---------------------------------------------------------------------

    /// 仅把调用委托给 `InMemorySyncEngine` 的薄包装；用来在编译期与运行期
    /// 证明 `contract_*` 泛型函数并非绑定于具体类型。
    struct WrapperEngine(InMemorySyncEngine);

    impl SyncEngine for WrapperEngine {
        fn heads(&self) -> Result<Vec<ChangeId>> {
            self.0.heads()
        }

        fn generate_message(&mut self, peer: &DeviceId) -> Result<Option<SyncEnvelope>> {
            self.0.generate_message(peer)
        }

        fn receive_message(&mut self, peer: &DeviceId, msg: SyncEnvelope) -> Result<SyncProgress> {
            self.0.receive_message(peer, msg)
        }

        fn export_snapshot(&self) -> Result<Vec<u8>> {
            self.0.export_snapshot()
        }

        fn reset_peer_progress(&mut self, peer: &DeviceId) {
            self.0.reset_peer_progress(peer)
        }
    }

    #[test]
    fn contract_suite_runs_against_a_second_engine_type() {
        let new = || WrapperEngine(InMemorySyncEngine::new());

        contract_new_engine_has_no_heads(&new());

        {
            let mut e = new();
            let mut record = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_generate_message_none_when_peer_up_to_date(&mut e, dev(1), &mut record);
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_receiving_advances_peer_state(&mut a, &mut b, dev(1), dev(2), &mut record_a);
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            let mut record_b = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_peer_heads_reflect_sender_not_local(
                &mut a,
                &mut b,
                dev(1),
                dev(2),
                &mut record_a,
                &mut record_b,
            );
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_applying_the_same_envelope_twice_is_idempotent(
                &mut a,
                &mut b,
                dev(1),
                dev(2),
                &mut record_a,
            );
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_rejects_unsupported_protocol_version(
                &mut a,
                &mut b,
                dev(1),
                dev(2),
                &mut record_a,
            );
        }
        {
            let mut b = new();
            contract_rejects_garbage_payload(&mut b, dev(1));
        }
        {
            let mut a = new();
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            let import =
                |bytes: &[u8]| InMemorySyncEngine::import_snapshot(bytes).map(WrapperEngine);
            contract_snapshot_roundtrips(&mut a, &mut record_a, &import);
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            let mut record_b = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_sync_is_bidirectional_and_converges(
                &mut a,
                &mut b,
                dev(1),
                dev(2),
                &mut record_a,
                &mut record_b,
            );
        }
        {
            let (mut a, mut b) = (new(), new());
            let mut record_a = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            let mut record_b = |e: &mut WrapperEngine, body: &[u8]| e.0.record_local_change(body);
            contract_receive_does_not_acknowledge_local_changes(
                &mut a,
                &mut b,
                dev(1),
                dev(2),
                &mut record_a,
                &mut record_b,
            );
        }
    }
}
