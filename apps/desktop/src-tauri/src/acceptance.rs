//! Only compiled for isolated, explicitly requested acceptance launches.
//! These disposable invitation secrets never use the user's credential manager.
use std::path::PathBuf;
use tm_workgroup::{GroupSecretStore, WorkgroupError};

pub struct AcceptanceSecrets(pub PathBuf);

impl AcceptanceSecrets {
    fn path(&self, group_id: &str) -> Result<PathBuf, WorkgroupError> {
        if group_id.is_empty()
            || group_id.len() > 80
            || !group_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Err(WorkgroupError::Storage("验收工作组标识无效".into()));
        }
        Ok(self.0.join(format!("test-only-invite-{group_id}")))
    }
}

impl GroupSecretStore for AcceptanceSecrets {
    fn load(&self, group_id: &str) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, WorkgroupError> {
        match std::fs::read(self.path(group_id)?) {
            Ok(bytes) => {
                Ok(Some(zeroize::Zeroizing::new(bytes.try_into().map_err(
                    |_| WorkgroupError::Storage("验收凭据长度无效".into()),
                )?)))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(WorkgroupError::Storage(e.to_string())),
        }
    }

    fn store(&self, group_id: &str, secret: &[u8; 32]) -> Result<(), WorkgroupError> {
        std::fs::write(self.path(group_id)?, secret)
            .map_err(|e| WorkgroupError::Storage(e.to_string()))
    }
}
