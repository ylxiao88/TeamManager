//! 设备私钥的安全存储。
//!
//! `SecretKeyProvider` 抽象出「密钥存哪」，使测试无需触碰真实的
//! Windows 凭据管理器，也让将来更换存储后端（如自建密钥文件）只改一处。

use crate::device_key::DeviceKey;
use tm_core::error::DomainError;
use zeroize::Zeroizing;

/// 设备私钥的存取接口。
pub trait SecretKeyProvider: Send + Sync {
    /// 读取已存在的密钥；不存在返回 `Ok(None)`。
    fn load(&self) -> Result<Option<DeviceKey>, DomainError>;
    /// 写入密钥。覆盖已有值。
    fn store(&self, key: &DeviceKey) -> Result<(), DomainError>;
    /// 读取已存在的密钥，不存在则生成并写入。
    fn load_or_create(&self) -> Result<DeviceKey, DomainError> {
        if let Some(k) = self.load()? {
            return Ok(k);
        }
        let k = DeviceKey::generate();
        self.store(&k)?;
        Ok(k)
    }
}

/// Windows 凭据管理器实现。
/// 凭据条目：service = "TeamManager"，user = "device-identity"。
/// 数据由 DPAPI 在用户配置下加密，其他用户账户无法读取。
pub struct KeyringKeyProvider {
    service: String,
    user: String,
}

impl KeyringKeyProvider {
    pub fn new(service: impl Into<String>, user: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            user: user.into(),
        }
    }

    pub fn team_manager_default() -> Self {
        Self::new("TeamManager", "device-identity")
    }

    fn entry(&self) -> Result<keyring::Entry, DomainError> {
        keyring::Entry::new(&self.service, &self.user)
            .map_err(|e| DomainError::Storage(format!("访问系统凭据库失败：{e}")))
    }
}

impl SecretKeyProvider for KeyringKeyProvider {
    fn load(&self) -> Result<Option<DeviceKey>, DomainError> {
        let entry = self.entry()?;
        match entry.get_secret() {
            Ok(bytes) => {
                // 密钥材料有**两份**需要清零的副本：
                // 1) keyring 返回的 `Vec<u8>`——Windows 后端返回的是普通
                //    Vec，自身不做清零（见 windows-native-keyring-store 的
                //    extract_secret）；
                // 2) 下方栈上的 `[u8; 32]`。
                // 二者都包进 Zeroizing，离开作用域即清零。
                let bytes = Zeroizing::new(bytes);
                let seed: Zeroizing<[u8; 32]> =
                    Zeroizing::new(bytes.as_slice().try_into().map_err(|_| {
                        DomainError::Storage(
                            "系统凭据库中的设备密钥长度不正确，可能已损坏。请勿重新生成，先排查凭据条目。"
                                .to_string(),
                        )
                    })?);
                Ok(Some(DeviceKey::from_seed_bytes(&seed)))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(DomainError::Storage(format!("读取设备密钥失败：{e}"))),
        }
    }

    fn store(&self, key: &DeviceKey) -> Result<(), DomainError> {
        // Zeroizing 在作用域结束时清零。
        // 残留局限：keyring 的 `set_secret` 内部还会产生一个中间 Vec，
        // 受限于依赖 API 无法由本 crate 清零。
        let seed = key.to_seed_bytes();
        self.entry()?
            .set_secret(seed.as_slice())
            .map_err(|e| DomainError::Storage(format!("写入设备密钥失败：{e}")))
    }
}

/// 仅用于测试与开发的内存实现。
#[cfg(any(test, feature = "test-support"))]
pub struct MemoryKeyProvider {
    inner: std::sync::Mutex<Option<Vec<u8>>>,
}

#[cfg(any(test, feature = "test-support"))]
impl MemoryKeyProvider {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub fn put_raw_for_test(&self, raw: &[u8]) -> Result<(), DomainError> {
        *self.inner.lock().unwrap() = Some(raw.to_vec());
        Ok(())
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Default for MemoryKeyProvider {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(any(test, feature = "test-support"))]
impl SecretKeyProvider for MemoryKeyProvider {
    fn load(&self) -> Result<Option<DeviceKey>, DomainError> {
        let guard = self.inner.lock().unwrap();
        match guard.as_ref() {
            None => Ok(None),
            Some(bytes) => {
                let seed: [u8; 32] = bytes
                    .as_slice()
                    .try_into()
                    .map_err(|_| DomainError::Storage("内存中的设备密钥长度不正确".to_string()))?;
                Ok(Some(DeviceKey::from_seed_bytes(&seed)))
            }
        }
    }

    fn store(&self, key: &DeviceKey) -> Result<(), DomainError> {
        let seed = key.to_seed_bytes();
        *self.inner.lock().unwrap() = Some(seed.to_vec());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_provider_load_or_create_is_stable() {
        let p = MemoryKeyProvider::new();
        let a = p.load_or_create().unwrap();
        let b = p.load_or_create().unwrap();
        assert_eq!(a.device_id(), b.device_id(), "第二次调用必须返回同一身份");
    }

    #[test]
    fn memory_provider_starts_empty() {
        assert!(MemoryKeyProvider::new().load().unwrap().is_none());
    }

    #[test]
    fn load_or_create_persists_then_reloads() {
        let p = MemoryKeyProvider::new();
        let first = p.load_or_create().unwrap().device_id();
        assert!(p.load().unwrap().is_some());
        assert_eq!(p.load().unwrap().map(|k| k.device_id()), Some(first));
    }

    #[test]
    fn corrupt_stored_seed_is_rejected_not_silently_replaced() {
        let p = MemoryKeyProvider::new();
        p.put_raw_for_test(&[1u8, 2, 3]).unwrap(); // 长度错误
        assert!(p.load().is_err(), "损坏的密钥必须报错，不能静默重新生成");
    }

    /// 只在本机手动运行：真实读写 Windows 凭据管理器。
    /// 运行：cargo test -p tm-identity -- --ignored keyring_smoke
    #[test]
    #[ignore = "需要真实系统凭据库，手动运行"]
    fn keyring_smoke() {
        /// RAII 守卫：无论测试是正常结束还是中途 panic，都会删除凭据，
        /// 避免把真实系统的凭据项留在本机。
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                if let Ok(entry) = keyring::Entry::new("TeamManagerTest", "smoke") {
                    let _ = entry.delete_credential();
                }
            }
        }

        // 先删除可能残留的旧条目（不存在时返回 NoEntry，忽略），
        // 以确保接下来读到的是本次新写入的凭据，而非陈旧数据。
        if let Ok(entry) = keyring::Entry::new("TeamManagerTest", "smoke") {
            let _ = entry.delete_credential();
        }
        let _guard = Cleanup;

        let p = KeyringKeyProvider::new("TeamManagerTest", "smoke");
        let k = p.load_or_create().unwrap();
        let again = p.load().unwrap().unwrap();
        assert_eq!(k.device_id(), again.device_id());
        // 清理由 _guard 的 Drop 完成
    }
}
