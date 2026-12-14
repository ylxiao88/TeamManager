use serde::Serialize;
use tm_core::error::DomainError;
use tm_net::NetError;

#[derive(Debug, Serialize, serde::Deserialize)]
pub struct IpcError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl IpcError {
    pub fn new(code: &str, message: impl Into<String>, retryable: bool) -> Self {
        tracing::warn!(target: "tm_desktop::diagnostics", event = "ipc_error", error_code = code);
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
        }
    }
}

impl From<DomainError> for IpcError {
    fn from(e: DomainError) -> Self {
        let code = match &e {
            DomainError::InvalidId(_) => "invalid_id",
            DomainError::EmptyName | DomainError::EmptyTitle => "empty_field",
            DomainError::IllegalStatusTransition { .. } => "illegal_transition",
            DomainError::PriorityOutOfRange(_) => "priority_range",
            DomainError::ProjectDeleted => "project_deleted",
            DomainError::NotFound(_) => "not_found",
            DomainError::Storage(_) => "storage",
            DomainError::Sync(_) => "sync",
            DomainError::Busy => "busy",
            DomainError::ConstraintViolation(_) => "constraint_violation",
            DomainError::Unauthorized(_) => "unauthorized",
        };
        Self::new(code, e.to_string(), matches!(e, DomainError::Busy))
    }
}

impl From<NetError> for IpcError {
    fn from(e: NetError) -> Self {
        Self::new(e.code(), e.user_message(), e.is_retryable())
    }
}

pub type IpcResult<T> = Result<T, IpcError>;

impl From<tm_workgroup::WorkgroupError> for IpcError {
    fn from(e: tm_workgroup::WorkgroupError) -> Self {
        use tm_workgroup::WorkgroupError;
        let (code, retryable) = match &e {
            WorkgroupError::Unauthorized => ("workgroup_unauthorized", false),
            WorkgroupError::Quarantined => ("workgroup_quarantined", false),
            WorkgroupError::AlreadyConfigured => ("workgroup_configured", false),
            WorkgroupError::Timeout => ("workgroup_timeout", true),
            WorkgroupError::Network(_) => ("workgroup_network", true),
            WorkgroupError::Storage(_) => ("workgroup_storage", false),
            WorkgroupError::Invalid(_) => ("workgroup_invalid", false),
        };
        Self::new(code, e.to_string(), retryable)
    }
}
