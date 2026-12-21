//! NAS-only fallback. No shared workgroup listeners, discovery publication or peer relays.
use super::*;
use iroh::{
    RelayMap, RelayMode, RelayUrl, SecretKey,
    endpoint::{QuicTransportConfig, presets},
};
use tokio::time::{Instant, sleep, timeout};

pub const REGIONS: [&str; 4] = ["use1", "euc1", "usw1", "aps1"];

fn url(region: &str) -> RelayUrl {
    format!("https://{region}-1.relay.n0.iroh.link./")
        .parse()
        .expect("fixed relay URL")
}

async fn bind(key: SecretKey, region: &'static str, server: bool) -> Option<Endpoint> {
    let mut builder = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .clear_ip_transports()
        .relay_mode(RelayMode::Custom(RelayMap::from_iter([url(region)])))
        .transport_config(
            QuicTransportConfig::builder()
                .keep_alive_interval(Duration::from_secs(if server { 8 } else { 3 }))
                .build(),
        );
    if server {
        builder = builder.alpns(vec![ALPN.to_vec()]);
    }
    builder.bind().await.ok()
}

/// One independent NAS-only listener per relay. A slow region never holds up direct traffic.
pub async fn listen(
    key: SecretKey,
    region: &'static str,
    tx: tokio::sync::mpsc::Sender<Connection>,
    budget: Arc<Semaphore>,
) {
    if !REGIONS.contains(&region) {
        return;
    }
    while !tx.is_closed() {
        if let Some(ep) = bind(key.clone(), region, true).await {
            let mut pending = JoinSet::new();
            loop {
                tokio::select! {
                    _=tx.closed()=>return,
                    _=pending.join_next(),if !pending.is_empty()=>{},
                    incoming=ep.accept()=>{
                        let Some(incoming)=incoming else{break};
                        let Ok(permit)=budget.clone().try_acquire_owned() else{incoming.refuse();continue};
                        let tx=tx.clone();
                        pending.spawn(async move{
                            let _permit=permit;
                            if let Ok(Ok(conn))=timeout(Duration::from_secs(20),incoming).await
                                && conn.alpn()==ALPN && !conn.paths().iter().any(|p|p.is_ip()){
                                let _=tx.try_send(conn);
                            }
                        });
                    }
                }
            }
        }
        sleep(Duration::from_secs(10)).await;
    }
}

pub(super) struct Path {
    pub conn: Connection,
    pub region: &'static str,
    _ep: Endpoint,
}
impl Path {
    pub fn rtt(&self) -> Duration {
        self.conn
            .paths()
            .iter()
            .find(|p| p.is_selected())
            .map(|p| p.rtt())
            .unwrap_or(Duration::from_secs(2))
    }
}
impl Drop for Path {
    fn drop(&mut self) {
        self.conn.close(0u8.into(), b"NAS relay released");
        // Let QUIC flush CONNECTION_CLOSE before the last endpoint handle drops.
        // Otherwise a rapid redial can occupy both per-device slots on the NAS.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let ep = self._ep.clone();
            runtime.spawn(async move {
                let _ = timeout(Duration::from_secs(2), ep.close()).await;
            });
        }
    }
}
fn deadline(sample: Duration) -> Duration {
    (sample.saturating_mul(4) + Duration::from_secs(4))
        .clamp(Duration::from_secs(8), Duration::from_secs(24))
}
// Process-local only. Keep no IPs, credentials or workgroup data on disk.
type History = HashMap<DeviceId, (&'static str, Instant)>;
static HISTORY: std::sync::LazyLock<Mutex<History>> = std::sync::LazyLock::new(Default::default);

fn preferred(history: &mut History, service: DeviceId, now: Instant) -> Option<&'static str> {
    history.retain(|_, (_, at)| now.saturating_duration_since(*at) < Duration::from_secs(900));
    history.get(&service).map(|v| v.0)
}

fn launch(
    probes: &mut JoinSet<Option<Arc<Path>>>,
    key: &SecretKey,
    service: DeviceId,
    active: Option<&str>,
    avoid: Option<&str>,
) {
    let Ok(id) = iroh::PublicKey::from_bytes(service.as_bytes()) else {
        return;
    };
    let best = preferred(&mut HISTORY.lock().unwrap(), service, Instant::now());
    for region in REGIONS {
        if Some(region) == active {
            continue;
        }
        let delay = if Some(region) == avoid {
            900
        } else if best.is_some() && best != active && best != avoid && Some(region) != best {
            120
        } else {
            0
        };
        let key = key.clone();
        probes.spawn(async move {
            if delay>0 {sleep(Duration::from_millis(delay)).await;}
            let start=Instant::now();
            let ep=timeout(Duration::from_secs(if best==Some(region) || best.is_none() {15} else {8}),async {
                let ep=bind(key,region,false).await?;
                ep.online().await;
                Some(ep)
            }).await.ok()??;
            let dest=EndpointAddr::new(id).with_relay_url(url(region));
            let handshake=async {
                let conn=ep.connect(dest,ALPN).await.ok()?;
                if conn.remote_id()!=id{return None}
                let mut ready=conn.accept_uni().await.ok()?;
                if ready.read_to_end(CALLBACK_READY.len()).await.ok()?!=CALLBACK_READY
                    || !conn.paths().iter().any(|p|p.is_selected()&&p.is_relay()){return None}
                Some(conn)
            };
            let limit=deadline(start.elapsed()).min(Duration::from_secs(15));
            let conn=timeout(limit,handshake).await.ok()??;
            tracing::info!(target:"tm_workgroup::diagnostics",event="nas_relay_ready",region,probe_ms=start.elapsed().as_millis() as u64);
            Some(Arc::new(Path{conn,region,_ep:ep}))
        });
    }
}

fn stalled_after(rtt: Duration) -> Duration {
    (Duration::from_secs(6) + rtt.saturating_mul(4)).min(Duration::from_secs(14))
}

struct Spare {
    path: Arc<Path>,
    since: Instant,
    last_rx: Instant,
    count: u64,
}
impl Spare {
    fn new(path: Arc<Path>, last_rx: Instant) -> Self {
        Self {
            count: path.conn.stats().udp_rx.datagrams,
            path,
            since: Instant::now(),
            last_rx,
        }
    }
    fn usable(&mut self, now: Instant) -> bool {
        let count = self.path.conn.stats().udp_rx.datagrams;
        if self.count != count {
            self.count = count;
            self.last_rx = now;
        }
        self.path.conn.close_reason().is_none()
            && now.duration_since(self.since) < Duration::from_secs(12)
            && now.duration_since(self.last_rx) < Duration::from_secs(5)
    }
}

pub(super) async fn maintain(key: SecretKey, service: DeviceId, session: Arc<Session>) {
    let _owner = session.relay_owner.lock().await;
    let mut probes: JoinSet<Option<Arc<Path>>> = JoinSet::new();
    let mut standby: Option<Spare> = None;
    let mut avoid = None;
    let mut retry = Instant::now();
    let mut backoff = 1;
    let mut last = Instant::now();
    let mut count = 0;
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let candidate = tokio::select! {
            _=tick.tick()=>None,
            result=probes.join_next(),if !probes.is_empty()=>result.and_then(|r|r.ok()).flatten(),
        };
        if session.healthy().is_some() {
            probes.abort_all();
            standby = None;
            session.relay.send_replace(None);
            retry = Instant::now();
            continue;
        }
        let now = Instant::now();
        let mut current = session.relay.borrow().clone();
        if let Some(p) = current.as_ref() {
            let n = p.conn.stats().udp_rx.datagrams;
            if count != n {
                count = n;
                last = now;
            }
            if p.conn.close_reason().is_some() || last.elapsed() > stalled_after(p.rtt()) {
                avoid = Some(p.region);
                // Drop the routing reference only. In-flight HTTPS streams retain the path.
                current = None;
                retry = now;
                session.relay.send_replace(None);
            }
        }
        // NAS allows two relay sessions per device. Release unused capacity
        // after the initial handover window or when direct connectivity returns.
        if standby.as_mut().is_some_and(|p| !p.usable(now)) {
            standby = None;
        }
        let candidate = candidate.filter(|p| p.conn.close_reason().is_none());
        if current.is_none()
            || candidate
                .as_ref()
                .zip(current.as_ref())
                .is_some_and(|(new, old)| {
                    new.rtt() + Duration::from_millis(120) < old.rtt()
                        && new.rtt().saturating_mul(3) < old.rtt().saturating_mul(2)
                })
        {
            if let Some((path, received)) = candidate
                .map(|p| (p, now))
                .or_else(|| standby.take().map(|s| (s.path, s.last_rx)))
            {
                let previous_rx = last;
                last = received;
                count = path.conn.stats().udp_rx.datagrams;
                HISTORY.lock().unwrap().insert(service, (path.region, now));
                // Existing streams hold their own Arc until they drain.
                session.relay.send_replace(Some(path.clone()));
                standby = current.take().map(|p| Spare::new(p, previous_rx));
                current = Some(path);
                backoff = 1;
                avoid = None;
            }
        } else if let Some(path) = candidate {
            standby = Some(Spare::new(path, now));
        }
        if standby.is_some() {
            probes.abort_all();
        }
        if probes.is_empty()
            && standby.is_none()
            && now >= retry
            && (current.is_none() || last.elapsed() > Duration::from_millis(4500))
        {
            launch(
                &mut probes,
                &key,
                service,
                current.as_ref().map(|p| p.region),
                avoid,
            );
            retry = now + Duration::from_secs(backoff);
            backoff = (backoff * 2).min(15);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cache_expires_and_is_scoped_to_nas() {
        let now = Instant::now();
        let service = DeviceId::from_bytes([1; 32]);
        let mut cache = History::from([(service, ("use1", now))]);
        assert_eq!(
            preferred(&mut cache, DeviceId::from_bytes([2; 32]), now),
            None
        );
        assert_eq!(preferred(&mut cache, service, now), Some("use1"));
        assert_eq!(
            preferred(&mut cache, service, now + Duration::from_secs(900)),
            None
        );
        assert!(cache.is_empty());
    }

    #[test]
    fn bounded_timeout() {
        assert_eq!(stalled_after(Duration::ZERO).as_secs(), 6);
        assert_eq!(stalled_after(Duration::from_secs(9)).as_secs(), 14);
        assert_eq!(deadline(Duration::ZERO).as_secs(), 8);
        assert_eq!(deadline(Duration::from_secs(3)).as_secs(), 16);
        assert_eq!(deadline(Duration::from_secs(60)).as_secs(), 24);
    }
}
