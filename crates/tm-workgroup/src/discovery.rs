//! Short-lived hints travel only inside authenticated workgroup exchanges.
//! A hint authorizes neither a roster change nor a content request.
use crate::{NetworkConfig, SignedRoster, model::now_ms};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, net::SocketAddr};
use tm_core::device::DeviceId;
use tm_identity::device_key::DeviceKey;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Hint {
    pub(crate) device: DeviceId,
    pub(crate) issued: i64,
    pub(crate) addresses: Vec<SocketAddr>,
    signature: Vec<u8>,
}
impl Hint {
    fn payload(&self, group: &str) -> Vec<u8> {
        let mut bytes = b"tm-direct-pex-v1\0".to_vec();
        bytes.extend(
            serde_json::to_vec(&(group, self.device, self.issued, &self.addresses))
                .expect("plain address tuple"),
        );
        bytes
    }
    fn nas_payload(&self, service: DeviceId) -> Vec<u8> {
        let mut bytes = b"tm-direct-nas-callback-v1\0".to_vec();
        bytes.extend(
            serde_json::to_vec(&(service, self.device, self.issued, &self.addresses))
                .expect("plain address tuple"),
        );
        bytes
    }
    pub(crate) fn callback(
        key: &DeviceKey,
        service: DeviceId,
        addresses: &[SocketAddr],
    ) -> Option<Self> {
        let addresses: Vec<_> = addresses
            .iter()
            .copied()
            .filter(public_candidate)
            .take(8)
            .collect();
        if addresses.is_empty() {
            return None;
        }
        let mut h = Self {
            device: key.device_id(),
            issued: now_ms(),
            addresses,
            signature: vec![],
        };
        h.signature = key.sign(&h.nas_payload(service)).to_vec();
        Some(h)
    }
    pub(crate) fn valid_callback(&self, service: DeviceId) -> bool {
        self.current(now_ms())
            && (1..=8).contains(&self.addresses.len())
            && self.addresses.iter().all(public_candidate)
            && self.signature.as_slice().try_into().is_ok_and(|s| {
                DeviceKey::verify(self.device.as_bytes(), &self.nas_payload(service), s).is_ok()
            })
    }
    pub(crate) fn forward(self, service: DeviceId, connection: iroh::endpoint::Connection) {
        if connection.remote_id().as_bytes() != service.as_bytes() || !self.valid_callback(service)
        {
            return;
        }
        let Ok(bytes) = serde_json::to_vec(&self) else {
            return;
        };
        tokio::spawn(async move {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                if let Ok(mut stream) = connection.open_uni().await
                    && stream.write_all(&bytes).await.is_ok()
                {
                    if stream.finish().is_ok() {
                        tracing::info!(target:"tm_workgroup::diagnostics", event="nas_candidate_sent");
                    }
                }
            })
            .await;
        });
    }
    fn current(&self, now: i64) -> bool {
        (now - 90_000..=now + 10_000).contains(&self.issued)
    }
    fn valid(&self, group: &str, c: &NetworkConfig, now: i64) -> bool {
        self.current(now)
            && (1..=8).contains(&self.addresses.len())
            && self.addresses.iter().all(|a| c.accepts_address(*a))
            && self.signature.as_slice().try_into().is_ok_and(|s| {
                DeviceKey::verify(self.device.as_bytes(), &self.payload(group), s).is_ok()
            })
    }
}

fn public_candidate(a: &SocketAddr) -> bool {
    NetworkConfig::default().accepts_address(*a)
        && !matches!(a.ip(),std::net::IpAddr::V4(ip) if ip.is_private())
}

/// Only an already authenticated and allowed client can submit a callback.
/// The server must independently check the signed subject against its allowlist.
pub async fn read_nas_hints(
    mut stream: iroh::endpoint::RecvStream,
    sender: DeviceId,
    service: DeviceId,
) -> Vec<(DeviceId, SocketAddr)> {
    let Ok(Ok(bytes)) =
        tokio::time::timeout(std::time::Duration::from_secs(2), stream.read_to_end(2048)).await
    else {
        return vec![];
    };
    let Ok(h) = serde_json::from_slice::<Hint>(&bytes) else {
        return vec![];
    };
    if h.device == sender || h.device == service || !h.valid_callback(service) {
        return vec![];
    }
    h.addresses.into_iter().map(|a| (h.device, a)).collect()
}

#[derive(Default)]
pub(crate) struct Discovery {
    group: String,
    cache: HashMap<DeviceId, Hint>,
    callbacks: HashMap<DeviceId, PendingCallback>,
}

struct PendingCallback {
    service: DeviceId,
    source: DeviceId,
    hint: Hint,
    sent: Option<i64>,
}

impl Discovery {
    fn prune(&mut self, roster: &SignedRoster, now: i64) {
        if self.group != roster.roster.group_id {
            self.group.clone_from(&roster.roster.group_id);
            self.cache.clear();
            self.callbacks.clear();
        }
        self.callbacks.retain(|id, p| {
            p.hint.current(now)
                && roster.active_member(*id).is_some()
                && roster.active_member(p.source).is_some()
        });
        self.cache
            .retain(|id, h| h.current(now) && roster.active_member(*id).is_some());
    }
    #[cfg(feature = "test-support")]
    pub fn attempted(&self, id: DeviceId, addr: SocketAddr) -> bool {
        self.callbacks
            .get(&id)
            .is_some_and(|p| p.sent.is_some() && p.hint.addresses.contains(&addr))
    }
    pub fn clear_callbacks(&mut self) {
        self.callbacks.clear();
    }

    // Only the signed subject may introduce its own hint. A directly received
    // hint can cross one further authenticated group link, never loop.
    pub fn remember_callbacks(
        &mut self,
        roster: &SignedRoster,
        me: DeviceId,
        remote: DeviceId,
        service: DeviceId,
        direct: Option<Hint>,
        via: Vec<Hint>,
    ) {
        let now = now_ms();
        self.prune(roster, now);
        if !roster.roster.authorization_is_current()
            || roster.active_member(me).is_none()
            || roster.active_member(remote).is_none()
        {
            return;
        }
        let own = direct.filter(|h| h.device == remote);
        for h in own
            .into_iter()
            .chain(via.into_iter().take(3).filter(|h| h.device != remote))
        {
            if h.device == me
                || h.device == service
                || roster.active_member(h.device).is_none()
                || !h.valid_callback(service)
            {
                continue;
            }
            let mut sent = None;
            if let Some(old) = self
                .callbacks
                .get(&h.device)
                .filter(|p| p.service == service)
            {
                if old.hint.issued > h.issued
                    || (old.hint.issued == h.issued
                        && (remote != h.device || old.source == h.device))
                {
                    continue;
                }
                if old.hint.addresses == h.addresses {
                    sent = old.sent;
                }
            }
            self.callbacks.insert(
                h.device,
                PendingCallback {
                    service,
                    source: remote,
                    hint: h,
                    sent,
                },
            );
        }
    }

    pub fn for_helper(
        &mut self,
        roster: &SignedRoster,
        peer: DeviceId,
        service: DeviceId,
    ) -> Vec<Hint> {
        let now = now_ms();
        self.prune(roster, now);
        let mut eligible: Vec<_> = self
            .callbacks
            .values()
            .filter(|p| p.service == service && p.source == p.hint.device && p.source != peer)
            .collect();
        eligible.sort_by_key(|p| p.source);
        let start = (now as usize / 5000 * 3) % eligible.len().max(1);
        eligible
            .iter()
            .cycle()
            .skip(start)
            .take(eligible.len().min(3))
            .map(|p| p.hint.clone())
            .collect()
    }

    pub fn due(&mut self, roster: &SignedRoster, service: DeviceId) -> Vec<Hint> {
        let now = now_ms();
        self.prune(roster, now);
        if !roster.roster.authorization_is_current() {
            return vec![];
        }
        let mut ready: Vec<_> = self
            .callbacks
            .values_mut()
            .filter(|p| {
                p.service == service && p.sent.is_none_or(|t| now.saturating_sub(t) >= 15_000)
            })
            .collect();
        ready.sort_by_key(|p| p.sent);
        ready
            .into_iter()
            .take(4)
            .map(|p| {
                p.sent = Some(now);
                p.hint.clone()
            })
            .collect()
    }
    pub fn exchange(
        &mut self,
        roster: &SignedRoster,
        key: &DeviceKey,
        peer: DeviceId,
        addresses: Vec<SocketAddr>,
    ) -> Vec<Hint> {
        let now = now_ms();
        self.prune(roster, now);
        let mut out = Vec::new();
        if !addresses.is_empty() {
            let mut own = Hint {
                device: key.device_id(),
                issued: now,
                addresses,
                signature: vec![],
            };
            own.signature = key.sign(&own.payload(&self.group)).to_vec();
            out.push(own);
        }
        // Rotate the bounded set without letting a large group monopolize a frame.
        let eligible: Vec<_> = self.cache.values().filter(|h| h.device != peer).collect();
        let start = (now as usize / 5000 * 7) % eligible.len().max(1);
        out.extend(
            eligible
                .iter()
                .cycle()
                .skip(start)
                .take(eligible.len().min(7))
                .map(|h| (*h).clone()),
        );
        out
    }
    pub fn receive(
        &mut self,
        roster: &SignedRoster,
        me: DeviceId,
        c: &NetworkConfig,
        hints: Vec<Hint>,
    ) -> bool {
        let now = now_ms();
        self.prune(roster, now);
        let mut changed = false;
        for h in hints.into_iter().take(8) {
            if h.device == me
                || roster.active_member(h.device).is_none()
                || self
                    .cache
                    .get(&h.device)
                    .is_some_and(|old| old.issued >= h.issued)
                || !h.valid(&self.group, c, now)
            {
                continue;
            }
            changed |= self
                .cache
                .get(&h.device)
                .is_none_or(|old| old.addresses != h.addresses);
            self.cache.insert(h.device, h);
        }
        changed
    }
    pub fn addresses(&self, roster: &SignedRoster, id: DeviceId) -> Vec<SocketAddr> {
        if self.group == roster.roster.group_id
            && roster.active_member(id).is_some()
            && let Some(h) = self.cache.get(&id)
            && h.current(now_ms())
        {
            return h.addresses.clone();
        }
        vec![]
    }
}

// Never send a private-address hint to an arbitrary routed subnet.
pub fn reachable_scope(target: SocketAddr, local: &[SocketAddr]) -> bool {
    match target.ip() {
        std::net::IpAddr::V4(ip) if ip.is_private() => local.iter().any(
            |a| matches!(a.ip(),std::net::IpAddr::V4(src) if src.octets()[..3]==ip.octets()[..3]),
        ),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn callback_requires_specific_nas_and_public_addresses() {
        let key = DeviceKey::generate();
        let nas = DeviceKey::generate().device_id();
        let mut h = Hint::callback(
            &key,
            nas,
            &[
                "10.1.1.2:1234".parse().unwrap(),
                "[2400::1234]:47840".parse().unwrap(),
            ],
        )
        .unwrap();
        assert_eq!(h.addresses.len(), 1);
        assert!(h.valid_callback(nas));
        assert!(!h.valid_callback(key.device_id()));
        h.addresses[0].set_port(80);
        assert!(!h.valid_callback(nas));
    }
    #[test]
    fn signature_scope_and_expiry() {
        let key = DeviceKey::generate();
        let config = NetworkConfig::default();
        let mut h = Hint {
            device: key.device_id(),
            issued: 100000,
            addresses: vec!["10.0.0.2:47840".parse().unwrap()],
            signature: vec![],
        };
        h.signature = key.sign(&h.payload("one")).to_vec();
        assert!(h.valid("one", &config, 100000));
        assert!(!h.valid("two", &config, 100000));
        assert!(!h.valid("one", &config, 190001));
        assert!(!h.valid("one", &config, 89999));
        assert!(!reachable_scope(
            h.addresses[0],
            &["10.0.1.3:47840".parse().unwrap()]
        ));
        assert!(reachable_scope(
            h.addresses[0],
            &["10.0.0.3:47840".parse().unwrap()]
        ));
        h.addresses[0].set_port(123);
        assert!(!h.valid("one", &config, 100000));
    }
}
