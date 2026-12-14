//! Explicit local import, without starting a web server, resetting an identity, or using cloud credentials.
use crate::commands::workspace::{ImportSource, import, preview};
use fs2::FileExt;
use serde_json::{Value, json};
use std::{fs::OpenOptions, path::PathBuf};
use tm_storage::db::SqliteStore;

pub fn run_if_requested() -> Option<Result<Value, String>> {
    let args: Vec<String> = std::env::args().collect();
    let position = args.iter().position(|a| a == "--workspace-import")?;
    Some((|| {
        let input = PathBuf::from(args.get(position + 1).ok_or("缺少导入文件")?);
        if !input.is_absolute() || !input.is_file() {
            return Err("导入文件必须为已存在的绝对路径".into());
        }
        if std::fs::metadata(&input).map_err(|e| e.to_string())?.len() > 2_500_000 {
            return Err("导入文件过大，未修改数据".into());
        }
        let source: ImportSource =
            serde_json::from_slice(&std::fs::read(input).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let production = dirs::data_local_dir()
            .ok_or("无法定位本机数据目录")?
            .join("TeamManager");
        let database_override = args.iter().position(|a| a == "--database");
        let directory = if let Some(index) = database_override {
            #[cfg(not(feature = "acceptance"))]
            {
                let _ = index;
                return Err("正式版本不允许重定向导入数据库".into());
            }
            #[cfg(feature = "acceptance")]
            {
                let path = PathBuf::from(args.get(index + 1).ok_or("缺少验收数据库路径")?);
                if path.file_name().and_then(|x| x.to_str()) != Some("teammanager.db") {
                    return Err("验收数据库文件名必须为teammanager.db".into());
                }
                let app_data = production.with_file_name("com.team.manager");
                let installed = crate::database_location::registered_install_root()?;
                let mut protected = vec![production.as_path(), app_data.as_path()];
                protected.extend(installed.as_deref());
                crate::acceptance_directory(path.parent().ok_or("验收路径无效")?, &protected)
                    .map_err(|e| e.to_string())?
            }
        } else {
            crate::database_location::existing_directory(&production)?
        };
        let db = directory.join("teammanager.db");
        if !db.is_file() {
            return Err("请先启动一次桌面程序创建本机数据库，再导入".into());
        }
        let readonly = SqliteStore::open_workspace_readonly(&db).map_err(|e| e.to_string())?;
        if readonly.user_version().map_err(|e| e.to_string())?
            > tm_storage::migrations::LATEST_VERSION
        {
            return Err("数据库版本较新，请升级后再导入".into());
        }
        let plan = preview(&readonly, &source).map_err(|e| e.to_string())?;
        drop(readonly);
        if args.iter().any(|a| a == "--dry-run") {
            return Ok(json!({"dryRun":true,"databasePath":db,"report":plan}));
        }
        let _legacy_lock = if database_override.is_none() && directory != production {
            Some(crate::database_location::lock_legacy(&production)?)
        } else {
            None
        };
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("teammanager.lock"))
            .map_err(|e| e.to_string())?;
        lock.try_lock_exclusive()
            .map_err(|_| "桌面程序正在运行，请先正常关闭后再导入".to_string())?;
        if database_override.is_none()
            && directory != crate::database_location::existing_directory(&production)?
        {
            return Err("数据库位置已变化，请重新运行导入。".into());
        }
        let store = SqliteStore::open(&db).map_err(|e| e.to_string())?;
        let backups = directory.join("backups");
        std::fs::create_dir_all(&backups).map_err(|e| e.to_string())?;
        let before = if store.user_version().map_err(|e| e.to_string())?
            < tm_storage::migrations::LATEST_VERSION
        {
            Some(
                tm_storage::backup::backup(&store, &backups.join("workspace-upgrade-v2"))
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };
        tm_storage::migrations::migrate(&store).map_err(|e| e.to_string())?;
        let legacy = store
            .workspace_legacy_snapshot()
            .map_err(|e| e.to_string())?;
        let current = store.workspace_read().map_err(|e| e.to_string())?;
        let expected=crate::workspace_engine::evaluate(json!({"kind":"import","data":current.document.data,"source":source.data,"activities":source.activities,"knownIds":current.document.imports.get(&source.source_id).cloned().unwrap_or_default()})).map_err(|e|e.to_string())?["data"].clone();
        let report = import(
            &store,
            &backups,
            plan.desktop_revision_before,
            &source,
            false,
        )
        .map_err(|e| e.to_string())?;
        store.checkpoint().map_err(|e| e.to_string())?;
        if store
            .workspace_legacy_snapshot()
            .map_err(|e| e.to_string())?
            != legacy
        {
            return Err("旧资料核对失败，已保留备份，请检查后继续".into());
        }
        drop(store);
        let persisted = SqliteStore::open_workspace_readonly(&db)
            .map_err(|e| e.to_string())?
            .workspace_read()
            .map_err(|e| e.to_string())?;
        if persisted.document.data != expected {
            return Err("导入后逐字段回读不一致，请检查已保留的备份".into());
        }
        Ok(
            json!({"dryRun":false,"databasePath":db,"preMigrationBackup":before,"legacyRecordsPreserved":true,"dataReadbackVerified":true,"report":report}),
        )
    })())
}
