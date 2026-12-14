//! 数据库备份、完整性检查与损坏恢复。
//!
//! 仅在备份及恢复副本通过校验后发布。在任何已使用的目录中禁止静默重建空库。

use crate::{db::SqliteStore, error::map_storage_err, migrations};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::{NamedTempFile, TempPath};
use tm_core::{device::DeviceId, error::DomainError};

pub const MAX_BACKUPS: usize = 5;
const MIN_DB_FILE_SIZE: u64 = 512;
const RECOVERY_MARKER: &str = ".recovery";
const INITIALIZED_MARKER: &str = ".initialized";
const SQLITE_SIDECARS: &[&str] = &["-wal", "-shm", "-journal"];

fn io_error(action: &str, error: io::Error) -> DomainError {
    DomainError::Storage(format!("{action}：{error}"))
}

fn exists(path: &Path) -> Result<bool, DomainError> {
    path.try_exists()
        .map_err(|e| io_error("无法检查数据库文件", e))
}

fn file_size(path: &Path) -> Result<Option<u64>, DomainError> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(meta.len())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_error("无法读取数据库文件", e)),
    }
}

fn open_readonly(path: &Path) -> Result<Connection, rusqlite::Error> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn sqlite_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    )
}

fn integrity_problem(conn: &Connection) -> Result<Option<String>, DomainError> {
    match conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)) {
        Ok(result) if result == "ok" => Ok(None),
        Ok(result) => Ok(Some(result)),
        Err(e) if sqlite_corruption(&e) => Ok(Some(e.to_string())),
        Err(e) => Err(map_storage_err("完整性检查无法执行", e)),
    }
}

/// PRAGMA integrity_check 核对 SQLite 的页结构，应用仍需单独检查表结构。
pub fn check_integrity(conn: &Connection) -> Result<(), DomainError> {
    if let Some(error) = integrity_problem(conn)? {
        return Err(DomainError::Storage(format!(
            "数据库完整性检查失败：{error}"
        )));
    }
    Ok(())
}

fn validate_schema(conn: &Connection, version: i32) -> Result<(), DomainError> {
    if !(1..=migrations::LATEST_VERSION).contains(&version) {
        return Err(DomainError::Storage(format!(
            "无法识别团队工作台数据库或其版本不受支持（schema {version}）"
        )));
    }

    // 工作台的旧库没有 application_id，按各版迁移的表及列核对。
    for (introduced, query) in [
        (
            1,
            "SELECT device_id, display_name, member_id, trust_status, first_seen_at, last_seen_at, is_local FROM devices LIMIT 0",
        ),
        (
            1,
            "SELECT member_id, display_name, role, created_at, deleted_at FROM members LIMIT 0",
        ),
        (
            1,
            "SELECT project_id, name, description, owner_member_id, created_at, updated_at, deleted_at FROM projects LIMIT 0",
        ),
        (
            1,
            "SELECT task_id, project_id, title, description, status, priority, assignee_member_id, due_at, created_at, updated_at, deleted_at FROM tasks LIMIT 0",
        ),
        (
            1,
            "SELECT op_id, entity_type, entity_id, op_kind, payload_json, device_id, actor_seq, wall_clock_ms, crdt_heads_ref FROM sync_op_log LIMIT 0",
        ),
        (
            1,
            "SELECT peer_device_id, last_synced_at, last_heads FROM sync_state LIMIT 0",
        ),
        (
            1,
            "SELECT project_id, member_id, permission, granted_at FROM project_members LIMIT 0",
        ),
        (
            2,
            "SELECT singleton, group_id, revision, public_json FROM workgroup_state LIMIT 0",
        ),
        (2, "SELECT singleton, port FROM workgroup_network LIMIT 0"),
        (2, "SELECT singleton FROM workgroup_quarantine LIMIT 0"),
        (
            3,
            "SELECT id, revision, document_json FROM workspace_state LIMIT 0",
        ),
        (
            4,
            "SELECT group_id, revision, document_json FROM shared_workspace LIMIT 0",
        ),
        (
            5,
            "SELECT group_id, kind, data FROM collaboration_local LIMIT 0",
        ),
        (
            6,
            "SELECT group_id, operation_key, digest FROM workspace_operation_receipt LIMIT 0",
        ),
        (
            7,
            "SELECT revision FROM workspace_operation_receipt LIMIT 0",
        ),
    ] {
        if introduced <= version {
            conn.prepare(query)
                .map_err(|e| map_storage_err("团队工作台数据库表结构不完整", e))?;
        }
    }
    Ok(())
}

pub fn validate_file(path: &Path) -> Result<(), DomainError> {
    validated_connection(path).map(|_| ())
}

fn validated_connection(path: &Path) -> Result<Connection, DomainError> {
    if file_size(path)?.is_none_or(|size| size < MIN_DB_FILE_SIZE) {
        return Err(DomainError::Storage("数据库文件缺失或内容不完整".into()));
    }
    let conn = open_readonly(path).map_err(|e| map_storage_err("无法打开数据库", e))?;
    check_integrity(&conn)?;
    validate_schema(&conn, migrations::current_version(&conn)?)?;
    Ok(conn)
}

fn flush_file(path: &Path) -> Result<(), DomainError> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .and_then(|file| file.sync_all())
        .map_err(|e| io_error("无法写入数据库文件到磁盘", e))
}

fn flush_parent(path: &Path) -> Result<(), DomainError> {
    // Unix 单独刷新目录元数据，确保已持久化的文件名也能跨重启保留。
    #[cfg(unix)]
    File::open(parent(path))
        .and_then(|directory| directory.sync_all())
        .map_err(|e| io_error("无法写入数据库目录到磁盘", e))?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn write_marker(path: &Path, bytes: &[u8]) -> Result<(), DomainError> {
    let mut temporary =
        NamedTempFile::new_in(parent(path)).map_err(|e| io_error("创建数据库状态标记失败", e))?;
    temporary
        .write_all(bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|e| io_error("写入数据库状态标记失败", e))?;
    temporary
        .into_temp_path()
        .persist_noclobber(path)
        .map_err(|e| io_error("发布数据库状态标记失败", e.error))?;
    flush_parent(path)
}

fn close_standalone_snapshot(conn: Connection) -> Result<(), DomainError> {
    let mode: String = conn
        .query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))
        .map_err(|e| map_storage_err("无法生成独立的数据库副本", e))?;
    if mode != "delete" {
        return Err(DomainError::Storage("数据库副本仍依赖日志文件".into()));
    }
    conn.close()
        .map_err(|(_, e)| map_storage_err("关闭数据库暂存文件失败", e))
}

/// SQLite 在线备份写入同目录的暂存文件，经校验及刷盘以后发布。
pub fn backup(store: &SqliteStore, backup_dir: &Path) -> Result<PathBuf, DomainError> {
    fs::create_dir_all(backup_dir).map_err(|e| io_error("创建备份目录失败", e))?;
    let mut staged = tempfile::Builder::new()
        .prefix(".backup-")
        .tempfile_in(backup_dir)
        .map_err(|e| io_error("创建备份暂存文件失败", e))?
        .into_temp_path();
    {
        let mut dst =
            Connection::open(&staged).map_err(|e| map_storage_err("打开备份暂存文件失败", e))?;
        {
            let src = store.conn();
            let backup = rusqlite::backup::Backup::new(&src, &mut dst)
                .map_err(|e| map_storage_err("初始化备份失败", e))?;
            backup
                .run_to_completion(64, Duration::from_millis(50), None)
                .map_err(|e| map_storage_err("执行备份失败", e))?;
        }
        close_standalone_snapshot(dst)?;
    }
    validate_file(&staged)?;
    flush_file(&staged)?;

    let mut millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    loop {
        let target = backup_dir.join(format!("teammanager.{millis}.db"));
        match staged.persist_noclobber(&target) {
            Ok(()) => {
                flush_parent(&target)?;
                if let Err(error) = prune_backups(backup_dir) {
                    tracing::warn!(%error, "已发布新备份，清理旧备份失败");
                }
                return Ok(target);
            }
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                staged = e.path;
                millis += 1;
            }
            Err(e) => return Err(io_error("发布数据库备份失败", e.error)),
        }
    }
}

/// 按文件名中的时间戳列出备份，新→旧。兼容旧版及手工放入的备份。
pub fn list_backups(backup_dir: &Path) -> Result<Vec<PathBuf>, DomainError> {
    let entries = match fs::read_dir(backup_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_error("读取备份目录失败", e)),
    };
    let mut out = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| io_error("读取备份项失败", e))?.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("db") {
            out.push(path);
        }
    }
    out.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    Ok(out)
}

fn is_generated_backup(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("teammanager.")?.strip_suffix(".db"))
        .is_some_and(|stamp| !stamp.is_empty() && stamp.bytes().all(|b| b.is_ascii_digit()))
}

fn prune_backups(backup_dir: &Path) -> Result<(), DomainError> {
    let generated = list_backups(backup_dir)?
        .into_iter()
        .filter(|path| is_generated_backup(path));
    // 旧版可能发布了中断时的半成品。仅用可用的程序备份计入保留份数。
    let mut usable = 0;
    for path in generated {
        if require_standalone(&path)
            .and_then(|()| validate_file(&path))
            .is_ok()
        {
            usable += 1;
            if usable > MAX_BACKUPS {
                fs::remove_file(path).map_err(|e| io_error("删除过期数据库备份失败", e))?;
            }
        }
    }
    Ok(())
}

/// 至少一次成功初始化的持久证据，即使主库、备份或日志后来被删除，也不重新建空库。
pub fn mark_initialized(db_path: &Path) -> Result<(), DomainError> {
    let marker = sidecar(db_path, INITIALIZED_MARKER);
    if !exists(&marker)? {
        write_marker(&marker, b"1")?;
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct Recovery {
    /// 仅保存备份文件名，恢复只能从当前数据库的保留备份目录读取。
    backup: String,
    token: u128,
}

impl Recovery {
    fn load(db_path: &Path) -> Result<Option<Self>, DomainError> {
        let path = sidecar(db_path, RECOVERY_MARKER);
        let contents = match fs::read(path) {
            Ok(contents) => contents,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error("无法读取数据库恢复记录", e)),
        };
        let record: Self = serde_json::from_slice(&contents)
            .map_err(|e| DomainError::Storage(format!("数据库恢复记录无效：{e}")))?;
        let name = Path::new(&record.backup);
        if record.backup.contains([':', '/', '\\', '\0'])
            || name.file_name() != Some(name.as_os_str())
            || name.extension().and_then(|s| s.to_str()) != Some("db")
        {
            return Err(DomainError::Storage(
                "数据库恢复记录中的备份名称无效".into(),
            ));
        }
        Ok(Some(record))
    }

    fn new(db_path: &Path, candidate: &Path) -> Result<Self, DomainError> {
        let backup = candidate
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| DomainError::Storage("无法读取数据库备份名称".into()))?
            .to_string();
        let mut token = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        loop {
            let record = Self {
                backup: backup.clone(),
                token,
            };
            let quarantine = record.quarantine(db_path);
            if !exists(&record.stage(db_path))?
                && !exists(&quarantine)?
                && !has_sidecars(&quarantine, false)?
            {
                return Ok(record);
            }
            token += 1;
        }
    }

    fn stage(&self, db_path: &Path) -> PathBuf {
        sidecar(db_path, &format!(".restore.{}.tmp", self.token))
    }

    fn quarantine(&self, db_path: &Path) -> PathBuf {
        db_path.with_extension(format!("corrupt.{}.db", self.token))
    }

    fn save(&self, db_path: &Path) -> Result<(), DomainError> {
        let bytes = serde_json::to_vec(self)
            .map_err(|e| DomainError::Storage(format!("无法编码数据库恢复记录：{e}")))?;
        write_marker(&sidecar(db_path, RECOVERY_MARKER), &bytes)
    }
}

fn has_sidecars(path: &Path, meaningful_only: bool) -> Result<bool, DomainError> {
    for suffix in SQLITE_SIDECARS {
        let minimum = if !meaningful_only {
            0
        } else if *suffix == "-shm" {
            // SQLite 可为从未写入过事务的库分配 SHM。它是索引，不能单独证明有旧数据。
            continue;
        } else if *suffix == "-wal" {
            // 仅 32 字节的 WAL 头不包含事务页。
            33
        } else {
            1
        };
        if file_size(&sidecar(path, suffix))?.is_some_and(|size| size >= minimum) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn require_standalone(path: &Path) -> Result<(), DomainError> {
    if has_sidecars(path, true)? {
        return Err(DomainError::Storage("数据库备份仍有未合并的日志".into()));
    }
    Ok(())
}

/// 用于启动及安装目录预检。恢复记录、隔离文件和无效备份也表明库曾经存在。
pub fn has_previous_database(db_path: &Path, backup_dir: &Path) -> Result<bool, DomainError> {
    if exists(&sidecar(db_path, RECOVERY_MARKER))?
        || exists(&sidecar(db_path, INITIALIZED_MARKER))?
        || exists(&parent(db_path).join("last-backup-date"))?
        || has_sidecars(db_path, true)?
        || !list_backups(backup_dir)?.is_empty()
    {
        return Ok(true);
    }
    let Some(stem) = db_path.file_stem().and_then(|stem| stem.to_str()) else {
        return Ok(false);
    };
    let entries = match fs::read_dir(parent(db_path)) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(io_error("无法检查旧数据库隔离文件", e)),
    };
    let quarantine_prefix = format!("{stem}.corrupt.");
    let stage_prefix = format!(
        "{}.restore.",
        db_path.file_name().unwrap_or_default().to_string_lossy()
    );
    for entry in entries {
        let name = entry
            .map_err(|e| io_error("无法检查旧数据库隔离文件", e))?
            .file_name();
        if name.to_str().is_some_and(|name| {
            name.starts_with(&quarantine_prefix)
                || (name.starts_with(&stage_prefix) && name.ends_with(".tmp"))
        }) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn validate_recovery_file(
    path: &Path,
    expected_device: Option<DeviceId>,
) -> Result<(), DomainError> {
    let conn = validated_connection(path)?;
    let local = conn
        .query_row(
            "SELECT device_id FROM devices WHERE is_local=1 LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| map_storage_err("无法核对恢复数据库的设备身份", e))?;
    if expected_device.is_some() && local.is_none() {
        return Err(DomainError::Storage(
            "恢复数据库缺少与当前系统凭据对应的设备登记".into(),
        ));
    }
    if let Some(local) = local {
        let local = DeviceId::parse(&local)
            .map_err(|_| DomainError::Storage("恢复数据库中的本机设备身份无效".into()))?;
        if expected_device.is_some_and(|expected| expected != local) {
            return Err(DomainError::Storage(
                "恢复数据库的本机设备与当前系统凭据不一致".into(),
            ));
        }
    }
    Ok(())
}

fn stage_candidate(
    candidate: &Path,
    db_path: &Path,
    expected_device: Option<DeviceId>,
) -> Result<TempPath, DomainError> {
    require_standalone(candidate)?;
    let staged = tempfile::Builder::new()
        .prefix(".restore-")
        .tempfile_in(parent(db_path))
        .map_err(|e| io_error("创建数据库恢复暂存文件失败", e))?
        .into_temp_path();
    {
        let mut source = File::open(candidate).map_err(|e| io_error("无法读取数据库备份", e))?;
        let mut dest = File::create(&staged).map_err(|e| io_error("无法打开恢复暂存文件", e))?;
        io::copy(&mut source, &mut dest).map_err(|e| io_error("复制数据库备份失败", e))?;
    }
    // 兼容已经合并所有事务、但文件头仍声明 WAL 模式的旧备份。
    let copied =
        Connection::open(&staged).map_err(|e| map_storage_err("无法打开恢复暂存文件", e))?;
    close_standalone_snapshot(copied)?;
    validate_recovery_file(&staged, expected_device)?;
    flush_file(&staged)?;
    Ok(staged)
}

fn publish_stage(staged: TempPath, dest: &Path) -> Result<(), DomainError> {
    staged
        .persist_noclobber(dest)
        .map_err(|e| io_error("发布数据库恢复副本失败", e.error))?;
    flush_parent(dest)
}

fn quarantine_file(source: &Path, destination: &Path) -> Result<(), DomainError> {
    if !exists(source)? {
        return Ok(());
    }
    if exists(destination)? {
        return Err(DomainError::Storage(
            "数据库隔离位置已存在，已保留全部文件供排查。".into(),
        ));
    }
    fs::rename(source, destination).map_err(|e| io_error("隔离损坏数据库文件失败", e))?;
    flush_parent(destination)
}

fn resume_recovery(
    db_path: &Path,
    backup_dir: &Path,
    recovery: &Recovery,
    expected_device: Option<DeviceId>,
) -> Result<PathBuf, DomainError> {
    let candidate = backup_dir.join(&recovery.backup);
    let stage = recovery.stage(db_path);

    let stage_exists = exists(&stage)?;
    if !stage_exists && exists(db_path)? && validate_recovery_file(db_path, expected_device).is_ok()
    {
        // 暂存文件已原子移到主库，仍要等待应用隔离恢复的工作组权限。
        return Ok(candidate);
    }
    if !stage_exists {
        // 只在能再次生成完整暂存副本时继续；已经隔离的数据始终保留。
        publish_stage(
            stage_candidate(&candidate, db_path, expected_device)?,
            &stage,
        )?;
    } else if require_standalone(&stage)
        .and_then(|()| validate_recovery_file(&stage, expected_device))
        .is_err()
    {
        let repaired = stage_candidate(&candidate, db_path, expected_device)?;
        if has_sidecars(&stage, true)? {
            return Err(DomainError::Storage(
                "恢复暂存文件带有事务日志，已保留所有文件供排查。".into(),
            ));
        }
        repaired
            .persist(&stage)
            .map_err(|e| io_error("无法修复数据库恢复副本", e.error))?;
        flush_parent(&stage)?;
    }
    require_standalone(&stage)?;
    validate_recovery_file(&stage, expected_device)?;
    let quarantine = recovery.quarantine(db_path);
    quarantine_file(db_path, &quarantine)?;
    for suffix in SQLITE_SIDECARS {
        quarantine_file(&sidecar(db_path, suffix), &sidecar(&quarantine, suffix))?;
    }
    fs::rename(&stage, db_path).map_err(|e| io_error("启用恢复后的数据库失败", e))?;
    flush_parent(db_path)?;
    tracing::info!(from = %candidate.display(), "已从备份恢复数据库");
    Ok(candidate)
}

fn healthy_or_uninitialized(db_path: &Path) -> Result<Option<bool>, DomainError> {
    // None: 主文件缺失或已损坏；Some(false): 合法但尚未初始化的 SQLite。
    if file_size(db_path)?.is_none_or(|size| size < MIN_DB_FILE_SIZE) {
        return Ok(None);
    }
    let conn = match open_readonly(db_path) {
        Ok(conn) => conn,
        Err(e) if sqlite_corruption(&e) => return Ok(None),
        Err(e) => return Err(map_storage_err("无法读取数据库，已保留现有文件", e)),
    };
    if let Some(error) = integrity_problem(&conn)? {
        tracing::warn!(path = %db_path.display(), %error, "数据库未通过完整性检查");
        return Ok(None);
    }
    let version = migrations::current_version(&conn)?;
    if version == 0 {
        let user_objects: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')",
                [],
                |row| row.get(0),
            )
            .map_err(|e| map_storage_err("无法识别数据库表结构", e))?;
        if !user_objects {
            return Ok(Some(false));
        }
    }
    // 健康但无法识别的主库（包括新版本）不覆盖，交给用户确认来源。
    validate_schema(&conn, version)?;
    Ok(Some(true))
}

/// 启动时在独占锁保护下调用。恢复后必须在应用已隔离工作组权限时调用 finish_recovery。
pub fn recover_if_corrupt(
    db_path: &Path,
    backup_dir: &Path,
) -> Result<Option<PathBuf>, DomainError> {
    recover_database(db_path, backup_dir, false, None)
}

/// 已登记的安装位置禁止重新创建空库。恢复前用可用的系统设备凭据核对候选库。
pub fn recover_database(
    db_path: &Path,
    backup_dir: &Path,
    established: bool,
    expected_device: Option<DeviceId>,
) -> Result<Option<PathBuf>, DomainError> {
    if let Some(recovery) = Recovery::load(db_path)? {
        return resume_recovery(db_path, backup_dir, &recovery, expected_device).map(Some);
    }
    let health = healthy_or_uninitialized(db_path)?;
    if health == Some(true) {
        return Ok(None);
    }
    let file_is_empty_or_missing = file_size(db_path)?.unwrap_or(0) == 0;
    if (health == Some(false) || file_is_empty_or_missing)
        && !established
        && !has_previous_database(db_path, backup_dir)?
        && (!file_is_empty_or_missing || !has_sidecars(db_path, false)?)
    {
        return Ok(None);
    }
    for candidate in list_backups(backup_dir)? {
        match stage_candidate(&candidate, db_path, expected_device) {
            Ok(staged) => {
                let recovery = Recovery::new(db_path, &candidate)?;
                publish_stage(staged, &recovery.stage(db_path))?;
                recovery.save(db_path)?;
                return resume_recovery(db_path, backup_dir, &recovery, expected_device).map(Some);
            }
            Err(error) => {
                tracing::warn!(path = %candidate.display(), %error, "无法使用此数据库备份")
            }
        }
    }
    Err(DomainError::Storage(
        "数据库已损坏或缺失，且没有可用备份。已保留现有文件供排查，请勿继续写入。".into(),
    ))
}

/// 在应用持久保存恢复后的工作组隔离状态后确认恢复。之后的正常启动无需重复隔离。
pub fn finish_recovery(db_path: &Path) -> Result<(), DomainError> {
    let record = sidecar(db_path, RECOVERY_MARKER);
    fs::remove_file(&record).map_err(|e| io_error("清理数据库恢复记录失败", e))?;
    flush_parent(&record)
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tm_core::clock::FixedClock;
    use tm_core::repo::ProjectRepository;

    fn migrated_store(path: &Path) -> crate::db::SqliteStore {
        let s = crate::db::SqliteStore::open(path).unwrap();
        crate::migrations::migrate(&s).unwrap();
        s
    }

    #[test]
    fn healthy_db_passes_integrity_check() {
        let dir = tempfile::tempdir().unwrap();
        let store = migrated_store(&dir.path().join("t.db"));
        assert!(check_integrity(&store.conn()).is_ok());
    }

    #[test]
    fn corruption_is_detected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        {
            let _ = migrated_store(&path);
        }
        // 用垃圾覆盖文件头，模拟磁盘损坏
        std::fs::write(&path, b"this is definitely not a sqlite database file").unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        assert!(check_integrity(&conn).is_err());
    }

    #[test]
    fn backup_then_restore_recovers_data() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("t.db");
        let clock = FixedClock(1_000);

        let p = {
            let store = migrated_store(&db);
            let repo = crate::repo_impl::SqliteRepo::new(&store);
            let p = tm_core::project::Project::new("重要项目".into(), &clock).unwrap();
            repo.create(&p).unwrap();
            backup(&store, &dir.path().join("backups")).unwrap();
            p
        };

        // 模拟崩溃后数据库损坏
        std::fs::write(&db, b"garbage").unwrap();

        let recovered = recover_if_corrupt(&db, &dir.path().join("backups")).unwrap();
        assert!(recovered.is_some(), "应报告执行了恢复");

        let store = crate::db::SqliteStore::open(&db).unwrap();
        let repo = crate::repo_impl::SqliteRepo::new(&store);
        assert_eq!(
            repo.get(p.id).unwrap().map(|x| x.name),
            Some("重要项目".into())
        );
    }

    /// M1 回归测试：崩溃时仍有热 WAL，恢复**不得**把崩溃前的 WAL 重放到备份上。
    ///
    /// 构造说明（为什么这么做）：
    /// - 现有 `backup_then_restore_recovers_data` 先干净关闭 store 再损坏文件，
    ///   而干净关闭会 checkpoint 并删除 `-wal`，因此永远测不出「残留 WAL」这一路径。
    /// - 真实崩溃的定义就是 `-wal` 还在。SQLite 在关闭最后一个连接时会做一次
    ///   checkpoint 并删除 `-wal`（除非设了 PERSIST_WAL），所以本测试**保持 store 存活**，
    ///   避免任何干净关闭；然后在**另一个目录**里重建崩溃现场：把主库连同
    ///   它的 `-wal`/`-shm` 原样复制过去，只把主文件改成垃圾。
    ///   这样既有热 WAL，又不必真的杀掉进程。
    #[test]
    fn recovery_discards_stale_wal_from_crashed_run() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let clock = FixedClock(1_000);

        // store 存活到复制完成，确保 WAL 不被关闭时 checkpoint 掉。
        let store = migrated_store(&db);
        let repo = crate::repo_impl::SqliteRepo::new(&store);
        let baseline = tm_core::project::Project::new("基线项目".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &baseline).unwrap();
        backup(&store, &backups).unwrap();

        // 关键一步：先 checkpoint。否则自打开以来（含迁移）写过的每一页都还在 WAL 里，
        // WAL 足以完整重建整个库——那样即使主文件被毁，SQLite 也会用 WAL 把它“治好”，
        // recover_if_corrupt 根本不会触发（实测如此）。先 checkpoint 让 WAL 只覆盖
        // 备份之后的新增写入，主文件里其余页面才是“损坏且 WAL 修不好”的。
        store.checkpoint().unwrap();

        // 备份之后再写入若干行：这些只存在于 WAL，尚未 checkpoint 进主库。
        let mut extra_ids = Vec::new();
        for i in 0..8 {
            let p = tm_core::project::Project::new(format!("崩溃前新增 {i}"), &clock).unwrap();
            ProjectRepository::create(&repo, &p).unwrap();
            extra_ids.push(p.id);
        }

        // 前提断言：此刻 -wal 必须存在且非空，否则测试退化成「干净关闭」而失去意义。
        let wal = sidecar(&db, "-wal");
        assert!(
            std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0) > 0,
            "崩溃场景前提不成立：teammanager.db-wal 应存在且非空"
        );

        // 在第二目录重建崩溃现场：主库 + -wal/-shm 原样复制，仅损坏主文件。
        let crash = tempfile::tempdir().unwrap();
        let crash_db = crash.path().join("teammanager.db");
        std::fs::copy(&db, &crash_db).unwrap();
        for suffix in ["-wal", "-shm"] {
            let from = sidecar(&db, suffix);
            if from.exists() {
                std::fs::copy(&from, sidecar(&crash_db, suffix)).unwrap();
            }
        }
        let crash_wal = sidecar(&crash_db, "-wal");
        assert!(
            std::fs::metadata(&crash_wal).map(|m| m.len()).unwrap_or(0) > 0,
            "崩溃现场应带着非空的 -wal"
        );
        // 用等长垃圾覆盖主文件：保持页数不变，让 WAL 覆盖不到的页面确定性地损坏，
        // 从而 integrity_check 失败并触发恢复。短垃圾文件会被 SQLite 用 WAL 直接治好。
        let len = std::fs::metadata(&crash_db).unwrap().len() as usize;
        std::fs::write(&crash_db, vec![0xABu8; len]).unwrap();

        let recovered = recover_if_corrupt(&crash_db, &backups).unwrap();
        assert!(recovered.is_some(), "应报告执行了恢复");

        // 恢复后不得残留任何附属文件——它们就是损坏来源。
        assert!(
            !crash_wal.exists(),
            "恢复后残留的 -wal 会被重放到备份上，必须一并隔离"
        );

        let restored = crate::db::SqliteStore::open(&crash_db).unwrap();
        let restored_repo = crate::repo_impl::SqliteRepo::new(&restored);

        // 恢复结果必须恰好是备份时的基线行，且不含任何崩溃前的新增行。
        let mut names: Vec<String> = ProjectRepository::list_active(&restored_repo)
            .unwrap()
            .iter()
            .map(|p| p.name.clone())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["基线项目".to_string()],
            "恢复后的库必须恰好等于备份内容，不得混入崩溃前 WAL 里的行"
        );
        for id in &extra_ids {
            assert!(
                ProjectRepository::get(&restored_repo, *id)
                    .unwrap()
                    .is_none(),
                "崩溃前新增的项目不应出现在恢复后的库中"
            );
        }
        assert!(
            check_integrity(&restored.conn()).is_ok(),
            "恢复后的库应通过完整性检查"
        );
    }

    /// 主库被清零但 WAL 仍热时，0 字节文件能被 SQLite 当作「合法的空库」打开，
    /// 于是 `integrity_check` 返回 ok。旧的「只看完整性探测」判定会误报健康、
    /// 静默重建空库并丢弃磁盘上的备份。本测试断言：只要存在可用备份，就必须
    /// 走隔离 + 恢复。崩溃现场的构造方式与 M1 回归测试完全一致。
    #[test]
    fn zero_length_main_file_with_hot_wal_recovers_from_backup() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let clock = FixedClock(1_000);

        // 与 M1 相同：store 保持存活以避免干净关闭把 WAL checkpoint 掉。
        let store = migrated_store(&db);
        let repo = crate::repo_impl::SqliteRepo::new(&store);
        let baseline = tm_core::project::Project::new("基线项目".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &baseline).unwrap();
        backup(&store, &backups).unwrap();

        // 先 checkpoint，让 WAL 只覆盖备份之后的新增写入（否则 WAL 足以重建整库）。
        store.checkpoint().unwrap();

        // 备份之后再写入若干行：这些只存在于 WAL，尚未 checkpoint 进主库。
        let mut extra_ids = Vec::new();
        for i in 0..8 {
            let p = tm_core::project::Project::new(format!("崩溃前新增 {i}"), &clock).unwrap();
            ProjectRepository::create(&repo, &p).unwrap();
            extra_ids.push(p.id);
        }

        // 前提断言：此刻 -wal 必须存在且非空，否则测试退化成「干净关闭」而失去意义。
        let wal = sidecar(&db, "-wal");
        assert!(
            std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0) > 0,
            "崩溃场景前提不成立：teammanager.db-wal 应存在且非空"
        );

        // 在第二目录重建崩溃现场：主库 + -wal/-shm 原样复制，再把主库清零。
        let crash = tempfile::tempdir().unwrap();
        let crash_db = crash.path().join("teammanager.db");
        std::fs::copy(&db, &crash_db).unwrap();
        for suffix in ["-wal", "-shm"] {
            let from = sidecar(&db, suffix);
            if from.exists() {
                std::fs::copy(&from, sidecar(&crash_db, suffix)).unwrap();
            }
        }
        let crash_wal = sidecar(&crash_db, "-wal");
        std::fs::write(&crash_db, b"").unwrap();

        // 前提断言：主库确为 0 字节，而 -wal 仍非空——这正是被误判为健康的组合。
        assert_eq!(
            std::fs::metadata(&crash_db).unwrap().len(),
            0,
            "崩溃现场的主库应为 0 字节"
        );
        assert!(
            std::fs::metadata(&crash_wal).map(|m| m.len()).unwrap_or(0) > 0,
            "崩溃现场应带着非空的 -wal"
        );

        let recovered = recover_if_corrupt(&crash_db, &backups).unwrap();
        assert!(
            recovered.is_some(),
            "主库被清零且有可用备份时必须恢复，不得静默重建空库"
        );
        assert!(
            !crash_wal.exists(),
            "恢复后残留的 -wal 会被重放到备份上，必须一并隔离"
        );

        let restored = crate::db::SqliteStore::open(&crash_db).unwrap();
        let restored_repo = crate::repo_impl::SqliteRepo::new(&restored);

        // 恢复结果必须恰好是备份时的基线行，且不含任何只存在于 WAL 的新增行。
        let mut names: Vec<String> = ProjectRepository::list_active(&restored_repo)
            .unwrap()
            .iter()
            .map(|p| p.name.clone())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["基线项目".to_string()],
            "恢复后的库必须恰好等于备份内容，不得为空 schema，也不得混入 WAL 里的行"
        );
        for id in &extra_ids {
            assert!(
                ProjectRepository::get(&restored_repo, *id)
                    .unwrap()
                    .is_none(),
                "崩溃前新增的项目不应出现在恢复后的库中"
            );
        }
        assert!(
            check_integrity(&restored.conn()).is_ok(),
            "恢复后的库应通过完整性检查"
        );
    }

    /// 全新安装的良性状态：0 字节主库且完全没有备份。
    /// 必须返回 `Ok(None)`（交由 migrate 建表），绝不能报错让应用拒绝启动。
    #[test]
    fn zero_length_file_without_backups_is_treated_as_fresh_install() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        std::fs::write(&db, b"").unwrap();

        // 备份目录根本不存在，即「一份备份都没有」。
        let outcome = recover_if_corrupt(&db, &dir.path().join("backups")).unwrap();
        assert!(
            outcome.is_none(),
            "无备份的 0 字节库是尚未初始化，不得当作损坏而报错"
        );
    }

    /// 非零但低于最小页大小的文件（例如被截断的库头）在有可用备份时，
    /// 应与 0 字节文件同样按损坏处理并恢复。
    #[test]
    fn undersized_garbage_file_with_backup_recovers() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let clock = FixedClock(1_000);

        let p = {
            let store = migrated_store(&db);
            let repo = crate::repo_impl::SqliteRepo::new(&store);
            let p = tm_core::project::Project::new("重要项目".into(), &clock).unwrap();
            ProjectRepository::create(&repo, &p).unwrap();
            backup(&store, &backups).unwrap();
            p
        };

        std::fs::write(&db, [0xABu8; 100]).unwrap();
        assert!(
            std::fs::metadata(&db).unwrap().len() < MIN_DB_FILE_SIZE,
            "前提：文件应低于最小页大小"
        );

        let recovered = recover_if_corrupt(&db, &backups).unwrap();
        assert!(recovered.is_some(), "截断的库有可用备份时必须恢复");

        let store = crate::db::SqliteStore::open(&db).unwrap();
        let repo = crate::repo_impl::SqliteRepo::new(&store);
        assert_eq!(
            ProjectRepository::get(&repo, p.id).unwrap().map(|x| x.name),
            Some("重要项目".into())
        );
    }

    #[test]
    fn recovery_reports_none_when_db_is_healthy() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("t.db");
        let _ = migrated_store(&db);
        let outcome = recover_if_corrupt(&db, &dir.path().join("backups")).unwrap();
        assert!(outcome.is_none());
    }

    #[test]
    fn recovery_errors_when_no_backup_available() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("t.db");
        std::fs::write(&db, b"garbage").unwrap();
        // 无备份目录：必须明确报错，绝不静默重建空库
        assert!(recover_if_corrupt(&db, &dir.path().join("backups")).is_err());
    }

    #[test]
    fn backup_retention_keeps_newest_n() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("t.db");
        let store = migrated_store(&db);
        let bdir = dir.path().join("backups");
        for _ in 0..7 {
            // Windows 默认定时器粒度约 15ms，间隔太短会让文件名时间戳相同而互相覆盖
            std::thread::sleep(std::time::Duration::from_millis(20));
            backup(&store, &bdir).unwrap();
        }
        assert_eq!(list_backups(&bdir).unwrap().len(), MAX_BACKUPS);
    }

    #[test]
    fn invalid_snapshot_is_never_published_and_valid_backup_survives() {
        let dir = tempfile::tempdir().unwrap();
        let backups = dir.path().join("backups");
        let store = migrated_store(&dir.path().join("teammanager.db"));
        let retained = backup(&store, &backups).unwrap();
        let uninitialized = SqliteStore::open_in_memory().unwrap();
        assert!(backup(&uninitialized, &backups).is_err());
        assert_eq!(list_backups(&backups).unwrap(), [retained.clone()]);
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        validate_file(&retained).unwrap();
    }

    #[test]
    fn copies_old_checkpointed_wal_snapshot_without_carrying_over_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let source = backups.join("original.db");
        fs::create_dir(&backups).unwrap();
        drop(migrated_store(&source));
        assert!(require_standalone(&source).is_ok());
        assert_eq!(
            recover_if_corrupt(&db, &backups).unwrap(),
            Some(source.clone())
        );
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
        let restored = open_readonly(&db).unwrap();
        let mode: String = restored
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "delete");
    }

    #[test]
    fn missing_main_skips_empty_foreign_incomplete_and_wal_dependent_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let store = migrated_store(&db);
        let project = tm_core::project::Project::new("可靠备份".into(), &FixedClock(1)).unwrap();
        ProjectRepository::create(&crate::repo_impl::SqliteRepo::new(&store), &project).unwrap();
        let retained = backup(&store, &backups).unwrap();
        drop(store);

        File::create(backups.join("z-empty.db")).unwrap();
        let foreign = Connection::open(backups.join("y-foreign.db")).unwrap();
        foreign
            .execute_batch("CREATE TABLE foreign_data (name TEXT); PRAGMA user_version=6;")
            .unwrap();
        drop(foreign);
        let incomplete = backups.join("x-incomplete.db");
        fs::copy(&retained, &incomplete).unwrap();
        let damaged = Connection::open(incomplete).unwrap();
        damaged.execute("DROP TABLE workspace_state", []).unwrap();
        drop(damaged);
        let with_wal = backups.join("w-unmerged.db");
        fs::copy(&retained, &with_wal).unwrap();
        fs::write(sidecar(&with_wal, "-wal"), [0_u8; 128]).unwrap();
        fs::remove_file(&db).unwrap();

        assert_eq!(recover_if_corrupt(&db, &backups).unwrap(), Some(retained));
        let restored = SqliteStore::open(&db).unwrap();
        assert!(
            ProjectRepository::get(&crate::repo_impl::SqliteRepo::new(&restored), project.id)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn missing_or_empty_main_with_prior_use_cannot_initialize_a_new_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        assert_eq!(recover_if_corrupt(&db, &backups).unwrap(), None);
        assert!(recover_database(&db, &backups, true, None).is_err());
        mark_initialized(&db).unwrap();
        assert!(recover_if_corrupt(&db, &backups).is_err());
        assert!(!db.exists());
        fs::remove_file(sidecar(&db, INITIALIZED_MARKER)).unwrap();
        File::create(&db).unwrap();
        File::create(sidecar(&db, "-shm")).unwrap();
        assert!(recover_if_corrupt(&db, &backups).is_err());
        fs::remove_file(sidecar(&db, "-shm")).unwrap();
        File::create(db.with_extension("corrupt.1.db-wal")).unwrap();
        assert!(recover_if_corrupt(&db, &backups).is_err());
    }

    #[test]
    fn interrupted_quarantine_continues_and_reports_recovery_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let store = migrated_store(&db);
        let kept = backup(&store, &backups).unwrap();
        drop(store);
        fs::write(&db, b"damaged main").unwrap();
        for suffix in SQLITE_SIDECARS {
            fs::write(sidecar(&db, suffix), suffix.as_bytes()).unwrap();
        }
        let recovery = Recovery::new(&db, &kept).unwrap();
        let stage = recovery.stage(&db);
        publish_stage(stage_candidate(&kept, &db, None).unwrap(), &stage).unwrap();
        recovery.save(&db).unwrap();
        let quarantine = recovery.quarantine(&db);
        quarantine_file(&db, &quarantine).unwrap();
        quarantine_file(&sidecar(&db, "-wal"), &sidecar(&quarantine, "-wal")).unwrap();
        // Interruption after quarantining the main and WAL, with the stage missing on restart.
        fs::remove_file(&stage).unwrap();

        assert_eq!(
            recover_if_corrupt(&db, &backups).unwrap(),
            Some(kept.clone())
        );
        assert_eq!(fs::read(&quarantine).unwrap(), b"damaged main");
        for suffix in SQLITE_SIDECARS {
            assert_eq!(
                fs::read(sidecar(&quarantine, suffix)).unwrap(),
                suffix.as_bytes()
            );
            assert!(!sidecar(&db, suffix).exists());
        }
        assert_eq!(recover_if_corrupt(&db, &backups).unwrap(), Some(kept));
        finish_recovery(&db).unwrap();
        assert_eq!(recover_if_corrupt(&db, &backups).unwrap(), None);
    }

    #[test]
    fn healthy_main_from_a_newer_schema_is_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("teammanager.db");
        let backups = dir.path().join("backups");
        let store = migrated_store(&db);
        backup(&store, &backups).unwrap();
        let version = migrations::LATEST_VERSION + 1;
        store
            .conn()
            .pragma_update(None, "user_version", version)
            .unwrap();
        drop(store);
        assert!(recover_if_corrupt(&db, &backups).is_err());
        assert_eq!(
            migrations::current_version(&open_readonly(&db).unwrap()).unwrap(),
            version
        );
    }
}
