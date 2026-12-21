//! Direct, device-authenticated transport for the NAS HTTPS service.
//! The HTTPS client verifies the service certificate through this byte stream.

pub mod relay;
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

#[cfg(feature = "test-support")]
pub static VERIFIED_SIGNAL_REPLIES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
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
    relay:watch::Sender<Option<Arc<relay::Path>>>,
    relay_owner:AsyncMutex<()>,
    stale:Mutex<Option<usize>>,
    connection: watch::Sender<Option<Connection>>,
    dial: AsyncMutex<()>,
    routes: Mutex<Routes>,
    signaling: Arc<AsyncMutex<()>>,
}

#[derive(Default)]
struct Routes {
    generation: u64,
    history: RouteHistory,
    reverse_replaces: Option<usize>,
    dynamic: Option<EndpointAddr>,
    paths: crate::ipv4_path::Paths,
    requests: Vec<Weak<Connection>>,
}
// Per authenticated NAS session. Loopback bridges expire with the socket.
#[derive(Default)]
struct RouteHistory {
    verified: Vec<(SocketAddr,std::time::Instant)>,
    prefer_v4: bool,
}
impl RouteHistory {
    fn remember(&mut self, addr:SocketAddr, now:std::time::Instant) {
        self.prefer_v4=addr.is_ipv4();
        if !crate::rendezvous::public(&addr) {return}
        self.verified.retain(|(a,_)|*a!=addr);
        self.verified.insert(0,(addr,now));
        self.verified.truncate(4);
    }
    fn candidates(&self, now:std::time::Instant)->impl Iterator<Item=TransportAddr> + '_ {
        self.verified.iter().filter(move |(_,t)|now.saturating_duration_since(*t)<Duration::from_secs(86400))
            .map(|(a,_)|TransportAddr::Ip(*a))
    }
}
impl Routes {
    fn replace(
        &mut self,
        dynamic: Option<EndpointAddr>,
        mapping: Option<crate::ipv4_path::Path>,
        current: Option<Connection>,
    ) -> bool {
        if let Some(path) = mapping {
            let busy = |addr| {
                let uses = |conn: &Connection| {
                    conn.close_reason().is_none()
                        && conn
                            .paths()
                            .iter()
                            .any(|p| p.is_selected() && p.remote_addr() == &TransportAddr::Ip(addr))
                };
                current.as_ref().is_some_and(uses)
                    || self
                        .requests
                        .iter()
                        .filter_map(Weak::upgrade)
                        .any(|conn| uses(&conn))
            };
            if !self.paths.add(path, busy) {
                return false;
            }
        }
        self.reverse_replaces=current.as_ref().map(Connection::stable_id);
        self.generation += 1;
        self.dynamic = dynamic;
        true
    }
    fn expired(&self) -> bool {
        self.dynamic.iter().flat_map(|a| &a.addrs).any(|a|
            matches!(a,TransportAddr::Ip(addr) if addr.ip().is_loopback() && !self.paths.contains(*addr)))
    }
}

impl Session {
    fn healthy(&self)->Option<Connection>{
        let stale=*self.stale.lock().unwrap();
        self.usable().filter(|c|Some(c.stable_id())!=stale)
    }
    fn active_relay(&self)->Option<Arc<relay::Path>>{
        self.relay.borrow().as_ref().filter(|p|p.conn.close_reason().is_none()).cloned()
    }
    fn usable(&self) -> Option<Connection> {
        self.connection
            .borrow()
            .as_ref()
            .filter(|conn| conn.close_reason().is_none())
            .cloned()
    }

    fn register(
        &self,
        connection: Connection,
        generation: u64,
        replace: Option<usize>,
    ) -> Result<Connection> {
        let routes = self.routes.lock().unwrap();
        if routes.generation != generation {
            connection.close(0u8.into(), b"obsolete NAS route");
            return Err(WorkgroupError::Timeout);
        }
        let mut active = connection.clone();
        self.connection.send_if_modified(|previous| {
            if let Some(previous) = previous.as_ref()
                && previous.close_reason().is_none()
                && Some(previous.stable_id()) != replace
            {
                connection.close(0u8.into(), b"duplicate NAS connection");
                active = previous.clone();
                return false;
            }
            *previous = Some(connection);
            true
        });
        Ok(active)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(conn) = self.connection.borrow().as_ref() {
            conn.close(0u8.into(), b"NAS forward stopped");
        }
    }
}

pub(crate) struct BridgeTicket {
    session: Weak<Session>,
    generation: u64,
    source: SocketAddr,
}
impl Inbox {
    /// Detach previous routes before replacing a configured tunnel. Outstanding
    /// requests retain their own session until they drain.
    pub fn detach(&self, service: DeviceId) {
        self.0.lock().unwrap().remove(&service);
    }
    // A candidate is only an exception to the pre-handshake source filter.
    // The NAS pin, ALPN, authorization and route must still match after TLS.
    pub(crate) fn bridge_ticket(&self, service:DeviceId, source:SocketAddr) -> Option<BridgeTicket> {
        if !source.ip().is_loopback(){return None}
        let session=self.0.lock().unwrap().get(&service)?.upgrade()?;
        let routes=session.routes.lock().unwrap();
        if !routes.paths.contains(source) ||
            !routes.dynamic.as_ref()?.addrs.contains(&TransportAddr::Ip(source)){return None}
        Some(BridgeTicket{session:Arc::downgrade(&session),generation:routes.generation,source})
    }

    #[cfg(all(test,feature="test-support"))]
    pub(crate) fn test_route(&self,id:DeviceId,path:crate::ipv4_path::Path)->impl Sized + use<> {
        let session=self.session(id);
        let dest=destination(id,path.locals().collect()).unwrap();
        assert!(session.routes.lock().unwrap().replace(Some(dest),Some(path),None));
        session
    }

    #[cfg(test)]
    pub(crate) async fn accept(&self,connection:Connection,still_authorized:impl FnOnce()->bool)->Result<()>{
        self.accept_from(connection,still_authorized,None).await
    }

    /// Register an authenticated NAS callback from the shared workgroup endpoint.
    pub(crate) async fn accept_from(
        &self,
        connection: Connection,
        still_authorized: impl FnOnce() -> bool,
        bridge: Option<BridgeTicket>,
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
            let (generation,original) = {
                let routes=session.routes.lock().unwrap();
                (routes.generation,session.usable().map(|c|c.stable_id()))
            };
            let ready = tokio::time::timeout(CONNECT_TIMEOUT, async {
                let mut stream = connection.accept_uni().await.map_err(network_error)?;
                stream
                    .read_to_end(CALLBACK_READY.len())
                    .await
                    .map_err(network_error)
            })
            .await
            .map_err(|_| WorkgroupError::Timeout)??;
            let replace=if let Some(ticket)=bridge {
                let routes=session.routes.lock().unwrap();
                if ticket.generation!=generation || !ticket.session.ptr_eq(&Arc::downgrade(&session))
                    || !routes.paths.contains(ticket.source) {
                    return Err(WorkgroupError::Timeout)
                }
                routes.reverse_replaces
            }else{original};
            if ready != CALLBACK_READY || !still_authorized() {
                return Err(WorkgroupError::Unauthorized);
            }
            // Existing HTTPS requests retain the previous connection until they finish.
            session.register(connection,generation,replace)?;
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
            relay:watch::channel(None).0,relay_owner:Default::default(),stale:Default::default(),
            connection: watch::channel(None).0,
            dial: AsyncMutex::new(()),
            routes: Mutex::new(Routes::default()),
            signaling: Arc::new(AsyncMutex::new(())),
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
    use_relay:bool,
    address: SocketAddr,
    task: JoinHandle<()>,
    stop: watch::Sender<()>,
    session:Weak<Session>,
}
impl Forward{
    pub fn addr(&self)->SocketAddr{self.address}
    pub fn ready_path_id(&self)->Option<usize>{
        let s=self.session.upgrade()?;
        s.healthy().map(|c|c.stable_id()).or_else(||s.active_relay().map(|p|p.conn.stable_id()))
    }
    pub fn relay_info(&self)->Option<(&'static str,u64)>{
        let s=self.session.upgrade()?;
        if s.healthy().is_some(){return None}
        let p=s.active_relay()?;
        Some((p.region,p.rtt().as_millis() as u64))
    }
    pub fn request_timeout(&self,base:Duration)->Duration{
        if !self.use_relay{return base}
        match self.relay_info(){
            Some((_,ms))=>base.max(Duration::from_millis(ms.saturating_mul(10).saturating_add(8000)).clamp(Duration::from_secs(15),Duration::from_secs(45))),
            None if self.ready_path_id().is_none()=>base.max(Duration::from_secs(55)),
            None=>base.max(Duration::from_secs(15)),
        }
    }
    pub async fn wait_ready(&self,limit:Duration)->bool{
        tokio::time::timeout(limit,async{
            while self.ready_path_id().is_none(){
                if !self.is_running(){return false}
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            true
        }).await.unwrap_or(false)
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
fn refresh_needed(
    previous: &mut Vec<SocketAddr>,
    mut current: Vec<SocketAddr>,
    gap: Duration,
) -> bool {
    current.sort_unstable();
    let changed = *previous != current;
    *previous = current;
    !previous.is_empty() && (changed || gap >= Duration::from_secs(30))
}

// The NAS sends QUIC keepalives every 15s. A new carrier can still supply the
// very same private IPv4 address, so also watch progress on the selected QUIC session.
#[derive(Default)]
struct Liveness(Option<(usize, u64, tokio::time::Instant)>);
impl Liveness {
    fn stalled(&mut self, sample: Option<(usize, u64)>, now: tokio::time::Instant) -> bool {
        let Some((id, rx)) = sample else {
            self.0 = None;
            return false;
        };
        if let Some((old, count, since)) = self.0
            && old == id
            && count == rx
        {
            if now.duration_since(since) < Duration::from_secs(24) {
                return false;
            }
            self.0 = Some((id, rx, now));
            return true;
        }
        self.0 = Some((id, rx, now));
        false
    }
}

pub async fn forward_with_signals(
    endpoint: Endpoint,
    service: DeviceId,
    addresses: Vec<SocketAddr>,
    inbox: Arc<Inbox>,
    signer: Option<Arc<tm_identity::device_key::DeviceKey>>,
    source: Option<std::net::IpAddr>,
) -> Result<Forward> {
    let signer = signer.filter(|k| k.device_id().as_bytes() == endpoint.id().as_bytes());
    let ep = endpoint.clone();
    let enabled = signer.is_some();
    // Every other IPv4 exchange uses the old single-address wire shape.
    let multiple = std::sync::atomic::AtomicBool::new(true);
    let exchange = move |v4| {
        let multi = v4 && multiple.fetch_xor(true,std::sync::atomic::Ordering::Relaxed);
        let ep = ep.clone();
        let key = signer.clone();
        async move {
            let key = key.ok_or(io::ErrorKind::PermissionDenied)?;
            crate::rendezvous::request(&key, &ep, service, source, v4, multi).await
        }
    };
    run_forward(
        endpoint,
        service,
        addresses,
        inbox,
        enabled,
        enabled && std::env::var("TM_NAS_IROH_RELAY").map_or(!cfg!(test),|v|v=="1"),
        move |ep| crate::rendezvous::routes(ep, source),
        exchange,
    )
    .await
}

pub(crate) async fn run_forward<F>(
    endpoint: Endpoint,
    service: DeviceId,
    addresses: Vec<SocketAddr>,
    inbox: Arc<Inbox>,
    enabled: bool,
    use_relay:bool,
    routes: impl Fn(&Endpoint) -> Vec<SocketAddr> + Send + 'static,
    exchange: impl Fn(bool) -> F + Send + 'static,
) -> Result<Forward>
where
    F: Future<Output = io::Result<(Vec<SocketAddr>, Option<crate::ipv4_path::Path>)>>
        + Send
        + 'static,
{
    let configured = destination(service, addresses)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(network_error)?;
    let local = listener.local_addr().map_err(network_error)?;
    let session = inbox.session(service);
    let weak = Arc::downgrade(&session);
    let (stop, mut stopped) = watch::channel(());
    let task = tokio::spawn(async move {
        let mut retry = tokio::time::interval(RETRY);
        retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut requests = JoinSet::new();
        let mut relays = JoinSet::new();
        if use_relay {
            let key=endpoint.secret_key().clone();
            let s=session.clone();
            relays.spawn(async move {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                relay::maintain(key,service,s).await;
            });
        }
        let mut connecting = JoinSet::new();
        let mut signals = JoinSet::new();
        let mut previous = if enabled { routes(&endpoint) } else { vec![] };
        previous.sort_unstable();
        let mut checked = std::time::SystemTime::now();
        let mut try_v4 = false;
        let mut replacing: Option<usize> = None;
        let mut was_ready = false;
        let mut last_rx = None;
        let mut liveness = Liveness::default();
        let mut check = tokio::time::interval(Duration::from_secs(2));
        check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut signal_retry =
            tokio::time::interval_at(tokio::time::Instant::now() + RETRY, Duration::from_secs(15));
        signal_retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = stopped.changed() => break,
                _ = endpoint.closed() => break,
                _ = signal_retry.tick(), if enabled && signals.is_empty() => {
                    if !previous.is_empty() && (replacing.is_some() || session.usable().is_none())
                        && let Ok(guard)=session.signaling.clone().try_lock_owned(){
                        let generation=session.routes.lock().unwrap().generation;
                        let replace=session.usable().map(|c|c.stable_id());
                        let v4=(try_v4 || !previous.iter().any(SocketAddr::is_ipv6)) && previous.iter().any(SocketAddr::is_ipv4);
                        try_v4=!try_v4;
                        let attempt=exchange(v4);
                        signals.spawn(async move{
                            let result=tokio::time::timeout(Duration::from_secs(12),attempt).await;
                            (guard,generation,replace,result)
                        });
                    }
                }
                Some(result)=signals.join_next(), if !signals.is_empty()=>{
                    if let Ok((_guard,generation,replace,Ok(Ok((v,mapping)))))=result && let Ok(dynamic)=destination(service,v){
                        connecting.shutdown().await;
                        let mut routes=session.routes.lock().unwrap();
                        if routes.generation!=generation || session.usable().is_some_and(|c|Some(c.stable_id())!=replace){continue}
                        if !routes.replace(Some(dynamic),mapping,session.usable()){continue}
                        drop(routes);

                        let (ep,s,addr)=(endpoint.clone(),session.clone(),configured.clone());
                        connecting.spawn(async move {
                            let result=establish(&ep,&s,&addr,replace).await;
                            if result.is_err() {
                                tracing::warn!(target:"tm_workgroup::diagnostics",event="nas_candidate_failed");
                            }
                            result
                        });
                        tracing::info!(target:"tm_workgroup::diagnostics",event="encrypted_nas_reply");
                        #[cfg(feature="test-support")]
                        {
                            VERIFIED_SIGNAL_REPLIES.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
                            eprintln!("Verified encrypted NAS address reply");
                        }
                    }else{
                        tracing::warn!(target:"tm_workgroup::diagnostics",event="nas_signal_failed");
                        #[cfg(feature="test-support")]
                        eprintln!("No verified encrypted NAS reply");
                    }
                }
                _ = connecting.join_next(), if !connecting.is_empty() => {}
                _ = requests.join_next(), if !requests.is_empty() => {}
                _ = check.tick(), if enabled => {
                        let gap = checked.elapsed().unwrap_or_default();
                        checked = std::time::SystemTime::now();
                        let had_route=!previous.is_empty();
                        let changed=refresh_needed(&mut previous, routes(&endpoint), gap);
                        let (generation,expired)={
                            let state=session.routes.lock().unwrap();
                            (state.generation,state.expired())
                        };
                        let current=session.usable();
                        let ready=current.is_some();
                        if let Some(conn)=&current {
                            if replacing.is_some_and(|old|old!=conn.stable_id()){
                                replacing=None;
                                tracing::info!(target:"tm_workgroup::diagnostics",event="nas_route_restored");
                            }
                            let sample=(conn.stable_id(),conn.stats().udp_rx.datagrams);
                            let received=last_rx.replace(sample)!=Some(sample);
                            if received { *session.stale.lock().unwrap()=None; replacing=None; }
                            if received && let Some(a)=conn.paths().iter().find_map(|path|match path.remote_addr(){
                                TransportAddr::Ip(a) if path.is_selected()=>Some(*a),_=>None
                            }){
                                session.routes.lock().unwrap().history.remember(a,std::time::Instant::now());
                            }
                        }
                        let stalled=liveness.stalled(current.as_ref().map(|c|(c.stable_id(),c.stats().udp_rx.datagrams)),tokio::time::Instant::now());
                        let lost=was_ready && !ready;
                        was_ready=ready;
                        if changed || (had_route && previous.is_empty()) || expired || lost || stalled {
                            {
                                let mut state=session.routes.lock().unwrap();
                                if state.generation!=generation {continue}
                                state.replace(None,None,None);
                            }
                            signals.shutdown().await;
                            connecting.shutdown().await;
                            try_v4=session.routes.lock().unwrap().history.prefer_v4;
                            // Probe a replacement in the background. Keep serving on a
                            // healthy connection until the new QUIC handshake succeeds.
                            if changed || stalled || !ready {
                                replacing=current.as_ref().map(|c|c.stable_id());
                                *session.stale.lock().unwrap()=replacing;
                                tracing::info!(target:"tm_workgroup::diagnostics",event="nas_route_rediscovery");
                            }
                            if changed || stalled {endpoint.network_change().await;}
                            if !previous.is_empty(){
                                signal_retry.reset_immediately();
                                retry.reset_immediately();
                            }
                        }
                }
                _ = retry.tick(), if connecting.is_empty() => {
                    let (endpoint, session, address) = (endpoint.clone(), session.clone(), configured.clone());
                    connecting.spawn(async move { establish(&endpoint, &session, &address,replacing).await });
                }
                accepted = listener.accept() => {
                    let Ok((socket, _)) = accepted else { break };
                    if requests.len() >= MAX_STREAMS {
                        drop(socket);
                        continue;
                    }
                    let (endpoint, session, address) = (endpoint.clone(), session.clone(), configured.clone());
                    requests.spawn(async move {
                        // Choose before consuming TLS bytes. Never replay HTTP bodies.
                        let stale=*session.stale.lock().unwrap();
                        let alternate=async {
                            let mut relay=session.relay.subscribe();
                            let path=relay.wait_for(|v|v.as_ref().is_some_and(|p|p.conn.close_reason().is_none())).await.ok()?;
                            path.clone()
                        };
                        let conn=tokio::select!{
                            biased;
                            Ok(conn)=establish(&endpoint,&session,&address,stale)=>Arc::new(conn),
                            Ok(Some(path))=tokio::time::timeout(Duration::from_secs(48),alternate),if use_relay=>{
                                return bridge_client(socket,Arc::new(path.conn.clone())).await.map_err(network_error)
                            }
                            else=>return Err(WorkgroupError::Timeout),
                        };
                        {
                            let mut routes=session.routes.lock().unwrap();
                            routes.requests.retain(|weak|weak.strong_count()>0);
                            routes.requests.push(Arc::downgrade(&conn));
                        }
                        bridge_client(socket, conn).await.map_err(network_error)
                    });
                }
            }
        }
        signals.shutdown().await;
        connecting.shutdown().await;
        requests.shutdown().await;
        relays.shutdown().await;
        if stopped.has_changed().is_ok() && !endpoint.is_closed() {
            if let Some(conn) = session.connection.send_replace(None) {
                conn.close(0u8.into(), b"NAS communication paused");
            }
        }
        drop(listener);
        drop(stopped);
    });
    Ok(Forward {
        use_relay,
        address: local,
        session:weak,
        stop,
        task,
    })
}

async fn establish(
    endpoint: &Endpoint,
    session: &Session,
    address: &EndpointAddr,
    replace: Option<usize>,
) -> Result<Connection> {
    let connect = async {
        if replace.is_none()
            && let Some(conn) = session.usable()
        {
            return Ok(conn);
        }
        let _dial = session.dial.lock().await;
        if let Some(connection) = session.usable()
            && Some(connection.stable_id()) != replace
        {
            return Ok(connection);
        }
        let (generation, address, mapped) = {
            let routes = session.routes.lock().unwrap();
            let mut destination = address.clone();
            destination.addrs.extend(routes.history.candidates(std::time::Instant::now()));
            if let Some(extra) = &routes.dynamic
                && !routes.expired()
            {
                destination.addrs.extend(extra.addrs.iter().cloned());
            }
            let mapped = routes.dynamic.as_ref().is_some_and(|d|d.addrs.iter().any(|a|
                matches!(a,TransportAddr::Ip(ip) if routes.paths.contains(*ip))));
            (routes.generation, destination,mapped)
        };
        // An authenticated callback can win while the outbound dial is pending.
        let mut incoming = session.connection.subscribe();
        if let Some(connection) = session.usable()
            && Some(connection.stable_id()) != replace
        {
            return Ok(connection);
        }
        tokio::select! {
            connection = async {
                let conn=endpoint.connect(address.clone(),ALPN).await.map_err(network_error)?;
                // Iroh can remember a healthy IP from an older profile. Require
                // the new connection to select a configured or rediscovered path.
                let selected = tokio::time::timeout(Duration::from_secs(2), async {
                    while conn.close_reason().is_none() {
                        if conn.paths().iter().any(|p| p.is_selected() && address.addrs.contains(p.remote_addr())) {
                            return true;
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    false
                }).await.unwrap_or(false);
                if !selected {
                    conn.close(0u8.into(), b"obsolete NAS address");
                    return Err(WorkgroupError::Timeout);
                }
                if replace.is_some() || mapped {
                    let mut stream=conn.accept_uni().await.map_err(network_error)?;
                    if stream.read_to_end(CALLBACK_READY.len()).await.map_err(network_error)?!=CALLBACK_READY {
                        return Err(WorkgroupError::Unauthorized)
                    }
                }
                Ok(conn)
            }, if !address.addrs.is_empty() =>
                connection.and_then(|conn| session.register(conn,generation,replace)),
            received = incoming.wait_for(|conn| conn.as_ref().is_some_and(|c| c.close_reason().is_none() && Some(c.stable_id())!=replace)) =>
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

async fn bridge_client(socket: TcpStream, conn: Arc<Connection>) -> io::Result<()> {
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
    fn history_is_bounded_expires_and_never_redials_loopback() {
        let now=std::time::Instant::now();
        let mut h=super::RouteHistory::default();
        for port in 4000..4006 {h.remember(SocketAddr::from(([8,8,8,8],port)),now);}
        h.remember("10.0.0.2:18765".parse().unwrap(),now);
        h.remember("127.0.0.1:39001".parse().unwrap(),now);
        assert!(h.prefer_v4);
        assert_eq!(h.candidates(now).count(),4);
        assert_eq!(h.candidates(now).next(),Some(TransportAddr::Ip("8.8.8.8:4005".parse().unwrap())));
        assert_eq!(h.candidates(now+Duration::from_secs(86400)).count(),0);
    }
    #[test]
    fn unchanged_ipv4_refreshes_only_after_missing_keepalives() {
        let mut watch = super::Liveness::default();
        let now = tokio::time::Instant::now();
        let check = |s| now + std::time::Duration::from_secs(s);
        assert!(!watch.stalled(Some((3, 1)), now));
        assert!(!watch.stalled(Some((3, 2)), check(15)));
        assert!(!watch.stalled(Some((3, 2)), check(38)));
        assert!(watch.stalled(Some((3, 2)), check(39)));
        assert!(!watch.stalled(Some((3, 2)), check(40)));
        assert!(!watch.stalled(Some((4, 2)), check(70)));
        assert!(!watch.stalled(None, check(100)));
    }
    #[test]
    fn address_refresh_handles_roam_resume_and_no_route() {
        let a = "[2400::1]:18765".parse().unwrap();
        let b = "[2401::2]:18765".parse().unwrap();
        let mut old = vec![a, b];
        assert!(!super::refresh_needed(&mut old, vec![b, a], super::RETRY));
        assert!(super::refresh_needed(&mut old, vec![b], super::RETRY));
        assert!(!super::refresh_needed(&mut old, vec![], super::RETRY));
        assert!(super::refresh_needed(&mut old, vec![a], super::RETRY));
        assert!(!super::refresh_needed(&mut old, vec![a], super::RETRY));
        assert!(super::refresh_needed(
            &mut old,
            vec![a],
            std::time::Duration::from_secs(31)
        ));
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
    #[ignore = "uses Iroh public relays with ephemeral test identities"]
    async fn relay_fails_over_and_yields_to_authenticated_direct() {
        let (client, _, _) = endpoint().await;
        let (server, id, addr) = endpoint().await;
        let mut tasks = JoinSet::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        for region in relay::REGIONS {
            tasks.spawn(relay::listen(server.secret_key().clone(),region,tx.clone(),Arc::new(Semaphore::new(4))));
        }
        let peer = client.id();
        tasks.spawn(async move {
            let mut live=Vec::new();
            while let Some(c)=rx.recv().await {
                assert_eq!(c.remote_id(),peer);
                if announce_callback(&c).await.is_ok(){ live.push(c); }
            }
        });
        let inbox=Arc::new(Inbox::default());
        let forward=run_forward(client.clone(),id,vec![],inbox.clone(),false,true,
            |_|vec![],|_|async{Err(io::ErrorKind::Unsupported.into())}).await.unwrap();
        assert!(forward.wait_ready(Duration::from_secs(60)).await);
        let session=inbox.session(id);
        let first=session.active_relay().unwrap();
        assert!(forward.relay_info().is_some());
        first.conn.close(0u8.into(),b"test failure");
        assert!(forward.wait_ready(Duration::from_secs(60)).await);
        let second=session.active_relay().unwrap();
        assert_ne!(first.region,second.region);
        let dest=destination(id,vec![addr]).unwrap();
        let (direct, accepted)=tokio::join!(establish(&client,&session,&dest,None),
            async { server.accept().await.unwrap().await.unwrap() });
        assert_eq!(accepted.remote_id(),peer);
        assert_eq!(forward.ready_path_id(),Some(direct.unwrap().stable_id()));
        assert!(forward.relay_info().is_none());
        tokio::time::timeout(Duration::from_secs(5), async {
            while session.active_relay().is_some(){tokio::time::sleep(Duration::from_millis(100)).await}
        }).await.unwrap();
        assert!(second.conn.close_reason().is_none(),"in-flight request lost its relay");
        forward.shutdown().await;
        tasks.shutdown().await;
    }

    #[tokio::test]
    async fn replacement_waits_for_admission_and_ignores_stale_dial() {
        let (client, _, _) = endpoint().await;
        let (server, id, addr) = endpoint().await;
        let session = Inbox::default().session(id);
        let dest = destination(id, vec![addr]).unwrap();
        let accept = || async { server.accept().await.unwrap().await.unwrap() };
        let (initial, _first) = tokio::join!(establish(&client, &session, &dest, None), accept());
        let initial = initial.unwrap();
        let old = initial.stable_id();
        let (denied, _) = tokio::join!(establish(&client, &session, &dest, Some(old)), async {
            accept().await.close(1u8.into(), b"full");
        });
        assert!(denied.is_err());
        assert_eq!(session.usable().unwrap().stable_id(), old);
        let (stale, _second) =
            tokio::join!(establish(&client, &session, &dest, Some(old)), async {
                let conn = accept().await;
                session.routes.lock().unwrap().replace(None, None, None);
                announce_callback(&conn).await.unwrap();
                conn
            });
        assert!(stale.is_err());
        assert_eq!(session.usable().unwrap().stable_id(), old);
        let (admitted, _third) =
            tokio::join!(establish(&client, &session, &dest, Some(old)), async {
                let conn = accept().await;
                announce_callback(&conn).await.unwrap();
                conn
            });
        assert_ne!(admitted.unwrap().stable_id(), old);
        assert!(initial.close_reason().is_none());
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
    async fn address_replacement_delivers_to_new_backend_while_old_forward_is_retained() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let (client, _, _) = endpoint().await;
            let (server, identity, address) = endpoint().await;
            let stale = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            let inbox = Arc::new(Inbox::default());
            let old = forward(client.clone(), identity, vec![stale.local_addr().unwrap()], inbox.clone()).await.unwrap();
            inbox.detach(identity);
            let new = forward(client.clone(), identity, vec![address], inbox).await.unwrap();
            assert!(!old.session.ptr_eq(&new.session));
            let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target = backend.local_addr().unwrap();
            // Both forwards share the Iroh endpoint's authenticated address book.
            let task = tokio::spawn(async move {
                while let Some(incoming) = server.accept().await {
                    tokio::spawn(async move {
                        if let Ok(conn) = incoming.await {
                            serve_https(conn, target, Arc::new(Semaphore::new(2))).await;
                        }
                    });
                }
            });
            assert!(new.wait_ready(Duration::from_secs(8)).await);
            let mut socket = TcpStream::connect(new.addr()).await.unwrap();
            socket.write_all(b"new").await.unwrap();
            socket.shutdown().await.unwrap();
            let mut data = Vec::new();
            backend.accept().await.unwrap().0.read_to_end(&mut data).await.unwrap();
            assert_eq!(data,b"new");
            drop((new,old));
            client.close().await;
            task.abort();
        }).await.unwrap();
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
    async fn reverse_over_mapped_udp_serves_tcp_and_ignores_late_duplicate() {
        use crate::ipv4_path::tests::mapping;
        tokio::time::timeout(Duration::from_secs(15),async {
            // Do not let the local WLAN provide an unrelated direct route.
            let (client,client_id,_)=endpoint().await;
            let (nas,nas_id,_)=endpoint().await;
            let inbox=Arc::new(Inbox::default());
            let session=inbox.session(nas_id);
            let a=mapping(&client).await;
            let b=mapping(&nas).await;
            let aa=a.address;
            let ca=a.bridge(b.address).await.unwrap();
            let sb=b.bridge(aa).await.unwrap();
            let dest=destination(nas_id,vec![ca.local]).unwrap();
            assert!(session.routes.lock().unwrap().replace(Some(dest),Some(ca),None));
            let connect=||async{
                let (outgoing,incoming)=tokio::join!(
                    crate::rendezvous::dial_reverse(&nas,client_id,vec![sb.local]),
                    async{
                        let incoming=client.accept().await.unwrap();
                        let iroh::endpoint::IncomingAddr::Ip(src)=incoming.remote_addr() else {panic!()};
                        let ticket=inbox.bridge_ticket(nas_id,src).unwrap();
                        assert!(inbox.bridge_ticket(client_id,src).is_none());
                        (incoming.await.unwrap(),ticket)
                    }
                );
                let (incoming,ticket)=incoming;
                // A duplicate that migrated to a non-bridge address is rejected on the NAS.
                let outgoing=outgoing?;
                announce_callback(&outgoing).await.unwrap();
                inbox.accept_from(incoming,||true,Some(ticket)).await.unwrap();
                Some(outgoing)
            };
            let first=connect().await.expect("initial callback must traverse the UDP bridge");
            let tunnel=forward(client.clone(),nas_id,vec![],inbox.clone()).await.unwrap();
            let id=tunnel.ready_path_id().unwrap();
            let _late=connect().await;
            assert_eq!(Some(id),tunnel.ready_path_id());
            let backend=TcpListener::bind("127.0.0.1:0").await.unwrap();
            let task=tokio::spawn(serve_https(first,backend.local_addr().unwrap(),Arc::new(Semaphore::new(2))));
            let mut socket=TcpStream::connect(tunnel.addr()).await.unwrap();
            socket.write_all(b"test").await.unwrap();
            let (mut incoming,_)=backend.accept().await.unwrap();
            let mut data=[0;4];
            incoming.read_exact(&mut data).await.unwrap();
            assert_eq!(&data,b"test");
            incoming.write_all(b"echo").await.unwrap();
            socket.read_exact(&mut data).await.unwrap();
            assert_eq!(&data,b"echo");
            task.abort();
            tunnel.shutdown().await;
        }).await.unwrap();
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
            assert_eq!(
                forward.ready_path_id(),
                Some(inbox.active(nas_id).unwrap().stable_id())
            );

            // The same client endpoint and listening socket must serve new traffic
            // over the replacement path before the old request drains.
            let new_backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let replacement = tokio::spawn(serve_https(
                callback,
                new_backend.local_addr().unwrap(),
                Arc::new(Semaphore::new(4)),
            ));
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
