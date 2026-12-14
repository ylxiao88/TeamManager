use crate::db::SqliteStore;
use crate::error::map_storage_err;
use rusqlite::Connection;
use tm_core::error::DomainError;

pub struct Migration {
    pub version: i32,
    pub name: &'static str,
    pub sql: &'static str,
}

const RECEIPT_REVISION_MIGRATION: i32 = 7;

pub const MIGRATIONS: &[Migration] = &[
    // Workspace conversion leaves existing identity and business tables untouched.
    Migration {
        version: 1,
        name: "init",
        sql: include_str!("migrations/0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "workgroup",
        sql: include_str!("migrations/0002_workgroup.sql"),
    },
    Migration {
        version: 3,
        name: "workspace",
        sql: include_str!("migrations/0003_workspace.sql"),
    },
    Migration {
        version: 4,
        name: "shared_workspace",
        sql: include_str!("migrations/0004_shared_workspace.sql"),
    },
    Migration {
        version: 5,
        name: "collaboration_local",
        sql: "CREATE TABLE collaboration_local (group_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(group_id,kind));",
    },
    Migration {
        version: 6,
        name: "workspace_operation_receipts",
        sql: "CREATE TABLE workspace_operation_receipt (group_id TEXT NOT NULL, operation_key TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(group_id,operation_key)); CREATE INDEX workspace_operation_receipt_by_revision ON workspace_operation_receipt(group_id,revision);",
    },
    Migration {
        version: RECEIPT_REVISION_MIGRATION,
        name: "compat_workspace_receipt_revisions",
        sql: "CREATE INDEX IF NOT EXISTS workspace_operation_receipt_by_revision ON workspace_operation_receipt(group_id,revision);",
    },
];

pub const LATEST_VERSION: i32 = MIGRATIONS[MIGRATIONS.len() - 1].version;

pub fn current_version(conn: &Connection) -> Result<i32, DomainError> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| map_storage_err("读取 user_version 失败", e))
}

/// 在单个事务内应用一个迁移，并推进 user_version。
/// 任一句失败则整体回滚，user_version 保持原值。
pub fn apply_one(conn: &Connection, m: &Migration) -> Result<(), DomainError> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| map_storage_err("开启迁移事务失败", e))?;
    if m.version == RECEIPT_REVISION_MIGRATION {
        let has_revision = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workspace_operation_receipt') WHERE name='revision')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| map_storage_err("读取回执表结构失败", e))?;
        if !has_revision {
            // Older schema 6 databases recorded digests but did not record a matching revision.
            // Publish those receipts only with a snapshot at or beyond the current group revision.
            tx.execute_batch(
                "ALTER TABLE workspace_operation_receipt ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
                 UPDATE workspace_operation_receipt SET revision=COALESCE((
                     SELECT revision FROM shared_workspace
                     WHERE shared_workspace.group_id=workspace_operation_receipt.group_id
                 ), 9223372036854775807);",
            )
            .map_err(|e| map_storage_err("补齐历史回执版本失败", e))?;
        }
    }
    tx.execute_batch(m.sql)
        .map_err(|e| map_storage_err(&format!("迁移 {} 执行失败", m.name), e))?;
    tx.pragma_update(None, "user_version", m.version)
        .map_err(|e| map_storage_err("更新 user_version 失败", e))?;
    tx.commit()
        .map_err(|e| map_storage_err(&format!("提交迁移 {} 失败", m.name), e))?;
    Ok(())
}

/// 把数据库推进到最新版本。已是最新则不做任何事。
///
/// 若库的 schema 版本**高于**本程序支持的上限，说明它由更新版本的应用写入；
/// 此时必须报错而不是静默放过：旧二进制会按自己认识的列去查询，
/// 面对新增/改名的列会静默失败或读到错误数据。
pub fn migrate(store: &SqliteStore) -> Result<(), DomainError> {
    let conn = store.conn();
    let mut v = current_version(&conn)?;
    if v > LATEST_VERSION {
        return Err(DomainError::Storage(format!(
            "数据库由更新版本的应用写入（schema 版本 {v}，本程序仅支持到 {LATEST_VERSION}）。\
             请升级应用后再打开，不要用旧版本继续写入。"
        )));
    }
    for m in MIGRATIONS {
        if m.version > v {
            tracing::info!(version = m.version, name = m.name, "应用数据库迁移");
            apply_one(&conn, m)?;
            v = m.version;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::SqliteStore;

    #[test]
    fn migrate_from_empty_sets_user_version() {
        let store = SqliteStore::open_in_memory().unwrap();
        migrate(&store).unwrap();
        assert_eq!(current_version(&store.conn()).unwrap(), LATEST_VERSION);
    }

    #[test]
    fn migrate_is_idempotent() {
        let store = SqliteStore::open_in_memory().unwrap();
        migrate(&store).unwrap();
        migrate(&store).unwrap();
        migrate(&store).unwrap();
        assert_eq!(current_version(&store.conn()).unwrap(), LATEST_VERSION);
    }

    #[test]
    fn migration_preserves_both_schema_six_receipt_formats() {
        for existing_revision in [None, Some(3_i64)] {
            let store = SqliteStore::open_in_memory().unwrap();
            {
                let conn = store.conn();
                for migration in &MIGRATIONS[..5] {
                    apply_one(&conn, migration).unwrap();
                }
                conn.execute_batch(
                    "INSERT INTO shared_workspace(group_id,revision,document_json) VALUES('team',11,'{}');",
                )
                .unwrap();
                if let Some(revision) = existing_revision {
                    apply_one(&conn, &MIGRATIONS[5]).unwrap();
                    conn.execute(
                        "INSERT INTO workspace_operation_receipt VALUES('team','operation','digest',?1)",
                        [revision],
                    )
                    .unwrap();
                } else {
                    // This schema is present in previously shipped Windows test profiles.
                    conn.execute_batch(
                        "CREATE TABLE workspace_operation_receipt (
                            group_id TEXT NOT NULL, operation_key TEXT NOT NULL, digest TEXT NOT NULL,
                            PRIMARY KEY(group_id,operation_key)
                         );
                         INSERT INTO workspace_operation_receipt VALUES('team','operation','digest');
                         PRAGMA user_version=6;",
                    )
                    .unwrap();
                }
            }
            migrate(&store).unwrap();
            migrate(&store).unwrap();
            assert_eq!(current_version(&store.conn()).unwrap(), LATEST_VERSION);
            let expected_revision = existing_revision.unwrap_or(11) as u64;
            assert!(store.recent_workspace_operation_receipts("team",expected_revision-1).unwrap().1.is_empty());
            assert_eq!(
                store.recent_workspace_operation_receipts("team",expected_revision).unwrap().1,
                vec![("operation".into(),"digest".into())]
            );
        }
    }

    #[test]
    fn all_expected_tables_exist() {
        let store = SqliteStore::open_in_memory().unwrap();
        migrate(&store).unwrap();
        let conn = store.conn();
        for table in [
            "devices",
            "members",
            "projects",
            "tasks",
            "sync_op_log",
            "sync_state",
            "project_members",
        ] {
            let n: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "缺少表 {table}");
        }
    }

    #[test]
    fn migration_failure_rolls_back_entirely() {
        let store = SqliteStore::open_in_memory().unwrap();
        let conn = store.conn();
        let bad = Migration {
            version: 1,
            name: "bad",
            sql: "CREATE TABLE ok(id TEXT); CREATE TABLE ok(id TEXT);", // 第二句必失败
        };
        assert!(apply_one(&conn, &bad).is_err());
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='ok'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "迁移失败后必须完全回滚，不能残留半张表");
        assert_eq!(current_version(&conn).unwrap(), 0);
    }

    /// `apply_one` 依赖 `PRAGMA user_version` 参与事务：写版本与建表在同一事务内，
    /// 失败时版本一并回滚。此测试直接锁定该前提，防止未来 SQLite/rusqlite 破坏迁移原子性。
    #[test]
    fn user_version_participates_in_transaction() {
        let store = SqliteStore::open_in_memory().unwrap();
        let conn = store.conn();
        assert_eq!(current_version(&conn).unwrap(), 0);

        // 回滚：事务内写入非零版本后回滚，current_version 必须保持不变。
        let tx = conn.unchecked_transaction().unwrap();
        tx.pragma_update(None, "user_version", 5).unwrap();
        assert_eq!(current_version(&tx).unwrap(), 5);
        tx.rollback().unwrap();
        assert_eq!(
            current_version(&conn).unwrap(),
            0,
            "回滚后 user_version 应保持原值"
        );

        // 提交：再次写入后提交，版本必须持久化。
        let tx = conn.unchecked_transaction().unwrap();
        tx.pragma_update(None, "user_version", 7).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            current_version(&conn).unwrap(),
            7,
            "提交后 user_version 应持久化"
        );
    }

    /// 旧二进制打开新版本写入的库时必须明确报错，而不是静默继续。
    #[test]
    fn migrate_refuses_schema_from_newer_version() {
        let store = SqliteStore::open_in_memory().unwrap();
        {
            let conn = store.conn();
            conn.pragma_update(None, "user_version", LATEST_VERSION + 1)
                .unwrap();
        }
        let err = migrate(&store).unwrap_err();
        match err {
            DomainError::Storage(msg) => {
                assert!(
                    msg.contains("更新版本"),
                    "错误消息应说明库来自更新版本：{msg}"
                );
            }
            other => panic!("应返回 Storage 错误，实际为 {other:?}"),
        }
        // 且不得擅自把版本改回 LATEST_VERSION
        assert_eq!(
            current_version(&store.conn()).unwrap(),
            LATEST_VERSION + 1,
            "拒绝降级时不得改写 user_version"
        );
    }
}
