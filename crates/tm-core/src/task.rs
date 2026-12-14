use crate::clock::Clock;
use crate::error::DomainError;
use crate::ids::{MemberId, ProjectId, TaskId};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Todo,
    InProgress,
    Blocked,
    Done,
    Cancelled,
}

impl TaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Todo => "todo",
            Self::InProgress => "in_progress",
            Self::Blocked => "blocked",
            Self::Done => "done",
            Self::Cancelled => "cancelled",
        }
    }

    /// 由字符串解析任务状态，未知取值返回错误。
    pub fn parse(s: &str) -> Result<Self, DomainError> {
        match s {
            "todo" => Ok(Self::Todo),
            "in_progress" => Ok(Self::InProgress),
            "blocked" => Ok(Self::Blocked),
            "done" => Ok(Self::Done),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(DomainError::InvalidId(format!("未知任务状态：{other}"))),
        }
    }

    /// 是否允许流转到目标状态。
    ///
    /// 唯一真正的终态是 `Cancelled`：任何状态都无法从它流出（含 `Cancelled → Cancelled`）。
    /// 取消是一次刻意的放弃，被放弃的任务应由新任务取代，而不是"取消取消"。
    ///
    /// 除此之外，任意状态之间的流转都允许：`Todo` / `InProgress` / `Blocked` 三者互通
    /// （含自转），任何状态都可转入 `Done` 或 `Cancelled`，且 `Done` 也可被改回
    /// `Todo` / `InProgress` / `Blocked`（重新打开）。
    ///
    /// 重开一个已完成的任务是任务管理器的正常操作，因此这里**不**把它当作非法流转。
    /// **允许但值得注意**的回归（如「已完成」被改回「进行中」）由冲突层标记为业务冲突
    /// [`tm_core::conflict::StatusRegression`]，交人工复核。两个机制分工不同、不可混淆：
    /// - `can_transition_to` 是**本地动作守卫**：只拒绝真正非法的状态变更动作；
    /// - `conflict::detect` 是**复核触发器**：允许变更发生，但把业务上值得注意的结果
    ///   标记出来交人工判断。
    pub fn can_transition_to(self, to: Self) -> bool {
        // 只有 Cancelled 是终态：它无法流出到任何状态（含自身）；其余一律允许。
        !matches!((self, to), (TaskStatus::Cancelled, _))
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Done | Self::Cancelled)
    }
}

/// 优先级，0 最低、4 最高；默认 2（中）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "u8", into = "u8")]
pub struct Priority(u8);

impl Priority {
    pub const LOWEST: Self = Self(0);
    pub const HIGHEST: Self = Self(4);
    pub const NORMAL: Self = Self(2);

    /// 按数值构造优先级，仅接受 0..=4。
    pub fn new(v: i32) -> Result<Self, DomainError> {
        if !(0..=4).contains(&v) {
            return Err(DomainError::PriorityOutOfRange(v));
        }
        Ok(Self(v as u8))
    }

    /// 返回优先级的数值（0..=4）。
    pub fn value(&self) -> u8 {
        self.0
    }
}

impl TryFrom<u8> for Priority {
    type Error = DomainError;

    fn try_from(v: u8) -> Result<Self, Self::Error> {
        Self::new(v as i32)
    }
}

impl From<Priority> for u8 {
    fn from(p: Priority) -> u8 {
        p.0
    }
}

impl Default for Priority {
    fn default() -> Self {
        Self::NORMAL
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    pub id: TaskId,
    pub project_id: ProjectId,
    pub title: String,
    pub description: Option<String>,
    pub status: TaskStatus,
    pub priority: Priority,
    pub assignee: Option<MemberId>,
    pub due_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// 软删除时间。存在即表示已删除。
    /// 用例层必须拒绝修改已删除的任务，否则删除后的一次编辑会让它"复活"。
    pub deleted_at_ms: Option<i64>,
}

impl Task {
    /// 新建任务。标题必填（去除首尾空白后非空）。
    pub fn new(
        project_id: ProjectId,
        title: String,
        clock: &dyn Clock,
    ) -> Result<Self, DomainError> {
        let title = title.trim().to_string();
        if title.is_empty() {
            return Err(DomainError::EmptyTitle);
        }
        let now = clock.now_ms();
        Ok(Self {
            id: TaskId::new(),
            project_id,
            title,
            description: None,
            status: TaskStatus::Todo,
            priority: Priority::default(),
            assignee: None,
            due_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
            deleted_at_ms: None,
        })
    }

    pub fn is_deleted(&self) -> bool {
        self.deleted_at_ms.is_some()
    }

    /// 变更状态，非法流转返回错误且不修改自身。
    pub fn transition_to(&mut self, to: TaskStatus, clock: &dyn Clock) -> Result<(), DomainError> {
        if !self.status.can_transition_to(to) {
            return Err(DomainError::IllegalStatusTransition {
                from: self.status.as_str().to_string(),
                to: to.as_str().to_string(),
            });
        }
        self.status = to;
        self.updated_at_ms = clock.now_ms();
        Ok(())
    }

    pub fn rename(&mut self, title: String, clock: &dyn Clock) -> Result<(), DomainError> {
        let title = title.trim().to_string();
        if title.is_empty() {
            return Err(DomainError::EmptyTitle);
        }
        self.title = title;
        self.updated_at_ms = clock.now_ms();
        Ok(())
    }

    pub fn assign(&mut self, member: Option<MemberId>, clock: &dyn Clock) {
        self.assignee = member;
        self.updated_at_ms = clock.now_ms();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn todo_can_start() {
        assert!(TaskStatus::Todo.can_transition_to(TaskStatus::InProgress));
    }

    #[test]
    fn done_can_reopen_to_non_terminal_states() {
        for to in [
            TaskStatus::Todo,
            TaskStatus::InProgress,
            TaskStatus::Blocked,
        ] {
            assert!(
                TaskStatus::Done.can_transition_to(to),
                "重开已完成任务是正常操作，应被允许（回归由冲突层上报），{to:?}"
            );
        }
    }

    #[test]
    fn any_status_can_be_cancelled_except_cancelled_itself() {
        for s in [
            TaskStatus::Todo,
            TaskStatus::InProgress,
            TaskStatus::Blocked,
            TaskStatus::Done,
        ] {
            assert!(s.can_transition_to(TaskStatus::Cancelled), "{s:?} 应可取消");
        }
        assert!(!TaskStatus::Cancelled.can_transition_to(TaskStatus::Cancelled));
    }

    #[test]
    fn cancelled_is_terminal() {
        for s in [
            TaskStatus::Todo,
            TaskStatus::InProgress,
            TaskStatus::Blocked,
            TaskStatus::Done,
        ] {
            assert!(!TaskStatus::Cancelled.can_transition_to(s));
        }
    }

    /// 5×5 全量流转矩阵，逐一锁定每个有序状态对的期望结果。
    #[test]
    fn status_transition_matrix_is_exhaustive() {
        use TaskStatus::*;
        let all = [Todo, InProgress, Blocked, Done, Cancelled];
        for from in all {
            for to in all {
                // 规则：Cancelled 是唯一终态，任何状态都无法从它流出（含 Cancelled → Cancelled）；
                // 其余状态（Todo/InProgress/Blocked/Done）之间的任意流转都允许，
                // 包括重开已完成的 Done —— 回归由冲突层上报，而不是在这里拒绝。
                let expected = match from {
                    Cancelled => false,
                    Todo | InProgress | Blocked | Done => true,
                };
                assert_eq!(from.can_transition_to(to), expected, "{from:?} -> {to:?}");
            }
        }
    }

    #[test]
    fn new_task_has_todo_status() {
        let clock = crate::clock::FixedClock(1_000);
        let t = Task::new(crate::ids::ProjectId::new(), "写计划".to_string(), &clock).unwrap();
        assert_eq!(t.status, TaskStatus::Todo);
        assert_eq!(t.priority, Priority::default());
        assert_eq!(t.created_at_ms, 1_000);
        assert!(t.assignee.is_none());
    }

    #[test]
    fn task_rejects_empty_title() {
        let clock = crate::clock::FixedClock(1_000);
        let err = Task::new(crate::ids::ProjectId::new(), "   ".to_string(), &clock).unwrap_err();
        assert_eq!(err, crate::error::DomainError::EmptyTitle);
    }

    #[test]
    fn priority_rejects_out_of_range() {
        assert!(Priority::new(5).is_err());
        assert!(Priority::new(-1).is_err());
        assert_eq!(Priority::new(0).unwrap(), Priority::LOWEST);
        assert_eq!(Priority::new(4).unwrap(), Priority::HIGHEST);
    }

    #[test]
    fn priority_boundaries_and_value() {
        assert_eq!(Priority::NORMAL, Priority::new(2).unwrap());
        assert_eq!(Priority::NORMAL.value(), 2);
        assert_eq!(Priority::LOWEST.value(), 0);
        assert_eq!(Priority::HIGHEST.value(), 4);
        assert_eq!(Priority::new(1).unwrap().value(), 1);
        assert_eq!(Priority::new(3).unwrap().value(), 3);
        assert_eq!(Priority::default().value(), 2);
    }

    /// 序列化为裸整数；反序列化必须走校验，越界值被拒绝。
    #[test]
    fn priority_serde_roundtrips_and_validates() {
        assert_eq!(serde_json::to_string(&Priority::HIGHEST).unwrap(), "4");
        assert_eq!(
            serde_json::from_str::<Priority>("4").unwrap(),
            Priority::HIGHEST
        );
        assert_eq!(
            serde_json::from_str::<Priority>("0").unwrap(),
            Priority::LOWEST
        );
        assert!(serde_json::from_str::<Priority>("200").is_err());
        assert!(serde_json::from_str::<Priority>("5").is_err());
    }
}
