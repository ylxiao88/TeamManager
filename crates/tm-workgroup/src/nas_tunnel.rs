//! Direct, device-authenticated transport for the NAS HTTPS service.
//! The HTTPS client verifies the service certificate through this byte stream.

use crate::{Result, WorkgroupError};
use iroh::{Endpoint, EndpointAddr, TransportAddr, endpoint::Connection};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tm_core::device::DeviceId;
use tokio::{
    io::{self, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex as AsyncMutex, Semaphore, watch},
    task::{JoinHandle, JoinSet},
};

#[cfg(feature="test-support")]
pub static VERIFIED_SIGNAL_REPLIES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
pub const ALPN: &[u8] = b"teammanager/nas-https/1";
const CALLBACK_READY: &[u8] = b"ready";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(5);
const MAX_STREAMS: usize = 16;
const MAX_CANDIDATES: usize = 8;

/// The workgroup endpoint forwards only this ALPN here. A connection is retained
/// only while a local forward with the matching service public key is active.
#[derive(Default)]
pub struct Inbox(Mutex<HashMap<DeviceId, Weak<Session>>>);

struct Session {
    connection: watch::Sender<Option<Connection>>,
    dial: AsyncMutex<()>,
}

impl Session {
    fn usable(&self) -> Option<Connection> {
        self.connection
            .borrow()
            .as_ref()
            .filter(|conn| conn.close_reason().is_none())
            .cloned()
    }

    fn register(&self, connection: Connection) -> Connection {
        let mut active = connection.clone();
        self.connection.send_if_modified(|previous| {
            if let Some(previous) = previous.as_ref()
                && previous.close_reason().is_none()
            {
                connection.close(0u8.into(), b"duplicate NAS connection");
                active = previous.clone();
                return false;
            }
            *previous = Some(connection);
            true
        });
        active
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(conn) = self.connection.borrow().as_ref() {
            conn.close(0u8.into(), b"NAS forward stopped");
        }
    }
}

impl Inbox {
    /// Register an authenticated NAS callback from the shared workgroup endpoint.
    pub(crate) async fn accept(
        &self,
        connection: Connection,
        still_authorized: impl FnOnce() -> bool,
    ) -> Result<()> {
        if connection.alpn() != ALPN {
            return Err(WorkgroupError::Unauthorized);
        }
        let identity = DeviceId::from_bytes(*connection.remote_id().as_bytes());
        let session = self
            .0
            .lock()
            .unwrap()
            .get(&identity)
            .and_then(Weak::upgrade);
        if let Some(session) = session {
            let ready = tokio::time::timeout(CONNECT_TIMEOUT, async {
                let mut stream = connection.accept_uni().await.map_err(network_error)?;
                stream
                    .read_to_end(CALLBACK_READY.len())
                    .await
                    .map_err(network_error)
            })
            .await
            .map_err(|_| WorkgroupError::Timeout)??;
            if ready != CALLBACK_READY || !still_authorized() {
                return Err(WorkgroupError::Unauthorized);
            }
            // Existing HTTPS requests retain the previous connection until they finish.
            session.connection.send_replace(Some(connection));
            Ok(())
        } else {
            connection.close(1u8.into(), b"unconfigured NAS identity");
            Err(WorkgroupError::Unauthorized)
        }
    }

    pub(crate) fn active(&self, service: DeviceId) -> Option<Connection> {
        self.0
            .lock()
            .unwrap()
            .get(&service)
            .and_then(Weak::upgrade)
            .and_then(|session| session.usable())
    }

    fn session(&self, service: DeviceId) -> Arc<Session> {
        let mut sessions = self.0.lock().unwrap();
        sessions.retain(|_, session| session.strong_count() != 0);
        if let Some(session) = sessions.get(&service).and_then(Weak::upgrade) {
            return session;
        }
        let session = Arc::new(Session {
            connection: watch::channel(None).0,
            dial: AsyncMutex::new(()),
        });
        sessions.insert(service, Arc::downgrade(&session));
        session
    }
}

pub async fn announce_callback(connection: &Connection) -> Result<()> {
    tokio::time::timeout(CONNECT_TIMEOUT, async {
        let mut stream = connection.open_uni().await.map_err(network_error)?;
        stream
            .write_all(CALLBACK_READY)
            .await
            .map_err(network_error)?;
        stream.finish().map_err(network_error)
    })
    .await
    .map_err(|_| WorkgroupError::Timeout)?
}

/// Use an HTTPS URL with a hostname or IP covered by the existing NAS certificate.
/// This listener binds only to 127.0.0.1. Keep the handle alive while using the URL.
pub struct Forward {
    address: SocketAddr,
    task: JoinHandle<()>,
    stop: watch::Sender<()>,
    path: watch::Receiver<Option<Connection>>,
}

impl Forward {
    pub fn addr(&self) -> SocketAddr {
        self.address
    }

    pub fn ready_path_id(&self) -> Option<usize> {
        self.path.borrow().as_ref()
            .filter(|conn| conn.close_reason().is_none())
            .map(|conn| conn.stable_id())
    }

    /// Wait for a mutually authenticated direct path before a one-shot permission probe.
    pub async fn wait_ready(&self, limit: Duration) -> bool {
        let mut path = self.path.clone();
        tokio::time::timeout(limit, path.wait_for(|current|
            current.as_ref().is_some_and(|conn|conn.close_reason().is_none())
        )).await.is_ok_and(|value|value.is_ok())
    }

    /// Explicitly pause all forwards for the service after draining HTTP users.
    pub async fn shutdown(&self) {
        self.stop.send_replace(());
        self.stop.closed().await;
    }

    pub fn is_running(&self) -> bool {
        !self.task.is_finished()
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn forward(
    endpoint: Endpoint,
    service: DeviceId,
    addresses: Vec<SocketAddr>,
    inbox: Arc<Inbox>,
) -> Result<Forward> {
    forward_with_signals(endpoint, service, addresses, inbox, None, None).await
}

// A live QUIC handle can outlast its route. Refresh signaling without tearing
// down open HTTPS streams. Reordering and loss of all candidates are silent.
fn refresh_needed(previous: &mut Vec<SocketAddr>, mut current: Vec<SocketAddr>, gap: Duration) -> bool {
    current.sort_unstable();
    let changed = *previous != current;
    *previous = current;
    !previous.is_empty() && (changed || gap >= Duration::from_secs(30))
}

pub async fn forward_with_signals(
    endpoint: Endpoint,
    service: DeviceId,
    addresses: Vec<SocketAddr>,
    inbox: Arc<Inbox>,
    signer: Option<Arc<tm_identity::device_key::DeviceKey>>,
    source: Option<std::net::IpAddr>,
) -> Result<Forward> {
    let configured = destination(service, addresses)?;
    let mut address = configured.clone();
    let signer = signer.filter(|k| k.device_id().as_bytes() == endpoint.id().as_bytes());
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(network_error)?;
    let local = listener.local_addr().map_err(network_error)?;
    let session = inbox.session(service);
    let path = session.connection.subscribe();
    let (stop, mut stopped) = watch::channel(());
    let task = tokio::spawn(async move {
        let mut retry = tokio::time::interval(RETRY);
        retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut requests = JoinSet::new();
        let mut connecting = JoinSet::new();
        let mut signals = JoinSet::new();
        let mut previous = crate::rendezvous::addresses(&endpoint);
        previous.sort_unstable();
        let mut checked = std::time::SystemTime::now();
        let mut refresh = false;
        let mut signal_retry =
            tokio::time::interval_at(tokio::time::Instant::now() + RETRY, Duration::from_secs(15));
        signal_retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                _ = endpoint.closed() => break,
                _ = signal_retry.tick(), if signer.is_some() && signals.is_empty() => {
                    if !previous.is_empty() && (refresh || session.usable().is_none()) && let Some(k)=signer.clone(){
                        let ep=endpoint.clone();
                        signals.spawn(async move{tokio::time::timeout(Duration::from_secs(12),crate::rendezvous::request(&k,&ep,service,source)).await});
                    }
                }
                Some(result)=signals.join_next(), if !signals.is_empty()=>{
                    if let Ok(Ok(Ok(v)))=result && let Ok(dynamic)=destination(service,v){
                        refresh = false;
                        address=dynamic;
                        address.addrs.extend(configured.addrs.iter().cloned());
                        retry.reset_immediately();
                        tracing::info!(target:"tm_workgroup::diagnostics",event="encrypted_nas_reply");
                        #[cfg(feature="test-support")]
                        {
                            VERIFIED_SIGNAL_REPLIES.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
                            eprintln!("Verified encrypted NAS address reply");
                        }
                    }else{
                        #[cfg(feature="test-support")]
                        eprintln!("No verified encrypted NAS reply");
                    }
                }
                _ = connecting.join_next(), if !connecting.is_empty() => {}
                _ = requests.join_next(), if !requests.is_empty() => {}
                _ = retry.tick(), if connecting.is_empty() => {
                    if signer.is_some() {
                        let gap = checked.elapsed().unwrap_or_default();
                        checked = std::time::SystemTime::now();
                        if refresh_needed(&mut previous, crate::rendezvous::addresses(&endpoint), gap) {
                            // Discard any in-flight response tied to the old local route.
                            signals.shutdown().await;
                            refresh = true;
                            signal_retry.reset_immediately();
                        } else if previous.is_empty() {
                            signals.shutdown().await;
                            refresh = false;
                        }
                    }
                    let (endpoint, session, address) = (endpoint.clone(), session.clone(), address.clone());
                    connecting.spawn(async move { establish(&endpoint, &session, &address).await });
                }
                accepted = listener.accept() => {
                    let Ok((socket, _)) = accepted else { break };
                    if requests.len() >= MAX_STREAMS {
                        drop(socket);
                        continue;
                    }
                    let (endpoint, session, address) = (endpoint.clone(), session.clone(), address.clone());
                    requests.spawn(async move {
                        let conn = establish(&endpoint, &session, &address).await?;
                        bridge_client(socket, conn).await.map_err(network_error)
                    });
                }
            }
        }
        signals.shutdown().await;
        connecting.shutdown().await;
        requests.shutdown().await;
        if stopped.has_changed().is_ok() && !endpoint.is_closed() {
            if let Some(conn) = session.connection.send_replace(None) {
                conn.close(0u8.into(), b"NAS communication paused");
            }
        }
        drop(listener);
        drop(stopped);
    });
    Ok(Forward {
        address: local,
        path,
        stop,
        task,
    })
}

async fn establish(
    endpoint: &Endpoint,
    session: &Session,
    address: &EndpointAddr,
) -> Result<Connection> {
    let connect = async {
        let _dial = session.dial.lock().await;
        if let Some(connection) = session.usable() {
            return Ok(connection);
        }
        // An authenticated callback can win while the outbound dial is pending.
        let mut incoming = session.connection.subscribe();
        if let Some(connection) = session.usable() {
            return Ok(connection);
        }
        tokio::select! {
            connection = endpoint.connect(address.clone(), ALPN), if !address.addrs.is_empty() =>
                connection.map(|conn| session.register(conn)).map_err(network_error),
            received = incoming.wait_for(|conn| conn.as_ref().is_some_and(|c| c.close_reason().is_none())) =>
                received.ok().and_then(|conn| conn.clone()).ok_or(WorkgroupError::Timeout),
        }
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connect)
        .await
        .map_err(|_| WorkgroupError::Timeout)?
}

pub fn valid_candidate(address: SocketAddr) -> bool {
    let ip = address.ip();
    address.port() != 0
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && match address {
            SocketAddr::V4(address) => {
                !address.ip().is_broadcast() && !address.ip().is_link_local()
            }
            SocketAddr::V6(address) => {
                !address.ip().is_unicast_link_local()
                    && address.ip().to_ipv4_mapped().is_none()
                    && address.scope_id() == 0
            }
        }
}

pub fn destination(service: DeviceId, addresses: Vec<SocketAddr>) -> Result<EndpointAddr> {
    if addresses.len() > MAX_CANDIDATES
        || addresses.iter().any(|address| !valid_candidate(*address))
    {
        return Err(WorkgroupError::Invalid("无效的 NAS 直连地址".into()));
    }
    let public_key = iroh::PublicKey::from_bytes(service.as_bytes())
        .map_err(|_| WorkgroupError::Invalid("无效的 NAS 设备公钥".into()))?;
    Ok(EndpointAddr::new(public_key).with_addrs(addresses.into_iter().map(TransportAddr::Ip)))
}

async fn bridge_client(socket: TcpStream, conn: Connection) -> io::Result<()> {
    let (send, recv) = conn.open_bi().await.map_err(io::Error::other)?;
    bridge(socket, send, recv).await
}

pub async fn serve_https(conn: Connection, backend: SocketAddr, connection_budget: Arc<Semaphore>) {
    let mut requests = JoinSet::new();
    loop {
        tokio::select! {
            request = conn.accept_bi() => {
                let Ok((mut send, mut recv)) = request else { break };
                let Ok(permit) = connection_budget.clone().try_acquire_owned() else {
                    let _ = send.reset(1u8.into());
                    let _ = recv.stop(1u8.into());
                    continue;
                };
                if requests.len() >= MAX_STREAMS {
                    let _ = send.reset(1u8.into());
                    let _ = recv.stop(1u8.into());
                    continue;
                }
                requests.spawn(async move {
                    let _permit = permit;
                    if let Ok(Ok(stream)) = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(backend)).await {
                        let _ = bridge(stream, send, recv).await;
                    }
                });
            }
            _ = requests.join_next(), if !requests.is_empty() => {}
        }
    }
}

async fn bridge(
    socket: TcpStream,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
) -> io::Result<()> {
    let (mut tcp_read, mut tcp_write) = socket.into_split();
    let up = async {
        io::copy(&mut tcp_read, &mut send).await?;
        send.shutdown().await
    };
    let down = async {
        io::copy(&mut recv, &mut tcp_write).await?;
        tcp_write.shutdown().await
    };
    tokio::try_join!(up, down)?;
    Ok(())
}

fn network_error(error: impl std::fmt::Display) -> WorkgroupError {
    WorkgroupError::Network(format!("NAS 直连通道不可用：{error}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn address_refresh_handles_roam_resume_and_no_route() {
        let a = "[2400::1]:18765".parse().unwrap();
        let b = "[2401::2]:18765".parse().unwrap();
        let mut old = vec![a,b];
        assert!(!super::refresh_needed(&mut old, vec![b,a], super::RETRY));
        assert!(super::refresh_needed(&mut old, vec![b], super::RETRY));
        assert!(!super::refresh_needed(&mut old, vec![], super::RETRY));
        assert!(super::refresh_needed(&mut old, vec![a], super::RETRY));
        assert!(!super::refresh_needed(&mut old, vec![a], super::RETRY));
        assert!(super::refresh_needed(&mut old, vec![a], std::time::Duration::from_secs(31)));
    }

    use super::*;
    use iroh::endpoint::{RelayMode, presets};
    use tokio::io::AsyncReadExt;

    async fn endpoint() -> (Endpoint, DeviceId, SocketAddr) {
        let endpoint = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let identity = DeviceId::from_bytes(*endpoint.id().as_bytes());
        let address = endpoint
            .addr()
            .ip_addrs()
            .find(|address| address.ip().is_loopback())
            .copied()
            .expect("local UDP address");
        (endpoint, identity, address)
    }

    #[tokio::test]
    async fn fixed_backend_remains_available_through_two_forwards_after_one_closes() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let (client, _, _) = endpoint().await;
            let (server, identity, address) = endpoint().await;
            let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let backend_addr = backend.local_addr().unwrap();
            let inbox = Arc::new(Inbox::default());
            let outbound = forward(client.clone(), identity, vec![address], inbox.clone())
                .await
                .unwrap();
            let retained = forward(client.clone(), identity, vec![address], inbox.clone())
                .await
                .unwrap();
            drop(outbound);
            let server_task = tokio::spawn(async move {
                let conn = server.accept().await.unwrap().await.unwrap();
                serve_https(conn, backend_addr, Arc::new(Semaphore::new(16))).await;
            });
            let local_task = tokio::spawn(async move {
                let (mut accepted, _) = backend.accept().await.unwrap();
                let mut bytes = Vec::new();
                accepted.read_to_end(&mut bytes).await.unwrap();
                assert_eq!(&bytes, b"test HTTPS bytes");
                accepted.write_all(&bytes).await.unwrap();
            });
            assert!(retained.wait_ready(Duration::from_secs(8)).await);
            let mut socket = TcpStream::connect(retained.addr()).await.unwrap();
            socket.write_all(b"test HTTPS bytes").await.unwrap();
            socket.shutdown().await.unwrap();
            let mut bytes = Vec::new();
            socket.read_to_end(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"test HTTPS bytes");
            assert!(retained.is_running());
            local_task.await.unwrap();
            drop(retained);
            server_task.await.unwrap();
            client.close().await;
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn incoming_callback_requires_configured_nas_public_key() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let (client, identity, address) = endpoint().await;
            let (nas, nas_identity, _) = endpoint().await;
            let (other, _, _) = endpoint().await;
            let inbox = Arc::new(Inbox::default());
            let _forward = forward(client.clone(), nas_identity, vec![], inbox.clone())
                .await
                .unwrap();
            let listening = tokio::spawn(async move {
                let wrong_pin = client.accept().await.unwrap().await.unwrap();
                assert!(matches!(
                    inbox.accept(wrong_pin, || true).await,
                    Err(WorkgroupError::Unauthorized)
                ));
                let correct_pin = client.accept().await.unwrap().await.unwrap();
                inbox.accept(correct_pin, || true).await.unwrap();
                assert!(inbox.active(nas_identity).is_some());
            });
            let target = destination(identity, vec![address]).unwrap();
            let rejected = other.connect(target.clone(), ALPN).await.unwrap();
            rejected.closed().await;
            let accepted = nas.connect(target, ALPN).await.unwrap();
            announce_callback(&accepted).await.unwrap();
            listening.await.unwrap();
            assert!(accepted.close_reason().is_none());
            other.close().await;
            nas.close().await;
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_verified_callback_preserves_an_open_tcp_stream() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let (client, client_id, client_addr) = endpoint().await;
            let (nas, nas_id, nas_addr) = endpoint().await;
            let inbox = Arc::new(Inbox::default());
            let forward = forward(client.clone(), nas_id, vec![nas_addr], inbox.clone())
                .await
                .unwrap();
            let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let backend_addr = backend.local_addr().unwrap();
            let nas_listener = nas.clone();
            let bridge_task = tokio::spawn(async move {
                let initial = nas_listener.accept().await.unwrap().await.unwrap();
                serve_https(initial, backend_addr, Arc::new(Semaphore::new(4))).await;
            });
            let mut pending = TcpStream::connect(forward.addr()).await.unwrap();
            pending.write_all(b"old request").await.unwrap();
            pending.shutdown().await.unwrap();
            let (mut backend_stream, _) = backend.accept().await.unwrap();
            let mut request = Vec::new();
            backend_stream.read_to_end(&mut request).await.unwrap();
            assert_eq!(request, b"old request");
            let initial_id = inbox.active(nas_id).unwrap().stable_id();
            assert_eq!(forward.ready_path_id(), Some(initial_id));

            // The server must accept the QUIC handshake concurrently with connect.
            let target = destination(client_id, vec![client_addr]).unwrap();
            let (callback, accepted) = tokio::join!(nas.connect(target, ALPN), async {
                client.accept().await.unwrap().await.unwrap()
            });
            let callback = callback.unwrap();
            announce_callback(&callback).await.unwrap();
            inbox.accept(accepted, || true).await.unwrap();
            assert_ne!(inbox.active(nas_id).unwrap().stable_id(), initial_id);
            assert_eq!(forward.ready_path_id(), Some(inbox.active(nas_id).unwrap().stable_id()));

            // The same client endpoint and listening socket must serve new traffic
            // over the replacement path before the old request drains.
            let new_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let replacement = tokio::spawn(serve_https(callback, new_backend.local_addr().unwrap(), Arc::new(Semaphore::new(4))));
            let mut fresh = TcpStream::connect(forward.addr()).await.unwrap();
            let payload = vec![0x5a; 1024 * 1024];
            let send = async {
                fresh.write_all(&payload).await.unwrap();
                fresh.shutdown().await.unwrap();
                let mut reply = Vec::new();
                fresh.read_to_end(&mut reply).await.unwrap();
                assert_eq!(reply, b"new path");
            };
            let receive = async {
                let (mut stream, _) = new_backend.accept().await.unwrap();
                let mut data = Vec::new();
                stream.read_to_end(&mut data).await.unwrap();
                assert_eq!(data, payload);
                stream.write_all(b"new path").await.unwrap();
                stream.shutdown().await.unwrap();
            };
            tokio::join!(send, receive);
            backend_stream.write_all(b"drained response").await.unwrap();
            backend_stream.shutdown().await.unwrap();
            let mut response = Vec::new();
            pending.read_to_end(&mut response).await.unwrap();
            assert_eq!(response, b"drained response");
            drop(forward);
            client.close().await;
            bridge_task.await.unwrap();
            replacement.await.unwrap();
            nas.close().await;
        })
        .await
        .unwrap();
    }
}
