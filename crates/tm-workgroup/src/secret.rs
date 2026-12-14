use crate::{Result, WorkgroupError};
use zeroize::Zeroizing;

pub trait GroupSecretStore: Send + Sync {
    fn load(&self, group_id: &str) -> Result<Option<Zeroizing<[u8; 32]>>>;
    fn store(&self, group_id: &str, secret: &[u8; 32]) -> Result<()>;
}
#[derive(Default)]
pub struct KeyringGroupSecretStore;
impl KeyringGroupSecretStore {
    pub fn new() -> Self {
        Self
    }
}
impl GroupSecretStore for KeyringGroupSecretStore {
    fn load(&self, id: &str) -> Result<Option<Zeroizing<[u8; 32]>>> {
        let entry = keyring::Entry::new("TeamManager.Workgroup", id)
            .map_err(|_| WorkgroupError::Storage("访问工作组系统凭据失败".into()))?;
        match entry.get_secret() {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                Ok(Some(Zeroizing::new(bytes.as_slice().try_into().map_err(
                    |_| WorkgroupError::Storage("工作组凭据损坏；拒绝重新生成".into()),
                )?)))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(WorkgroupError::Storage("读取工作组系统凭据失败".into())),
        }
    }
    fn store(&self, id: &str, secret: &[u8; 32]) -> Result<()> {
        keyring::Entry::new("TeamManager.Workgroup", id)
            .map_err(|_| WorkgroupError::Storage("访问工作组系统凭据失败".into()))?
            .set_secret(secret)
            .map_err(|_| WorkgroupError::Storage("保存工作组系统凭据失败".into()))
    }
}
#[cfg(feature = "test-support")]
#[derive(Default)]
pub struct MemoryGroupSecretStore(
    std::sync::Mutex<std::collections::HashMap<String, Zeroizing<[u8; 32]>>>,
);
#[cfg(feature = "test-support")]
impl GroupSecretStore for MemoryGroupSecretStore {
    fn load(&self, id: &str) -> Result<Option<Zeroizing<[u8; 32]>>> {
        Ok(self.0.lock().unwrap().get(id).cloned())
    }
    fn store(&self, id: &str, value: &[u8; 32]) -> Result<()> {
        self.0
            .lock()
            .unwrap()
            .insert(id.into(), Zeroizing::new(*value));
        Ok(())
    }
}
