//! Encrypted, non-retained address hints only. The public broker is untrusted.
use crate::discovery::Hint;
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
fn public(a: &SocketAddr) -> bool {
    matches!(a, SocketAddr::V6(v) if v.ip().segments()[0] & 0xe000 == 0x2000 && v.ip().segments()[..2] != [0x2001,0xdb8] && v.scope_id()==0 && v.port()!=0)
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
        let candidates: Vec<_> = addresses.iter().copied().filter(public).collect();
        let hint = Hint::callback(local, self.to, &candidates).ok_or_else(invalid)?;
        let mut body = serde_json::to_vec(&hint)?;
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| invalid())?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(self.topic.as_bytes()),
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
        let mut header = vec![];
        string(&mut header, &self.topic);
        let payload = packet.strip_prefix(header.as_slice())?;
        let nonce = aead::Nonce::try_assume_unique_for_key(payload.get(..12)?).ok()?;
        let mut body = payload[12..].to_vec();
        let plain = self
            .key
            .open_in_place(nonce, aead::Aad::from(self.topic.as_bytes()), &mut body)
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
        let n = if a < 128 {
            a as usize
        } else {
            (a & 127) as usize + 128 * s.read_u8().await? as usize
        };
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
    let mut sub = vec![0, 1];
    for p in pairs {
        string(&mut sub, &p.rx.topic);
        sub.push(0)
    }
    send(&mut s, 0x82, &sub).await?;
    let mut ack = vec![0, 1];
    ack.resize(pairs.len() + 2, 0);
    if read(&mut s).await? != (0x90, ack) {
        return Err(invalid());
    }
    Ok(s)
}
pub(crate) fn addresses(ep: &Endpoint) -> Vec<SocketAddr> {
    ep.addr().ip_addrs().copied().filter(public).collect()
}
pub(crate) async fn request(
    key: &DeviceKey,
    ep: &Endpoint,
    peer: DeviceId,
    source: Option<IpAddr>,
) -> Result<Vec<SocketAddr>> {
    let mut pair = Pair::new(key, peer)?;
    let packet = pair.tx.seal(key, &addresses(ep))?;
    let mut stream = connect(std::slice::from_ref(&pair), source).await?;
    send(&mut stream, 0x30, &packet).await?;
    loop {
        let (kind, body) = read(&mut stream).await?;
        if kind == 0x30
            && let Some(addrs) = pair.rx.open(&body)
        {
            return Ok(addrs);
        }
    }
}
pub async fn listen(
    key: Arc<DeviceKey>,
    ep: Endpoint,
    peers: Vec<DeviceId>,
    offer: impl Fn(DeviceId, Vec<SocketAddr>),
) {
    let mut pairs: Vec<_> = peers
        .into_iter()
        .filter_map(|id| Pair::new(&key, id).ok())
        .collect();
    if pairs.is_empty() {
        return;
    }
    while !ep.is_closed() {
        let result: Result<()> = async {
            let mut stream = timeout(Duration::from_secs(15), connect(&pairs, None)).await??;
            eprintln!("Encrypted address listener subscribed");
            let mut waiting = false;
            loop {
                match timeout(Duration::from_secs(18), stream.read_u8()).await {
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
                        for p in &mut pairs {
                            if let Some(addrs) = p.rx.open(&body) {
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
        }
        .await;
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
