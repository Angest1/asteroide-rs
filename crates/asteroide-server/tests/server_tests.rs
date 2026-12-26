use asteroide_domain::radar::RadarConfig;
use asteroide_radar::feed::roots::Home;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::{build_router, AppState, LogBuffer, WorkspaceState};
use asteroide_store::RadarDb;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use std::sync::Arc;
use tempfile::tempdir;
use tower::ServiceExt;

fn make_app(token: Option<String>) -> (axum::Router, Arc<RadarService>, tempfile::TempDir) {
    let dir = tempdir().unwrap();
    let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
    let roots = ProviderRoots {
        claude_projects: dir.path().join("claude"),
        codex_sessions: dir.path().join("codex"),
        antigravity_brain: dir.path().join("agy"),
        copilot_sessions: dir.path().join("copilot"),
        cursor_projects: dir.path().join("cursor"),
        opencode_data: dir.path().join("opencode"),
        watch_processes: false,
        ..Default::default()
    };
    let radar = RadarService::start(db, roots, RadarConfig::default());
    let feed = FeedService::new(
        radar.clone(),
        FeedRoots {
            homes: vec![Home {
                path: dir.path().join("home"),
                app_config: None,
                wsl: None,
            }],
            ..Default::default()
        },
    );
    let router = build_router(AppState {
        workspace: WorkspaceState::new(dir.path().to_path_buf(), None),
        radar: radar.clone(),
        feed,
        logs: LogBuffer::new(),
        session_token: token,
    });
    (router, radar, dir)
}

async fn get(app: &axum::Router, uri: &str, token: Option<&str>) -> axum::response::Response {
    let mut request = Request::builder().uri(uri);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let request = request.body(Body::empty()).unwrap();
    app.clone().oneshot(request).await.unwrap()
}

async fn json_of(response: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn enforces_bearer_token_and_strict_security_headers() {
    let (app, radar, _dir) = make_app(Some("secret-session-token-123456".into()));

    let unauth = get(&app, "/api/radar/snapshot", None).await;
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

    let ok = get(
        &app,
        "/api/radar/snapshot?window=1h",
        Some("secret-session-token-123456"),
    )
    .await;
    assert_eq!(ok.status(), StatusCode::OK);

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
async fn deprecated_write_orchestrator_and_remote_endpoints_are_removed() {
    let (app, radar, _dir) = make_app(None);
    let forbidden_post_paths = [
        "/api/chat",
        "/api/config/agent",
        "/api/config/agent/auto-approve",
        "/api/workspace/file",
        "/api/workspace/file/create",
        "/api/workspace/file/rename",
        "/api/workspace/file/delete",
        "/api/workspace/search/replace",
        "/api/workspace/git/init",
        "/api/workspace/git/stage",
        "/api/workspace/git/unstage",
        "/api/workspace/git/commit",
        "/api/workspace/git/checkout",
        "/api/workspace/git/branch-create",
        "/remote/api/snapshot",
    ];
    for uri in forbidden_post_paths {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            matches!(
                resp.status(),
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            ),
            "Write/remote endpoint {uri} must be gone, got {}",
            resp.status()
        );
    }
    radar.shutdown();
}

#[tokio::test]
async fn embedded_frontend_serves_unified_radar_without_inline_scripts() {
    let (app, radar, _dir) = make_app(None);
    let resp = get(&app, "/", None).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    let html = String::from_utf8_lossy(&bytes);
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
async fn readonly_api_contracts_return_expected_shapes() {
    let (app, radar, dir) = make_app(None);
    std::fs::write(dir.path().join("demo.txt"), "hello radar\n").unwrap();

    let state = json_of(get(&app, "/api/state", None).await).await;
    assert_eq!(state["readOnly"], true);
    assert!(state["workspacePath"].is_string());
    assert!(state["sources"].is_array());

    let git = json_of(get(&app, "/api/workspace/git/status", None).await).await;
    assert!(git["files"].is_array());

    let log = json_of(get(&app, "/api/workspace/git/graph?limit=10", None).await).await;
    assert!(log["commits"].is_array());

    let tree = json_of(get(&app, "/api/workspace/tree", None).await).await;
    assert!(tree["entries"].is_array());
    assert!(tree["truncated"].is_boolean());

    let changes = json_of(get(&app, "/api/workspace/changes", None).await).await;
    assert!(changes["files"].is_array());

    let terms = json_of(get(&app, "/api/workspace/terminals", None).await).await;
    assert!(terms["processes"].is_array());

    let logs = json_of(get(&app, "/api/logs", None).await).await;
    assert!(logs["logs"].is_array());

    radar.shutdown();
}

#[tokio::test]
async fn radar_snapshot_defaults_to_live_only_and_returns_telemetry_stats() {
    let (app, radar, _dir) = make_app(None);
    let snap = json_of(get(&app, "/api/radar/snapshot", None).await).await;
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

#[tokio::test]
async fn the_chat_feed_needs_the_token_and_expands_long_messages() {
    const TOKEN: &str = "feed-token-123456";
    let (app, radar, dir) = make_app(Some(TOKEN.into()));
    for uri in [
        "/api/feed/snapshot",
        "/api/feed/stream",
        "/api/feed/event?id=x",
    ] {
        for wrong in [None, Some("other")] {
            let status = get(&app, uri, wrong).await.status();
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
        }
        let with_query = format!(
            "{uri}{}token={TOKEN}",
            if uri.contains('?') { '&' } else { '?' }
        );
        let status = get(&app, &with_query, None).await.status();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    let chats = dir.path().join("home/.claude/projects/p");
    std::fs::create_dir_all(&chats).unwrap();
    let long = "palabra ".repeat(2_000);
    std::fs::write(
        chats.join("s.jsonl"),
        format!("{{\"type\":\"user\",\"uuid\":\"u\",\"sessionId\":\"s\",\"message\":{{\"content\":\"{long}sk-FAKEfake1234567890FAKE\"}}}}\n"),
    )
    .unwrap();
    let mut snap = serde_json::Value::Null;
    for _ in 0..200 {
        let response = get(
            &app,
            "/api/feed/snapshot?provider=claude&roles=user",
            Some(TOKEN),
        )
        .await;
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        snap = json_of(response).await;
        if snap["events"].as_array().is_some_and(|e| !e.is_empty()) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let event = &snap["events"][0];
    assert_eq!(event["role"], "user");
    assert_eq!(event["isTruncated"], true);
    assert_eq!(event["content"].as_str().unwrap().len(), 8 * 1024);

    let uri = format!("/api/feed/event?id={}", event["id"].as_str().unwrap());
    let full = json_of(get(&app, &uri, Some(TOKEN)).await).await;
    let full = full["content"].as_str().unwrap();
    assert!(full.starts_with(long.trim()) && !full.contains("FAKEfake"));

    let gone = get(&app, "/api/feed/event?id=nope", Some(TOKEN)).await;
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
    let bad = get(&app, "/api/feed/snapshot?roles=user,boss", Some(TOKEN)).await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    radar.shutdown();
}
