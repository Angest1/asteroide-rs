use asteroide_adapters::{AdapterRegistry, AgentAdapter, MockAdapter, MockReply};
use asteroide_domain::config::AgentId;
use asteroide_domain::radar::RadarConfig;
use asteroide_orchestrator::{ConfigManager, Orchestrator};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::{build_router, AppState};
use asteroide_store::RadarDb;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::tempdir;
use tower::ServiceExt;

fn make_app(token: Option<String>) -> (axum::Router, Arc<RadarService>, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let cfg = ConfigManager::default_config(dir.path());
    let mgr = ConfigManager::from_config(dir.path().join("config").join("orchestrator.json"), cfg)
        .unwrap();
    let mut map: HashMap<AgentId, Arc<dyn AgentAdapter>> = HashMap::new();
    map.insert(
        AgentId::Claude,
        Arc::new(MockAdapter::new(AgentId::Claude, vec![MockReply::ok("ok")])),
    );
    let orchestrator = Orchestrator::new(dir.path(), mgr, AdapterRegistry::from_map(map));
    let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
    let roots = ProviderRoots {
        claude_projects: dir.path().join("claude"),
        codex_sessions: dir.path().join("codex"),
        antigravity_brain: dir.path().join("agy"),
        copilot_sessions: dir.path().join("copilot"),
        cursor_projects: dir.path().join("cursor"),
        opencode_data: dir.path().join("opencode"),
    };
    let radar = RadarService::start(db, roots, RadarConfig::default());
    let router = build_router(AppState {
        orchestrator,
        radar: radar.clone(),
        session_token: token,
        default_mode: "radar".into(),
    });
    (router, radar, dir)
}

#[tokio::test]
async fn enforces_bearer_token_and_strict_security_headers() {
    let (app, radar, _dir) = make_app(Some("secret-session-token-123456".into()));

    // Missing token -> 401
    let unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/radar/snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    assert!(unauth
        .headers()
        .get(header::CONTENT_SECURITY_POLICY)
        .is_some());
    assert_eq!(
        unauth
            .headers()
            .get(header::X_CONTENT_TYPE_OPTIONS)
            .unwrap(),
        "nosniff"
    );

    // Valid token -> 200
    let ok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/radar/snapshot?window=1h")
                .header(header::AUTHORIZATION, "Bearer secret-session-token-123456")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);

    // Clear without confirm: true -> 400
    let clear_reject = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/radar/clear")
                .header(header::AUTHORIZATION, "Bearer secret-session-token-123456")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"confirm":false}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(clear_reject.status(), StatusCode::BAD_REQUEST);

    radar.shutdown();
}

#[tokio::test]
async fn embedded_frontend_serves_radar_route_without_inline_scripts_or_event_handlers() {
    let (app, radar, _dir) = make_app(None);
    let resp = app
        .oneshot(
            Request::builder()
                .uri("/radar")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let html = String::from_utf8_lossy(&bytes);
    assert!(html.contains("id=\"radar-workspace\""));
    assert!(html.contains("id=\"radar-canvas\""));
    assert!(
        !html.contains("<script>"),
        "inline <script> forbidden by CSP"
    );
    assert!(
        !html.contains("onclick="),
        "inline onclick= forbidden by CSP"
    );
    radar.shutdown();
}

#[tokio::test]
async fn frontend_api_contracts_return_arrays_with_expected_shapes() {
    let (app, radar, _dir) = make_app(None);

    // 1. /api/state -> agents, profiles, tasks, activeRuns MUST all be JSON arrays
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/state")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let state: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(state["agents"].is_array(), "state.agents must be an array");
    assert!(
        state["profiles"].is_array(),
        "state.profiles must be an array"
    );
    assert!(state["tasks"].is_array(), "state.tasks must be an array");
    assert!(
        state["activeRuns"].is_array(),
        "state.activeRuns must be an array"
    );
    let first_agent = &state["agents"][0];
    assert!(first_agent["id"].is_string());
    assert!(first_agent["enabled"].is_boolean());
    assert!(first_agent["runnable"].is_boolean());

    // 2. /api/metrics -> MetricsOverview with total & conversations array
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/metrics")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let metrics: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(metrics["total"]["totalTokens"].is_number());
    assert!(metrics["conversations"].is_array());
    assert!(metrics["byAgent"].is_object());

    // 3. /api/workspace/git/status -> files array
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/workspace/git/status")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let git: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(git["files"].is_array(), "git status must have files array");

    // 4. /api/workspace/tree -> entries array + truncated bool
    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/workspace/tree")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let tree: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(tree["entries"].is_array());
    assert!(tree["truncated"].is_boolean());

    radar.shutdown();
}

#[tokio::test]
async fn radar_snapshot_defaults_to_live_only_and_returns_telemetry_stats() {
    let (app, radar, _dir) = make_app(None);
    let resp = app
        .oneshot(
            Request::builder()
                .uri("/api/radar/snapshot")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let snap: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(snap["liveOnly"], true);
    assert_eq!(snap["windowLabel"], "live");
    assert!(snap["stats"]["activeSessions"].is_number());
    assert!(snap["stats"]["eventsPerMinute"].is_number());
    assert_eq!(
        snap["stats"]["activityBuckets"].as_array().map(|v| v.len()),
        Some(24)
    );
    radar.shutdown();
}
