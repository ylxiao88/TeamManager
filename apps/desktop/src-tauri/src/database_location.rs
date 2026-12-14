use fs2::FileExt;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};
use tm_storage::{backup, db::SqliteStore};

const RELOCATION: &str = "database-in-install-directory";

#[derive(Debug, PartialEq, Eq)]
pub enum Preparation {
    Installed,
    UserData,
}

pub fn registered_install_root() -> Result<Option<PathBuf>, String> {
    #[cfg(windows)]
    {
        use winreg::{
            RegKey,
            enums::{HKEY_CURRENT_USER, KEY_READ},
        };
        let key = match RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(r"Software\team\TeamManager", KEY_READ)
        {
            Ok(key) => key,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("无法读取安装目录：{e}")),
        };
        let installed: String = key
            .get_value("")
            .map_err(|e| format!("无法读取安装目录：{e}"))?;
        Ok(Some(installed.into()))
    }
    #[cfg(not(windows))]
    Ok(None)
}

pub fn data_directory(legacy: &Path) -> Result<PathBuf, String> {
    // Only a deliberately built preview may open the active installation.
    // Never adopt an unregistered or missing database from another directory.
    if cfg!(feature = "installed-preview") {
        let root = registered_install_root()?.ok_or("没有已登记的安装目录")?;
        let data = root.join("data");
        if !installation_is_active(legacy)? || !root.is_absolute()
            || !root.join("tm-desktop.exe").is_file()
            || !data.join("teammanager.db").is_file()
        {
            return Err("正式数据库未就绪，已取消测试版启动".into());
        }
        return Ok(data);
    }
    if let Some(installed) = registered_install_root()? {
        let running = std::env::current_exe()
            .and_then(fs::canonicalize)
            .map_err(|e| e.to_string())?;
        if fs::canonicalize(installed.join("tm-desktop.exe"))
            .ok()
            .as_ref()
            == Some(&running)
        {
            return Ok(running.parent().ok_or("无法读取安装目录")?.join("data"));
        }
    }
    Ok(legacy.into())
}

pub fn lock_legacy(dir: &Path) -> Result<File, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("teammanager.lock"))
        .map_err(|e| e.to_string())?;
    file.try_lock_exclusive()
        .map_err(|_| "工作台已在运行，请先关闭另一个实例".to_string())?;
    Ok(file)
}

const LAST_DATA_DIR: &str = "last-installed-data-dir";

// Diagnostic hint only. Never open a database using an unverified path.
pub(crate) fn remember_install_dir(legacy: &Path, directory: &Path) {
    let Some(path) = directory.to_str() else { return };
    let hint = legacy.join(LAST_DATA_DIR);
    if fs::read_to_string(&hint).as_deref().ok() == Some(path) {
        return;
    }
    let save = || -> std::io::Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(legacy)?;
        file.write_all(path.as_bytes())?;
        file.persist(hint)?;
        Ok(())
    };
    if save().is_err() {
        tracing::warn!(event = "database_location_hint_unavailable");
    }
}

fn missing_database(legacy: &Path, directory: &Path) -> String {
    let previous = fs::read_to_string(legacy.join(LAST_DATA_DIR))
        .ok()
        .filter(|s| !s.chars().any(char::is_control))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p != directory)
        .map(|p| format!("\n上次成功打开的目录：{}", p.display()))
        .unwrap_or_default();
    format!(
        "安装目录下的数据库已缺失，未创建空库。\n当前数据库：{}{previous}\n\n\
         若更换过安装位置，请先检查原安装目录并备份整个 data 文件夹。\n\
         如有本机生成的独立 .db 备份，请将备份副本放入以下文件夹（不存在时可新建），再重启以校验恢复：\n{}\n\
         没有备份时请联系管理员。请勿删除迁移标记或覆盖原库。",
        directory.join("teammanager.db").display(),
        directory.join("backups").display()
    )
}

pub fn prepare(legacy: &Path, install_data: &Path) -> Result<Preparation, String> {
    prepare_with_stage(legacy, install_data, |directory| {
        fs::create_dir_all(directory)?;
        drop(tempfile::NamedTempFile::new_in(directory)?);
        tempfile::tempdir_in(directory)
    })
}

fn prepare_with_stage(
    legacy: &Path,
    install_data: &Path,
    staging: impl FnOnce(&Path) -> std::io::Result<tempfile::TempDir>,
) -> Result<Preparation, String> {
    let destination = install_data.join("teammanager.db");
    let marker = relocation_state(legacy)?;
    if destination.try_exists().map_err(|e| e.to_string())? {
        return if marker.is_some() {
            Ok(Preparation::Installed)
        } else {
            Err("安装目录已存在未登记的数据库，请先确认该副本的来源。".into())
        };
    }
    if database_evidence(install_data)? {
        if marker.is_some() {
            // 迁移标记确认这是安装实例的数据。启动恢复会持锁校验备份并续做隔离。
            return Ok(Preparation::Installed);
        }
        return Err("安装目录已有数据库日志或备份，但缺少主库，请检查安装目录中的数据。".into());
    }
    if marker.as_deref() == Some("active") {
        return Err(missing_database(legacy, install_data));
    }
    let source = legacy.join("teammanager.db");
    let source_exists = source.try_exists().map_err(|e| e.to_string())?;
    if !source_exists && database_evidence(legacy)? {
        return Err("用户数据目录缺少数据库，但仍有日志或备份。请先恢复旧数据库。".into());
    }
    if source_exists && fs::metadata(&source).map_err(|e| e.to_string())?.len() < 512 {
        return Err("旧数据库不完整，请先恢复旧数据库或其备份。".into());
    }
    let stage = match staging(install_data) {
        Ok(stage) => stage,
        Err(error)
            if error.kind() == std::io::ErrorKind::PermissionDenied
                && marker.is_none()
                && !database_evidence(install_data)? =>
        {
            return Ok(Preparation::UserData);
        }
        Err(error) => return Err(format!("安装目录不可写：{error}")),
    };
    if source_exists {
        if backup::validate_file(&source).is_err() {
            return Err(
                "旧数据库不完整，未迁移。请先恢复旧数据库或其备份，再启动已安装的新版。".into(),
            );
        }
        let store = SqliteStore::open_workspace_readonly(&source).map_err(|e| e.to_string())?;
        let copy = backup::backup(&store, stage.path()).map_err(|e| e.to_string())?;
        backup::validate_file(&copy).map_err(|e| e.to_string())?;
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(&copy)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())?;
        write_marker(legacy, "moving")?;
        fs::rename(copy, destination).map_err(|e| format!("数据库迁移失败：{e}"))?;
    } else {
        write_marker(legacy, "moving")?;
    }
    Ok(Preparation::Installed)
}

fn database_evidence(directory: &Path) -> Result<bool, String> {
    for name in [
        "teammanager.db",
        "teammanager.db-wal",
        "teammanager.db-shm",
        "teammanager.db-journal",
    ] {
        if directory
            .join(name)
            .try_exists()
            .map_err(|error| error.to_string())?
        {
            return Ok(true);
        }
    }
    backup::has_previous_database(
        &directory.join("teammanager.db"),
        &directory.join("backups"),
    )
    .map_err(|e| e.to_string())
}

fn relocation_state(legacy: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(legacy.join(RELOCATION)) {
        Ok(value) if matches!(value.as_str(), "moving" | "active") => Ok(Some(value)),
        Ok(_) => Err("数据库迁移状态无效，请检查旧库和安装目录下的数据库。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub fn installation_is_active(legacy: &Path) -> Result<bool, String> {
    Ok(relocation_state(legacy)?.as_deref() == Some("active"))
}

pub fn existing_directory(legacy: &Path) -> Result<PathBuf, String> {
    let installed = data_directory(legacy)?;
    match fs::read_to_string(legacy.join(RELOCATION)) {
        Ok(marker)
            if marker == "active"
                && installed != legacy
                && installed.join("teammanager.db").is_file() =>
        {
            Ok(installed)
        }
        Ok(_) => Err("数据库迁移尚未完成或目标库缺失，请先打开已安装的工作台确认数据状态。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if installed != legacy && database_evidence(&installed)? {
                return Err("安装目录已有未登记的数据库，请先打开工作台确认数据状态。".into());
            }
            Ok(legacy.into())
        }
        Err(error) => Err(error.to_string()),
    }
}

pub fn require_current_legacy(legacy: &Path) -> Result<(), String> {
    if legacy
        .join(RELOCATION)
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("数据库已迁移到安装目录，请打开已安装的程序。".into());
    }
    Ok(())
}

pub fn record(legacy: &Path) -> Result<(), String> {
    if fs::read_to_string(legacy.join(RELOCATION)).ok().as_deref() == Some("active") {
        return Ok(());
    }
    write_marker(legacy, "active")
}

fn write_marker(legacy: &Path, value: &str) -> Result<(), String> {
    let mut marker = tempfile::NamedTempFile::new_in(legacy).map_err(|e| e.to_string())?;
    marker
        .write_all(value.as_bytes())
        .and_then(|_| marker.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    marker
        .persist(legacy.join(RELOCATION))
        .map(|_| ())
        .map_err(|e| format!("无法保存数据库迁移状态：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn denied(_: &Path) -> std::io::Result<tempfile::TempDir> {
        Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
    }

    #[test]
    fn missing_install_guides_recovery_without_adopting_another_database() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("legacy");
        let old = root.path().join("old/data");
        let new = root.path().join("new/data");
        let _guard = lock_legacy(&legacy).unwrap();
        record(&legacy).unwrap();
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("teammanager.db"), b"untouched").unwrap();
        let initial = prepare(&legacy, &new).unwrap_err();
        assert!(initial.contains(&new.join("backups").display().to_string()));
        remember_install_dir(&legacy, &old);
        let message = prepare(&legacy, &new).unwrap_err();
        assert!(message.contains(&old.display().to_string()));
        assert!(message.contains(&new.join("teammanager.db").display().to_string()));
        assert!(installation_is_active(&legacy).unwrap());
        assert!(!new.exists());
        assert_eq!(fs::read(old.join("teammanager.db")).unwrap(), b"untouched");
    }

    #[test]
    fn permission_denied_before_migration_preserves_user_database() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("install-data");
        let _guard = lock_legacy(&legacy).unwrap();
        let store = SqliteStore::open(&legacy.join("teammanager.db")).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        store
            .collaboration_local_put("test", "outbox", "pending")
            .unwrap();
        assert_eq!(
            prepare_with_stage(&legacy, &installed, denied).unwrap(),
            Preparation::UserData
        );
        assert!(!installed.exists());
        assert!(require_current_legacy(&legacy).is_ok());
        assert_eq!(
            store
                .collaboration_local_get("test", "outbox")
                .unwrap()
                .as_deref(),
            Some("pending")
        );
        assert_eq!(
            prepare(&legacy, &installed).unwrap(),
            Preparation::Installed
        );
        let copy = SqliteStore::open(&installed.join("teammanager.db")).unwrap();
        assert_eq!(
            copy.collaboration_local_get("test", "outbox")
                .unwrap()
                .as_deref(),
            Some("pending")
        );
    }

    #[test]
    fn never_falls_back_after_migration_started_or_when_sqlite_artifacts_exist() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("install-data");
        let _guard = lock_legacy(&legacy).unwrap();
        fs::create_dir_all(&installed).unwrap();
        let wal = installed.join("teammanager.db-wal");
        File::create(&wal).unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
        fs::remove_file(wal).unwrap();
        write_marker(&legacy, "moving").unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
        record(&legacy).unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
    }

    #[test]
    fn missing_legacy_primary_with_remaining_data_does_not_initialize_empty_database() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("installed");
        let _guard = lock_legacy(&legacy).unwrap();
        let sidecar = legacy.join("teammanager.db-wal");
        File::create(&sidecar).unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
        fs::remove_file(sidecar).unwrap();
        fs::create_dir_all(legacy.join("backups")).unwrap();
        File::create(legacy.join("backups/backup.db")).unwrap();
        assert!(prepare(&legacy, &installed).is_err());
        assert!(!installed.exists());
        assert!(require_current_legacy(&legacy).is_ok());
    }

    #[test]
    fn surviving_install_backups_and_zero_length_legacy_source_block_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("installed");
        let _guard = lock_legacy(&legacy).unwrap();
        fs::create_dir_all(installed.join("backups")).unwrap();
        let retained = installed.join("backups/retained.db");
        File::create(&retained).unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
        fs::remove_file(retained).unwrap();
        File::create(legacy.join("teammanager.db")).unwrap();
        File::create(legacy.join("teammanager.db-wal")).unwrap();
        assert!(prepare_with_stage(&legacy, &installed, denied).is_err());
        assert!(require_current_legacy(&legacy).is_ok());
    }

    #[test]
    fn copies_latest_sqlite_snapshot_and_keeps_source() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("installed").join("data");
        let _guard = lock_legacy(&legacy).unwrap();
        let store = SqliteStore::open(&legacy.join("teammanager.db")).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        store
            .collaboration_local_put("group", "test", "pending")
            .unwrap();
        prepare(&legacy, &installed).unwrap();
        assert!(require_current_legacy(&legacy).is_err());
        record(&legacy).unwrap();
        let dest = SqliteStore::open(&installed.join("teammanager.db")).unwrap();
        assert_eq!(
            dest.collaboration_local_get("group", "test")
                .unwrap()
                .as_deref(),
            Some("pending")
        );
        dest.collaboration_local_put("group", "test", "newer")
            .unwrap();
        assert!(require_current_legacy(&legacy).is_err());
        assert_eq!(
            store
                .collaboration_local_get("group", "test")
                .unwrap()
                .as_deref(),
            Some("pending")
        );
        prepare(&legacy, &installed).unwrap();
        assert_eq!(
            dest.collaboration_local_get("group", "test")
                .unwrap()
                .as_deref(),
            Some("newer")
        );
    }

    #[test]
    fn rejects_empty_source_or_missing_previously_relocated_database() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("legacy");
        let installed = dir.path().join("data");
        let _guard = lock_legacy(&legacy).unwrap();
        File::create(legacy.join("teammanager.db")).unwrap();
        assert!(prepare(&legacy, &installed).is_err());
        assert!(!installed.join("teammanager.db").exists());
        record(&legacy).unwrap();
        assert!(prepare(&legacy, &installed).is_err());
    }
}
