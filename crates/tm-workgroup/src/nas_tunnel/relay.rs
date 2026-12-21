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
                .keep_alive_interval(Duration::from_secs(8))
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
    }
}
fn deadline(sample: Duration) -> Duration {
    (sample.saturating_mul(4) + Duration::from_secs(4))
        .clamp(Duration::from_secs(8), Duration::from_secs(24))
}
async fn dial(key: SecretKey, service: DeviceId, avoid: Option<&str>) -> Option<Arc<Path>> {
    let id = iroh::PublicKey::from_bytes(service.as_bytes()).ok()?;
    let mut probes = JoinSet::new();
    for region in REGIONS {
        let key = key.clone();
        let last = Some(region) == avoid;
        probes.spawn(async move{
            if last {sleep(Duration::from_secs(5)).await;}
            let start=Instant::now();
            let ep=bind(key,region,false).await?;
            timeout(Duration::from_secs(15),ep.online()).await.ok()?;
            let elapsed=start.elapsed();
            let dest=EndpointAddr::new(id).with_relay_url(url(region));
            let handshake=async{
                let conn=ep.connect(dest,ALPN).await.ok()?;
                if conn.remote_id()!=id{return None}
                let mut ready=conn.accept_uni().await.ok()?;
                if ready.read_to_end(CALLBACK_READY.len()).await.ok()?!=CALLBACK_READY || !conn.paths().iter().any(|p|p.is_selected()&&p.is_relay()){return None}
                Some(conn)
            };
            let limit=deadline(elapsed);
            if let Ok(Some(conn))=timeout(limit,handshake).await {
                tracing::info!(target:"tm_workgroup::diagnostics",event="nas_relay_ready",region,probe_ms=start.elapsed().as_millis() as u64);
                return Some(Arc::new(Path{conn,region,_ep:ep}))
            }
            tracing::warn!(target:"tm_workgroup::diagnostics",event="nas_relay_failed",region);
            None
        });
    }
    while let Some(candidate) = probes.join_next().await {
        if let Ok(Some(path)) = candidate {
            return Some(path);
        }
    }
    None
}

pub(super) async fn maintain(key: SecretKey, service: DeviceId, session: Arc<Session>) {
    let _owner = session.relay_owner.lock().await;
    let mut avoid = None;
    let mut backoff = 3;
    loop {
        if session.healthy().is_some() {
            session.relay.send_replace(None);
            sleep(Duration::from_secs(1)).await;
            continue;
        }
        let current = session.active_relay();
        let path = if let Some(current) = current {
            current
        } else {
            let Some(path) = dial(key.clone(), service, avoid).await else {
                sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(60);
                continue;
            };
            if session.healthy().is_some() {
                continue;
            }
            session.relay.send_replace(Some(path.clone()));
            backoff = 3;
            path
        };
        let mut last = Instant::now();
        let mut count = path.conn.stats().udp_rx.datagrams;
        loop {
            tokio::select! {
                _=path.conn.closed()=>break,
                _=sleep(Duration::from_secs(2))=>{
                    if session.healthy().is_some(){break}
                    let n=path.conn.stats().udp_rx.datagrams;
                    if n!=count {count=n;last=Instant::now();}
                    if last.elapsed()>deadline(path.rtt())+Duration::from_secs(12) {
                        path.conn.close(1u8.into(),b"NAS relay stalled");
                        break;
                    }
                }
            }
        }
        avoid = Some(path.region);
        session.relay.send_replace(None);
        sleep(Duration::from_millis(250)).await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_timeout() {
        assert_eq!(deadline(Duration::ZERO).as_secs(), 8);
        assert_eq!(deadline(Duration::from_secs(3)).as_secs(), 16);
        assert_eq!(deadline(Duration::from_secs(60)).as_secs(), 24);
    }
}
