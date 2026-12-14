//! Peer-specific UDP mapping for NAS QUIC. iroh owns its sockets, so keep the
//! STUN socket for the entire path and bridge encrypted packets on loopback.
use iroh::Endpoint;
use std::{
    io::{self, ErrorKind, Result},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::Duration,
};
use tokio::{
    net::{UdpSocket, lookup_host},
    task::JoinHandle,
    time::{Instant, timeout},
};

pub(crate) fn public(a: &SocketAddr) -> bool {
    matches!(a.ip(), IpAddr::V4(ip) if !ip.is_private() && !ip.is_loopback())
        && crate::NetworkConfig::default().accepts_address(*a)
}

// A UDP connect selects a route without transmitting a packet. Never publish this address.
pub(crate) fn route() -> Option<SocketAddr> {
    let s = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    s.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then(|| SocketAddr::new(ip, 0))
}

const COOKIE: [u8; 4] = [0x21, 0x12, 0xa4, 0x42];
fn mapped(packet: &[u8], request: &[u8; 20]) -> Option<SocketAddr> {
    if packet.get(..2)? != [1, 1]
        || packet.get(4..20)? != &request[4..]
        || packet.len() != 20 + u16::from_be_bytes([packet[2], packet[3]]) as usize
    {
        return None;
    }
    let mut attrs = &packet[20..];
    let mut result = None;
    while !attrs.is_empty() {
        let header = attrs.get(..4)?;
        let len = u16::from_be_bytes([header[2], header[3]]) as usize;
        let data = attrs.get(4..4 + len)?;
        if header[..2] == [0, 0x20] && len == 8 && data[1] == 1 {
            let port = u16::from_be_bytes([data[2], data[3]]) ^ 0x2112;
            let ip = Ipv4Addr::from(
                u32::from_be_bytes(data[4..].try_into().ok()?) ^ u32::from_be_bytes(COOKIE),
            );
            result = Some(SocketAddr::from((ip, port)));
        }
        attrs = attrs.get(4 + len.next_multiple_of(4)..)?;
    }
    result.filter(public)
}

async fn probe(s: &UdpSocket, server: SocketAddr) -> Result<SocketAddr> {
    let mut request = [0; 20];
    request[1] = 1;
    request[4..8].copy_from_slice(&COOKIE);
    getrandom::fill(&mut request[8..]).map_err(|_| io::Error::other("STUN transaction"))?;
    let mut packet = [0; 1500];
    for _ in 0..2 {
        s.send_to(&request, server).await?;
        if let Ok(result) = timeout(Duration::from_millis(550), async {
            loop {
                let (n, from) = s.recv_from(&mut packet).await?;
                if from == server
                    && let Some(a) = mapped(&packet[..n], &request)
                {
                    return Ok(a);
                }
            }
        })
        .await
        {
            return result;
        }
    }
    Err(ErrorKind::TimedOut.into())
}

pub(crate) struct Mapping {
    socket: UdpSocket,
    pub address: SocketAddr,
    target: SocketAddr,
}
pub(crate) struct Path {
    pub local: SocketAddr,
    task: JoinHandle<()>,
}

// A successfully sent offer may be lost. Keep existing paths for in-flight
// streams, but cap outstanding offers per authenticated device.
#[derive(Default)]
pub(crate) struct Paths(std::collections::VecDeque<Path>);
impl Paths {
    pub fn add(&mut self, path: Path, live: impl Fn(SocketAddr) -> bool) -> bool {
        self.0.retain(|p| !p.expired());
        if self.0.len() == 4 {
            let Some(index) = self.0.iter().position(|p| !live(p.local)) else {
                return false;
            };
            self.0.remove(index);
        }
        self.0.push_back(path);
        true
    }
    pub fn contains(&self, addr: SocketAddr) -> bool {
        self.0.iter().any(|p| p.local == addr && !p.expired())
    }
}
impl Path {
    pub fn expired(&self) -> bool {
        self.task.is_finished()
    }
}
impl Drop for Path {
    fn drop(&mut self) {
        self.task.abort()
    }
}

pub(crate) fn stun_enabled() -> bool {
    std::env::var("TM_NAS_IPV4_STUN").as_deref()==Ok("1")
}
impl Mapping {
    pub async fn discover(ep: &Endpoint, source: Option<IpAddr>) -> Result<Self> {
        if !stun_enabled(){return Err(ErrorKind::PermissionDenied.into())}
        let bound = ep
            .bound_sockets()
            .into_iter()
            .find(|a| a.is_ipv4() && a.ip().is_unspecified())
            .ok_or(ErrorKind::AddrNotAvailable)?;
        let target = SocketAddr::from((Ipv4Addr::LOCALHOST, bound.port()));
        let ip = source.unwrap_or(Ipv4Addr::UNSPECIFIED.into());
        if !ip.is_ipv4() {
            return Err(ErrorKind::AddrNotAvailable.into());
        }
        let socket = UdpSocket::bind((ip, 0)).await?;
        for host in [("stun.cloudflare.com", 3478), ("stun.l.google.com", 19302)] {
            let attempt = async {
                let addr = lookup_host(host)
                    .await?
                    .find(public)
                    .ok_or(ErrorKind::AddrNotAvailable)?;
                probe(&socket, addr).await
            };
            if let Ok(Ok(address)) = timeout(Duration::from_millis(1600), attempt).await {
                return Ok(Self {
                    socket,
                    address,
                    target,
                });
            }
        }
        Err(ErrorKind::TimedOut.into())
    }

    // Only called with a verified, pair-specific remote candidate. Both sockets
    // are connected: neither datagram contents nor an unknown sender select a destination.
    pub async fn open(self, remote: SocketAddr) -> Result<Path> {
        if !public(&remote) || remote.port() < 1024 {
            return Err(ErrorKind::InvalidInput.into());
        }
        self.bridge(remote).await
    }
    async fn bridge(self, remote: SocketAddr) -> Result<Path> {
        let outer = self.socket;
        outer.connect(remote).await?;
        let inner = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        inner.connect(self.target).await?;
        let local = inner.local_addr()?;
        let task = tokio::spawn(async move {
            let (mut inbound, mut outbound) = ([0; 2048], [0; 2048]);
            let mut punch = tokio::time::interval(Duration::from_millis(250));
            punch.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut left = 8;
            let mut deadline = Instant::now() + Duration::from_secs(30);
            loop {
                tokio::select! {
                    _=tokio::time::sleep_until(deadline)=>break,
                    _=punch.tick(),if left>0=>{left-=1;let _=outer.send(&[0]).await;}
                    result=outer.recv(&mut inbound)=>match result {
                        Ok(n) if n>=16=>{let _=inner.send(&inbound[..n]).await;}
                        Err(e) if !transient(&e)=>break,
                        _=>{}
                    },
                    result=inner.recv(&mut outbound)=>match result {
                        Ok(n)=>{
                            deadline=Instant::now()+Duration::from_secs(90);
                            let _=outer.send(&outbound[..n]).await;
                        }
                        Err(e) if !transient(&e)=>break,
                        _=>{}
                    }
                }
            }
        });
        Ok(Path { local, task })
    }
}
fn transient(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        ErrorKind::ConnectionReset | ErrorKind::ConnectionRefused | ErrorKind::Interrupted
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nas_tunnel::{ALPN, Inbox, run_forward, serve_https};
    use iroh::endpoint::{RelayMode, presets};
    use std::sync::Arc;
    use tm_core::device::DeviceId;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        sync::Semaphore,
    };

    fn response(req: &[u8]) -> Vec<u8> {
        let mut data = req.to_vec();
        data[0] = 1;
        data[3] = 20;
        data.extend([0x80, 0x22, 0, 1, 1, 0, 0, 0, 0, 0x20, 0, 8, 0, 1]);
        data.extend((45123u16 ^ 0x2112).to_be_bytes());
        data.extend((0x08080808u32 ^ u32::from_be_bytes(COOKIE)).to_be_bytes());
        data
    }
    #[tokio::test]
    async fn validates_transaction_and_keeps_stun_port() {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let dest = server.local_addr().unwrap();
        let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let local = s.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut buf = [0; 20];
            let (_, peer) = server.recv_from(&mut buf).await.unwrap();
            assert_eq!(peer, local);
            let good = response(&buf);
            for i in 0..good.len() {
                assert!(mapped(&good[..i], &buf).is_none())
            }
            let mut bad = good.clone();
            bad[19] ^= 1;
            assert!(mapped(&bad, &buf).is_none());
            server.send_to(&bad, peer).await.unwrap();
            server.send_to(&good, peer).await.unwrap();
            let (n, p) = server.recv_from(&mut buf).await.unwrap();
            assert_eq!((n, p), (1, local));
        });
        let address = probe(&s, dest).await.unwrap();
        assert_eq!(address, "8.8.8.8:45123".parse().unwrap());
        let _path = Mapping {
            socket: s,
            address,
            target: dest,
        }
        .bridge(dest)
        .await
        .unwrap();
        timeout(Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
    }

    async fn endpoint() -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .clear_ip_transports()
            .bind_addr("0.0.0.0:0")
            .unwrap()
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .unwrap()
    }
    async fn mapping(ep: &Endpoint) -> Mapping {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let target = SocketAddr::from((Ipv4Addr::LOCALHOST, ep.bound_sockets()[0].port()));
        Mapping {
            socket,
            address,
            target,
        }
    }

    #[tokio::test]
    async fn bounded_candidates_preserve_live_sessions() {
        let ep = endpoint().await;
        let sink = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut paths = Paths::default();
        let mut locals = vec![];
        for _ in 0..6 {
            let path = mapping(&ep)
                .await
                .bridge(sink.local_addr().unwrap())
                .await
                .unwrap();
            locals.push(path.local);
            assert!(paths.add(path, |addr| locals[..2].contains(&addr)));
        }
        assert!(paths.contains(locals[0]) && paths.contains(locals[1]));
        assert!(!paths.contains(locals[2]) && !paths.contains(locals[3]));
        assert!(paths.contains(locals[5]));
        let next = mapping(&ep)
            .await
            .bridge(sink.local_addr().unwrap())
            .await
            .unwrap();
        assert!(paths.add(next, |addr| addr == locals[1]));
        assert!(!paths.contains(locals[0]) && paths.contains(locals[1]));
    }
    #[tokio::test]
    async fn authenticated_quic_survives_new_mapping() {
        timeout(Duration::from_secs(60), async {
            let client = endpoint().await;
            let identity=iroh::SecretKey::from_bytes(&tm_identity::device_key::DeviceKey::generate().to_seed_bytes());
            let id = DeviceId::from_bytes(*identity.public().as_bytes());
            let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = backend.local_addr().unwrap();
            let mut last = None;
            // Substitute only the local route observation and the external
            // address exchange. Keep one real forward and client throughout.
            let (route,observed)=tokio::sync::watch::channel(0u8);
            let (tx,rx)=tokio::sync::mpsc::channel::<Path>(1);
            let rx=Arc::new(tokio::sync::Mutex::new(rx));
            let tunnel=run_forward(client.clone(),id,vec![],Arc::new(Inbox::default()),true,
                move |_|match *observed.borrow(){
                    0=>vec![],
                    n=>vec![SocketAddr::from(([10,42,n,2],0))]
                },move |v4|{
                    let rx=rx.clone();
                    async move{
                        assert!(v4);
                        let path=rx.lock().await.recv().await.unwrap();
                        Ok((vec![path.local],Some(path)))
                    }
                }).await.unwrap();
            let mut old_id=None;
            for round in 1..=3 {
                let server=Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled)
                    .secret_key(identity.clone()).clear_ip_transports().bind_addr("0.0.0.0:0").unwrap()
                    .alpns(vec![ALPN.to_vec()]).bind().await.unwrap();
                let a = mapping(&client).await;
                let b = mapping(&server).await;
                let (aa, bb) = (a.address, b.address);
                assert_ne!(last, Some(aa));
                last = Some(aa);
                let ca = a.bridge(bb).await.unwrap();
                let sb = b.bridge(aa).await.unwrap();
                tx.send(ca).await.unwrap();
                // Third round loses the old connection but retains the DHCP address.
                route.send_replace(round.min(2));
                let incoming=server.accept().await.unwrap();
                assert!(matches!(incoming.remote_addr(),iroh::endpoint::IncomingAddr::Ip(a) if a==sb.local),"round {round} incoming {:?} expected {}",incoming.remote_addr(),sb.local);
                let conn = incoming.await.unwrap();
                assert_eq!(conn.remote_id(), client.id());
                while tunnel.ready_path_id().is_none() || tunnel.ready_path_id()==old_id{
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                old_id=tunnel.ready_path_id();
                let serving = tokio::spawn(serve_https(conn, addr, Arc::new(Semaphore::new(1))));
                let mut socket = TcpStream::connect(tunnel.addr()).await.unwrap();
                let payload = vec![round; if round==3 {32*1024*1024} else {1024*1024}];
                let transfer = async {
                    socket.write_all(&payload).await.unwrap();
                    socket.shutdown().await.unwrap();
                    let mut bytes = vec![];
                    socket.read_to_end(&mut bytes).await.unwrap();
                    assert_eq!(bytes, payload);
                };
                let echo = async {
                    let (mut stream, _) = backend.accept().await.unwrap();
                    let mut bytes = vec![];
                    stream.read_to_end(&mut bytes).await.unwrap();
                    stream.write_all(&bytes).await.unwrap();
                };
                tokio::join!(transfer, echo);
                if round==2 {tokio::time::sleep(Duration::from_millis(2200)).await;}
                serving.abort();
                server.close().await;
            }
            tunnel.shutdown().await;
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    #[ignore = "uses external public STUN services"]
    async fn public_stun() {
        let ep = endpoint().await;
        assert!(
            crate::rendezvous::routes(&ep, None)
                .iter()
                .any(SocketAddr::is_ipv4)
        );
        let m = Mapping::discover(&ep, None).await.unwrap();
        assert!(public(&m.address));
    }
}
