//! Local workspace storage. The legacy tables are retained as migration/rollback sources.
use crate::{db::SqliteStore, error::map_storage_err};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use time::{OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};
use tm_core::error::DomainError;

pub const WORKSPACE_CONFLICT: &str = "workspace_revision_conflict";
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceDocument {
    pub data: Value,
    pub activities: Vec<Value>,
    #[serde(default)]
    pub imports: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_revision: Option<DailyRevision>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailyRevision {
    pub date: String,
    pub sequence: u64,
}

impl DailyRevision {
    pub fn next(at: &str, previous: Option<&Self>) -> Result<Self, DomainError> {
        let date = OffsetDateTime::parse(at, &Rfc3339)
            .map_err(|e| error(e.to_string()))?
            .to_offset(UtcOffset::from_hms(8, 0, 0).expect("valid UTC offset"))
            .date()
            .to_string()
            .replace('-', "");
        let sequence = match previous.filter(|saved| saved.date == date) {
            Some(saved) => saved
                .sequence
                .checked_add(1)
                .ok_or_else(|| error("当日数据版本已达上限"))?,
            None => 1,
        };
        Ok(Self { date, sequence })
    }
}

impl WorkspaceDocument {
    pub fn effective_daily_revision(&self) -> Option<DailyRevision> {
        self.daily_revision.clone().or_else(|| {
            // The last dated snapshot of an older database is the first known version of that day.
            let at = self
                .revision_at
                .as_deref()
                .or_else(|| self.activities.first()?.get("at")?.as_str())?;
            DailyRevision::next(at, None).ok()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_operations_queue_shards_preserve_large_data_and_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("queue.db");
        let store = SqliteStore::open(&database).unwrap();
        crate::migrations::migrate(&store).unwrap();
        let group = "isolated-workspace";
        let legacy = r#"{"pending":{},"settled":{},"issues":{},"active":[]}"#;
        store.collaboration_local_put(group, WORKSPACE_OPERATIONS_QUEUE, legacy).unwrap();
        store.collaboration_local_put(group, "messages", "legacy-message").unwrap();
        let value = format!(r#"{{"pending":{{"fixture":"{}"}}}}"#, "测".repeat(9 * 1024 * 1024));
        assert!(value.len() > 24 * 1024 * 1024);
        store.collaboration_local_put(group, WORKSPACE_OPERATIONS_QUEUE, &value).unwrap();
        let raw: String = store.conn().query_row(
            "SELECT data FROM collaboration_local WHERE group_id=?1 AND kind=?2",
            params![group, WORKSPACE_OPERATIONS_QUEUE],
            |row| row.get(0),
        ).unwrap();
        let index = workspace_queue_manifest(&raw).unwrap().unwrap();
        assert!(index.workspace_queue_shards > 1);
        assert!(serde_json::from_str::<Value>(&raw).unwrap().get("pending").is_none());
        drop(store);

        let store = SqliteStore::open(&database).unwrap();
        assert_eq!(store.collaboration_local_get(group, WORKSPACE_OPERATIONS_QUEUE).unwrap().as_deref(), Some(value.as_str()));
        let trigger = format!(
            "CREATE TRIGGER fail_queue_shard BEFORE UPDATE ON collaboration_local
             WHEN NEW.kind = '{}' BEGIN SELECT RAISE(ABORT, 'interrupted write'); END",
            workspace_queue_shard(2),
        );
        store.conn().execute_batch(&trigger).unwrap();
        let replacement = value.replace('测', "改");
        assert!(store.collaboration_local_put(group, WORKSPACE_OPERATIONS_QUEUE, &replacement).is_err());
        drop(store);

        let store = SqliteStore::open(&database).unwrap();
        assert_eq!(store.collaboration_local_get(group, WORKSPACE_OPERATIONS_QUEUE).unwrap().as_deref(), Some(value.as_str()));
        assert_eq!(store.collaboration_local_get(group, "messages").unwrap().as_deref(), Some("legacy-message"));
        store.conn().execute_batch("DROP TRIGGER fail_queue_shard").unwrap();
        store.collaboration_local_put(group, WORKSPACE_OPERATIONS_QUEUE, legacy).unwrap();
        let shard_count: i64 = store.conn().query_row(
            "SELECT count(*) FROM collaboration_local WHERE group_id=?1 AND kind LIKE 'workspace_operations_shard_v1_%'",
            params![group],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(shard_count, 1);
        assert_eq!(store.collaboration_local_get(group, WORKSPACE_OPERATIONS_QUEUE).unwrap().as_deref(), Some(legacy));
    }
    use std::sync::{Arc, Barrier};
    fn seed(store: &SqliteStore) {
        let conn = store.conn();
        conn.execute_batch("INSERT INTO members VALUES('00000000-0000-4000-8000-000000000001','原桌面成员','owner',0,NULL);INSERT INTO projects VALUES('00000000-0000-4000-8000-000000000002','原桌面项目','原说明','00000000-0000-4000-8000-000000000001',0,0,NULL);INSERT INTO tasks VALUES('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000002','原任务','任务说明','in_progress',3,'00000000-0000-4000-8000-000000000001',1791216000000,0,0,NULL);").unwrap();
    }
    #[test]
    fn readonly_preview_projects_v2_without_migration_or_losing_legacy_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        let store = SqliteStore::open(&path).unwrap();
        for m in &crate::migrations::MIGRATIONS[..2] {
            crate::migrations::apply_one(&store.conn(), m).unwrap();
        }
        seed(&store);
        store.checkpoint().unwrap();
        drop(store);
        let bytes = std::fs::read(&path).unwrap();
        let readonly = SqliteStore::open_workspace_readonly(&path).unwrap();
        let record = readonly.workspace_read().unwrap();
        assert_eq!(readonly.user_version().unwrap(), 2);
        assert_eq!(record.revision, 0);
        assert_eq!(record.document.data["projects"][0]["name"], "原桌面项目");
        assert_eq!(record.document.data["tasks"][0]["priority"], "high");
        assert_eq!(
            record.document.data["tasks"][0]["ownerId"],
            record.document.data["people"][0]["id"]
        );
        assert_eq!(record.document.data["tasks"][0]["dueDate"], "2026-10-06");
        drop(readonly);
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    #[test]
    fn snapshot_cas_has_one_winner_and_preserves_legacy_tables() {
        let store = Arc::new(SqliteStore::open_in_memory().unwrap());
        crate::migrations::migrate(&store).unwrap();
        seed(&store);
        let gate = Arc::new(Barrier::new(3));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let store = store.clone();
                let gate = gate.clone();
                std::thread::spawn(move || {
                    gate.wait();
                    store.workspace_change(0, |doc| Ok(Some(doc.clone())))
                })
            })
            .collect();
        gate.wait();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(store.workspace_read().unwrap().revision, 1);
        assert_eq!(
            store
                .conn()
                .query_row("SELECT name FROM projects", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "原桌面项目"
        );
    }
    #[test]
    fn errors_and_noops_leave_revision_and_entire_document_unchanged() {
        let store = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&store).unwrap();
        seed(&store);
        let before = store.workspace_read().unwrap();
        assert!(
            store
                .workspace_change(0, |_| Err(DomainError::ConstraintViolation("拒绝".into())))
                .is_err()
        );
        let noop = store.workspace_change(0, |_| Ok(None)).unwrap();
        assert_eq!(noop.revision, 0);
        assert_eq!(noop.document.data, before.document.data);
        assert_eq!(
            store
                .conn()
                .query_row("SELECT count(*) FROM workspace_state", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn daily_revision_resets_at_beijing_midnight() {
        let first = DailyRevision::next("2026-11-27T15:59:59Z", None).unwrap();
        let second = DailyRevision::next("2026-11-27T15:59:59.999Z", Some(&first)).unwrap();
        let next_day = DailyRevision::next("2026-11-27T16:00:00Z", Some(&second)).unwrap();
        assert_eq!((first.date.as_str(), first.sequence), ("20261127", 1));
        assert_eq!((second.date.as_str(), second.sequence), ("20261127", 2));
        assert_eq!((next_day.date.as_str(), next_day.sequence), ("20261128", 1));
    }

    #[test]
    fn shared_revision_and_daily_label_commit_together_and_keep_legacy_baseline() {
        let store = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&store).unwrap();
        let initial = store.workspace_read().unwrap().document;
        let first = store
            .shared_workspace_change("team", 0, |_| Ok(Some(initial)))
            .unwrap();
        assert_eq!(
            first.document.effective_daily_revision().unwrap().sequence,
            1
        );
        let mut legacy = first.document.clone();
        legacy.daily_revision = None;
        assert_eq!(
            legacy.effective_daily_revision(),
            first.document.daily_revision
        );

        let mut prior_day = first.document.clone();
        prior_day.revision_at = Some("2026-11-01T12:00:00Z".into());
        prior_day.daily_revision = Some(DailyRevision {
            date: "20261101".into(),
            sequence: 11,
        });
        store
            .conn()
            .execute(
                "UPDATE shared_workspace SET document_json=?1 WHERE group_id='team'",
                [serde_json::to_string(&prior_day).unwrap()],
            )
            .unwrap();
        let noop = store
            .shared_workspace_change("team", 1, |_| Ok(None))
            .unwrap();
        assert_eq!(noop.document.daily_revision, prior_day.daily_revision);
        assert!(
            store
                .shared_workspace_change("team", 0, |_| unreachable!())
                .is_err()
        );
        let second = store
            .shared_workspace_change("team", 1, |doc| Ok(doc.cloned()))
            .unwrap();
        assert_eq!(second.revision, 2);
        assert_eq!(second.document.daily_revision.as_ref().unwrap().sequence, 1);
        let read = store.shared_workspace_read("team").unwrap().unwrap();
        assert_eq!(read.revision, second.revision);
        assert_eq!(read.document.daily_revision, second.document.daily_revision);
    }

    #[test]
    fn operation_receipts_commit_once_and_withdrawal_does_not_modify_workspace() {
        let store = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&store).unwrap();
        let initial = store.workspace_read().unwrap().document;
        store.shared_workspace_change("team", 0, |_| Ok(Some(initial))).unwrap();
        assert!(store.apply_workspace_operation("team", "a", "hash-a", |_| Err(error("failed"))).is_err());
        assert!(store.workspace_operation_receipts("team", &["a".into()]).unwrap().is_empty());
        let written = store.apply_workspace_operation("team", "a", "hash-a", |doc| Ok(doc.cloned())).unwrap();
        let replay = store.apply_workspace_operation("team", "a", "hash-a", |_| panic!("duplicate operation was applied")).unwrap();
        assert_eq!(written.revision, replay.revision);
        let (head, receipts) = store.recent_workspace_operation_receipts("team", written.revision).unwrap();
        assert_eq!(receipts, vec![("a".into(),"hash-a".into())]);
        assert!(store.recent_workspace_operation_receipts("team",written.revision-1).unwrap().1.is_empty());
        assert_eq!(store.withdraw_workspace_operation("team", "a", "hash-a").unwrap(), "hash-a");
        assert_eq!(store.withdraw_workspace_operation("team", "b", "hash-b").unwrap(), "withdrawn:hash-b");
        assert!(store.recent_workspace_operation_receipts("team", written.revision).unwrap().0 > head);
        assert!(store.apply_workspace_operation("team", "b", "hash-b", |_| panic!("withdrawn operation was applied")).is_err());
        assert_eq!(store.shared_workspace_read("team").unwrap().unwrap().revision, written.revision);
    }
}
#[derive(Clone, Debug)]
pub struct WorkspaceRecord {
    pub revision: u64,
    pub document: WorkspaceDocument,
}
fn error(message: impl Into<String>) -> DomainError {
    DomainError::Storage(message.into())
}
fn iso(value: i64) -> Result<String, DomainError> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(value) * 1_000_000)
        .map_err(|e| error(e.to_string()))?
        .format(&Rfc3339)
        .map_err(|e| error(e.to_string()))
}
fn date(value: i64) -> Result<String, DomainError> {
    Ok(
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(value) * 1_000_000)
            .map_err(|e| error(e.to_string()))?
            .to_offset(UtcOffset::from_hms(8, 0, 0).expect("valid UTC offset"))
            .date()
            .to_string(),
    )
}
fn deleted(record: &mut Value, at: Option<i64>) -> Result<(), DomainError> {
    if let Some(at) = at {
        record["deletedAt"] = json!(iso(at)?);
    }
    Ok(())
}
fn read_legacy(conn: &Connection) -> Result<WorkspaceDocument, DomainError> {
    let map_err = |e| map_storage_err("读取原桌面资料失败", e);
    let mut people = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT member_id,display_name,role,deleted_at FROM members ORDER BY created_at,rowid",
        )
        .map_err(map_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(map_err)?;
    for row in rows {
        let (id, name, role, at) = row.map_err(map_err)?;
        people.push(json!({"id":id,"name":name,"role":if role=="owner"{"管理员"}else{"成员"},"department":"","email":"","active":at.is_none()}));
    }
    let mut project_members: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut stmt = conn
        .prepare("SELECT project_id,member_id FROM project_members ORDER BY rowid")
        .map_err(map_err)?;
    for row in stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(map_err)?
    {
        let (p, m) = row.map_err(map_err)?;
        project_members.entry(p).or_default().push(m);
    }
    let mut projects = Vec::new();
    let mut stmt=conn.prepare("SELECT project_id,name,description,owner_member_id,created_at,updated_at,deleted_at FROM projects ORDER BY created_at,rowid").map_err(map_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<i64>>(6)?,
            ))
        })
        .map_err(map_err)?;
    for row in rows {
        let (id, name, description, owner, created, updated, at) = row.map_err(map_err)?;
        let mut members = project_members.remove(&id).unwrap_or_default();
        if let Some(owner) = &owner {
            if !members.contains(owner) {
                members.push(owner.clone());
            }
        }
        let mut p = json!({"id":id,"name":name,"description":description.unwrap_or_default(),"code":"","ownerId":owner.unwrap_or_default(),"memberIds":members,"status":"active","priority":"medium","startDate":"","dueDate":"","budget":0,"archived":false,"createdAt":iso(created)?,"updatedAt":iso(updated)?});
        deleted(&mut p, at)?;
        projects.push(p);
    }
    let mut task_updates: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut activities = Vec::new();
    let mut stmt=conn.prepare("SELECT op_id,entity_type,entity_id,op_kind,device_id,wall_clock_ms FROM sync_op_log ORDER BY op_id DESC").map_err(map_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })
        .map_err(map_err)?;
    for row in rows {
        let (op, kind, id, action, actor, at) = row.map_err(map_err)?;
        let label = format!(
            "原桌面：{}{}",
            match action.as_str() {
                "create" => "创建",
                "delete" => "删除",
                _ => "更新",
            },
            match kind.as_str() {
                "project" => "项目",
                "task" => "任务",
                "member" => "成员",
                _ => "设备",
            }
        );
        let timestamp = iso(at)?;
        // IDs used by this read projection are deterministic; the original operation payload stays in sync_op_log.
        let op_id = format!("00000000-0000-4000-8000-{:012x}", op);
        if activities.len() < 100 {
            activities
                .push(json!({"id":op_id,"actor":actor,"action":label,"target":id,"at":timestamp}));
        }
        if kind == "task" {
            let list = task_updates.entry(id).or_default();
            if list.len() < 200 {
                list.push(json!({"id":op_id,"text":label,"author":actor,"at":timestamp}));
            }
        }
    }
    let mut tasks = Vec::new();
    let mut stmt=conn.prepare("SELECT task_id,project_id,title,description,status,priority,assignee_member_id,due_at,created_at,updated_at,deleted_at FROM tasks ORDER BY created_at,rowid").map_err(map_err)?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<i64>>(7)?,
                r.get::<_, i64>(8)?,
                r.get::<_, i64>(9)?,
                r.get::<_, Option<i64>>(10)?,
            ))
        })
        .map_err(map_err)?;
    for row in rows {
        let (
            id,
            project_id,
            title,
            description,
            status,
            priority,
            owner,
            due,
            created,
            updated,
            at,
        ) = row.map_err(map_err)?;
        let mut updates = task_updates.remove(&id).unwrap_or_default();
        updates.reverse();
        let mut task = json!({"id":id,"projectId":project_id,"parentTaskId":"","title":title,"description":description.unwrap_or_default(),"executionNote":"","ownerId":owner.unwrap_or_default(),"collaboratorIds":[],"status":status,"priority":match priority{0|1=>"low",3=>"high",4=>"urgent",_=>"medium"},"startDate":"","dueDate":due.map(date).transpose()?.unwrap_or_default(),"progress":if status=="done"{100}else{0},"dependencyIds":[],"milestone":false,"archived":false,"updates":updates,"createdAt":iso(created)?,"updatedAt":iso(updated)?});
        deleted(&mut task, at)?;
        tasks.push(task);
    }
    Ok(WorkspaceDocument {
        data: json!({"people":people,"projects":projects,"tasks":tasks,"procurements":[],"marketOpportunities":[]}),
        activities,
        imports: BTreeMap::new(),
        revision_at: None,
        daily_revision: None,
    })
}
fn read_shared(conn: &Connection, group_id: &str) -> Result<Option<WorkspaceRecord>, DomainError> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT revision,document_json FROM shared_workspace WHERE group_id=?1",
            [group_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| map_storage_err("读取共享工作台失败", e))?;
    row.map(|(revision, text)| {
        Ok(WorkspaceRecord {
            revision: revision as u64,
            document: serde_json::from_str(&text).map_err(|e| error(e.to_string()))?,
        })
    })
    .transpose()
}

fn read(conn: &Connection) -> Result<WorkspaceRecord, DomainError> {
    let exists: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='workspace_state'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| map_storage_err("读取工作台表失败", e))?;
    if exists > 0 {
        let row: Option<(u64, String)> = conn
            .query_row(
                "SELECT revision,document_json FROM workspace_state WHERE id=1",
                [],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get(1)?)),
            )
            .optional()
            .map_err(|e| map_storage_err("读取工作台失败", e))?;
        if let Some((revision, text)) = row {
            return Ok(WorkspaceRecord {
                revision,
                document: serde_json::from_str(&text).map_err(|e| error(e.to_string()))?,
            });
        }
    }
    Ok(WorkspaceRecord {
        revision: 0,
        document: read_legacy(conn)?,
    })
}
pub const WORKSPACE_OPERATIONS_QUEUE: &str = "workspace_operations_v1";
pub const MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES: usize = 160 * 1024 * 1024;
const LEGACY_COLLABORATION_BYTES: usize = 12_000_000;
const WORKSPACE_QUEUE_SHARD_BYTES: usize = 4 * 1024 * 1024;
const WORKSPACE_QUEUE_SHARD_PREFIX: &str = "workspace_operations_shard_v1_";
const WORKSPACE_QUEUE_SHARD_COUNT: usize =
    MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES.div_ceil(WORKSPACE_QUEUE_SHARD_BYTES - 3);
const WORKSPACE_QUEUE_MANIFEST_PREFIX: &str = "{\"workspaceQueueShards\":";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceQueueManifest {
    workspace_queue_shards: usize,
    bytes: usize,
}

fn workspace_queue_shard(index: usize) -> String {
    format!("{WORKSPACE_QUEUE_SHARD_PREFIX}{index:03}")
}

fn workspace_queue_manifest(data: &str) -> Result<Option<WorkspaceQueueManifest>, DomainError> {
    if !data.starts_with(WORKSPACE_QUEUE_MANIFEST_PREFIX) {
        return Ok(None);
    }
    let manifest: WorkspaceQueueManifest = serde_json::from_str(data)
        .map_err(|_| error("invalid workspace queue manifest"))?;
    if manifest.workspace_queue_shards == 0 || manifest.workspace_queue_shards > WORKSPACE_QUEUE_SHARD_COUNT ||
        manifest.bytes == 0 || manifest.bytes > MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES
    {
        return Err(error("workspace queue manifest exceeds its storage limits"));
    }
    Ok(Some(manifest))
}

impl SqliteStore {
    pub fn collaboration_local_get(
        &self,
        group: &str,
        kind: &str,
    ) -> Result<Option<String>, DomainError> {
        const QUERY: &str = "SELECT data FROM collaboration_local WHERE group_id=?1 AND kind=?2";
        let mut conn = self.conn();
        if kind != WORKSPACE_OPERATIONS_QUEUE {
            return conn.query_row(QUERY, params![group, kind], |row| row.get(0))
                .optional().map_err(|e| error(e.to_string()));
        }
        let snapshot = conn.transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|e| error(e.to_string()))?;
        let mut query = snapshot.prepare_cached(QUERY).map_err(|e| error(e.to_string()))?;
        let primary: Option<String> = query.query_row(params![group, kind], |row| row.get(0))
            .optional().map_err(|e| error(e.to_string()))?;
        let Some(data) = primary else {
            return Ok(None);
        };
        let Some(manifest) = workspace_queue_manifest(&data)? else {
            return Ok(Some(data));
        };
        let mut raw = String::with_capacity(manifest.bytes);
        for index in 0..manifest.workspace_queue_shards {
            let piece: String = query.query_row(params![group, workspace_queue_shard(index)], |row| row.get(0))
                .map_err(|e| error(format!("workspace queue shard {index}: {e}")))?;
            if piece.is_empty() || piece.len() > WORKSPACE_QUEUE_SHARD_BYTES ||
                raw.len() + piece.len() > manifest.bytes
            {
                return Err(error("invalid workspace queue shard length"));
            }
            raw.push_str(&piece);
        }
        if raw.len() != manifest.bytes {
            return Err(error("workspace queue shard total does not match its manifest"));
        }
        Ok(Some(raw))
    }

    pub fn collaboration_local_put(
        &self,
        group: &str,
        kind: &str,
        data: &str,
    ) -> Result<(), DomainError> {
        if kind == WORKSPACE_OPERATIONS_QUEUE {
            return self.put_workspace_operations_queue(group, data);
        }
        self.conn().execute("INSERT INTO collaboration_local(group_id,kind,data) VALUES(?1,?2,?3) ON CONFLICT(group_id,kind) DO UPDATE SET data=excluded.data", params![group,kind,data]).map_err(|e|error(e.to_string()))?;
        Ok(())
    }

    fn put_workspace_operations_queue(&self, group: &str, data: &str) -> Result<(), DomainError> {
        if data.is_empty() || data.len() > MAX_WORKSPACE_OPERATIONS_QUEUE_BYTES ||
            data.starts_with(WORKSPACE_QUEUE_MANIFEST_PREFIX)
        {
            return Err(error("invalid workspace queue data or size"));
        }
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| error(e.to_string()))?;
        let marker: Option<String> = tx.query_row(
            "SELECT substr(data,1,128) FROM collaboration_local WHERE group_id=?1 AND kind=?2",
            params![group, WORKSPACE_OPERATIONS_QUEUE],
            |row| row.get(0),
        ).optional().map_err(|e| error(e.to_string()))?;
        let previous = match marker.as_deref() {
            Some(data) => workspace_queue_manifest(data)?,
            None => None,
        };
        {
            let mut put = tx.prepare_cached(
                "INSERT INTO collaboration_local(group_id,kind,data) VALUES(?1,?2,?3)
                 ON CONFLICT(group_id,kind) DO UPDATE SET data=excluded.data",
            ).map_err(|e| error(e.to_string()))?;
            if data.len() <= LEGACY_COLLABORATION_BYTES && previous.is_none() {
                put.execute(params![group, WORKSPACE_OPERATIONS_QUEUE, data])
                    .map_err(|e| error(e.to_string()))?;
            } else {
                let mut remaining = data;
                let mut index = 0;
                while !remaining.is_empty() {
                    let end = remaining.floor_char_boundary(WORKSPACE_QUEUE_SHARD_BYTES.min(remaining.len()));
                    let (piece, rest) = remaining.split_at(end);
                    put.execute(params![group, workspace_queue_shard(index), piece])
                        .map_err(|e| error(e.to_string()))?;
                    index += 1;
                    remaining = rest;
                }
                let manifest = serde_json::to_string(&WorkspaceQueueManifest {
                    workspace_queue_shards: index,
                    bytes: data.len(),
                }).map_err(|e| error(e.to_string()))?;
                put.execute(params![group, WORKSPACE_OPERATIONS_QUEUE, manifest])
                    .map_err(|e| error(e.to_string()))?;
                if let Some(previous) = previous {
                    let mut remove = tx.prepare_cached(
                        "DELETE FROM collaboration_local WHERE group_id=?1 AND kind=?2",
                    ).map_err(|e| error(e.to_string()))?;
                    for orphan in index..previous.workspace_queue_shards {
                        remove.execute(params![group, workspace_queue_shard(orphan)])
                            .map_err(|e| error(e.to_string()))?;
                    }
                }
            }
        }
        tx.commit().map_err(|e| error(e.to_string()))
    }

    pub fn shared_workspace_read(
        &self,
        group_id: &str,
    ) -> Result<Option<WorkspaceRecord>, DomainError> {
        read_shared(&self.conn(), group_id)
    }

    pub fn shared_workspace_change<F>(
        &self,
        group_id: &str,
        revision: u64,
        change: F,
    ) -> Result<WorkspaceRecord, DomainError>
    where
        F: FnOnce(Option<&WorkspaceDocument>) -> Result<Option<WorkspaceDocument>, DomainError>,
    {
        self.shared_workspace_change_inner(group_id, Some(revision), None, change)
    }

    pub fn workspace_operation_receipts(&self, group: &str, keys: &[String]) -> Result<Vec<(String,String)>, DomainError> {
        let conn = self.conn();
        let mut query = conn.prepare_cached("SELECT digest FROM workspace_operation_receipt WHERE group_id=?1 AND operation_key=?2")
            .map_err(|e| error(e.to_string()))?;
        let mut receipts = Vec::new();
        for key in keys {
            if let Some(digest) = query.query_row(params![group, key], |row| row.get(0)).optional().map_err(|e| error(e.to_string()))? {
                receipts.push((key.clone(), digest));
            }
        }
        Ok(receipts)
    }

    pub fn recent_workspace_operation_receipts(&self, group: &str, revision: u64) -> Result<(u64,Vec<(String,String)>), DomainError> {
        let conn = self.conn();
        let mut query = conn.prepare_cached("SELECT rowid,operation_key,digest FROM workspace_operation_receipt WHERE group_id=?1 AND revision<=?2 ORDER BY rowid DESC LIMIT 256").map_err(|e| error(e.to_string()))?;
        let revision = i64::try_from(revision).map_err(|e| error(e.to_string()))?;
        let rows = query.query_map(params![group,revision], |row| Ok((row.get::<_,i64>(0)?,row.get(1)?,row.get(2)?))).map_err(|e| error(e.to_string()))?;
        let mut head=0u64;
        let mut receipts=Vec::new();
        for row in rows {
            let (sequence,key,digest)=row.map_err(|e| error(e.to_string()))?;
            head=head.max(sequence as u64);
            receipts.push((key,digest));
        }
        Ok((head,receipts))
    }

    pub fn apply_workspace_operation<F>(&self, group: &str, key: &str, digest: &str, change: F) -> Result<WorkspaceRecord, DomainError>
    where
        F: FnOnce(Option<&WorkspaceDocument>) -> Result<Option<WorkspaceDocument>, DomainError>,
    {
        self.shared_workspace_change_inner(group, None, Some((key, digest)), change)
    }

    pub fn withdraw_workspace_operation(&self, group: &str, key: &str, digest: &str) -> Result<String, DomainError> {
        let mut conn = self.conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| error(e.to_string()))?;
        tx.execute("INSERT OR IGNORE INTO workspace_operation_receipt(group_id,operation_key,digest,revision) SELECT ?1,?2,?3,revision FROM shared_workspace WHERE group_id=?1",
            params![group,key,format!("withdrawn:{digest}")]).map_err(|e| error(e.to_string()))?;
        let result: String = tx.query_row("SELECT digest FROM workspace_operation_receipt WHERE group_id=?1 AND operation_key=?2", params![group,key], |row| row.get(0))
            .map_err(|e| error(e.to_string()))?;
        tx.commit().map_err(|e| error(e.to_string()))?;
        Ok(result)
    }

    fn shared_workspace_change_inner<F>(&self, group_id: &str, expected: Option<u64>, receipt: Option<(&str,&str)>, change: F) -> Result<WorkspaceRecord, DomainError>
    where
        F: FnOnce(Option<&WorkspaceDocument>) -> Result<Option<WorkspaceDocument>, DomainError>,
    {
        let mut conn = self.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_storage_err("开启共享工作台事务失败", e))?;
        let current = read_shared(&tx, group_id)?;
        let revision = current.as_ref().map_or(0, |record| record.revision);
        if expected.is_some_and(|expected| expected != revision) {
            return Err(DomainError::ConstraintViolation(WORKSPACE_CONFLICT.into()));
        }
        if let Some((key, digest)) = receipt {
            let seen: Option<String> = tx.query_row("SELECT digest FROM workspace_operation_receipt WHERE group_id=?1 AND operation_key=?2", params![group_id,key], |row| row.get(0)).optional().map_err(|e| error(e.to_string()))?;
            if let Some(seen) = seen {
                if seen != digest { return Err(DomainError::ConstraintViolation("待同步操作标识已被使用".into())); }
                return current.ok_or_else(|| error("管理员尚未开启共享工作台"));
            }
        }
        let Some(mut document) = change(current.as_ref().map(|record| &record.document))? else {
            if let Some((key, digest)) = receipt {
                if current.is_none() { return Err(error("管理员尚未开启共享工作台")); }
                tx.execute("INSERT INTO workspace_operation_receipt(group_id,operation_key,digest,revision) VALUES(?1,?2,?3,?4)", params![group_id,key,digest,revision as i64]).map_err(|e| error(e.to_string()))?;
                tx.commit().map_err(|e| error(e.to_string()))?;
            }
            return current.ok_or_else(|| error("管理员尚未开启共享工作台"));
        };
        let at = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .map_err(|e| error(e.to_string()))?;
        let previous = current
            .as_ref()
            .and_then(|record| record.document.effective_daily_revision());
        document.daily_revision = Some(DailyRevision::next(&at, previous.as_ref())?);
        document.revision_at = Some(at);
        let text = serde_json::to_string(&document).map_err(|e| error(e.to_string()))?;
        if text.len() > 4_000_000 {
            return Err(error("共享工作台超过容量"));
        }
        let next = revision
            .checked_add(1)
            .filter(|v| *v <= 9_007_199_254_740_991)
            .ok_or_else(|| error("共享工作台版本已达上限"))?;
        tx.execute("INSERT INTO shared_workspace(group_id,revision,document_json) VALUES(?1,?2,?3) ON CONFLICT(group_id) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json", params![group_id,next as i64,text])
            .map_err(|e| map_storage_err("提交共享工作台失败", e))?;
        if let Some((key, digest)) = receipt {
            tx.execute("INSERT INTO workspace_operation_receipt(group_id,operation_key,digest,revision) VALUES(?1,?2,?3,?4)", params![group_id,key,digest,next as i64]).map_err(|e| error(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| map_storage_err("提交共享工作台事务失败", e))?;
        Ok(WorkspaceRecord {
            revision: next,
            document,
        })
    }
    /// Exact in-memory comparison material for transfer verification; never sent to the UI or logs.
    pub fn workspace_legacy_snapshot(&self) -> Result<Value, DomainError> {
        let conn = self.conn();
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| map_storage_err("读取旧资料快照失败", e))?;
        let names = {
            let mut statement=tx.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'workspace_state' AND name NOT LIKE 'sqlite_%' ORDER BY name").map_err(|e|map_storage_err("读取旧资料表失败",e))?;
            let values = statement
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| map_storage_err("读取旧表名失败", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| map_storage_err("读取旧表名失败", e))?;
            values
        };
        let mut result = serde_json::Map::new();
        for name in names {
            let quoted = name.replace('"', "\"\"");
            let mut stmt = tx
                .prepare(&format!("SELECT * FROM \"{quoted}\""))
                .map_err(|e| map_storage_err("读取旧表内容失败", e))?;
            let columns = stmt.column_count();
            let mut rows = stmt
                .query([])
                .map_err(|e| map_storage_err("读取旧表行失败", e))?;
            let mut values = Vec::new();
            while let Some(row) = rows
                .next()
                .map_err(|e| map_storage_err("读取旧表行失败", e))?
            {
                let mut fields = Vec::new();
                for index in 0..columns {
                    let value = row
                        .get_ref(index)
                        .map_err(|e| map_storage_err("读取旧字段失败", e))?;
                    fields.push(match value {
                        rusqlite::types::ValueRef::Null => json!(["null"]),
                        rusqlite::types::ValueRef::Integer(v) => json!(["integer", v]),
                        rusqlite::types::ValueRef::Real(v) => json!(["real", v.to_bits()]),
                        rusqlite::types::ValueRef::Text(v) => json!(["text", v]),
                        rusqlite::types::ValueRef::Blob(v) => json!(["blob", v]),
                    });
                }
                values.push(json!(fields));
            }
            values.sort_by_cached_key(Value::to_string);
            result.insert(name, json!(values));
        }
        tx.commit()
            .map_err(|e| map_storage_err("结束旧资料快照失败", e))?;
        Ok(Value::Object(result))
    }
    /// Read-only is used by import preview; it does not change journal mode or schema.
    pub fn open_workspace_readonly(path: &std::path::Path) -> Result<Self, DomainError> {
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| map_storage_err("打开只读数据库失败", e))?;
        Ok(Self::from_workspace_connection(conn))
    }
    pub fn workspace_read(&self) -> Result<WorkspaceRecord, DomainError> {
        let conn = self.conn();
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| map_storage_err("开启只读快照失败", e))?;
        let record = read(&tx)?;
        tx.commit()
            .map_err(|e| map_storage_err("关闭只读快照失败", e))?;
        Ok(record)
    }
    pub fn workspace_change<F>(
        &self,
        revision: u64,
        change: F,
    ) -> Result<WorkspaceRecord, DomainError>
    where
        F: FnOnce(&WorkspaceDocument) -> Result<Option<WorkspaceDocument>, DomainError>,
    {
        let mut conn = self.conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_storage_err("开启工作台事务失败", e))?;
        let current = read(&tx)?;
        if current.revision != revision {
            return Err(DomainError::ConstraintViolation(WORKSPACE_CONFLICT.into()));
        }
        let Some(document) = change(&current.document)? else {
            return Ok(current);
        };
        let text = serde_json::to_string(&document).map_err(|e| error(e.to_string()))?;
        if text.len() > 4_000_000 {
            return Err(error("工作台及导入记录超过容量，整批未提交"));
        }
        let revision = revision
            .checked_add(1)
            .filter(|v| *v <= i64::MAX as u64)
            .ok_or_else(|| error("工作台版本已达上限"))?;
        let n=tx.execute("INSERT INTO workspace_state(id,revision,document_json) VALUES(1,?1,?2) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,document_json=excluded.document_json WHERE workspace_state.revision=?3",params![revision as i64,text,current.revision as i64]).map_err(|e|map_storage_err("提交工作台失败",e))?;
        if n != 1 {
            return Err(DomainError::ConstraintViolation(WORKSPACE_CONFLICT.into()));
        }
        tx.commit()
            .map_err(|e| map_storage_err("提交工作台事务失败", e))?;
        Ok(WorkspaceRecord { revision, document })
    }
}
