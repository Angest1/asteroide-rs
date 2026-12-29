//! Authenticated main-API routes for inspecting and configuring the Local Telemetry Hub (`ADR-0009`).

use asteroide_domain::radar::ProviderKind;
use asteroide_radar::telemetry_hub::{current_timestamp_ms, HubListenerState};
use asteroide_store::{PrefsStore, TelemetryHubPrefs};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;

use crate::routes::err_resp;
use crate::{generate_session_token, AppState};

pub async fn get_telemetry_status(State(state): State<AppState>) -> impl IntoResponse {
    let hub = state.radar.hub();
    let status = hub.status_snapshot();
    let listener = hub.listener_state();
    Json(json!({
        "status": status,
        "token": if listener.require_token { listener.token } else { None }
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryConfigPatch {
    pub enabled: Option<bool>,
    pub port: Option<u16>,
    pub fallback_port: Option<u16>,
    pub require_token: Option<bool>,
    pub rotate_token: Option<bool>,
    pub local_otel_files: Option<Vec<String>>,
    pub locale: Option<String>,
}

pub async fn post_telemetry_config(
    State(state): State<AppState>,
    Json(patch): Json<TelemetryConfigPatch>,
) -> Response {
    let prefs_store = PrefsStore::new_default();
    let mut prefs = prefs_store.load_or_default();
    let mut next_tel: TelemetryHubPrefs = prefs.telemetry.clone();

    if let Some(enabled) = patch.enabled {
        next_tel.auto_start = enabled;
    }
    if let Some(port) = patch.port {
        if port < 1024 {
            return err_resp(
                StatusCode::BAD_REQUEST,
                "Port must be between 1024 and 65535",
            );
        }
        next_tel.port = port;
    }
    if let Some(fb) = patch.fallback_port {
        if fb < 1024 {
            return err_resp(
                StatusCode::BAD_REQUEST,
                "Fallback port must be between 1024 and 65535",
            );
        }
        next_tel.fallback_port = fb;
    }
    if let Some(req_tok) = patch.require_token {
        next_tel.require_token = req_tok;
    }
    if let Some(files) = patch.local_otel_files {
        next_tel.local_otel_files = files;
    }
    if let Some(loc) = patch.locale {
        prefs.locale = loc;
    }

    prefs.telemetry = next_tel.sanitized();
    if let Err(e) = prefs_store.save(&prefs) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e);
    }

    // The Claude plugin is written with these ports.
    crate::limits_routes::configure_limits(&state.radar, &prefs);

    let hub = state.radar.hub();
    let prev = hub.listener_state();
    let token = if patch.rotate_token.unwrap_or(false)
        || (prefs.telemetry.require_token && prev.token.is_none())
    {
        Some(generate_session_token())
    } else {
        prev.token
    };
    hub.set_listener_state(HubListenerState {
        enabled: prefs.telemetry.auto_start,
        listening: prev.listening,
        configured_port: prefs.telemetry.port,
        active_port: prev.active_port,
        fallback_used: prev.fallback_used,
        require_token: prefs.telemetry.require_token,
        token: token.clone(),
        locale: prefs.locale.clone(),
        local_otel_files: prefs.telemetry.local_otel_files.clone(),
    });

    Json(json!({
        "status": hub.status_snapshot(),
        "token": if prefs.telemetry.require_token { token } else { None },
        "restartRequired": prev.active_port.is_some_and(|p| p != prefs.telemetry.port)
    }))
    .into_response()
}

pub async fn get_telemetry_spans(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let window = q.get("window").map(String::as_str).unwrap_or("1h");
    let (_, window_ms) = asteroide_radar::service::parse_window(window);
    let since_ms = current_timestamp_ms() - window_ms;
    let provider = q.get("provider").and_then(|p| ProviderKind::from_str_id(p));
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(400)
        .clamp(1, 1000);
    let spans = state
        .radar
        .hub()
        .spans_since(since_ms, provider, None, limit);
    Json(json!({ "spans": spans }))
}
