use super::*;

const CACHE: &str = "signed_nas_profile_v1";

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct NasProfile {
    pub service: DeviceId,
    pub addresses: Vec<SocketAddr>,
    pub ca: String,
}

impl NasProfile {
    pub fn valid(&self) -> bool {
        use tokio_rustls::rustls::{
            RootCertStore,
            pki_types::{CertificateDer, pem::PemObject},
        };
        if !(1..=8).contains(&self.addresses.len())
            || self
                .addresses
                .iter()
                .any(|a| !nas_tunnel::valid_candidate(*a))
            || nas_tunnel::destination(self.service, self.addresses.clone()).is_err()
            || self.ca.len() > 65536
        {
            return false;
        }
        // Reject PEM comments, unrelated blocks and trailing data before signing.
        let mut inside = false;
        let mut count = 0;
        for line in self.ca.lines() {
            match line {
                "-----BEGIN CERTIFICATE-----" if !inside => inside = true,
                "-----END CERTIFICATE-----" if inside => {
                    inside = false;
                    count += 1;
                }
                "" => (),
                _ if inside
                    && line
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)) =>
                {
                    ()
                }
                _ => return false,
            }
        }
        let mut roots = RootCertStore::empty();
        for der in CertificateDer::pem_slice_iter(self.ca.as_bytes()) {
            if !der.is_ok_and(|d| roots.add(d).is_ok()) {
                return false;
            }
        }
        !inside && count > 0 && roots.len() == count
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct SignedProfile {
    group: String,
    pub(super) revision: u64,
    profile: Option<NasProfile>,
    signature: Vec<u8>,
}

impl SignedProfile {
    fn payload(&self) -> Vec<u8> {
        serde_json::to_vec(&(
            "teammanager/nas-profile/v1",
            &self.group,
            self.revision,
            &self.profile,
        ))
        .expect("serializable profile")
    }
    fn valid(&self, r: &Roster) -> bool {
        self.group == r.group_id
            && self.revision > 0
            && <&[u8; 64]>::try_from(self.signature.as_slice()).is_ok_and(|sig| {
                DeviceKey::verify(r.admin.as_bytes(), &self.payload(), sig).is_ok()
            })
            && self.profile.as_ref().is_none_or(NasProfile::valid)
    }
}

#[derive(Default)]
pub(super) struct ProfileCache {
    latest: Option<SignedProfile>,
    published: bool,
}

impl ProfileCache {
    pub(super) fn needs_bootstrap_dial(&self, group: &str, admin: bool) -> bool {
        if admin {
            self.published && self.revision(group) > 0
        } else {
            self.revision(group) == 0
        }
    }

    pub(super) fn revision(&self, group: &str) -> u64 {
        self.latest
            .as_ref()
            .filter(|p| p.group == group)
            .map_or(0, |p| p.revision)
    }
    pub(super) fn load(store: &SqliteStore, r: &Roster) -> Result<Self> {
        let latest = store
            .collaboration_local_get(&r.group_id, CACHE)?
            .and_then(|raw| serde_json::from_str::<SignedProfile>(&raw).ok())
            .filter(|p| p.valid(r));
        Ok(Self {
            latest,
            published: false,
        })
    }
    fn save(&mut self, store: &SqliteStore, next: SignedProfile) -> Result<()> {
        let raw = serde_json::to_string(&next)
            .map_err(|_| WorkgroupError::Invalid("NAS 配置编码失败".into()))?;
        store.collaboration_local_put(&next.group, CACHE, &raw)?;
        self.latest = Some(next);
        Ok(())
    }
}

impl Manager {
    pub fn publish_nas_profile(&self, profile: Option<NasProfile>) -> Result<()> {
        let r = self.sync_roster()?.roster;
        if r.admin != self.key.device_id() {
            return Err(WorkgroupError::Unauthorized);
        }
        let mut cache = self.profile.lock().unwrap();
        cache.published = false;
        let last = cache.latest.as_ref().filter(|p| p.group == r.group_id);
        if last.is_none_or(|p| p.profile != profile) {
            if profile.as_ref().is_some_and(|p| !p.valid()) {
                return Err(WorkgroupError::Invalid("NAS 下发配置无效".into()));
            }
            let revision = last
                .map_or(Ok(1), |p| next_revision(p.revision))?
                .max(now_ms() as u64);
            let mut next = SignedProfile {
                group: r.group_id,
                revision,
                profile,
                signature: vec![],
            };
            next.signature = self.key.sign(&next.payload()).to_vec();
            cache.save(&self.store, next)?;
        }
        cache.published = true;
        Ok(())
    }

    pub fn nas_profile(&self) -> Result<Option<(u64, Option<NasProfile>)>> {
        let r = self.sync_roster()?.roster;
        let cache = self.profile.lock().unwrap();
        Ok(cache
            .latest
            .as_ref()
            .filter(|p| {
                p.group == r.group_id && (r.admin != self.key.device_id() || cache.published)
            })
            .map(|p| (p.revision, p.profile.clone())))
    }

    pub(super) fn outgoing_profile(
        &self,
        r: &SignedRoster,
        peer: DeviceId,
    ) -> Option<SignedProfile> {
        if r.active_member(self.key.device_id()).is_none()
            || r.active_member(peer).is_none()
            || !r.roster.authorization_is_current()
        {
            return None;
        }
        let cache = self.profile.lock().unwrap();
        cache.latest.clone().filter(|p| {
            (cache.published || self.key.device_id() != r.roster.admin)
                && p.group == r.roster.group_id
        })
    }

    pub(super) fn receive_profile(&self, peer: DeviceId, next: Option<SignedProfile>) {
        let Some(next) = next else { return };
        let Ok(r) = self.sync_roster() else { return };
        // The sender may be a relay. Only the pinned administrator's signature
        // authorizes a change. The administrator never consumes relayed state.
        if self.key.device_id() == r.roster.admin
            || peer == self.key.device_id()
            || r.active_member(peer).is_none()
        {
            return;
        }
        let mut cache = self.profile.lock().unwrap();
        if cache
            .latest
            .as_ref()
            .is_some_and(|p| p.group == next.group && p.revision >= next.revision)
        {
            return;
        }
        if next.valid(&r.roster) && cache.save(&self.store, next).is_err() {
            tracing::warn!("无法保存工作组 NAS 配置");
        }
    }
}

#[cfg(all(test, feature = "test-support"))]
#[tokio::test]
async fn profile_signature_scope_replay_and_restart() {
    let a = super::tests::new_admin();
    let b = super::tests::new_admin();
    a.create("profile".into(), "a".into()).await.unwrap();
    b.join_with_invitation(None, "b".into(), a.invitation().await.unwrap())
        .await
        .unwrap();
    let c = super::tests::new_admin();
    c.join_with_invitation(None, "c".into(), a.invitation().await.unwrap())
        .await
        .unwrap();
    b.receive_sync_roster(a.sync_roster().unwrap())
        .await
        .unwrap();
    let r = b.sync_roster().unwrap();
    a.stop().await.unwrap();
    a.publish_nas_profile(None).unwrap();
    let (rev, tombstone) = a.nas_profile().unwrap().unwrap();
    assert!(rev > 0 && tombstone.is_none());
    a.publish_nas_profile(None).unwrap();
    assert_eq!(a.nas_profile().unwrap().unwrap().0, rev);
    let mut msg = SignedProfile {
        group: r.roster.group_id.clone(),
        revision: 7,
        profile: None,
        signature: vec![],
    };
    msg.signature = a.key.sign(&msg.payload()).to_vec();
    let mut modified = msg.clone();
    modified.revision += 1;
    b.receive_profile(r.roster.admin, Some(modified));
    b.receive_profile(b.key.device_id(), Some(msg.clone()));
    assert!(b.nas_profile().unwrap().is_none());
    let mut forged = msg.clone();
    forged.signature = c.key.sign(&forged.payload()).to_vec();
    b.receive_profile(c.key.device_id(), Some(forged));
    assert!(b.nas_profile().unwrap().is_none());
    b.receive_profile(c.key.device_id(), Some(msg.clone()));
    assert_eq!(b.nas_profile().unwrap().unwrap().0, 7);
    msg.revision = 6;
    msg.signature = a.key.sign(&msg.payload()).to_vec();
    b.receive_profile(c.key.device_id(), Some(msg.clone()));
    assert_eq!(
        ProfileCache::load(&b.store, &r.roster)
            .unwrap()
            .revision(&r.roster.group_id),
        7
    );
    msg.group = "other".into();
    msg.revision = 8;
    msg.signature = a.key.sign(&msg.payload()).to_vec();
    assert!(!msg.valid(&r.roster));
    let legacy = serde_json::to_vec(&r).unwrap();
    assert!(
        serde_json::from_slice::<EnrollmentReply>(&legacy)
            .unwrap()
            .nas
            .is_none()
    );
    let upgraded = serde_json::to_vec(&EnrollmentReply {
        signed: r,
        nas: Some(msg),
    })
    .unwrap();
    assert!(serde_json::from_slice::<SignedRoster>(&upgraded).is_ok());
    let relayed = b
        .wire_for_exchange(c.key.device_id(), Some(0))
        .unwrap()
        .nas
        .unwrap();
    c.receive_profile(b.key.device_id(), Some(relayed));
    assert_eq!(c.nas_profile().unwrap().unwrap().0, 7);
    assert!(
        b.wire_for_exchange(c.key.device_id(), Some(7))
            .unwrap()
            .nas
            .is_none()
    );
    b.stop().await.unwrap();
    c.stop().await.unwrap();
}
