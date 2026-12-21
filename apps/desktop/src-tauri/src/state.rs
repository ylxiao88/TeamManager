use fs2::FileExt;
use std::{
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tm_core::{
    clock::{Clock, SystemClock},
    device::TrustStatus,
    repo::{DeviceRecord, DeviceRepository},
};
use tm_identity::{
    device_key::DeviceKey,
    store::{KeyringKeyProvider, SecretKeyProvider},
};
use tm_storage::{db::SqliteStore, repo_impl::SqliteRepo};

use crate::{
    commands::net::NetworkState,
    error::{IpcError, IpcResult},
};

pub struct AppState {
    pub store: Arc<SqliteStore>,
    pub device_id: tm_core::device::DeviceId,
    pub device_key: Arc<DeviceKey>,
    pub network: tokio::sync::Mutex<NetworkState>,
    pub workgroup: Arc<tm_workgroup::Manager>,
    pub updates: Arc<crate::ota::Updates>,
    pub(crate) nas: crate::nas::Nas,
    pub collaboration_gate: tokio::sync::Mutex<()>,
    pub workspace_sync_gate: tokio::sync::Mutex<()>,
    pub workspace_sync_wake: tokio::sync::Notify,
    pub workspace_sync_stopping: AtomicBool,
    pub clock: SystemClock,
    pub db_path: PathBuf,
    pub recovered_from: Option<PathBuf>,
    pub using_user_data_fallback: bool,
    backup_dir: PathBuf,
    // Held for the lifetime of the process, before any recovery or migration.
    _instance_lock: File,
    legacy_lock: Option<File>,
}

impl AppState {
    pub fn bootstrap_installed(legacy: &Path) -> Result<Self, String> {
        let directory = crate::database_location::data_directory(legacy)?;
        let mut state = Self::bootstrap_for_location(
            legacy,
            &directory,
            &KeyringKeyProvider::team_manager_default(),
            Arc::new(tm_workgroup::KeyringGroupSecretStore::new()),
            tm_workgroup::NetworkConfig::default(),
        )?;
        state.nas.load_credentials();
        let _ = state.nas.refresh_profile(&state);
        Ok(state)
    }

    pub(crate) fn bootstrap_for_location(
        legacy: &Path,
        directory: &Path,
        provider: &dyn SecretKeyProvider,
        secrets: Arc<dyn tm_workgroup::GroupSecretStore>,
        config: tm_workgroup::NetworkConfig,
    ) -> Result<Self, String> {
        if directory == legacy {
            return Self::bootstrap_with_group_provider(
                &legacy.join("teammanager.db"),
                provider,
                secrets,
                config,
            );
        }
        let legacy_lock = crate::database_location::lock_legacy(legacy)?;
        if crate::database_location::prepare(legacy, directory)?
            == crate::database_location::Preparation::UserData
        {
            drop(legacy_lock);
            let mut state = Self::bootstrap_with_group_provider(
                &legacy.join("teammanager.db"),
                provider,
                secrets,
                config,
            )?;
            state.using_user_data_fallback = true;
            tracing::warn!(target:"tm_desktop::diagnostics", event="database_install_directory_unwritable_using_user_data");
            return Ok(state);
        }
        let mut state = Self::bootstrap_with_updates(
            &directory.join("teammanager.db"),
            provider,
            secrets,
            config,
            Some(legacy),
        )?;
        crate::database_location::record(legacy)?;
        crate::database_location::remember_install_dir(legacy, directory);
        state.legacy_lock = Some(legacy_lock);
        Ok(state)
    }
    pub fn bootstrap(db_path: &Path) -> Result<Self, String> {
        Self::bootstrap_with_provider(db_path, &KeyringKeyProvider::team_manager_default())
    }

    pub fn bootstrap_with_provider(
        db_path: &Path,
        provider: &dyn SecretKeyProvider,
    ) -> Result<Self, String> {
        Self::bootstrap_with_group_provider(
            db_path,
            provider,
            Arc::new(tm_workgroup::KeyringGroupSecretStore::new()),
            tm_workgroup::NetworkConfig::default(),
        )
    }

    pub fn bootstrap_with_group_provider(
        db_path: &Path,
        provider: &dyn SecretKeyProvider,
        secrets: Arc<dyn tm_workgroup::GroupSecretStore>,
        config: tm_workgroup::NetworkConfig,
    ) -> Result<Self, String> {
        Self::bootstrap_with_updates(db_path, provider, secrets, config, None)
    }

    fn bootstrap_with_updates(
        db_path: &Path,
        provider: &dyn SecretKeyProvider,
        secrets: Arc<dyn tm_workgroup::GroupSecretStore>,
        config: tm_workgroup::NetworkConfig,
        updates_dir: Option<&Path>,
    ) -> Result<Self, String> {
        let dir = db_path.parent().ok_or("数据库路径必须包含目录")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let instance_lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("teammanager.lock"))
            .map_err(|e| e.to_string())?;
        instance_lock
            .try_lock_exclusive()
            .map_err(|_| "工作台已在运行，请先关闭另一个实例".to_string())?;
        if updates_dir.is_none() {
            crate::database_location::require_current_legacy(dir)?;
        }
        let backup_dir = dir.join("backups");
        std::fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
        let loaded_key = provider.load().map_err(|e| e.to_string())?;
        let installed_before = if let Some(legacy) = updates_dir {
            crate::database_location::installation_is_active(legacy)?
        } else {
            false
        };
        let recovered_from = tm_storage::backup::recover_database(
            db_path,
            &backup_dir,
            installed_before,
            loaded_key.as_ref().map(DeviceKey::device_id),
        )
        .map_err(|e| e.to_string())?;
        let store = Arc::new(SqliteStore::open(db_path).map_err(|e| e.to_string())?);
        let version = store.user_version().map_err(|e| e.to_string())?;
        if version > 0 && version < tm_storage::migrations::LATEST_VERSION {
            tm_storage::backup::backup(&store, &backup_dir)
                .map_err(|e| format!("迁移前备份失败，已中止启动：{e}"))?;
        }
        tm_storage::migrations::migrate(&store).map_err(|e| e.to_string())?;
        tm_storage::backup::mark_initialized(db_path).map_err(|e| e.to_string())?;
        // Do not silently replace a lost identity when a persisted local identity exists.
        let existing =
            DeviceRepository::local_device(&SqliteRepo::new(&store)).map_err(|e| e.to_string())?;
        let key = match loaded_key {
            Some(key) => key,
            None if existing.is_some() => {
                return Err(
                    "本机设备密钥缺失，已拒绝重新生成身份。请恢复系统凭据后再启动。".into(),
                );
            }
            None => provider.load_or_create().map_err(|e| e.to_string())?,
        };
        let device_id = key.device_id();
        if existing.as_ref().is_some_and(|r| r.device_id != device_id) {
            return Err("系统凭据中的设备身份与本地登记不一致，已中止启动。".into());
        }
        if existing.is_none() {
            DeviceRepository::upsert(
                &SqliteRepo::new(&store),
                &DeviceRecord {
                    device_id,
                    display_name: std::env::var("COMPUTERNAME").unwrap_or_else(|_| "本机".into()),
                    member_id: None,
                    trust_status: TrustStatus::Trusted,
                    first_seen_at_ms: SystemClock.now_ms(),
                    last_seen_at_ms: None,
                    is_local: true,
                },
            )
            .map_err(|e| e.to_string())?;
        }
        let device_key = Arc::new(key);
        let workgroup = tm_workgroup::Manager::new(
            Arc::clone(&store),
            Arc::clone(&device_key),
            secrets,
            config,
        )
        .map_err(|e| e.to_string())?;
        if recovered_from.is_some() {
            workgroup
                .quarantine_after_recovery()
                .map_err(|e| e.to_string())?;
            tm_storage::backup::finish_recovery(db_path).map_err(|e| e.to_string())?;
        }
        let daily_marker = dir.join("last-backup-date");
        let today = time::OffsetDateTime::now_utc().date().to_string();
        if std::fs::read_to_string(&daily_marker).ok().as_deref() != Some(&today) {
            tm_storage::backup::backup(&store, &backup_dir)
                .map_err(|e| format!("启动备份失败：{e}"))?;
            std::fs::write(&daily_marker, today).map_err(|e| e.to_string())?;
        }
        let updates = Arc::new(crate::ota::Updates::new(updates_dir.unwrap_or(dir)));
        workgroup
            .set_software_version(crate::test_build_label().unwrap_or(env!("CARGO_PKG_VERSION")));
        if let Some(system) = crate::operating_system::local() {
            workgroup.set_operating_system(system);
        }
        workgroup.set_content_service(Arc::new(crate::group_content::GroupContent {
            store: store.clone(),
            updates: updates.clone(),
            device_id,
            device_key: Some(device_key.clone()),
        }));
        Ok(Self {
            store,
            device_id,
            device_key,
            network: Default::default(),
            workgroup,
            updates,
            nas: crate::nas::Nas::new(updates_dir.unwrap_or(dir), device_id),
            collaboration_gate: Default::default(),
            workspace_sync_gate: Default::default(),
            workspace_sync_wake: Default::default(),
            workspace_sync_stopping: Default::default(),
            clock: SystemClock,
            db_path: db_path.into(),
            recovered_from,
            using_user_data_fallback: false,
            backup_dir,
            _instance_lock: instance_lock,
            legacy_lock: None,
        })
    }

    pub async fn shutdown(&self) -> IpcResult<()> {
        tracing::info!(target: "tm_desktop::diagnostics", event = "app_shutdown_started");
        self.workspace_sync_stopping.store(true, Ordering::Release);
        let result = self.stop_and_backup().await;
        if result.is_err() {
            self.resume_workspace_sync();
        }
        result
    }

    pub(crate) fn resume_workspace_sync(&self) {
        self.workspace_sync_stopping.store(false, Ordering::Release);
        self.workspace_sync_wake.notify_one();
    }

    async fn stop_and_backup(&self) -> IpcResult<()> {
        let mut network = self.network.lock().await;
        self.workgroup.stop().await.map_err(IpcError::from)?;
        network.shutdown().await;
        let _poll = self.workspace_sync_gate.lock().await;
        let _data = self.collaboration_gate.lock().await;
        tm_storage::backup::backup(&self.store, &self.backup_dir).map_err(IpcError::from)?;
        self.store.checkpoint().map_err(IpcError::from)?;
        tracing::info!(target: "tm_desktop::diagnostics", event = "app_shutdown_complete");
        Ok(())
    }

    /// Caller holds the network mutex while checking and mutating legacy identity state.
    /// Group creation/join uses the same mutex, preventing a check-then-enroll race.
    pub fn ensure_legacy_mode(&self) -> IpcResult<()> {
        if self.workgroup.has_group() {
            Err(IpcError::new(
                "workgroup_managed",
                "设备和成员授权已由工作组管理，请在工作组页面操作",
                false,
            ))
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tm_core::repo::ProjectRepository;
    use tm_identity::store::MemoryKeyProvider;

    #[test]
    fn restart_preserves_identity_and_projects_and_enforces_one_instance() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let keys = MemoryKeyProvider::new();
        let state = AppState::bootstrap_with_provider(&db, &keys).unwrap();
        let id = state.device_id;
        assert!(
            matches!(AppState::bootstrap_with_provider(&db, &keys), Err(e) if e.contains("已在运行"))
        );
        let repo = SqliteRepo::new(&state.store);
        let p = tm_app::project_service::ProjectService::new(
            &repo,
            &repo,
            &state.store,
            id,
            &state.clock,
        )
        .create("验收示例项目".into(), None)
        .unwrap();
        drop(state);
        let state = AppState::bootstrap_with_provider(&db, &keys).unwrap();
        assert_eq!(state.device_id, id);
        assert_eq!(
            ProjectRepository::get(&SqliteRepo::new(&state.store), p.id)
                .unwrap()
                .unwrap()
                .name,
            "验收示例项目"
        );
        drop(state);
        assert!(
            matches!(AppState::bootstrap_with_provider(&db, &MemoryKeyProvider::new()), Err(e) if e.contains("密钥缺失"))
        );
    }

    #[tokio::test]
    async fn startup_restores_latest_exit_backup_and_reports_its_source() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let keys = MemoryKeyProvider::new();
        let state = AppState::bootstrap_with_provider(&db, &keys).unwrap();
        let repo = SqliteRepo::new(&state.store);
        let project = tm_app::project_service::ProjectService::new(
            &repo,
            &repo,
            &state.store,
            state.device_id,
            &state.clock,
        )
        .create("恢复验收示例".into(), None)
        .unwrap();
        state.shutdown().await.unwrap();
        drop(state);
        std::fs::write(&db, b"simulated corruption").unwrap();
        let restored = AppState::bootstrap_with_provider(&db, &keys).unwrap();
        assert!(restored.recovered_from.is_some());
        assert_eq!(
            ProjectRepository::get(&SqliteRepo::new(&restored.store), project.id)
                .unwrap()
                .unwrap()
                .name,
            "恢复验收示例"
        );
    }

    #[tokio::test]
    async fn installed_startup_recovers_missing_primary_in_install_directory() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("installed/data");
        let db = installed.join("teammanager.db");
        let keys = MemoryKeyProvider::new();
        let open = || {
            AppState::bootstrap_for_location(
                &legacy,
                &installed,
                &keys,
                Arc::new(tm_workgroup::MemoryGroupSecretStore::default()),
                tm_workgroup::NetworkConfig::default(),
            )
            .unwrap()
        };
        let state = open();
        let original_identity = state.device_id;
        let project = tm_core::project::Project::new("安装目录恢复".into(), &state.clock).unwrap();
        ProjectRepository::create(&SqliteRepo::new(&state.store), &project).unwrap();
        state.shutdown().await.unwrap();
        drop(state);
        let backup_dir = installed.join("backups");
        let expected_backup = tm_storage::backup::list_backups(&backup_dir).unwrap()[0].clone();
        let foreign_dir = dir.path().join("foreign");
        let foreign_db = foreign_dir.join("teammanager.db");
        let foreign =
            AppState::bootstrap_with_provider(&foreign_db, &MemoryKeyProvider::new()).unwrap();
        assert_ne!(foreign.device_id, original_identity);
        let foreign_backup =
            tm_storage::backup::list_backups(&foreign_dir.join("backups")).unwrap();
        drop(foreign);
        std::fs::copy(&foreign_backup[0], backup_dir.join("z-foreign.db")).unwrap();
        let unregistered = SqliteStore::open_in_memory().unwrap();
        tm_storage::migrations::migrate(&unregistered).unwrap();
        let unregistered_backup =
            tm_storage::backup::backup(&unregistered, &foreign_dir.join("unregistered")).unwrap();
        std::fs::copy(unregistered_backup, backup_dir.join("zz-unregistered.db")).unwrap();
        let old_path = legacy.join("teammanager.db");
        std::fs::write(&old_path, b"legacy data kept untouched").unwrap();
        std::fs::remove_file(&db).unwrap();

        let restored = open();
        assert_eq!(restored.db_path, db);
        assert_eq!(restored.device_id, original_identity);
        assert_eq!(restored.recovered_from, Some(expected_backup));
        assert!(
            ProjectRepository::get(&SqliteRepo::new(&restored.store), project.id)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            std::fs::read(&old_path).unwrap(),
            b"legacy data kept untouched"
        );
    }

    #[tokio::test]
    async fn reinstall_requires_explicit_backup_and_recovers_original_project() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp.path().join("legacy");
        let old = temp.path().join("old/data");
        let new = temp.path().join("new/data");
        let keys = MemoryKeyProvider::new();
        let open = |path: &Path| {
            AppState::bootstrap_for_location(
                &legacy,
                path,
                &keys,
                Arc::new(tm_workgroup::MemoryGroupSecretStore::default()),
                tm_workgroup::NetworkConfig::default(),
            )
        };
        let original = open(&old).unwrap();
        let device = original.device_id;
        let project = tm_core::project::Project::new("迁移测试".into(), &original.clock).unwrap();
        ProjectRepository::create(&SqliteRepo::new(&original.store), &project).unwrap();
        original.shutdown().await.unwrap();
        drop(original);

        let message = open(&new).err().expect("must not initialize a blank database");
        assert!(message.contains(&old.display().to_string()));
        let backups = new.join("backups");
        assert!(message.contains(&backups.display().to_string()));
        assert!(!new.join("teammanager.db").exists());

        std::fs::create_dir_all(&backups).unwrap();
        let saved = tm_storage::backup::list_backups(&old.join("backups")).unwrap();
        let copy = backups.join("selected.db");
        std::fs::copy(&saved[0], &copy).unwrap();
        let restored = open(&new).unwrap();
        assert_eq!(restored.device_id, device);
        assert_eq!(restored.recovered_from, Some(copy));
        assert!(
            ProjectRepository::get(&SqliteRepo::new(&restored.store), project.id)
                .unwrap()
                .is_some()
        );
        assert!(old.join("teammanager.db").exists());
    }

    #[tokio::test]
    async fn restored_workgroup_stays_quarantined_across_next_restart() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let keys = MemoryKeyProvider::new();
        let secrets = Arc::new(tm_workgroup::MemoryGroupSecretStore::default());
        let available = std::net::UdpSocket::bind("[::1]:0").unwrap();
        let port = available.local_addr().unwrap().port();
        drop(available);
        let config = tm_workgroup::NetworkConfig {
            port,
            bind_ip: std::net::Ipv6Addr::LOCALHOST,
            advertised_ip: Some(std::net::Ipv6Addr::LOCALHOST),
            allow_loopback: true,
            ..Default::default()
        };
        let open = || {
            AppState::bootstrap_with_group_provider(&db, &keys, secrets.clone(), config.clone())
                .unwrap()
        };
        let state = open();
        state
            .workgroup
            .create("恢复隔离验收".into(), "管理员".into())
            .await
            .unwrap();
        state.shutdown().await.unwrap();
        drop(state);
        std::fs::write(&db, b"simulated corruption").unwrap();
        // 模拟刚恢复主库、尚未来得及隔离工作组时进程退出。
        assert!(
            tm_storage::backup::recover_if_corrupt(&db, &dir.path().join("backups"))
                .unwrap()
                .is_some()
        );
        let restored = open();
        assert!(restored.recovered_from.is_some());
        assert!(restored.workgroup.status().unwrap().quarantined);
        assert!(matches!(
            restored.workgroup.start().await,
            Err(tm_workgroup::WorkgroupError::Quarantined)
        ));
        drop(restored);
        let restarted = open();
        assert!(restarted.recovered_from.is_none());
        assert!(restarted.workgroup.status().unwrap().quarantined);
        assert!(matches!(
            restarted.workgroup.start().await,
            Err(tm_workgroup::WorkgroupError::Quarantined)
        ));
    }
}
