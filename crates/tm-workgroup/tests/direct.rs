#![cfg(feature = "test-support")]
use std::{
    net::{Ipv6Addr, UdpSocket},
    sync::Arc,
    time::Duration,
};
use tm_core::{
    device::TrustStatus,
    repo::{DeviceRepository, MemberRepository},
};
use tm_identity::device_key::DeviceKey;
use tm_storage::repo_impl::SqliteRepo;
use tm_storage::{db::SqliteStore, migrations::migrate};
use tm_workgroup::*;

fn config() -> NetworkConfig {
    let socket = UdpSocket::bind("[::1]:0").unwrap();
    let port = socket.local_addr().unwrap().port();
    NetworkConfig {
        port,
        bind_ip: Ipv6Addr::LOCALHOST,
        advertised_ip: Some(Ipv6Addr::LOCALHOST),
        retry_interval: Duration::from_millis(100),
        allow_loopback: true,
        ..NetworkConfig::default()
    }
}
fn manager() -> (
    Arc<Manager>,
    Arc<SqliteStore>,
    Arc<DeviceKey>,
    Arc<MemoryGroupSecretStore>,
    NetworkConfig,
) {
    let store = Arc::new(SqliteStore::open_in_memory().unwrap());
    migrate(&store).unwrap();
    let key = Arc::new(DeviceKey::generate());
    let secrets = Arc::new(MemoryGroupSecretStore::default());
    let c = config();
    (
        Manager::new(store.clone(), key.clone(), secrets.clone(), c.clone()).unwrap(),
        store,
        key,
        secrets,
        c,
    )
}
async fn wait_connected(m: &Manager, count: usize) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while m.status().unwrap().connected_peers.len() != count {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn actual_ipv6_enrollment_rotation_revoke_and_restart() {
    let (a, astore, _, _, _) = manager();
    let (b, bstore, bkey, bsecrets, bc) = manager();
    let (c, _, _, _, _) = manager();
    a.create("研发组".into(), "管理员".into()).await.unwrap();
    let invite = a.invitation().await.unwrap();
    assert!(
        b.join("错名".into(), "小李".into(), invite.clone())
            .await
            .is_err()
    );
    assert!(!b.status().unwrap().running);
    let mut broken = invite.clone().into_bytes();
    let last = broken.len() - 5;
    broken[last] = if broken[last] == b'A' { b'B' } else { b'A' };
    assert!(
        b.join(
            "研发组".into(),
            "小李".into(),
            String::from_utf8(broken).unwrap()
        )
        .await
        .is_err()
    );
    assert!(!b.has_group());
    b.join("研发组".into(), "小李".into(), invite.clone())
        .await
        .unwrap();
    wait_connected(&b, 1).await;
    let status = b.status().unwrap();
    assert!(status.authorization_does_not_expire);
    let member = status.local_member_id.unwrap();
    let repo = SqliteRepo::new(&bstore);
    assert!(MemberRepository::get(&repo, member).unwrap().is_some());
    assert_eq!(
        DeviceRepository::get(&repo, bkey.device_id())
            .unwrap()
            .unwrap()
            .trust_status,
        TrustStatus::Trusted
    );
    b.stop().await.unwrap();
    let restored = Manager::new(bstore.clone(), bkey.clone(), bsecrets, bc).unwrap();
    restored.start().await.unwrap();
    wait_connected(&restored, 1).await;
    assert_eq!(restored.status().unwrap().local_member_id, Some(member));
    let new_invite = a.rotate().await.unwrap();
    assert_ne!(invite, new_invite);
    assert!(
        c.join("研发组".into(), "小王".into(), invite.clone())
            .await
            .is_err()
    );
    assert!(!c.has_group());
    c.join("研发组".into(), "小王".into(), new_invite.clone())
        .await
        .unwrap();
    wait_connected(&a, 2).await;
    wait_connected(&restored, 2).await;
    wait_connected(&c, 2).await;
    a.stop().await.unwrap();
    wait_connected(&restored, 1).await;
    wait_connected(&c, 1).await;
    assert!(restored.local_content_peer().is_ok());
    assert!(c.local_content_peer().is_ok());
    a.start().await.unwrap();
    wait_connected(&a, 2).await;
    a.revoke(bkey.device_id()).await.unwrap();
    wait_connected(&a, 1).await;
    assert_eq!(
        DeviceRepository::get(&SqliteRepo::new(&astore), bkey.device_id())
            .unwrap()
            .unwrap()
            .trust_status,
        TrustStatus::Revoked
    );
    assert!(
        restored
            .join("研发组".into(), "小李".into(), new_invite)
            .await
            .is_err()
    );
    restored.stop().await.unwrap();
    c.stop().await.unwrap();
    a.stop().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cached_roster_supports_offline_admin_and_same_names_do_not_merge() {
    let (a, _, _, _, _) = manager();
    let (b, _, _, _, _) = manager();
    let (c, _, _, _, _) = manager();
    let (d, _, _, _, _) = manager();
    a.create("同名组".into(), "A".into()).await.unwrap();
    d.create("同名组".into(), "D".into()).await.unwrap();
    let invite = a.invitation().await.unwrap();
    b.join("同名组".into(), "B".into(), invite.clone())
        .await
        .unwrap();
    c.join("同名组".into(), "C".into(), invite).await.unwrap();
    wait_connected(&b, 2).await;
    wait_connected(&c, 2).await;
    assert_ne!(a.status().unwrap().group_id, d.status().unwrap().group_id);
    assert_eq!(d.status().unwrap().connected_peers.len(), 0);
    a.stop().await.unwrap();
    b.stop().await.unwrap();
    c.stop().await.unwrap();
    b.start().await.unwrap();
    c.start().await.unwrap();
    wait_connected(&b, 1).await;
    wait_connected(&c, 1).await;
    b.stop().await.unwrap();
    c.stop().await.unwrap();
    d.stop().await.unwrap();
}

#[tokio::test]
async fn signed_roster_forgery_and_expiration_and_recovery_are_failclosed() {
    let (a, store, key, secrets, c) = manager();
    a.create("组".into(), "A".into()).await.unwrap();
    let json = store.load_workgroup().unwrap().unwrap();
    let mut signed: SignedRoster = serde_json::from_str(&json).unwrap();
    signed.roster.members[0].name = "forged".into();
    assert!(
        signed
            .verify(key.device_id(), &signed.roster.group_id, &c)
            .is_err()
    );
    let mut weak = signed.clone();
    weak.roster.admin = tm_core::device::DeviceId::from_bytes([0u8; 32]);
    weak.signature = vec![0; 64];
    assert!(
        weak.verify(weak.roster.admin, &weak.roster.group_id, &c)
            .is_err()
    );
    a.quarantine_after_recovery().unwrap();
    assert!(a.status().unwrap().quarantined);
    a.stop().await.unwrap();
    let reopened = Manager::new(store, key, secrets, c).unwrap();
    assert!(reopened.start().await.is_err());
    assert!(reopened.invitation().await.is_err());
    assert!(!NetworkConfig::default().accepts_address("[::1]:47840".parse().unwrap()));
    assert!(NetworkConfig::default().accepts_address("192.168.1.1:47840".parse().unwrap()));
    for ip in ["127.0.0.1", "192.168.1.255", "169.254.1.1", "100.64.0.1", "224.0.0.1", "0.0.0.0", "198.51.100.2"] {
        assert!(!NetworkConfig::default().accepts_address(format!("{ip}:47840").parse().unwrap()));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authorization_expiration_closes_live_sessions_and_blocks_restart() {
    let (b, _, _, _, _) = manager();
    let (c, _, _, _, _) = manager();
    // Use the signed administrator's short lease, and then take the administrator offline.
    let store = Arc::new(SqliteStore::open_in_memory().unwrap());
    migrate(&store).unwrap();
    let mut cfg = config();
    cfg.authorization_ttl = Some(Duration::from_secs(3));
    let admin = Manager::new(
        store,
        Arc::new(DeviceKey::generate()),
        Arc::new(MemoryGroupSecretStore::default()),
        cfg,
    )
    .unwrap();
    admin.create("短期组".into(), "A".into()).await.unwrap();
    b.join(
        "短期组".into(),
        "B".into(),
        admin.invitation().await.unwrap(),
    )
    .await
    .unwrap();
    c.join(
        "短期组".into(),
        "C".into(),
        admin.invitation().await.unwrap(),
    )
    .await
    .unwrap();
    wait_connected(&b, 2).await;
    wait_connected(&c, 2).await;
    admin.stop().await.unwrap();
    wait_connected(&b, 1).await;
    wait_connected(&c, 1).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(b.status().unwrap().last_error.unwrap().contains("过期"));
    wait_connected(&b, 0).await;
    wait_connected(&c, 0).await;
    b.stop().await.unwrap();
    assert!(b.start().await.is_err());
    assert!(!b.status().unwrap().running);
    c.stop().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unsolicited_signed_group_frame_cannot_enroll_an_unconfigured_endpoint() {
    use iroh::{
        Endpoint, EndpointAddr,
        endpoint::{RelayMode, presets},
    };
    let (victim, store, key, _, cfg) = manager();
    victim.start().await.unwrap();
    let attacker = DeviceKey::generate();
    let raw = Endpoint::builder(presets::Minimal)
        .secret_key(iroh::SecretKey::from_bytes(&attacker.to_seed_bytes()))
        .alpns(vec![GROUP_ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .bind_addr("[::1]:0")
        .unwrap()
        .bind()
        .await
        .unwrap();
    let group = tm_core::ids::MemberId::new().to_string();
    let signed = SignedRoster::sign(
        Roster {
            group_id: group,
            name: "恶意组".into(),
            admin: attacker.device_id(),
            revision: 1,
            invitation_epoch: 1,
            valid_until_ms: i64::MAX,
            members: vec![
                GroupMember {
                    device_id: attacker.device_id(),
                    member_id: tm_core::ids::MemberId::new(),
                    name: "攻击者".into(),
                    addresses: vec!["[::1]:50001".parse().unwrap()],
                    revoked: false,
                },
                GroupMember {
                    device_id: key.device_id(),
                    member_id: tm_core::ids::MemberId::new(),
                    name: "受害者".into(),
                    addresses: vec![format!("[::1]:{}", cfg.port).parse().unwrap()],
                    revoked: false,
                },
            ],
        },
        &attacker,
    )
    .unwrap();
    let member = signed.roster.members[0].member_id;
    let address =
        EndpointAddr::new(iroh::PublicKey::from_bytes(key.device_id().as_bytes()).unwrap())
            .with_ip_addr(format!("[::1]:{}", cfg.port).parse().unwrap());
    let conn = raw.connect(address, GROUP_ALPN).await.unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(&serde_json::to_vec(&serde_json::json!({"device_id":attacker.device_id(),"member_id":member,"roster":signed})).unwrap()).await.unwrap();
    send.finish().unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(3), recv.read_to_end(128 * 1024))
            .await
            .unwrap()
            .is_err()
    );
    assert!(!victim.has_group());
    assert!(store.load_workgroup().unwrap().is_none());
    raw.close().await;
    victim.stop().await.unwrap();
}
