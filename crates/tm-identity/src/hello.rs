//! 应用层握手帧。
//!
//! iroh 的 QUIC 握手只能证明「对端持有某个 Ed25519 私钥」，
//! 无法证明「该设备属于哪个成员」。Hello 帧补上这一层：
//! 对端用设备私钥签名，声明自己的成员归属，双方互验。

use crate::device_key::DeviceKey;
use serde::{Deserialize, Serialize};
use tm_core::device::DeviceId;
use tm_core::error::DomainError;
use tm_core::ids::MemberId;

/// 协议版本。改变 Hello 结构或语义时必须递增。
pub const PROTOCOL_VERSION: u16 = 1;

/// serde 只为长度 ≤ 32 的数组提供内置实现，而 Ed25519 签名是 64 字节。
/// 该适配器按字节序列编解码签名（JSON 下即数字数组）。
mod signature_serde {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(sig: &[u8; 64], s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(sig.iter())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; 64], D::Error> {
        let bytes: Vec<u8> = Vec::deserialize(d)?;
        bytes
            .try_into()
            .map_err(|_| serde::de::Error::custom("签名长度必须为 64 字节"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub device_id: DeviceId,
    pub member_id: MemberId,
    pub protocol_version: u16,
    /// 本端本次会话生成的随机数。
    pub nonce: [u8; 32],
    /// 回显对端在上一帧中给出的 nonce。
    /// 主动方发出的首帧为 `None`；响应方必须回显，以证明其签名
    /// 是针对**本轮**挑战的，而非重放历史帧。
    pub peer_nonce: Option<[u8; 32]>,
    #[serde(with = "signature_serde")]
    pub signature: [u8; 64],
}

/// 已通过密码学验证的对端信息。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VerifiedPeer {
    /// 真正被证明的东西：持有该私钥的设备身份。
    pub device_id: DeviceId,
    /// 对端**声明**的成员归属。**尚未**与本地登记核对。
    /// 调用方必须用 `device_id` 在本地 devices 表中解析真实归属，
    /// 并拒绝与声明不一致的情况（见 AuthorizationPolicy::check_member_binding）。
    pub claimed_member_id: MemberId,
}

impl Hello {
    pub fn create(
        key: &DeviceKey,
        member_id: MemberId,
        protocol_version: u16,
        nonce: [u8; 32],
        peer_nonce: Option<[u8; 32]>,
    ) -> Self {
        let device_id = key.device_id();
        let signature = key.sign(&Self::signing_payload(
            &device_id,
            &member_id,
            protocol_version,
            &nonce,
            &peer_nonce,
        ));
        Self {
            device_id,
            member_id,
            protocol_version,
            nonce,
            peer_nonce,
            signature,
        }
    }

    /// 签名覆盖全部字段，任何一项被篡改都会导致验签失败。
    fn signing_payload(
        device_id: &DeviceId,
        member_id: &MemberId,
        protocol_version: u16,
        nonce: &[u8; 32],
        peer_nonce: &Option<[u8; 32]>,
    ) -> Vec<u8> {
        let mut buf = Vec::with_capacity(32 + 16 + 2 + 32 + 33);
        buf.extend_from_slice(b"tm-hello-v1");
        buf.extend_from_slice(device_id.as_bytes());
        buf.extend_from_slice(member_id.as_uuid().as_bytes());
        buf.extend_from_slice(&protocol_version.to_be_bytes());
        buf.extend_from_slice(nonce);
        match peer_nonce {
            None => buf.push(0),
            Some(pn) => {
                buf.push(1);
                buf.extend_from_slice(pn);
            }
        }
        buf
    }

    pub fn accepts_version(&self, expected: u16) -> bool {
        self.protocol_version == expected
    }

    /// 验证对端 Hello。
    ///
    /// `expect_peer_device` 是传输层认证得到的对端设备标识（iroh 的
    /// `remote_node_id()`）。检查声明的 `device_id` 与之一致，可防止
    /// 攻击者拿别人的合法帧冒充、或声明的设备身份与实际信道不符。
    ///
    /// `expect_peer_nonce` 是本端为此轮交换生成的 nonce：
    /// - 校验响应方时传 `Some(本端 nonce)`，签名覆盖了它，
    ///   因此证明响应方确实在回应本轮挑战（抗重放）。
    /// - 校验主动方的首帧时传 `None`。
    ///
    /// 返回 `VerifiedPeer`：设备身份已被密码学证明，而成员归属仅为
    /// 对端**声明**，调用方仍须用 `device_id` 在本地登记中核对。
    pub fn verify(
        &self,
        expect_peer_device: DeviceId,
        expect_peer_nonce: Option<[u8; 32]>,
    ) -> Result<VerifiedPeer, DomainError> {
        if self.device_id != expect_peer_device {
            return Err(DomainError::Unauthorized(
                "对端声明的设备标识与传输层认证结果不一致".to_string(),
            ));
        }
        if self.peer_nonce != expect_peer_nonce {
            return Err(DomainError::Unauthorized(
                "握手随机数回显不匹配，连接可能被重放".to_string(),
            ));
        }
        let payload = Self::signing_payload(
            &self.device_id,
            &self.member_id,
            self.protocol_version,
            &self.nonce,
            &self.peer_nonce,
        );
        DeviceKey::verify(self.device_id.as_bytes(), &payload, &self.signature)?;
        Ok(VerifiedPeer {
            device_id: self.device_id,
            claimed_member_id: self.member_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_key::DeviceKey;
    use tm_core::ids::MemberId;

    fn nonce() -> [u8; 32] {
        [42u8; 32]
    }

    fn other_nonce() -> [u8; 32] {
        [7u8; 32]
    }

    #[test]
    fn initiator_first_frame_verifies_with_no_peer_nonce() {
        let k = DeviceKey::generate();
        let member = MemberId::new();
        let h = Hello::create(&k, member, PROTOCOL_VERSION, nonce(), None);
        let verified = h.verify(k.device_id(), None).unwrap();
        assert_eq!(verified.claimed_member_id, member);
        assert_eq!(verified.device_id, k.device_id());
    }

    #[test]
    fn responder_frame_must_echo_the_challenge() {
        let k = DeviceKey::generate();
        let member = MemberId::new();
        // 响应方正确回显了主动方的 nonce
        let good = Hello::create(&k, member, PROTOCOL_VERSION, other_nonce(), Some(nonce()));
        assert_eq!(
            good.verify(k.device_id(), Some(nonce()))
                .unwrap()
                .claimed_member_id,
            member
        );

        // 响应方没有回显（相当于重放了一个旧帧）
        let replayed = Hello::create(&k, member, PROTOCOL_VERSION, other_nonce(), None);
        assert!(
            replayed.verify(k.device_id(), Some(nonce())).is_err(),
            "未回显本轮挑战的帧必须被拒绝"
        );

        // 响应方回显了另一个 nonce
        let wrong_echo = Hello::create(
            &k,
            member,
            PROTOCOL_VERSION,
            other_nonce(),
            Some(other_nonce()),
        );
        assert!(wrong_echo.verify(k.device_id(), Some(nonce())).is_err());
    }

    #[test]
    fn attacker_replaying_an_old_responder_frame_is_rejected() {
        // 攻击者录下 B 之前对 C 的一次合法应答，想用它骗过 A。
        let a_nonce = nonce();
        let c_nonce = other_nonce();
        let b = DeviceKey::generate();
        let old = Hello::create(
            &b,
            MemberId::new(),
            PROTOCOL_VERSION,
            [9u8; 32],
            Some(c_nonce),
        );
        // 传输层对端确实是 B（签名有效），但该旧帧未回显本轮挑战。
        assert!(
            old.verify(b.device_id(), Some(a_nonce)).is_err(),
            "旧会话的合法应答对新的挑战必须无效"
        );
    }

    #[test]
    fn hello_fails_when_device_id_does_not_match_signing_key() {
        let signer = DeviceKey::generate();
        let other = DeviceKey::generate();
        let mut h = Hello::create(&signer, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        let claimed_device = other.device_id();
        h.device_id = claimed_device; // 冒用他人身份
        // 传输层对端就是被冒用者，故设备一致性检查通过，必须由签名检查拦下。
        assert!(
            h.verify(claimed_device, None).is_err(),
            "声明的设备标识必须与签名密钥一致"
        );
    }

    #[test]
    fn hello_fails_when_transport_peer_device_does_not_match() {
        let k = DeviceKey::generate();
        let other = DeviceKey::generate();
        let h = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        // 签名本身有效
        assert!(h.verify(k.device_id(), None).is_ok());
        // 但传输层认证出的对端是另一台设备，必须拒绝
        assert!(
            h.verify(other.device_id(), None).is_err(),
            "声明的设备标识与传输层对端不一致时必须拒绝"
        );
    }

    #[test]
    fn forged_hello_with_weak_identity_key_is_rejected() {
        // 端到端复现：攻击者用 small-order 公钥伪造 Hello，冒充任意成员。
        // 这是本 crate 的核心契约——对端身份不可伪造。
        let mut identity = [0u8; 32];
        identity[0] = 1; // 单位元点的压缩编码
        let device = DeviceId::from_bytes(identity);
        let mut forged_sig = [0u8; 64];
        forged_sig[0] = 1; // R = 单位元编码，S = 0

        let forged = Hello {
            device_id: device,
            member_id: MemberId::new(),
            protocol_version: PROTOCOL_VERSION,
            nonce: nonce(),
            peer_nonce: None,
            signature: forged_sig,
        };
        assert!(
            forged.verify(device, None).is_err(),
            "用 weak 公钥伪造的 Hello 必须被拒绝，否则可冒充任意成员"
        );
    }

    #[test]
    fn hello_fails_when_member_id_is_tampered() {
        let k = DeviceKey::generate();
        let mut h = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        h.member_id = MemberId::new();
        assert!(
            h.verify(k.device_id(), None).is_err(),
            "成员标识被篡改必须验签失败"
        );
    }

    #[test]
    fn hello_fails_on_protocol_mismatch() {
        let k = DeviceKey::generate();
        let h = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        assert!(!h.accepts_version(PROTOCOL_VERSION + 1));
        assert!(h.accepts_version(PROTOCOL_VERSION));
    }

    #[test]
    fn signing_payload_binds_all_fields() {
        let k = DeviceKey::generate();
        let h1 = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        let h2 = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        assert_ne!(h1.signature, h2.signature, "不同成员必须产生不同签名");

        let h3 = Hello::create(&k, h1.member_id, PROTOCOL_VERSION, other_nonce(), None);
        assert_ne!(h1.signature, h3.signature, "不同 nonce 必须产生不同签名");
    }

    #[test]
    fn hello_roundtrips_through_json() {
        let k = DeviceKey::generate();
        let h = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        let json = serde_json::to_vec(&h).unwrap();
        let back: Hello = serde_json::from_slice(&json).unwrap();
        assert_eq!(back, h);
        assert_eq!(
            back.verify(k.device_id(), None).unwrap().claimed_member_id,
            h.member_id
        );
    }

    /// JSON 结构是 `tm-net` 依赖的线上契约：字段一旦改名即为破坏性变更，
    /// 而单纯的 round-trip 断言在改名后仍会通过。此处把字段名钉死。
    #[test]
    fn hello_json_field_names_are_pinned() {
        let k = DeviceKey::generate();
        let h = Hello::create(&k, MemberId::new(), PROTOCOL_VERSION, nonce(), None);
        let json = serde_json::to_vec(&h).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&json).unwrap();
        let obj = value.as_object().expect("Hello 必须序列化为 JSON 对象");

        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "device_id",
                "member_id",
                "nonce",
                "peer_nonce",
                "protocol_version",
                "signature",
            ],
            "Hello 的 JSON 字段名是线上契约，改名会破坏 tm-net 的兼容性"
        );

        // 关键字段的表示形式也一并钉死：DeviceId / MemberId 必须是字符串。
        assert!(
            obj["device_id"].is_string(),
            "device_id 必须是 base32 字符串"
        );
        assert!(obj["member_id"].is_string(), "member_id 必须是 UUID 字符串");
        assert!(obj["signature"].is_array(), "signature 必须是字节数组");
    }
}
