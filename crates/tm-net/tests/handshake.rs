//! 双节点、单进程、真实 QUIC/TLS 握手集成测试。
//!
//! 两个 `Node` 各持一个真实的 iroh `Endpoint`，通过回环地址用显式
//! `TransportAddr::Ip` 直连。**不使用 mDNS**：在 CI 与受限网络中它不可靠，
//! 而本测试要验证的是握手与授权逻辑本身，不是地址发现。
//!
//! 这些测试之所以能证明「真的走了 TLS」，而不是被模拟：`dialing_wrong_device_id_is_rejected`
//! 只有在 iroh 真正完成了对对端公钥的 TLS 认证时才会失败——若连接是伪造的，
//! 它不会因为「声明的设备 id 与实际公钥不符」而断开。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use iroh::TransportAddr;
use iroh::endpoint::{ConnectionError, Endpoint, RelayMode, presets};
use tm_core::authz::{AuthorizationPolicy, AuthzDecision, member_binding_matches};
use tm_core::device::DeviceId;
use tm_core::ids::MemberId;
use tm_identity::device_key::DeviceKey;
use tm_identity::hello::Hello;
use tm_identity::store::{MemoryKeyProvider, SecretKeyProvider};
use tm_net::endpoint::{
    RelayPolicy, device_id_from_endpoint_id, endpoint_id_from_device_id, transport_secret_key,
};
use tm_net::protocol::{
    ALPN, CLOSE_HANDSHAKE_TIMEOUT, FrameKind, MAX_FRAME_BYTES, PROTOCOL_VERSION, decode_frame,
    encode_frame,
};
use tm_net::{NetError, Node};

/// 测试用授权策略：把「设备信任」与「成员绑定」两张表分开表达，
/// 以便单独考察其中一项失败时的行为（与 `RepositoryAuthz` 的语义一致）。
struct TestPolicy {
    /// (设备, 信任决策, 本地登记的成员归属)
    entries: Vec<(DeviceId, AuthzDecision, Option<MemberId>)>,
}

impl TestPolicy {
    fn new(entries: Vec<(DeviceId, AuthzDecision, Option<MemberId>)>) -> Self {
        Self { entries }
    }
}

impl AuthorizationPolicy for TestPolicy {
    fn check_device(&self, device: DeviceId) -> AuthzDecision {
        self.entries
            .iter()
            .find(|(d, _, _)| *d == device)
            .map(|(_, a, _)| *a)
            .unwrap_or(AuthzDecision::UnknownDevice)
    }

    fn check_member_binding(&self, device: DeviceId, claimed: MemberId) -> bool {
        self.entries
            .iter()
            .find(|(d, _, _)| *d == device)
            .map(|(_, _, registered)| member_binding_matches(*registered, claimed))
            .unwrap_or(false)
    }
}

fn key() -> Arc<DeviceKey> {
    Arc::new(MemoryKeyProvider::new().load_or_create().unwrap())
}

struct Pair {
    a: Node,
    b: Node,
    a_id: DeviceId,
    b_id: DeviceId,
    member_b: MemberId,
}

/// 起一对节点：B 总是完全信任 A；A 对 B 的策略由 `policy_for_a` 决定。
///
/// 让 A 侧成为「被考察的策略」是刻意的：只有主动方的 `connect_to` 会把拒绝
/// 作为错误返回给调用方，因此信任/绑定被拒的场景必须由 A 判定，测试才能
/// 稳定断言到具体的拒绝原因（Pending/Unknown/Revoked/绑定不符）。
async fn pair<F>(policy_for_a: F) -> Pair
where
    F: FnOnce(DeviceId, MemberId) -> TestPolicy,
{
    let ka = key();
    let kb = key();
    let a_id = ka.device_id();
    let b_id = kb.device_id();
    let member_a = MemberId::new();
    let member_b = MemberId::new();

    let b = Node::start(
        Arc::new(TestPolicy::new(vec![(
            a_id,
            AuthzDecision::Allow,
            Some(member_a),
        )])),
        kb,
        "B".into(),
        member_b,
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    let a_policy = policy_for_a(b_id, member_b);
    let a = Node::start(
        Arc::new(a_policy),
        ka,
        "A".into(),
        member_a,
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    Pair {
        a,
        b,
        a_id,
        b_id,
        member_b,
    }
}

fn trusted_a_about_b(b: DeviceId, mb: MemberId) -> TestPolicy {
    TestPolicy::new(vec![(b, AuthzDecision::Allow, Some(mb))])
}

#[tokio::test]
async fn live_connections_are_visible_on_both_nodes_and_disappear_after_disconnect() {
    let pair = pair(trusted_a_about_b).await;
    let addr = pair.b.direct_addrs().await.unwrap()[0];
    let session = pair.a.connect_to(pair.b_id, vec![addr]).await.unwrap();
    // Incoming bookkeeping follows successful authentication; allow its task to run.
    let deadline = Instant::now() + Duration::from_secs(2);
    while pair.b.connected_peers().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(pair.a.connected_peers(), vec![(pair.b_id, pair.member_b)]);
    assert_eq!(pair.b.connected_peers().len(), 1);
    pair.b.disconnect_peer(pair.a_id);
    while !pair.a.connected_peers().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(pair.a.connected_peers().is_empty());
    assert!(pair.b.connected_peers().is_empty());
    session.close().await;
    pair.a.shutdown().await;
    pair.b.shutdown().await;
}

#[tokio::test]
async fn simultaneous_bidirectional_dial_keeps_a_live_path() {
    let pair = pair(trusted_a_about_b).await;
    let a_addr = pair.a.direct_addrs().await.unwrap()[0];
    let b_addr = pair.b.direct_addrs().await.unwrap()[0];
    let (a, b) = tokio::join!(
        pair.a.connect_to(pair.b_id, vec![b_addr]),
        pair.b.connect_to(pair.a_id, vec![a_addr])
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(pair.a.connected_peers().len(), 1);
    assert_eq!(pair.b.connected_peers().len(), 1);
    pair.a.disconnect_peer(pair.b_id);
    let deadline = Instant::now() + Duration::from_secs(2);
    while !pair.b.connected_peers().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(pair.a.connected_peers().is_empty());
    assert!(pair.b.connected_peers().is_empty());
    a.close().await;
    b.close().await;
    pair.a.shutdown().await;
    pair.b.shutdown().await;
}

/// `pair` 的镜像：让**响应方 B** 成为被考察的策略。
///
/// 用于「对端拒绝了本机」的方向——此时只有主动方 A 的 `connect_to` 会把失败
/// 返回给调用方，而 A 拿不到 B 的 `AuthzDecision`，只能从 B 关闭连接时携带的
/// 原因码还原错误类型。B 的登记表以 (A 的设备, A 声明的成员) 为输入构造。
async fn pair_b_rejects<F>(policy_for_b: F) -> Pair
where
    F: FnOnce(DeviceId, MemberId) -> TestPolicy,
{
    let ka = key();
    let kb = key();
    let a_id = ka.device_id();
    let b_id = kb.device_id();
    let member_a = MemberId::new();
    let member_b = MemberId::new();

    let b = Node::start(
        Arc::new(policy_for_b(a_id, member_a)),
        kb,
        "B".into(),
        member_b,
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    // A 完全信任 B，确保失败只会来自 B 的拒绝。
    let a = Node::start(
        Arc::new(TestPolicy::new(vec![(
            b_id,
            AuthzDecision::Allow,
            Some(member_b),
        )])),
        ka,
        "A".into(),
        member_a,
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    Pair {
        a,
        b,
        a_id,
        b_id,
        member_b,
    }
}

/// 把节点报告的监听地址映射到回环地址：本测试只关心握手逻辑，
/// 不想依赖运行机器上恰好有哪块网卡。端口沿用真实监听的 IPv4 端口。
fn loopback(addrs: &[SocketAddr]) -> Vec<SocketAddr> {
    let port = addrs
        .iter()
        .find(|a| a.is_ipv4())
        .unwrap_or(&addrs[0])
        .port();
    vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)]
}

async fn addrs_of(node: &Node) -> Vec<SocketAddr> {
    loopback(&node.direct_addrs().await.unwrap())
}

/// 轮询等待响应端记录到对端，避免与接受循环的竞态。
async fn wait_for_peer(node: &Node, expected: DeviceId) -> bool {
    for _ in 0..100 {
        if node.last_seen_peer() == Some(expected) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn trusted_and_bound_peer_completes_handshake() {
    let p = pair(trusted_a_about_b).await;
    let addrs = addrs_of(&p.b).await;

    let session =
        p.a.connect_to(p.b_id, addrs)
            .await
            .expect("已授权且成员绑定正确的对端应完成握手");

    assert_eq!(session.peer_device_id, p.b_id);
    assert_eq!(session.claimed_member_id, p.member_b);
    assert!(
        wait_for_peer(&p.b, p.a_id).await,
        "响应端应记录到来自 A 的成功握手"
    );

    session.close().await;
    p.a.shutdown().await;
    p.b.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pending_peer_is_rejected() {
    let p =
        pair(|b, mb| TestPolicy::new(vec![(b, AuthzDecision::PendingApproval, Some(mb))])).await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::PeerUnauthorized { .. }),
        "待批准设备必须被拒绝，实际：{err:?}"
    );
    assert!(
        err.user_message().contains("拒绝"),
        "提示需说明被拒绝，实际：{}",
        err.user_message()
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_device_is_rejected() {
    // A 的登记表里根本没有 B。
    let p = pair(|_b, _mb| TestPolicy::new(vec![])).await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::PeerUnauthorized { .. }),
        "未登记设备必须被拒绝，实际：{err:?}"
    );
    assert!(
        err.user_message().contains("未经登记"),
        "提示需指向「先登记设备」，实际：{}",
        err.user_message()
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn revoked_device_is_rejected() {
    let p = pair(|b, mb| TestPolicy::new(vec![(b, AuthzDecision::Revoked, Some(mb))])).await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::PeerUnauthorized { .. }),
        "吊销设备必须被拒绝，实际：{err:?}"
    );
    assert!(
        err.user_message().contains("吊销"),
        "提示需说明「吊销」，实际：{}",
        err.user_message()
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 修订 7 / 修订 11 的核心路径：设备本身已授权（check_device 通过），
/// 但本地没有它的成员绑定，对端自述的归属无从核对，必须拒绝。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn authorized_but_unbound_device_is_rejected() {
    // check_device → Allow，但 registered member 为 None。
    let p = pair(|b, _mb| TestPolicy::new(vec![(b, AuthzDecision::Allow, None)])).await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::MemberBindingMismatch { .. }),
        "已授权但未绑定成员的对端必须被拒绝，实际：{err:?}"
    );
    assert!(
        err.user_message().contains("绑定"),
        "提示必须指向绑定入口，实际：{}",
        err.user_message()
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn claimed_member_disagreeing_with_registry_is_rejected() {
    // 本地登记为「另一个成员」，与对端声明的成员不一致。
    let p = pair(|b, _mb| TestPolicy::new(vec![(b, AuthzDecision::Allow, Some(MemberId::new()))]))
        .await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::MemberBindingMismatch { .. }),
        "成员声明与本地登记不符必须被拒绝，实际：{err:?}"
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 修订 15 的核心场景：**对端**以「待批准」拒绝本机。
/// 登记完对端、尚未在对端授权就点「连接」——用户最先遇到的正是这个失败。
/// 主动方必须还原出 `PeerUnauthorized`，而不是笼统的握手失败。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn responder_rejecting_pending_is_reported_as_peer_unauthorized() {
    let p = pair_b_rejects(|a, ma| {
        TestPolicy::new(vec![(a, AuthzDecision::PendingApproval, Some(ma))])
    })
    .await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::PeerUnauthorized { .. }),
        "对端以 Pending 拒绝时应还原为 PeerUnauthorized，实际：{err:?}（提示：{}）",
        err.user_message()
    );
    let msg = err.user_message();
    assert!(
        msg.contains("对端"),
        "提示应说明是「对端」拒绝，实际：{msg}"
    );
    assert!(
        msg.contains("授权"),
        "提示应指向对端的授权状态，实际：{msg}"
    );
    assert!(!err.is_retryable(), "对端拒绝是配置问题，重试无意义");

    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 「对端以成员绑定不符拒绝本机」也必须被还原成具体错误，而非笼统握手失败。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn responder_rejecting_member_binding_is_reported() {
    let p = pair_b_rejects(|a, _ma| TestPolicy::new(vec![(a, AuthzDecision::Allow, None)])).await;
    let addrs = addrs_of(&p.b).await;

    let err = p.a.connect_to(p.b_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::MemberBindingMismatch { .. }),
        "对端以成员绑定不符拒绝时应还原为 MemberBindingMismatch，实际：{err:?}（提示：{}）",
        err.user_message()
    );
    let msg = err.user_message();
    assert!(
        msg.contains("对端"),
        "提示应说明是「对端」拒绝，实际：{msg}"
    );
    assert!(msg.contains("绑定"), "提示应指向成员绑定，实际：{msg}");

    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 修订 15：只完成 QUIC 握手、从不发送 Hello 的对端，必须在超时后被拆除。
///
/// 用较短的可配置超时（`start_with_timeout`）避免测试等待默认的 10 秒；
/// 断言用时与超时量级相当，证明确实是「按时拆除」而非别的原因断开。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn silent_peer_is_dropped_after_handshake_timeout() {
    let timeout = Duration::from_millis(400);

    let b = Node::start_with_timeout(
        Arc::new(TestPolicy::new(vec![])),
        key(),
        "B".into(),
        MemberId::new(),
        RelayPolicy::Disabled,
        timeout,
    )
    .await
    .unwrap();
    let addrs = addrs_of(&b).await;

    // 原始客户端：完成 QUIC 握手、开一条双向流，但一个字节都不发。
    let client_key = Arc::new(DeviceKey::generate());
    let ep = Endpoint::builder(presets::Minimal)
        .secret_key(transport_secret_key(&client_key))
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let target = endpoint_id_from_device_id(b.device_id()).unwrap();
    let addr = iroh::EndpointAddr::from_parts(target, addrs.into_iter().map(TransportAddr::Ip));
    let conn = ep.connect(addr, ALPN).await.unwrap();
    let (_send, _recv) = conn.open_bi().await.unwrap();

    let start = Instant::now();
    let closed = tokio::time::timeout(Duration::from_secs(5), conn.closed())
        .await
        .expect("对端应在握手超时后主动关闭连接");
    let elapsed = start.elapsed();

    assert!(
        matches!(
            closed,
            ConnectionError::ApplicationClosed(ref ac)
                if ac.error_code.into_inner() == u64::from(CLOSE_HANDSHAKE_TIMEOUT)
        ),
        "应以专用超时关闭码断开，实际：{closed:?}"
    );
    assert!(
        elapsed >= timeout / 2,
        "不应在超时前就断开，实际用时：{elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "应在超时后不久就断开，实际用时：{elapsed:?}"
    );

    ep.close().await;
    b.shutdown().await;
}

/// 成功的握手不受「关闭原因检查」影响：正常路径根本不会走到映射逻辑。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn successful_handshake_is_unaffected_by_close_reason_inspection() {
    let p = pair(trusted_a_about_b).await;
    let addrs = addrs_of(&p.b).await;

    let session =
        p.a.connect_to(p.b_id, addrs)
            .await
            .expect("正常握手不应被关闭原因检查影响");
    assert_eq!(session.peer_device_id, p.b_id);
    assert_eq!(session.claimed_member_id, p.member_b);
    assert!(wait_for_peer(&p.b, p.a_id).await);

    session.close().await;
    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 拨号时声称的设备标识与实际对端不符。iroh 的 QUIC/TLS 握手会因公钥不符
/// 而失败——这正是「传输层身份绑定」的体现。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dialing_wrong_device_id_is_rejected() {
    let p = pair(trusted_a_about_b).await;
    let addrs = addrs_of(&p.b).await;

    let wrong = DeviceId::from_bytes([9u8; 32]);
    let err = p.a.connect_to(wrong, addrs).await.unwrap_err();
    assert!(
        matches!(
            err,
            NetError::PeerUnreachable { .. }
                | NetError::IdentityMismatch { .. }
                | NetError::HandshakeFailed(_)
        ),
        "声称的设备标识与实际不符必须失败，实际：{err:?}"
    );

    p.a.shutdown().await;
    p.b.shutdown().await;
}

/// 启动一个原始 iroh Endpoint 冒充响应方，并在回发的 Hello 上做手脚。
/// 它只用于构造真实网络里 Node 自己不可能产生的畸形握手帧。
async fn spawn_raw_responder<F>(mutate: F) -> (Endpoint, DeviceId, Arc<DeviceKey>)
where
    F: Fn(Hello) -> Hello + Send + Sync + 'static,
{
    let key = Arc::new(DeviceKey::generate());
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(transport_secret_key(&key))
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    let id = device_id_from_endpoint_id(endpoint.id());

    let ep = endpoint.clone();
    let key_for_task = Arc::clone(&key);
    let mutate = Arc::new(mutate);
    let member = MemberId::new();

    tokio::spawn(async move {
        while let Some(incoming) = ep.accept().await {
            let key = Arc::clone(&key_for_task);
            let mutate = Arc::clone(&mutate);
            tokio::spawn(async move {
                let Ok(conn) = incoming.await else { return };
                // 流是惰性创建的：必须先读主动方写入的 Hello，accept_bi 才会返回。
                let Ok((mut send, mut recv)) = conn.accept_bi().await else {
                    return;
                };
                let Ok(buf) = recv.read_to_end(MAX_FRAME_BYTES).await else {
                    return;
                };
                let Ok((_kind, payload)) = decode_frame(&buf) else {
                    return;
                };
                let Ok(peer_hello) = serde_json::from_slice::<Hello>(payload) else {
                    return;
                };
                let hello = Hello::create(
                    &key,
                    member,
                    PROTOCOL_VERSION,
                    [7u8; 32],
                    Some(peer_hello.nonce),
                );
                let hello = mutate(hello);
                if let Ok(body) = serde_json::to_vec(&hello) {
                    let _ = send.write_all(&encode_frame(FrameKind::Hello, &body)).await;
                }
                let _ = send.finish();
                // 保持连接直到对端关闭，避免过早断开影响对端读取。
                let _ = conn.closed().await;
            });
        }
    });

    (endpoint, id, key)
}

/// 对端在 Hello 里声明了与传输层身份不同的设备标识。
/// `verify` 的强制绑定检查必须拦下——这是抵御「拿别人合法帧冒充」的关键。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hello_declaring_a_foreign_device_id_is_rejected() {
    let (raw, raw_id, _raw_key) = spawn_raw_responder(|mut h| {
        h.device_id = DeviceId::from_bytes([9u8; 32]);
        h
    })
    .await;

    let a = Node::start(
        Arc::new(TestPolicy::new(vec![])),
        key(),
        "A".into(),
        MemberId::new(),
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    let addrs = loopback(&raw.addr().ip_addrs().copied().collect::<Vec<_>>());
    let err = a.connect_to(raw_id, addrs).await.unwrap_err();
    assert!(
        matches!(err, NetError::HandshakeFailed(_)),
        "声明设备标识与传输身份不一致必须被 verify 拦下，实际：{err:?}"
    );

    a.shutdown().await;
    raw.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn protocol_version_mismatch_is_rejected() {
    let (raw, raw_id, _raw_key) = spawn_raw_responder(|mut h| {
        h.protocol_version = PROTOCOL_VERSION + 1;
        h
    })
    .await;

    let a = Node::start(
        Arc::new(TestPolicy::new(vec![])),
        key(),
        "A".into(),
        MemberId::new(),
        RelayPolicy::Disabled,
    )
    .await
    .unwrap();

    let addrs = loopback(&raw.addr().ip_addrs().copied().collect::<Vec<_>>());
    let err = a.connect_to(raw_id, addrs).await.unwrap_err();
    assert!(
        matches!(
            err,
            NetError::ProtocolVersionMismatch { local, remote }
                if local == PROTOCOL_VERSION && remote == PROTOCOL_VERSION + 1
        ),
        "协议版本不一致必须被拒绝，实际：{err:?}"
    );

    a.shutdown().await;
    raw.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connector_can_push_sync_frame_after_handshake() {
    let p = pair(trusted_a_about_b).await;
    let addrs = addrs_of(&p.b).await;

    let session = p.a.connect_to(p.b_id, addrs).await.unwrap();
    assert_eq!(session.peer_device_id, p.b_id);
    assert_eq!(session.claimed_member_id, p.member_b);
    assert!(wait_for_peer(&p.b, p.a_id).await);

    // 握手后仍可在连接上开新流发送应用帧。
    session
        .send_frame(FrameKind::Hello, b"payload")
        .await
        .expect("握手后的连接应能发送应用帧");

    session.close().await;
    p.a.shutdown().await;
    p.b.shutdown().await;
}
