use asteroide_domain::radar::{
    AgentPhase, GraphNodeKind, ProviderKind, RadarConfig, SessionOrigin,
};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_store::RadarDb;
use chrono::Utc;
use std::fs;
use tempfile::tempdir;

#[tokio::test]
async fn scans_all_six_providers_detects_collision_and_ignores_credentials() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let now_iso = Utc::now().to_rfc3339();
    let now_ms = Utc::now().timestamp_millis();

    // 1. Claude Code synthetic session (includes a sensitive api-request-route line that MUST be ignored)
    let claude_proj = root.join("claude").join("E--Proyectos-demo");
    fs::create_dir_all(&claude_proj).unwrap();
    let claude_lines = [
        r#"{"type":"api-request-route","provider":"anthropic","credential":"sk-ant-topsecret1234567890","sessionId":"s-claude"}"#.to_string(),
        format!(r#"{{"type":"custom-title","customTitle":"Refactor login","sessionId":"s-claude","timestamp":"{now_iso}"}}"#),
        format!(r#"{{"type":"assistant","cwd":"E:\\Proyectos\\demo","sessionId":"s-claude","timestamp":"{now_iso}","message":{{"model":"claude-sonnet-5","content":[{{"type":"tool_use","name":"Edit","input":{{"file_path":"E:\\Proyectos\\demo\\src\\auth.rs"}}}}]}}}}"#),
    ].join("\n") + "\n";
    fs::write(claude_proj.join("s-claude.jsonl"), claude_lines).unwrap();

    // 2. Codex synthetic session editing the SAME file -> triggers collision!
    let codex_day = root.join("codex").join("2026").join("12").join("25");
    fs::create_dir_all(&codex_day).unwrap();
    let codex_lines = [
        format!(r#"{{"type":"session_meta","timestamp":"{now_iso}","payload":{{"cwd":"E:\\Proyectos\\demo","model":"gpt-6-luna"}}}}"#),
        format!(r#"{{"type":"event_msg","timestamp":"{now_iso}","payload":{{"type":"patch_apply_begin","changes":{{"E:\\Proyectos\\demo\\src\\auth.rs":{{}}}}}}}}"#),
    ].join("\n") + "\n";
    fs::write(codex_day.join("rollout-codex-1.jsonl"), codex_lines).unwrap();

    // 3. Antigravity synthetic transcript
    let agy_logs = root
        .join("antigravity")
        .join("conv-agy-1")
        .join(".system_generated")
        .join("logs");
    fs::create_dir_all(&agy_logs).unwrap();
    let agy_lines = [
        format!(r#"{{"type":"USER_INPUT","created_at":"{now_iso}","content":"Inspect routes"}}"#),
        format!(r#"{{"type":"PLANNER_RESPONSE","created_at":"{now_iso}","model":"gemini-neon","tool_calls":[{{"name":"read_file","arguments":{{"Path":"E:\\Proyectos\\demo\\src\\routes.rs"}}}}]}}"#),
    ].join("\n") + "\n";
    fs::write(agy_logs.join("transcript.jsonl"), agy_lines).unwrap();

    // 4. Copilot CLI synthetic session
    let cp_dir = root.join("copilot").join("cp-sess-1");
    fs::create_dir_all(&cp_dir).unwrap();
    fs::write(cp_dir.join("workspace.yaml"), "cwd: E:\\Proyectos\\demo\n").unwrap();
    let cp_lines = [
        format!(r#"{{"type":"session.start","timestamp":"{now_iso}","data":{{"model":"gpt-5.4"}}}}"#),
        format!(r#"{{"type":"tool.execution_start","timestamp":"{now_iso}","data":{{"toolName":"bash","arguments":{{"command":"cargo test"}}}}}}"#),
    ].join("\n") + "\n";
    fs::write(cp_dir.join("events.jsonl"), cp_lines).unwrap();

    // 5. Cursor synthetic session
    let cur_dir = root
        .join("cursor")
        .join("E--Proyectos-demo")
        .join("agent-transcripts")
        .join("cur-1");
    fs::create_dir_all(&cur_dir).unwrap();
    let cur_line = format!(
        "{{\"role\":\"assistant\",\"timestamp\":\"{now_iso}\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"name\":\"Grep\",\"input\":{{\"path\":\"E:\\\\Proyectos\\\\demo\\\\src\\\\lib.rs\"}}}}]}}}}\n"
    );
    fs::write(cur_dir.join("cur-1.jsonl"), cur_line).unwrap();

    // 6. OpenCode synthetic session_diff + auth.json trap (auth.json MUST NEVER be touched)
    let oc_root = root.join("opencode");
    let oc_diff = oc_root.join("storage").join("session_diff");
    fs::create_dir_all(&oc_diff).unwrap();
    fs::write(
        oc_root.join("auth.json"),
        r#"{"apiKey":"sk-opencode-secret-9999999999"}"#,
    )
    .unwrap();
    fs::write(
        oc_diff.join("ses-oc-1.json"),
        r#"[{"file":"E:\\Proyectos\\demo\\src\\ui.js"}]"#,
    )
    .unwrap();

    let roots = ProviderRoots {
        claude_projects: root.join("claude"),
        codex_sessions: root.join("codex"),
        antigravity_brain: root.join("antigravity"),
        copilot_sessions: root.join("copilot"),
        cursor_projects: root.join("cursor"),
        opencode_data: oc_root,
        ..Default::default()
    };

    let db = RadarDb::open(root.join("radar.db")).unwrap();
    let service = RadarService::start(db, roots, RadarConfig::default());
    let snap = service.get_snapshot("1h", false, None, None).unwrap();
    let live_snap = service.get_snapshot("live", true, None, None).unwrap();
    service.shutdown();

    assert!(live_snap.live_only);
    assert!(live_snap.stats.files_edited >= 2);
    assert_eq!(live_snap.stats.activity_buckets.len(), 24);

    let providers: Vec<ProviderKind> = snap.sessions.iter().map(|s| s.provider).collect();
    assert!(providers.contains(&ProviderKind::Claude));
    assert!(providers.contains(&ProviderKind::Codex));
    assert!(providers.contains(&ProviderKind::Antigravity));
    assert!(providers.contains(&ProviderKind::Copilot));
    assert!(providers.contains(&ProviderKind::Cursor));
    assert!(providers.contains(&ProviderKind::Opencode));

    assert_eq!(snap.collisions.len(), 1);
    assert!(snap.collisions[0].file_path.ends_with("src/auth.rs"));
    assert_eq!(snap.collisions[0].session_ids.len(), 2);
    assert!(snap
        .nodes
        .iter()
        .any(|n| n.kind == GraphNodeKind::File && n.collision));

    assert!(snap
        .nodes
        .iter()
        .any(|n| n.kind == GraphNodeKind::Command && n.phase == Some(AgentPhase::RunningCommand)));

    let snap_json = serde_json::to_string(&snap).unwrap();
    assert!(!snap_json.contains("sk-ant-topsecret"));
    assert!(!snap_json.contains("sk-opencode-secret"));
    assert!(snap.generated_at_ms >= now_ms);
}

#[tokio::test]
async fn links_a_codex_subagent_with_the_log_of_its_parent() {
    let tmp = tempdir().unwrap();
    let codex = tmp.path().join("codex");
    let now = Utc::now().to_rfc3339();
    let log = |day: &str, name: &str, payload: &str| {
        let dir = codex.join("2026").join("12").join(day);
        fs::create_dir_all(&dir).unwrap();
        let line = format!(
            "{{\"type\":\"session_meta\",\"timestamp\":\"{now}\",\"payload\":{{\"cwd\":\"E:\\\\demo\"{payload}}}}}\n"
        );
        fs::write(dir.join(format!("{name}.jsonl")), line).unwrap();
    };
    log("28", "rollout-2026-12-28T23-59-00-boss", "");
    log(
        "28",
        "rollout-2026-12-28T23-59-30-near",
        r#","source":{"subagent":{"other":"guardian"}},"parent_thread_id":"boss""#,
    );
    log(
        "29",
        "rollout-2026-12-29T00-01-00-late",
        r#","thread_source":"subagent","parent_thread_id":"boss""#,
    );
    log(
        "29",
        "rollout-2026-12-29T00-02-00-lost",
        r#","thread_source":"subagent","parent_thread_id":"gone""#,
    );

    let roots = ProviderRoots {
        codex_sessions: codex,
        ..Default::default()
    };
    let db = RadarDb::open(tmp.path().join("radar.db")).unwrap();
    let service = RadarService::start(db, roots, RadarConfig::default());
    let snap = service.get_snapshot("1h", false, None, None).unwrap();
    service.shutdown();

    let parent = |end: &str| {
        let session = snap.sessions.iter().find(|s| s.id.ends_with(end)).unwrap();
        session.parent_session_id.as_deref()
    };
    let boss = Some("codex:rollout-2026-12-28T23-59-00-boss");
    assert_eq!(parent("-boss"), None);
    assert_eq!(parent("-near"), boss);
    assert_eq!(parent("-late"), boss, "launched after midnight");
    assert_eq!(parent("-lost"), None, "its log is not here");
    let near = snap.sessions.iter().find(|s| s.id.ends_with("-near"));
    assert_eq!(near.unwrap().origin, Some(SessionOrigin::Subagent));
}
