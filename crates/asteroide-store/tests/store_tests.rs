use asteroide_domain::task::{Task, TaskMode, TaskStatus};
use asteroide_store::{AppPrefs, LaunchMode, OrchestratorStore, PrefsStore};
use std::collections::BTreeMap;
use tempfile::tempdir;
use uuid::Uuid;

fn sample_task(id: String) -> Task {
    Task {
        id,
        created_at: "2026-12-25T00:00:00Z".into(),
        updated_at: "2026-12-25T00:00:00Z".into(),
        prompt: "Build Rust refactor".into(),
        workspace_path: ".".into(),
        status: TaskStatus::Queued,
        current_stage: None,
        stage_index: 0,
        messages: vec![],
        approvals: vec![],
        results: vec![],
        pipeline: vec![],
        session_ids: BTreeMap::new(),
        artifacts: vec![],
        error: None,
        title: Some("Rust refactor".into()),
        title_edited: None,
        archived: Some(false),
        mode: Some(TaskMode::Pipeline),
        agent: None,
        model: None,
        effort: None,
        turn: Some(1),
        stage_feedback: None,
        pending_question: None,
        pending_answer: None,
        checkpoints: None,
        last_rewind_checkpoint_id: None,
        route: None,
        findings: None,
        correction_rounds: None,
        active_correction: None,
        checks: None,
        saved_pipeline: None,
        gate: None,
    }
}

#[test]
fn orchestrator_store_persists_tasks_audit_and_rejects_bad_artifacts() {
    let dir = tempdir().unwrap();
    let store = OrchestratorStore::new(dir.path());
    let id = Uuid::new_v4().to_string();
    let task = sample_task(id.clone());

    store.save_task(&task).unwrap();
    let loaded = store.load_task(&id).unwrap();
    assert_eq!(loaded.prompt, "Build Rust refactor");

    store
        .write_artifact(
            &id,
            "implementation-plan.md",
            "Plan with Bearer secret_token_1234567890",
        )
        .unwrap();
    let content = store.read_artifact(&id, "implementation-plan.md").unwrap();
    assert!(!content.contains("secret_token_1234567890"));
    assert!(content.contains("[REDACTED]"));

    let bad = store.read_artifact(&id, "../../etc/passwd");
    assert!(bad.is_err());

    let audit = store.audit(&id).unwrap();
    audit
        .append(&id, "task.created", serde_json::json!({"mode": "pipeline"}))
        .unwrap();
    audit
        .append(
            &id,
            "stage.started",
            serde_json::json!({"stage": "planning"}),
        )
        .unwrap();
    assert!(audit.verify().unwrap());
    assert_eq!(audit.read_all().unwrap().len(), 2);
}

#[test]
fn prefs_store_recovers_safely_from_corrupt_file() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("prefs.json");
    std::fs::write(&path, "{not-valid-json").unwrap();

    let store = PrefsStore::new(path);
    let loaded = store.load_or_default();
    assert_eq!(loaded.last_mode, LaunchMode::Orchestrator);

    let updated = AppPrefs {
        last_mode: LaunchMode::Radar,
        radar_retention_days: 14,
        ..loaded
    };
    store.save(&updated).unwrap();
    let reloaded = store.load_or_default();
    assert_eq!(reloaded.last_mode, LaunchMode::Radar);
    assert_eq!(reloaded.radar_retention_days, 14);
}

#[test]
fn read_json_bounded_handles_windows_utf8_bom() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bom.json");
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(br#"{"version":1,"lastMode":"radar"}"#);
    std::fs::write(&path, bytes).unwrap();
    let prefs: AppPrefs = asteroide_store::fs_atomic::read_json_bounded(&path, 4096).unwrap();
    assert_eq!(prefs.last_mode, LaunchMode::Radar);
}
