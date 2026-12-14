//! TeamManager 应用服务层。
//!
//! 用例层：把领域层（`tm-core`）的业务规则与持久化（`tm-storage`）组合起来，
//! 并保证「写入业务表」与「追加操作日志」成对出现——阶段二由操作日志
//! 构造 CRDT 变更，绕过本层直接调仓储就会丢日志。

pub mod authz_impl;
pub mod member_service;
pub mod project_service;
pub mod task_service;

pub use authz_impl::RepositoryAuthz;
pub use member_service::MemberService;
pub use project_service::{ProjectService, ProjectSummary};
pub use task_service::{TaskService, WriteOutcome};
