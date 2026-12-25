//! Passive, authenticated read-only WebSocket handler for Remote Access (`D-030`).
//! Subscribes to shared `RadarService` and `FeedService` broadcast channels, sends `resync` on lag,
//! and disconnects immediately on session revocation or server shutdown.

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;

use crate::remote_auth::RevocationEvent;
use crate::remote_sanitize::{sanitize_feed_delta_json, sanitize_radar_delta_json};
use crate::remote_server::{authenticate_request, RemoteServerState, NO_STORE};

const MAX_WS_CONNECTIONS: usize = 10;
const WS_PING_INTERVAL: Duration = Duration::from_secs(25);
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn remote_ws_upgrade(
    State(state): State<RemoteServerState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(session) = authenticate_request(&state, &headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            NO_STORE,
            Json(json!({ "error": "Sesión requerida o revocada." })),
        )
            .into_response();
    };
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !state.is_origin_allowed(origin) {
        return (
            StatusCode::FORBIDDEN,
            NO_STORE,
            Json(json!({ "error": "Cabecera Origin rechazada." })),
        )
            .into_response();
    }
    let current = state.active_ws.fetch_add(1, Ordering::Relaxed);
    if current >= MAX_WS_CONNECTIONS {
        state.active_ws.fetch_sub(1, Ordering::Relaxed);
        return (
            StatusCode::TOO_MANY_REQUESTS,
            NO_STORE,
            Json(json!({ "error": "Demasiadas conexiones WebSocket activas." })),
        )
            .into_response();
    }

    let ws_state = state.clone();
    ws.on_upgrade(move |socket| handle_remote_ws(socket, ws_state, session.id))
}

struct WsCounterGuard(Arc<AtomicUsize>);
impl Drop for WsCounterGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn send_json_bounded(socket: &mut WebSocket, val: &serde_json::Value) -> bool {
    let text = serde_json::to_string(val).unwrap_or_default();
    matches!(
        tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(Message::Text(text.into()))).await,
        Ok(Ok(()))
    )
}

async fn handle_remote_ws(mut socket: WebSocket, state: RemoteServerState, session_id: String) {
    let _guard = WsCounterGuard(state.active_ws.clone());
    let mut radar_rx = state.radar.subscribe();
    let mut feed_rx = state.feed.subscribe();
    let mut revoke_rx = state.auth.subscribe_revocations();
    let mut ping = tokio::time::interval(WS_PING_INTERVAL);
    ping.tick().await;

    if !send_json_bounded(
        &mut socket,
        &json!({ "type": "connected", "mode": "read-only" }),
    )
    .await
    {
        return;
    }

    loop {
        tokio::select! {
            _ = state.cancel.cancelled() => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(1),
                    socket.send(Message::Close(Some(CloseFrame {
                        code: 1001,
                        reason: "Remote server stopped".into(),
                    }))),
                ).await;
                break;
            }
            rev = revoke_rx.recv() => {
                let revoked = matches!(
                    rev,
                    Ok(RevocationEvent::All) | Err(RecvError::Closed)
                ) || matches!(&rev, Ok(RevocationEvent::Single(id)) if id == &session_id);
                if revoked {
                    let _ = send_json_bounded(&mut socket, &json!({ "type": "session.revoked" })).await;
                    let _ = tokio::time::timeout(
                        Duration::from_secs(1),
                        socket.send(Message::Close(Some(CloseFrame {
                            code: 4001,
                            reason: "Session revoked".into(),
                        }))),
                    ).await;
                    break;
                }
            }
            delta = radar_rx.recv() => {
                match delta {
                    Ok(d) => {
                        let clean = sanitize_radar_delta_json(&d, state.home_dir.as_deref());
                        if !send_json_bounded(&mut socket, &clean).await { break; }
                    }
                    Err(RecvError::Lagged(_)) => {
                        let msg = json!({ "type": "resync", "reason": "radar_lag" });
                        if !send_json_bounded(&mut socket, &msg).await { break; }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            delta = feed_rx.recv() => {
                match delta {
                    Ok(d) => {
                        let clean = sanitize_feed_delta_json(&d, state.home_dir.as_deref());
                        if !send_json_bounded(&mut socket, &clean).await { break; }
                    }
                    Err(RecvError::Lagged(_)) => {
                        let msg = json!({ "type": "resync", "reason": "feed_lag" });
                        if !send_json_bounded(&mut socket, &msg).await { break; }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            _ = ping.tick() => {
                if !matches!(
                    tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(Message::Ping(Vec::new().into()))).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(p))) => {
                        let _ = tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(Message::Pong(p))).await;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
        }
    }
}
