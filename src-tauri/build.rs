fn main() {
  // stop_for_update is StageMics' own command. The screen comes from the mic service (http://127.0.0.1:1450),
  // which Tauri treats as a remote page: it may only call app commands that are declared here and allowed in
  // capabilities/default.json ("allow-stop-for-update"). Without this the in-app update stops with
  // "Command stop_for_update not allowed by ACL".
  tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["stop_for_update"])))
    .expect("failed to run tauri-build");
}
