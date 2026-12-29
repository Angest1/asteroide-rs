//! Loopback-only (`127.0.0.1`) strictly read-only Axum HTTP + SSE server for
//! AsteroIDE Local Agent Radar & Inspector.

pub mod feed_routes;
mod hooks_classify;
pub mod hooks_receiver;
pub mod limits_routes;
pub mod locales;
pub mod observability_routes;
mod otlp_attrs;
pub mod otlp_proto;
mod otlp_proto_wire;
pub mod otlp_receiver;
pub mod routes;
pub mod state;
pub mod static_assets;
pub mod status_routes;
pub mod telemetry_routes;
pub mod telemetry_server;
pub mod workspace_routes;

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

pub use state::{LogBuffer, LogEntry, WorkspaceState};

#[derive(Clone)]
pub struct AppState {
    pub workspace: WorkspaceState,
    pub radar: Arc<RadarService>,
    pub feed: Arc<FeedService>,
    pub logs: LogBuffer,
    pub session_token: Option<String>,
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
        // System & internal observability logs
        .route("/api/health", get(routes::health))
        .route("/api/state", get(routes::get_state))
        .route("/api/logs", get(routes::get_logs))
        .route("/api/logs/clear", post(routes::post_logs_clear))
        // Strictly read-only workspace inspection
        .route(
            "/api/workspace/tree",
            get(workspace_routes::get_workspace_tree),
        )
        .route(
            "/api/workspace/tree/count",
            get(workspace_routes::get_workspace_tree_count),
        )
        .route(
            "/api/workspace/file",
            get(workspace_routes::get_workspace_file),
        )
        .route(
            "/api/workspace/media",
            get(workspace_routes::get_workspace_media),
        )
        .route(
            "/api/workspace/select",
            post(workspace_routes::post_workspace_select),
        )
        .route(
            "/api/workspace/search",
            get(workspace_routes::get_workspace_search),
        )
        .route(
            "/api/workspace/changes",
            get(observability_routes::get_workspace_changes),
        )
        .route(
            "/api/workspace/terminals",
            get(observability_routes::get_workspace_terminals),
        )
        // Strictly read-only Git inspection
        .route(
            "/api/workspace/git/status",
            get(workspace_routes::get_git_status),
        )
        .route(
            "/api/workspace/git/diff",
            get(workspace_routes::get_git_diff),
        )
        .route(
            "/api/workspace/git/branches",
            get(workspace_routes::get_git_branches),
        )
        .route("/api/workspace/git/log", get(workspace_routes::get_git_log))
        .route(
            "/api/workspace/git/graph",
            get(workspace_routes::get_git_log),
        )
        .route(
            "/api/workspace/git/commit-files",
            get(workspace_routes::get_git_commit_files),
        )
        .route(
            "/api/workspace/git/show-commit",
            get(workspace_routes::get_git_show_commit),
        )
        // Passive Live Multi-Provider Radar
        .route("/api/usage", get(routes::get_usage))
        // Status panel (read-only)
        .route("/api/status/agents", get(status_routes::get_status_agents))
        .route(
            "/api/status/gallery",
            get(status_routes::get_status_gallery),
        )
        .route(
            "/api/status/roadmap",
            get(status_routes::get_status_roadmap),
        )
        // Usage limits of every provider (`ADR-0011`)
        .route("/api/limits", get(limits_routes::get_limits))
        .route(
            "/api/limits/history",
            get(limits_routes::get_limits_history),
        )
        .route(
            "/api/limits/refresh",
            post(limits_routes::post_limits_refresh),
        )
        .route(
            "/api/limits/config",
            post(limits_routes::post_limits_config),
        )
        .route(
            "/api/limits/claude-plugin",
            post(limits_routes::post_claude_plugin),
        )
        .route("/api/radar/snapshot", get(routes::get_radar_snapshot))
        .route("/api/radar/stream", get(routes::radar_sse))
        .route("/api/radar/session/{id}", get(routes::get_radar_session))
        .route("/api/radar/history", get(routes::get_radar_history))
        .route("/api/radar/sources", get(routes::get_radar_sources))
        .route("/api/radar/source", post(routes::post_radar_source))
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
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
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
