//! Read-only OTLP/HTTP receiver (`127.0.0.1`) for `/v1/traces`, `/v1/metrics`, and `/v1/logs`.
//! Supports OTLP JSON (`application/json`) and Protobuf (`application/x-protobuf`) with bounded
//! gzip decompression (4 MB cap) and OpenTelemetry GenAI semantic conventions (`ADR-0009`).

use asteroide_domain::radar::infer_phase_from_tool;
use asteroide_domain::telemetry_hub::{
    sanitize_and_truncate_8kb, sanitize_short_label, CanonicalTelemetryEvent, SemanticState,
    TelemetrySourceKind, WaterfallSpanKind,
};
use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use flate2::read::GzDecoder;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;

use crate::otlp_attrs::{
    any_value_to_string, extract_attrs, extract_cost, extract_tokens, get_str,
    metric_dp_to_canonical, nano_to_ms, resolve_provider, resolve_session_id,
};
use crate::otlp_proto::{decode_logs_proto, decode_metrics_proto, decode_traces_proto};

const MAX_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtlpSignal {
    Traces,
    Metrics,
    Logs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireFormat {
    Json,
    Protobuf,
}

pub fn decode_otlp_payload(
    signal: OtlpSignal,
    headers: &HeaderMap,
    raw_body: &Bytes,
) -> Result<(Value, WireFormat), (StatusCode, &'static str)> {
    let is_gzip = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"));

    let owned: Vec<u8>;
    let body: &[u8] = if is_gzip {
        let mut decoder =
            GzDecoder::new(raw_body.as_ref()).take((MAX_DECOMPRESSED_BYTES + 1) as u64);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid gzip OTLP body"))?;
        if out.len() > MAX_DECOMPRESSED_BYTES {
            return Err((
                StatusCode::PAYLOAD_TOO_LARGE,
                "Decompressed OTLP body exceeds 4 MB",
            ));
        }
        owned = out;
        &owned
    } else {
        if raw_body.len() > MAX_DECOMPRESSED_BYTES {
            return Err((StatusCode::PAYLOAD_TOO_LARGE, "OTLP body exceeds 4 MB"));
        }
        raw_body.as_ref()
    };

    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_ascii_lowercase();

    if content_type.contains("protobuf") || content_type.contains("octet-stream") {
        let decoded = match signal {
            OtlpSignal::Traces => decode_traces_proto(body),
            OtlpSignal::Metrics => decode_metrics_proto(body),
            OtlpSignal::Logs => decode_logs_proto(body),
        }
        .map_err(|_| (StatusCode::BAD_REQUEST, "Malformed OTLP protobuf payload"))?;
        Ok((decoded, WireFormat::Protobuf))
    } else if content_type.contains("json") || content_type.is_empty() {
        let parsed: Value = serde_json::from_slice(body)
            .map_err(|_| (StatusCode::BAD_REQUEST, "Malformed OTLP JSON payload"))?;
        Ok((parsed, WireFormat::Json))
    } else {
        Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported Content-Type: use application/json or application/x-protobuf",
        ))
    }
}

pub fn otlp_ok_response(format: WireFormat) -> Response {
    match format {
        WireFormat::Json => (
            StatusCode::OK,
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            )],
            "{}",
        )
            .into_response(),
        WireFormat::Protobuf => (
            StatusCode::OK,
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/x-protobuf"),
            )],
            Vec::<u8>::new(),
        )
            .into_response(),
    }
}

pub fn parse_otlp_traces(val: &Value) -> Vec<CanonicalTelemetryEvent> {
    collect_otlp_items(
        val,
        "resourceSpans",
        "scopeSpans",
        "spans",
        span_to_canonical,
    )
}

pub fn parse_otlp_logs(val: &Value) -> Vec<CanonicalTelemetryEvent> {
    collect_otlp_items(
        val,
        "resourceLogs",
        "scopeLogs",
        "logRecords",
        log_to_canonical,
    )
}

fn collect_otlp_items<F>(
    val: &Value,
    res_key: &str,
    scope_key: &str,
    item_key: &str,
    map_fn: F,
) -> Vec<CanonicalTelemetryEvent>
where
    F: Fn(&Value, &HashMap<String, Value>) -> Option<CanonicalTelemetryEvent>,
{
    let mut out = Vec::new();
    let Some(res_list) = val.get(res_key).and_then(Value::as_array) else {
        return out;
    };
    for res in res_list {
        let res_attrs = extract_attrs(res.pointer("/resource/attributes"));
        let Some(scopes) = res.get(scope_key).and_then(Value::as_array) else {
            continue;
        };
        for sc in scopes {
            let Some(items) = sc.get(item_key).and_then(Value::as_array) else {
                continue;
            };
            for item in items {
                if let Some(ev) = map_fn(item, &res_attrs) {
                    out.push(ev);
                }
            }
        }
    }
    out
}

pub fn parse_otlp_metrics(val: &Value) -> Vec<CanonicalTelemetryEvent> {
    let mut out = Vec::new();
    let Some(res_list) = val.get("resourceMetrics").and_then(Value::as_array) else {
        return out;
    };
    for rm in res_list {
        let res_attrs = extract_attrs(rm.pointer("/resource/attributes"));
        let Some(scope_list) = rm.get("scopeMetrics").and_then(Value::as_array) else {
            continue;
        };
        for sm in scope_list {
            let Some(metrics) = sm.get("metrics").and_then(Value::as_array) else {
                continue;
            };
            for metric in metrics {
                let name = metric.get("name").and_then(Value::as_str).unwrap_or("");
                let dps = metric
                    .pointer("/sum/dataPoints")
                    .or_else(|| metric.pointer("/gauge/dataPoints"))
                    .or_else(|| metric.pointer("/histogram/dataPoints"))
                    .and_then(Value::as_array);
                let Some(dps) = dps else { continue };
                for dp in dps {
                    if let Some(ev) = metric_dp_to_canonical(name, dp, &res_attrs) {
                        out.push(ev);
                    }
                }
            }
        }
    }
    out
}

fn span_to_canonical(
    span: &Value,
    res_attrs: &HashMap<String, Value>,
) -> Option<CanonicalTelemetryEvent> {
    let mut attrs = res_attrs.clone();
    attrs.extend(extract_attrs(span.get("attributes")));

    let provider = resolve_provider(&attrs);
    let session_id = resolve_session_id(&attrs, provider);
    let now = chrono::Utc::now().timestamp_millis();
    let start_ms = span
        .get("startTimeUnixNano")
        .and_then(nano_to_ms)
        .unwrap_or(now);
    let end_ms = span.get("endTimeUnixNano").and_then(nano_to_ms);
    let status_code = span
        .pointer("/status/code")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let name = span
        .get("name")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 180));
    let op_name = get_str(&attrs, &["gen_ai.operation.name"]).or(name.clone());
    let tool_name = get_str(&attrs, &["gen_ai.tool.name", "tool.name"]).or_else(|| {
        op_name
            .as_deref()
            .filter(|o| o.contains("tool"))
            .and_then(|_| name.clone())
    });

    let semantic_state = if status_code == 2 {
        SemanticState::Failed
    } else if end_ms.is_some() {
        SemanticState::Completed
    } else {
        SemanticState::Running
    };

    let mut ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        provider,
        session_id,
        start_ms,
        semantic_state,
    );
    ev.trace_id = span
        .get("traceId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_short_label(s, 64));
    ev.span_id = span
        .get("spanId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_short_label(s, 64));
    ev.parent_span_id = span
        .get("parentSpanId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_short_label(s, 64));
    ev.tool_call_id = get_str(&attrs, &["gen_ai.tool.call.id", "tool.call.id", "call_id"]);
    ev.parent_session_id = get_str(
        &attrs,
        &["gen_ai.parent_conversation.id", "parent.session.id"],
    );
    ev.workspace_path =
        get_str(&attrs, &["workspace.path", "cwd", "project.root"]).unwrap_or_default();
    ev.model = get_str(
        &attrs,
        &["gen_ai.response.model", "gen_ai.request.model", "model"],
    );
    ev.agent_id = get_str(&attrs, &["gen_ai.agent.id"]);
    ev.agent_name = get_str(&attrs, &["gen_ai.agent.name", "service.name"]);
    ev.operation_name = op_name;
    ev.tool_name = tool_name.clone();
    ev.mcp_server = get_str(&attrs, &["mcp.server.name", "gen_ai.mcp.server"]);
    ev.target_path = get_str(&attrs, &["file.path", "target.path", "path"]);
    if let Some(t) = &tool_name {
        ev.file_action = infer_phase_from_tool(t).1;
    }
    ev.end_ms = end_ms;
    ev.tokens = extract_tokens(&attrs);
    ev.cost_usd = extract_cost(&attrs);
    ev.cost_is_subagent = ev.parent_session_id.is_some()
        || get_str(&attrs, &["gen_ai.agent.role"])
            .is_some_and(|r| r.to_ascii_lowercase().contains("subagent"));
    ev.span_kind = Some(if ev.mcp_server.is_some() {
        WaterfallSpanKind::Mcp
    } else if ev.tool_name.is_some() {
        WaterfallSpanKind::Tool
    } else if ev.parent_session_id.is_some() {
        WaterfallSpanKind::Subagent
    } else {
        WaterfallSpanKind::Model
    });

    if let Some(err_msg) = span
        .pointer("/status/message")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let (clean, cut) = sanitize_and_truncate_8kb(err_msg);
        ev.detail_redacted = Some(clean);
        ev.truncated = cut;
    }
    Some(ev)
}

fn log_to_canonical(
    rec: &Value,
    res_attrs: &HashMap<String, Value>,
) -> Option<CanonicalTelemetryEvent> {
    let mut attrs = res_attrs.clone();
    attrs.extend(extract_attrs(rec.get("attributes")));
    let provider = resolve_provider(&attrs);
    let session_id = resolve_session_id(&attrs, provider);
    let ts = rec
        .get("timeUnixNano")
        .and_then(nano_to_ms)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let sev = rec
        .get("severityText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let state = if sev.contains("err") || sev.contains("fatal") {
        SemanticState::Failed
    } else {
        SemanticState::Running
    };
    let mut ev =
        CanonicalTelemetryEvent::new(TelemetrySourceKind::Otlp, provider, session_id, ts, state);
    ev.trace_id = rec
        .get("traceId")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 64));
    ev.span_id = rec
        .get("spanId")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 64));
    ev.model = get_str(
        &attrs,
        &["gen_ai.response.model", "gen_ai.request.model", "model"],
    );
    ev.tokens = extract_tokens(&attrs);
    ev.cost_usd = extract_cost(&attrs);
    if let Some(body) = rec.get("body").and_then(any_value_to_string) {
        let (clean, cut) = sanitize_and_truncate_8kb(&body);
        if !clean.is_empty() {
            ev.detail_redacted = Some(clean);
            ev.truncated = cut;
        }
    }
    Some(ev)
}
