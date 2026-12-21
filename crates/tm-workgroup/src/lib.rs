//! Dual-stack direct workgroups, with a separate authenticated content protocol.
mod content;
pub mod discovery;
mod edit_presence;
mod manager;
pub mod nas_tunnel;
pub mod rendezvous;
mod ipv4_path;
mod model;
mod secret;
pub use content::{ContentPeer, ContentRequest, ContentService};
pub use edit_presence::{PresenceCell, PresenceReport};
pub use manager::NasProfile;
pub use manager::{ClientVersions, Manager, WorkgroupStatus};
pub use model::{ENROLL_ALPN, GROUP_ALPN, GroupMember, NetworkConfig, Roster, SignedRoster};
#[cfg(feature = "test-support")]
pub use secret::MemoryGroupSecretStore;
pub use secret::{GroupSecretStore, KeyringGroupSecretStore};

pub type Result<T> = std::result::Result<T, WorkgroupError>;
#[derive(Debug, thiserror::Error)]
pub enum WorkgroupError {
    #[error("{0}")]
    Invalid(String),
    #[error("工作组授权被拒绝；请检查名称、key、撤销状态和有效期")]
    Unauthorized,
    #[error("{0}")]
    Storage(String),
    #[error("工作组直连失败：{0}")]
    Network(String),
    #[error("与对端建立直连超时，请稍后重试")]
    Timeout,
    #[error("已加入工作组，不能用 key 切换或恢复被撤销的设备")]
    AlreadyConfigured,
    #[error("备份恢复后工作组已隔离，需要重新安全恢复授权")]
    Quarantined,
}
impl From<tm_core::error::DomainError> for WorkgroupError {
    fn from(e: tm_core::error::DomainError) -> Self {
        Self::Storage(e.to_string())
    }
}
