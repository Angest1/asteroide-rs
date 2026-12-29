//! Core system, usage, and passive Live Radar HTTP + SSE routes.

use asteroide_domain::radar::{ProviderKind, RadarConfig};
use asteroide_domain::security::redact_secrets;
use asteroide_store::prefs::{AppPrefs, PrefsStore};
use asteroide_store::RadarHistoryQuery;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::stream::Stream;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::convert::Infallible;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use crate::AppState;

pub(crate) fn err_resp(status: StatusCode, msg: impl std::fmt::Display) -> Response {
    (
        status,
        Json(json!({ "error": redact_secrets(&msg.to_string()) })),
    )
        .into_response()
}

pub async fn health() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "engine": "asteroide-rs",
        "mode": "local-readonly",
        "readOnly": true,
        "version": env!("CARGO_PKG_VERSION")
    }))
}

pub async fn get_state(State(state): State<AppState>) -> Response {
    let workspace = state.workspace.get();
    let ws_str = workspace.to_string_lossy().into_owned();
    let mut detected = BTreeSet::new();
    if workspace.is_dir() {
        detected.insert(ws_str.clone());
    }
    for raw in state.radar.detected_workspaces() {
        let p = raw.trim();
        if !p.is_empty() && std::path::Path::new(p).is_dir() {
            detected.insert(p.to_string());
        }
    }
    let sources = state.radar.get_sources().unwrap_or_default();
    Json(json!({
        "apiVersion": 6,
        "readOnly": true,
        "mode": "local-readonly",
        "version": env!("CARGO_PKG_VERSION"),
        "workspacePath": ws_str,
        "detectedWorkspaces": detected.into_iter().collect::<Vec<_>>(),
        "sources": sources,
    }))
    .into_response()
}

pub async fn get_logs(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({ "logs": state.logs.list() }))
}

pub async fn post_logs_clear(State(state): State<AppState>) -> impl IntoResponse {
    state.logs.clear();
    Json(json!({ "cleared": true }))
}

pub async fn get_radar_snapshot(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let window = q.get("window").map(String::as_str).unwrap_or("live");
    let live_only = q
        .get("liveOnly")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(window == "live");
    let provider = q.get("provider").and_then(|p| ProviderKind::from_str_id(p));
    let workspace = q.get("workspace").map(String::as_str);
    match state
        .radar
        .get_snapshot(window, live_only, provider, workspace)
    {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn radar_sse(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.radar.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(delta) => Some(Ok(Event::default()
            .event(delta.kind.clone())
            .data(serde_json::to_string(&delta).unwrap_or_default()))),
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

pub async fn get_radar_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.radar.get_session_detail(&id) {
        Ok(Some(detail)) => Json(detail).into_response(),
        Ok(None) => err_resp(StatusCode::NOT_FOUND, "Radar session not found"),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_radar_history(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let query = RadarHistoryQuery {
        from_ms: q.get("from").and_then(|v| v.parse::<i64>().ok()),
        to_ms: q.get("to").and_then(|v| v.parse::<i64>().ok()),
        provider: q.get("provider").and_then(|p| ProviderKind::from_str_id(p)),
        workspace_contains: q.get("workspace").cloned(),
        session_id: q.get("sessionId").cloned(),
        running_only: false,
        limit: q
            .get("limit")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(500),
    };
    match state.radar.query_history(&query) {
        Ok(events) => Json(json!({ "events": events })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Token totals of every provider, from their own local history (`D-010`, `D-015`).
pub async fn get_usage(State(state): State<AppState>) -> Response {
    let radar = state.radar.clone();
    match tokio::task::spawn_blocking(move || radar.usage_report()).await {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(e)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_radar_sources(State(state): State<AppState>) -> Response {
    match state.radar.get_sources() {
        Ok(sources) => Json(json!({
            "sources": sources,
            "config": state.radar.get_config()
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn post_radar_config(
    State(state): State<AppState>,
    Json(body): Json<RadarConfig>,
) -> impl IntoResponse {
    let updated = state.radar.update_config(body);
    state
        .logs
        .info("radar", "Updated Radar retention configuration");
    Json(updated)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSwitch {
    provider: ProviderKind,
    enabled: bool,
}

/// Apply the sources that the person turned off.
pub fn configure_sources(radar: &asteroide_radar::RadarService, prefs: &AppPrefs) {
    for provider in ProviderKind::ALL {
        let off = prefs
            .disabled_providers
            .iter()
            .any(|p| p == provider.as_str());
        radar.set_source_enabled(provider, !off);
    }
}

/// Start or stop watching one provider, and remember it.
pub async fn post_radar_source(
    State(state): State<AppState>,
    Json(change): Json<SourceSwitch>,
) -> Response {
    let store = PrefsStore::new_default();
    let mut prefs = store.load_or_default();
    let id = change.provider.as_str();
    prefs.disabled_providers.retain(|p| p != id);
    if !change.enabled {
        prefs.disabled_providers.push(id.to_string());
    }
    if let Err(e) = store.save(&prefs) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    configure_sources(&state.radar, &prefs);
    Json(json!({ "ok": true })).into_response()
}

pub async fn post_radar_clear(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    if body.get("confirm").and_then(Value::as_bool) != Some(true) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "Explicit confirm: true is required to clear Radar history.",
        );
    }
    match state.radar.clear_history() {
        Ok(()) => {
            state
                .logs
                .info("radar", "Cleared local Radar telemetry history");
            Json(json!({ "cleared": true })).into_response()
        }
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
