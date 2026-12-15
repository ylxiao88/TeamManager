use tm_core::clock::Clock;
use tm_core::device::DeviceId;
use tm_core::error::DomainError;
use tm_core::ids::{MemberId, ProjectId};
use tm_core::project::Project;
use tm_core::repo::{ProjectRepository, TaskRepository};
use tm_storage::oplog::{EntityType, OpKind, OpLog};

/// 项目用例。所有写操作在业务表与操作日志之间保持一致。
pub struct ProjectService<'a, P: ProjectRepository, T: TaskRepository> {
    projects: &'a P,
    tasks: &'a T,
    op_log: OpLog<'a>,
    device_id: DeviceId,
    clock: &'a dyn Clock,
}

/// 项目列表项，附任务统计，供 UI 直接渲染。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectSummary {
    pub project: Project,
    pub task_count: usize,
    pub done_count: usize,
}

impl<'a, P: ProjectRepository, T: TaskRepository> ProjectService<'a, P, T> {
    pub fn new(
        projects: &'a P,
        tasks: &'a T,
        store: &'a tm_storage::db::SqliteStore,
        device_id: DeviceId,
        clock: &'a dyn Clock,
    ) -> Self {
        Self {
            projects,
            tasks,
            op_log: OpLog::new(store),
            device_id,
            clock,
        }
    }

    pub fn create(&self, name: String, owner: Option<MemberId>) -> Result<Project, DomainError> {
        let mut p = Project::new(name, self.clock)?;
        p.owner = owner;
        self.projects.create(&p)?;
        self.op_log.append(
            EntityType::Project.as_str(),
            &p.id.to_string(),
            OpKind::Create,
            &serde_json::to_string(&p).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(p)
    }

    pub fn rename(&self, id: ProjectId, name: String) -> Result<Project, DomainError> {
        let mut p = self
            .projects
            .get(id)?
            .ok_or_else(|| DomainError::NotFound(id.to_string()))?;
        // 已软删除的项目不可再修改，否则会向同步日志写入已删实体的变更。
        if p.is_deleted() {
            return Err(DomainError::NotFound(id.to_string()));
        }
        p.rename(name, self.clock)?;
        self.projects.update(&p)?;
        self.record_update(&p)?;
        Ok(p)
    }

    pub fn delete(&self, id: ProjectId) -> Result<(), DomainError> {
        let p = self
            .projects
            .get(id)?
            .ok_or_else(|| DomainError::NotFound(id.to_string()))?;
        self.projects.soft_delete(id, self.clock.now_ms())?;
        self.op_log.append(
            EntityType::Project.as_str(),
            &p.id.to_string(),
            OpKind::Delete,
            "{}",
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(())
    }

    /// 设置项目描述。
    ///
    /// 必须走这条路径而不是直接调仓储 `update`：任何绕过本服务的写入
    /// 都会漏掉操作日志，阶段二生成 CRDT 变更时就会丢失这次修改。
    pub fn set_description(
        &self,
        id: ProjectId,
        description: Option<String>,
    ) -> Result<Project, DomainError> {
        let mut p = self
            .projects
            .get(id)?
            .ok_or_else(|| DomainError::NotFound(id.to_string()))?;
        if p.is_deleted() {
            return Err(DomainError::NotFound(id.to_string()));
        }
        p.description = description.filter(|d| !d.trim().is_empty());
        p.updated_at_ms = self.clock.now_ms();
        self.projects.update(&p)?;
        self.record_update(&p)?;
        Ok(p)
    }

    pub fn list_with_stats(&self) -> Result<Vec<ProjectSummary>, DomainError> {
        let mut out = Vec::new();
        for project in self.projects.list_active()? {
            let tasks = self.tasks.list_by_project(project.id)?;
            let done_count = tasks
                .iter()
                .filter(|t| t.status == tm_core::task::TaskStatus::Done)
                .count();
            out.push(ProjectSummary {
                project,
                task_count: tasks.len(),
                done_count,
            });
        }
        Ok(out)
    }

    fn record_update(&self, p: &Project) -> Result<(), DomainError> {
        self.op_log.append(
            EntityType::Project.as_str(),
            &p.id.to_string(),
            OpKind::Update,
            &serde_json::to_string(p).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(())
    }
}
