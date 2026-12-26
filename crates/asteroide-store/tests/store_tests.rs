use asteroide_store::{AppPrefs, PrefsStore};
use tempfile::tempdir;

#[test]
fn prefs_store_recovers_safely_from_corrupt_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("prefs.json");
    std::fs::write(&path, "{not-valid-json").unwrap();

    let store = PrefsStore::new(path);
    let loaded = store.load_or_default();
    assert_eq!(loaded.radar_retention_days, 30);

    let updated = AppPrefs {
        radar_retention_days: 14,
        last_workspace_path: Some(r"E:\Proyectos\demo".into()),
        ..loaded
    };
    store.save(&updated).unwrap();
    let reloaded = store.load_or_default();
    assert_eq!(reloaded.radar_retention_days, 14);
    assert_eq!(
        reloaded.last_workspace_path.as_deref(),
        Some(r"E:\Proyectos\demo")
    );
}

#[test]
fn read_json_bounded_handles_windows_utf8_bom() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bom.json");
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(br#"{"version":1,"radarRetentionDays":7}"#);
    std::fs::write(&path, bytes).unwrap();
    let prefs: AppPrefs = asteroide_store::fs_atomic::read_json_bounded(&path, 4096).unwrap();
    assert_eq!(prefs.radar_retention_days, 7);
}
