use std::{
    env,
    error::Error,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tempfile::NamedTempFile;
use tm_identity::device_key::DeviceKey;
use tm_storage::{db::SqliteStore, migrations::migrate};
use tm_workgroup::{GroupSecretStore, Manager, NetworkConfig, WorkgroupError};
use zeroize::Zeroizing;

// The entrypoint sets umask 077. Only publish fully written files on the same volume.
fn publish(path: &Path, bytes: &[u8], replace: bool) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    if replace {
        tmp.persist(path)?;
    } else {
        tmp.persist_noclobber(path)?;
    }
    fs::File::open(parent)?.sync_all()
}

fn read_key(path: &Path) -> io::Result<Option<Zeroizing<[u8; 32]>>> {
    use std::io::Read;
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if file.metadata()?.len() != 32 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut key = Zeroizing::new([0; 32]);
    file.read_exact(&mut *key)?;
    Ok(Some(key))
}

struct Secrets(PathBuf);
impl Secrets {
    fn path(&self, id: &str) -> tm_workgroup::Result<PathBuf> {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(WorkgroupError::Storage("invalid group identifier".into()));
        }
        Ok(self.0.join(format!("group-{id}.key")))
    }
}
fn storage(e: io::Error) -> WorkgroupError {
    WorkgroupError::Storage(e.to_string())
}
impl GroupSecretStore for Secrets {
    fn load(&self, id: &str) -> tm_workgroup::Result<Option<Zeroizing<[u8; 32]>>> {
        read_key(&self.path(id)?).map_err(storage)
    }
    fn store(&self, id: &str, value: &[u8; 32]) -> tm_workgroup::Result<()> {
        publish(&self.path(id)?, value, true).map_err(storage)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let dir = PathBuf::from(env::var_os("TM_STATE_DIR").unwrap_or_else(|| "/state".into()));
    let db_path = dir.join("node.db");
    let key_path = dir.join("device.key");
    if !db_path.try_exists()? && dir.join("invite.txt").try_exists()? {
        return Err("missing database for existing workgroup".into());
    }
    let key = match read_key(&key_path)? {
        Some(seed) => DeviceKey::from_seed_bytes(&seed),
        None if db_path.try_exists()? => {
            return Err("missing device identity for existing database".into());
        }
        None => {
            let key = DeviceKey::generate();
            publish(&key_path, &*key.to_seed_bytes(), false)?;
            key
        }
    };
    let store = Arc::new(SqliteStore::open(&db_path)?);
    migrate(&store)?;
    let manager = Manager::new(
        store,
        Arc::new(key),
        Arc::new(Secrets(dir.clone())),
        NetworkConfig {
            port: 18765,
            ..Default::default()
        },
    )?;
    manager.enable_admin_redial();
    if manager.has_group() {
        manager.start().await?;
    } else {
        manager.create("NAS-Stability".into(), "NAS".into()).await?;
    }
    publish(
        &dir.join("invite.txt"),
        manager.invitation().await?.as_bytes(),
        true,
    )?;
    let mut previous = None;
    loop {
        let status = manager.status()?;
        let snapshot = (
            status.revision,
            status.connected_peers,
            status.candidate_addresses,
        );
        if previous.as_ref() != Some(&snapshot) {
            println!(
                "revision={} connected={} local={:?}",
                snapshot.0,
                snapshot.1.len(),
                snapshot.2
            );
            for member in status.members.iter().filter(|m| !m.revoked) {
                println!(
                    "device={} addresses={:?}",
                    member.device_id, member.addresses
                );
            }
            previous = Some(snapshot);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
