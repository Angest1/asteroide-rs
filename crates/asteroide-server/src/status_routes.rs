//! Agents tab: their plans, the images they opened and the roadmaps of their projects (`D-050`).

use asteroide_store::error::StoreError;
use asteroide_workspace::files::{is_sensitive_path, media_mime_for_path};
use asteroide_workspace::overview::read_roadmap;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use std::collections::HashMap;
use std::path::Path;

use crate::routes::err_resp;
use crate::AppState;

const IMAGES_PER_AGENT: usize = 12;
const MAX_IMAGES: usize = 144;
/// Read from the database before leaving out the ones that no longer exist.
const MAX_SEEN: usize = 600;
/// The agents tab lists whoever did something in this time.
const RECENT_MS: i64 = 30 * 60_000;

fn recent_since() -> i64 {
    chrono::Utc::now().timestamp_millis() - RECENT_MS
}

pub async fn get_status_agents(State(state): State<AppState>) -> Response {
    let radar = state.radar.clone();
    match tokio::task::spawn_blocking(move || radar.agent_plans()).await {
        Ok(plans) => Json(json!({ "plans": plans })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Images that each recent agent opened, latest first: not every image of a project.
pub async fn get_status_gallery(State(state): State<AppState>) -> Response {
    let radar = state.radar.clone();
    let found = tokio::task::spawn_blocking(move || {
        let seen = radar.db().images_seen(recent_since(), MAX_SEEN)?;
        let mut shown: HashMap<String, usize> = HashMap::new();
        Ok::<_, StoreError>(
            seen.into_iter()
                .filter(|i| !is_sensitive_path(&i.path) && media_mime_for_path(&i.path).is_some())
                .filter(|i| {
                    // Counted last, so a deleted file does not take the place of another.
                    let count = shown.entry(i.session_id.clone()).or_default();
                    let fits = *count < IMAGES_PER_AGENT && i.path.is_file();
                    *count += usize::from(fits);
                    fits
                })
                .take(MAX_IMAGES)
                .map(|i| {
                    json!({
                        "path": i.path.to_string_lossy(),
                        "sessionId": i.session_id,
                        "seenMs": i.seen_ms,
                    })
                })
                .collect::<Vec<_>>(),
        )
    });
    match found.await {
        Ok(Ok(images)) => Json(json!({ "images": images })).into_response(),
        Ok(Err(e)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Roadmaps of the projects where an agent works. A project without the file is left out.
pub async fn get_status_roadmap(State(state): State<AppState>) -> Response {
    let radar = state.radar.clone();
    let found = tokio::task::spawn_blocking(move || {
        let projects = radar.db().projects_since(recent_since())?;
        Ok::<_, StoreError>(
            projects
                .into_iter()
                .filter_map(|project| match read_roadmap(Path::new(&project)) {
                    Ok(None) => None,
                    Ok(Some(map)) => Some(json!({ "project": project, "roadmap": map })),
                    Err(code) => Some(json!({ "project": project, "error": code })),
                })
                .collect::<Vec<_>>(),
        )
    });
    match found.await {
        Ok(Ok(roadmaps)) => Json(json!({ "roadmaps": roadmaps })).into_response(),
        Ok(Err(e)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
