//! Loopback-only (`127.0.0.1`) Axum HTTP + SSE server for AsteroIDE Orchestrator and Live Radar.

pub mod feed_routes;
mod hooks_classify;
pub mod hooks_receiver;
pub mod locales;
mod otlp_attrs;
pub mod otlp_proto;
mod otlp_proto_wire;
pub mod otlp_receiver;
pub mod remote_assets;
pub mod remote_auth;
mod remote_auth_helpers;
pub mod remote_sanitize;
pub mod remote_server;
mod remote_ws;
pub mod routes;
pub mod static_assets;
pub mod tailscale_bridge;
pub mod telemetry_routes;
pub mod telemetry_server;

use asteroide_orchestrator::Orchestrator;
use asteroide_radar::feed::FeedService;
use asteroide_radar::RadarService;
use axum::extract::Request;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rand::Rng;
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;

#[derive(Clone)]
pub struct AppState {
    pub orchestrator: Arc<Orchestrator>,
    pub radar: Arc<RadarService>,
    pub feed: Arc<FeedService>,
    pub session_token: Option<String>,
    pub default_mode: String,
}

/// Generate a cryptographically random 256-bit hex token for one launch, in desktop and browser mode.
pub fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin: &HeaderValue, _| {
            let Ok(s) = origin.to_str() else { return false };
            s == "http://tauri.localhost"
                || s == "https://tauri.localhost"
                || s == "tauri://localhost"
                || s.starts_with("http://127.0.0.1:")
                || s.starts_with("http://localhost:")
        }))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION]);

    let api = Router::new()
        // System & SSE
        .route("/api/health", get(routes::health))
        .route("/api/state", get(routes::get_state))
        .route("/api/metrics", get(routes::get_metrics))
        .route("/api/logs", get(routes::get_logs))
        .route("/api/events", get(routes::orchestrator_sse))
        .route("/api/models", get(routes::get_models))
        .route("/api/profiles", get(routes::get_profiles))
        // Chat
        .route("/api/chat", post(routes::post_chat))
        // Tasks & artifacts
        .route("/api/tasks/{id}", get(routes::get_task))
        .route("/api/tasks/{id}/changes", get(routes::get_task_changes))
        .route("/api/tasks/{id}/terminals", get(routes::get_task_terminals))
        .route("/api/tasks/{id}/{action}", post(routes::post_task_action))
        .route("/api/artifact", get(routes::get_artifact))
        // Config mutations
        .route("/api/config/agent", post(routes::post_config_agent))
        .route(
            "/api/config/agent/auto-approve",
            post(routes::post_config_auto_approve),
        )
        .route("/api/config/stage", post(routes::post_config_stage))
        .route(
            "/api/config/pipeline/preset",
            post(routes::post_config_preset),
        )
        .route(
            "/api/config/stage/when",
            post(routes::post_config_stage_when),
        )
        .route("/api/config/role", post(routes::post_config_role))
        .route("/api/config/gate", post(routes::post_config_gate))
        .route("/api/config/move", post(routes::post_config_move))
        .route(
            "/api/config/profile/create",
            post(routes::post_config_profile_create),
        )
        .route(
            "/api/config/profile/delete",
            post(routes::post_config_profile_delete),
        )
        // Workspace explorer, files & search
        .route("/api/workspace/tree", get(routes::get_workspace_tree))
        .route(
            "/api/workspace/tree/count",
            get(routes::get_workspace_tree_count),
        )
        .route(
            "/api/workspace/file",
            get(routes::get_workspace_file).post(routes::post_workspace_file),
        )
        .route("/api/workspace/select", post(routes::post_workspace_select))
        .route(
            "/api/workspace/file/create",
            post(routes::post_workspace_create),
        )
        .route(
            "/api/workspace/file/rename",
            post(routes::post_workspace_rename),
        )
        .route(
            "/api/workspace/file/delete",
            post(routes::post_workspace_delete),
        )
        .route("/api/workspace/search", get(routes::get_workspace_search))
        .route(
            "/api/workspace/search/replace",
            post(routes::post_workspace_replace),
        )
        // Git
        .route("/api/workspace/git/status", get(routes::get_git_status))
        .route("/api/workspace/git/diff", get(routes::get_git_diff))
        .route(
            "/api/workspace/git/branches",
            get(routes::get_git_branches).post(routes::post_git_branches),
        )
        .route("/api/workspace/git/init", post(routes::post_git_init))
        .route("/api/workspace/git/stage", post(routes::post_git_stage))
        .route("/api/workspace/git/unstage", post(routes::post_git_unstage))
        .route("/api/workspace/git/commit", post(routes::post_git_commit))
        .route("/api/workspace/git/log", post(routes::post_git_log))
        .route("/api/workspace/git/graph", post(routes::post_git_log))
        .route(
            "/api/workspace/git/checkout",
            post(routes::post_git_checkout),
        )
        .route(
            "/api/workspace/git/branch-create",
            post(routes::post_git_branch_create),
        )
        // Live Multi-Provider Radar
        .route("/api/usage", get(routes::get_usage))
        .route("/api/radar/snapshot", get(routes::get_radar_snapshot))
        .route("/api/radar/stream", get(routes::radar_sse))
        .route("/api/radar/session/{id}", get(routes::get_radar_session))
        .route("/api/radar/history", get(routes::get_radar_history))
        .route("/api/radar/sources", get(routes::get_radar_sources))
        .route("/api/radar/config", post(routes::post_radar_config))
        .route("/api/radar/clear", post(routes::post_radar_clear))
        // Live chat feed (read-only)
        .route("/api/feed/snapshot", get(feed_routes::snapshot))
        .route("/api/feed/stream", get(feed_routes::stream))
        .route("/api/feed/event", get(feed_routes::full_event))
        // Local Telemetry Hub status, config & Waterfall spans
        .route(
            "/api/telemetry/status",
            get(telemetry_routes::get_telemetry_status),
        )
        .route(
            "/api/telemetry/config",
            post(telemetry_routes::post_telemetry_config),
        )
        .route(
            "/api/telemetry/spans",
            get(telemetry_routes::get_telemetry_spans),
        )
        // Internationalization catalogs (built-in + external community locales)
        .route("/api/locales", get(locales::get_locales_list))
        .route("/api/locales/{code}", get(locales::get_locale_catalog))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_session_token,
        ));

    Router::new()
        .merge(api)
        .fallback(static_assets::serve_embedded)
        .layer(RequestBodyLimitLayer::new(8 * 1024 * 1024))
        .layer(cors)
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

async fn require_session_token(
    axum::extract::State(state): axum::extract::State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    if request.method() == Method::OPTIONS || request.uri().path() == "/api/health" {
        return next.run(request).await;
    }
    if let Some(expected) = &state.session_token {
        let auth_ok = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .map(|tok| tok == expected)
            .unwrap_or(false);
        if !auth_ok {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized: invalid or missing session token." })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        ),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

/// Bind strictly to loopback `127.0.0.1:<port>` (pass `0` for an ephemeral OS port) and serve until `cancel`.
pub async fn start_loopback_server(
    state: AppState,
    port: u16,
    cancel: CancellationToken,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let listener = TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let app = build_router(state);

    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                cancel.cancelled().await;
            })
            .await;
    });
    Ok((bound, handle))
}
