use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    #[error("标识格式无效：{0}")]
    InvalidId(String),
    #[error("名称不能为空")]
    EmptyName,
    #[error("标题不能为空")]
    EmptyTitle,
    #[error("任务状态不允许从 {from} 变更为 {to}")]
    IllegalStatusTransition { from: String, to: String },
    #[error("优先级必须在 0..=4 之间，实际为 {0}")]
    PriorityOutOfRange(i32),
    #[error("删除的项目下不允许新增任务")]
    ProjectDeleted,
    #[error("实体不存在：{0}")]
    NotFound(String),
    #[error("数据存储错误：{0}")]
    Storage(String),
    #[error("同步失败：{0}")]
    Sync(String),
    #[error("数据库被占用：可能有另一个程序实例正在使用它，请关闭后重试")]
    Busy,
    #[error("{0}")]
    ConstraintViolation(String),
    #[error("授权被拒绝：{0}")]
    Unauthorized(String),
}
