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
    alternate: Option<SocketAddr>,
    target: SocketAddr,
}
pub(crate) struct Path {
    pub local: SocketAddr,
    second: Option<SocketAddr>,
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
            let Some(index) = self.0.iter().position(|p| !p.locals().any(&live)) else {
                return false;
            };
            self.0.remove(index);
        }
        self.0.push_back(path);
        true
    }
    pub fn contains(&self, addr: SocketAddr) -> bool {
        self.0.iter().any(|p| p.locals().any(|a| a == addr) && !p.expired())
    }
}
impl Path {
    pub fn locals(&self) -> impl Iterator<Item=SocketAddr> {
        std::iter::once(self.local).chain(self.second)
    }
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
fn mapping_behavior(observed: &[SocketAddr]) -> &'static str {
    match observed {
        [] => "no_response",
        [_] => "insufficient_samples",
        [a,b,..] if a==b => "same_mapping_observed",
        [a,b,..] if a.ip()!=b.ip() => "external_ip_changed",
        _ => "destination_dependent_port",
    }
}

impl Mapping {
    pub fn candidates(&self, multi: bool) -> Vec<SocketAddr> {
        std::iter::once(self.address).chain(self.alternate.filter(|_|multi)).collect()
    }
    pub async fn discover(ep: &Endpoint, source: Option<IpAddr>) -> Result<Self> {
        Self::discover_with_report(ep,source,|_|{}).await
    }
    pub async fn discover_with_report(ep:&Endpoint,source:Option<IpAddr>,report:impl FnOnce(&str))->Result<Self> {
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
        let mut observed = Vec::new();
        for host in [("stun.cloudflare.com", 3478), ("stun.l.google.com", 19302)] {
            let attempt = async {
                let addr = lookup_host(host)
                    .await?
                    .find(public)
                    .ok_or(ErrorKind::AddrNotAvailable)?;
                probe(&socket, addr).await
            };
            if let Ok(Ok(address)) = timeout(Duration::from_millis(1600), attempt).await {
                if address.port() >= 1024 { observed.push(address); }
            }
        }
        let reason = mapping_behavior(&observed);
        report(reason);
        tracing::info!(target:"tm_workgroup::diagnostics",event="nas_ipv4_mapping",reason);
        let address = *observed.first().ok_or(ErrorKind::TimedOut)?;
        Ok(Self { socket, target, address, alternate: observed.get(1).copied().filter(|a|*a!=address) })
    }

    // Only the exact public tuples in a signed offer can receive or supply packets.
    pub async fn open(self, remote: &[SocketAddr], round: Option<u32>) -> Result<Path> {
        if !(1..=2).contains(&remote.len()) || remote.iter().any(|a|
            !public(a) || a.port()<1024 || *a==self.address || Some(*a)==self.alternate)
            || remote.windows(2).any(|p|p[0]==p[1]) {
            return Err(ErrorKind::InvalidInput.into());
        }
        self.bridge_observed(remote, round).await
    }

    #[cfg(test)]
    pub(crate) async fn bridge(self, remote: SocketAddr) -> Result<Path> {
        self.bridge_all(&[remote]).await
    }

    #[cfg(test)]
    async fn bridge_all(self, remote: &[SocketAddr]) -> Result<Path> {
        self.bridge_observed(remote, None).await
    }

    async fn bridge_observed(self, remote: &[SocketAddr], round: Option<u32>) -> Result<Path> {
        // Separate loopback endpoints keep QUIC path validation independent.
        let outer=self.socket;
        let mut inner=Vec::new();
        for _ in remote {
            let socket=UdpSocket::bind((Ipv4Addr::LOCALHOST,0)).await?;
            socket.connect(self.target).await?;
            inner.push(socket);
        }
        let local=inner[0].local_addr()?;
        let second=inner.get(1).map(UdpSocket::local_addr).transpose()?;
        let remote=remote.to_vec();
        let task=tokio::spawn(async move {
            let (mut inbound,mut first,mut other)=([0;2048],[0;2048],[0;2048]);
            let mut punch=tokio::time::interval(Duration::from_millis(250));
            punch.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut left=8;
            let mut stats=Window::default();
            stats.round=round;
            let report=Instant::now()+Duration::from_secs(8);
            let mut deadline=Instant::now()+Duration::from_secs(30);
            loop {
                tokio::select! {
                    _=tokio::time::sleep_until(deadline)=>break,
                    _=tokio::time::sleep_until(report),if stats.round.is_some()=>stats.emit("8s"),
                    _=punch.tick(),if left>0=>{
                        left-=1;
                        for addr in &remote { stats.sent(true,outer.send_to(&[0],addr).await); }
                    }
                    result=outer.recv_from(&mut inbound)=>match result {
                        Ok((n,from))=>{
                            if let Some(i)=stats.route(&remote,from,&inbound[..n]){
                                let result=inner[i].send(&inbound[..n]).await;
                                if stats.round.is_some() {
                                    if result.is_ok(){stats.forwarded+=1}else{stats.forward_err+=1}
                                }
                            }
                        }
                        Err(e)=>{
                            if stats.round.is_some(){stats.rx_err+=1}
                            if !transient(&e){break}
                        }
                    },
                    result=inner[0].recv(&mut first)=>match result {
                        Ok(n)=>{ deadline=Instant::now()+Duration::from_secs(90); stats.sent(false,outer.send_to(&first[..n],remote[0]).await); }
                        Err(e) if !transient(&e)=>break,
                        _=>{}
                    },
                    result=async {inner[1].recv(&mut other).await},if second.is_some()=>match result {
                        Ok(n)=>{ deadline=Instant::now()+Duration::from_secs(90); stats.sent(false,outer.send_to(&other[..n],remote[1]).await); }
                        Err(e) if !transient(&e)=>break,
                        _=>{}
                    }
                }
            }
        });
        Ok(Path{local,second,task})
    }
}
// Only a short digest of the encrypted request links the two diagnostic windows.
#[derive(Default)]
struct Window {
    round: Option<u32>,
    tx_probe: u64,
    tx_data: u64,
    tx_err: u64,
    rx_probe: u64,
    rx_data: u64,
    rx_err: u64,
    wrong_port: u64,
    foreign: u64,
    short: u64,
    forwarded: u64,
    forward_err: u64,
}

impl Window {
    fn sent(&mut self, probe: bool, result: io::Result<usize>) {
        if self.round.is_none() { return }
        match result {
            Err(_) => self.tx_err += 1,
            Ok(_) if probe => self.tx_probe += 1,
            Ok(_) => self.tx_data += 1,
        }
    }

    fn route(&mut self, peers: &[SocketAddr], from: SocketAddr, data: &[u8]) -> Option<usize> {
        let index = peers.iter().position(|a| *a == from);
        if self.round.is_some() {
            match index {
                None if peers.iter().any(|a| a.ip() == from.ip()) => self.wrong_port += 1,
                None => self.foreign += 1,
                Some(_) if data == [0] => self.rx_probe += 1,
                Some(_) if data.len() < 16 => self.short += 1,
                Some(_) => self.rx_data += 1,
            }
        }
        index.filter(|_| data.len() >= 16)
    }

    fn emit(&mut self, elapsed: &str) {
        if let Some(id) = self.round.take() {
            use std::io::Write;
            let _ = writeln!(io::stderr(), "udp {id:08x} {elapsed} tx={}/{}/{} rx={}/{}/{} port={} other={} short={} fwd={}/{}",
                self.tx_probe, self.tx_data, self.tx_err, self.rx_probe, self.rx_data,
                self.rx_err, self.wrong_port, self.foreign, self.short, self.forwarded, self.forward_err);
        }
    }
}

impl Drop for Window {
    fn drop(&mut self) { self.emit("early"); }
}

#[test]
fn diagnostics_preserve_exact_tuple_filter() {
    let a = "127.0.0.1:4000".parse().unwrap();
    let b = "127.0.0.1:4001".parse().unwrap();
    let mut w = Window::default();
    w.round = Some(1);
    assert_eq!(w.route(&[a], b, &[1;32]), None);
    assert_eq!(w.route(&[a], "127.0.0.2:4000".parse().unwrap(), &[1;32]), None);
    assert_eq!(w.route(&[a], a, &[0]), None);
    assert_eq!(w.route(&[a], a, &[1;15]), None);
    assert_eq!(w.route(&[a,b], b, &[1;16]), Some(1));
    assert_eq!((w.wrong_port,w.foreign,w.rx_probe,w.short,w.rx_data),(1,1,1,1,1));
    w.sent(true, Ok(1));
    w.sent(false, Ok(1200));
    w.sent(false, Err(ErrorKind::Other.into()));
    assert_eq!((w.tx_probe,w.tx_data,w.tx_err),(1,1,1));
    w.emit("test");
    assert!(w.round.is_none());
    assert_eq!(w.route(&[a], a, &[1;16]), Some(0));
    assert_eq!(w.rx_data,1);
}

fn transient(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        ErrorKind::ConnectionReset | ErrorKind::ConnectionRefused | ErrorKind::Interrupted
    )
}

#[cfg(test)]
pub(crate) mod tests {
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

    #[test]
    fn nat_observations_distinguish_partial_samples_and_ports() {
        let a="8.8.8.8:3265".parse().unwrap();
        let b="8.8.8.8:3266".parse().unwrap();
        let c="1.1.1.1:3265".parse().unwrap();
        assert_eq!(mapping_behavior(&[]),"no_response");
        assert_eq!(mapping_behavior(&[a]),"insufficient_samples");
        assert_eq!(mapping_behavior(&[a,a]),"same_mapping_observed");
        assert_eq!(mapping_behavior(&[a,b]),"destination_dependent_port");
        assert_eq!(mapping_behavior(&[a,c]),"external_ip_changed");
    }

    #[tokio::test]
    async fn two_candidates_reject_unlisted_sender_and_preserve_return_path() {
        let bind=||UdpSocket::bind("127.0.0.1:0");
        let (a,b,c,receiver)=(bind().await.unwrap(),bind().await.unwrap(),bind().await.unwrap(),bind().await.unwrap());
        let socket=bind().await.unwrap();
        let address=socket.local_addr().unwrap();
        let path=Mapping{socket,address,alternate:None,target:receiver.local_addr().unwrap()}
            .bridge_all(&[a.local_addr().unwrap(),b.local_addr().unwrap()]).await.unwrap();
        c.send_to(&[9;32],address).await.unwrap();
        b.send_to(&[2;32],address).await.unwrap();
        let mut buf=[0u8;32];
        let (_,src)=timeout(Duration::from_secs(2),receiver.recv_from(&mut buf)).await.unwrap().unwrap();
        assert_eq!(buf,[2;32]);
        assert_eq!(Some(src),path.second);
        receiver.send_to(&[3;32],src).await.unwrap();
        timeout(Duration::from_secs(2),async {
            loop {let (n,from)=b.recv_from(&mut buf).await.unwrap(); if n==32 {assert_eq!(from,address);assert_eq!(buf,[3;32]);break}}
        }).await.unwrap();
    }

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
            alternate: None,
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
    pub(crate) async fn mapping(ep: &Endpoint) -> Mapping {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = socket.local_addr().unwrap();
        let target = SocketAddr::from((Ipv4Addr::LOCALHOST, ep.bound_sockets()[0].port()));
        Mapping {
            alternate: None,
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
            let tunnel=run_forward(client.clone(),id,vec![],Arc::new(Inbox::default()),true,false,
                move |_|match *observed.borrow(){
                    0=>vec![],
                    n=>vec![SocketAddr::from(([10,42,n,2],0))]
                },move |v4|{
                    let rx=rx.clone();
                    async move{
                        assert!(v4);
                        let path=rx.lock().await.recv().await.unwrap();
                        Ok((path.locals().collect(),Some(path)))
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
                // First choice blackholes packets on the second network.
                let sink=UdpSocket::bind("127.0.0.1:0").await.unwrap();
                let ca = if round==2 {a.bridge_all(&[sink.local_addr().unwrap(),bb]).await.unwrap()}
                    else {a.bridge(bb).await.unwrap()};
                let sb = b.bridge(aa).await.unwrap();
                tx.send(ca).await.unwrap();
                // Third round loses the old connection but retains the DHCP address.
                route.send_replace(round.min(2));
                let incoming=server.accept().await.unwrap();
                assert!(matches!(incoming.remote_addr(),iroh::endpoint::IncomingAddr::Ip(a) if a==sb.local),"round {round} incoming {:?} expected {}",incoming.remote_addr(),sb.local);
                let conn = incoming.await.unwrap();
                assert_eq!(conn.remote_id(), client.id());
                crate::nas_tunnel::announce_callback(&conn).await.unwrap();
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
        let m = Mapping::discover_with_report(&ep, None, |reason| eprintln!("NAT observation: {reason}")).await.unwrap();
        assert!(public(&m.address));
        assert!(m.candidates(true).iter().all(public));
    }
}
