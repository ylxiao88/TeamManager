//! 业务冲突规则引擎。
//!
//! 与 CRDT 层完全解耦：CRDT 负责让并发写入收敛到一个确定结果，
//! 本模块负责判断「这个收敛结果在业务上是否可接受」。
//! 合并成功 ≠ 冲突已解决。

use crate::clock::Clock;
use crate::ids::{MemberId, TaskId};
use crate::task::{Task, TaskStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BusinessConflict {
    /// 已进入终态的任务被改回非终态。
    StatusRegression {
        task_id: TaskId,
        from: TaskStatus,
        to: TaskStatus,
    },
    /// 任务被改派给另一个成员（不含「取消指派」）。
    AssigneeReassigned {
        task_id: TaskId,
        from: MemberId,
        to: MemberId,
    },
    /// 截止日期被设置或修改为早于当前时间。
    DueDateInPast { task_id: TaskId, due_at_ms: i64 },
}

impl BusinessConflict {
    pub fn severity(&self) -> Severity {
        match self {
            Self::StatusRegression { .. } => Severity::High,
            Self::AssigneeReassigned { .. } => Severity::Medium,
            Self::DueDateInPast { .. } => Severity::Low,
        }
    }

    /// 该冲突是否属于「对用户本次输入的可执行反馈」。
    ///
    /// 只有这类冲突才应由**本地写入路径**上报给用户。
    /// 其余规则是**合并期规则**：它们回答的是「自动合并的结果在业务上是否可接受」，
    /// 只在阶段二把远端变更合并进本地时产生。在本地写入路径上报它们，
    /// 等于用高等级中断提醒用户他自己的意图，会导致告警疲劳。
    pub fn is_locally_actionable(&self) -> bool {
        // 阶段一里三条规则都由用户自身动作触发，但前两条问的是
        // 「这次自动合并的结果可接受吗」，是合并期规则；只有截止日期落在过去
        // 才是对用户本次输入的即时反馈。
        matches!(self, Self::DueDateInPast { .. })
    }

    pub fn task_id(&self) -> TaskId {
        match self {
            Self::StatusRegression { task_id, .. }
            | Self::AssigneeReassigned { task_id, .. }
            | Self::DueDateInPast { task_id, .. } => *task_id,
        }
    }

    /// 面向用户的中文说明。
    pub fn describe(&self) -> String {
        match self {
            Self::StatusRegression { from, to, .. } => format!(
                "任务已处于终态「{}」，被改回「{}」",
                status_label(*from),
                status_label(*to)
            ),
            Self::AssigneeReassigned { .. } => "任务负责人已被改派".to_string(),
            Self::DueDateInPast { .. } => "截止日期早于当前时间".to_string(),
        }
    }
}

fn status_label(s: TaskStatus) -> &'static str {
    match s {
        TaskStatus::Todo => "待办",
        TaskStatus::InProgress => "进行中",
        TaskStatus::Blocked => "受阻",
        TaskStatus::Done => "已完成",
        TaskStatus::Cancelled => "已取消",
    }
}

/// 对一次任务变更求值，返回全部业务冲突。
/// 按严重程度降序排列，便于 UI 优先呈现。
pub fn detect(before: &Task, after: &Task, clock: &dyn Clock) -> Vec<BusinessConflict> {
    let mut out = Vec::new();

    if before.status.is_terminal() && !after.status.is_terminal() {
        out.push(BusinessConflict::StatusRegression {
            task_id: after.id,
            from: before.status,
            to: after.status,
        });
    }

    if let (Some(from), Some(to)) = (before.assignee, after.assignee)
        && from != to
    {
        out.push(BusinessConflict::AssigneeReassigned {
            task_id: after.id,
            from,
            to,
        });
    }

    if let Some(due) = after.due_at_ms
        && Some(due) != before.due_at_ms
        && due < clock.now_ms()
    {
        out.push(BusinessConflict::DueDateInPast {
            task_id: after.id,
            due_at_ms: due,
        });
    }

    out.sort_by_key(|a| std::cmp::Reverse(a.severity()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::FixedClock;
    use crate::ids::{MemberId, ProjectId};
    use crate::task::{Priority, Task, TaskStatus};

    fn task(clock: &FixedClock) -> Task {
        Task::new(ProjectId::new(), "任务".into(), clock).unwrap()
    }

    #[test]
    fn no_conflict_for_ordinary_edit() {
        let clock = FixedClock(1_000);
        let before = task(&clock);
        let mut after = before.clone();
        after.priority = Priority::HIGHEST;
        assert!(detect(&before, &after, &clock).is_empty());
    }

    #[test]
    fn detects_status_regression_from_done() {
        let clock = FixedClock(1_000);
        let mut before = task(&clock);
        before.status = TaskStatus::Done;
        let mut after = before.clone();
        after.status = TaskStatus::InProgress;

        let found = detect(&before, &after, &clock);
        assert!(
            found
                .iter()
                .any(|c| matches!(c, BusinessConflict::StatusRegression { .. }))
        );
    }

    #[test]
    fn detects_assignee_reassignment() {
        let clock = FixedClock(1_000);
        let mut before = task(&clock);
        before.assignee = Some(MemberId::new());
        let mut after = before.clone();
        after.assignee = Some(MemberId::new());

        let found = detect(&before, &after, &clock);
        assert!(
            found
                .iter()
                .any(|c| matches!(c, BusinessConflict::AssigneeReassigned { .. }))
        );
    }

    #[test]
    fn no_conflict_when_assignee_is_only_cleared() {
        let clock = FixedClock(1_000);
        let mut before = task(&clock);
        before.assignee = Some(MemberId::new());
        let mut after = before.clone();
        after.assignee = None;
        assert!(detect(&before, &after, &clock).is_empty());
    }

    #[test]
    fn detects_due_date_in_the_past() {
        let clock = FixedClock(10_000);
        let before = task(&clock);
        let mut after = before.clone();
        after.due_at_ms = Some(5_000);
        assert!(
            detect(&before, &after, &clock)
                .iter()
                .any(|c| matches!(c, BusinessConflict::DueDateInPast { .. }))
        );
    }

    #[test]
    fn conflict_severity_ordering() {
        assert!(Severity::High > Severity::Medium);
        assert!(Severity::Medium > Severity::Low);
    }

    /// 只有 `DueDateInPast` 是本地写入路径可直接反馈给用户的冲突；
    /// 另外两条是合并期规则，不应在本地写入时打扰用户。
    #[test]
    fn only_due_date_in_past_is_locally_actionable() {
        let task_id = TaskId::new();
        let status_regression = BusinessConflict::StatusRegression {
            task_id,
            from: TaskStatus::Done,
            to: TaskStatus::InProgress,
        };
        let assignee_reassigned = BusinessConflict::AssigneeReassigned {
            task_id,
            from: MemberId::new(),
            to: MemberId::new(),
        };
        let due_date_in_past = BusinessConflict::DueDateInPast {
            task_id,
            due_at_ms: 5_000,
        };

        assert!(
            !status_regression.is_locally_actionable(),
            "状态回归是合并期规则，本地写入不应上报"
        );
        assert!(
            !assignee_reassigned.is_locally_actionable(),
            "改派负责人是合并期规则，本地写入不应上报"
        );
        assert!(
            due_date_in_past.is_locally_actionable(),
            "截止日期落在过去是对用户本次输入的即时反馈"
        );
    }

    /// 同时触发三种冲突，验证 detect 真正按严重程度降序返回。
    #[test]
    fn detect_returns_all_conflicts_ordered_by_severity() {
        let clock = FixedClock(10_000);
        let mut before = task(&clock);
        before.status = TaskStatus::Done;
        before.assignee = Some(MemberId::new());
        before.due_at_ms = Some(9_000);

        let mut after = before.clone();
        after.status = TaskStatus::Todo;
        after.assignee = Some(MemberId::new());
        after.due_at_ms = Some(5_000);

        let found = detect(&before, &after, &clock);
        assert_eq!(found.len(), 3, "应同时检出三种冲突：{found:?}");
        assert!(matches!(
            found[0],
            BusinessConflict::StatusRegression { .. }
        ));
        assert!(matches!(
            found[1],
            BusinessConflict::AssigneeReassigned { .. }
        ));
        assert!(matches!(found[2], BusinessConflict::DueDateInPast { .. }));
        assert_eq!(found[0].severity(), Severity::High);
        assert_eq!(found[1].severity(), Severity::Medium);
        assert_eq!(found[2].severity(), Severity::Low);
    }

    #[test]
    fn unchanged_due_date_does_not_re_fire() {
        let clock = FixedClock(10_000);
        let mut before = task(&clock);
        before.due_at_ms = Some(5_000);
        let after = before.clone();
        assert!(detect(&before, &after, &clock).is_empty());
    }

    #[test]
    fn assigning_from_none_is_not_a_conflict() {
        let clock = FixedClock(1_000);
        let before = task(&clock);
        let mut after = before.clone();
        after.assignee = Some(MemberId::new());
        assert!(detect(&before, &after, &clock).is_empty());
    }

    #[test]
    fn due_date_equal_to_now_is_not_a_conflict() {
        let clock = FixedClock(10_000);
        let before = task(&clock);
        let mut after = before.clone();
        after.due_at_ms = Some(10_000);
        assert!(detect(&before, &after, &clock).is_empty());
    }
}
