//! Encrypted, non-retained address hints only. The public broker is untrusted.
use crate::discovery::Hint;
use crate::ipv4_path::{self, Mapping, Path};
use curve25519_dalek::edwards::CompressedEdwardsY;
use iroh::Endpoint;
use ring::{aead, digest, hmac};
use std::{
    io::{self, ErrorKind, Result},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tm_core::device::DeviceId;
use tm_identity::device_key::DeviceKey;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    client::TlsStream,
    rustls::{ClientConfig, RootCertStore, crypto::ring as tls_ring},
};
use zeroize::Zeroizing;

const HOST: &str = "broker.emqx.io";
type Stream = TlsStream<TcpStream>;
fn invalid() -> io::Error {
    ErrorKind::InvalidData.into()
}
pub(crate) fn public(a: &SocketAddr) -> bool {
    (ipv4_path::public(a) && a.port() >= 1024)
        || matches!(a, SocketAddr::V6(v) if v.ip().segments()[0] & 0xe000 == 0x2000 && v.ip().segments()[..2] != [0x2001,0xdb8] && v.scope_id()==0 && v.port()!=0)
}
struct Channel {
    topic: String,
    key: aead::LessSafeKey,
    from: DeviceId,
    to: DeviceId,
    last: i64,
}
impl Channel {
    fn new(local: &DeviceKey, peer: DeviceId, send: bool) -> Result<Self> {
        let point = CompressedEdwardsY(*peer.as_bytes())
            .decompress()
            .ok_or_else(invalid)?;
        if point.is_small_order()
            || !point.is_torsion_free()
            || point.compress().as_bytes() != peer.as_bytes()
            || local.device_id() == peer
        {
            return Err(invalid());
        }
        let hash = digest::digest(&digest::SHA512, &*local.to_seed_bytes());
        let shared = Zeroizing::new(
            point
                .to_montgomery()
                .mul_clamped(hash.as_ref()[..32].try_into().unwrap())
                .to_bytes(),
        );
        if *shared == [0; 32] {
            return Err(invalid());
        }
        let (from, to) = if send {
            (local.device_id(), peer)
        } else {
            (peer, local.device_id())
        };
        let secret = hmac::Key::new(hmac::HMAC_SHA256, &*shared);
        let derive = |label: &[u8]| {
            let mut ctx = hmac::Context::with_key(&secret);
            ctx.update(b"tm-nas-address-v1");
            ctx.update(label);
            ctx.update(from.as_bytes());
            ctx.update(to.as_bytes());
            ctx.sign()
        };
        let topic = data_encoding::HEXLOWER.encode(derive(b"topic").as_ref());
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::CHACHA20_POLY1305, derive(b"key").as_ref())
                .map_err(|_| invalid())?,
        );
        Ok(Self {
            topic,
            key,
            from,
            to,
            last: 0,
        })
    }
    fn seal(&self, local: &DeviceKey, addresses: &[SocketAddr]) -> Result<Vec<u8>> {
        self.seal_bound(local, addresses, &[])
    }
    fn seal_bound(
        &self,
        local: &DeviceKey,
        addresses: &[SocketAddr],
        request: &[u8],
    ) -> Result<Vec<u8>> {
        let candidates: Vec<_> = addresses.iter().copied().filter(public).collect();
        let hint = Hint::callback(local, self.to, &candidates).ok_or_else(invalid)?;
        let mut body = serde_json::to_vec(&hint)?;
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| invalid())?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from([self.topic.as_bytes(), request].concat()),
                &mut body,
            )
            .map_err(|_| invalid())?;
        let mut packet = Vec::new();
        string(&mut packet, &self.topic);
        packet.extend(nonce);
        packet.extend(body);
        Ok(packet)
    }
    fn open(&mut self, packet: &[u8]) -> Option<Vec<SocketAddr>> {
        self.open_bound(packet, &[])
    }
    fn open_bound(&mut self, packet: &[u8], request: &[u8]) -> Option<Vec<SocketAddr>> {
        let mut header = vec![];
        string(&mut header, &self.topic);
        let payload = packet.strip_prefix(header.as_slice())?;
        let nonce = aead::Nonce::try_assume_unique_for_key(payload.get(..12)?).ok()?;
        let mut body = payload[12..].to_vec();
        let plain = self
            .key
            .open_in_place(
                nonce,
                aead::Aad::from([self.topic.as_bytes(), request].concat()),
                &mut body,
            )
            .ok()?;
        let h: Hint = serde_json::from_slice(plain).ok()?;
        if h.device != self.from
            || !h.valid_callback(self.to)
            || h.issued <= self.last
            || !h.addresses.iter().all(public)
        {
            return None;
        }
        self.last = h.issued;
        Some(h.addresses)
    }
}
fn string(out: &mut Vec<u8>, s: &str) {
    out.extend((s.len() as u16).to_be_bytes());
    out.extend(s.as_bytes())
}
async fn send(s: &mut Stream, kind: u8, data: &[u8]) -> Result<()> {
    let mut n = data.len();
    if n > 4608 {
        return Err(invalid());
    }
    let mut buf = vec![kind];
    while n >= 128 {
        buf.push((n as u8 & 127) | 128);
        n >>= 7
    }
    buf.push(n as u8);
    buf.extend(data);
    timeout(Duration::from_secs(5), async {
        s.write_all(&buf).await?;
        s.flush().await
    })
    .await??;
    Ok(())
}
async fn read(s: &mut Stream) -> Result<(u8, Vec<u8>)> {
    let kind = s.read_u8().await?;
    read_body(s, kind).await
}
async fn read_body(s: &mut Stream, kind: u8) -> Result<(u8, Vec<u8>)> {
    timeout(Duration::from_secs(5), async {
        let a = s.read_u8().await?;
        let mut n: usize = 0;
        let mut shift = 0u32;
        let mut bytes = 0;
        loop {
            let byte = if bytes == 0 { a } else { s.read_u8().await? };
            bytes += 1;
            n |= ((byte & 127) as usize) << shift;
            if byte & 128 == 0 {
                break;
            }
            shift += 7;
            if bytes >= 4 {
                // MQTT 变长整数最多 4 字节；仍有延续位说明帧格式错误。
                return Err(invalid());
            }
        }
        if n > 4096 {
            return Err(invalid());
        }
        let mut body = vec![0; n];
        s.read_exact(&mut body).await?;
        Ok((kind, body))
    })
    .await?
}
struct Pair {
    rx: Channel,
    tx: Channel,
}
impl Pair {
    fn new(k: &DeviceKey, p: DeviceId) -> Result<Self> {
        Ok(Self {
            rx: Channel::new(k, p, false)?,
            tx: Channel::new(k, p, true)?,
        })
    }
}
async fn connect(pairs: &[Pair], source: Option<IpAddr>) -> Result<Stream> {
    let tls = ClientConfig::builder_with_provider(Arc::new(tls_ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|_| invalid())?
        .with_root_certificates(RootCertStore::from_iter(
            webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
        ))
        .with_no_client_auth();
    let tcp = if let Some(ip) = source {
        let dest = tokio::net::lookup_host((HOST, 8883))
            .await?
            .find(|d| d.is_ipv4() == ip.is_ipv4())
            .ok_or_else(invalid)?;
        let socket = if dest.is_ipv4() {
            tokio::net::TcpSocket::new_v4()?
        } else {
            tokio::net::TcpSocket::new_v6()?
        };
        socket.bind((ip, 0).into())?;
        socket.connect(dest).await?
    } else {
        TcpStream::connect((HOST, 8883)).await?
    };
    let mut s = TlsConnector::from(Arc::new(tls))
        .connect(HOST.try_into().map_err(|_| invalid())?, tcp)
        .await?;
    let mut id = [0; 10];
    getrandom::fill(&mut id).map_err(|_| invalid())?;
    let mut packet = b"\0\x04MQTT\x04\x02\0\x2d".to_vec();
    string(&mut packet, &data_encoding::HEXLOWER.encode(&id));
    send(&mut s, 0x10, &packet).await?;
    if read(&mut s).await? != (0x20, vec![0, 0]) {
        return Err(invalid());
    }
    // 每个订阅帧受 send 的 4608 字节上限约束：每对 topic 占 2+64+1=67 字节。
    // 设备数上限为 MAX_MEMBERS(128)，单帧最多 68 对，超过会整帧被拒；分批订阅。
    const MAX_SUBSCRIBE_PAIRS: usize = 64;
    for (batch, chunk) in pairs.chunks(MAX_SUBSCRIBE_PAIRS).enumerate() {
        let packet_id = (batch as u16 + 1).to_be_bytes();
        let mut sub = packet_id.to_vec();
        for p in chunk {
            string(&mut sub, &p.rx.topic);
            sub.push(0)
        }
        send(&mut s, 0x82, &sub).await?;
        let mut ack = packet_id.to_vec();
        ack.resize(2 + chunk.len(), 0);
        if read(&mut s).await? != (0x90, ack) {
            return Err(invalid());
        }
    }
    Ok(s)
}
fn addresses(ep: &Endpoint) -> Vec<SocketAddr> {
    ep.addr()
        .ip_addrs()
        .copied()
        .filter(|a| a.is_ipv6() && public(a))
        .collect()
}
pub(crate) fn routes(ep: &Endpoint, source: Option<IpAddr>) -> Vec<SocketAddr> {
    let mut routes = addresses(ep);
    if !source.is_some_and(|a| a.is_ipv6())
        && ep
            .bound_sockets()
            .iter()
            .any(|a| a.is_ipv4() && a.ip().is_unspecified())
    {
        routes.extend(
            source
                .map(|ip| SocketAddr::new(ip, 0))
                .or_else(ipv4_path::route),
        );
    }
    routes
}
pub(crate) async fn request(
    key: &DeviceKey,
    ep: &Endpoint,
    peer: DeviceId,
    source: Option<IpAddr>,
    try_v4: bool,
    multi: bool,
) -> Result<(Vec<SocketAddr>, Option<Path>)> {
    let mut pair = Pair::new(key, peer)?;
    let mut addrs = addresses(ep);
    let try_v4 = try_v4 && ipv4_path::stun_enabled();
    if addrs.is_empty() && !ipv4_path::stun_enabled(){return Err(ErrorKind::AddrNotAvailable.into())}
    let bind = source
        .or_else(|| (try_v4 || addrs.is_empty()).then_some(std::net::Ipv4Addr::UNSPECIFIED.into()));
    let mut stream = connect(std::slice::from_ref(&pair), bind).await?;
    let mapping = if try_v4 || addrs.is_empty() {
        match Mapping::discover(ep, source).await {
            Ok(m) => {
                addrs = m.candidates(multi);
                Some(m)
            }
            Err(e) if addrs.is_empty() => return Err(e),
            Err(_) => None,
        }
    } else {
        None
    };
    let packet = pair.tx.seal(key, &addrs)?;
    send(&mut stream, 0x30, &packet).await?;
    loop {
        let (kind, body) = read(&mut stream).await?;
        if kind != 0x30 {
            continue;
        }
        if mapping.is_some() {
            // Bind the encrypted answer to this exact request, including its random nonce.
            if let Some(v) = pair.rx.open_bound(&body, &packet)
                && v.iter().all(SocketAddr::is_ipv4)
            {
                let path = mapping.ok_or_else(invalid)?.open(&v, udp_round(&packet)).await?;
                return Ok((path.locals().collect(), Some(path)));
            }
        } else if let Some(v) = pair.rx.open(&body)
            && v.iter().all(SocketAddr::is_ipv6)
        {
            return Ok((v, None));
        }
    }
}
pub(crate) async fn dial_reverse(ep:&Endpoint, peer:DeviceId, locals:Vec<SocketAddr>)->Option<iroh::endpoint::Connection> {
    let dest=crate::nas_tunnel::destination(peer,locals.clone()).ok()?;
    let conn=timeout(Duration::from_secs(5),ep.connect(dest,crate::nas_tunnel::ALPN)).await.ok()?.ok()?;
    // iroh may already know a different path to this device.
    let verified=timeout(Duration::from_secs(2),async {
        loop {
            if conn.close_reason().is_some(){return false}
            if conn.paths().iter().any(|p|p.is_selected() &&
                matches!(p.remote_addr(),iroh::TransportAddr::Ip(a) if locals.contains(a))) {return true}
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap_or(false);
    if !verified {
        #[cfg(test)]
        eprintln!("expected {:?}, paths {:?}, closed {:?}",locals, conn.paths().iter().map(|p|(p.remote_addr().clone(),p.is_selected())).collect::<Vec<_>>(),conn.close_reason());
        conn.close(0u8.into(),b"unexpected reverse route");
        return None;
    }
    Some(conn)
}

pub async fn listen(
    key: Arc<DeviceKey>,
    ep: Endpoint,
    mut peers: tokio::sync::watch::Receiver<Vec<DeviceId>>,
    offer: impl Fn(DeviceId, Vec<SocketAddr>),
    live: impl Fn(DeviceId, SocketAddr) -> bool + Clone + Send + 'static,
    admitted: tokio::sync::mpsc::Sender<iroh::endpoint::Connection>,
) {
    let mut pairs: Vec<Pair> = Vec::new();
    let mut paths = std::collections::HashMap::<DeviceId, ipv4_path::Paths>::new();
    while !ep.is_closed() {
        let devices=peers.borrow_and_update().clone();
        paths.retain(|id,_|devices.contains(id));
        pairs.retain(|p|devices.contains(&p.rx.from));
        for id in devices {
            if !pairs.iter().any(|p|p.rx.from==id) && let Ok(pair)=Pair::new(&key,id){
                pairs.push(pair);
            }
        }
        let subscription = async {
            if pairs.is_empty(){return Err(invalid())}
            let mut stream = timeout(Duration::from_secs(15), connect(&pairs, None)).await??;
            eprintln!("Encrypted address listener subscribed");
            let mut waiting = false;
            let mut reverse = tokio::task::JoinSet::new();
            let mut probes =
                tokio::task::JoinSet::<(usize, Vec<u8>, Vec<SocketAddr>, Result<Mapping>)>::new();
            let mut pending = std::collections::HashSet::new();
            loop {
                let frame = tokio::select! {
                    value=timeout(Duration::from_secs(18),stream.read_u8())=>value,
                    Some(result)=reverse.join_next(),if !reverse.is_empty()=>{
                        let (index,conn)=result.map_err(io::Error::other)?;
                        pending.remove(&index);
                        if let Some(conn)=conn {let _=admitted.try_send(conn);}
                        continue
                    },
                    Some(result)=probes.join_next(),if !probes.is_empty()=>{
                        let (index,body,remote,mapping)=result.map_err(io::Error::other)?;
                        pending.remove(&index);
                        let p=&pairs[index];
                        if let Ok(mapping)=mapping
                            && let Ok(reply)=p.tx.seal_bound(&key,&mapping.candidates(remote.len()>1),&body)
                            && let Ok(path)=mapping.open(&remote,udp_round(&body)).await
                        {
                            let peer=p.rx.from;
                            let locals:Vec<_>=path.locals().collect();
                            if !paths.entry(peer).or_default().add(path,|addr|live(peer,addr)) {continue}
                            send(&mut stream,0x30,&reply).await?;
                            // Only dial short-lived local bridges for the signed peer.
                            // A reverse connection still goes through NAS admission.
                            if reverse.len()<8 {
                                let ep=ep.clone();
                                let live=live.clone();
                                pending.insert(index);
                                reverse.spawn(async move {
                                    tokio::time::sleep(Duration::from_millis(900)).await;
                                    if locals.iter().any(|addr|live(peer,*addr)) {return (index,None)}
                                    (index,dial_reverse(&ep,peer,locals).await)
                                });
                            }
                        }
                        continue
                    }
                };
                match frame {
                    Err(_) if !waiting => {
                        send(&mut stream, 0xc0, &[]).await?;
                        waiting = true;
                    }
                    Err(_) => return Err(ErrorKind::TimedOut.into()),
                    Ok(frame) => {
                        let (kind, body) = read_body(&mut stream, frame?).await?;
                        waiting = false;
                        if kind != 0x30 {
                            continue;
                        }
                        for (index, p) in pairs.iter_mut().enumerate() {
                            if let Some(addrs) = p.rx.open(&body) {
                                if (1..=2).contains(&addrs.len()) && addrs.iter().all(SocketAddr::is_ipv4)
                                {
                                    if ipv4_path::stun_enabled() && pending.len() < 8 && pending.insert(index) {
                                        let ep = ep.clone();
                                        let remote = addrs;
                                        probes.spawn(async move {
                                            (
                                                index,
                                                body,
                                                remote,
                                                Mapping::discover_with_report(&ep, None,|reason|eprintln!("NAS IPv4 mapping: {reason}")).await,
                                            )
                                        });
                                    }
                                    break;
                                }
                                if !addrs.iter().all(SocketAddr::is_ipv6) {
                                    break;
                                }
                                offer(p.rx.from, addrs);
                                if let Ok(packet) = p.tx.seal(&key, &addresses(&ep)) {
                                    send(&mut stream, 0x30, &packet).await?;
                                    eprintln!("Verified encrypted address request and sent reply");
                                }
                                break;
                            }
                        }
                    }
                }
            }
        };
        let result:Result<()>=tokio::select!{
            changed=peers.changed()=>{if changed.is_err(){return} continue},
            result=subscription=>result,
            _=ep.closed()=>return,
        };
        if let Err(e) = result {
            eprintln!("Address listener retry: {:?}", e.kind())
        }
        tokio::time::sleep(Duration::from_secs(8)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mapped_reply_only_opens_for_original_request() {
        let a = DeviceKey::generate();
        let b = DeviceKey::generate();
        let mut client = Pair::new(&a, b.device_id()).unwrap();
        let mut server = Pair::new(&b, a.device_id()).unwrap();
        let addr = "8.8.8.8:34789".parse().unwrap();
        let req = client.tx.seal(&a, &[addr]).unwrap();
        assert_eq!(server.rx.open(&req), Some(vec![addr]));
        let reply = server.tx.seal_bound(&b, &[addr], &req).unwrap();
        assert!(client.rx.open(&reply).is_none());
        let next = client.tx.seal(&a, &[addr]).unwrap();
        assert!(client.rx.open_bound(&reply, &next).is_none());
        assert_eq!(client.rx.open_bound(&reply, &req), Some(vec![addr]));
        assert!(client.rx.open_bound(&reply, &req).is_none());
        for a in [
            "100.64.0.1:5555",
            "127.0.0.1:5555",
            "192.0.2.1:5555",
            "8.8.8.8:80",
            "10.1.2.3:4321",
        ] {
            assert!(!public(&a.parse().unwrap()));
        }
    }
    #[test]
    fn private_pair_rejects_replays_tampering_wrong_direction_and_wrong_identity() {
        let a = DeviceKey::generate();
        let b = DeviceKey::generate();
        let c = DeviceKey::generate();
        let tx = Channel::new(&a, b.device_id(), true).unwrap();
        let mut rx = Channel::new(&b, a.device_id(), false).unwrap();
        let addr = "[2606:4700::1]:18765".parse().unwrap();
        let packet = tx.seal(&a, &[addr]).unwrap();
        assert!(!String::from_utf8_lossy(&packet).contains("2606:4700"));
        let mut tampered = packet.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(rx.open(&tampered).is_none());
        assert!(rx.open(&tx.seal(&c, &[addr]).unwrap()).is_none());
        assert!(
            Channel::new(&b, c.device_id(), false)
                .unwrap()
                .open(&packet)
                .is_none()
        );
        assert!(
            Channel::new(&a, b.device_id(), false)
                .unwrap()
                .open(&packet)
                .is_none()
        );
        assert_eq!(rx.open(&packet), Some(vec![addr]));
        assert!(rx.open(&packet).is_none());
        for v in [
            "[::1]:80",
            "[fd00::1]:80",
            "[fe80::1]:80",
            "192.168.1.1:80",
            "[2001:db8::1]:80",
            "[2606:4700::1]:0",
        ] {
            assert!(tx.seal(&a, &[v.parse().unwrap()]).is_err());
        }
    }
}


fn udp_round(packet: &[u8]) -> Option<u32> {
    if std::env::var("TM_NAS_UDP_DIAGNOSTICS").as_deref() != Ok("1") {
        return None;
    }
    let hash = digest::digest(&digest::SHA256, packet);
    Some(u32::from_be_bytes(hash.as_ref()[..4].try_into().unwrap()))
}
