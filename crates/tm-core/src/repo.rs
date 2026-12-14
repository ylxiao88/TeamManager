//! 仓储接口。`tm-core` 只定义接口，实现由 `tm-storage` 提供。
//! 所有方法同步，因为底层是本地 SQLite，不存在网络等待。

use crate::device::{DeviceId, TrustStatus};
use crate::error::DomainError;
use crate::ids::{MemberId, ProjectId, TaskId};
use crate::member::Member;
use crate::project::Project;
use crate::task::Task;
use serde::{Deserialize, Serialize};

pub trait ProjectRepository: Send + Sync {
    fn create(&self, project: &Project) -> Result<(), DomainError>;
    fn update(&self, project: &Project) -> Result<(), DomainError>;
    fn get(&self, id: ProjectId) -> Result<Option<Project>, DomainError>;
    /// 不返回软删除的项目。
    fn list_active(&self) -> Result<Vec<Project>, DomainError>;
    fn soft_delete(&self, id: ProjectId, at_ms: i64) -> Result<(), DomainError>;
}

pub trait TaskRepository: Send + Sync {
    fn create(&self, task: &Task) -> Result<(), DomainError>;
    fn update(&self, task: &Task) -> Result<(), DomainError>;
    fn get(&self, id: TaskId) -> Result<Option<Task>, DomainError>;
    /// 指定项目下未删除的任务。
    fn list_by_project(&self, project_id: ProjectId) -> Result<Vec<Task>, DomainError>;
    fn soft_delete(&self, id: TaskId, at_ms: i64) -> Result<(), DomainError>;
}

pub trait MemberRepository: Send + Sync {
    fn create(&self, member: &Member) -> Result<(), DomainError>;
    fn update(&self, member: &Member) -> Result<(), DomainError>;
    fn get(&self, id: MemberId) -> Result<Option<Member>, DomainError>;
    fn list_active(&self) -> Result<Vec<Member>, DomainError>;
}

/// 本机与对端的设备记录。
pub trait DeviceRepository: Send + Sync {
    fn upsert(&self, device: &DeviceRecord) -> Result<(), DomainError>;
    fn get(&self, id: DeviceId) -> Result<Option<DeviceRecord>, DomainError>;
    fn list(&self) -> Result<Vec<DeviceRecord>, DomainError>;
    fn set_trust(&self, id: DeviceId, status: TrustStatus) -> Result<(), DomainError>;
    fn local_device(&self) -> Result<Option<DeviceRecord>, DomainError>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceRecord {
    pub device_id: DeviceId,
    pub display_name: String,
    pub member_id: Option<MemberId>,
    pub trust_status: TrustStatus,
    pub first_seen_at_ms: i64,
    pub last_seen_at_ms: Option<i64>,
    pub is_local: bool,
}

/// 设备授权变更的操作日志载荷：只声明本次真正改变的字段。
///
/// 刻意不使用整条 `DeviceRecord` 快照：快照会把 `last_seen_at_ms`（易变）、
/// `first_seen_at_ms`、`is_local`、`display_name` 一并断言进本次操作，
/// 阶段二据此生成同步变更时会带回**过期的兄弟字段**。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceTrustDelta {
    pub device_id: DeviceId,
    pub trust_status: TrustStatus,
}
