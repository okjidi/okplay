fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "window_action",
            "close_ready",
            "open_external",
            "reload_app",
            "renderer_issue",
            "app_version",
            "ui_heartbeat",
            "check_update",
            "download_update",
            "install_update",
            "auto_update_enabled",
        ]));
    tauri_build::try_build(attributes).expect("tauri-build");
}
