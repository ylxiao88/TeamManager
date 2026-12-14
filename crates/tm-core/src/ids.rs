//! 标识类型：ProjectId、TaskId、MemberId。
//!
//! 三者均为 UUIDv7 的新类型包装，提供构造、解析与序列化。

use crate::error::DomainError;
use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

macro_rules! uuid_id {
    ($name:ident) => {
        #[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(Uuid);

        impl $name {
            /// 生成新标识。使用 UUIDv7：时间有序，便于日志与分页。
            pub fn new() -> Self {
                Self(Uuid::now_v7())
            }

            pub fn parse(s: &str) -> Result<Self, DomainError> {
                Uuid::parse_str(s)
                    .map(Self)
                    .map_err(|_| DomainError::InvalidId(s.to_string()))
            }

            pub fn as_uuid(&self) -> Uuid {
                self.0
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}", self.0)
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({})", stringify!($name), self.0)
            }
        }
    };
}

uuid_id!(ProjectId);
uuid_id!(TaskId);
uuid_id!(MemberId);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_id_new_is_unique() {
        assert_ne!(ProjectId::new(), ProjectId::new());
    }

    #[test]
    fn project_id_roundtrips_through_string() {
        let id = ProjectId::new();
        assert_eq!(ProjectId::parse(&id.to_string()).unwrap(), id);
    }

    #[test]
    fn project_id_rejects_garbage() {
        assert!(ProjectId::parse("不是-uuid").is_err());
    }
}
