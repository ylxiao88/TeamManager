//! TeamManager 的 P2P 网络层。
//!
//! 职责边界：本 crate 只负责「建立一条经过双向身份认证的连接」，
//! 不持有数据库、不实现同步调度、不负责重连。所有入站数据在建立
//! `Session` 之前必须通过三重校验（见 `session` 模块文档）。

pub mod endpoint;
pub mod error;
pub mod protocol;
pub mod session;

pub use endpoint::{
    RelayPolicy, bind_endpoint, device_id_from_endpoint_id, endpoint_id_from_device_id,
};
pub use error::NetError;
pub use session::{Node, Session};
