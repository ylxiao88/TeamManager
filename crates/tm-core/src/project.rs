use crate::clock::Clock;
use crate::error::DomainError;
use crate::ids::{MemberId, ProjectId};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    pub description: Option<String>,
    pub owner: Option<MemberId>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub deleted_at_ms: Option<i64>,
}

impl Project {
    pub fn new(name: String, clock: &dyn Clock) -> Result<Self, DomainError> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(DomainError::EmptyName);
        }
        let now = clock.now_ms();
        Ok(Self {
            id: ProjectId::new(),
            name,
            description: None,
            owner: None,
            created_at_ms: now,
            updated_at_ms: now,
            deleted_at_ms: None,
        })
    }

    pub fn is_deleted(&self) -> bool {
        self.deleted_at_ms.is_some()
    }

    pub fn rename(&mut self, name: String, clock: &dyn Clock) -> Result<(), DomainError> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err(DomainError::EmptyName);
        }
        self.name = name;
        self.updated_at_ms = clock.now_ms();
        Ok(())
    }

    /// 软删除：置 deleted_at。已删除的项目不可再删除。
    pub fn soft_delete(&mut self, clock: &dyn Clock) -> Result<(), DomainError> {
        if self.is_deleted() {
            return Err(DomainError::NotFound(self.id.to_string()));
        }
        let now = clock.now_ms();
        self.deleted_at_ms = Some(now);
        self.updated_at_ms = now;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::FixedClock;

    #[test]
    fn project_rejects_blank_name() {
        let clock = FixedClock(1);
        assert_eq!(
            Project::new("".into(), &clock).unwrap_err(),
            DomainError::EmptyName
        );
    }

    #[test]
    fn project_name_is_trimmed() {
        let clock = FixedClock(1);
        let p = Project::new("  研发平台  ".into(), &clock).unwrap();
        assert_eq!(p.name, "研发平台");
    }

    #[test]
    fn soft_delete_is_not_idempotent() {
        let clock = FixedClock(100);
        let mut p = Project::new("P".into(), &clock).unwrap();
        p.soft_delete(&clock).unwrap();
        assert!(p.is_deleted());
        assert!(p.soft_delete(&clock).is_err());
    }
}
