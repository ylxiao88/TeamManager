use crate::clock::Clock;
use crate::error::DomainError;
use crate::ids::MemberId;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberRole {
    Owner,
    Member,
}

impl MemberRole {
    /// 返回角色的字符串表示。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Member => "member",
        }
    }

    /// 由字符串解析成员角色，未知取值返回错误。
    pub fn parse(s: &str) -> Result<Self, DomainError> {
        match s {
            "owner" => Ok(Self::Owner),
            "member" => Ok(Self::Member),
            other => Err(DomainError::InvalidId(format!("未知成员角色：{other}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub id: MemberId,
    pub display_name: String,
    pub role: MemberRole,
    pub created_at_ms: i64,
    pub deleted_at_ms: Option<i64>,
}

impl Member {
    /// 新建成员。显示名必填（去除首尾空白后非空）。
    pub fn new(
        display_name: String,
        role: MemberRole,
        clock: &dyn Clock,
    ) -> Result<Self, DomainError> {
        let display_name = display_name.trim().to_string();
        if display_name.is_empty() {
            return Err(DomainError::EmptyName);
        }
        Ok(Self {
            id: MemberId::new(),
            display_name,
            role,
            created_at_ms: clock.now_ms(),
            deleted_at_ms: None,
        })
    }

    pub fn is_deleted(&self) -> bool {
        self.deleted_at_ms.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::FixedClock;

    #[test]
    fn member_rejects_blank_name() {
        let clock = FixedClock(1);
        assert_eq!(
            Member::new("  ".into(), MemberRole::Member, &clock).unwrap_err(),
            DomainError::EmptyName
        );
    }

    #[test]
    fn member_new_is_not_deleted() {
        let clock = FixedClock(1);
        let m = Member::new("张三".into(), MemberRole::Owner, &clock).unwrap();
        assert!(!m.is_deleted());
        assert_eq!(m.display_name, "张三");
    }

    #[test]
    fn role_roundtrips() {
        for r in [MemberRole::Owner, MemberRole::Member] {
            assert_eq!(MemberRole::parse(r.as_str()).unwrap(), r);
        }
    }
}
