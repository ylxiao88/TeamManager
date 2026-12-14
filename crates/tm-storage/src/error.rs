//! rusqlite 错误到 `DomainError` 的统一翻译。
//!
//! 只有一处翻译逻辑，`repo_impl`、`oplog`、`migrations` 共用，避免各处
//! 各自 match 一遍（行为会漂移）。核心动机：`DomainError::Storage` 会原样
//! 携带 rusqlite 的**英文**消息，而 Tauri IPC 层必须给用户中文提示，
//! 所以约束冲突与「库被占用」这两类常见、可预期的错误要单独识别。

use tm_core::error::DomainError;

/// 把 rusqlite 错误翻译成对用户可读的领域错误。
///
/// - 库被占用 / 被锁 → [`DomainError::Busy`]
/// - 约束冲突 → [`DomainError::ConstraintViolation`]（中文，不回显英文原文）
/// - 其余 → `DomainError::Storage(ctx：e)`，保留上下文以便排查
pub(crate) fn map_storage_err(ctx: &str, e: rusqlite::Error) -> DomainError {
    if let rusqlite::Error::SqliteFailure(err, _) = &e {
        match err.code {
            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked => {
                return DomainError::Busy;
            }
            rusqlite::ErrorCode::ConstraintViolation => {
                return DomainError::ConstraintViolation(constraint_message(err.extended_code));
            }
            _ => {}
        }
    }
    DomainError::Storage(format!("{ctx}：{e}"))
}

/// 把约束冲突的扩展结果码翻译成面向用户的中文说明。
fn constraint_message(extended_code: i32) -> String {
    // 扩展结果码比主结果码更精确，能区分是哪种约束失败。
    match extended_code {
        rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY => "关联的数据不存在或已被删除",
        rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE => "数据重复",
        rusqlite::ffi::SQLITE_CONSTRAINT_CHECK => "字段取值不合法",
        _ => "数据不满足约束条件",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sqlite_failure(extended_code: i32) -> rusqlite::Error {
        rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(extended_code), None)
    }

    #[test]
    fn foreign_key_maps_to_chinese_constraint_error() {
        assert_eq!(
            map_storage_err(
                "写入任务失败",
                sqlite_failure(rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY)
            ),
            DomainError::ConstraintViolation("关联的数据不存在或已被删除".into())
        );
    }

    #[test]
    fn unique_maps_to_chinese_duplicate_error() {
        assert_eq!(
            map_storage_err(
                "写入项目失败",
                sqlite_failure(rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
            ),
            DomainError::ConstraintViolation("数据重复".into())
        );
    }

    #[test]
    fn check_maps_to_chinese_range_error() {
        assert_eq!(
            map_storage_err(
                "写入记录失败",
                sqlite_failure(rusqlite::ffi::SQLITE_CONSTRAINT_CHECK)
            ),
            DomainError::ConstraintViolation("字段取值不合法".into())
        );
    }

    #[test]
    fn other_constraint_maps_to_generic_chinese_error() {
        assert_eq!(
            map_storage_err(
                "写入记录失败",
                sqlite_failure(rusqlite::ffi::SQLITE_CONSTRAINT_NOTNULL)
            ),
            DomainError::ConstraintViolation("数据不满足约束条件".into())
        );
    }

    #[test]
    fn busy_maps_to_busy_variant() {
        assert_eq!(
            map_storage_err("打开数据库失败", sqlite_failure(rusqlite::ffi::SQLITE_BUSY)),
            DomainError::Busy
        );
    }

    #[test]
    fn other_errors_fall_back_to_storage_with_context() {
        let mapped = map_storage_err(
            "查询数据失败",
            sqlite_failure(rusqlite::ffi::SQLITE_CORRUPT),
        );
        match mapped {
            DomainError::Storage(msg) => assert!(msg.starts_with("查询数据失败：")),
            other => panic!("应回退到 Storage，实际为 {other:?}"),
        }
    }
}
