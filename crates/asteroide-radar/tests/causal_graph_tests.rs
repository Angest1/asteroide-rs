//! End-to-end tests for the 6-level Causal Graph, Telemetry Hub deduplication,
//! Windows/WSL2 collision detection, `waiting_human` lifecycle, and KPI metrics (`ADR-0009`).

use asteroide_domain::radar::{
    AgentPhase, FileAction, GraphEdgeKind, GraphNodeKind, ProviderKind, RadarSession,
    TelemetryEvent, TelemetryEventKind, TokenCounts,
};
use asteroide_domain::telemetry_hub::{
    CanonicalTelemetryEvent, SemanticState, TelemetrySourceKind,
};
use asteroide_radar::causal_graph::build_causal_snapshot;
use asteroide_radar::parsers::now_ms;
use asteroide_radar::TelemetryHub;

fn mk_session(id: &str, provider: ProviderKind, ws: &str, parent: Option<&str>) -> RadarSession {
    let now = now_ms();
    RadarSession {
        id: id.into(),
        provider,
        workspace_path: ws.into(),
        title: id.into(),
        model: None,
        current_phase: AgentPhase::Thinking,
        active: true,
        active_tool: None,
        started_at_ms: now - 5_000,
        last_activity_ms: now - 500,
        total_events: 2,
        parent_session_id: parent.map(Into::into),
        origin: None,
        pid: None,
        process_alive: Some(true),
        current_action: None,
        usage: None,
        hub: Default::default(),
    }
}

#[test]
fn detects_real_collision_across_windows_and_wsl2_and_isolates_distinct_worktrees() {
    let hub = TelemetryHub::new();
    let now = now_ms();
    let s1 = mk_session(
        "claude:s1",
        ProviderKind::Claude,
        r"E:\Proyectos\Demo",
        None,
    );
    let s2 = mk_session(
        "codex:s2",
        ProviderKind::Codex,
        "/mnt/e/Proyectos/Demo",
        None,
    );

    let mut e1 = TelemetryEvent::new(
        "claude:s1",
        ProviderKind::Claude,
        r"E:\Proyectos\Demo",
        now - 2_000,
        AgentPhase::Editing,
        TelemetryEventKind::FileTouch,
    );
    e1.target_path = Some(r"E:\Proyectos\Demo\src\main.rs".into());
    e1.file_action = Some(FileAction::Edit);

    let mut e2 = TelemetryEvent::new(
        "codex:s2",
        ProviderKind::Codex,
        "/mnt/e/Proyectos/Demo",
        now - 1_000,
        AgentPhase::Editing,
        TelemetryEventKind::FileTouch,
    );
    e2.target_path = Some("/mnt/e/Proyectos/Demo/src/main.rs".into());
    e2.file_action = Some(FileAction::Edit);

    let snap = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[s1.clone(), s2.clone()],
        &[e1.clone(), e2.clone()],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    assert_eq!(snap.collisions.len(), 1);
    assert_eq!(
        snap.collisions[0].file_path,
        "e:/proyectos/demo/src/main.rs"
    );
    // Same canonical workspace -> single Project node (no Windows/WSL duplicate!)
    let ws_nodes: Vec<_> = snap
        .nodes
        .iter()
        .filter(|n| n.kind == GraphNodeKind::Workspace)
        .collect();
    assert_eq!(ws_nodes.len(), 1);

    // Now place s2 in a separate git worktree -> isolated edits must NOT collide!
    let mut wt_ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Codex,
        "codex:s2",
        now - 3_000,
        SemanticState::Completed,
    );
    wt_ev.hook_event = Some("WorktreeCreate".into());
    wt_ev.workspace_path = "/mnt/e/Proyectos/Demo".into();
    wt_ev.worktree_path = Some("/mnt/e/Proyectos/Demo-wt-feat".into());
    wt_ev.branch = Some("feat/isolated".into());
    hub.ingest(wt_ev);

    let isolated = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[s1, s2],
        &[e1, e2],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    // Distinct worktree has a Worktree node and separate collision scope
    assert!(isolated
        .nodes
        .iter()
        .any(|n| n.kind == GraphNodeKind::Worktree && n.label == "feat/isolated"));
    assert!(isolated
        .edges
        .iter()
        .any(|e| e.kind == GraphEdgeKind::WorktreeOf));
    // Relative/isolated worktree edits do not collide when targeting each worktree's own path
    let mut e2_wt = TelemetryEvent::new(
        "codex:s2",
        ProviderKind::Codex,
        "/mnt/e/Proyectos/Demo",
        now - 1_000,
        AgentPhase::Editing,
        TelemetryEventKind::FileTouch,
    );
    e2_wt.target_path = Some("src/main.rs".into());
    e2_wt.file_action = Some(FileAction::Edit);
    let mut e1_rel = TelemetryEvent::new(
        "claude:s1",
        ProviderKind::Claude,
        r"E:\Proyectos\Demo",
        now - 2_000,
        AgentPhase::Editing,
        TelemetryEventKind::FileTouch,
    );
    e1_rel.target_path = Some("src/main.rs".into());
    e1_rel.file_action = Some(FileAction::Edit);
    let no_clash = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[
            mk_session(
                "claude:s1",
                ProviderKind::Claude,
                r"E:\Proyectos\Demo",
                None,
            ),
            mk_session(
                "codex:s2",
                ProviderKind::Codex,
                "/mnt/e/Proyectos/Demo",
                None,
            ),
        ],
        &[e1_rel, e2_wt],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    assert_eq!(no_clash.collisions.len(), 0);
}

#[test]
fn builds_subagent_tree_and_collapses_absent_worktrees() {
    let hub = TelemetryHub::new();
    let root = mk_session("claude:root", ProviderKind::Claude, r"E:\App", None);
    let child = mk_session(
        "claude:sub1",
        ProviderKind::Claude,
        r"E:\App",
        Some("claude:root"),
    );

    let snap = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[root, child],
        &[],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    // Absent worktrees collapse cleanly
    assert!(!snap.nodes.iter().any(|n| n.kind == GraphNodeKind::Worktree));
    // Root is Session, child is Subagent connected by Delegates edge
    assert!(snap
        .nodes
        .iter()
        .any(|n| n.id == "sess:claude:root" && n.kind == GraphNodeKind::Session));
    assert!(snap
        .nodes
        .iter()
        .any(|n| n.id == "sess:claude:sub1" && n.kind == GraphNodeKind::Subagent));
    assert!(snap.edges.iter().any(|e| e.kind == GraphEdgeKind::Delegates
        && e.source == "sess:claude:root"
        && e.target == "sess:claude:sub1"));
}

#[test]
fn waiting_human_activates_accumulates_and_releases_cleanly() {
    let hub = TelemetryHub::new();
    let t0 = now_ms() - 4_000;

    let mut req = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Claude,
        "claude:w1",
        t0,
        SemanticState::WaitingHuman,
    );
    req.hook_event = Some("PermissionRequest".into());
    req.workspace_path = r"E:\App".into();
    hub.ingest(req);

    let sess = mk_session("claude:w1", ProviderKind::Claude, r"E:\App", None);
    let while_waiting = build_causal_snapshot(
        "live",
        180_000,
        true,
        std::slice::from_ref(&sess),
        &[],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    assert_eq!(while_waiting.stats.waiting_human_sessions, 1);
    assert!(while_waiting.stats.waiting_human_total_ms >= 3_500);
    assert_eq!(
        while_waiting.sessions[0].current_phase,
        AgentPhase::WaitingHuman
    );
    assert!(while_waiting.sessions[0].hub.waiting_human);

    // Resolution clears waiting_human while retaining accumulated wait duration
    let mut resolved = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Claude,
        "claude:w1",
        t0 + 2_500,
        SemanticState::Completed,
    );
    resolved.hook_event = Some("ElicitationResult".into());
    hub.ingest(resolved);

    let after = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[sess],
        &[],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );
    assert_eq!(after.stats.waiting_human_sessions, 0);
    assert!(!after.sessions[0].hub.waiting_human);
    assert_eq!(after.stats.waiting_human_total_ms, 2_500);
}

#[test]
fn computes_cache_hit_rate_and_root_vs_subagent_costs_and_health() {
    let hub = TelemetryHub::new();
    let now = now_ms();

    let mut root_ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        ProviderKind::Claude,
        "claude:r1",
        now - 2_000,
        SemanticState::Completed,
    );
    root_ev.end_ms = Some(now - 1_500);
    root_ev.tokens = Some(TokenCounts {
        input_tokens: 200,
        output_tokens: 100,
        cache_read_tokens: 800,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
    });
    root_ev.cost_usd = Some(0.10);
    hub.ingest(root_ev);

    let mut sub_ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        ProviderKind::Claude,
        "claude:sub",
        now - 1_200,
        SemanticState::Completed,
    );
    sub_ev.parent_session_id = Some("claude:r1".into());
    sub_ev.end_ms = Some(now - 800);
    sub_ev.cost_usd = Some(0.04);
    sub_ev.cost_is_subagent = true;
    hub.ingest(sub_ev);

    let mut denied = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Claude,
        "claude:r1",
        now - 600,
        SemanticState::PermissionDenied,
    );
    denied.hook_event = Some("PermissionDenied".into());
    hub.ingest(denied);

    let mut compact = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        ProviderKind::Claude,
        "claude:r1",
        now - 500,
        SemanticState::Compacted,
    );
    compact.hook_event = Some("PostCompact".into());
    hub.ingest(compact);

    let snap = build_causal_snapshot(
        "live",
        180_000,
        true,
        &[
            mk_session("claude:r1", ProviderKind::Claude, r"E:\App", None),
            mk_session(
                "claude:sub",
                ProviderKind::Claude,
                r"E:\App",
                Some("claude:r1"),
            ),
        ],
        &[],
        vec![],
        None,
        None,
        600,
        100,
        Some(&hub),
    );

    assert_eq!(snap.stats.cache_hit_rate_pct, Some(80.0));
    assert!((snap.stats.total_cost_usd - 0.14).abs() < 1e-6);
    assert!((snap.stats.root_cost_usd - 0.10).abs() < 1e-6);
    assert!((snap.stats.subagent_cost_usd - 0.04).abs() < 1e-6);
    assert_eq!(snap.stats.permission_denials, 1);
    assert_eq!(snap.stats.compactions, 1);
}
