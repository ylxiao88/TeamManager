// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    desktop_lib::run_linux_ota_helper();
    desktop_lib::run()
}
