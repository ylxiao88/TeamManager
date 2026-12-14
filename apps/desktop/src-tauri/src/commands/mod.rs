pub mod device;
pub mod member;
pub mod net;
pub mod project;
pub mod task;
pub mod workgroup;

#[derive(serde::Serialize)]
pub struct AppInfo {
    version: &'static str,
    database_path: String,
    using_user_data_fallback: bool,
    recovered_from: Option<String>,
    phase: &'static str,
    log_directory: String,
    logging_error: Option<String>,
    ota_requires_system_auth: bool,
    test_data: bool,
    preview_source: Option<PreviewSource>,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct PreviewSource {
    copied_at: String,
    source_revision: u64,
}

#[tauri::command]
pub fn get_app_info(state: tauri::State<'_, crate::state::AppState>) -> AppInfo {
    let test_data = crate::test_build_label().is_some();
    let preview_source = test_data.then(|| {
        let path = state.db_path.with_file_name("preview-source.json");
        let data = std::fs::read(path).ok()?;
        if data.len() > 4096 { return None; }
        serde_json::from_slice(&data).ok()
    }).flatten();
    AppInfo {
        version: crate::test_build_label().unwrap_or(crate::ota_package::INSTALLED_VERSION),
        database_path: state.db_path.display().to_string(),
        using_user_data_fallback: state.using_user_data_fallback,
        recovered_from: state
            .recovered_from
            .as_ref()
            .map(|p| p.display().to_string()),
        phase: "工作组协作与成员直连",
        log_directory: crate::diagnostics::directory(&state.db_path)
            .display()
            .to_string(),
        logging_error: crate::diagnostics::logging_error(),
        ota_requires_system_auth: cfg!(all(target_os = "linux", target_arch = "x86_64")),
        test_data,
        preview_source,
    }
}

pub mod workspace;
