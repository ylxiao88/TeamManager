use crate::error::map_storage_err;
use rusqlite::Connection;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use tm_core::error::DomainError;

/// SQLite 连接持有者。单进程独占，避免多进程 SQLITE_BUSY。
/// UI 永远拿不到这个类型——它只在本 crate 与 `tm-app` 之间传递。
///
/// 连接放在 `Mutex` 里：`rusqlite::Connection` 实现 `Send` 但不实现 `Sync`
/// （内部含 `RefCell`），而 `tm-core` 的仓储 trait 约束实现类型必须 `Send + Sync`。
/// 单连接 + 互斥锁即可满足该约束，且本进程只有一个连接，不构成连接池。
pub struct SqliteStore {
    conn: Mutex<Connection>,
}

impl SqliteStore {
    pub(crate) fn from_workspace_connection(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
        }
    }
    pub fn open(path: &Path) -> Result<Self, DomainError> {
        let conn = Connection::open(path).map_err(|e| map_storage_err("打开数据库失败", e))?;
        Self::configure(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn open_in_memory() -> Result<Self, DomainError> {
        let conn =
            Connection::open_in_memory().map_err(|e| map_storage_err("创建内存数据库失败", e))?;
        // 内存库无法使用 WAL，configure 内部会容错
        Self::configure(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn configure(conn: &Connection) -> Result<(), DomainError> {
        // WAL 让读写不互相阻塞；synchronous=FULL 保证进程崩溃后不丢已提交事务。
        // 用 query_row 执行 `PRAGMA journal_mode = WAL` 可读回其回显的模式，
        // 从而断言库确实进入了 WAL，而不是假定 PRAGMA 一定生效；
        // 内存库无法使用 WAL，会回退到 memory，故一并容忍。
        let journal: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))
            .map_err(|e| map_storage_err("设置 journal_mode 失败", e))?;
        if journal != "wal" && journal != "memory" {
            return Err(DomainError::Storage(format!(
                "journal_mode 未生效，实际为 {journal}"
            )));
        }
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(|e| map_storage_err("设置 synchronous 失败", e))?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| map_storage_err("启用外键失败", e))?;
        conn.busy_timeout(std::time::Duration::from_millis(5000))
            .map_err(|e| map_storage_err("设置 busy_timeout 失败", e))?;
        Ok(())
    }

    /// 加锁访问底层连接，仅供 crate 内部使用。仓储与操作日志共用同一把锁，
    /// 保证单连接的串行使用。
    ///
    /// **不变量：锁不可重入。** `std::sync::Mutex` 不是可重入锁，同一线程
    /// 第二次 `lock()`（或 `conn_mutex()` 上的 `lock()`）会**永久阻塞**，
    /// 而非 panic。因此持有本方法返回的 guard 期间，绝不能再调用任何
    /// tm-storage 的公开方法——`checkpoint`、`user_version`、`SqliteRepo`
    /// 的任何方法、`OpLog` 的任何方法都会再次加锁（`checkpoint` 尤其隐蔽：
    /// 它内部就调用 `conn()`）。
    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 供仓储实现持有互斥锁本身：`&Mutex<Connection>` 是 `Send + Sync`，可满足仓储 trait 约束。
    pub(crate) fn conn_mutex(&self) -> &Mutex<Connection> {
        &self.conn
    }

    /// 读取当前 schema 版本。不向调用方暴露连接或锁，
    /// 因为锁不可重入：持有它再调用任何 tm-storage 方法都会死锁。
    pub fn user_version(&self) -> Result<i32, DomainError> {
        let conn = self.conn();
        crate::migrations::current_version(&conn)
    }

    /// 干净退出时调用：把 WAL 内容合并回主库并截断。
    pub fn checkpoint(&self) -> Result<(), DomainError> {
        // SQLite may return SQLITE_OK with busy=1 instead of an error.
        let busy: i64 = self
            .conn()
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .map_err(|e| map_storage_err("checkpoint 失败", e))?;
        if busy != 0 {
            return Err(DomainError::Busy);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_reports_busy_until_an_external_reader_releases_its_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("busy.db");
        let store = SqliteStore::open(&db).unwrap();
        store
            .conn()
            .busy_timeout(std::time::Duration::from_millis(20))
            .unwrap();
        store
            .conn()
            .execute_batch("CREATE TABLE t(x); INSERT INTO t VALUES(1);")
            .unwrap();
        let reader = Connection::open(&db).unwrap();
        reader.execute_batch("BEGIN; SELECT * FROM t;").unwrap();
        store.conn().execute("INSERT INTO t VALUES(2)", []).unwrap();
        assert_eq!(store.checkpoint(), Err(DomainError::Busy));
        reader.execute_batch("COMMIT").unwrap();
        store.checkpoint().unwrap();
    }

    #[test]
    fn opens_in_memory_db_with_expected_pragmas() {
        let store = SqliteStore::open_in_memory().unwrap();
        let conn = store.conn();
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        // 内存库不支持 WAL，会回退到 memory；文件库才断言 wal
        assert!(journal == "memory" || journal == "wal");

        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk, 1);
    }

    #[test]
    fn file_db_uses_wal_and_full_sync() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let store = SqliteStore::open(&path).unwrap();
        let conn = store.conn();
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(journal, "wal");
        let sync: i64 = conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync, 2, "synchronous 应为 FULL(2)");
        let bt: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .unwrap();
        assert_eq!(bt, 5000);
    }

    #[test]
    fn checkpoint_truncates_wal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("teammanager.db");
        let store = SqliteStore::open(&path).unwrap();
        crate::migrations::migrate(&store).unwrap();

        // 直接写入足够多的行，确保 WAL 累积了非空内容。
        {
            let conn = store.conn();
            for i in 0..256 {
                conn.execute(
                    "INSERT INTO sync_op_log \
                     (entity_type, entity_id, op_kind, payload_json, device_id, actor_seq, wall_clock_ms) \
                     VALUES ('task', ?1, 'create', ?2, 'dev-1', ?3, 0)",
                    rusqlite::params![format!("task-{i}"), "{\"k\":\"v\"}".repeat(64), i as i64],
                )
                .unwrap();
            }
        }

        let wal = dir.path().join("teammanager.db-wal");
        let before = std::fs::metadata(&wal).unwrap().len();
        assert!(before > 0, "checkpoint 前 WAL 应非空");

        store.checkpoint().unwrap();

        // 关键断言：连接仍打开时就检查 WAL 已被截断。
        // 若改为「先 drop(store) 再断言」，最后一个连接关闭本身就会截断/删除 WAL，
        // 从而无论 checkpoint() 是否真正执行测试都会通过（no-op 也测不出来）。
        // TRUNCATE 模式会在 checkpoint 后立即把 WAL 置为 0 字节；即便句柄仍打开，
        // Windows 上对 SQLite 以共享方式打开的文件做 metadata 也能读到正确大小。
        let truncated = std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert_eq!(truncated, 0, "checkpoint 后连接仍打开时 WAL 应为 0 字节");

        // 丢弃 store 后再确认一次最终状态：干净关闭可能直接删除 -wal，视作已截断。
        drop(store);
        let after = std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert_eq!(after, 0, "关闭后 WAL 应为 0 字节或不存在");
    }

    #[test]
    fn user_version_is_readable_without_exposing_connection() {
        let store = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&store).unwrap();
        assert_eq!(
            store.user_version().unwrap(),
            crate::migrations::LATEST_VERSION
        );
    }

    #[test]
    fn foreign_keys_are_enforced() {
        let store = SqliteStore::open_in_memory().unwrap();
        let conn = store.conn();
        conn.execute_batch(
            "CREATE TABLE parent(id TEXT PRIMARY KEY);
             CREATE TABLE child(id TEXT PRIMARY KEY, pid TEXT NOT NULL REFERENCES parent(id));",
        )
        .unwrap();
        let err = conn.execute("INSERT INTO child(id,pid) VALUES('c','missing')", []);
        assert!(err.is_err(), "外键约束应阻止孤儿行插入");
    }
}
