//! Hermetic security & integration tests for read-only Remote Access (`remote_auth`,
//! `remote_sanitize`, `remote_server`, and `tailscale_bridge`). Zero live LLMs or network calls.

use asteroide_domain::radar::{
    AgentPhase, ProviderKind, RadarConfig, TelemetryEvent, TelemetryEventKind,
};
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::remote_auth::{
    render_qr_svg, PairError, RemoteAuthStore, PAIRING_TTL_SECS, REMOTE_SESSION_COOKIE,
    SESSION_ABSOLUTE_TTL_SECS, SESSION_IDLE_TTL_SECS,
};
use asteroide_server::remote_server::{
    build_remote_router, start_remote_server, RemoteServerState,
};
use asteroide_server::tailscale_bridge::{
    extract_origin, normalize_https_base_url, parse_tailscale_serve_json,
    parse_tailscale_status_json, suggested_serve_command,
};
use asteroide_store::RadarDb;
use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

struct TestHarness {
    _dir: TempDir,
    auth: Arc<RemoteAuthStore>,
    radar: Arc<RadarService>,
    feed: Arc<FeedService>,
    allowed_origins: Arc<RwLock<Vec<String>>>,
    cancel: CancellationToken,
}

impl TestHarness {
    fn new(allowed_origins: Vec<String>) -> Self {
        let dir = TempDir::new().expect("tempdir");
        let clock = Arc::new(AtomicI64::new(1_760_000_000_000));
        let auth = Arc::new(RemoteAuthStore::with_clock(Arc::new(move || {
            clock.load(Ordering::SeqCst)
        })));
        let db = RadarDb::open(dir.path().join("radar.db")).expect("radar db");
        let roots = ProviderRoots::default();
        let radar = RadarService::start(db, roots, RadarConfig::default());
        let feed = FeedService::new(radar.clone(), FeedRoots::default());
        Self {
            _dir: dir,
            auth,
            radar,
            feed,
            allowed_origins: Arc::new(RwLock::new(allowed_origins)),
            cancel: CancellationToken::new(),
        }
    }

    fn state(&self) -> RemoteServerState {
        let mut st = RemoteServerState::new(
            self.auth.clone(),
            self.radar.clone(),
            self.feed.clone(),
            self.allowed_origins.clone(),
            self.cancel.clone(),
        );
        st.home_dir = Some(PathBuf::from(r"C:\Users\Angelo"));
        st
    }
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.feed.shutdown();
        self.radar.shutdown();
    }
}

fn extract_cookie_pair(set_cookie: &str) -> String {
    set_cookie
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Minimal RFC 6455 client frame reader over a raw loopback TCP stream for hermetic WS tests.
async fn read_ws_text_frame(stream: &mut TcpStream) -> Option<String> {
    let mut head = [0u8; 2];
    tokio::time::timeout(Duration::from_secs(3), stream.read_exact(&mut head))
        .await
        .ok()?
        .ok()?;
    let opcode = head[0] & 0x0f;
    let mut len = (head[1] & 0x7f) as usize;
    if len == 126 {
        let mut ext = [0u8; 2];
        stream.read_exact(&mut ext).await.ok()?;
        len = u16::from_be_bytes(ext) as usize;
    } else if len == 127 {
        let mut ext = [0u8; 8];
        stream.read_exact(&mut ext).await.ok()?;
        len = u64::from_be_bytes(ext) as usize;
    }
    let mut payload = vec![0u8; len];
    stream.read_exact(&mut payload).await.ok()?;
    if opcode == 0x01 {
        String::from_utf8(payload).ok()
    } else {
        None
    }
}

async fn read_ws_frame_matching(
    stream: &mut TcpStream,
    max_frames: usize,
    predicate: impl Fn(&str) -> bool,
) -> Option<String> {
    for _ in 0..max_frames {
        let frame = read_ws_text_frame(stream).await?;
        if predicate(&frame) {
            return Some(frame);
        }
    }
    None
}

async fn open_raw_ws(
    addr: std::net::SocketAddr,
    cookie: Option<&str>,
    origin: Option<&str>,
) -> (u16, String, TcpStream) {
    let mut stream = TcpStream::connect(addr).await.expect("connect loopback");
    let mut req = format!(
        "GET /remote/ws HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
    );
    if let Some(c) = cookie {
        req.push_str(&format!("Cookie: {c}\r\n"));
    }
    if let Some(o) = origin {
        req.push_str(&format!("Origin: {o}\r\n"));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.expect("write req");

    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        tokio::time::timeout(Duration::from_secs(3), stream.read_exact(&mut byte))
            .await
            .expect("header timeout")
            .expect("header read");
        buf.push(byte[0]);
    }
    let headers_str = String::from_utf8_lossy(&buf).into_owned();
    let status = headers_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (status, headers_str, stream)
}

#[test]
fn qr_pairing_token_is_256bit_single_use_and_expires_after_120s() {
    let clock = Arc::new(AtomicI64::new(1_760_000_000_000));
    let clk = clock.clone();
    let auth = RemoteAuthStore::with_clock(Arc::new(move || clk.load(Ordering::SeqCst)));

    let ticket = auth.issue_pairing_token();
    assert_eq!(
        ticket.token.len(),
        64,
        "token must carry 256 bits of hex entropy"
    );
    assert_eq!(ticket.ttl_seconds, PAIRING_TTL_SECS as u64);

    let svg = render_qr_svg(&format!("https://pc.ts.net/remote/pair?t={}", ticket.token))
        .expect("local svg qr");
    assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
    assert!(svg.contains("<svg") && svg.contains("</svg>"));

    // First exchange succeeds before 120s.
    clock.fetch_add(60_000, Ordering::SeqCst);
    let (session_tok, info) = auth
        .exchange_pairing_token(
            &ticket.token,
            Some("Mozilla/5.0 Android Chrome/130.0"),
            "p1",
        )
        .expect("first exchange succeeds");
    assert_eq!(session_tok.len(), 64);
    assert_eq!(info.user_agent_summary, "Chrome · Android");

    // Second use of the exact same token MUST fail immediately (single-use).
    let replay = auth.exchange_pairing_token(&ticket.token, None, "p1");
    assert_eq!(replay, Err(PairError::InvalidOrExpired));

    // A fresh token expires strictly at 120s.
    let ticket2 = auth.issue_pairing_token();
    clock.fetch_add(PAIRING_TTL_SECS * 1000, Ordering::SeqCst);
    let expired = auth.exchange_pairing_token(&ticket2.token, None, "p2");
    assert_eq!(expired, Err(PairError::InvalidOrExpired));
}

#[test]
fn session_policy_enforces_24h_idle_7d_absolute_and_5_device_cap() {
    let clock = Arc::new(AtomicI64::new(1_760_000_000_000));
    let clk = clock.clone();
    let auth = RemoteAuthStore::with_clock(Arc::new(move || clk.load(Ordering::SeqCst)));

    let mut cookies = Vec::new();
    for i in 0..5 {
        let t = auth.issue_pairing_token();
        let (tok, _) = auth
            .exchange_pairing_token(&t.token, Some("Safari iPhone"), &format!("dev-{i}"))
            .expect("pair within 5-device cap");
        cookies.push(tok);
    }

    // 6th active device rejected while all 5 were recently active (< 1h).
    let t6 = auth.issue_pairing_token();
    assert_eq!(
        auth.exchange_pairing_token(&t6.token, None, "dev-6"),
        Err(PairError::TooManySessions)
    );

    // Advance 2 hours; keep 4 devices active so oldest idle device (>1h) can be evicted on 6th pair.
    clock.fetch_add(2 * 3600 * 1000, Ordering::SeqCst);
    for c in cookies.iter().skip(1) {
        assert!(auth.authenticate_session(c).is_some());
    }
    let t7 = auth.issue_pairing_token();
    let (tok7, _) = auth
        .exchange_pairing_token(&t7.token, None, "dev-7")
        .expect("evicts oldest idle device");
    assert!(auth.authenticate_session(&cookies[0]).is_none());
    assert!(auth.authenticate_session(&tok7).is_some());

    // Idle 24h expires unused sessions.
    clock.fetch_add(SESSION_IDLE_TTL_SECS * 1000, Ordering::SeqCst);
    assert!(auth.authenticate_session(&tok7).is_none());

    // Absolute 7d expires even actively-used sessions.
    let tabs = auth.issue_pairing_token();
    let (tok_abs, _) = auth
        .exchange_pairing_token(&tabs.token, None, "abs")
        .unwrap();
    for _ in 0..6 {
        clock.fetch_add(24 * 3600 * 1000 - 60_000, Ordering::SeqCst);
        assert!(auth.authenticate_session(&tok_abs).is_some());
    }
    clock.fetch_add(SESSION_ABSOLUTE_TTL_SECS * 1000, Ordering::SeqCst);
    assert!(auth.authenticate_session(&tok_abs).is_none());
}

#[tokio::test]
async fn pairing_endpoint_rate_limits_after_5_failures_and_ignores_spoofed_xff() {
    let h = TestHarness::new(vec!["https://my-pc.tailnet.ts.net".into()]);
    let app = build_remote_router(h.state());

    for i in 0..5 {
        let req = Request::builder()
            .method(Method::GET)
            .uri("/remote/pair?t=0000000000000000000000000000000000000000000000000000000000000000")
            .header("x-forwarded-for", format!("198.51.100.{i}"))
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
    }

    // 6th attempt MUST return 429 + Retry-After despite a new spoofed X-Forwarded-For.
    let req6 = Request::builder()
        .method(Method::GET)
        .uri("/remote/pair?t=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff")
        .header("x-forwarded-for", "203.0.113.99")
        .body(Body::empty())
        .unwrap();
    let resp6 = app.oneshot(req6).await.unwrap();
    assert_eq!(resp6.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(resp6.headers().contains_key(header::RETRY_AFTER));
}

#[tokio::test]
async fn pair_sets_httponly_samesite_strict_and_auto_secure_with_clean_redirect() {
    let h = TestHarness::new(vec!["https://my-pc.tailnet.ts.net".into()]);
    let app = build_remote_router(h.state());

    // 1. Over HTTPS proxy header -> Secure flag auto-enabled.
    let t1 = h.auth.issue_pairing_token();
    let req1 = Request::builder()
        .uri(format!("/remote/pair?t={}", t1.token))
        .header("x-forwarded-proto", "https")
        .header(
            header::USER_AGENT,
            "Mozilla/5.0 (Linux; Android 14) Chrome/131.0",
        )
        .body(Body::empty())
        .unwrap();
    let resp1 = app.clone().oneshot(req1).await.unwrap();
    assert_eq!(resp1.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resp1.headers().get(header::LOCATION).unwrap(),
        "/?view=mobile"
    );
    assert_eq!(
        resp1.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    assert_eq!(
        resp1.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
        "nosniff"
    );
    let cookie1 = resp1
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cookie1.starts_with(&format!("{REMOTE_SESSION_COOKIE}=")));
    assert!(cookie1.contains("HttpOnly"));
    assert!(cookie1.contains("SameSite=Strict"));
    assert!(cookie1.contains("Secure"));

    // 2. Over plain local loopback -> Secure omitted so local testing works.
    let t2 = h.auth.issue_pairing_token();
    let req2 = Request::builder()
        .uri(format!("/remote/pair?t={}", t2.token))
        .header(header::HOST, "127.0.0.1:43110")
        .body(Body::empty())
        .unwrap();
    let resp2 = app.oneshot(req2).await.unwrap();
    assert_eq!(resp2.status(), StatusCode::SEE_OTHER);
    let cookie2 = resp2
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cookie2.contains("HttpOnly"));
    assert!(cookie2.contains("SameSite=Strict"));
    assert!(!cookie2.contains("Secure"));
}

#[tokio::test]
async fn unauthenticated_snapshot_full_event_and_ws_reject_401_and_server_is_readonly() {
    let h = TestHarness::new(vec!["https://my-pc.tailnet.ts.net".into()]);
    let (addr, handle) = start_remote_server(h.state(), 0).await.expect("bind");
    let app = build_remote_router(h.state());

    // Snapshot & full event require valid session cookie.
    for path in ["/remote/api/snapshot", "/remote/api/feed/event?id=deadbeef"] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
    }

    // WebSocket without cookie -> 401 even with allowed Origin.
    let (ws_status, _, _) = open_raw_ws(addr, None, Some("https://my-pc.tailnet.ts.net")).await;
    assert_eq!(ws_status, 401);

    // Health endpoint is minimal and reveals no internals.
    let health = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/remote/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    let health_body = axum::body::to_bytes(health.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&health_body).unwrap(),
        serde_json::json!({ "ok": true, "mode": "read-only" })
    );

    // Strictly read-only: write/desktop routes do not exist on remote server.
    for (method, path) in [
        (Method::POST, "/api/chat"),
        (Method::GET, "/api/workspace/file"),
        (Method::POST, "/api/config/agent"),
        (Method::GET, "/index.html"),
        (Method::GET, "/app.js"),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "route {path} must not be exposed"
        );
    }

    // Mobile PWA static assets are served cleanly.
    for (path, expected_ct) in [
        ("/", "text/html"),
        ("/manifest.webmanifest", "application/manifest+json"),
        ("/sw.js", "application/javascript"),
    ] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "asset {path}");
        let ct = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(
            ct.contains(expected_ct),
            "unexpected content-type {ct} for {path}"
        );
    }

    h.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("graceful shutdown")
        .unwrap();
}

#[tokio::test]
async fn ws_origin_validation_secret_sanitization_revocation_and_graceful_shutdown() {
    let allowed = "https://my-pc.tailnet.ts.net";
    let h = TestHarness::new(vec![allowed.into()]);
    let (addr, handle) = start_remote_server(h.state(), 0).await.expect("bind");

    // Pair and obtain session cookie.
    let app = build_remote_router(h.state());
    let ticket = h.auth.issue_pairing_token();
    let pair_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/remote/pair?t={}", ticket.token))
                .header("x-forwarded-proto", "https")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = extract_cookie_pair(
        pair_resp
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap(),
    );
    let session_id = h.auth.list_sessions()[0].id.clone();

    // Missing Origin -> 403 CSWSH rejection.
    let (st_no_origin, _, _) = open_raw_ws(addr, Some(&cookie), None).await;
    assert_eq!(st_no_origin, 403);

    // Foreign Origin -> 403 CSWSH rejection.
    let (st_evil, _, _) = open_raw_ws(addr, Some(&cookie), Some("https://evil.example")).await;
    assert_eq!(st_evil, 403);

    // Exact allowed Origin -> 101 Switching Protocols + connected frame.
    let (st_ok, _, mut ws) = open_raw_ws(addr, Some(&cookie), Some(allowed)).await;
    assert_eq!(st_ok, 101);
    let first = read_ws_text_frame(&mut ws).await.expect("connected frame");
    assert!(first.contains("\"connected\""));

    // Inject synthetic secrets (constructed dynamically so static secret scanners stay clean) & local user path.
    const MARK: &str = "FAKEfake1234567890FAKE";
    let now = chrono::Utc::now().timestamp_millis();
    let mut ev = TelemetryEvent::new(
        "claude:secret-test",
        ProviderKind::Claude,
        r"C:\Users\Angelo\proyectos\demo-app",
        now,
        AgentPhase::Editing,
        TelemetryEventKind::FileTouch,
    );
    ev.title = Some(format!(
        "Fix auth with sk-proj-{MARK} and pass_word_demo password={MARK}"
    ));
    ev.target_path = Some(r"C:\Users\Angelo\proyectos\demo-app\src\auth.rs".into());
    ev.command_summary = Some(format!("curl -H 'Authorization: Bearer {MARK}' https://x"));
    h.radar.ingest_events(vec![ev]);

    let ws_delta = read_ws_frame_matching(&mut ws, 10, |f| f.contains("\"radar.delta\""))
        .await
        .expect("radar.delta frame");
    assert!(ws_delta.contains("radar.delta"));
    assert!(!ws_delta.contains(MARK), "secret leaked in WS: {ws_delta}");
    assert!(
        !ws_delta.contains(r"C:\Users\Angelo"),
        "OS home path leaked in WS: {ws_delta}"
    );
    assert!(
        ws_delta.contains("demo-app/src/auth.rs"),
        "expected project-relative path: {ws_delta}"
    );

    let snap_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/remote/api/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(snap_resp.status(), StatusCode::OK);
    let snap_bytes = axum::body::to_bytes(snap_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let snap_str = String::from_utf8(snap_bytes.to_vec()).unwrap();
    assert!(!snap_str.contains(MARK), "secret leaked in snapshot");
    assert!(
        !snap_str.contains(r"C:\Users\Angelo"),
        "OS home path leaked in snapshot"
    );
    assert!(
        snap_str.contains("demo-app/src/auth.rs"),
        "relative path missing in snapshot"
    );

    // Revoking the session sends `session.revoked` over WS AND makes HTTP return 401 immediately.
    assert!(h.auth.revoke_session_by_id(&session_id));
    let revoked_frame = read_ws_frame_matching(&mut ws, 10, |f| f.contains("session.revoked"))
        .await
        .expect("revoked frame");
    assert!(revoked_frame.contains("session.revoked"));

    let after_revoke = app
        .oneshot(
            Request::builder()
                .uri("/remote/api/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(after_revoke.status(), StatusCode::UNAUTHORIZED);

    // Graceful shutdown closes the loopback listener cleanly.
    h.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("server stopped cleanly")
        .unwrap();
    assert!(TcpStream::connect(addr).await.is_err());
}

#[tokio::test]
async fn slow_ws_client_receives_resync_on_broadcast_lag_and_logout_enforces_origin() {
    let allowed = "https://my-pc.tailnet.ts.net";
    let h = TestHarness::new(vec![allowed.into()]);
    let (addr, handle) = start_remote_server(h.state(), 0).await.expect("bind");
    let app = build_remote_router(h.state());

    let ticket = h.auth.issue_pairing_token();
    let pair_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/remote/pair?t={}", ticket.token))
                .header("x-forwarded-proto", "https")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = extract_cookie_pair(
        pair_resp
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap(),
    );

    let (st_ok, _, mut ws) = open_raw_ws(addr, Some(&cookie), Some(allowed)).await;
    assert_eq!(st_ok, 101);
    let _ = read_ws_text_frame(&mut ws).await.expect("connected frame");

    // Flood > 260 radar deltas without reading on WS so broadcast channel overflows (`Lagged`)
    // without blocking the desktop producer.
    let now = chrono::Utc::now().timestamp_millis();
    for i in 0..300 {
        let ev = TelemetryEvent::new(
            format!("claude:lag-{i}"),
            ProviderKind::Claude,
            r"E:\Proyectos\demo",
            now + i,
            AgentPhase::Thinking,
            TelemetryEventKind::PhaseChanged,
        );
        h.radar.ingest_events(vec![ev]);
    }

    let mut saw_resync = false;
    for _ in 0..270 {
        if let Some(frame) = read_ws_text_frame(&mut ws).await {
            if frame.contains("\"resync\"") {
                saw_resync = true;
                break;
            }
        } else {
            break;
        }
    }
    assert!(
        saw_resync,
        "slow WS client must receive resync signal on lag"
    );

    // Logout rejects forged Origin (CSRF defense) and succeeds on exact allowed Origin.
    let bad_logout = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/remote/logout")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, "https://evil.example")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_logout.status(), StatusCode::FORBIDDEN);

    let ok_logout = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/remote/logout")
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, allowed)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_logout.status(), StatusCode::OK);
    let cleared = ok_logout
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cleared.contains("Max-Age=0"));

    // Cookie is immediately invalid after logout.
    let after_logout = app
        .oneshot(
            Request::builder()
                .uri("/remote/api/snapshot")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(after_logout.status(), StatusCode::UNAUTHORIZED);

    h.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("server stopped cleanly")
        .unwrap();
}

#[test]
fn tailscale_bridge_parsers_and_url_normalization() {
    let status_json = r#"{
        "BackendState": "Running",
        "Self": { "DNSName": "angelo-pc.tail99ab.ts.net." }
    }"#;
    let parsed = parse_tailscale_status_json(status_json).expect("parse status");
    assert!(parsed.running);
    assert_eq!(
        parsed.magic_dns_host.as_deref(),
        Some("angelo-pc.tail99ab.ts.net")
    );

    let serve_json = r#"{
        "Web": {
            "angelo-pc.tail99ab.ts.net:443": {
                "Handlers": {
                    "/": { "Proxy": "http://127.0.0.1:43110" }
                }
            }
        }
    }"#;
    assert_eq!(
        parse_tailscale_serve_json(serve_json, 43110).as_deref(),
        Some("https://angelo-pc.tail99ab.ts.net")
    );
    assert_eq!(parse_tailscale_serve_json(serve_json, 43111), None);
    assert_eq!(
        suggested_serve_command(43110),
        "tailscale serve --bg http://127.0.0.1:43110"
    );

    assert_eq!(
        normalize_https_base_url("angelo-pc.tail99ab.ts.net/").unwrap(),
        "https://angelo-pc.tail99ab.ts.net"
    );
    assert!(normalize_https_base_url("http://insecure.local").is_err());
    assert!(normalize_https_base_url("https://user:pass@evil.ts.net").is_err());
    assert_eq!(
        extract_origin("https://Angelo-PC.tail99ab.ts.net/sub").as_deref(),
        Some("https://angelo-pc.tail99ab.ts.net")
    );
}
