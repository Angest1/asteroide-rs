//! Usage limits of every provider (`ADR-0011`).

use asteroide_domain::radar::ProviderKind;
use asteroide_radar::limits::{PluginAction, PROBED};
use asteroide_store::{AppPrefs, PrefsStore};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

use crate::routes::err_resp;
use crate::AppState;

/// Enough for a chart a few hundred pixels wide.
const MAX_POINTS: usize = 240;

/// Apply the saved preferences to the limits of a radar.
pub fn configure_limits(radar: &asteroide_radar::RadarService, prefs: &AppPrefs) {
    radar.limits().configure(
        &prefs.limits.disabled_probes,
        [prefs.telemetry.port, prefs.telemetry.fallback_port],
    );
}

pub async fn get_limits(State(state): State<AppState>) -> Response {
    let radar = state.radar.clone();
    let report = tokio::task::spawn_blocking(move || {
        let token = radar.hub().listener_state().require_token;
        radar
            .limits()
            .report(radar.db(), token, radar.usage_ready())
    });
    match report.await {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(e)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Official readings only: an estimate is never stored.
pub async fn get_limits_history(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let days = q
        .get("days")
        .and_then(|d| d.parse::<i64>().ok())
        .unwrap_or(7)
        .clamp(1, 30);
    let since = asteroide_radar::parsers::now_ms() - days * 86_400_000;
    let radar = state.radar.clone();
    let rows = tokio::task::spawn_blocking(move || radar.db().limit_history(since, None)).await;
    let rows = match rows {
        Ok(Ok(rows)) => rows,
        Ok(Err(e)) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    let mut series: BTreeMap<(ProviderKind, String), Vec<(i64, f64)>> = BTreeMap::new();
    for r in rows {
        series
            .entry((r.provider, r.window_key))
            .or_default()
            .push((r.observed_at_ms, r.used_pct));
    }
    let series: Vec<Value> = series
        .into_iter()
        .map(|((provider, key), points)| {
            json!({ "provider": provider, "windowKey": key, "points": thin(points) })
        })
        .collect();
    Json(json!({ "days": days, "sinceMs": since, "series": series })).into_response()
}

/// Keep the highest reading of each slice, so that a peak never disappears.
fn thin(points: Vec<(i64, f64)>) -> Vec<(i64, f64)> {
    if points.len() <= MAX_POINTS {
        return points;
    }
    let size = points.len().div_ceil(MAX_POINTS);
    points
        .chunks(size)
        .filter_map(|c| c.iter().copied().max_by(|a, b| a.1.total_cmp(&b.1)))
        .collect()
}

pub async fn post_limits_refresh(State(state): State<AppState>) -> Response {
    Json(json!({ "accepted": state.radar.limits().refresh() })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeConfig {
    provider: ProviderKind,
    enabled: bool,
}

pub async fn post_limits_config(
    State(state): State<AppState>,
    Json(patch): Json<ProbeConfig>,
) -> Response {
    if !PROBED.contains(&patch.provider) {
        return err_resp(StatusCode::BAD_REQUEST, "This provider has no CLI to ask");
    }
    let store = PrefsStore::new_default();
    let mut prefs = store.load_or_default();
    let id = patch.provider.as_str();
    prefs.limits.disabled_probes.retain(|p| p != id);
    if !patch.enabled {
        prefs.limits.disabled_probes.push(id.to_string());
    }
    if let Err(e) = store.save(&prefs) {
        return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    state
        .radar
        .limits()
        .set_probe_enabled(patch.provider, patch.enabled);
    Json(json!({ "ok": true })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginChange {
    action: String,
    #[serde(default)]
    confirm: bool,
}

/// Install or remove AsteroIDE's Claude plugin (`D-052`): only with the user's confirmation.
pub async fn post_claude_plugin(
    State(state): State<AppState>,
    Json(change): Json<PluginChange>,
) -> Response {
    let action = match change.action.as_str() {
        "install" => PluginAction::Install,
        "remove" => PluginAction::Remove,
        _ => return err_resp(StatusCode::BAD_REQUEST, "Unknown action"),
    };
    if !change.confirm {
        return err_resp(StatusCode::BAD_REQUEST, "Confirmation required");
    }
    let radar = state.radar.clone();
    let done = tokio::task::spawn_blocking(move || {
        radar.limits().change_plugin(action, radar.cancel_token())
    });
    match done.await {
        Ok(Ok(now)) => Json(json!({ "state": now })).into_response(),
        Ok(Err(code)) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "claude plugin failed", "code": code })),
        )
            .into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_series_keeps_its_peaks_and_its_order() {
        let mut points: Vec<(i64, f64)> = (0..5000).map(|i| (i, 1.0)).collect();
        points[1234].1 = 97.0;
        let thin = thin(points);
        assert!(thin.len() <= MAX_POINTS);
        assert!(thin.contains(&(1234, 97.0)));
        assert!(thin.windows(2).all(|w| w[0].0 < w[1].0));
    }
}
