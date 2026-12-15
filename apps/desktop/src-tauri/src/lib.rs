#[cfg(feature = "acceptance")]
mod acceptance;
mod collaboration;
pub mod commands;
mod database_location;
mod diagnostics;
pub mod error;
mod group_content;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod linux_ota_install;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub use linux_ota_install::run_if_requested as run_linux_ota_helper;
mod nas;
mod edit_presence;
mod network_diagnostics;
mod operating_system;
mod ota;
mod ota_package;
pub mod state;
mod workspace_engine;
mod workspace_sync;
mod workspace_transfer;

use state::AppState;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager};

pub struct WorkspaceWindowState {
    ready: AtomicBool,
    closing: Arc<AtomicBool>,
}
fn request_window_close(app: &tauri::AppHandle, closing: &Arc<AtomicBool>) {
    if app
        .state::<WorkspaceWindowState>()
        .ready
        .load(Ordering::SeqCst)
        && app.emit("workspace-close-requested", ()).is_ok()
    {
        return;
    }
    close_app(app, closing);
}

pub fn show_error(message: &str) {
    tracing::error!(target: "tm_desktop::diagnostics", event = "app_error_dialog");
    eprintln!("{message}");
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(
                hwnd: *mut std::ffi::c_void,
                text: *const u16,
                caption: *const u16,
                flags: u32,
            ) -> i32;
        }
        let text: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
        let caption: Vec<u16> = "工业AI团队工作台".encode_utf16().chain(Some(0)).collect();
        // Only an app-local error dialog; never changes system input or permissions.
        unsafe {
            MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
        }
    }
}

fn close_app(app: &tauri::AppHandle, closing: &Arc<AtomicBool>) {
    if closing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    let closing = Arc::clone(closing);
    tauri::async_runtime::spawn(async move {
        match app.state::<AppState>().shutdown().await {
            Ok(()) => app.exit(0),
            Err(e) => {
                show_error(&format!(
                    "退出备份或数据检查失败，已保留窗口：{}。请排查磁盘空间后重试。",
                    e.message
                ));
                closing.store(false, Ordering::SeqCst);
            }
        }
    });
}

#[cfg(feature = "acceptance")]
fn acceptance_directory(
    candidate: &std::path::Path,
    protected: &[&std::path::Path],
) -> std::io::Result<std::path::PathBuf> {
    if !candidate.is_absolute() {
        return Err(std::io::Error::other("验收目录必须为独立绝对路径"));
    }
    let normalized = |path: &std::path::Path| {
        path.to_string_lossy()
            .replace('/', "\\")
            .trim_start_matches(r"\\?\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    let within = |candidate: &std::path::Path, root: &std::path::Path| {
        let candidate = normalized(candidate);
        let root = normalized(root);
        candidate == root || candidate.starts_with(&(root + "\\"))
    };
    let protected = protected
        .iter()
        .map(|root| resolve_acceptance_path(root))
        .collect::<std::io::Result<Vec<_>>>()?;
    let check = |path: &std::path::Path| {
        if protected.iter().any(|root| within(path, root) || within(root, path)) {
            Err(std::io::Error::other("验收目录不能指向正式数据或安装目录"))
        } else {
            Ok(())
        }
    };
    let candidate = resolve_acceptance_path(candidate)?;
    check(&candidate)?;
    std::fs::create_dir_all(&candidate)?;
    let candidate = candidate.canonicalize()?;
    check(&candidate)?;
    for entry in std::fs::read_dir(&candidate)? {
        let entry = entry?;
        let info = std::fs::symlink_metadata(entry.path())?;
        let linked = info.file_type().is_symlink();
        #[cfg(windows)]
        let linked = linked || std::os::windows::fs::MetadataExt::file_attributes(&info) & 0x400 != 0;
        if linked {
            return Err(std::io::Error::other("验收数据目录中的文件和子目录须为独立副本"));
        }
    }
    Ok(candidate)
}

#[cfg(feature = "acceptance")]
fn resolve_acceptance_path(path: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    use std::path::Component;
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(std::io::Error::other("验收路径须为规范的绝对路径"));
    }
    for parent in path.ancestors() {
        if parent.try_exists()? {
            return Ok(parent.canonicalize()?.join(path.strip_prefix(parent).map_err(std::io::Error::other)?));
        }
    }
    Err(std::io::Error::other("无法确定验收目录的位置"))
}

#[cfg(feature = "acceptance")]
fn acceptance_install_fixture(test_dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    let root = test_dir.join("install-fixture");
    let data = root.join("data");
    for directory in [&root, &data] {
        match std::fs::symlink_metadata(directory) {
            Ok(_) if directory.canonicalize()? != *directory => {
                return Err(std::io::Error::other("验收安装目录不能是链接或别名"));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(data)
}

pub(crate) fn test_build_label() -> Option<&'static str> {
    #[cfg(feature = "acceptance")]
    {
        option_env!("TM_TEST_BUILD_LABEL")
    }
    #[cfg(not(feature = "acceptance"))]
    {
        None
    }
}

/// 日志目录必须与状态实际使用的数据库目录保持一致。
/// 安装模式下数据库位于 `<安装目录>/data`，而不是旧的 `%LOCALAPPDATA` 目录。
fn production_log_dir(legacy: &std::path::Path) -> std::path::PathBuf {
    crate::database_location::data_directory(legacy)
        .map(|data| data.join("logs"))
        .unwrap_or_else(|_| legacy.join("logs"))
}

pub fn run() {
    // A regular build must reject the test flag before opening data or credentials.
    #[cfg(not(feature = "acceptance"))]
    if std::env::args().any(|arg| arg == "--acceptance") {
        eprintln!("此程序未启用 acceptance 功能，已拒绝验收启动");
        std::process::exit(2);
    }
    let preview_args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if test_build_label().is_some()
        && (preview_args.len() != 1 || preview_args[0] != "--acceptance") {
        show_error("请通过测试版启动脚本打开 TeamManager。");
        std::process::exit(2);
    }
    if let Some(result) = workspace_transfer::run_if_requested() {
        match result {
            Ok(report) => println!("{}", report),
            Err(error) => {
                eprintln!("{}", error);
                std::process::exit(1);
            }
        }
        return;
    }
    let closing = Arc::new(AtomicBool::new(false));
    let app = tauri::Builder::default()
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                if let Some(state) = webview.try_state::<WorkspaceWindowState>() {
                    state.ready.store(false, Ordering::SeqCst);
                }
            }
        })
        .manage(WorkspaceWindowState {
            ready: AtomicBool::new(false),
            closing: closing.clone(),
        })
        .setup(|app| {
            #[cfg(feature = "acceptance")]
            let mut test_webview = None;
            let initialized = (|| -> Result<AppState, Box<dyn std::error::Error>> {
                let dir = app.path().local_data_dir()?.join("TeamManager");
                #[cfg(not(feature = "acceptance"))]
                let state = {
                    diagnostics::init(&production_log_dir(&dir), "production");
                    AppState::bootstrap_installed(&dir).map_err(std::io::Error::other)?
                };
                #[cfg(feature = "acceptance")]
                let state = if std::env::args().any(|arg| arg == "--acceptance") {
                    use tm_identity::store::{MemoryKeyProvider, SecretKeyProvider};
                    let test_dir = std::env::var("TM_ACCEPTANCE_DIR")
                        .map_err(|_| std::io::Error::other("验收模式必须指定独立数据目录"))?;
                    let app_data = app.path().app_local_data_dir()?;
                    let installed = database_location::registered_install_root().map_err(std::io::Error::other)?;
                    let mut protected = vec![dir.as_path(), app_data.as_path()];
                    protected.extend(installed.as_deref());
                    let test_dir = acceptance_directory(std::path::Path::new(&test_dir), &protected)?;
                    let webview = test_dir.join("webview");
                    if let Some(overridden) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
                        && resolve_acceptance_path(std::path::Path::new(&overridden))? != resolve_acceptance_path(&webview)?
                    {
                        return Err(std::io::Error::other("WebView2 验收目录必须在对应的测试数据目录下").into());
                    }
                    test_webview = Some(webview);
                    diagnostics::init(&test_dir.join("logs"), "acceptance");
                    let keys = MemoryKeyProvider::new();
                    let seed = match std::env::var("TM_ACCEPTANCE_SLOT").as_deref() {
                        Ok("B") => [43; 32],
                        Ok("C") => [44; 32],
                        Ok("D") => [45; 32],
                        _ => [42; 32],
                    };
                    // Public test identities; never compiled into the normal production binary.
                    keys.store(&tm_identity::device_key::DeviceKey::from_seed_bytes(&seed))
                        .map_err(std::io::Error::other)?;
                    let mut config = tm_workgroup::NetworkConfig {
                        bind_ip: std::net::Ipv6Addr::LOCALHOST,
                        advertised_ip: Some(std::net::Ipv6Addr::LOCALHOST),
                        allow_loopback: true,
                        ..Default::default()
                    };
                    // Explicitly test the production address policy without real credentials.
                    if std::env::var("TM_ACCEPTANCE_NETWORK_PROFILE").as_deref()
                        == Ok("no-global-ipv6")
                    {
                        config.bind_ip = std::net::Ipv6Addr::UNSPECIFIED;
                        config.advertised_ip = None;
                        config.allow_loopback = false;
                    }
                    let secrets = Arc::new(acceptance::AcceptanceSecrets(test_dir.clone()));
                    let destination = if std::env::var("TM_ACCEPTANCE_STORAGE_PROFILE").as_deref()
                        == Ok("installation")
                    {
                        acceptance_install_fixture(&test_dir)?
                    } else {
                        test_dir.clone()
                    };
                    AppState::bootstrap_for_location(
                        &test_dir,
                        &destination,
                        &keys,
                        secrets,
                        config,
                    )
                    .map_err(std::io::Error::other)?
                } else {
                    diagnostics::init(&production_log_dir(&dir), "production");
                    AppState::bootstrap_installed(&dir).map_err(std::io::Error::other)?
                };
                Ok(state)
            })();
            match initialized {
                Ok(state) => {
                    tracing::info!(target: "tm_desktop::diagnostics", event = "app_ready");
                    let workgroup = Arc::clone(&state.workgroup);
                    app.manage(state);
                    tauri::async_runtime::spawn(collaboration::run_workspace_sync(app.handle().clone()));
                    tauri::async_runtime::spawn(nas::run_backups(app.handle().clone()));
                    let window = app
                        .config()
                        .app
                        .windows
                        .first()
                        .ok_or_else(|| std::io::Error::other("缺少主窗口配置"));
                    if let Err(error) = window.and_then(|config| {
                        let builder=tauri::WebviewWindowBuilder::from_config(app.handle(), config)
                            .map_err(std::io::Error::other)?;
                        #[cfg(feature = "acceptance")]
                        let builder=match test_webview {
                            Some(path)=>builder.data_directory(path),
                            None=>builder,
                        };
                        builder.build().map_err(std::io::Error::other)
                    }) {
                        show_error(&format!("启动失败，无法打开主窗口：{error}"));
                        std::process::exit(1);
                    }
                    if workgroup.has_group() {
                        let handle = app.handle().clone();
                        tauri::async_runtime::spawn(async move {
                            let Ok(_permit) = handle.state::<AppState>().nas.member_permit().await else { return };
                            // Connection failures belong to the status UI; local data remains usable.
                            if let Err(e) = workgroup.start().await {
                                workgroup.record_error(e.to_string());
                            }
                        });
                    }
                }
                Err(e) => {
                    tracing::error!(target: "tm_desktop::diagnostics", event = "app_start_failed");
                    // Tauri runs setup later and otherwise panics on its error result.
                    show_error(&format!("启动失败，已中止启动：{e}"));
                    std::process::exit(1);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_info,
            commands::workspace::get_workspace,
            commands::workspace::mutate_workspace,
            commands::workspace::import_workspace,
            commands::workspace::set_workspace_close_guard,
            commands::workspace::approve_workspace_close,
            group_content::get_shared_workspace,
            group_content::initialize_shared_workspace,
            group_content::edit_shared_workspace,
            collaboration::offline_workspace,
            collaboration::save_offline_edit,
            collaboration::save_workspace_action,
            collaboration::read_workspace_sync,
            collaboration::discard_offline_edits,
            workspace_sync::accept_workspace_team_value,
            workspace_sync::withdraw_workspace_edit,
            edit_presence::edit_presence_exchange,
            collaboration::post_group_message,
            collaboration::list_group_messages,
            group_content::import_local_market,
            ota::check_group_update,
            ota::download_group_update,
            ota::install_group_update,
            ota::open_update_publish_folder,
            nas::get_nas_status,
            nas::set_communication_paused,
            nas::save_nas_settings,
            nas::test_nas_connection,
            nas::retry_nas_sync,
            nas::clear_nas_settings,
            nas::backup_to_nas_now,
            network_diagnostics::get_network_diagnostics,
            network_diagnostics::open_log_directory,
            commands::project::list_projects,
            commands::project::create_project,
            commands::project::rename_project,
            commands::project::set_project_description,
            commands::project::delete_project,
            commands::task::list_tasks,
            commands::task::create_task,
            commands::task::set_task_status,
            commands::task::rename_task,
            commands::task::delete_task,
            commands::task::set_task_due_date,
            commands::task::set_task_assignee,
            commands::task::set_task_description,
            commands::task::set_task_priority,
            commands::device::get_local_device,
            commands::device::list_devices,
            commands::device::register_peer_device,
            commands::device::set_device_trust,
            commands::device::bind_device_member,
            commands::member::list_members,
            commands::member::create_member,
            commands::member::register_member,
            commands::member::rename_member,
            commands::member::delete_member,
            commands::net::start_network,
            commands::net::get_network_status,
            commands::net::stop_network,
            commands::net::connect_to_peer,
            commands::net::disconnect_peer,
            commands::workgroup::get_workgroup_status,
            commands::workgroup::create_workgroup,
            commands::workgroup::join_workgroup,
            commands::workgroup::get_workgroup_invitation,
            commands::workgroup::rotate_workgroup_key,
            commands::workgroup::revoke_workgroup_device,
            commands::workgroup::start_workgroup,
            commands::workgroup::stop_workgroup,
            commands::workgroup::refresh_workgroup_entry,
        ])
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(move |handle, event| match event {
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } if label == "main" => {
                api.prevent_close();
                request_window_close(handle, &closing);
            }
            tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } => {
                api.prevent_exit();
                request_window_close(handle, &closing);
            }
            _ => {}
        }),
        Err(e) => show_error(&format!("启动失败，已中止启动：{e}")),
    }
}

#[cfg(all(test, feature = "acceptance"))]
mod acceptance_tests {
    use super::acceptance_directory;

    #[test]
    fn rejects_production_aliases_and_descendants() {
        let root = tempfile::tempdir().unwrap();
        let production = root.path().join("Production");
        std::fs::create_dir(&production).unwrap();
        let webview = root.path().join("WebView");
        let protected = [production.as_path(), webview.as_path()];
        assert!(acceptance_directory(&production, &protected).is_err());
        assert!(acceptance_directory(&production.join("child"), &protected).is_err());
        assert!(acceptance_directory(&production.join("child/.."), &protected).is_err());
        assert!(acceptance_directory(&webview.join("child"), &protected).is_err());
        assert!(!webview.exists());
        assert!(acceptance_directory(root.path(), &protected).is_err());
        #[cfg(windows)]
        assert!(acceptance_directory(&root.path().join("PRODUCTION"), &protected).is_err());
        let separate = root.path().join("Acceptance");
        assert_eq!(
            acceptance_directory(&separate, &protected).unwrap(),
            separate.canonicalize().unwrap()
        );
    }

    #[test]
    fn checks_nonexistent_production_directory_and_relative_paths() {
        let root = tempfile::tempdir().unwrap();
        let production = root.path().join("Production");
        let protected = [production.as_path()];
        assert!(acceptance_directory(std::path::Path::new("relative"), &protected).is_err());
        let separate = root.path().join("Acceptance");
        assert!(acceptance_directory(&separate, &protected).is_ok());
        assert!(!production.exists());
    }
}
