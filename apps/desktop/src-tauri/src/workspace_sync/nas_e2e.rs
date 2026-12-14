use super::*;
use std::{env, net::UdpSocket, path::Path, sync::Arc};
use tm_identity::store::{MemoryKeyProvider, SecretKeyProvider};
use tm_workgroup::{MemoryGroupSecretStore, NetworkConfig};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::watch,
    task::{JoinHandle, JoinSet},
};

struct NasFixture {
    url: String,
    account: String,
    password: zeroize::Zeroizing<String>,
    ca: Vec<u8>,
}

impl NasFixture {
    fn from_env() -> Self {
        let required = |name| env::var(name).unwrap_or_else(|_| panic!("missing {name}"));
        let password = std::fs::read_to_string(required("TM_NAS_E2E_PASSWORD_FILE"))
            .expect("read isolated NAS test account password file");
        Self {
            url: required("TM_NAS_E2E_URL"),
            account: required("TM_NAS_E2E_ACCOUNT"),
            password: zeroize::Zeroizing::new(password.trim_end_matches(['\r', '\n']).to_owned()),
            ca: std::fs::read(required("TM_NAS_E2E_CA")).expect("read isolated NAS CA"),
        }
    }

    fn configure(&self, state: &AppState, url: &str) {
        state
            .nas
            .configure_sync_test(
                url.to_owned(),
                state.workgroup.local_content_peer().unwrap().group_id,
                self.account.clone(),
                self.password.to_string(),
                &self.ca,
            )
            .unwrap();
    }
}

/// Interrupt the clients' connection to the isolated NAS without changing their
/// saved settings. TLS remains end to end to the NAS HTTPS service.
struct NasLink {
    endpoint: String,
    online: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl NasLink {
    async fn new(upstream: &str) -> Self {
        let mut endpoint = reqwest::Url::parse(upstream).unwrap();
        assert_eq!(endpoint.scheme(), "https");
        let upstream_host = endpoint
            .host_str()
            .unwrap()
            .trim_matches(['[', ']'])
            .to_owned();
        let upstream_port = endpoint.port_or_known_default().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        endpoint.set_host(Some("127.0.0.1")).unwrap();
        endpoint
            .set_port(Some(listener.local_addr().unwrap().port()))
            .unwrap();
        let (online, enabled) = watch::channel(true);
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    result = listener.accept() => {
                        let (mut client, _) = result.unwrap();
                        if !*enabled.borrow() {
                            continue;
                        }
                        let host = upstream_host.clone();
                        let mut enabled = enabled.clone();
                        connections.spawn(async move {
                            tokio::select! {
                                _ = enabled.wait_for(|online| !online) => {}
                                _ = async {
                                    if let Ok(mut nas) = TcpStream::connect((host.as_str(), upstream_port)).await {
                                        let _ = copy_bidirectional(&mut client, &mut nas).await;
                                    }
                                } => {}
                            }
                        });
                    }
                    _ = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });
        Self {
            endpoint: endpoint.to_string(),
            online,
            task,
        }
    }

    fn set_online(&self, online: bool) {
        self.online.send_replace(online);
    }
}

impl Drop for NasLink {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn open(root: &Path, seed: u8, port: u16) -> AppState {
    let keys = MemoryKeyProvider::new();
    keys.store(&DeviceKey::from_seed_bytes(&[seed; 32]))
        .unwrap();
    AppState::bootstrap_with_group_provider(
        &root.join("teammanager.db"),
        &keys,
        Arc::new(MemoryGroupSecretStore::default()),
        NetworkConfig {
            port,
            bind_ip: std::net::Ipv6Addr::LOCALHOST,
            advertised_ip: Some(std::net::Ipv6Addr::LOCALHOST),
            allow_loopback: true,
            retry_interval: Duration::from_millis(250),
            ..Default::default()
        },
    )
    .unwrap()
}

async fn until_connected(state: &AppState, expected: DeviceId) {
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            if state
                .workgroup
                .status()
                .unwrap()
                .connected_peers
                .contains(&expected)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("P2P connection failed");
}

fn local_view(state: &AppState) -> Value {
    let peer = state.workgroup.local_content_peer().unwrap();
    let base = crate::collaboration::peer_base(state, &peer)
        .unwrap()
        .expect("must have a cached certified snapshot");
    cached_view(state, &peer, &base).unwrap()
}

fn project_payload(name: &str, code: &str) -> Value {
    json!({
        "name": name,
        "code": code,
        "description": "NAS 隔离验收 <>&",
        "ownerId": "",
        "memberIds": [],
        "status": "active",
        "priority": "medium",
        "startDate": "",
        "dueDate": "",
        "budget": 0
    })
}

fn save_member_edit(state: &AppState, action: &str, payload: Value) -> Value {
    let peer = state.workgroup.local_content_peer().unwrap();
    let base = crate::collaboration::peer_base(state, &peer)
        .unwrap()
        .unwrap();
    let current = cached_view(state, &peer, &base).unwrap();
    let revision = current["snapshot"]["revision"].as_u64().unwrap();
    let saved = queue(state, &peer, &base, revision, action.to_owned(), payload)
        .expect("save signed member operation");
    saved["snapshot"].clone()
}

fn create_offline_project(state: &AppState, name: &str, code: &str) {
    let saved = save_member_edit(state, "save_project", project_payload(name, code));
    assert_project(&saved, name);
}

fn assert_project<'a>(snapshot: &'a Value, title: &str) -> &'a Value {
    let entries = snapshot["data"]["projects"].as_array().unwrap();
    let mut matches = entries.iter().filter(|project| project["name"] == title);
    let project = matches.next().unwrap_or_else(|| panic!("missing {title}"));
    assert!(matches.next().is_none(), "duplicate {title}");
    project
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires an isolated NAS HTTPS deployment with ordered journal support and configuration"]
async fn administrator_offline_members_exchange_through_nas_and_recover_from_outage() {
    let fixture = NasFixture::from_env();
    let link = NasLink::new(&fixture.url).await;
    let root = tempfile::tempdir().expect("create isolated desktop data");
    let reservations = std::array::from_fn::<_, 3, _>(|_| UdpSocket::bind("[::1]:0").unwrap());
    let ports = reservations
        .each_ref()
        .map(|socket| socket.local_addr().unwrap().port());
    let admin = open(&root.path().join("administrator"), 201, ports[0]);
    let first = open(&root.path().join("member-a"), 202, ports[1]);
    let second = open(&root.path().join("member-b"), 203, ports[2]);
    // Hold the three distinct ports until each process needs to bind.
    let [admin_port, first_port, second_port] = reservations;
    drop(admin_port);
    admin
        .workgroup
        .create("NAS 隔离验收".into(), "管理员".into())
        .await
        .unwrap();
    let invite = admin.workgroup.invitation().await.unwrap();
    drop(first_port);
    first
        .workgroup
        .join_with_invitation(None, "成员 A".into(), invite.clone())
        .await
        .unwrap();
    drop(second_port);
    second
        .workgroup
        .join_with_invitation(None, "成员 B".into(), invite)
        .await
        .unwrap();
    until_connected(&first, second.device_key.device_id()).await;
    second.workgroup.stop().await.unwrap();

    let baseline: Value = group_content::request(
        &admin,
        ContentRequest::Initialize {
            copy_local_projects: false,
        },
    )
    .await
    .unwrap();
    let initialized: Value = group_content::request(
        &admin,
        ContentRequest::Edit {
            revision: baseline["revision"].as_u64().unwrap(),
            action: "save_project".into(),
            payload: project_payload("管理员初始化", "NAS-BASE"),
        },
    )
    .await
    .unwrap();
    assert_project(&initialized, "管理员初始化");
    fixture.configure(&admin, &link.endpoint);
    nas_round(&admin)
        .await
        .expect("publish certified snapshot to NAS");
    admin.workgroup.stop().await.unwrap();

    fixture.configure(&first, &link.endpoint);
    nas_round(&first)
        .await
        .expect("A reads a certified snapshot from NAS");
    let view = local_view(&first);
    let project_id = assert_project(&view["snapshot"], "管理员初始化")["id"].clone();
    // Keep the ordinary background loop running. Do not call nas_round after saving.
    let autosave = async {
        tokio::time::sleep(Duration::from_millis(750)).await;
        let edited = save_member_edit(&first, "set_project_progress", json!({"id":project_id,"progress":45}));
        assert_eq!(assert_project(&edited, "管理员初始化")["progress"],45);
        let start = std::time::Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if local_view(&first)["nasMerged"] == 1 { break; }
            assert!(start.elapsed() < Duration::from_secs(4), "save did not wake the NAS loop");
        }
        eprintln!("Automatic NAS merge after save in {:?}", start.elapsed());
    };
    tokio::select! {
        _ = crate::nas::run_workspace_exchanges(&first) => panic!("timer exited"),
        _ = autosave => {}
    }
    assert_eq!(nas_exchange::queued_upload_count(&first).await,0);
    nas_round(&first).await.expect("incremental polling");
    let merged = local_view(&first);
    assert_eq!(merged["nasMerged"], 1);
    assert_eq!(merged["edits"], json!([]));
    assert_eq!(merged["diagnostics"]["queuedLocal"], 0);
    assert_eq!(merged["diagnostics"]["awaitingAuthority"], false);
    assert_eq!(merged["diagnostics"]["localCapacity"]["remainingItems"], MAX_PENDING_PER_SOURCE);
    assert_eq!(nas_exchange::queued_upload_count(&first).await,0);
    eprintln!("NAS acknowledged A, subsequent poll retained receipt without re-upload");
    // A creates an earlier UUID but uploads after B. NAS arrival order wins.
    let ordered = env::var_os("TM_QA_ORDERED_JOURNAL").is_some();
    if ordered {
        // Derive both inverse payloads from the actual client history module.
        // Only isolated fixture data is passed to the local Node subprocess.
        second.workgroup.start().await.unwrap();
        fixture.configure(&second, &link.endpoint);
        let original = assert_project(&view["snapshot"], "管理员初始化")["progress"].clone();
        for redo in [false, true] {
            use std::io::Write;
            use std::process::{Command, Stdio};
            let mut child = Command::new("node")
                .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
                .args(["--experimental-strip-types", "--input-type=module", "-e", r#"
                  import {readFileSync} from 'node:fs';
                  import {editHistory,historyPayload,advanceHistory,remember} from './src/workspace/edit-recovery.ts';
                  const [before,saved,current,id,redo]=JSON.parse(readFileSync(0,'utf8'));
                  const entry=editHistory(before.data,saved.data,'set_project_progress',{id,progress:45},saved.revision,'qa');
                  const stack=remember({past:[],future:[]},entry);
                  const action=redo?advanceHistory(stack,false,current.revision).future[0]:stack.past[0];
                  console.log(JSON.stringify(historyPayload(current.data,action,current.revision,'qa',true)));
                "#]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
            child.stdin.take().unwrap().write_all(json!([
                view["snapshot"],merged["snapshot"],local_view(&first)["snapshot"],project_id,redo
            ]).to_string().as_bytes()).unwrap();
            let output=child.wait_with_output().unwrap();
            assert!(output.status.success());
            let payload:Value=serde_json::from_slice(&output.stdout).unwrap();
            let expected=if redo { json!(45) } else { original.clone() };
            assert_eq!(payload["progress"],expected);
            save_member_edit(&first,"set_project_progress",payload);
            nas_round(&first).await.unwrap();
            nas_round(&second).await.unwrap();
            let other=local_view(&second);
            assert_eq!(other["edits"],json!([]));
            assert_eq!(assert_project(&other["snapshot"],"管理员初始化")["progress"],expected);
            eprintln!("Member B observed {}: {}",if redo {"redo"}else{"undo"},expected);
        }
        second.workgroup.stop().await.unwrap();
        save_member_edit(&first,"set_project_progress",json!({"id":project_id,"progress":57}));
    }
    first.workgroup.stop().await.unwrap();

    second.workgroup.start().await.unwrap();
    fixture.configure(&second, &link.endpoint);
    nas_round(&second)
        .await
        .expect("B reads from NAS while A and administrator are offline");
    let view = local_view(&second);
    assert_eq!(view["nasMerged"], if ordered {3} else {1});
    assert_eq!(view["edits"], json!([]));
    assert_eq!(view["diagnostics"]["queuedRelay"], 0);
    assert_eq!(
        assert_project(&view["snapshot"], "管理员初始化")["progress"],
        45
    );
    if ordered {
        save_member_edit(&second,"set_project_progress",json!({"id":project_id,"progress":61}));
        nas_round(&second).await.unwrap();
        second.workgroup.stop().await.unwrap();
        first.workgroup.start().await.unwrap();
        nas_round(&first).await.unwrap();
        let conflict = local_view(&first);
        assert_eq!(assert_project(&conflict["snapshot"],"管理员初始化")["progress"],61);
        assert_eq!(conflict["edits"].as_array().unwrap().len(),1);
        assert!(conflict["edits"][0]["issue"].is_string());
        assert_eq!(conflict["edits"][0]["payload"]["progress"],57);
        save_member_edit(&first,"set_project_progress",json!({"id":project_id,"progress":45}));
        nas_round(&first).await.unwrap();
        let corrected = local_view(&first);
        assert_eq!(corrected["edits"],json!([]));
        assert_eq!(corrected["diagnostics"]["localCapacity"]["remainingItems"],MAX_PENDING_PER_SOURCE);
        first.workgroup.stop().await.unwrap();
        second.workgroup.start().await.unwrap();
        nas_round(&second).await.unwrap();
        let remote = local_view(&second);
        assert_eq!(remote["edits"],json!([]));
        assert_eq!(assert_project(&remote["snapshot"],"管理员初始化")["progress"],45);
        eprintln!("Concurrent edits 57/61: only A saw conflict; A restored 45 and B received 45");
    }
    link.set_online(false);
    create_offline_project(&second, "B 在 NAS 离线时编辑", "NAS-OFF-B");
    first.workgroup.start().await.unwrap();
    until_connected(&first, second.device_key.device_id()).await;
    assert!(
        nas_round(&second).await.is_err(),
        "expected verified NAS outage"
    );
    let first_peer = first.workgroup.local_content_peer().unwrap();
    let updated = poll(&first, &first_peer, false, true).await.unwrap();
    assert_project(&updated["snapshot"], "B 在 NAS 离线时编辑");
    create_offline_project(&first, "A 在 NAS 离线时编辑", "NAS-OFF-A");
    assert!(
        nas_round(&first).await.is_err(),
        "expected verified NAS outage"
    );

    second.workgroup.stop().await.unwrap();
    // Run the production timer while disconnected. Restore only the network
    // and require a durable NAS acknowledgement before another member starts.
    let restored = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        link.set_online(true);
        loop {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let view = local_view(&first);
            let edits = view["edits"].as_array().unwrap();
            if edits.is_empty() && view["nasMerged"] == (if ordered { 7 } else { 3 }) {
                break;
            }
        }
    };
    tokio::select! {
        _=crate::nas::run_workspace_exchanges(&first)=>panic!("timer exited"),
        outcome=tokio::time::timeout(Duration::from_secs(30),restored)=>outcome.expect("automatic NAS retry"),
    }
    first.workgroup.stop().await.unwrap();
    second.workgroup.start().await.unwrap();
    nas_round(&second)
        .await
        .expect("B downloads the recovered operations from NAS");
    assert_project(&local_view(&second)["snapshot"], "A 在 NAS 离线时编辑");
    second.workgroup.stop().await.unwrap();

    admin.workgroup.start().await.unwrap();
    if ordered {
        first.workgroup.start().await.unwrap();
        second.workgroup.start().await.unwrap();
        for member in [&second, &first] {
            until_connected(member, admin.device_key.device_id()).await;
            let peer = member.workgroup.local_content_peer().unwrap();
            let projected = poll(member, &peer, true, false).await.unwrap();
            assert_eq!(assert_project(&projected["snapshot"], "管理员初始化")["progress"],45);
        }
        let before = read_committed_workspace(&admin).await;
        assert_ne!(assert_project(&before["snapshot"], "管理员初始化")["progress"],45,
                   "P2P must not bypass the ordered journal");
        eprintln!("Both members polled the reconnected administrator before checkpointing");
    }
    nas_round(&admin)
        .await
        .expect("administrator reconciles uploaded operations");
    let merged_head = read_committed_workspace(&admin).await;
    nas_round(&admin)
        .await
        .expect("replaying an exchange must be idempotent");
    let committed = read_committed_workspace(&admin).await;
    let confirmed = &committed["snapshot"];
    assert_eq!(
        snapshot_version(&merged_head["snapshot"]),
        snapshot_version(confirmed)
    );
    for title in ["管理员初始化", "B 在 NAS 离线时编辑", "A 在 NAS 离线时编辑"] {
        assert_project(confirmed, title);
    }
    assert_eq!(assert_project(confirmed, "管理员初始化")["progress"], 45);
    if ordered {
        first.workgroup.stop().await.unwrap();
        second.workgroup.stop().await.unwrap();
    }
    admin.workgroup.stop().await.unwrap();

    second.workgroup.start().await.unwrap();
    nas_round(&second)
        .await
        .expect("B retrieves the signed confirmation from NAS");
    let confirmed = local_view(&second);
    assert!(confirmed["edits"].as_array().unwrap().is_empty());
    assert_project(&confirmed["snapshot"], "A 在 NAS 离线时编辑");
    second.workgroup.stop().await.unwrap();
    if ordered {
        first.workgroup.start().await.unwrap();
        nas_round(&first).await.unwrap();
        let latest = local_view(&first);
        assert_eq!(latest["edits"],json!([]));
        assert_eq!(latest["nasMerged"],0);
        assert_eq!(assert_project(&latest["snapshot"],"管理员初始化")["progress"],45);
        first.workgroup.stop().await.unwrap();
        eprintln!("Checkpoint did not revive the rejected 57");
    }
}

async fn read_committed_workspace(state: &AppState) -> Value {
    group_content::request(
        state,
        ContentRequest::Workspace {
            known_revision: None,
        },
    )
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "requires isolated NAS QA group, three disposable identities and two real interfaces"]
async fn roam_signed_callback_and_resubmit() {
    run_roam(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "requires isolated NAS and a fresh external interface endpoint"]
async fn solo_roam_without_helper() {
    run_roam(true).await;
}

async fn run_roam(solo: bool) {
    use std::net::Ipv6Addr;
    let addresses = env::var("TM_NAS_E2E_URL").unwrap();
    let pin = env::var("TM_ROAM_PIN").unwrap();
    let ca = std::fs::read_to_string(env::var("TM_NAS_E2E_CA").unwrap()).unwrap();
    let home: Ipv6Addr = env::var("TM_ROAM_HOME").unwrap().parse().unwrap();
    let live = env::var_os("TM_QA_LIVE_ROAM").map(std::path::PathBuf::from);
    let mobile = if live.is_none() {
        let ip: Ipv6Addr = env::var("TM_ROAM_MOBILE").unwrap().parse().unwrap();
        assert_ne!(home.segments()[..4], ip.segments()[..4]);
        Some(ip)
    } else { assert!(solo); None };
    let mut line = zeroize::Zeroizing::new(String::new());
    std::io::stdin().read_line(&mut line).unwrap();
    let seeds: Vec<_> = line.trim().split(',').collect();
    assert_eq!(seeds.len(), 3);
    let root = tempfile::tempdir().unwrap();
    let reservations = std::array::from_fn::<_, 3, _>(|_| UdpSocket::bind((home, 0)).unwrap());
    let ports = reservations
        .each_ref()
        .map(|s| s.local_addr().unwrap().port());
    let [admin, first, second] = std::array::from_fn(|i| {
        let keys = MemoryKeyProvider::new();
        let seed = zeroize::Zeroizing::new(std::array::from_fn(|j| {
            u8::from_str_radix(&seeds[i][2 * j..2 * j + 2], 16).unwrap()
        }));
        keys.store(&DeviceKey::from_seed_bytes(&seed)).unwrap();
        AppState::bootstrap_with_group_provider(
            &root.path().join(i.to_string()).join("teammanager.db"),
            &keys,
            Arc::new(MemoryGroupSecretStore::default()),
            NetworkConfig {
                port: ports[i],
                // The helper is dual-homed. Only A switches between restricted interfaces.
                bind_ip: if i == 2 || (i == 1 && live.is_some()) { Ipv6Addr::UNSPECIFIED } else { home },
                advertised_ip: (i == 0 || (i == 1 && live.is_none())).then_some(home),
                retry_interval: Duration::from_secs(1),
                ..Default::default()
            },
        )
        .unwrap()
    });
    let identity = first.device_key.device_id();
    eprintln!("QA isolated group start");
    // Hold the three distinct ports until each process needs to bind.
    let [admin_port, first_port, second_port] = reservations;
    drop(admin_port);
    admin
        .workgroup
        .create("NAS 隔离验收".into(), "管理员".into())
        .await
        .unwrap();
    let invite = admin.workgroup.invitation().await.unwrap();
    drop(first_port);
    first
        .workgroup
        .join_with_invitation(None, "成员 A".into(), invite.clone())
        .await
        .unwrap();
    drop(second_port);
    second
        .workgroup
        .join_with_invitation(None, "成员 B".into(), invite)
        .await
        .unwrap();
    until_connected(&first, second.device_key.device_id()).await;
    second.workgroup.stop().await.unwrap();

    let baseline: Value = group_content::request(
        &admin,
        ContentRequest::Initialize {
            copy_local_projects: false,
        },
    )
    .await
    .unwrap();
    let initialized: Value = group_content::request(
        &admin,
        ContentRequest::Edit {
            revision: baseline["revision"].as_u64().unwrap(),
            action: "save_project".into(),
            payload: project_payload("管理员初始化", "NAS-BASE"),
        },
    )
    .await
    .unwrap();
    assert_project(&initialized, "管理员初始化");

    let profile = crate::nas::PublicProfile {
        group: admin.workgroup.local_content_peer().unwrap().group_id,
        admin: admin.device_key.device_id(),
        service: DeviceId::parse(&pin).unwrap(),
        addresses: addresses.clone(),
        ca,
    };
    let configure = |state: &AppState| {
        assert!(!state.nas.sync_enabled());
        state.nas.attach_profile(state, &profile).unwrap();
        assert!(state.nas.sync_enabled());
    };
    configure(&admin);
    nas_round(&admin).await.expect("initial NAS publish");
    eprintln!("admin published {:?}", admin.workgroup.test_nas_path());
    admin.workgroup.stop().await.unwrap();
    configure(&first);
    nas_round(&first).await.expect("initial A read");
    let id = assert_project(&local_view(&first)["snapshot"], "管理员初始化")["id"].clone();
    eprintln!("A home verified {:?}", first.workgroup.test_nas_path());
    let original = first.workgroup.direct_endpoint().unwrap();
    let replies = || tm_workgroup::nas_tunnel::VERIFIED_SIGNAL_REPLIES.load(std::sync::atomic::Ordering::SeqCst);
    let previous = replies();
    if let Some(dir) = &live {
        assert!(first.workgroup.status().unwrap().connected_peers.is_empty());
        std::fs::write(dir.join("ready"), b"ready").unwrap();
        tokio::time::timeout(Duration::from_secs(65), async {
            while !dir.join("offline").is_file() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("missing offline marker");
    } else {
        first.workgroup.stop().await.unwrap();
        let _ = first.nas.update_connection(&first).await;
    }
    let edited = save_member_edit(
        &first,
        "set_project_progress",
        json!({"id":id,"progress":63}),
    );
    assert_eq!(assert_project(&edited, "管理员初始化")["progress"], 63);
    if let Some(dir) = &live {
        assert!(!original.is_closed());
        assert_ne!(local_view(&first)["edits"][0]["nasStored"],true);
        std::fs::write(dir.join("edited"), b"63").unwrap();
        eprintln!("A offline progress 63 queued; PID {}",std::process::id());
    } else {
        first.workgroup.bind_test_interface(mobile.unwrap()).unwrap();
        first.workgroup.start().await.unwrap();
    }
    assert_eq!(identity, first.device_key.device_id());
    let start = std::time::Instant::now();
    if solo {
        let observe = async {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                assert!(first.workgroup.status().unwrap().connected_peers.is_empty());
                let view = local_view(&first);
                let edits = view["edits"].as_array().unwrap();
                if edits.is_empty() && view["nasMerged"] == 1 {
                    let addr = first.workgroup.test_nas_path().unwrap();
                    assert!(addresses.split(',').any(|s| s.parse() == Ok(addr)));
                    if live.is_some() {
                        assert!(!original.is_closed());
                        if !original.addr().ip_addrs().any(|a| matches!(a.ip(),std::net::IpAddr::V6(v) if v.segments()[0] & 0xe000 == 0x2000 && v.segments()[..4]!=home.segments()[..4])) {
                            eprintln!("receipt observed while waiting for endpoint IPv6 change");
                            continue;
                        }
                        if replies() == previous && start.elapsed() < Duration::from_secs(30) {
                            eprintln!("receipt on new prefix, waiting for optional signal reply");
                            continue;
                        }
                        eprintln!("original endpoint live; new IPv6 prefix; no peers; PID {}",std::process::id());
                    }
                    eprintln!("solo NAS acknowledgement after {:?}", start.elapsed());
                    return;
                }
            }
        };
        let result = tokio::select! {
            _=crate::nas::run_workspace_exchanges(&first)=>panic!("timer exited"),
            result=tokio::time::timeout(Duration::from_secs(if live.is_some(){150}else{60}),observe)=>result,
        };
        eprintln!(
            "solo finished: elapsed={:?}, path={:?}, stored={}",
            start.elapsed(),
            first.workgroup.test_nas_path(),
            result.is_ok()
        );
        first.workgroup.stop().await.unwrap();
        result.expect("no independent NAS acknowledgement in 60s");
        if env::var("TM_SOLO_SIGNALS").as_deref()==Ok("1") {
            if live.is_some() {
                eprintln!("verified encrypted replies since baseline {}", replies()-previous);
            } else { assert!(replies()>previous,"missing encrypted address reply"); }
        }
        second.workgroup.start().await.unwrap();
        configure(&second);
        assert!(second.workgroup.status().unwrap().connected_peers.is_empty());
        if live.is_some() {
            let readback = async {
                loop {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    assert!(second.workgroup.status().unwrap().connected_peers.is_empty());
                    let peer = second.workgroup.local_content_peer().unwrap();
                    if crate::collaboration::peer_base(&second, &peer).unwrap().is_some()
                        && local_view(&second)["snapshot"]["data"]["projects"].as_array()
                        .is_some_and(|rows| rows.iter().any(|row|row["id"]==id && row["progress"]==63)) {
                        return;
                    }
                }
            };
            tokio::select! {
                _=crate::nas::run_workspace_exchanges(&second)=>panic!("reader exited"),
                outcome=tokio::time::timeout(Duration::from_secs(95),readback)=>outcome.expect("independent NAS read after retries"),
            }
        } else {
            nas_round(&second).await.expect("independent NAS read");
        }
        assert_eq!(assert_project(&local_view(&second)["snapshot"], "管理员初始化")["progress"],63);
        eprintln!("B independently read progress 63 from NAS after A stopped");
        second.workgroup.stop().await.unwrap();
        return;
    }
    let verify = async {
        tokio::time::sleep(Duration::from_secs(9)).await;
        let stored = || {
            local_view(&first)["nasMerged"].as_u64().unwrap_or(0) > 0
        };
        eprintln!(
            "A without B stored={} path={:?}",
            stored(),
            first.workgroup.test_nas_path()
        );
        assert!(!stored(), "control already direct");
        second.workgroup.start().await.unwrap();
        configure(&second);
        second
            .nas
            .update_connection(&second)
            .await
            .unwrap()
            .unwrap();
        until_connected(&first, second.device_key.device_id()).await;
        eprintln!("A-B authenticated after {:?}", start.elapsed());
        let mut attempted = false;
        for i in 0..140 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            attempted |= second
                .workgroup
                .test_callback_attempt(identity, (mobile.unwrap(), ports[1]).into());
            if i % 10 == 0 {
                eprintln!(
                    "B path={:?} callback_attempt={attempted} A path={:?}",
                    second.workgroup.test_nas_path(),
                    first.workgroup.test_nas_path()
                );
            }
            if stored() {
                let addr = first
                    .workgroup
                    .test_nas_path()
                    .expect("authenticated direct path");
                assert!(addr.is_ipv6() && addresses.split(',').any(|s| s.parse() == Ok(addr)));
                assert!(attempted);
                eprintln!("A acknowledged via {addr} after {:?}", start.elapsed());
                return;
            }
        }
        panic!("no automatic acknowledgement");
    };
    tokio::select! {
        _=crate::nas::run_workspace_exchanges(&first)=>panic!("timer exited"),
        _=verify=>{}
    }
    first.workgroup.stop().await.unwrap();
    assert!(
        crate::collaboration::peer_base(&second, &second.workgroup.local_content_peer().unwrap())
            .unwrap()
            .is_none()
    );
    nas_round(&second).await.expect("B reads from NAS alone");
    assert_eq!(
        assert_project(&local_view(&second)["snapshot"], "管理员初始化")["progress"],
        63
    );
    eprintln!("B fetched 63 from NAS with A and admin offline");
    create_offline_project(&second, "B 回传给移动端", "NAS-RETURN");
    nas_round(&second)
        .await
        .expect("B uploads a separate operation");
    second.workgroup.stop().await.unwrap();
    first.workgroup.start().await.unwrap();
    let returned = async {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if local_view(&first)["snapshot"]["data"]["projects"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["name"] == "B 回传给移动端")
            {
                break;
            }
        }
    };
    tokio::select! {
        _=crate::nas::run_workspace_exchanges(&first)=>panic!("timer exited"),
        r=tokio::time::timeout(Duration::from_secs(45),returned)=>r.expect("mobile reads after both peers stop")
    }
    assert_project(&local_view(&first)["snapshot"], "B 回传给移动端");
    eprintln!(
        "A fetched B operation from NAS via {:?} with B and admin offline",
        first.workgroup.test_nas_path()
    );
    first.workgroup.stop().await.unwrap();
    admin.workgroup.start().await.unwrap();
    nas_round(&admin).await.unwrap();
    let merged = read_committed_workspace(&admin).await;
    assert_project(&merged["snapshot"], "B 回传给移动端");
    assert_eq!(
        assert_project(&merged["snapshot"], "管理员初始化")["progress"],
        63
    );
    nas_round(&admin).await.unwrap();
    assert_eq!(
        snapshot_version(&merged["snapshot"]),
        snapshot_version(&read_committed_workspace(&admin).await["snapshot"])
    );
    admin.workgroup.stop().await.unwrap();
    second.workgroup.start().await.unwrap();
    nas_round(&second).await.unwrap();
    assert!(local_view(&second)["edits"].as_array().unwrap().is_empty());
    second.workgroup.stop().await.unwrap();
}
