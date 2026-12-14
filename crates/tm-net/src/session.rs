//! 连接建立编排：拨号 → 校验对端身份 → 授权检查 → Hello 握手。
//!
//! 一条连接只有在**三个**检查全部通过后才会变成 `Session`：
//! 1. `Hello::verify`：把对端声明的设备标识绑定到传输层认证出的身份（抗中间人/重放）；
//! 2. `AuthorizationPolicy::check_device`：本机登记表是否授权该设备；
//! 3. `AuthorizationPolicy::check_member_binding`：对端**声明**的成员归属是否与本地登记一致。
//!
//! 第 3 步不可省略：签名只证明对端持有其设备私钥，不证明本机同意它属于某个成员。

use crate::NetError;
use crate::endpoint::{
    RelayPolicy, bind_endpoint, device_id_from_endpoint_id, endpoint_id_from_device_id,
};
use crate::protocol::{
    ALPN, CLOSE_HANDSHAKE_TIMEOUT, CLOSE_HELLO_IDENTITY_MISMATCH, CLOSE_IDENTITY_MISMATCH,
    CLOSE_MEMBER_BINDING, CLOSE_OK, CLOSE_UNAUTHORIZED, CLOSE_UNEXPECTED_FRAME,
    CLOSE_VERSION_MISMATCH, FrameKind, MAX_FRAME_BYTES, PROTOCOL_VERSION, decode_frame,
    encode_frame,
};
use iroh::TransportAddr;
use iroh::endpoint::{
    ApplicationClose, Connection, ConnectionError, Endpoint, ReadError, ReadToEndError,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tm_core::authz::AuthorizationPolicy;
use tm_core::device::DeviceId;
use tm_core::ids::MemberId;
use tm_identity::device_key::DeviceKey;
use tm_identity::hello::Hello;

type PeerConnections = HashMap<DeviceId, Vec<(MemberId, Connection)>>;

/// 单次握手（含等待对端首帧）的最长时间。
///
/// iroh 的 5 秒 keep-alive 心跳会刷新路径空闲计时器，因此「只建连、只开流、
/// 什么都不发」的对端**不会**被 iroh 自身的空闲超时断开，握手任务可被无限期挂住
/// ——LAN 场景下这是低成本资源耗尽。本超时给双向握手各自兜底。
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// 一个已建立且通过全部校验的连接。
#[derive(Debug)]
pub struct Session {
    pub peer_device_id: DeviceId,
    /// 对端**声明**的成员归属。名字刻意不叫 `peer_member_id`：
    /// 它是一份声明，只是已经过 `check_member_binding` 与本地登记核对。
    pub claimed_member_id: MemberId,
    conn: Connection,
}

impl Session {
    pub async fn close(&self) {
        self.conn.close(CLOSE_OK.into(), b"bye");
    }

    /// 在已建立的连接上发送一个应用帧。
    pub async fn send_frame(&self, kind: FrameKind, payload: &[u8]) -> Result<(), NetError> {
        let (mut send, _recv) = self
            .conn
            .open_bi()
            .await
            .map_err(|e| NetError::Transport(format!("打开数据流失败：{e}")))?;
        send.write_all(&encode_frame(kind, payload))
            .await
            .map_err(|e| NetError::Transport(format!("发送数据失败：{e}")))?;
        send.finish()
            .map_err(|e| NetError::Transport(format!("关闭写端失败：{e}")))?;
        Ok(())
    }
}

/// 一个运行中的网络节点：持有 Endpoint、设备密钥与授权策略。
pub struct Node {
    endpoint: Endpoint,
    /// 用 `Arc` 而非 `Clone`：`DeviceKey` 刻意不实现 `Clone`，
    /// 私钥不应该在代码里被随手复制。`Arc` 让接受循环能安全共享同一份密钥。
    key: Arc<DeviceKey>,
    authz: Arc<dyn AuthorizationPolicy>,
    member_id: MemberId,
    display_name: String,
    /// 单次握手的最长等待时间（双向都适用）。默认 `HANDSHAKE_TIMEOUT`。
    handshake_timeout: Duration,
    /// 最近一次成功握手的对端，供测试与 UI 查询。
    last_peer: Arc<Mutex<Option<DeviceId>>>,
    connections: Arc<Mutex<PeerConnections>>,
}

fn random_nonce() -> Result<[u8; 32], NetError> {
    let mut n = [0u8; 32];
    getrandom::fill(&mut n).map_err(|e| NetError::Transport(format!("随机数生成失败：{e}")))?;
    Ok(n)
}

impl Node {
    pub async fn start(
        authz: Arc<dyn AuthorizationPolicy>,
        key: Arc<DeviceKey>,
        display_name: String,
        member_id: MemberId,
        relay: RelayPolicy,
    ) -> Result<Self, NetError> {
        Self::start_with_timeout(
            authz,
            key,
            display_name,
            member_id,
            relay,
            HANDSHAKE_TIMEOUT,
        )
        .await
    }

    /// 与 `start` 相同，但可指定握手超时。
    ///
    /// 生产代码用默认的 `HANDSHAKE_TIMEOUT`（对局域网足够宽松）；测试用较短的
    /// 超时验证「只建连不发数据的对端会被及时拆除」，避免测试等待 10 秒。
    pub async fn start_with_timeout(
        authz: Arc<dyn AuthorizationPolicy>,
        key: Arc<DeviceKey>,
        display_name: String,
        member_id: MemberId,
        relay: RelayPolicy,
        handshake_timeout: Duration,
    ) -> Result<Self, NetError> {
        let endpoint = bind_endpoint(&key, relay, false).await?;
        let node = Self {
            endpoint,
            key,
            authz,
            member_id,
            display_name,
            handshake_timeout,
            last_peer: Arc::new(Mutex::new(None)),
            connections: Default::default(),
        };
        node.spawn_accept_loop();
        Ok(node)
    }

    pub fn device_id(&self) -> DeviceId {
        self.key.device_id()
    }

    /// 展示名。当前仅用于本地展示，握手帧不携带它（避免额外的身份面）。
    pub fn display_name(&self) -> &str {
        &self.display_name
    }

    pub fn last_seen_peer(&self) -> Option<DeviceId> {
        *self.last_peer.lock().unwrap()
    }

    /// Only live, authenticated connections. Historical last_seen_peer is not connection state.
    pub fn connected_peers(&self) -> Vec<(DeviceId, MemberId)> {
        let mut peers = self.connections.lock().unwrap();
        peers.retain(|_, connections| {
            connections.retain(|(_, conn)| conn.close_reason().is_none());
            !connections.is_empty()
        });
        peers
            .iter()
            .map(|(id, connections)| (*id, connections[0].0))
            .collect()
    }

    pub fn disconnect_peer(&self, peer: DeviceId) {
        if let Some(connections) = self.connections.lock().unwrap().remove(&peer) {
            for (_, conn) in connections {
                conn.close(CLOSE_OK.into(), b"user disconnected");
            }
        }
    }

    /// 本机当前监听的直连地址，供对端手动连接。
    /// 返回 `SocketAddr`：这是 UI 展示、用户手输的形态；连接时需要转成
    /// `TransportAddr`，转换在 `connect_to` 调用点完成。
    pub async fn direct_addrs(&self) -> Result<Vec<SocketAddr>, NetError> {
        let addr = self.endpoint.addr();
        let addrs: Vec<SocketAddr> = addr.ip_addrs().copied().collect();
        if addrs.is_empty() {
            return Err(NetError::Transport(
                "尚未获得可用的监听地址，请稍后重试".to_string(),
            ));
        }
        Ok(addrs)
    }

    /// 主动连接对端并完成全部校验。
    pub async fn connect_to(
        &self,
        expected: DeviceId,
        peer_addrs: Vec<SocketAddr>,
    ) -> Result<Session, NetError> {
        let peer_id = endpoint_id_from_device_id(expected)?;
        // `EndpointAddr::from_parts` 只接受 `TransportAddr`，裸 `SocketAddr` 必须包装。
        let addr =
            iroh::EndpointAddr::from_parts(peer_id, peer_addrs.into_iter().map(TransportAddr::Ip));

        let conn =
            self.endpoint
                .connect(addr, ALPN)
                .await
                .map_err(|e| NetError::PeerUnreachable {
                    device: expected,
                    detail: e.to_string(),
                })?;

        // iroh 的 TLS 握手已证明对端持有该公钥对应的私钥，这里再断言一次，
        // 确保连接到的确实是期望的设备（防御性检查）。
        let actual = device_id_from_endpoint_id(conn.remote_id());
        if actual != expected {
            conn.close(CLOSE_IDENTITY_MISMATCH.into(), b"identity mismatch");
            return Err(NetError::IdentityMismatch { expected, actual });
        }

        // Hello 握手：主动方首帧不带 peer_nonce；响应方必须回显本帧的 nonce，
        // 以此证明它签的是本轮挑战而不是重放历史帧。
        let nonce = random_nonce()?;
        let hello = Hello::create(&self.key, self.member_id, PROTOCOL_VERSION, nonce, None);

        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| NetError::Transport(format!("打开握手流失败：{e}")))?;
        send.write_all(&encode_frame(
            FrameKind::Hello,
            &serde_json::to_vec(&hello).map_err(|e| NetError::HandshakeFailed(e.to_string()))?,
        ))
        .await
        .map_err(|e| NetError::Transport(format!("发送握手帧失败：{e}")))?;
        send.finish()
            .map_err(|e| NetError::Transport(format!("关闭握手写端失败：{e}")))?;

        // 发起方的读也要有超时：恶意响应方可以只完成 QUIC 握手却永不回 Hello，
        // 从而无限期挂住拨号方。超时后以专用超时码断开。
        let buf =
            match tokio::time::timeout(self.handshake_timeout, recv.read_to_end(MAX_FRAME_BYTES))
                .await
            {
                Ok(Ok(buf)) => buf,
                Ok(Err(e)) => {
                    // 读失败往往意味着**对端拒绝了本机**（响应方在拒绝时关闭了连接）。
                    // 尽力把对端的关闭码还原成类型化错误；取不到关闭码时（与连接拆除
                    // 存在竞态）回退到原有的笼统错误。
                    return Err(map_peer_close(&e, &conn, expected).unwrap_or_else(|| {
                        NetError::HandshakeFailed(format!("读取对端握手帧失败：{e}"))
                    }));
                }
                Err(_elapsed) => {
                    conn.close(CLOSE_HANDSHAKE_TIMEOUT.into(), b"handshake timeout");
                    return Err(NetError::HandshakeTimeout { device: expected });
                }
            };
        let (kind, payload) = decode_frame(&buf)?;
        if kind != FrameKind::Hello {
            conn.close(CLOSE_UNEXPECTED_FRAME.into(), b"unexpected frame");
            return Err(NetError::HandshakeFailed("首帧不是 Hello".to_string()));
        }
        let peer_hello: Hello = serde_json::from_slice(payload)
            .map_err(|e| NetError::HandshakeFailed(format!("握手帧解析失败：{e}")))?;

        if !peer_hello.accepts_version(PROTOCOL_VERSION) {
            conn.close(CLOSE_VERSION_MISMATCH.into(), b"version mismatch");
            return Err(NetError::ProtocolVersionMismatch {
                local: PROTOCOL_VERSION,
                remote: peer_hello.protocol_version,
            });
        }

        // 检查 1：verify 内部强制「声明的 device_id == 传输层对端 id」，
        // 并把本端 nonce 与对端回显比对，抗重放。返回值里的成员归属是**声明**。
        let verified = peer_hello
            .verify(expected, Some(nonce))
            .map_err(|e| NetError::HandshakeFailed(e.to_string()))?;

        // 检查 2：设备授权。
        let decision = self.authz.check_device(expected);
        if !decision.is_allowed() {
            conn.close(CLOSE_UNAUTHORIZED.into(), b"unauthorized");
            return Err(NetError::PeerUnauthorized {
                device: expected,
                decision: Some(decision),
            });
        }

        // 检查 3：成员绑定。对端自述的归属在本地登记核对前不可信。
        if !self
            .authz
            .check_member_binding(expected, verified.claimed_member_id)
        {
            conn.close(CLOSE_MEMBER_BINDING.into(), b"member binding mismatch");
            return Err(NetError::MemberBindingMismatch {
                device: expected,
                claimed: Some(verified.claimed_member_id),
            });
        }

        *self.last_peer.lock().unwrap() = Some(expected);
        // Keep both authenticated paths when A and B dial each other at once.
        self.connections
            .lock()
            .unwrap()
            .entry(expected)
            .or_default()
            .push((verified.claimed_member_id, conn.clone()));
        Ok(Session {
            peer_device_id: expected,
            claimed_member_id: verified.claimed_member_id,
            conn,
        })
    }

    /// 接受对端连接的循环。
    fn spawn_accept_loop(&self) {
        let endpoint = self.endpoint.clone();
        let key = Arc::clone(&self.key);
        let authz = Arc::clone(&self.authz);
        let last_peer = Arc::clone(&self.last_peer);
        let connections = Arc::clone(&self.connections);
        let member_id = self.member_id;
        let handshake_timeout = self.handshake_timeout;

        tokio::spawn(async move {
            // `accept()` 返回 `Option<Incoming>`（Endpoint 关闭时为 `None`）。
            while let Some(incoming) = endpoint.accept().await {
                let key = Arc::clone(&key);
                let authz = Arc::clone(&authz);
                let last_peer = Arc::clone(&last_peer);
                let connections = Arc::clone(&connections);
                tokio::spawn(async move {
                    let conn = match incoming.await {
                        Ok(c) => c,
                        Err(e) => {
                            tracing::warn!(error = %e, "接受连接失败");
                            return;
                        }
                    };
                    match serve_incoming(conn, key, authz, member_id, last_peer, handshake_timeout)
                        .await
                    {
                        // 握手成功后继续保持这条连接，直到对端关闭。
                        // 若在此处丢弃 `Connection`，QUIC 连接会立即关闭，
                        // 对端刚建立的会话随即失效。
                        Ok((conn, member)) => {
                            let peer = device_id_from_endpoint_id(conn.remote_id());
                            connections
                                .lock()
                                .unwrap()
                                .entry(peer)
                                .or_default()
                                .push((member, conn.clone()));
                            let _ = conn.closed().await;
                        }
                        Err(e) => tracing::warn!(error = %e, "处理入站连接失败"),
                    }
                });
            }
        });
    }

    pub async fn shutdown(&self) {
        self.endpoint.close().await;
        self.connections.lock().unwrap().clear();
    }
}

/// 在超时保护下完成入站握手。
///
/// 从接受握手流到回发 Hello 的每一步都可能被对端无限期拖延（iroh 的 keep-alive
/// 会刷新空闲计时器，故不自带兜底），因此把**整个** `handle_incoming` 包进超时。
/// 超时后以专用关闭码断开，并把错误分类为可重试的 `HandshakeTimeout`。
async fn serve_incoming(
    conn: Connection,
    key: Arc<DeviceKey>,
    authz: Arc<dyn AuthorizationPolicy>,
    member_id: MemberId,
    last_peer: Arc<Mutex<Option<DeviceId>>>,
    handshake_timeout: Duration,
) -> Result<(Connection, MemberId), NetError> {
    match tokio::time::timeout(
        handshake_timeout,
        handle_incoming(conn.clone(), key, authz, member_id, last_peer),
    )
    .await
    {
        Ok(result) => result,
        Err(_elapsed) => {
            let peer = device_id_from_endpoint_id(conn.remote_id());
            tracing::warn!(%peer, "入站握手超时，关闭连接");
            conn.close(CLOSE_HANDSHAKE_TIMEOUT.into(), b"handshake timeout");
            Err(NetError::HandshakeTimeout { device: peer })
        }
    }
}

/// 从「握手读取失败」中尽力取出对端携带的应用层关闭信息。
///
/// 首选失败读取自身携带的 `ConnectionError`（最贴近真因）；拿不到时再退回查询
/// 连接当前的关闭原因。二者都在与连接拆除赛跑，故为尽力而为，绝不 panic/阻塞。
fn peer_application_close(err: &ReadToEndError, conn: &Connection) -> Option<ApplicationClose> {
    if let ReadToEndError::Read(ReadError::ConnectionLost(ConnectionError::ApplicationClosed(ac))) =
        err
    {
        return Some(ac.clone());
    }
    match conn.close_reason() {
        Some(ConnectionError::ApplicationClosed(ac)) => Some(ac),
        _ => None,
    }
}

/// 把对端的应用层关闭码还原成类型化错误。
///
/// 该映射是**尽力而为**的：取不到关闭原因、或关闭码不在已知集合内时返回 `None`，
/// 由调用方回退到原有的笼统错误。它只在握手已经失败的路径上运行，绝不会把一次
/// 成功的握手变成失败。
fn map_peer_close(err: &ReadToEndError, conn: &Connection, expected: DeviceId) -> Option<NetError> {
    let close = peer_application_close(err, conn)?;
    let code = u8::try_from(close.error_code.into_inner()).ok()?;
    Some(match code {
        CLOSE_IDENTITY_MISMATCH => NetError::IdentityMismatch {
            expected,
            // 对端只回了关闭码，未回传它比对到的标识；以传输层认证出的对端标识
            // 作为「实际」——这是本机能确证的事实。
            actual: device_id_from_endpoint_id(conn.remote_id()),
        },
        CLOSE_UNEXPECTED_FRAME => {
            NetError::HandshakeFailed("对端在握手中收到了意外的帧类型".to_string())
        }
        CLOSE_VERSION_MISMATCH => NetError::ProtocolVersionMismatch {
            local: PROTOCOL_VERSION,
            // 对端在关闭原因里带上了它的版本；解析失败则回退到笼统错误。
            remote: parse_close_reason_version(&close.reason)?,
        },
        CLOSE_UNAUTHORIZED => NetError::PeerUnauthorized {
            device: expected,
            // 发起方不知道对端的判定，故为 None（提示不得假装知道）。
            decision: None,
        },
        CLOSE_MEMBER_BINDING => NetError::MemberBindingMismatch {
            device: expected,
            claimed: None,
        },
        CLOSE_HELLO_IDENTITY_MISMATCH => {
            NetError::HandshakeFailed("对端拒绝了设备身份声明，请核对设备标识与版本".into())
        }
        CLOSE_HANDSHAKE_TIMEOUT => NetError::HandshakeTimeout { device: expected },
        // 含 `CLOSE_OK` 与未知码：不是「拒绝本机」的语义，回退到笼统错误。
        _ => return None,
    })
}

/// 解析对端在「版本不匹配」关闭原因中携带的协议版本（十进制 ASCII）。
fn parse_close_reason_version(reason: &[u8]) -> Option<u16> {
    std::str::from_utf8(reason).ok()?.trim().parse().ok()
}

async fn handle_incoming(
    conn: Connection,
    key: Arc<DeviceKey>,
    authz: Arc<dyn AuthorizationPolicy>,
    member_id: MemberId,
    last_peer: Arc<Mutex<Option<DeviceId>>>,
) -> Result<(Connection, MemberId), NetError> {
    let peer = device_id_from_endpoint_id(conn.remote_id());

    let (mut send, mut recv) = conn
        .accept_bi()
        .await
        .map_err(|e| NetError::Transport(format!("接受握手流失败：{e}")))?;
    let buf = recv
        .read_to_end(MAX_FRAME_BYTES)
        .await
        .map_err(|e| NetError::HandshakeFailed(format!("读取握手帧失败：{e}")))?;
    let (kind, payload) = decode_frame(&buf)?;
    if kind != FrameKind::Hello {
        conn.close(CLOSE_UNEXPECTED_FRAME.into(), b"unexpected frame");
        return Err(NetError::HandshakeFailed("首帧不是 Hello".to_string()));
    }
    let peer_hello: Hello = serde_json::from_slice(payload)
        .map_err(|e| NetError::HandshakeFailed(format!("握手帧解析失败：{e}")))?;

    if !peer_hello.accepts_version(PROTOCOL_VERSION) {
        // 关闭原因里带上本端版本：对端据此还原出「双方版本不一致」的准确提示
        // （本端在版本检查处即返回，不会再回发带版本的 Hello）。
        conn.close(
            CLOSE_VERSION_MISMATCH.into(),
            PROTOCOL_VERSION.to_string().as_bytes(),
        );
        return Err(NetError::ProtocolVersionMismatch {
            local: PROTOCOL_VERSION,
            remote: peer_hello.protocol_version,
        });
    }

    // 检查 1（主动方首帧不带 peer_nonce，故传 None）。
    let verified = peer_hello.verify(peer, None).map_err(|e| {
        conn.close(
            CLOSE_HELLO_IDENTITY_MISMATCH.into(),
            b"invalid hello identity",
        );
        NetError::HandshakeFailed(e.to_string())
    })?;

    // 检查 2：授权必须在回发任何内容之前。
    let decision = authz.check_device(peer);
    if !decision.is_allowed() {
        conn.close(CLOSE_UNAUTHORIZED.into(), b"unauthorized");
        return Err(NetError::PeerUnauthorized {
            device: peer,
            decision: Some(decision),
        });
    }

    // 检查 3：成员绑定。
    if !authz.check_member_binding(peer, verified.claimed_member_id) {
        conn.close(CLOSE_MEMBER_BINDING.into(), b"member binding mismatch");
        return Err(NetError::MemberBindingMismatch {
            device: peer,
            claimed: Some(verified.claimed_member_id),
        });
    }

    // 回发自己的 Hello：生成本轮 nonce，并回显对方的 nonce。
    // 签名覆盖对方 nonce，证明这是对**本轮**挑战的应答而非重放。
    let my_nonce = random_nonce()?;
    let my_hello = Hello::create(
        &key,
        member_id,
        PROTOCOL_VERSION,
        my_nonce,
        Some(peer_hello.nonce),
    );
    send.write_all(&encode_frame(
        FrameKind::Hello,
        &serde_json::to_vec(&my_hello).map_err(|e| NetError::HandshakeFailed(e.to_string()))?,
    ))
    .await
    .map_err(|e| NetError::Transport(format!("回发握手帧失败：{e}")))?;
    send.finish()
        .map_err(|e| NetError::Transport(format!("关闭握手写端失败：{e}")))?;

    *last_peer.lock().unwrap() = Some(peer);
    Ok((conn, verified.claimed_member_id))
}
