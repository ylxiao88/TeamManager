//! 真机双设备验证工具。
//!
//! 用法：
//!   设备 A（监听）：`cargo run -p tm-net --example p2p-probe -- listen`
//!   设备 B（拨号）：`cargo run -p tm-net --example p2p-probe -- dial <A的DeviceId> <A的IP:端口>`
//!
//! `<A的IP:端口>` 由 A 启动时打印。
//! 用环境变量 `TM_PROBE_SEED` 让同机两次运行使用不同密钥，模拟两台设备。
//! 真机失败演练：把 DeviceId 改一位，应看到错误码与中文原因，而非崩溃或静默超时。

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tm_core::authz::{AuthorizationPolicy, AuthzDecision};
use tm_core::device::DeviceId;
use tm_core::ids::MemberId;
use tm_identity::device_key::DeviceKey;
use tm_net::{Node, RelayPolicy};

/// 交互式验证用策略：允许所有设备。
///
/// **它刻意关闭了成员绑定检查**（`check_member_binding` 恒为 true）：
/// 本工具没有本地登记表，无从核对对端自述的成员归属。因此本工具
/// **只能用于手动的局域网联调**，**绝不可**被当成生产授权路径——
/// 生产环境必须用 `RepositoryAuthz`，让绑定检查 fail-closed。
struct AllowAll;

impl AuthorizationPolicy for AllowAll {
    fn check_device(&self, _device: DeviceId) -> AuthzDecision {
        AuthzDecision::Allow
    }

    fn check_member_binding(&self, _device: DeviceId, _claimed: MemberId) -> bool {
        true
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();

    let seed_env = std::env::var("TM_PROBE_SEED").unwrap_or_else(|_| "probe-default".into());
    let mut seed = [0u8; 32];
    for (i, b) in seed_env.as_bytes().iter().take(32).enumerate() {
        seed[i] = *b;
    }
    let key = DeviceKey::from_seed_bytes(&seed);
    let member = MemberId::parse("00000000-0000-7000-8000-000000000001")?;

    let node = Node::start(
        Arc::new(AllowAll),
        Arc::new(key),
        "probe".into(),
        member,
        RelayPolicy::Disabled,
    )
    .await?;

    println!("本机 DeviceId : {}", node.device_id());
    println!("(把这一行给对方用于拨号)");

    match args.get(1).map(|s| s.as_str()) {
        Some("listen") => {
            for a in node.direct_addrs().await? {
                println!("监听地址      : {a}");
            }
            println!("\n等待对端连接…… Ctrl+C 退出");
            let mut reported: Option<DeviceId> = None;
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if let Some(p) = node.last_seen_peer()
                    && reported != Some(p)
                {
                    println!("✓ 已与设备 {p} 完成双向认证握手");
                    reported = Some(p);
                }
            }
        }
        Some("dial") => {
            let target = args.get(2).expect("需要提供对端 DeviceId");
            let addr_text = args.get(3).expect("需要提供对端 IP:端口");
            let target_id = DeviceId::parse(target)?;
            let addr: SocketAddr = addr_text.parse()?;

            println!("正在连接 {target_id} @ {addr} ……");
            match node.connect_to(target_id, vec![addr]).await {
                Ok(session) => {
                    println!("✓ 连接成功");
                    println!("  对端设备 : {}", session.peer_device_id);
                    println!("  对端成员 : {}", session.claimed_member_id);
                    session.close().await;
                }
                Err(e) => {
                    // 清晰的失败反馈是本工具的核心验收点。
                    eprintln!("✗ 连接失败");
                    eprintln!("  错误码   : {}", e.code());
                    eprintln!("  原因     : {e}");
                    eprintln!("  给用户看 : {}", e.user_message());
                    if e.is_retryable() {
                        eprintln!("  （该错误可重试）");
                    }
                    std::process::exit(1);
                }
            }
            node.shutdown().await;
        }
        _ => {
            eprintln!("用法：p2p-probe <listen|dial> [DeviceId] [IP:端口]");
            std::process::exit(2);
        }
    }

    Ok(())
}
