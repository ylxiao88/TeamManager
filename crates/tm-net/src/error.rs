//! 网络层错误分类。
//!
//! 每一类都必须能给出面向用户的中文说明，并且有稳定的 `code`
//! 供前端做程序化分支（如「重试」按钮是否出现）。

use tm_core::authz::AuthzDecision;
use tm_core::device::DeviceId;
use tm_core::ids::MemberId;

#[derive(Debug, thiserror::Error)]
pub enum NetError {
    #[error("在局域网内未发现设备 {0}")]
    DiscoveryTimeout(DeviceId),

    #[error("无法连接设备 {device}：{detail}")]
    PeerUnreachable { device: DeviceId, detail: String },

    #[error("身份握手失败：{0}")]
    HandshakeFailed(String),

    #[error("协议版本不匹配：本地 {local}，对端 {remote}")]
    ProtocolVersionMismatch { local: u16, remote: u16 },

    // `AuthzDecision` 在 tm-core 中没有 `Display`，只有 `user_message()`。
    // 这里用 `{:?}` 满足 thiserror 的格式化要求，面向用户的文字在 `user_message()`。
    //
    // `decision` 为 `None` 表示**对端拒绝了本机**：发起方只拿到对端的关闭码，
    // 无从得知对端判定成了 `UnknownDevice` / `PendingApproval` / `Revoked` 中的哪一种。
    // 本机拒绝时 `decision` 一定是 `Some(...)`（本机知道自己的判定）。
    #[error("设备 {device} 未获授权：{decision:?}")]
    PeerUnauthorized {
        device: DeviceId,
        decision: Option<AuthzDecision>,
    },

    /// 设备本身已授权，但它声明的成员归属与本地登记不一致（含「未绑定」）。
    /// 修订 11：这类失败必须与「未授权」区分开，否则界面无法提示用户去绑定成员。
    ///
    /// `claimed` 为 `None` 表示**对端以成员绑定不符拒绝了本机**：发起方并不知道
    /// 对端登记表中期望的成员，只能提示用户到对端核对绑定。
    #[error("设备 {device} 声明的成员 {claimed:?} 与本地登记不一致")]
    MemberBindingMismatch {
        device: DeviceId,
        claimed: Option<MemberId>,
    },

    #[error("设备标识不一致：期望 {expected}，实际 {actual}")]
    IdentityMismatch {
        expected: DeviceId,
        actual: DeviceId,
    },

    /// 对端未在超时时间内完成握手。
    ///
    /// 双向都会用到：响应方等待入站 Hello 超时，或发起方等待响应方 Hello 超时；
    /// 发起方也可能读到对端以专用超时码关闭连接的记录。
    #[error("与设备 {device} 的握手超时")]
    HandshakeTimeout { device: DeviceId },

    #[error("网络传输错误：{0}")]
    Transport(String),

    #[error("网络服务尚未启动")]
    NotStarted,
}

impl NetError {
    /// 稳定的机器可读错误码，供前端分支使用。
    pub fn code(&self) -> &'static str {
        match self {
            Self::DiscoveryTimeout(_) => "net_discovery_timeout",
            Self::PeerUnreachable { .. } => "net_peer_unreachable",
            Self::HandshakeFailed(_) => "net_handshake_failed",
            Self::ProtocolVersionMismatch { .. } => "net_version_mismatch",
            Self::PeerUnauthorized { .. } => "net_peer_unauthorized",
            Self::MemberBindingMismatch { .. } => "net_member_binding_mismatch",
            Self::IdentityMismatch { .. } => "net_identity_mismatch",
            Self::HandshakeTimeout { .. } => "net_handshake_timeout",
            Self::Transport(_) => "net_transport",
            Self::NotStarted => "net_not_started",
        }
    }

    /// 面向用户的中文提示。说明发生了什么，以及可以做什么。
    pub fn user_message(&self) -> String {
        match self {
            Self::DiscoveryTimeout(d) => format!(
                "未在局域网内发现设备 {d}。请确认双方处于同一网段且已联网，\
                 或在「设备与网络」页手动填入对端地址。"
            ),
            Self::PeerUnreachable { device, detail } => format!(
                "已发现设备 {device}，但连接建立失败（{detail}）。\
                 常见原因是 Windows 防火墙拦截，请在防火墙中放行本程序。"
            ),
            Self::HandshakeFailed(reason) => {
                format!("身份握手失败（{reason}）。对方的软件可能被篡改或版本不符，已中断连接。")
            }
            Self::ProtocolVersionMismatch { local, remote } => format!(
                "双方软件版本不一致（本地协议 v{local}，对端 v{remote}）。请将两端升级到相同版本。"
            ),
            Self::PeerUnauthorized {
                device,
                decision: Some(decision),
            } => {
                // 本机拒绝：本机知道自己的判定，说明被拒绝的具体原因。
                format!("设备 {device} 的连接被拒绝：{}", decision.user_message())
            }
            Self::PeerUnauthorized {
                device,
                decision: None,
            } => {
                // 对端拒绝了本机：发起方拿不到对端的判定，不得假装知道。
                format!(
                    "对端 {device} 拒绝了本机的连接：对端尚未批准本机，或已吊销/未登记本机。\
                     请在对端的「设备与网络」页检查本机的授权状态后再重试。"
                )
            }
            Self::MemberBindingMismatch {
                device,
                claimed: Some(_),
            } => format!(
                "设备 {device} 已获授权，但它声明的成员归属与本机登记不一致，已拒绝连接。\
                 请在「设备与网络」页为该设备绑定正确的成员后再重试。"
            ),
            Self::MemberBindingMismatch {
                device,
                claimed: None,
            } => {
                // 对端以成员绑定不符拒绝了本机：对端登记表中期望的成员无人得知。
                format!(
                    "对端 {device} 拒绝了本机的连接：本机声明的成员归属与对端登记表中的绑定不一致。\
                     请在对端的「设备与网络」页检查本机绑定的成员后再重试。"
                )
            }
            Self::IdentityMismatch { expected, actual } => format!(
                "对方声明的设备标识（{actual}）与加密握手得到的标识（{expected}）不一致，\
                 已中断连接。这可能是中间人攻击，请立即核实。"
            ),
            Self::HandshakeTimeout { device } => format!(
                "与设备 {device} 的握手超时：对端未在限定时间内完成身份握手，已断开连接。\
                 请确认对端程序正常运行后重试。"
            ),
            Self::Transport(detail) => format!("网络传输错误：{detail}"),
            Self::NotStarted => "网络服务尚未启动，请先在本页启动网络。".to_string(),
        }
    }

    /// 是否值得重试。授权、绑定、版本类错误重试没有意义。
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::DiscoveryTimeout(_)
                | Self::PeerUnreachable { .. }
                | Self::HandshakeTimeout { .. }
                | Self::Transport(_)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev() -> DeviceId {
        DeviceId::from_bytes([5u8; 32])
    }

    fn member() -> MemberId {
        MemberId::parse("00000000-0000-7000-8000-000000000001").unwrap()
    }

    #[test]
    fn every_error_has_a_non_empty_chinese_message() {
        let cases = vec![
            NetError::DiscoveryTimeout(dev()),
            NetError::PeerUnreachable {
                device: dev(),
                detail: "conn refused".into(),
            },
            NetError::HandshakeFailed("签名不匹配".into()),
            NetError::ProtocolVersionMismatch {
                local: 1,
                remote: 2,
            },
            NetError::PeerUnauthorized {
                device: dev(),
                decision: Some(AuthzDecision::PendingApproval),
            },
            NetError::PeerUnauthorized {
                device: dev(),
                decision: None,
            },
            NetError::MemberBindingMismatch {
                device: dev(),
                claimed: Some(member()),
            },
            NetError::MemberBindingMismatch {
                device: dev(),
                claimed: None,
            },
            NetError::IdentityMismatch {
                expected: dev(),
                actual: dev(),
            },
            NetError::HandshakeTimeout { device: dev() },
            NetError::Transport("io 错误".into()),
            NetError::NotStarted,
        ];
        for e in cases {
            let msg = e.user_message();
            assert!(!msg.trim().is_empty(), "{e:?} 缺少用户提示");
            // 提示必须面向用户，不能只是内部术语
            assert!(msg.chars().count() > 5, "{e:?} 的提示过于简略");
        }
    }

    #[test]
    fn unauthorized_message_embeds_the_underlying_reason() {
        let e = NetError::PeerUnauthorized {
            device: dev(),
            decision: Some(AuthzDecision::Revoked),
        };
        assert!(
            e.user_message().contains("吊销"),
            "应说明被拒绝的具体原因，实际：{}",
            e.user_message()
        );
    }

    #[test]
    fn unknown_device_message_points_at_registration() {
        let e = NetError::PeerUnauthorized {
            device: dev(),
            decision: Some(AuthzDecision::UnknownDevice),
        };
        assert!(
            e.user_message().contains("未经登记"),
            "未知设备必须提示用户先登记，实际：{}",
            e.user_message()
        );
    }

    #[test]
    fn binding_mismatch_message_points_at_the_binding_screen() {
        let e = NetError::MemberBindingMismatch {
            device: dev(),
            claimed: Some(member()),
        };
        let msg = e.user_message();
        assert!(msg.contains("绑定"), "必须指向绑定入口，实际：{msg}");
        assert!(!e.is_retryable(), "绑定错误是配置问题，重试无意义");
    }

    /// 对端拒绝本机时，发起方不知道对端的判定，提示不得假装知道。
    #[test]
    fn peer_side_rejection_message_does_not_claim_to_know_the_decision() {
        let unauthorized = NetError::PeerUnauthorized {
            device: dev(),
            decision: None,
        };
        let msg = unauthorized.user_message();
        assert!(msg.starts_with("对端"), "应指明是对端拒绝，实际：{msg}");
        assert!(msg.contains("授权"), "应指向对端的授权状态，实际：{msg}");
        assert!(
            msg.contains("或"),
            "应把原因表述为可能，而非确定的判定，实际：{msg}"
        );
        assert!(
            !msg.contains("的连接被拒绝："),
            "不得套用本机拒绝（已知判定）的措辞，实际：{msg}"
        );
        assert!(!unauthorized.is_retryable());

        let binding = NetError::MemberBindingMismatch {
            device: dev(),
            claimed: None,
        };
        let msg = binding.user_message();
        assert!(msg.starts_with("对端"), "应指明是对端拒绝，实际：{msg}");
        assert!(msg.contains("绑定"), "应指向对端的成员绑定，实际：{msg}");
    }

    #[test]
    fn handshake_timeout_is_a_transient_retryable_error() {
        let e = NetError::HandshakeTimeout { device: dev() };
        assert!(
            e.user_message().contains("超时"),
            "实际：{}",
            e.user_message()
        );
        assert!(e.is_retryable(), "超时是瞬态故障，值得重试");
        assert_eq!(e.code(), "net_handshake_timeout");
    }

    #[test]
    fn is_retryable_classifies_transient_failures() {
        assert!(NetError::DiscoveryTimeout(dev()).is_retryable());
        assert!(
            NetError::PeerUnreachable {
                device: dev(),
                detail: String::new()
            }
            .is_retryable()
        );
        assert!(
            !NetError::PeerUnauthorized {
                device: dev(),
                decision: Some(AuthzDecision::Revoked)
            }
            .is_retryable()
        );
        assert!(
            NetError::HandshakeTimeout { device: dev() }.is_retryable(),
            "握手超时是瞬态故障"
        );
        assert!(
            !NetError::ProtocolVersionMismatch {
                local: 1,
                remote: 2
            }
            .is_retryable()
        );
    }

    #[test]
    fn error_code_is_stable_for_ui_dispatch() {
        assert_eq!(NetError::NotStarted.code(), "net_not_started");
        assert_eq!(
            NetError::DiscoveryTimeout(dev()).code(),
            "net_discovery_timeout"
        );
        assert_eq!(
            NetError::MemberBindingMismatch {
                device: dev(),
                claimed: Some(member())
            }
            .code(),
            "net_member_binding_mismatch"
        );
    }
}
