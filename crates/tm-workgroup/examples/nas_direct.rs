//! NAS HTTPS transport with a fixed upstream and an explicit device allowlist.

use iroh::{
    Endpoint, TransportAddr,
    endpoint::{Connection, QuicTransportConfig, RelayMode, presets},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    env,
    error::Error,
    fs,
    io::{self, Read, Write},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use tm_core::device::DeviceId;
use tm_identity::device_key::DeviceKey;
use tm_workgroup::{
    discovery::read_nas_hints,
    nas_tunnel::{ALPN, announce_callback, destination, serve_https, valid_candidate},
};
use tokio::{sync::Semaphore, task::JoinSet};
use zeroize::Zeroizing;

const CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DEVICES: usize = 64;
const MAX_PEER_CONNECTIONS: usize = 2;
const ADDRESS_LIFETIME: u64 = 24 * 60 * 60;
const HINT_LIFETIME: u64 = 60;
const HINT_RETRY_INTERVAL: u64 = 8;
const HINT_MAX_ATTEMPTS: u8 = 3;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Peer {
    device_id: DeviceId,
    #[serde(default)]
    addresses: Vec<SocketAddr>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SeenAddress {
    address: SocketAddr,
    seen: u64,
}

type Observations = BTreeMap<DeviceId, Vec<SeenAddress>>;
type Peers = BTreeMap<DeviceId, Vec<SocketAddr>>;
type Connections = BTreeMap<DeviceId, Vec<Connection>>;

struct OfferedAddress {
    address: SocketAddr,
    seen: u64,
    attempts: u8,
    last_attempt: u64,
}

fn read_limited(path: &Path) -> io::Result<Vec<u8>> {
    const MAX: usize = 128 * 1024;
    let mut data = Vec::new();
    fs::File::open(path)?
        .take(MAX as u64 + 1)
        .read_to_end(&mut data)?;
    if data.len() > MAX {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "NAS configuration too large",
        ));
    }
    Ok(data)
}

fn publish(dir: &Path, name: &str, bytes: &[u8], replace: bool) -> io::Result<()> {
    let mut temp = NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    let path = dir.join(name);
    if replace {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

fn identity(state: &Path) -> Result<DeviceKey, Box<dyn Error>> {
    let key_path = state.join("device.key");
    match fs::File::open(&key_path) {
        Ok(mut file) => {
            let mut seed = Zeroizing::new([0; 32]);
            if file.metadata()?.len() != 32 {
                return Err("invalid NAS device key".into());
            }
            file.read_exact(&mut *seed)?;
            Ok(DeviceKey::from_seed_bytes(&seed))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if state.join("addresses.json").try_exists()? {
                return Err("missing device.key in an existing NAS transport volume".into());
            }
            let key = DeviceKey::generate();
            publish(state, "device.key", &*key.to_seed_bytes(), false)?;
            Ok(key)
        }
        Err(error) => Err(error.into()),
    }
}

fn backend_address(address: &str) -> Result<SocketAddr, Box<dyn Error>> {
    let backend: SocketAddr = address.parse()?;
    // Requests from the tunnel must still encounter the HTTP service's ordinary
    // remote authentication requirements. The loopback-only acceptance account
    // is reserved for local tests in the HTTPS service container.
    if !matches!(backend, SocketAddr::V4(address) if address.ip().is_private() && address.port() == 18766)
    {
        return Err("NAS HTTPS backend must be a private LAN IPv4 address on TCP 18766".into());
    }
    Ok(backend)
}

fn peers(config: &Path) -> Result<Peers, Box<dyn Error>> {
    let entries: Vec<Peer> = serde_json::from_slice(&read_limited(config)?)?;
    if entries.is_empty() || entries.len() > MAX_DEVICES {
        return Err("configure between 1 and 64 permitted device IDs".into());
    }
    let mut allowed = BTreeMap::new();
    for entry in entries {
        destination(entry.device_id, entry.addresses.clone())?;
        if entry.addresses.iter().any(|a| a.ip().is_loopback())
            || allowed.insert(entry.device_id, entry.addresses).is_some()
        {
            return Err("duplicate device ID or invalid callback address".into());
        }
    }
    Ok(allowed)
}

fn age_limit() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn remember(state: &Path, known: &Mutex<Observations>, peer: DeviceId, address: SocketAddr) {
    let now = age_limit();
    let mut known = known.lock().unwrap();
    let entries = known.entry(peer).or_default();
    if entries
        .iter()
        .any(|item| item.address == address && now.saturating_sub(item.seen) < 60 * 60)
    {
        return;
    }
    entries.retain(|item| {
        item.address != address && now.saturating_sub(item.seen) <= ADDRESS_LIFETIME
    });
    entries.insert(0, SeenAddress { address, seen: now });
    entries.truncate(4);
    let result = serde_json::to_vec(&*known)
        .map_err(io::Error::other)
        .and_then(|data| publish(state, "addresses.json", &data, true));
    if let Err(error) = result {
        eprintln!("NAS callback address cache write failed: {error}");
    }
}

struct State {
    path: PathBuf,
    public: DeviceId,
    allowed: Mutex<Peers>,
    known: Mutex<Observations>,
    offered: Mutex<BTreeMap<DeviceId, Vec<OfferedAddress>>>,
    live: Mutex<Connections>,
    backend: SocketAddr,
    streams: Arc<Semaphore>,
}

impl State {
    fn callback(&self, peer: DeviceId) -> Vec<SocketAddr> {
        let mut addresses = Vec::new();
        let now = age_limit();
        if let Some(learned) = self.offered.lock().unwrap().get_mut(&peer) {
            learned.retain(|item| now.saturating_sub(item.seen) <= HINT_LIFETIME);
            addresses.extend(learned.iter().map(|entry| entry.address));
        }
        if let Some(learned) = self.known.lock().unwrap().get(&peer) {
            for entry in learned {
                if entry.seen <= now
                    && now - entry.seen <= ADDRESS_LIFETIME
                    && !addresses.contains(&entry.address)
                {
                    addresses.push(entry.address);
                }
            }
        }
        for address in self.allowed.lock().unwrap().get(&peer).into_iter().flatten() {
            if !addresses.contains(address) {
                addresses.push(*address);
            }
        }
        addresses.truncate(8);
        addresses
    }

    fn offer(&self, hints: Vec<(DeviceId, SocketAddr)>) {
        let now = age_limit();
        let mut offered = self.offered.lock().unwrap();
        for (peer, address) in hints {
            if !self.allowed.lock().unwrap().contains_key(&peer)
                || !valid_candidate(address)
                || address.ip().is_loopback()
            {
                continue;
            }
            let entries = offered.entry(peer).or_default();
            entries.retain(|item| now.saturating_sub(item.seen) <= HINT_LIFETIME);
            if entries.iter().any(|entry| entry.address == address) {
                continue;
            }
            entries.insert(
                0,
                OfferedAddress {
                    address,
                    seen: now,
                    attempts: 0,
                    last_attempt: 0,
                },
            );
            entries.truncate(4);
        }
    }

    fn current_paths(&self, peer: DeviceId) -> Vec<Option<SocketAddr>> {
        self.live
            .lock()
            .unwrap()
            .get(&peer)
            .iter()
            .flat_map(|connections| connections.iter())
            .filter(|conn| conn.close_reason().is_none() && !conn.paths().iter().any(|p|p.is_relay()))
            .map(selected_address)
            .collect()
    }

    fn next_probe(&self, peer: DeviceId, active: &[Option<SocketAddr>]) -> Option<SocketAddr> {
        let mut offered = self.offered.lock().unwrap();
        let entries = offered.get_mut(&peer)?;
        let now = age_limit();
        entries.retain(|entry| now.saturating_sub(entry.seen) <= HINT_LIFETIME);
        let next = entries.iter_mut().find(|entry| {
            entry.attempts < HINT_MAX_ATTEMPTS
                && (entry.attempts == 0
                    || now.saturating_sub(entry.last_attempt) >= HINT_RETRY_INTERVAL)
                && !active.contains(&Some(entry.address))
        })?;
        next.attempts += 1;
        next.last_attempt = now;
        Some(next.address)
    }

    fn verified(&self, peer: DeviceId, address: SocketAddr) {
        let mut offered = self.offered.lock().unwrap();
        if let Some(entry) = offered
            .get_mut(&peer)
            .and_then(|entries| entries.iter_mut().find(|e| e.address == address))
        {
            entry.attempts = HINT_MAX_ATTEMPTS;
        }
    }

    async fn serve(self: Arc<Self>, conn: Connection) {
        let peer = DeviceId::from_bytes(*conn.remote_id().as_bytes());
        if conn.alpn() != ALPN {
            conn.close(1u8.into(), b"unregistered NAS client");
            return;
        }
        {
            let mut live = self.live.lock().unwrap();
            if !self.allowed.lock().unwrap().contains_key(&peer) {
                conn.close(1u8.into(), b"unregistered NAS client");
                return;
            }
            let connections = live.entry(peer).or_default();
            connections.retain(|connection| connection.close_reason().is_none());
            let relay=conn.paths().iter().any(|p|p.is_relay());
            // A stale direct connection must not consume the relay budget or prevent direct recovery.
            if connections.iter().filter(|c|c.paths().iter().any(|p|p.is_relay())==relay).count() >= MAX_PEER_CONNECTIONS {
                conn.close(1u8.into(), b"too many NAS connections");
                return;
            }
            connections.push(conn.clone());
        }
        // Confirm allowlist and connection capacity before a roaming client
        // switches away from an existing session.
        let ready = announce_callback(&conn).await.is_ok();
        if ready {
            if conn.paths().iter().any(|p|p.is_relay()){
                serve_https(conn.clone(),self.backend,self.streams.clone()).await;
            }else{self.bridge_and_learn(conn.clone(), peer).await;}
        } else {
            conn.close(1u8.into(), b"NAS callback not ready");
        }
        if let Some(connections) = self.live.lock().unwrap().get_mut(&peer) {
            connections.retain(|connection| connection.stable_id() != conn.stable_id());
        }
    }

    async fn bridge_and_learn(&self, conn: Connection, peer: DeviceId) {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        let serving = serve_https(conn.clone(), self.backend, self.streams.clone());
        tokio::pin!(serving);
        let mut hints = JoinSet::new();
        loop {
            tokio::select! {
                () = &mut serving => break,
                stream = conn.accept_uni(), if hints.len() < 2 => {
                    let Ok(stream) = stream else { break };
                    let service = self.public;
                    hints.spawn(async move {
                        tokio::time::timeout(CONNECTION_TIMEOUT, read_nas_hints(stream, peer, service))
                            .await.unwrap_or_default()
                    });
                }
                result = hints.join_next(), if !hints.is_empty() => {
                    if let Some(Ok(hints)) = result {
                        self.offer(hints);
                    }
                }
                _ = interval.tick() => {
                    if let Some(address) = selected_address(&conn) {
                        self.verified(peer, address);
                        remember(&self.path, &self.known, peer, address);
                    }
                }
            }
        }
    }
}

fn selected_address(conn: &Connection) -> Option<SocketAddr> {
    conn.paths()
        .iter()
        .find_map(|path| match path.remote_addr() {
            TransportAddr::Ip(addr)
                if path.is_selected() && valid_candidate(*addr) && !addr.ip().is_loopback() =>
            {
                Some(*addr)
            }
            _ => None,
        })
}

async fn verify_callback_path(conn: &Connection, expected: SocketAddr) -> bool {
    let check = async {
        while selected_address(conn) != Some(expected) {
            if conn.close_reason().is_some() {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        true
    };
    tokio::time::timeout(Duration::from_secs(2), check)
        .await
        .unwrap_or(false)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let path = PathBuf::from(env::var_os("TM_NAS_STATE").unwrap_or_else(|| "/state".into()));
    let config =
        PathBuf::from(env::var_os("TM_NAS_PEERS").unwrap_or_else(|| "/config/peers.json".into()));
    let allowed = peers(&config)?;
    let backend = backend_address(&env::var("TM_NAS_HTTPS_BACKEND")?)?;
    let port = env::var("TM_NAS_PORT")
        .unwrap_or_else(|_| "18765".into())
        .parse::<u16>()?;
    if port == 0 {
        return Err("invalid NAS UDP service port".into());
    }
    let key = Arc::new(identity(&path)?);
    let public = key.device_id();
    if allowed.contains_key(&public) {
        return Err("a NAS service key cannot also be a client".into());
    }
    let mut known: Observations = match read_limited(&path.join("addresses.json")) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
        Err(error) => return Err(error.into()),
    };
    known.retain(|peer, addresses| {
        addresses.retain(|address| {
            valid_candidate(address.address) && !address.address.ip().is_loopback()
        });
        addresses.truncate(4);
        allowed.contains_key(peer) && !addresses.is_empty()
    });
    let state = Arc::new(State {
        path,
        public,
        allowed: Mutex::new(allowed),
        known: Mutex::new(known),
        offered: Mutex::new(BTreeMap::new()),
        live: Mutex::new(BTreeMap::new()),
        backend,
        streams: Arc::new(Semaphore::new(32)),
    });
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(iroh::SecretKey::from_bytes(&key.to_seed_bytes()))
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr((Ipv4Addr::UNSPECIFIED, port))?
        .bind_addr_with_opts(SocketAddr::from((Ipv6Addr::UNSPECIFIED, port)),
            iroh::endpoint::BindOpts::default().set_is_required(false))?
        .transport_config(
            QuicTransportConfig::builder()
                .keep_alive_interval(Duration::from_secs(15))
                .build(),
        )
        .bind()
        .await?;
    println!("TeamManager NAS public device ID {public}. Direct UDP service port {port}.");
    let (members,devices)=tokio::sync::watch::channel(state.allowed.lock().unwrap().keys().copied().collect());
    let (reverse_tx,mut reverse_rx)=tokio::sync::mpsc::channel(8);
    if std::env::var("TM_NAS_SIGNALS").as_deref() == Ok("1") {
        let broker = state.clone();
        let active = state.clone();
        let ep = endpoint.clone();
        tokio::spawn(async move {
            tm_workgroup::rendezvous::listen(key, ep, devices, move |peer, addresses| {
                broker.offer(addresses.into_iter().map(|a| (peer, a)).collect());
            },move |peer,addr|{
                active.live.lock().unwrap().get(&peer).is_some_and(|connections|
                    connections.iter().any(|conn|conn.close_reason().is_none() &&
                        conn.paths().iter().any(|path|path.remote_addr()==&TransportAddr::Ip(addr))))
            },reverse_tx).await;
        });
    }
    let handshakes = Arc::new(Semaphore::new(16));
    let (relay_tx,mut relay_rx)=tokio::sync::mpsc::channel(16);
    let mut listeners=JoinSet::new();
    if env::var("TM_NAS_IROH_RELAY").as_deref()==Ok("1"){
        use tm_workgroup::nas_tunnel::relay;
        let relay_handshakes=Arc::new(Semaphore::new(12));
        for region in relay::REGIONS{
            listeners.spawn(relay::listen(endpoint.secret_key().clone(),region,relay_tx.clone(),relay_handshakes.clone()));
        }
        println!("Iroh NAS relays enabled");
    }
    drop(relay_tx);
    let mut sessions = JoinSet::new();
    let mut callbacks = JoinSet::new();
    let mut dialing = HashSet::new();
    let mut retry = tokio::time::interval(Duration::from_secs(5));
    retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            Some(conn)=relay_rx.recv()=>{sessions.spawn(state.clone().serve(conn));}
            Some(conn) = reverse_rx.recv() => {
                sessions.spawn(state.clone().serve(conn));
            }
            accepted = endpoint.accept() => {
                let Some(accepted) = accepted else { break };
                let Ok(permit) = handshakes.clone().try_acquire_owned() else {
                    accepted.refuse();
                    continue;
                };
                let state = state.clone();
                sessions.spawn(async move {
                    let result = tokio::time::timeout(CONNECTION_TIMEOUT, accepted).await;
                    drop(permit);
                    if let Ok(Ok(conn)) = result {
                        state.serve(conn).await;
                    }
                });
            }
            result = callbacks.join_next(), if !callbacks.is_empty() => {
                if let Some(Ok((peer, connection))) = result {
                    dialing.remove(&peer);
                    if let Some(conn) = connection {
                        sessions.spawn(state.clone().serve(conn));
                    }
                }
            }
            _ = sessions.join_next(), if !sessions.is_empty() => {}
            _ = retry.tick() => {
                // Reload a complete, atomically replaced directory entry only.
                // Do not interrupt unaffected authenticated connections.
                if let Ok(next)=peers(&config) && !next.contains_key(&public)
                    && next!=*state.allowed.lock().unwrap() {
                    let ids:Vec<_>=next.keys().copied().collect();
                    *state.allowed.lock().unwrap()=next;
                    state.live.lock().unwrap().retain(|id,conns|{
                        if ids.contains(id){return true}
                        for conn in conns {conn.close(1u8.into(),b"NAS access revoked");}
                        false
                    });
                    state.known.lock().unwrap().retain(|id,_|ids.contains(id));
                    state.offered.lock().unwrap().retain(|id,_|ids.contains(id));
                    members.send_replace(ids);
                    eprintln!("NAS membership reloaded");
                }
                let ids:Vec<_>=state.allowed.lock().unwrap().keys().copied().collect();
                for peer in ids {
                    if dialing.contains(&peer) { continue; }
                    let active = state.current_paths(peer);
                    if active.len() >= MAX_PEER_CONNECTIONS { continue; }
                    let exact = if active.is_empty() { None } else { state.next_probe(peer, &active) };
                    let addresses = if let Some(addr) = exact {
                        vec![addr]
                    } else if active.is_empty() {
                        state.callback(peer)
                    } else {
                        continue;
                    };
                    if addresses.is_empty() { continue; }
                    let address = destination(peer, addresses)?;
                    dialing.insert(peer);
                    let endpoint = endpoint.clone();
                    callbacks.spawn(async move {
                        let mut connection = tokio::time::timeout(CONNECTION_TIMEOUT, endpoint.connect(address, ALPN))
                            .await.ok().and_then(|result| result.ok());
                        if let Some(expected) = exact
                            && let Some(conn) = connection.as_ref()
                            && !verify_callback_path(conn, expected).await
                        {
                            conn.close(1u8.into(), b"NAS callback candidate not verified");
                            connection = None;
                        }
                        (peer, connection)
                    });
                }
            }
        }
    }
    Ok(())
}
