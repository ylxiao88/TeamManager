use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use tm_core::device::DeviceId;
use tm_core::error::DomainError;
use zeroize::Zeroize;

/// 设备密钥。持有私钥，绝不被 `Clone`，也不实现 `Debug` 打印私钥。
pub struct DeviceKey {
    signing: SigningKey,
}

impl DeviceKey {
    /// 用操作系统加密安全随机源生成新密钥。
    pub fn generate() -> Self {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).expect("操作系统随机源不可用");
        let key = Self {
            signing: SigningKey::from_bytes(&seed),
        };
        seed.zeroize();
        key
    }

    /// 从 32 字节种子恢复。种子即私钥，调用方负责其安全存储。
    pub fn from_seed_bytes(seed: &[u8; 32]) -> Self {
        Self {
            signing: SigningKey::from_bytes(seed),
        }
    }

    /// 导出种子以便持久化。调用方必须立即将其写入安全存储并清零。
    pub fn to_seed_bytes(&self) -> zeroize::Zeroizing<[u8; 32]> {
        zeroize::Zeroizing::new(self.signing.to_bytes())
    }

    pub fn public_key_bytes(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    /// 设备标识 = Ed25519 公钥，与 iroh 的 EndpointId 指向同一字节序列。
    pub fn device_id(&self) -> DeviceId {
        DeviceId::from_bytes(self.public_key_bytes())
    }

    pub fn sign(&self, msg: &[u8]) -> [u8; 64] {
        self.signing.sign(msg).to_bytes()
    }

    /// 验证签名。
    ///
    /// 必须使用**严格**校验（`verify_strict`）而非 `Verifier::verify`：
    /// 后者采用 cofactored 校验，且**不拒绝小阶（weak）公钥**。由于这里的
    /// 公钥完全来自网络（`Hello` 由对端提供，`DeviceId` 只是 base32 解码
    /// 32 个任意字节），攻击者可用小阶公钥为几乎任意消息伪造出合法签名，
    /// 从而完全冒充任意设备与成员。`verify_strict` 会同时拒绝小阶公钥与
    /// 小阶 R。
    ///
    /// 曲线点校验刻意放在这里而不是 `tm-core` 的 `DeviceId`：`tm-core`
    /// 按设计不引入任何密码学依赖，`DeviceId::parse` 只做 base32 解码。
    /// 因此这里是唯一的校验点，**不要**去掉或弱化这个检查。
    pub fn verify(public_key: &[u8; 32], msg: &[u8], sig: &[u8; 64]) -> Result<(), DomainError> {
        let vk = VerifyingKey::from_bytes(public_key)
            .map_err(|_| DomainError::Unauthorized("公钥格式无效".into()))?;
        let signature = Signature::from_bytes(sig);
        vk.verify_strict(msg, &signature)
            .map_err(|_| DomainError::Unauthorized("签名验证失败".into()))
    }
}

impl std::fmt::Debug for DeviceKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 刻意不打印任何私钥材料
        write!(f, "DeviceKey({})", self.device_id())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_key_yields_stable_device_id() {
        let k = DeviceKey::generate();
        assert_eq!(k.device_id(), k.device_id(), "同一密钥的 DeviceId 必须稳定");
    }

    #[test]
    fn distinct_keys_yield_distinct_ids() {
        assert_ne!(
            DeviceKey::generate().device_id(),
            DeviceKey::generate().device_id()
        );
    }

    #[test]
    fn seed_roundtrip_preserves_identity() {
        let k = DeviceKey::generate();
        let seed = k.to_seed_bytes();
        let restored = DeviceKey::from_seed_bytes(&seed);
        assert_eq!(restored.device_id(), k.device_id());
    }

    #[test]
    fn device_id_matches_public_key_bytes() {
        let k = DeviceKey::generate();
        assert_eq!(k.device_id().as_bytes(), &k.public_key_bytes());
    }

    #[test]
    fn sign_and_verify_roundtrip() {
        let k = DeviceKey::generate();
        let msg = b"hello team";
        let sig = k.sign(msg);
        assert!(DeviceKey::verify(&k.public_key_bytes(), msg, &sig).is_ok());
    }

    #[test]
    fn verify_rejects_tampered_message() {
        let k = DeviceKey::generate();
        let sig = k.sign(b"original");
        assert!(DeviceKey::verify(&k.public_key_bytes(), b"tampered", &sig).is_err());
    }

    #[test]
    fn verify_rejects_other_key() {
        let a = DeviceKey::generate();
        let b = DeviceKey::generate();
        let sig = a.sign(b"msg");
        assert!(DeviceKey::verify(&b.public_key_bytes(), b"msg", &sig).is_err());
    }

    /// 回归测试：非严格校验（`Verifier::verify`）下，小阶（weak）公钥可让
    /// 攻击者为几乎任意消息伪造签名，从而伪造整个 Hello。
    /// 本测试锁死严格校验行为，防止有人把 `verify_strict` 改回 `verify`。
    #[test]
    fn weak_public_key_cannot_forge_a_signature() {
        // 单位元点的压缩编码：y = 1、sign 位 = 0。可正常解码，但其阶为 1（小阶）。
        let mut identity = [0u8; 32];
        identity[0] = 1;
        let vk = VerifyingKey::from_bytes(&identity).expect("单位元编码应可解码");
        assert!(
            vk.is_weak(),
            "fixture 必须确实是 weak 公钥，否则本测试无意义"
        );

        // 伪造签名：R = 单位元编码，S = 0。
        // 对 weak 公钥恰好满足校验方程 [S]B = R + [k]A（两边都是单位元）。
        let mut forged = [0u8; 64];
        forged[0] = 1;
        assert!(
            DeviceKey::verify(&identity, b"any message", &forged).is_err(),
            "对 weak 公钥的伪造签名必须被严格校验拒绝"
        );

        // 其它常见退化输入同样必须被拒绝。
        assert!(DeviceKey::verify(&[0u8; 32], b"any message", &forged).is_err());
        assert!(DeviceKey::verify(&[0xFF; 32], b"any message", &forged).is_err());

        // 修复不能是「一律失败」：正常密钥的正常签名仍必须通过。
        let k = DeviceKey::generate();
        let sig = k.sign(b"any message");
        assert!(
            DeviceKey::verify(&k.public_key_bytes(), b"any message", &sig).is_ok(),
            "正常签名仍必须验证通过"
        );
    }
}
