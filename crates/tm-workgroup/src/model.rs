use crate::{Result, WorkgroupError};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv6Addr, SocketAddr},
    time::Duration,
};
use tm_core::{device::DeviceId, ids::MemberId};
use tm_identity::device_key::DeviceKey;

pub const ENROLL_ALPN: &[u8] = b"teammanager/enroll/1";
pub const GROUP_ALPN: &[u8] = b"teammanager/group/1";
pub const MAX_MESSAGE: usize = 128 * 1024;
pub const MAX_MEMBERS: usize = 128;
// Keep a signed timestamp that existing clients can read as a valid date.
pub const AUTHORIZATION_WITHOUT_EXPIRY: i64 = 253_402_300_799_999;

#[derive(Clone)]
pub struct NetworkConfig {
    pub port: u16,
    pub bind_ip: Ipv6Addr,
    pub advertised_ip: Option<Ipv6Addr>,
    pub authorization_ttl: Option<Duration>,
    pub retry_interval: Duration,
    #[cfg(feature = "test-support")]
    pub allow_loopback: bool,
}
impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            port: 47840,
            bind_ip: Ipv6Addr::UNSPECIFIED,
            advertised_ip: None,
            authorization_ttl: None,
            retry_interval: Duration::from_secs(5),
            #[cfg(feature = "test-support")]
            allow_loopback: false,
        }
    }
}
impl NetworkConfig {
    pub fn accepts_address(&self, addr: SocketAddr) -> bool {
        if addr.port() == 0 {
            return false;
        }
        match addr.ip() {
            IpAddr::V6(ip) => {
                if ip.segments()[0] & 0xe000 == 0x2000 {
                    return true;
                }
                #[cfg(feature = "test-support")]
                if self.allow_loopback && ip.is_loopback() {
                    return true;
                }
                false
            }
            IpAddr::V4(ip) => {
                #[cfg(feature = "test-support")]
                if self.allow_loopback && ip.is_loopback() { return true; }
                let [a,b,c,d] = ip.octets();
                a > 0 && a < 224 && !ip.is_loopback() && !ip.is_link_local()
                    && !ip.is_documentation() && !(a == 100 && (64..128).contains(&b))
                    && !(a == 198 && (18..20).contains(&b))
                    && !matches!((a,b,c), (192,0,0) | (192,88,99))
                    && (!ip.is_private() || !matches!(d,0 | 255))
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct GroupMember {
    pub device_id: DeviceId,
    pub member_id: MemberId,
    pub name: String,
    pub addresses: Vec<SocketAddr>,
    pub revoked: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Roster {
    pub group_id: String,
    pub name: String,
    pub admin: DeviceId,
    pub revision: u64,
    pub invitation_epoch: u64,
    pub valid_until_ms: i64,
    pub members: Vec<GroupMember>,
}
impl Roster {
    pub fn authorization_does_not_expire(&self) -> bool {
        self.valid_until_ms == AUTHORIZATION_WITHOUT_EXPIRY
    }

    pub fn authorization_is_current(&self) -> bool {
        self.authorization_does_not_expire() || self.valid_until_ms > now_ms()
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SignedRoster {
    pub roster: Roster,
    pub signature: Vec<u8>,
}
impl SignedRoster {
    pub fn sign(roster: Roster, key: &DeviceKey) -> Result<Self> {
        let signature = key.sign(&Self::payload(&roster)?).to_vec();
        Ok(Self { roster, signature })
    }
    fn payload(roster: &Roster) -> Result<Vec<u8>> {
        let mut bytes = b"tm-workgroup-roster-v1\0".to_vec();
        bytes.extend(
            serde_json::to_vec(roster)
                .map_err(|_| WorkgroupError::Invalid("工作组编码失败".into()))?,
        );
        Ok(bytes)
    }
    pub fn verify(&self, admin: DeviceId, group: &str, config: &NetworkConfig) -> Result<()> {
        let r = &self.roster;
        if r.admin != admin
            || r.group_id != group
            || r.revision == 0
            || r.revision > i64::MAX as u64
            || r.members.is_empty()
            || r.members.len() > MAX_MEMBERS
        {
            return Err(WorkgroupError::Unauthorized);
        }
        validate_name(&r.name)?;
        let signature: [u8; 64] = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| WorkgroupError::Unauthorized)?;
        DeviceKey::verify(admin.as_bytes(), &Self::payload(r)?, &signature)
            .map_err(|_| WorkgroupError::Unauthorized)?;
        let mut devices = std::collections::HashSet::new();
        let mut members = std::collections::HashSet::new();
        for m in &r.members {
            validate_name(&m.name)?;
            if !devices.insert(m.device_id)
                || !members.insert(m.member_id)
                || m.addresses.is_empty()
                || m.addresses.len() > 8
                || m.addresses.iter().any(|a| !config.accepts_address(*a))
            {
                return Err(WorkgroupError::Unauthorized);
            }
        }
        if !r.members.iter().any(|m| m.device_id == admin && !m.revoked) {
            return Err(WorkgroupError::Unauthorized);
        }
        Ok(())
    }
    pub fn active_member(&self, id: DeviceId) -> Option<&GroupMember> {
        self.roster
            .members
            .iter()
            .find(|m| m.device_id == id && !m.revoked)
    }
}

// Contains a bearer secret; deliberately does not implement Debug.
#[derive(Serialize, Deserialize)]
pub(crate) struct Invitation {
    pub version: u8,
    pub group_id: String,
    pub name: String,
    pub admin: DeviceId,
    pub addresses: Vec<SocketAddr>,
    pub epoch: u64,
    pub secret: [u8; 32],
}
impl Drop for Invitation {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.secret.zeroize();
    }
}
impl Invitation {
    pub fn encode(&self) -> Result<String> {
        let bytes = zeroize::Zeroizing::new(
            serde_json::to_vec(self)
                .map_err(|_| WorkgroupError::Invalid("邀请码编码失败".into()))?,
        );
        Ok(format!(
            "TMG1.{}",
            data_encoding::BASE64URL_NOPAD.encode(&bytes)
        ))
    }
    pub fn parse(value: &str, config: &NetworkConfig) -> Result<Self> {
        if value.len() > 8192 {
            return Err(WorkgroupError::Invalid("工作组 key 无效".into()));
        }
        let text = value
            .strip_prefix("TMG1.")
            .ok_or_else(|| WorkgroupError::Invalid("工作组 key 无效".into()))?;
        let bytes = zeroize::Zeroizing::new(
            data_encoding::BASE64URL_NOPAD
                .decode(text.as_bytes())
                .map_err(|_| WorkgroupError::Invalid("工作组 key 无效".into()))?,
        );
        let invite: Self = serde_json::from_slice(&bytes)
            .map_err(|_| WorkgroupError::Invalid("工作组 key 无效".into()))?;
        if invite.version != 1
            || invite.addresses.is_empty()
            || invite.addresses.len() > 8
            || invite.addresses.iter().any(|a| !config.accepts_address(*a))
            || MemberId::parse(&invite.group_id).is_err()
        {
            return Err(WorkgroupError::Invalid("工作组 key 地址无效".into()));
        }
        validate_name(&invite.name)?;
        Ok(invite)
    }
}
pub fn validate_name(value: &str) -> Result<()> {
    if value.trim().is_empty() || value.len() > 128 || value.chars().any(char::is_control) {
        return Err(WorkgroupError::Invalid(
            "名称须为 1–128 字节且不含控制字符".into(),
        ));
    }
    Ok(())
}
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}
