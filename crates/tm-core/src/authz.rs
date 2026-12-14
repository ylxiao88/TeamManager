//! 授权策略接口。
//!
//! 定义在 `tm-core`，由 `tm-app` 基于仓储数据实现，注入 `tm-net`。
//! 这样 `tm-net` 无需依赖数据库，同时「所有联网数据必须经过授权检查」
//! 的强制点位于网络层入口，无法绕过。

use crate::device::{DeviceId, TrustStatus};
use crate::ids::MemberId;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthzDecision {
    Allow,
    /// 设备未知，未建立任何记录。
    UnknownDevice,
    /// 已知但处于待批准状态。
    PendingApproval,
    /// 已被吊销。
    Revoked,
}

impl AuthzDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow)
    }

    /// 面向用户的中文说明。
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::Allow => "已授权",
            Self::UnknownDevice => {
                "该设备未经登记，已拒绝连接。请先在对端获取设备标识并在本机登记。"
            }
            Self::PendingApproval => "该设备尚未获得授权（待批准），已拒绝连接。",
            Self::Revoked => "该设备的授权已被吊销，已拒绝连接。",
        }
    }
}

impl From<Option<TrustStatus>> for AuthzDecision {
    fn from(status: Option<TrustStatus>) -> Self {
        match status {
            None => Self::UnknownDevice,
            Some(TrustStatus::Trusted) => Self::Allow,
            Some(TrustStatus::Pending) => Self::PendingApproval,
            Some(TrustStatus::Revoked) => Self::Revoked,
        }
    }
}

/// 核对设备绑定的纯函数：`registered` 是本地登记表中该设备对应的成员
/// （未登记为 `None`），`claimed` 是对端声明的成员。二者必须恰好一致。
///
/// 抽成自由函数是为了让所有实现共享同一语义，并可脱离存储单独测试。
pub fn member_binding_matches(registered: Option<MemberId>, claimed: MemberId) -> bool {
    registered == Some(claimed)
}

/// 授权策略。实现必须是纯查询、无副作用，可在握手路径上同步调用。
pub trait AuthorizationPolicy: Send + Sync {
    fn check_device(&self, device: DeviceId) -> AuthzDecision;

    /// 核对对端声明的成员归属是否与本地登记一致。
    ///
    /// 对端自述的成员归属在通过本检查前**不可信**：签名只证明它持有设备私钥，
    /// 不证明本机登记表同意这个归属。设备未登记、或登记绑定与声明不符，均返回 false。
    fn check_member_binding(&self, device: DeviceId, claimed_member: MemberId) -> bool;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_record_is_unknown() {
        assert_eq!(AuthzDecision::from(None), AuthzDecision::UnknownDevice);
        assert!(!AuthzDecision::from(None).is_allowed());
    }

    #[test]
    fn only_trusted_is_allowed() {
        assert!(AuthzDecision::from(Some(TrustStatus::Trusted)).is_allowed());
        assert_eq!(
            AuthzDecision::from(Some(TrustStatus::Pending)),
            AuthzDecision::PendingApproval
        );
        assert_eq!(
            AuthzDecision::from(Some(TrustStatus::Revoked)),
            AuthzDecision::Revoked
        );
    }

    #[test]
    fn every_denial_has_a_message() {
        for d in [
            AuthzDecision::UnknownDevice,
            AuthzDecision::PendingApproval,
            AuthzDecision::Revoked,
        ] {
            assert!(!d.user_message().is_empty());
            assert!(!d.is_allowed());
        }
    }

    #[test]
    fn unregistered_device_binding_never_matches() {
        assert!(
            !member_binding_matches(None, MemberId::new()),
            "设备未登记时任何成员声明都不可信"
        );
    }

    #[test]
    fn binding_matches_only_the_registered_member() {
        let registered = MemberId::new();
        assert!(member_binding_matches(Some(registered), registered));
    }

    #[test]
    fn binding_rejects_claimed_member_that_differs_from_registry() {
        // 攻击者用自己新造的设备密钥声明别人的 member_id
        assert!(!member_binding_matches(
            Some(MemberId::new()),
            MemberId::new()
        ));
    }
}
