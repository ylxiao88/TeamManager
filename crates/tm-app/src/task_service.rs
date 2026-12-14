use tm_core::clock::Clock;
use tm_core::conflict::{BusinessConflict, detect};
use tm_core::device::DeviceId;
use tm_core::error::DomainError;
use tm_core::ids::{MemberId, ProjectId, TaskId};
use tm_core::repo::{ProjectRepository, TaskRepository};
use tm_core::task::{Task, TaskStatus};
use tm_storage::oplog::{EntityType, OpKind, OpLog};

/// 一次任务写操作的结果。
/// `conflicts` 非空表示**写入已成功**，但本次输入存在需要用户知晓的
/// 本地可执行提示（当前仅 `DueDateInPast`）。
///
/// **合并期冲突不在此列**：`StatusRegression` / `AssigneeReassigned`
/// 回答的是「自动合并的结果在业务上是否可接受」，只在阶段二合并远端变更时产生。
/// 在本地写入路径上报它们，等于用高等级中断提醒用户他自己的意图。
#[derive(Debug)]
pub struct WriteOutcome {
    pub task: Task,
    pub conflicts: Vec<BusinessConflict>,
}

/// 把 `detect` 的结果过滤成**本地写入路径**应当上报的冲突。
///
/// `detect` 是完整、独立的规则引擎，其中 `StatusRegression` 与
/// `AssigneeReassigned` 是**合并期规则**：它们回答的是「自动合并的结果在业务上
/// 是否可接受」，只在阶段二把远端变更合并进本地时产生。阶段一没有合并路径，
/// 这些规则只会被用户自己的主动动作触发，若在此上报，等于用高等级中断提醒
/// 用户他自己的意图，会训练用户忽略告警——而阶段二的合并复核正依赖这个通道
/// 被认真对待。因此本地写入只上报 `is_locally_actionable` 的冲突。
fn locally_actionable_conflicts(
    before: &Task,
    after: &Task,
    clock: &dyn Clock,
) -> Vec<BusinessConflict> {
    detect(before, after, clock)
        .into_iter()
        .filter(BusinessConflict::is_locally_actionable)
        .collect()
}

pub struct TaskService<'a, P: ProjectRepository, T: TaskRepository> {
    projects: &'a P,
    tasks: &'a T,
    op_log: OpLog<'a>,
    device_id: DeviceId,
    clock: &'a dyn Clock,
}

impl<'a, P: ProjectRepository, T: TaskRepository> TaskService<'a, P, T> {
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

    pub fn create(
        &self,
        project_id: ProjectId,
        title: String,
        assignee: Option<MemberId>,
    ) -> Result<Task, DomainError> {
        let project = self
            .projects
            .get(project_id)?
            .ok_or_else(|| DomainError::NotFound(project_id.to_string()))?;
        if project.is_deleted() {
            return Err(DomainError::ProjectDeleted);
        }
        let mut task = Task::new(project_id, title, self.clock)?;
        task.assignee = assignee;
        self.tasks.create(&task)?;
        self.op_log.append(
            EntityType::Task.as_str(),
            &task.id.to_string(),
            OpKind::Create,
            &serde_json::to_string(&task).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(task)
    }

    /// 变更任务状态。
    ///
    /// 必须走 `Task::transition_to` 的领域状态机：它只拒绝真正非法的流转
    /// （如从 `Cancelled` 流出），是本地动作守卫。
    /// 像「已完成被改回进行中」这类**允许但值得注意**的回归并不在这里拒绝，
    /// 而是由 `conflict::detect` 标记为业务冲突，交人工复核——两个机制分工不同。
    pub fn set_status(&self, id: TaskId, status: TaskStatus) -> Result<WriteOutcome, DomainError> {
        let before = self.load(id)?;
        let mut after = before.clone();
        after.transition_to(status, self.clock)?;
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn rename(&self, id: TaskId, title: String) -> Result<WriteOutcome, DomainError> {
        let before = self.load(id)?;
        let mut after = before.clone();
        after.rename(title, self.clock)?;
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn assign(
        &self,
        id: TaskId,
        member: Option<MemberId>,
    ) -> Result<WriteOutcome, DomainError> {
        let before = self.load(id)?;
        let mut after = before.clone();
        after.assign(member, self.clock);
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn set_due_date(
        &self,
        id: TaskId,
        due_at_ms: Option<i64>,
    ) -> Result<WriteOutcome, DomainError> {
        let before = self.load(id)?;
        let mut after = before.clone();
        after.due_at_ms = due_at_ms;
        after.updated_at_ms = self.clock.now_ms();
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn delete(&self, id: TaskId) -> Result<(), DomainError> {
        self.load(id)?;
        self.tasks.soft_delete(id, self.clock.now_ms())?;
        self.op_log.append(
            EntityType::Task.as_str(),
            &id.to_string(),
            OpKind::Delete,
            "{}",
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(())
    }

    pub fn set_description(
        &self,
        id: TaskId,
        description: Option<String>,
    ) -> Result<WriteOutcome, DomainError> {
        let before = self.load(id)?;
        let mut after = before.clone();
        after.description = description.filter(|d| !d.trim().is_empty());
        after.updated_at_ms = self.clock.now_ms();
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn set_priority(&self, id: TaskId, priority: i32) -> Result<WriteOutcome, DomainError> {
        let priority = tm_core::task::Priority::new(priority)?;
        let before = self.load(id)?;
        let mut after = before.clone();
        after.priority = priority;
        after.updated_at_ms = self.clock.now_ms();
        self.commit_update(&before, &after)?;
        Ok(WriteOutcome {
            conflicts: locally_actionable_conflicts(&before, &after, self.clock),
            task: after,
        })
    }

    pub fn list(&self, project_id: ProjectId) -> Result<Vec<Task>, DomainError> {
        self.tasks.list_by_project(project_id)
    }

    fn load(&self, id: TaskId) -> Result<Task, DomainError> {
        let task = self
            .tasks
            .get(id)?
            .ok_or_else(|| DomainError::NotFound(id.to_string()))?;
        // 已软删除的任务不可再修改，否则一次编辑就把它"复活"了
        if task.is_deleted() {
            return Err(DomainError::NotFound(id.to_string()));
        }
        Ok(task)
    }

    fn commit_update(&self, _before: &Task, after: &Task) -> Result<(), DomainError> {
        self.tasks.update(after)?;
        self.op_log.append(
            EntityType::Task.as_str(),
            &after.id.to_string(),
            OpKind::Update,
            &serde_json::to_string(after).map_err(|e| DomainError::Storage(e.to_string()))?,
            self.device_id,
            self.clock.now_ms(),
        )?;
        Ok(())
    }
}
