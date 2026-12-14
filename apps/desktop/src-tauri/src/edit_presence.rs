use crate::{
    error::{IpcError, IpcResult},
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tauri::State;
use tm_core::{clock::Clock, device::DeviceId, ids::ProjectId};
use tm_workgroup::{ContentPeer, PresenceCell, PresenceReport};

static NAS_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn next_sequence(state: &AppState) -> u64 {
    let now = state.clock.now_ms().max(0) as u64;
    NAS_SEQUENCE.fetch_max(now, Ordering::Relaxed);
    NAS_SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1
}

fn workspace(state: &AppState, peer: &ContentPeer) -> IpcResult<Option<Value>> {
    if peer.is_admin {
        Ok(state
            .store
            .shared_workspace_read(&peer.group_id)?
            .map(|record| record.document.data))
    } else {
        Ok(crate::collaboration::confirmed_base(state, peer)?
            .and_then(|mut base| base.as_object_mut()?.remove("data")))
    }
}

fn rows<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn record<'a>(value: &'a Value, key: &str, id: &str) -> Option<&'a Value> {
    rows(value, key).find(|row| row["id"].as_str() == Some(id))
}

fn live(row: &Value) -> bool {
    row["deletedAt"].is_null() && row["archivedAt"].is_null() && row["archived"] != true
}

fn canonical_uuid(value: &str) -> bool {
    ProjectId::parse(value).is_ok_and(|id| id.to_string() == value)
}

fn valid_location(data: &Value, cell: &PresenceCell, device: DeviceId) -> bool {
    let table = cell.table.as_str();
    let field = cell.field.as_str();
    if !canonical_uuid(&cell.record) {
        return false;
    }
    let Some(row) = record(data, table, &cell.record).filter(|row| live(row)) else {
        return false;
    };
    if matches!(table, "tasks" | "procurements")
        && row["projectId"]
            .as_str()
            .and_then(|id| record(data, "projects", id))
            .is_none_or(|project| !live(project))
    {
        return false;
    }
    if let Some(child) = &cell.child
        && (table != "procurements" || record(row, "steps", child).is_none())
    {
        return false;
    }
    if let Some(id) = field.strip_prefix("custom:") {
        if !canonical_uuid(id) {
            return false;
        }
        return if table == "tasks" {
            record(data, "taskCustomColumns", id).is_some()
        } else {
            matches!(
                table,
                "people" | "projects" | "procurements" | "marketOpportunities"
            ) && record(&data["tableFields"][table], "columns", id).is_some()
        };
    }
    match (table, cell.child.is_some()) {
        ("tasks", false) => {
            matches!(
                field,
                "title"
                    | "description"
                    | "executionNote"
                    | "ownerId"
                    | "collaboratorIds"
                    | "dates"
                    | "parentTaskId"
                    | "progress"
            ) || field == "riskLevel" && data["taskRiskColumn"] == true
        }
        ("projects", false) => matches!(
            field,
            "name"
                | "code"
                | "status"
                | "ownerId"
                | "dates"
                | "budget"
                | "priority"
                | "description"
                | "progress"
        ),
        ("people", false) => matches!(field, "name" | "role" | "department" | "active"),
        ("marketOpportunities", false) => matches!(
            field,
            "customer" | "requirement" | "ownerIds" | "status" | "counterpart" | "importance"
        ),
        ("procurements", false) => matches!(
            field,
            "title" | "status" | "ownerId" | "amount" | "dueDate" | "supplier" | "description"
        ),
        ("procurements", true) => {
            matches!(field, "name" | "status" | "ownerId" | "dueDate" | "note")
        }
        ("dispatches", false) => {
            let id = device.to_string();
            let (person, _) = crate::group_content::actor(data, &id);
            let is_issuer = person.is_some() && person == row["issuerId"].as_str();
            let is_owner = person.is_some_and(|id| {
                if let Some(owners) = row["ownerIds"].as_array() {
                    owners.iter().any(|owner| owner.as_str() == Some(id))
                } else {
                    row["ownerId"].as_str() == Some(id)
                }
            });
            row["stage"] != "closed"
                && (is_issuer && matches!(field, "goal" | "ownerIds" | "dueDate")
                    || field == "execution" && (is_issuer || is_owner))
        }
        _ => false,
    }
}

#[derive(Deserialize)]
struct NasPresence {
    device: DeviceId,
    #[serde(flatten)]
    report: NasPresenceReport,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NasPresenceReport {
    cell: PresenceCell,
    remaining_ms: u64,
}

#[derive(Deserialize)]
struct NasResponse {
    editing: Vec<NasPresence>,
}

async fn fetch_nas(
    state: &AppState,
    group: &str,
    cell: Option<&PresenceCell>,
    sequence: Option<u64>,
) -> Option<Vec<(DeviceId, PresenceReport)>> {
    if !state.nas.sync_enabled() {
        return None;
    }
    let mut request = serde_json::json!({"device":state.device_id});
    if let Some(sequence) = sequence {
        request["cell"] = serde_json::to_value(cell).ok()?;
        request["sequence"] = sequence.into();
    }
    let started = Instant::now();
    let body = serde_json::to_vec(&request).ok()?;
    let connection = state.nas.update_connection(state).await.ok()??;
    if !state.nas.sync_current(&connection, group) {
        return None;
    }
    let mut response = connection
        .device_authenticated(
            &state.device_key,
            reqwest::Method::POST,
            &["presence", group],
            &body,
        )
        .await
        .ok()?
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let entries: NasResponse = serde_json::from_slice(&bytes).ok()?;
    if !state.nas.sync_current(&connection, group) || entries.editing.len() > 128 {
        return None;
    }
    let elapsed_ms = started.elapsed().as_millis() as u64;
    Some(
        entries
            .editing
            .into_iter()
            .filter_map(|entry| {
                let remaining_ms = entry.report.remaining_ms;
                (remaining_ms <= 15_000 && remaining_ms > elapsed_ms).then(|| {
                    (
                        entry.device,
                        PresenceReport {
                            cell: entry.report.cell,
                            remaining_ms: remaining_ms.saturating_sub(elapsed_ms),
                        },
                    )
                })
            })
            .collect(),
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Editor {
    device: DeviceId,
    name: String,
    cell: PresenceCell,
    remaining_ms: u64,
}

#[tauri::command]
pub(crate) async fn edit_presence_exchange(
    state: State<'_, AppState>,
    group: String,
    cell: Option<PresenceCell>,
    update: bool,
) -> IpcResult<Vec<Editor>> {
    use std::sync::atomic::Ordering::Acquire;

    if state.workspace_sync_stopping.load(Acquire) {
        return Ok(Vec::new());
    }
    let sequence = update.then(|| next_sequence(&state));
    let peer = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if peer.group_id != group {
        return Ok(Vec::new());
    }
    let cell = if let Some(cell) = cell {
        workspace(&state, &peer)?
            .filter(|data| valid_location(data, &cell, peer.device_id))
            .map(|_| cell)
    } else {
        None
    };
    let sequence = if let Some(sequence) = sequence {
        state
            .workgroup
            .set_edit_presence(&group, sequence, cell.clone())
            .await
            .map_err(IpcError::from)?
            .then_some(sequence)
    } else {
        None
    };
    let nas = tokio::time::timeout(
        Duration::from_millis(1800),
        fetch_nas(&state, &group, cell.as_ref(), sequence),
    )
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    let current = state
        .workgroup
        .local_content_peer()
        .map_err(IpcError::from)?;
    if current.group_id != group || state.workspace_sync_stopping.load(Acquire) {
        return Ok(Vec::new());
    }
    let direct = state
        .workgroup
        .peer_edit_presence(&group)
        .unwrap_or_default();
    if nas.is_empty() && direct.is_empty() {
        return Ok(Vec::new());
    }
    let Some(data) = workspace(&state, &current)? else {
        return Ok(Vec::new());
    };
    let roster = state.workgroup.sync_roster().map_err(IpcError::from)?;
    if roster.roster.group_id != group {
        return Ok(Vec::new());
    }
    let mut editors = BTreeMap::<String, Editor>::new();
    for (device, report) in nas.into_iter().chain(direct) {
        if device == current.device_id
            || !current.active_devices.contains(&device)
            || !valid_location(&data, &report.cell, device)
        {
            continue;
        }
        if let Some(member) = roster.active_member(device) {
            let device_id = device.to_string();
            let (person, name) = crate::group_content::actor(&data, &device_id);
            if editors
                .get(&device_id)
                .is_some_and(|editor| editor.remaining_ms > report.remaining_ms)
            {
                continue;
            }
            editors.insert(
                device_id,
                Editor {
                    device,
                    name: person.map_or(member.name.as_str(), |_| name).to_owned(),
                    cell: report.cell,
                    remaining_ms: report.remaining_ms,
                },
            );
        }
    }
    Ok(editors.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ROW: &str = "e52573fe-fd0d-4373-bd58-605718e849a9";
    const PROJECT: &str = "33242f58-cdf2-4e4f-a286-a99ff5f8d21f";
    const FIELD: &str = "40d194b6-80c3-46e0-9c6c-19179c59fb89";

    fn cell(table: &str, field: &str) -> PresenceCell {
        PresenceCell {
            table: table.into(),
            record: ROW.into(),
            field: field.into(),
            child: None,
        }
    }

    #[test]
    fn presence_requires_current_shared_records_and_fields() {
        let device = DeviceId::from_bytes([1; 32]);
        let mut shared = json!({
            "projects":[{"id":PROJECT}], "tasks":[{"id":ROW,"projectId":PROJECT}], "people":[{"id":ROW}],
            "taskCustomColumns":[{"id":FIELD}], "taskRiskColumn":true,
        });
        assert!(valid_location(
            &shared,
            &cell("tasks", "executionNote"),
            device
        ));
        assert!(valid_location(
            &shared,
            &cell("tasks", &format!("custom:{FIELD}")),
            device
        ));
        assert!(valid_location(&shared, &cell("tasks", "riskLevel"), device));
        assert!(!valid_location(
            &shared,
            &cell("people", "accountEmail"),
            device
        ));
        assert!(!valid_location(&shared, &cell("people", "email"), device));
        assert!(!valid_location(&shared, &cell("local", "title"), device));
        shared["taskCustomColumns"] = json!([]);
        assert!(!valid_location(
            &shared,
            &cell("tasks", &format!("custom:{FIELD}")),
            device
        ));
        shared["projects"][0]["archived"] = json!(true);
        assert!(!valid_location(
            &shared,
            &cell("tasks", "executionNote"),
            device
        ));
    }

    #[test]
    fn dispatch_presence_uses_shared_device_binding_and_edit_role() {
        let issuer = DeviceId::from_bytes([1; 32]);
        let owner = DeviceId::from_bytes([2; 32]);
        let viewer = DeviceId::from_bytes([3; 32]);
        let shared = json!({
            "dispatches":[{"id":ROW,"issuerId":"issuer","ownerIds":["owner"],"stage":"active"}],
            "deviceBindings":[{"deviceId":issuer,"personId":"issuer"},{"deviceId":owner,"personId":"owner"}],
        });
        assert!(valid_location(
            &shared,
            &cell("dispatches", "dueDate"),
            issuer
        ));
        assert!(valid_location(
            &shared,
            &cell("dispatches", "execution"),
            owner
        ));
        assert!(!valid_location(&shared, &cell("dispatches", "goal"), owner));
        assert!(!valid_location(
            &shared,
            &cell("dispatches", "execution"),
            viewer
        ));
    }

    #[test]
    fn nas_response_contains_only_identity_and_presence_lease() {
        let device = DeviceId::from_bytes([1; 32]);
        let mut answer = json!({"editing":[{"device":device,"cell":cell("tasks","title"),"remainingMs":10_000}]});
        assert!(serde_json::from_value::<NasResponse>(answer.clone()).is_ok());
        answer["editing"][0]["cell"]["text"] = json!("draft");
        assert!(serde_json::from_value::<NasResponse>(answer).is_err());
    }
}
