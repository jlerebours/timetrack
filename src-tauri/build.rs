fn main() {
    // Remote origins (the UI is served from http://localhost) only reach app commands that are
    // declared in the manifest and granted by a capability.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["set_connection", "get_connection"])),
    )
    .expect("failed to run tauri-build");
}
