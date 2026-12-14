fn main() {
    let root = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let out =
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("workspace-engine.js");
    let status = std::process::Command::new("node")
        .arg(root.join("../scripts/build-domain.mjs"))
        .arg(out)
        .status()
        .expect("Node is required at build time to bundle workspace rules");
    assert!(status.success(), "workspace rules bundling failed");
    for file in [
        "domain.ts",
        "domain-rules.ts",
        "dispatch.ts",
        "project-domain.ts",
        "task-domain.ts",
        "procurement-domain.ts",
        "sync-operation.ts",
        "row-order.ts",
        "market-domain.ts",
        "model.ts",
        "task-progress.ts",
        "task-custom-fields.ts",
        "table-fields.ts",
        "workspace-import.ts",
        "engine-entry.ts",
        "sync-operation.ts",
    ] {
        println!("cargo:rerun-if-changed=../src/workspace/{file}");
    }
    println!("cargo:rerun-if-changed=../scripts/build-domain.mjs");
    println!("cargo:rerun-if-changed=../package-lock.json");
    println!("cargo:rerun-if-changed=../dist");
    tauri_build::build()
}
