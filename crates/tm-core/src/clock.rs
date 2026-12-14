use std::time::{SystemTime, UNIX_EPOCH};

/// 时间来源抽象。业务规则（如截止日期校验）依赖它，
/// 使测试可注入固定时间而不依赖真实时钟。
pub trait Clock: Send + Sync {
    /// 当前时间，Unix 毫秒。
    fn now_ms(&self) -> i64;
}

pub struct SystemClock;

impl Clock for SystemClock {
    // 系统时钟早于 1970 时按 Unix 纪元处理：Clock trait 无错误通道，退化为 0 是刻意取舍。
    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

/// 固定时钟，仅用于测试与示例。
///
/// 刻意**不加** `#[cfg(test)]`：`tm-storage` 与 `tm-app` 的集成测试
/// 编译 `tm-core` 时不带 `cfg(test)`，如果只在测试配置下暴露，
/// 那些集成测试就无法使用它。
pub struct FixedClock(pub i64);

impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_clock_returns_plausible_time() {
        // 2020-01-01 之后
        assert!(SystemClock.now_ms() > 1_577_836_800_000);
    }

    #[test]
    fn fixed_clock_is_stable() {
        let c = FixedClock(12345);
        assert_eq!(c.now_ms(), 12345);
        assert_eq!(c.now_ms(), 12345);
    }
}
