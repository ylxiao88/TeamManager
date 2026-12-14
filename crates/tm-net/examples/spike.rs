//! iroh 1.3 API 形状验证（常驻冒烟测试）。
//!
//! 运行：`cargo run -p tm-net --example spike`
//!
//! 本示例刻意不发起任何对端连接：它的职责是证明「本仓库内 iroh 能装配、
//! 能绑定、地址可读」，这样 `endpoint.rs` 里的装配若因 iroh 升级而漂移，
//! 会在这里最先暴露。relay 显式关闭（不依赖任何第三方服务）。

use iroh::endpoint::{Endpoint, RelayMode, presets};
use iroh_mdns_address_lookup::MdnsAddressLookup;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(iroh::SecretKey::generate())
        .alpns(vec![b"tm/spike/1".to_vec()])
        // 与生产一致：relay 默认关闭，不把任何流量交给第三方。
        .relay_mode(RelayMode::Disabled)
        // mDNS 挂在 builder 上（bind 之前），比 bind 后再 add 更干净。
        .address_lookup(MdnsAddressLookup::builder())
        .bind()
        .await?;

    println!("endpoint id   = {}", endpoint.id());
    println!("bound sockets = {:?}", endpoint.bound_sockets());
    let direct: Vec<std::net::SocketAddr> = endpoint.addr().ip_addrs().copied().collect();
    println!("addr ip_addrs = {direct:?}");

    endpoint.close().await;
    Ok(())
}
