//! iroh Endpoint 的装配。
//!
//! 默认配置刻意保守：不把任何流量交给第三方。
//! `presets::Minimal` 只安装 rustls 的 CryptoProvider，不配置 n0 的 DNS 发现；
//! relay 必须显式设为 `Disabled` —— iroh 在未设置时的默认值是 n0 公共 relay。

use crate::NetError;
use crate::protocol::ALPN;
use iroh::endpoint::{Endpoint, RelayMode, presets};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use tm_core::device::DeviceId;
use tm_identity::device_key::DeviceKey;

/// relay 使用策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayPolicy {
    /// 完全禁用中继，仅局域网/直连。默认值。
    Disabled,
    /// 允许使用 n0 公共中继。需用户显式开启，且 UI 必须提示流量经过第三方。
    PublicN0,
}

/// 由 `DeviceKey` 派生出 iroh 的传输身份。
/// 二者使用同一份 Ed25519 密钥，因此 QUIC 握手本身即完成设备级认证。
pub fn transport_secret_key(key: &DeviceKey) -> iroh::SecretKey {
    let seed = key.to_seed_bytes();
    iroh::SecretKey::from_bytes(&seed)
}

/// 构建并绑定 Endpoint。
///
/// `enable_mdns` 仅为「发现」开关：关闭时仍可通过手动地址连接。
/// mDNS 挂在 builder 上（bind 之前），因此它的初始化失败会直接使 `bind` 失败；
/// 调用方若希望「发现失败不拖垮网络」，应传入 `false` 并在别处实现降级。
pub async fn bind_endpoint(
    key: &DeviceKey,
    relay: RelayPolicy,
    enable_mdns: bool,
) -> Result<Endpoint, NetError> {
    let mut builder = Endpoint::builder(presets::Minimal)
        .secret_key(transport_secret_key(key))
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(match relay {
            RelayPolicy::Disabled => RelayMode::Disabled,
            RelayPolicy::PublicN0 => RelayMode::Default,
        });

    if enable_mdns {
        builder = builder.address_lookup(MdnsAddressLookup::builder());
    }

    builder
        .bind()
        .await
        .map_err(|e| NetError::Transport(format!("绑定网络端口失败：{e}")))
}

/// 从 iroh 的 EndpointId 转成业务侧 DeviceId。
/// 二者是同一份 Ed25519 公钥，转换不可能失败。
pub fn device_id_from_endpoint_id(id: iroh::EndpointId) -> DeviceId {
    DeviceId::from_bytes(*id.as_bytes())
}

/// 反向转换，用于按 DeviceId 主动拨号。
pub fn endpoint_id_from_device_id(id: DeviceId) -> Result<iroh::EndpointId, NetError> {
    iroh::PublicKey::from_bytes(id.as_bytes())
        .map_err(|e| NetError::Transport(format!("设备标识不是合法的公钥：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_id_and_endpoint_id_roundtrip() {
        let key = DeviceKey::generate();
        let endpoint_id = endpoint_id_from_device_id(key.device_id()).unwrap();
        assert_eq!(device_id_from_endpoint_id(endpoint_id), key.device_id());
    }

    #[test]
    fn transport_identity_matches_the_device_identity() {
        // QUIC 传输身份必须与业务设备身份是同一把钥匙，否则「传输层认证」
        // 与「设备身份」之间的绑定就不成立。
        let key = DeviceKey::generate();
        let secret = transport_secret_key(&key);
        assert_eq!(device_id_from_endpoint_id(secret.public()), key.device_id());
    }
}
