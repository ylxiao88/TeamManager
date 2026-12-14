use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

const EDIT_LEASE: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PresenceCell {
    pub table: String,
    pub record: String,
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child: Option<String>,
}

impl PresenceCell {
    pub(crate) fn valid(&self) -> bool {
        let identifier = |value: &str, max| {
            !value.is_empty()
                && value.len() <= max
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b':'))
        };
        matches!(
            self.table.as_str(),
            "tasks" | "projects" | "people" | "marketOpportunities" | "procurements" | "dispatches"
        ) && identifier(&self.record, 80)
            && identifier(&self.field, 80)
            && self
                .child
                .as_deref()
                .is_none_or(|id| self.table == "procurements" && identifier(id, 80))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PresenceReport {
    pub cell: PresenceCell,
    pub remaining_ms: u64,
}

pub(crate) struct PresenceLease {
    cell: PresenceCell,
    expires: Instant,
}

impl PresenceLease {
    pub(crate) fn local(cell: PresenceCell, now: Instant) -> Self {
        Self {
            cell,
            expires: now + EDIT_LEASE,
        }
    }

    pub(crate) fn received(report: PresenceReport, now: Instant) -> Option<Self> {
        let remaining = Duration::from_millis(report.remaining_ms);
        (report.cell.valid() && remaining > Duration::ZERO && remaining <= EDIT_LEASE).then(|| {
            Self {
                cell: report.cell,
                expires: now + remaining,
            }
        })
    }

    pub(crate) fn report(&self, now: Instant) -> Option<PresenceReport> {
        let remaining_ms = self.expires.saturating_duration_since(now).as_millis() as u64;
        (remaining_ms > 0).then(|| PresenceReport {
            cell: self.cell.clone(),
            remaining_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_lease_keeps_its_original_deadline_and_rejects_extra_data() {
        let now = Instant::now();
        let cell = PresenceCell {
            table: "tasks".into(),
            record: "task-a".into(),
            field: "executionNote".into(),
            child: None,
        };
        let lease = PresenceLease::local(cell.clone(), now);
        let later = now + Duration::from_secs(5);
        let report = lease.report(later).unwrap();
        assert_eq!(report.remaining_ms, 10_000);
        let received = PresenceLease::received(report, later).unwrap();
        assert!(received.report(now + EDIT_LEASE).is_none());
        assert!(
            PresenceLease::received(
                PresenceReport {
                    cell,
                    remaining_ms: 15_001
                },
                now
            )
            .is_none()
        );
        assert!(serde_json::from_value::<PresenceCell>(serde_json::json!({"table":"tasks","record":"task-a","field":"executionNote","value":"draft"})).is_err());
    }
}
