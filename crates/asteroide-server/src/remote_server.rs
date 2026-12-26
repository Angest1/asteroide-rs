//! Read-only, loopback-only (`127.0.0.1`) HTTP & WebSocket server for personal Remote Access.
//! Reuses the desktop app's shared `RadarService` and `FeedService` broadcast channels directly.

use asteroide_radar::feed::{FeedQuery, FeedService};
use asteroide_radar::RadarService;
use axum::extract::{Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::limit::RequestBodyLimitLayer;

use crate::locales::{get_locale_catalog, get_locales_list};
use crate::remote_assets::serve_mobile_asset;
use crate::remote_auth::{
    extract_session_cookie, PairError, RemoteAuthStore, REMOTE_SESSION_COOKIE,
};
use crate::remote_sanitize::{build_remote_snapshot_json, sanitize_full_event_text};
use crate::remote_ws::remote_ws_upgrade;

const REMOTE_FEED_SNAPSHOT_LIMIT: usize = 150;
pub(crate) const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "no-store")];

#[derive(Clone)]
pub struct RemoteServerState {
    pub auth: Arc<RemoteAuthStore>,
    pub radar: Arc<RadarService>,
    pub feed: Arc<FeedService>,
    pub allowed_origins: Arc<RwLock<Vec<String>>>,
    pub cancel: CancellationToken,
    pub home_dir: Option<PathBuf>,
    pub active_ws: Arc<AtomicUsize>,
}

impl RemoteServerState {
    pub fn new(
        auth: Arc<RemoteAuthStore>,
        radar: Arc<RadarService>,
        feed: Arc<FeedService>,
        allowed_origins: Arc<RwLock<Vec<String>>>,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            auth,
            radar,
            feed,
            allowed_origins,
            cancel,
            home_dir: dirs::home_dir(),
            active_ws: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn is_origin_allowed(&self, origin: Option<&str>) -> bool {
        let Some(candidate) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let normalized = candidate.trim_end_matches('/').to_ascii_lowercase();
        let allowed = self
            .allowed_origins
            .read()
            .unwrap_or_else(|e| e.into_inner());
        allowed
            .iter()
            .any(|o| o.trim_end_matches('/').to_ascii_lowercase() == normalized)
    }

    fn has_https_origin(&self) -> bool {
        let allowed = self
            .allowed_origins
            .read()
            .unwrap_or_else(|e| e.into_inner());
        allowed.iter().any(|o| o.starts_with("https://"))
    }
}

pub fn build_remote_router(state: RemoteServerState) -> Router {
    Router::new()
        .route("/remote/health", get(remote_health))
        .route("/remote/pair", get(remote_pair))
        .route("/remote/logout", post(remote_logout))
        .route("/remote/api/snapshot", get(remote_snapshot))
        .route("/remote/api/feed/event", get(remote_full_event))
        .route("/remote/api/locales", get(get_locales_list))
        .route("/remote/api/locales/{code}", get(get_locale_catalog))
        .route("/remote/ws", get(remote_ws_upgrade))
        .fallback(serve_mobile_asset)
        .layer(RequestBodyLimitLayer::new(64 * 1024))
        .layer(middleware::from_fn(remote_security_headers))
        .with_state(state)
}

/// Bind strictly to loopback `127.0.0.1:<port>` with graceful shutdown on `cancel`.
pub async fn start_remote_server(
    state: RemoteServerState,
    port: u16,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let listener = TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let cancel = state.cancel.clone();
    let app = build_remote_router(state);

    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                cancel.cancelled().await;
            })
            .await;
    });
    Ok((bound, handle))
}

async fn remote_security_headers(request: Request, next: Next) -> Response {
    let is_remote_route = request.uri().path().starts_with("/remote/");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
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
    headers.insert(
        header::HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    if is_remote_route {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

async fn remote_health() -> impl IntoResponse {
    (NO_STORE, Json(json!({ "ok": true, "mode": "read-only" })))
}

#[derive(Deserialize)]
struct PairQuery {
    #[serde(default)]
    t: String,
}

fn is_https_request(headers: &HeaderMap, state: &RemoteServerState) -> bool {
    if let Some(proto) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
    {
        if proto
            .split(',')
            .next()
            .is_some_and(|p| p.trim().eq_ignore_ascii_case("https"))
        {
            return true;
        }
    }
    if let Some(fwd) = headers.get("forwarded").and_then(|v| v.to_str().ok()) {
        if fwd.to_ascii_lowercase().contains("proto=https") {
            return true;
        }
    }
    // If accessed over a non-loopback Host (e.g. Tailscale MagicDNS) while an HTTPS origin is configured.
    if state.has_https_origin() {
        if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
            let h = host.trim().to_ascii_lowercase();
            if !h.starts_with("127.0.0.1") && !h.starts_with("localhost") {
                return true;
            }
        }
    }
    false
}

fn build_session_cookie_header(value: &str, secure: bool) -> String {
    let mut cookie = format!("{REMOTE_SESSION_COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

fn build_clear_cookie_header(secure: bool) -> String {
    let mut cookie =
        format!("{REMOTE_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict");
    if secure {
        cookie.push_str("; Secure");
    }
    cookie
}

async fn remote_pair(
    State(state): State<RemoteServerState>,
    headers: HeaderMap,
    Query(q): Query<PairQuery>,
) -> Response {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    // Never trust spoofable X-Forwarded-For for rate limiting (`SEC-02.6`); bind to loopback peer bucket
    // plus global backstop inside `RemoteAuthStore`.
    let client_key = "loopback";
    let wants_html = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/html"));

    match state.auth.exchange_pairing_token(&q.t, ua, client_key) {
        Ok((session_token, _info)) => {
            let secure = is_https_request(&headers, &state);
            let cookie = build_session_cookie_header(&session_token, secure);
            let mut resp = Redirect::to("/?view=mobile").into_response();
            *resp.status_mut() = StatusCode::SEE_OTHER;
            if let Ok(val) = HeaderValue::from_str(&cookie) {
                resp.headers_mut().insert(header::SET_COOKIE, val);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        Err(PairError::RateLimited { retry_after_secs }) => {
            let mut resp = if wants_html {
                pair_error_html(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Demasiados intentos",
                    "Espera unos minutos antes de volver a escanear un código QR.",
                )
            } else {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({ "error": "Demasiados intentos de emparejamiento.", "retryAfter": retry_after_secs })),
                )
                    .into_response()
            };
            if let Ok(val) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, val);
            }
            resp
        }
        Err(PairError::InvalidOrExpired) => {
            if wants_html {
                pair_error_html(
                    StatusCode::UNAUTHORIZED,
                    "Código QR inválido o expirado",
                    "Genera un nuevo código QR desde AsteroIDE en tu escritorio (caduca a los 120 s y es de un solo uso).",
                )
            } else {
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "Token de emparejamiento inválido o expirado." })),
                )
                    .into_response()
            }
        }
        Err(PairError::TooManySessions) => {
            if wants_html {
                pair_error_html(
                    StatusCode::FORBIDDEN,
                    "Límite de dispositivos alcanzado",
                    "Revoca una sesión desde los ajustes de Acceso Remoto en el escritorio para emparejar otro dispositivo.",
                )
            } else {
                (
                    StatusCode::FORBIDDEN,
                    Json(
                        json!({ "error": "Límite máximo de dispositivos emparejados alcanzado." }),
                    ),
                )
                    .into_response()
            }
        }
    }
}

fn pair_error_html(status: StatusCode, title: &str, detail: &str) -> Response {
    let body = format!(
        "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title} — AsteroIDE</title><style>body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e15;color:#f5f7fc;font-family:system-ui,-apple-system,sans-serif;padding:24px}}main{{max-width:420px;background:#16192b;border-radius:14px;padding:24px;line-height:1.5}}h1{{margin:0 0 8px;font-size:1.15rem}}p{{margin:0;color:#929cb8;font-size:.95rem}}</style></head><body><main><h1>{title}</h1><p>{detail}</p></main></body></html>"
    );
    (
        status,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        body,
    )
        .into_response()
}

pub(crate) fn authenticate_request(
    state: &RemoteServerState,
    headers: &HeaderMap,
) -> Option<crate::remote_auth::RemoteSessionInfo> {
    let cookie_hdr = headers.get(header::COOKIE).and_then(|v| v.to_str().ok());
    let token = extract_session_cookie(cookie_hdr)?;
    state.auth.authenticate_session(&token)
}

fn json_err(status: StatusCode, msg: &str) -> Response {
    (status, NO_STORE, Json(json!({ "error": msg }))).into_response()
}

async fn remote_logout(State(state): State<RemoteServerState>, headers: HeaderMap) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !state.is_origin_allowed(origin) {
        return json_err(StatusCode::FORBIDDEN, "Origin no permitido.");
    }
    if let Some(cookie_hdr) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        if let Some(tok) = extract_session_cookie(Some(cookie_hdr)) {
            state.auth.revoke_session_by_cookie(&tok);
        }
    }
    let secure = is_https_request(&headers, &state);
    let mut resp = (StatusCode::OK, NO_STORE, Json(json!({ "ok": true }))).into_response();
    if let Ok(val) = HeaderValue::from_str(&build_clear_cookie_header(secure)) {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
    resp
}

async fn remote_snapshot(State(state): State<RemoteServerState>, headers: HeaderMap) -> Response {
    if authenticate_request(&state, &headers).is_none() {
        return json_err(StatusCode::UNAUTHORIZED, "Sesión requerida o revocada.");
    }
    let Ok(radar_snap) = state.radar.get_snapshot("1h", false, None, None) else {
        return json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "No se pudo leer el estado del radar.",
        );
    };
    let feed_snap = state.feed.snapshot(&FeedQuery {
        limit: REMOTE_FEED_SNAPSHOT_LIMIT,
        ..Default::default()
    });
    let payload = build_remote_snapshot_json(
        &radar_snap,
        &feed_snap,
        state.home_dir.as_deref(),
        state.auth.now_ms(),
    );
    (StatusCode::OK, NO_STORE, Json(payload)).into_response()
}

#[derive(Deserialize)]
struct FullEventQuery {
    id: String,
}

async fn remote_full_event(
    State(state): State<RemoteServerState>,
    headers: HeaderMap,
    Query(q): Query<FullEventQuery>,
) -> Response {
    if authenticate_request(&state, &headers).is_none() {
        return json_err(StatusCode::UNAUTHORIZED, "Sesión requerida o revocada.");
    }
    let id = q.id.trim();
    if id.is_empty() || id.len() > 64 {
        return json_err(StatusCode::BAD_REQUEST, "Identificador inválido.");
    }
    match state.feed.full_text(id) {
        Some(raw) => (
            StatusCode::OK,
            NO_STORE,
            Json(json!({ "content": sanitize_full_event_text(&raw) })),
        )
            .into_response(),
        None => json_err(
            StatusCode::NOT_FOUND,
            "El texto completo ya no está en memoria.",
        ),
    }
}
