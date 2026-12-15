use crate::db::SqliteStore;
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::sync::{Mutex, MutexGuard};
use tm_core::device::{DeviceId, TrustStatus};
use tm_core::error::DomainError;
use tm_core::ids::{MemberId, ProjectId, TaskId};
use tm_core::member::{Member, MemberRole};
use tm_core::project::Project;
use tm_core::repo::{
    DeviceRecord, DeviceRepository, MemberRepository, ProjectRepository, TaskRepository,
};
use tm_core::task::{Priority, Task, TaskStatus};

/// 所有仓储 trait 的 SQLite 实现。单一类型实现全部接口，
/// 因为它们共享同一个连接与事务边界。
///
/// 持有 `&Mutex<Connection>` 而非 `&Connection`：`rusqlite::Connection` 是 `Send`
/// 但不是 `Sync`（内部含 `RefCell`），而 `tm-core` 的仓储 trait 要求实现类型
/// `Send + Sync`。`&Mutex<Connection>` 恰好满足，并保证单连接串行使用。
pub struct SqliteRepo<'a> {
    conn: &'a Mutex<Connection>,
}

impl<'a> SqliteRepo<'a> {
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
}

fn storage_err(ctx: &str) -> impl Fn(rusqlite::Error) -> DomainError + '_ {
    move |e| crate::error::map_storage_err(ctx, e)
}

fn map_project(r: &Row<'_>) -> rusqlite::Result<Project> {
    let id: String = r.get("project_id")?;
    let owner: Option<String> = r.get("owner_member_id")?;
    Ok(Project {
        id: ProjectId::parse(&id)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?,
        name: r.get("name")?,
        description: r.get("description")?,
        owner: owner
            .map(|s| MemberId::parse(&s))
            .transpose()
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?,
        created_at_ms: r.get("created_at")?,
        updated_at_ms: r.get("updated_at")?,
        deleted_at_ms: r.get("deleted_at")?,
    })
}

fn map_task(r: &Row<'_>) -> rusqlite::Result<Task> {
    let id: String = r.get("task_id")?;
    let project: String = r.get("project_id")?;
    let status: String = r.get("status")?;
    let priority: i32 = r.get("priority")?;
    let assignee: Option<String> = r.get("assignee_member_id")?;
    let conv = |e: DomainError| rusqlite::Error::ToSqlConversionFailure(Box::new(e));
    Ok(Task {
        id: TaskId::parse(&id).map_err(conv)?,
        project_id: ProjectId::parse(&project).map_err(conv)?,
        title: r.get("title")?,
        description: r.get("description")?,
        status: TaskStatus::parse(&status).map_err(conv)?,
        priority: Priority::new(priority).map_err(conv)?,
        assignee: assignee
            .map(|s| MemberId::parse(&s))
            .transpose()
            .map_err(conv)?,
        due_at_ms: r.get("due_at")?,
        created_at_ms: r.get("created_at")?,
        updated_at_ms: r.get("updated_at")?,
        deleted_at_ms: r.get("deleted_at")?,
    })
}

fn map_member(r: &Row<'_>) -> rusqlite::Result<Member> {
    let id: String = r.get("member_id")?;
    let role: String = r.get("role")?;
    let conv = |e: DomainError| rusqlite::Error::ToSqlConversionFailure(Box::new(e));
    Ok(Member {
        id: MemberId::parse(&id).map_err(conv)?,
        display_name: r.get("display_name")?,
        role: MemberRole::parse(&role).map_err(conv)?,
        created_at_ms: r.get("created_at")?,
        deleted_at_ms: r.get("deleted_at")?,
    })
}

fn map_device(r: &Row<'_>) -> rusqlite::Result<DeviceRecord> {
    let did: String = r.get("device_id")?;
    let mid: Option<String> = r.get("member_id")?;
    let trust: String = r.get("trust_status")?;
    let conv = |e: DomainError| rusqlite::Error::ToSqlConversionFailure(Box::new(e));
    Ok(DeviceRecord {
        device_id: DeviceId::parse(&did).map_err(conv)?,
        display_name: r.get("display_name")?,
        member_id: mid.map(|s| MemberId::parse(&s)).transpose().map_err(conv)?,
        trust_status: TrustStatus::parse(&trust).map_err(conv)?,
        first_seen_at_ms: r.get("first_seen_at")?,
        last_seen_at_ms: r.get("last_seen_at")?,
        is_local: r.get::<_, i64>("is_local")? != 0,
    })
}

impl ProjectRepository for SqliteRepo<'_> {
    fn create(&self, p: &Project) -> Result<(), DomainError> {
        self.lock()
            .execute(
                "INSERT INTO projects(project_id,name,description,owner_member_id,
                                      created_at,updated_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    p.id.to_string(),
                    p.name,
                    p.description,
                    p.owner.map(|m| m.to_string()),
                    p.created_at_ms,
                    p.updated_at_ms,
                    p.deleted_at_ms
                ],
            )
            .map_err(storage_err("写入项目失败"))?;
        Ok(())
    }

    fn update(&self, p: &Project) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE projects SET name=?2,description=?3,owner_member_id=?4,
                                     updated_at=?5
                 WHERE project_id=?1 AND deleted_at IS NULL",
                params![
                    p.id.to_string(),
                    p.name,
                    p.description,
                    p.owner.map(|m| m.to_string()),
                    p.updated_at_ms
                ],
            )
            .map_err(storage_err("更新项目失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(p.id.to_string()));
        }
        Ok(())
    }

    fn get(&self, id: ProjectId) -> Result<Option<Project>, DomainError> {
        self.lock()
            .query_row(
                "SELECT * FROM projects WHERE project_id=?1",
                [id.to_string()],
                map_project,
            )
            .optional()
            .map_err(storage_err("查询项目失败"))
    }

    fn list_active(&self) -> Result<Vec<Project>, DomainError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY created_at")
            .map_err(storage_err("准备查询失败"))?;
        let rows = stmt
            .query_map([], map_project)
            .map_err(storage_err("查询项目列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_err("解析项目列表失败"))
    }

    fn soft_delete(&self, id: ProjectId, at_ms: i64) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE projects SET deleted_at=?2, updated_at=?2
                 WHERE project_id=?1 AND deleted_at IS NULL",
                params![id.to_string(), at_ms],
            )
            .map_err(storage_err("删除项目失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(id.to_string()));
        }
        Ok(())
    }
}

impl TaskRepository for SqliteRepo<'_> {
    fn create(&self, t: &Task) -> Result<(), DomainError> {
        self.lock()
            .execute(
                "INSERT INTO tasks(task_id,project_id,title,description,status,priority,
                                    assignee_member_id,due_at,created_at,updated_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    t.id.to_string(),
                    t.project_id.to_string(),
                    t.title,
                    t.description,
                    t.status.as_str(),
                    t.priority.value() as i32,
                    t.assignee.map(|m| m.to_string()),
                    t.due_at_ms,
                    t.created_at_ms,
                    t.updated_at_ms,
                    t.deleted_at_ms
                ],
            )
            .map_err(storage_err("写入任务失败"))?;
        Ok(())
    }

    fn update(&self, t: &Task) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE tasks SET title=?2,description=?3,status=?4,priority=?5,
                                  assignee_member_id=?6,due_at=?7,updated_at=?8
                 WHERE task_id=?1 AND deleted_at IS NULL",
                params![
                    t.id.to_string(),
                    t.title,
                    t.description,
                    t.status.as_str(),
                    t.priority.value() as i32,
                    t.assignee.map(|m| m.to_string()),
                    t.due_at_ms,
                    t.updated_at_ms
                ],
            )
            .map_err(storage_err("更新任务失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(t.id.to_string()));
        }
        Ok(())
    }

    fn get(&self, id: TaskId) -> Result<Option<Task>, DomainError> {
        self.lock()
            .query_row(
                "SELECT * FROM tasks WHERE task_id=?1",
                [id.to_string()],
                map_task,
            )
            .optional()
            .map_err(storage_err("查询任务失败"))
    }

    fn list_by_project(&self, project_id: ProjectId) -> Result<Vec<Task>, DomainError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT * FROM tasks WHERE project_id=?1 AND deleted_at IS NULL
                 ORDER BY priority DESC, created_at",
            )
            .map_err(storage_err("准备查询失败"))?;
        let rows = stmt
            .query_map([project_id.to_string()], map_task)
            .map_err(storage_err("查询任务列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_err("解析任务列表失败"))
    }

    fn soft_delete(&self, id: TaskId, at_ms: i64) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE tasks SET deleted_at=?2, updated_at=?2
                 WHERE task_id=?1 AND deleted_at IS NULL",
                params![id.to_string(), at_ms],
            )
            .map_err(storage_err("删除任务失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(id.to_string()));
        }
        Ok(())
    }
}

impl MemberRepository for SqliteRepo<'_> {
    fn create(&self, m: &Member) -> Result<(), DomainError> {
        self.lock()
            .execute(
                "INSERT INTO members(member_id,display_name,role,created_at,deleted_at)
                 VALUES(?1,?2,?3,?4,?5)",
                params![
                    m.id.to_string(),
                    m.display_name,
                    m.role.as_str(),
                    m.created_at_ms,
                    m.deleted_at_ms
                ],
            )
            .map_err(storage_err("写入成员失败"))?;
        Ok(())
    }

    fn update(&self, m: &Member) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE members SET display_name=?2, role=?3, deleted_at=?4 WHERE member_id=?1",
                params![
                    m.id.to_string(),
                    m.display_name,
                    m.role.as_str(),
                    m.deleted_at_ms
                ],
            )
            .map_err(storage_err("更新成员失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(m.id.to_string()));
        }
        Ok(())
    }

    fn get(&self, id: MemberId) -> Result<Option<Member>, DomainError> {
        self.lock()
            .query_row(
                "SELECT * FROM members WHERE member_id=?1",
                [id.to_string()],
                map_member,
            )
            .optional()
            .map_err(storage_err("查询成员失败"))
    }

    fn list_active(&self) -> Result<Vec<Member>, DomainError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM members WHERE deleted_at IS NULL ORDER BY created_at")
            .map_err(storage_err("准备查询失败"))?;
        let rows = stmt
            .query_map([], map_member)
            .map_err(storage_err("查询成员列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_err("解析成员列表失败"))
    }
}

impl DeviceRepository for SqliteRepo<'_> {
    fn upsert(&self, d: &DeviceRecord) -> Result<(), DomainError> {
        self.lock()
            .execute(
                "INSERT INTO devices(device_id,display_name,member_id,trust_status,
                                     first_seen_at,last_seen_at,is_local)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(device_id) DO UPDATE SET
                    display_name=excluded.display_name,
                    member_id=excluded.member_id,
                    trust_status=excluded.trust_status,
                    last_seen_at=excluded.last_seen_at,
                    is_local=excluded.is_local",
                params![
                    d.device_id.to_string(),
                    d.display_name,
                    d.member_id.map(|m| m.to_string()),
                    d.trust_status.as_str(),
                    d.first_seen_at_ms,
                    d.last_seen_at_ms,
                    if d.is_local { 1 } else { 0 }
                ],
            )
            .map_err(storage_err("写入设备记录失败"))?;
        Ok(())
    }

    fn get(&self, id: DeviceId) -> Result<Option<DeviceRecord>, DomainError> {
        self.lock()
            .query_row(
                "SELECT * FROM devices WHERE device_id=?1",
                [id.to_string()],
                map_device,
            )
            .optional()
            .map_err(storage_err("查询设备失败"))
    }

    fn list(&self) -> Result<Vec<DeviceRecord>, DomainError> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT * FROM devices ORDER BY is_local DESC, first_seen_at")
            .map_err(storage_err("准备查询失败"))?;
        let rows = stmt
            .query_map([], map_device)
            .map_err(storage_err("查询设备列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage_err("解析设备列表失败"))
    }

    fn set_trust(&self, id: DeviceId, status: TrustStatus) -> Result<(), DomainError> {
        let n = self
            .lock()
            .execute(
                "UPDATE devices SET trust_status=?2 WHERE device_id=?1",
                params![id.to_string(), status.as_str()],
            )
            .map_err(storage_err("更新信任状态失败"))?;
        if n == 0 {
            return Err(DomainError::NotFound(id.to_string()));
        }
        Ok(())
    }

    fn local_device(&self) -> Result<Option<DeviceRecord>, DomainError> {
        self.lock()
            .query_row(
                "SELECT * FROM devices WHERE is_local=1 LIMIT 1",
                [],
                map_device,
            )
            .optional()
            .map_err(storage_err("查询本机设备失败"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tm_core::clock::FixedClock;
    use tm_core::member::MemberRole;
    use tm_core::repo::{ProjectRepository, TaskRepository};
    use tm_core::task::TaskStatus;

    fn store() -> SqliteStore {
        let s = SqliteStore::open_in_memory().unwrap();
        crate::migrations::migrate(&s).unwrap();
        s
    }

    // 注意：四个仓储 trait 的方法名（create/get/list_active/soft_delete）互相重叠，
    // 且 test 模块通过 `use super::*` 把它们全部引入作用域，因此这些名字必须用
    // 全限定语法（`Trait::method(&repo, ..)`）消歧，否则 E0034。

    #[test]
    fn project_roundtrip() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let p = Project::new("研发平台".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &p).unwrap();
        assert_eq!(ProjectRepository::get(&repo, p.id).unwrap(), Some(p));
    }

    #[test]
    fn list_active_excludes_soft_deleted() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let a = Project::new("A".into(), &clock).unwrap();
        let b = Project::new("B".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &a).unwrap();
        ProjectRepository::create(&repo, &b).unwrap();
        ProjectRepository::soft_delete(&repo, a.id, 2_000).unwrap();

        let ids: Vec<_> = ProjectRepository::list_active(&repo)
            .unwrap()
            .iter()
            .map(|p| p.id)
            .collect();
        assert_eq!(ids, vec![b.id]);
    }

    #[test]
    fn task_requires_existing_project() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let t = Task::new(ProjectId::new(), "孤儿任务".into(), &clock).unwrap();
        assert!(
            TaskRepository::create(&repo, &t).is_err(),
            "外键应拒绝不存在的项目"
        );
    }

    #[test]
    fn foreign_key_violation_surfaces_as_chinese_constraint_error() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let t = Task::new(ProjectId::new(), "孤儿任务".into(), &clock).unwrap();
        // 不能把 rusqlite 的英文原文 `FOREIGN KEY constraint failed` 抛给 UI。
        match TaskRepository::create(&repo, &t).unwrap_err() {
            DomainError::ConstraintViolation(msg) => {
                assert_eq!(msg, "关联的数据不存在或已被删除")
            }
            other => panic!("外键冲突应映射为 ConstraintViolation，实际为 {other:?}"),
        }
    }

    #[test]
    fn tasks_are_scoped_to_project() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let p1 = Project::new("P1".into(), &clock).unwrap();
        let p2 = Project::new("P2".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &p1).unwrap();
        ProjectRepository::create(&repo, &p2).unwrap();

        let t1 = Task::new(p1.id, "T1".into(), &clock).unwrap();
        let t2 = Task::new(p2.id, "T2".into(), &clock).unwrap();
        TaskRepository::create(&repo, &t1).unwrap();
        TaskRepository::create(&repo, &t2).unwrap();

        let in_p1: Vec<_> = repo
            .list_by_project(p1.id)
            .unwrap()
            .iter()
            .map(|t| t.id)
            .collect();
        assert_eq!(in_p1, vec![t1.id]);
    }

    #[test]
    fn member_roundtrip_and_active_filter() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(50);
        let m = Member::new("李四".into(), MemberRole::Member, &clock).unwrap();
        MemberRepository::create(&repo, &m).unwrap();
        assert_eq!(MemberRepository::get(&repo, m.id).unwrap(), Some(m.clone()));
        assert_eq!(MemberRepository::list_active(&repo).unwrap().len(), 1);
    }

    #[test]
    fn device_upsert_updates_existing_row() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let id = DeviceId::from_bytes([3u8; 32]);
        let rec = DeviceRecord {
            device_id: id,
            display_name: "本机".into(),
            member_id: None,
            trust_status: TrustStatus::Pending,
            first_seen_at_ms: 100,
            last_seen_at_ms: None,
            is_local: true,
        };
        repo.upsert(&rec).unwrap();

        let mut updated = rec.clone();
        updated.trust_status = TrustStatus::Trusted;
        updated.display_name = "本机(改)".into();
        repo.upsert(&updated).unwrap();

        assert_eq!(repo.list().unwrap().len(), 1, "upsert 不应产生重复行");
        let got = DeviceRepository::get(&repo, id).unwrap().unwrap();
        assert_eq!(got.trust_status, TrustStatus::Trusted);
        assert_eq!(repo.local_device().unwrap().unwrap().device_id, id);
    }

    #[test]
    fn task_status_persists_as_text() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let p = Project::new("P".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &p).unwrap();
        let mut t = Task::new(p.id, "T".into(), &clock).unwrap();
        t.transition_to(TaskStatus::InProgress, &clock).unwrap();
        TaskRepository::create(&repo, &t).unwrap();

        let status: String = s
            .conn()
            .query_row(
                "SELECT status FROM tasks WHERE task_id=?1",
                [t.id.to_string()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            status, "in_progress",
            "状态必须以可读文本存储，便于人工排查"
        );
        assert_eq!(
            TaskRepository::get(&repo, t.id).unwrap().unwrap().status,
            TaskStatus::InProgress
        );
    }

    #[test]
    fn project_update_rejects_soft_deleted_row_without_resurrecting() {
        let s = store();
        let repo = SqliteRepo::new(&s);
        let clock = FixedClock(1_000);
        let mut p = Project::new("P".into(), &clock).unwrap();
        ProjectRepository::create(&repo, &p).unwrap();
        ProjectRepository::soft_delete(&repo, p.id, 2_000).unwrap();
        p.name = "改名".into();
        assert!(
            ProjectRepository::update(&repo, &p).is_err(),
            "已软删除的项目不可再更新"
        );
        let reloaded = ProjectRepository::get(&repo, p.id).unwrap().unwrap();
        assert!(reloaded.is_deleted(), "更新失败不得把已删除项目复活");
        assert_eq!(reloaded.name, "P");
    }
}
