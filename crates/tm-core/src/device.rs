use crate::error::DomainError;
use data_encoding::BASE32_NOPAD;
use serde::{Deserialize, Serialize};
use std::fmt;

/// 设备标识：Ed25519 公钥（32 字节）的 base32 编码（无填充，大写）。
/// 与 iroh 的 EndpointId 指向同一公钥，二者可无损互转。
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct DeviceId([u8; 32]);

impl DeviceId {
    pub const BYTE_LEN: usize = 32;

    /// 由 32 字节公钥构造设备标识，不做任何校验。
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// 返回底层 32 字节公钥。
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// 解析 base32（无填充）编码的设备标识，大小写不敏感。
    pub fn parse(s: &str) -> Result<Self, DomainError> {
        let raw = BASE32_NOPAD
            .decode(s.to_ascii_uppercase().as_bytes())
            .map_err(|_| DomainError::InvalidId(s.to_string()))?;
        let bytes: [u8; 32] = raw
            .try_into()
            .map_err(|_| DomainError::InvalidId(s.to_string()))?;
        Ok(Self(bytes))
    }
}

impl fmt::Display for DeviceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", BASE32_NOPAD.encode(&self.0))
    }
}

impl fmt::Debug for DeviceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "DeviceId({self})")
    }
}

impl TryFrom<String> for DeviceId {
    type Error = DomainError;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        Self::parse(&s)
    }
}

impl From<DeviceId> for String {
    fn from(d: DeviceId) -> String {
        d.to_string()
    }
}

/// 设备的信任状态。第一阶段仅区分三种静态状态，不做审批流程。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustStatus {
    /// 已知但未获授权：允许完成握手，但拒绝任何数据交换。
    Pending,
    /// 已授权：允许数据交换。
    Trusted,
    /// 已吊销：直接拒绝连接。
    Revoked,
}

impl TrustStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Trusted => "trusted",
            Self::Revoked => "revoked",
        }
    }

    pub fn parse(s: &str) -> Result<Self, DomainError> {
        match s {
            "pending" => Ok(Self::Pending),
            "trusted" => Ok(Self::Trusted),
            "revoked" => Ok(Self::Revoked),
            other => Err(DomainError::InvalidId(format!("未知信任状态：{other}"))),
        }
    }

    pub fn is_authorized(&self) -> bool {
        matches!(self, Self::Trusted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_id_roundtrips_through_string() {
        let bytes = [7u8; 32];
        let id = DeviceId::from_bytes(bytes);
        let text = id.to_string();
        assert_eq!(DeviceId::parse(&text).unwrap(), id);
    }

    #[test]
    fn device_id_parse_is_case_insensitive() {
        let id = DeviceId::from_bytes([9u8; 32]);
        let upper = id.to_string();
        assert_eq!(DeviceId::parse(&upper.to_lowercase()).unwrap(), id);
    }

    #[test]
    fn device_id_rejects_wrong_length() {
        assert!(DeviceId::parse("AAAA").is_err());
    }

    #[test]
    fn device_id_parse_rejects_edge_inputs() {
        assert!(DeviceId::parse("").is_err(), "空串应被拒绝");
        assert!(DeviceId::parse("0").is_err(), "非法字符 0 应被拒绝");
        assert!(DeviceId::parse("!").is_err(), "非法字符 ! 应被拒绝");

        let valid = DeviceId::from_bytes([3u8; 32]).to_string();
        assert!(
            DeviceId::parse(&format!("{valid}=")).is_err(),
            "带填充应被拒绝"
        );
        assert!(
            DeviceId::parse(&format!("{valid}A")).is_err(),
            "过长应被拒绝"
        );
    }

    #[test]
    fn only_trusted_is_authorized() {
        assert!(TrustStatus::Trusted.is_authorized());
        assert!(!TrustStatus::Pending.is_authorized());
        assert!(!TrustStatus::Revoked.is_authorized());
    }

    #[test]
    fn trust_status_roundtrips_through_str() {
        for s in [
            TrustStatus::Pending,
            TrustStatus::Trusted,
            TrustStatus::Revoked,
        ] {
            assert_eq!(TrustStatus::parse(s.as_str()).unwrap(), s);
        }
    }
}
