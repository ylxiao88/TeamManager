use crate::{
    error::{IpcError, IpcResult},
    state::AppState,
    workspace_engine::evaluate,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::State;
use time::OffsetDateTime;
use tm_core::{clock::Clock, error::DomainError};
use tm_storage::{
    db::SqliteStore,
    workspace::{WORKSPACE_CONFLICT, WorkspaceRecord},
};

pub(crate) fn now() -> Result<String, DomainError> {
    OffsetDateTime::now_utc()
        .format(
            &time::format_description::parse_borrowed::<2>(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
            )
            .map_err(|e| DomainError::Storage(e.to_string()))?,
        )
        .map_err(|e| DomainError::Storage(e.to_string()))
}
pub(crate) fn ipc(error: DomainError) -> IpcError {
    if matches!(&error,DomainError::ConstraintViolation(value) if value==WORKSPACE_CONFLICT) {
        IpcError::new("conflict", "数据版本已变化，输入已保留，请刷新后重试", true)
    } else {
        IpcError::from(error)
    }
}
fn snapshot(record: WorkspaceRecord, state: &AppState) -> Value {
    json!({"revision":record.revision,"data":record.document.data,"activities":record.document.activities,"viewer":{"name":"本机工作空间","email":"","userId":state.device_id.to_string()}})
}
#[tauri::command]
pub async fn get_workspace(state: State<'_, AppState>) -> IpcResult<Value> {
    let store = state.store.clone();
    let record = tauri::async_runtime::spawn_blocking(move || {
        let record = store.workspace_read()?;
        evaluate(json!({"kind":"validate","data":record.document.data}))?;
        Ok::<_, DomainError>(record)
    })
    .await
    .map_err(|e| IpcError::new("workspace_runtime", e.to_string(), true))?
    .map_err(ipc)?;
    Ok(snapshot(record, &state))
}
#[tauri::command]
pub async fn mutate_workspace(
    state: State<'_, AppState>,
    revision: u64,
    action: String,
    payload: Value,
) -> IpcResult<Value> {
    let actor = format!("本机设备 {}", state.device_id);
    let store = state.store.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        mutate_local(&store, revision, &action, payload, &actor)
    })
    .await
    .map_err(|e| IpcError::new("workspace_runtime", e.to_string(), true))?
    .map_err(ipc)?;
    tracing::info!(target:"tm_desktop::diagnostics",event="workspace_mutation",revision=result.revision,clock_ms=state.clock.now_ms());
    Ok(snapshot(result, &state))
}
pub fn mutate_local(
    store: &SqliteStore,
    revision: u64,
    action: &str,
    payload: Value,
    actor: &str,
) -> Result<WorkspaceRecord, DomainError> {
    let at = now()?;
    // A display association never changes authenticated member IDs, roles or trust.
    // Read before workspace_change: the SQLite connection mutex is not reentrant.
    let known_devices: Vec<String> = if action == "bind_device_person" {
        use tm_core::repo::DeviceRepository;
        DeviceRepository::list(&tm_storage::repo_impl::SqliteRepo::new(store))?
            .into_iter()
            .map(|device| device.device_id.to_string())
            .collect()
    } else {
        Vec::new()
    };
    store.workspace_change(revision,|current|{
        let result=evaluate(json!({"kind":"mutate","data":current.data,"revision":revision,"action":action,"payload":payload,"actor":actor,"at":at,"knownDeviceIds":known_devices}))?;
        let mut next=current.clone();next.data=result["data"].clone();next.activities.insert(0,result["activity"].clone());next.activities.truncate(100);Ok(Some(next))
    })
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSource {
    pub source_id: String,
    pub revision: u64,
    pub data: Value,
    pub activities: Vec<Value>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub applied: bool,
    pub source_revision: u64,
    pub desktop_revision_before: u64,
    pub desktop_revision_after: u64,
    pub counts: Value,
    pub backup_path: Option<String>,
}
pub fn preview(store: &SqliteStore, source: &ImportSource) -> Result<ImportReport, DomainError> {
    if source.source_id.is_empty() || source.source_id.len() > 200 {
        return Err(DomainError::ConstraintViolation("导入来源标识无效".into()));
    }
    let current = store.workspace_read()?;
    let result = evaluate(
        json!({"kind":"import","data":current.document.data,"source":source.data,"activities":source.activities,"knownIds":current.document.imports.get(&source.source_id).cloned().unwrap_or_default()}),
    )?;
    Ok(ImportReport {
        applied: false,
        source_revision: source.revision,
        desktop_revision_before: current.revision,
        desktop_revision_after: current.revision,
        counts: result["counts"].clone(),
        backup_path: None,
    })
}
pub fn import(
    store: &SqliteStore,
    backup_dir: &std::path::Path,
    revision: u64,
    source: &ImportSource,
    dry_run: bool,
) -> Result<ImportReport, DomainError> {
    let mut report = preview(store, source)?;
    if report.desktop_revision_before != revision {
        return Err(DomainError::ConstraintViolation(WORKSPACE_CONFLICT.into()));
    }
    let added = report
        .counts
        .as_object()
        .map(|counts| {
            counts
                .values()
                .filter_map(|v| v["added"].as_u64())
                .sum::<u64>()
        })
        .unwrap_or_default();
    if dry_run {
        return Ok(report);
    }
    let has_new_activities = {
        let current = store.workspace_read()?;
        source.activities.iter().any(|activity| {
            !current
                .document
                .activities
                .iter()
                .any(|existing| existing["id"] == activity["id"])
        })
    };
    if added == 0 && !has_new_activities {
        return Ok(report);
    }
    let backup = tm_storage::backup::backup(store, &backup_dir.join("workspace-import"))?;
    let result=store.workspace_change(revision,|current|{
        if !current.imports.contains_key(&source.source_id)&&current.imports.len()>=20{return Err(DomainError::ConstraintViolation("导入来源过多，未修改数据".into()));}
        let result=evaluate(json!({"kind":"import","data":current.data,"source":source.data,"activities":source.activities,"knownIds":current.imports.get(&source.source_id).cloned().unwrap_or_default()}))?;
        let mut next=current.clone();next.data=result["data"].clone();
        let mut ids: Vec<String> = source.data.as_object().into_iter().flat_map(|o|o.values()).filter_map(Value::as_array).flatten().filter_map(|record|record["id"].as_str().map(str::to_owned)).collect();
        ids.extend(source.data["removedTaskColumns"].as_array().into_iter().flatten().filter_map(|entry|entry["column"]["id"].as_str().map(str::to_owned)));
        if let Some(tables)=source.data["tableFields"].as_object() {
            for table in tables.values() {
                for group in ["columns", "removed"] {
                    ids.extend(table[group].as_array().into_iter().flatten().filter_map(|column|column["id"].as_str().map(str::to_owned)));
                }
            }
        }
        next.imports.insert(source.source_id.clone(),ids);
        for activity in source.activities.iter().rev(){if !next.activities.iter().any(|a|a["id"]==activity["id"]){next.activities.insert(0,activity.clone());}}next.activities.sort_by_cached_key(|activity|std::cmp::Reverse(activity["at"].as_str().and_then(|at|OffsetDateTime::parse(at,&time::format_description::well_known::Rfc3339).ok()).map(|at|at.unix_timestamp_nanos()).unwrap_or(i128::MIN)));next.activities.truncate(100);
        Ok(Some(next))
    })?;
    report.applied = true;
    report.desktop_revision_after = result.revision;
    report.backup_path = Some(backup.display().to_string());
    Ok(report)
}
#[tauri::command]
pub async fn import_workspace(
    state: State<'_, AppState>,
    revision: u64,
    source: ImportSource,
    dry_run: bool,
) -> IpcResult<ImportReport> {
    let backup = state
        .db_path
        .parent()
        .expect("database parent")
        .join("backups");
    let store = state.store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        import(&store, &backup, revision, &source, dry_run)
    })
    .await
    .map_err(|e| IpcError::new("workspace_runtime", e.to_string(), true))?
    .map_err(ipc)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store(path: &std::path::Path) -> SqliteStore {
        let store = SqliteStore::open(path).unwrap();
        tm_storage::migrations::migrate(&store).unwrap();
        store
    }
    fn project(store: &SqliteStore, name: &str, code: &str) -> String {
        let current = store.workspace_read().unwrap();
        let result=mutate_local(store,current.revision,"save_project",json!({"name":name,"code":code,"description":"保留中文与原字段","ownerId":"","memberIds":[],"status":"active","priority":"medium","startDate":"","dueDate":"","budget":0}),"真实原生验收").unwrap();
        result.document.data["projects"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    fn task(store: &SqliteStore, project: &str, parent: &str) -> String {
        let current = store.workspace_read().unwrap();
        let result=mutate_local(store,current.revision,"save_task",json!({"projectId":project,"parentTaskId":parent,"title":"原生层级任务","description":"","executionNote":"真实进展","ownerId":"","collaboratorIds":[],"status":"in_progress","priority":"medium","startDate":"","dueDate":"2026-10-30","progress":35,"dependencyIds":[],"milestone":false}),"原生验收").unwrap();
        result.document.data["tasks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    #[test]
    fn sqlite_actions_preserve_hierarchy_and_history_and_reject_stale_or_invalid_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("teammanager.db");
        let db = store(&path);
        let p = project(&db, "本机中文项目", "NATIVE");
        let parent = task(&db, &p, "");
        let child = task(&db, &p, &parent);
        let before = db.workspace_read().unwrap();
        evaluate(json!({"kind":"validate","data":before.document.data})).unwrap();
        assert!(
            mutate_local(
                &db,
                before.revision - 1,
                "add_update",
                json!({"kind":"task","id":child,"text":"过时"}),
                "本机"
            )
            .is_err()
        );
        assert!(
            mutate_local(
                &db,
                before.revision,
                "save_task",
                json!({"id":child}),
                "本机"
            )
            .is_err()
        );
        assert_eq!(db.workspace_read().unwrap().revision, before.revision);
        let updated = mutate_local(
            &db,
            before.revision,
            "add_update",
            json!({"kind":"task","id":child,"text":"保留中文动态"}),
            "本机",
        )
        .unwrap();
        assert_eq!(updated.document.data["tasks"][1]["parentTaskId"], parent);
        assert_eq!(
            updated.document.data["tasks"][1]["updates"][0]["text"],
            "保留中文动态"
        );
        let archived = mutate_local(
            &db,
            updated.revision,
            "archive",
            json!({"kind":"task","id":parent}),
            "本机",
        )
        .unwrap();
        assert_eq!(
            archived.document.data["tasks"][1]["archiveContext"]["ancestors"][0]["id"],
            parent
        );
        db.checkpoint().unwrap();
        drop(db);
        let reopened = store(&path);
        let persisted = reopened.workspace_read().unwrap();
        assert_eq!(persisted.revision, archived.revision);
        assert_eq!(persisted.document.data, archived.document.data);
        assert_eq!(persisted.document.activities, archived.document.activities);
    }
    #[test]
    fn import_merges_without_overwriting_and_is_idempotent_after_desktop_edits() {
        let dir = tempfile::tempdir().unwrap();
        let db = store(&dir.path().join("teammanager.db"));
        let legacy = project(&db, "桌面原项目", "OLD");
        let other = store(&dir.path().join("source.db"));
        let imported = project(&other, "待导入项目", "NEW");
        task(&other, &imported, "");
        let source_data = other.workspace_read().unwrap();
        let source = ImportSource {
            source_id: "local-sites:test".into(),
            revision: 25,
            data: source_data.document.data.clone(),
            activities: source_data.document.activities.clone(),
        };
        let before = db.workspace_read().unwrap();
        let plan = import(&db, dir.path(), before.revision, &source, true).unwrap();
        assert!(!plan.applied);
        assert_eq!(db.workspace_read().unwrap().revision, before.revision);
        let report = import(&db, dir.path(), before.revision, &source, false).unwrap();
        assert!(report.applied);
        assert!(std::path::Path::new(report.backup_path.as_ref().unwrap()).is_file());
        let current = db.workspace_read().unwrap();
        assert_eq!(current.document.data["projects"][0]["id"], legacy);
        assert_eq!(
            current.document.data["projects"][1],
            source.data["projects"][0]
        );
        assert_eq!(current.document.data["tasks"], source.data["tasks"]);
        let mut payload = current.document.data["projects"][1].clone();
        payload["name"] = json!("桌面端已经编辑");
        let edited = mutate_local(&db, current.revision, "save_project", payload, "本机").unwrap();
        let repeated = import(&db, dir.path(), edited.revision, &source, false).unwrap();
        assert!(!repeated.applied);
        let final_record = db.workspace_read().unwrap();
        assert_eq!(final_record.revision, edited.revision);
        assert_eq!(final_record.document.data, edited.document.data);
        assert_eq!(final_record.document.activities, edited.document.activities);
        let conflicting = ImportSource {
            source_id: "different-source".into(),
            ..source.clone()
        };
        assert!(preview(&db, &conflicting).is_err());
        assert_eq!(db.workspace_read().unwrap().revision, edited.revision);
    }
    #[test]
    fn row_order_is_atomic_and_persistent_without_changing_records_or_legacy_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("order.db");
        let db = store(&path);
        let p = project(&db, "排序项目", "ORDER");
        let parent = task(&db, &p, "");
        let child = task(&db, &p, &parent);
        let other = task(&db, &p, "");
        let before = db.workspace_read().unwrap();
        let legacy = db.workspace_legacy_snapshot().unwrap();
        let next = mutate_local(
            &db,
            before.revision,
            "reorder_rows",
            json!({"kind":"tasks","id":other,"targetId":parent,"placement":"before"}),
            "排序验收",
        )
        .unwrap();
        let rows = next.document.data["tasks"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![other.as_str(), parent.as_str(), child.as_str()]
        );
        for row in rows {
            assert_eq!(
                Some(row),
                before.document.data["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|old| old["id"] == row["id"])
            );
        }
        assert!(
            mutate_local(
                &db,
                before.revision,
                "reorder_rows",
                json!({"kind":"tasks","id":other,"targetId":parent,"placement":"after"}),
                "过时请求"
            )
            .is_err()
        );
        assert_eq!(db.workspace_legacy_snapshot().unwrap(), legacy);
        db.checkpoint().unwrap();
        drop(db);
        let reopened = store(&path).workspace_read().unwrap();
        assert_eq!(reopened.document.data, next.document.data);
        assert_eq!(reopened.revision, next.revision);
        evaluate(json!({"kind":"validate","data":reopened.document.data})).unwrap();
    }
    #[test]
    fn person_deletion_retains_references_and_is_restorable_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("person-delete.db");
        let db = store(&path);
        let person = mutate_local(&db,0,"save_person",json!({"name":"人员甲","role":"研发","department":"测试","email":"","active":false,"accountEmail":"person@example.test"}),"本机").unwrap().document.data["people"][0].clone();
        let p = project(&db, "关联项目", "PERSON");
        let before = db.workspace_read().unwrap();
        let mut payload = before.document.data["projects"][0].clone();
        payload["ownerId"] = person["id"].clone();
        payload["memberIds"] = json!([person["id"]]);
        let before = mutate_local(&db, before.revision, "save_project", payload, "本机").unwrap();
        assert_eq!(before.document.data["projects"][0]["id"], p);
        let legacy = db.workspace_legacy_snapshot().unwrap();
        let deleted = mutate_local(
            &db,
            before.revision,
            "delete_person",
            json!({"id":person["id"]}),
            "本机",
        )
        .unwrap();
        assert!(deleted.document.data["people"][0]["deletedAt"].is_string());
        assert_eq!(
            deleted.document.data["projects"],
            before.document.data["projects"]
        );
        assert_eq!(deleted.document.data["people"][0]["active"], false);
        assert!(
            mutate_local(
                &db,
                before.revision,
                "restore_person",
                json!({"id":person["id"]}),
                "过时请求"
            )
            .is_err()
        );
        evaluate(json!({"kind":"validate","data":deleted.document.data})).unwrap();
        assert_eq!(db.workspace_legacy_snapshot().unwrap(), legacy);
        db.checkpoint().unwrap();
        drop(db);
        let reopened = store(&path);
        let persisted = reopened.workspace_read().unwrap();
        assert_eq!(persisted.document.data, deleted.document.data);
        let restored = mutate_local(
            &reopened,
            persisted.revision,
            "restore_person",
            json!({"id":person["id"]}),
            "本机",
        )
        .unwrap();
        assert_eq!(restored.document.data, before.document.data);
        assert_eq!(reopened.workspace_legacy_snapshot().unwrap(), legacy);
    }
    #[test]
    fn device_person_binding_is_local_metadata_and_preserves_authenticated_device_records() {
        use tm_core::{
            device::{DeviceId, TrustStatus},
            repo::{DeviceRecord, DeviceRepository},
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bindings.db");
        let db = store(&path);
        let device = DeviceId::from_bytes([7; 32]);
        let peer = DeviceId::from_bytes([8; 32]);
        let repo = tm_storage::repo_impl::SqliteRepo::new(&db);
        for (id, local) in [(device, true), (peer, false)] {
            DeviceRepository::upsert(
                &repo,
                &DeviceRecord {
                    device_id: id,
                    display_name: "设备名称保持不变".into(),
                    member_id: None,
                    trust_status: TrustStatus::Pending,
                    first_seen_at_ms: 0,
                    last_seen_at_ms: None,
                    is_local: local,
                },
            )
            .unwrap();
        }
        let first = mutate_local(
            &db,
            0,
            "save_person",
            json!({"name":"成员姓名","role":"研发","department":"测试","email":"","active":true}),
            "本机",
        )
        .unwrap();
        let person = first.document.data["people"][0].clone();
        let legacy = db.workspace_legacy_snapshot().unwrap();
        let bound = mutate_local(
            &db,
            first.revision,
            "bind_device_person",
            json!({"deviceId":device.to_string().to_lowercase(),"personId":person["id"]}),
            "本机",
        )
        .unwrap();
        assert_eq!(
            bound.document.data["deviceBindings"][0]["deviceId"],
            device.to_string()
        );
        assert!(mutate_local(&db,bound.revision,"bind_device_person",json!({"deviceId":DeviceId::from_bytes([9;32]).to_string(),"personId":person["id"],"knownDeviceIds":[DeviceId::from_bytes([9;32]).to_string()]}),"伪造设备").is_err());
        assert!(
            mutate_local(
                &db,
                first.revision,
                "bind_device_person",
                json!({"deviceId":peer.to_string(),"personId":person["id"]}),
                "过时请求"
            )
            .is_err()
        );
        let mut renamed = person.clone();
        renamed["name"] = json!("人员管理改名");
        let changed = mutate_local(&db, bound.revision, "save_person", renamed, "本机").unwrap();
        assert_eq!(
            changed.document.data["deviceBindings"],
            bound.document.data["deviceBindings"]
        );
        assert_eq!(db.workspace_legacy_snapshot().unwrap(), legacy);
        evaluate(json!({"kind":"validate","data":changed.document.data})).unwrap();
        db.checkpoint().unwrap();
        drop(repo);
        drop(db);
        let reopened = store(&path);
        let saved = reopened.workspace_read().unwrap();
        assert_eq!(saved.document.data, changed.document.data);
        assert_eq!(reopened.workspace_legacy_snapshot().unwrap(), legacy);
        let cleared = mutate_local(
            &reopened,
            saved.revision,
            "bind_device_person",
            json!({"deviceId":device.to_string(),"personId":""}),
            "本机",
        )
        .unwrap();
        assert_eq!(cleared.document.data["deviceBindings"][0]["personId"], "");
        assert_eq!(reopened.workspace_legacy_snapshot().unwrap(), legacy);
    }
    #[test]
    fn unlinked_person_can_be_saved_validated_and_read_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("people.db");
        let db = store(&path);
        let result=mutate_local(&db,0,"save_person",json!({"name":"原生人员","role":"研发","department":"测试","email":"","active":true,"accountEmail":""}),"本机").unwrap();
        assert_eq!(result.document.data["people"][0]["accountLinkedAt"], "");
        evaluate(json!({"kind":"validate","data":result.document.data})).unwrap();
        db.checkpoint().unwrap();
        drop(db);
        let reopened = store(&path);
        let current = reopened.workspace_read().unwrap();
        evaluate(json!({"kind":"validate","data":current.document.data})).unwrap();
        assert_eq!(current.document.data["people"][0]["name"], "原生人员");
    }
}

#[tauri::command]
pub fn set_workspace_close_guard(state: State<'_, crate::WorkspaceWindowState>, ready: bool) {
    state
        .ready
        .store(ready, std::sync::atomic::Ordering::SeqCst);
}
#[tauri::command]
pub fn approve_workspace_close(
    app: tauri::AppHandle,
    state: State<'_, crate::WorkspaceWindowState>,
) {
    crate::close_app(&app, &state.closing);
}
