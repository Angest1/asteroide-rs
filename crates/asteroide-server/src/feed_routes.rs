//! Live chat feed over HTTP and SSE. Read-only. `require_session_token` covers all of it.

use asteroide_domain::feed::ChatRole;
use asteroide_radar::feed::{FeedDelta, FeedQuery};
use axum::extract::{Query, State};
use axum::http::{header, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::stream::Stream;
use serde::Deserialize;
use serde_json::json;
use std::convert::Infallible;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use crate::routes::err_resp;
use crate::AppState;

const DEFAULT_LIMIT: usize = 400;
const MAX_LIMIT: usize = 1000;
/// Chats never stay in the cache of a browser.
const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "no-store")];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotParams {
    provider: Option<String>,
    workspace: Option<String>,
    session_id: Option<String>,
    /// Roles separated by commas.
    roles: Option<String>,
    limit: Option<usize>,
}

pub async fn snapshot(State(state): State<AppState>, Query(q): Query<SnapshotParams>) -> Response {
    let some = |v: Option<String>| v.filter(|s| !s.is_empty());
    let roles: Option<Vec<ChatRole>> = some(q.roles)
        .map(|raw| raw.split(',').map(ChatRole::from_str_id).collect())
        .unwrap_or(Some(Vec::new()));
    let Some(roles) = roles else {
        return err_resp(StatusCode::BAD_REQUEST, "unknown role");
    };
    let query = FeedQuery {
        provider: some(q.provider),
        workspace: some(q.workspace),
        session_id: some(q.session_id),
        roles,
        limit: q.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT),
    };
    (NO_STORE, Json(state.feed.snapshot(&query))).into_response()
}

pub async fn stream(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let stream = BroadcastStream::new(state.feed.subscribe()).map(|item| {
        // A reader that fell behind asks for a snapshot instead of missing messages.
        let delta = item.unwrap_or(FeedDelta {
            kind: "feed.resync",
            sessions: Vec::new(),
            events: Vec::new(),
        });
        Ok(Event::default()
            .event(delta.kind)
            .data(serde_json::to_string(&delta).unwrap_or_default()))
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

#[derive(Deserialize)]
pub struct EventParams {
    id: String,
}

/// Whole text of a truncated message.
pub async fn full_event(State(state): State<AppState>, Query(q): Query<EventParams>) -> Response {
    match state.feed.full_text(&q.id) {
        Some(content) => (NO_STORE, Json(json!({ "content": content }))).into_response(),
        None => err_resp(
            StatusCode::NOT_FOUND,
            "El texto completo ya no está en memoria.",
        ),
    }
}
