//! TeamManager 核心领域层。
//!
//! 本 crate 是纯领域层：包含实体（Task/Project/Member）、值对象
//! （各类 ID、DeviceId、Priority、TaskStatus 等）、业务规则、仓储 trait、
//! 授权策略 trait 以及业务冲突引擎。
//!
//! 按设计，这里不包含任何 IO、async 与数据库类型——持久化、网络与应用
//! 编排分别由 tm-storage、tm-net、tm-app 等外层 crate 承担。

pub mod authz;
pub mod clock;
pub mod conflict;
pub mod device;
pub mod error;
pub mod ids;
pub mod member;
pub mod project;
pub mod repo;
pub mod task;
