//! Integration tests for the read-only Local Telemetry Hub HTTP endpoints (OTLP JSON/Protobuf/gzip,
//! non-blocking Hooks, optional token guard, secret sanitization, Mobile PWA propagation) AND
//! strict ES/EN i18n key parity + Rust semantic state code coverage (`ADR-0009`).

use asteroide_domain::radar::{ProviderKind, RadarConfig};
use asteroide_domain::telemetry_hub::SemanticState;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{HubListenerState, ProviderRoots, RadarService};
use asteroide_server::hooks_receiver::QueuedHook;
use asteroide_server::telemetry_server::{build_telemetry_router, TelemetryServerState};
use asteroide_store::RadarDb;
use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use tempfile::tempdir;
use tokio::sync::mpsc;
use tower::ServiceExt;

fn build_test_telemetry_app(
    require_token: bool,
    token: Option<String>,
) -> (
    axum::Router,
    Arc<RadarService>,
    Arc<FeedService>,
    mpsc::Receiver<QueuedHook>,
    tempfile::TempDir,
) {
    let dir = tempdir().unwrap();
    let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
    let roots = ProviderRoots {
        watch_processes: false,
        ..Default::default()
    };
    let radar = RadarService::start(db, roots, RadarConfig::default());
    let feed = FeedService::new(radar.clone(), FeedRoots::default());
    radar.hub().set_listener_state(HubListenerState {
        enabled: true,
        listening: true,
        configured_port: 4318,
        active_port: Some(4318),
        fallback_used: false,
        require_token,
        token,
        locale: "es".into(),
        local_otel_files: Vec::new(),
    });
    let (hook_tx, hook_rx) = mpsc::channel(64);
    let router = build_telemetry_router(TelemetryServerState {
        radar: radar.clone(),
        feed: feed.clone(),
        hub: radar.hub().clone(),
        hook_tx,
    });
    (router, radar, feed, hook_rx, dir)
}

#[tokio::test]
async fn otlp_json_traces_and_gzip_ingest_and_sanitize_secrets() {
    let (app, radar, _feed, _rx, _dir) = build_test_telemetry_app(false, None);
    let payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    { "key": "service.name", "value": { "stringValue": "claude-code" } }
                ]
            },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "0123456789abcdef0123456789abcdef",
                    "spanId": "1111222233334444",
                    "parentSpanId": "0000111122223333",
                    "name": "gen_ai.chat",
                    "startTimeUnixNano": "1735150000000000000",
                    "endTimeUnixNano": "1735150002500000000",
                    "status": { "code": 2, "message": "failed Authorization: Bearer TOPSECRET99887766" },
                    "attributes": [
                        { "key": "gen_ai.conversation.id", "value": { "stringValue": "conv-1" } },
                        { "key": "gen_ai.request.model", "value": { "stringValue": "claude-sonnet-4" } },
                        { "key": "gen_ai.usage.input_tokens", "value": { "intValue": "250" } },
                        { "key": "gen_ai.usage.output_tokens", "value": { "intValue": "75" } },
                        { "key": "gen_ai.usage.cache_read.input_tokens", "value": { "intValue": "750" } },
                        { "key": "gen_ai.usage.cost", "value": { "doubleValue": 0.025 } }
                    ]
                }]
            }]
        }]
    });

    // Compress with gzip to exercise bounded gzip decompression path as well.
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(serde_json::to_string(&payload).unwrap().as_bytes())
        .unwrap();
    let gz = encoder.finish().unwrap();

    let resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/traces")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_ENCODING, "gzip")
                .body(Body::from(gz))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let spans = radar.hub().spans_since(0, None, None, 20);
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].provider, ProviderKind::Claude);
    assert_eq!(spans[0].model.as_deref(), Some("claude-sonnet-4"));
    assert_eq!(spans[0].parent_span_id.as_deref(), Some("0000111122223333"));
    let detail = spans[0].detail.as_deref().unwrap_or("");
    assert!(!detail.contains("TOPSECRET99887766"));
    assert!(detail.contains("[REDACTED]"));

    radar.shutdown();
}

#[tokio::test]
async fn hooks_endpoint_is_non_blocking_enforces_token_and_size_limit() {
    let (app, radar, _feed, mut rx, _dir) =
        build_test_telemetry_app(true, Some("secret-hook-tok".into()));

    // Missing token -> 401
    let unauth = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/hooks/claude")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"hook_event_name":"PreToolUse"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Oversized payload (> 512 KB) -> 413
    let huge = vec![b'a'; 600 * 1024];
    let oversize = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/hooks/claude")
                .header("x-asteroide-hook-token", "secret-hook-tok")
                .body(Body::from(huge))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(oversize.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // Valid hook -> immediate 200 OK + enqueued asynchronously
    let valid = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/hooks/claude")
                .header("x-asteroide-hook-token", "secret-hook-tok")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"hook_event_name":"PermissionRequest","session_id":"s9","cwd":"E:\\Demo","reason":"Approve git push with sk-SECRET1234567890"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(valid.status(), StatusCode::OK);
    let queued = rx.try_recv().expect("hook should be enqueued immediately");
    let normalized = asteroide_server::hooks_receiver::normalize_hook_payload(&queued);
    assert_eq!(normalized.len(), 1);
    assert_eq!(normalized[0].semantic_state, SemanticState::WaitingHuman);
    assert!(!normalized[0]
        .detail_redacted
        .as_deref()
        .unwrap_or("")
        .contains("sk-SECRET1234567890"));

    radar.shutdown();
}

#[tokio::test]
async fn waiting_human_propagates_to_live_radar_snapshot() {
    let (_app, radar, feed, _rx, _dir) = build_test_telemetry_app(false, None);
    let queued = QueuedHook {
        provider_param: "claude".into(),
        is_mcp_progress: false,
        received_at_ms: asteroide_radar::parsers::now_ms(),
        body: br#"{"hook_event_name":"PermissionRequest","session_id":"mob1","cwd":"E:\\Proyectos\\Demo","reason":"Need approval"}"#
            .to_vec(),
    };
    for ev in asteroide_server::hooks_receiver::normalize_hook_payload(&queued) {
        let res = radar.hub().ingest(ev);
        radar.apply_hub_ingest(&res);
        feed.ingest_hub_updates(res.feed_updates);
    }

    let rsnap = radar.get_snapshot("live", true, None, None).unwrap();
    assert_eq!(rsnap.stats.waiting_human_sessions, 1);
    assert!(rsnap.sessions.iter().any(|s| s.hub.waiting_human));

    feed.shutdown();
    radar.shutdown();
}

fn collect_leaf_keys(
    val: &Value,
    prefix: &str,
    out: &mut BTreeSet<String>,
    empties: &mut Vec<String>,
) {
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                let next = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                collect_leaf_keys(v, &next, out, empties);
            }
        }
        Value::String(s) => {
            out.insert(prefix.to_string());
            if s.trim().is_empty() {
                empties.push(prefix.to_string());
            }
        }
        _ => {
            out.insert(prefix.to_string());
        }
    }
}

#[test]
fn locales_es_and_en_have_exact_key_parity_and_cover_all_semantic_states() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let locales_dir = manifest_dir.join("../../frontend/locales");
    let es_raw = std::fs::read_to_string(locales_dir.join("es.json")).expect("read es.json");
    let en_raw = std::fs::read_to_string(locales_dir.join("en.json")).expect("read en.json");

    let es_val: Value = serde_json::from_str(&es_raw).expect("valid es.json");
    let en_val: Value = serde_json::from_str(&en_raw).expect("valid en.json");

    let mut es_keys = BTreeSet::new();
    let mut en_keys = BTreeSet::new();
    let mut es_empty = Vec::new();
    let mut en_empty = Vec::new();
    collect_leaf_keys(&es_val, "", &mut es_keys, &mut es_empty);
    collect_leaf_keys(&en_val, "", &mut en_keys, &mut en_empty);

    assert!(es_empty.is_empty(), "empty values in es.json: {es_empty:?}");
    assert!(en_empty.is_empty(), "empty values in en.json: {en_empty:?}");

    let missing_in_en: Vec<_> = es_keys.difference(&en_keys).collect();
    let missing_in_es: Vec<_> = en_keys.difference(&es_keys).collect();
    assert!(
        missing_in_en.is_empty() && missing_in_es.is_empty(),
        "Locale key drift! Missing in en.json: {missing_in_en:?} | Missing in es.json: {missing_in_es:?}"
    );

    // Every stable Rust semantic state code MUST have a translation key in both locales.
    for code in SemanticState::ALL_CODES {
        let key = format!("state.{code}");
        assert!(es_keys.contains(&key), "missing {key} in es.json");
        assert!(en_keys.contains(&key), "missing {key} in en.json");
    }
}

fn pb_len_delim(field: u32, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let tag = (field << 3) | 2;
    pb_varint(tag as u64, &mut out);
    pb_varint(data.len() as u64, &mut out);
    out.extend_from_slice(data);
    out
}

fn pb_varint(mut n: u64, out: &mut Vec<u8>) {
    loop {
        let mut b = (n & 0x7f) as u8;
        n >>= 7;
        if n != 0 {
            b |= 0x80;
        }
        out.push(b);
        if n == 0 {
            break;
        }
    }
}

#[tokio::test]
async fn otlp_protobuf_traces_endpoint_decodes_and_ingests() {
    let (app, radar, _feed, _rx, _dir) = build_test_telemetry_app(false, None);

    // Build minimal ExportTraceServiceRequest protobuf wire bytes:
    // KeyValue("gen_ai.conversation.id", AnyValue(string="proto-sess"))
    let any_str = pb_len_delim(1, b"proto-sess");
    let kv_sess = [
        pb_len_delim(1, b"gen_ai.conversation.id"),
        pb_len_delim(2, &any_str),
    ]
    .concat();
    let any_model = pb_len_delim(1, b"gemini-2.5-pro");
    let kv_model = [
        pb_len_delim(1, b"gen_ai.request.model"),
        pb_len_delim(2, &any_model),
    ]
    .concat();
    let any_prov = pb_len_delim(1, b"gemini");
    let kv_prov = [
        pb_len_delim(1, b"gen_ai.provider.name"),
        pb_len_delim(2, &any_prov),
    ]
    .concat();

    let mut span = Vec::new();
    span.extend(pb_len_delim(1, &[0xaa; 16])); // trace_id
    span.extend(pb_len_delim(2, &[0xbb; 8])); // span_id
    span.extend(pb_len_delim(5, b"gen_ai.chat")); // name
    span.extend(pb_len_delim(9, &kv_sess));
    span.extend(pb_len_delim(9, &kv_model));
    span.extend(pb_len_delim(9, &kv_prov));

    let scope_spans = pb_len_delim(2, &span);
    let res_spans = pb_len_delim(2, &scope_spans);
    let req_bytes = pb_len_delim(1, &res_spans);

    let resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/traces")
                .header(header::CONTENT_TYPE, "application/x-protobuf")
                .body(Body::from(req_bytes))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let spans = radar.hub().spans_since(0, None, None, 20);
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].provider, ProviderKind::GeminiCli);
    assert_eq!(spans[0].session_id, "gemini_cli:proto-sess");
    assert_eq!(spans[0].model.as_deref(), Some("gemini-2.5-pro"));
    radar.shutdown();
}

async fn send_limits(
    app: &axum::Router,
    body: &str,
    kind: &str,
    token: Option<&str>,
) -> StatusCode {
    let mut request = Request::builder()
        .method("POST")
        .uri("/limits/claude")
        .header(header::CONTENT_TYPE, kind);
    if let Some(token) = token {
        request = request.header("x-asteroide-hook-token", token);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    app.clone().oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn claude_limits_are_saved_only_from_an_exact_json_message() {
    const OK: &str = r#"{"version":1,"windows":[{"kind":"five_hour","percentUsed":42}]}"#;
    let (app, radar, _feed, _rx, _dir) = build_test_telemetry_app(false, None);
    // What a web page could send without asking, and anything with more fields than expected.
    assert_eq!(
        send_limits(&app, OK, "text/plain", None).await,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    let extra = OK.replace("\"version\":1", "\"version\":1,\"prompt\":\"x\"");
    assert_eq!(
        send_limits(&app, &extra, "application/json", None).await,
        StatusCode::BAD_REQUEST
    );
    assert!(radar.db().latest_limits().unwrap().is_empty());

    assert_eq!(
        send_limits(&app, OK, "application/json", None).await,
        StatusCode::OK
    );
    let saved = radar.db().latest_limits().unwrap();
    assert_eq!((saved.len(), saved[0].used_pct), (1, 42.0));
}

#[tokio::test]
async fn claude_limits_respect_the_token_of_the_hub() {
    const OK: &str = r#"{"version":1,"windows":[{"kind":"five_hour","percentUsed":42}]}"#;
    let (app, radar, _feed, _rx, _dir) = build_test_telemetry_app(true, Some("abc".into()));
    assert_eq!(
        send_limits(&app, OK, "application/json", None).await,
        StatusCode::UNAUTHORIZED
    );
    assert!(radar.db().latest_limits().unwrap().is_empty());
    assert_eq!(
        send_limits(&app, OK, "application/json", Some("abc")).await,
        StatusCode::OK
    );
}
