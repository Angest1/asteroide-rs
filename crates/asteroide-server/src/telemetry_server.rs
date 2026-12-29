//! Dedicated read-only Local Telemetry Hub HTTP server (`127.0.0.1` ONLY, `ADR-0009`).
//!
//! Serves OTLP/HTTP (`/v1/traces`, `/v1/metrics`, `/v1/logs`) and non-blocking Hooks
//! (`/hooks/{provider}`, `/hooks/mcp/progress`) isolated from the Orchestrator API.
//! Zero command-execution or project-write routes exist on this router.

use asteroide_radar::feed::FeedService;
use asteroide_radar::telemetry_hub::{current_timestamp_ms, HubListenerState, TelemetryHub};
use asteroide_radar::RadarService;
use asteroide_store::TelemetryHubPrefs;
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tower_http::limit::RequestBodyLimitLayer;

use crate::hooks_receiver::{
    normalize_hook_payload, QueuedHook, HOOK_QUEUE_CAPACITY, MAX_HOOK_BODY_BYTES,
};
use crate::otlp_receiver::{
    decode_otlp_payload, otlp_ok_response, parse_otlp_logs, parse_otlp_metrics, parse_otlp_traces,
    OtlpSignal,
};

#[derive(Clone)]
pub struct TelemetryServerState {
    pub radar: Arc<RadarService>,
    pub feed: Arc<FeedService>,
    pub hub: Arc<TelemetryHub>,
    pub hook_tx: mpsc::Sender<QueuedHook>,
}

pub struct TelemetryServerHandle {
    pub bound_addr: SocketAddr,
    pub fallback_used: bool,
    pub cancel: CancellationToken,
    pub server_task: tokio::task::JoinHandle<()>,
    pub worker_task: tokio::task::JoinHandle<()>,
}

impl TelemetryServerHandle {
    pub fn shutdown(self) {
        self.cancel.cancel();
        self.server_task.abort();
        self.worker_task.abort();
    }
}

/// Start the read-only loopback Telemetry Hub server on `127.0.0.1:<port>` (fallback `<fallback_port>`).
pub async fn start_telemetry_server(
    radar: Arc<RadarService>,
    feed: Arc<FeedService>,
    prefs: &TelemetryHubPrefs,
    locale: &str,
    optional_token: Option<String>,
    cancel: CancellationToken,
) -> std::io::Result<TelemetryServerHandle> {
    let hub = radar.hub().clone();
    let (listener, fallback_used) =
        bind_loopback_with_fallback(prefs.port, prefs.fallback_port).await?;
    let bound_addr = listener.local_addr()?;

    hub.set_listener_state(HubListenerState {
        enabled: prefs.auto_start,
        listening: true,
        configured_port: prefs.port,
        active_port: Some(bound_addr.port()),
        fallback_used,
        require_token: prefs.require_token,
        token: optional_token,
        locale: locale.to_string(),
        local_otel_files: prefs.local_otel_files.clone(),
    });

    let (hook_tx, mut hook_rx) = mpsc::channel::<QueuedHook>(HOOK_QUEUE_CAPACITY);
    let worker_radar = radar.clone();
    let worker_feed = feed.clone();
    let worker_hub = hub.clone();
    let worker_cancel = cancel.clone();
    let worker_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = worker_cancel.cancelled() => break,
                item = hook_rx.recv() => {
                    let Some(queued) = item else { break };
                    for ev in normalize_hook_payload(&queued) {
                        let res = worker_hub.ingest(ev);
                        worker_radar.apply_hub_ingest(&res);
                        worker_feed.ingest_hub_updates(res.feed_updates);
                    }
                }
            }
        }
    });

    let state = TelemetryServerState {
        radar,
        feed,
        hub: hub.clone(),
        hook_tx,
    };
    let app = build_telemetry_router(state);
    let srv_cancel = cancel.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                srv_cancel.cancelled().await;
            })
            .await;
    });

    Ok(TelemetryServerHandle {
        bound_addr,
        fallback_used,
        cancel,
        server_task,
        worker_task,
    })
}

async fn bind_loopback_with_fallback(
    primary: u16,
    fallback: u16,
) -> std::io::Result<(TcpListener, bool)> {
    let addr1 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), primary);
    match TcpListener::bind(addr1).await {
        Ok(l) => Ok((l, false)),
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && fallback != primary => {
            let addr2 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), fallback);
            TcpListener::bind(addr2).await.map(|l| (l, true))
        }
        Err(e) => Err(e),
    }
}

pub fn build_telemetry_router(state: TelemetryServerState) -> Router {
    Router::new()
        .route("/health", get(telemetry_health))
        .route("/v1/traces", post(handle_otlp_traces))
        .route("/v1/metrics", post(handle_otlp_metrics))
        .route("/v1/logs", post(handle_otlp_logs))
        .route("/hooks/{provider}", post(handle_provider_hook))
        .route("/hooks/mcp/progress", post(handle_mcp_progress_hook))
        .route("/limits/claude", post(handle_claude_limits))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            optional_local_token_guard,
        ))
        .layer(RequestBodyLimitLayer::new(4 * 1024 * 1024))
        .layer(middleware::from_fn(telemetry_security_headers))
        .with_state(state)
}

async fn optional_local_token_guard(
    State(state): State<TelemetryServerState>,
    request: Request,
    next: Next,
) -> Response {
    if request.method() == Method::OPTIONS || request.uri().path() == "/health" {
        return next.run(request).await;
    }
    let cfg = state.hub.listener_state();
    if cfg.require_token {
        let Some(expected) = cfg.token.as_deref().filter(|t| !t.is_empty()) else {
            return next.run(request).await;
        };
        let header_tok = request
            .headers()
            .get("x-asteroide-hook-token")
            .and_then(|v| v.to_str().ok())
            .or_else(|| {
                request
                    .headers()
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.strip_prefix("Bearer "))
            });
        if header_tok != Some(expected) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid or missing telemetry token" })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

async fn telemetry_security_headers(request: Request, next: Next) -> Response {
    let mut resp = next.run(request).await;
    let h = resp.headers_mut();
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

async fn telemetry_health(State(state): State<TelemetryServerState>) -> impl IntoResponse {
    let snap = state.hub.status_snapshot();
    Json(json!({
        "ok": true,
        "mode": "read-only",
        "bind": snap.bind_address,
        "counters": snap.counters
    }))
}

async fn handle_otlp_traces(
    State(state): State<TelemetryServerState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    ingest_otlp(state, OtlpSignal::Traces, headers, body)
}

async fn handle_otlp_metrics(
    State(state): State<TelemetryServerState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    ingest_otlp(state, OtlpSignal::Metrics, headers, body)
}

async fn handle_otlp_logs(
    State(state): State<TelemetryServerState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    ingest_otlp(state, OtlpSignal::Logs, headers, body)
}

fn ingest_otlp(
    state: TelemetryServerState,
    signal: OtlpSignal,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (val, format) = match decode_otlp_payload(signal, &headers, &body) {
        Ok(ok) => ok,
        Err((status, msg)) => return (status, Json(json!({ "error": msg }))).into_response(),
    };
    let events = match signal {
        OtlpSignal::Traces => parse_otlp_traces(&val),
        OtlpSignal::Metrics => parse_otlp_metrics(&val),
        OtlpSignal::Logs => parse_otlp_logs(&val),
    };
    for ev in events {
        let res = state.hub.ingest(ev);
        state.radar.apply_hub_ingest(&res);
        state.feed.ingest_hub_updates(res.feed_updates);
    }
    otlp_ok_response(format)
}

/// Percentages sent by AsteroIDE's Claude plugin (`ADR-0011`). The JSON content type keeps web
/// pages out: a browser asks for permission before sending it, and nobody answers here.
async fn handle_claude_limits(
    State(state): State<TelemetryServerState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.split(';').next().map(str::trim) == Some("application/json"));
    if !is_json {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    match state.radar.limits().ingest_claude(state.radar.db(), &body) {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(why) => (StatusCode::BAD_REQUEST, Json(json!({ "error": why }))).into_response(),
    }
}

async fn handle_provider_hook(
    State(state): State<TelemetryServerState>,
    AxumPath(provider): AxumPath<String>,
    body: Bytes,
) -> Response {
    enqueue_hook(&state, provider, false, body)
}

async fn handle_mcp_progress_hook(
    State(state): State<TelemetryServerState>,
    body: Bytes,
) -> Response {
    enqueue_hook(&state, "auto".into(), true, body)
}

fn enqueue_hook(
    state: &TelemetryServerState,
    provider_param: String,
    is_mcp_progress: bool,
    body: Bytes,
) -> Response {
    if body.len() > MAX_HOOK_BODY_BYTES {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "Hook payload exceeds 512 KB limit" })),
        )
            .into_response();
    }
    if provider_param.len() > 48
        || !provider_param
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid provider identifier" })),
        )
            .into_response();
    }

    let queued = QueuedHook {
        provider_param,
        is_mcp_progress,
        received_at_ms: current_timestamp_ms(),
        body: body.to_vec(),
    };
    // Strictly non-blocking: if the channel is full, record drop and still return 200 OK.
    if state.hook_tx.try_send(queued).is_err() {
        state.hub.record_backpressure_drop();
    }
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}
