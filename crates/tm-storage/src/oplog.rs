//! 追加式本地操作日志。
//!
//! 这是阶段二 CRDT 同步的数据来源：本地写入业务表的同时追加一条 op，
//! 阶段二由 op 序列构造 CRDT 变更。日志只追加、不修改、不删除。

use crate::db::SqliteStore;
use crate::error::map_storage_err;
use rusqlite::{Connection, params};
use std::sync::{Mutex, MutexGuard};
use tm_core::device::DeviceId;
use tm_core::error::DomainError;

/// 与 0001_init.sql 中的 CHECK 约束保持一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntityType {
    Project,
    Task,
    Member,
    Device,
}

impl EntityType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Task => "task",
            Self::Member => "member",
            Self::Device => "device",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "project" => Some(Self::Project),
            "task" => Some(Self::Task),
            "member" => Some(Self::Member),
            "device" => Some(Self::Device),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    Create,
    Update,
    Delete,
}

impl OpKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Delete => "delete",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpRecord {
    pub op_id: i64,
    pub entity_type: EntityType,
    pub entity_id: String,
    pub op_kind: OpKind,
    pub payload_json: String,
    pub device_id: DeviceId,
    pub actor_seq: i64,
    pub wall_clock_ms: i64,
}

/// 与 `SqliteStore` 共用同一把连接锁，保证单连接的串行使用。
pub struct OpLog<'a> {
    conn: &'a Mutex<Connection>,
}

impl<'a> OpLog<'a> {
    pub fn new(store: &'a SqliteStore) -> Self {
        Self {
            conn: store.conn_mutex(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 追加一条操作记录，返回该设备的 actor_seq。
    /// actor_seq 是「本设备内单调递增」的序号，跨设备不比较。
    pub fn append(
        &self,
        entity_type: &str,
        entity_id: &str,
        kind: OpKind,
        payload_json: &str,
        device_id: DeviceId,
        wall_clock_ms: i64,
    ) -> Result<i64, DomainError> {
        if EntityType::parse(entity_type).is_none() {
            return Err(DomainError::Storage(format!("未知实体类型：{entity_type}")));
        }
        let conn = self.lock();
        // 序号计算与插入放在同一事务内，避免并发下重号
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| map_storage_err("开启事务失败", e))?;
        let next_seq: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(actor_seq), 0) + 1 FROM sync_op_log WHERE device_id=?1",
                [device_id.to_string()],
                |r| r.get(0),
            )
            .map_err(|e| map_storage_err("计算序号失败", e))?;
        tx.execute(
            "INSERT INTO sync_op_log(entity_type,entity_id,op_kind,payload_json,
                                      device_id,actor_seq,wall_clock_ms)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                entity_type,
                entity_id,
                kind.as_str(),
                payload_json,
                device_id.to_string(),
                next_seq,
                wall_clock_ms
            ],
        )
        .map_err(|e| map_storage_err("写入操作日志失败", e))?;
        tx.commit()
            .map_err(|e| map_storage_err("提交操作日志失败", e))?;
        Ok(next_seq)
    }

    /// 读取 op_id 大于 `after_op_id` 的记录，按 op_id 升序。
    pub fn since(&self, after_op_id: i64) -> Result<Vec<OpRecord>, DomainError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT op_id,entity_type,entity_id,op_kind,payload_json,
                        device_id,actor_seq,wall_clock_ms
                 FROM sync_op_log WHERE op_id > ?1 ORDER BY op_id",
            )
            .map_err(|e| map_storage_err("准备查询失败", e))?;
        let rows = stmt
            .query_map([after_op_id], |r| {
                let et: String = r.get("entity_type")?;
                let ok: String = r.get("op_kind")?;
                let did: String = r.get("device_id")?;
                let conv = |m: String| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(DomainError::Storage(m)))
                };
                Ok(OpRecord {
                    op_id: r.get("op_id")?,
                    entity_type: EntityType::parse(&et)
                        .ok_or_else(|| conv(format!("未知实体类型：{et}")))?,
                    entity_id: r.get("entity_id")?,
                    op_kind: match ok.as_str() {
                        "create" => OpKind::Create,
                        "update" => OpKind::Update,
                        "delete" => OpKind::Delete,
                        other => return Err(conv(format!("未知操作类型：{other}"))),
                    },
                    payload_json: r.get("payload_json")?,
                    device_id: DeviceId::parse(&did).map_err(|e| conv(e.to_string()))?,
                    actor_seq: r.get("actor_seq")?,
                    wall_clock_ms: r.get("wall_clock_ms")?,
                })
            })
            .map_err(|e| map_storage_err("查询操作日志失败", e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| map_storage_err("解析操作日志失败", e))
    }

    /// 某设备当前的 actor_seq 水位；无记录时返回 0。
    pub fn current_seq(&self, device_id: DeviceId) -> Result<i64, DomainError> {
        self.lock()
            .query_row(
                "SELECT COALESCE(MAX(actor_seq), 0) FROM sync_op_log WHERE device_id=?1",
                [device_id.to_string()],
                |r| r.get(0),
            )
            .map_err(|e| map_storage_err("查询序号失败", e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::SqliteStore;

    fn store() -> SqliteStore {
        let s = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&s).unwrap();
        s
    }

    #[test]
    fn append_assigns_monotonic_actor_seq_per_device() {
        let s = store();
        let log = OpLog::new(&s);
        let a = DeviceId::from_bytes([1u8; 32]);
        let b = DeviceId::from_bytes([2u8; 32]);

        assert_eq!(
            log.append("task", "t1", OpKind::Create, "{}", a, 100)
                .unwrap(),
            1
        );
        assert_eq!(
            log.append("task", "t2", OpKind::Update, "{}", a, 101)
                .unwrap(),
            2
        );
        // 另一个设备独立计数
        assert_eq!(
            log.append("task", "t3", OpKind::Create, "{}", b, 100)
                .unwrap(),
            1
        );
        // 回到设备 a 继续递增
        assert_eq!(
            log.append("project", "p1", OpKind::Create, "{}", a, 102)
                .unwrap(),
            3
        );
    }

    #[test]
    fn since_returns_only_newer_ops_in_order() {
        let s = store();
        let log = OpLog::new(&s);
        let a = DeviceId::from_bytes([1u8; 32]);
        for i in 0..5 {
            log.append("task", &format!("t{i}"), OpKind::Create, "{}", a, 100 + i)
                .unwrap();
        }
        let rows = log.since(2).unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.windows(2).all(|w| w[0].op_id < w[1].op_id));
        assert_eq!(rows[0].entity_id, "t2");
    }

    #[test]
    fn rejects_unknown_entity_type() {
        let s = store();
        let log = OpLog::new(&s);
        let a = DeviceId::from_bytes([1u8; 32]);
        assert!(
            log.append("bogus", "x", OpKind::Create, "{}", a, 1)
                .is_err()
        );
    }

    #[test]
    fn device_local_counters_are_tracked_separately() {
        let s = store();
        let log = OpLog::new(&s);
        let a = DeviceId::from_bytes([1u8; 32]);
        let b = DeviceId::from_bytes([2u8; 32]);
        log.append("task", "t1", OpKind::Create, "{}", a, 1)
            .unwrap();
        log.append("task", "t2", OpKind::Create, "{}", b, 1)
            .unwrap();
        assert_eq!(log.current_seq(a).unwrap(), 1);
        assert_eq!(log.current_seq(b).unwrap(), 1);
        assert_eq!(log.current_seq(DeviceId::from_bytes([9u8; 32])).unwrap(), 0);
    }
}
