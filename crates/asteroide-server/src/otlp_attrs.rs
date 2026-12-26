//! OpenTelemetry GenAI semantic attribute extraction helpers (`ADR-0009`).

use asteroide_domain::radar::{ProviderKind, TokenCounts};
use asteroide_domain::telemetry_hub::{
    sanitize_short_label, CanonicalTelemetryEvent, SemanticState, TelemetrySourceKind,
};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(crate) fn extract_attrs(raw: Option<&Value>) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    let Some(arr) = raw.and_then(Value::as_array) else {
        return map;
    };
    for item in arr {
        let Some(k) = item.get("key").and_then(Value::as_str) else {
            continue;
        };
        if let Some(v) = item.get("value") {
            map.insert(k.to_string(), unwrap_any_value(v));
        }
    }
    map
}

pub(crate) fn unwrap_any_value(v: &Value) -> Value {
    if let Some(s) = v.get("stringValue").and_then(Value::as_str) {
        return Value::String(s.to_string());
    }
    if let Some(b) = v.get("boolValue").and_then(Value::as_bool) {
        return Value::Bool(b);
    }
    if let Some(i) = v.get("intValue") {
        if let Some(n) = val_to_f64(i) {
            return json!(n as i64);
        }
    }
    if let Some(d) = v.get("doubleValue").and_then(Value::as_f64) {
        return json!(d);
    }
    v.clone()
}

pub(crate) fn any_value_to_string(v: &Value) -> Option<String> {
    match unwrap_any_value(v) {
        Value::String(s) => Some(s),
        _ => None,
    }
}

pub(crate) fn get_str(attrs: &HashMap<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(Value::String(s)) = attrs.get(*k) {
            let clean = sanitize_short_label(s, 256);
            if !clean.is_empty() {
                return Some(clean);
            }
        }
    }
    None
}

pub(crate) fn get_u64(attrs: &HashMap<String, Value>, keys: &[&str]) -> u64 {
    for k in keys {
        if let Some(v) = attrs.get(*k).and_then(val_to_f64) {
            if v >= 0.0 {
                return v as u64;
            }
        }
    }
    0
}

pub(crate) fn extract_tokens(attrs: &HashMap<String, Value>) -> Option<TokenCounts> {
    let t = TokenCounts {
        input_tokens: get_u64(attrs, &["gen_ai.usage.input_tokens", "input_tokens"]),
        output_tokens: get_u64(attrs, &["gen_ai.usage.output_tokens", "output_tokens"]),
        cache_read_tokens: get_u64(
            attrs,
            &[
                "gen_ai.usage.cache_read.input_tokens",
                "gen_ai.usage.cache_read_input_tokens",
                "cache_read_tokens",
            ],
        ),
        cache_write_tokens: get_u64(
            attrs,
            &[
                "gen_ai.usage.cache_creation.input_tokens",
                "gen_ai.usage.cache_creation_input_tokens",
                "cache_write_tokens",
            ],
        ),
        reasoning_tokens: get_u64(
            attrs,
            &[
                "gen_ai.usage.reasoning_tokens",
                "gen_ai.usage.output_tokens.reasoning",
                "reasoning_tokens",
            ],
        ),
    };
    (t != TokenCounts::default()).then_some(t)
}

pub(crate) fn extract_cost(attrs: &HashMap<String, Value>) -> Option<f64> {
    for k in ["gen_ai.usage.cost", "cost_usd", "cost", "cost.total"] {
        if let Some(v) = attrs.get(k).and_then(val_to_f64) {
            if v > 0.0 {
                return Some(v);
            }
        }
    }
    None
}

pub(crate) fn resolve_provider(attrs: &HashMap<String, Value>) -> ProviderKind {
    for k in [
        "gen_ai.provider.name",
        "gen_ai.system",
        "service.name",
        "provider",
    ] {
        if let Some(raw) = get_str(attrs, &[k]) {
            let low = raw.to_ascii_lowercase();
            if low.contains("claude") || low.contains("anthropic") {
                return ProviderKind::Claude;
            }
            if low.contains("codex") || low.contains("openai") {
                return ProviderKind::Codex;
            }
            if low.contains("gemini") {
                return ProviderKind::GeminiCli;
            }
            if low.contains("antigravity") {
                return ProviderKind::Antigravity;
            }
            if low.contains("copilot") || low.contains("vscode") {
                return ProviderKind::Copilot;
            }
            if low.contains("cursor") {
                return ProviderKind::Cursor;
            }
            if low.contains("opencode") {
                return ProviderKind::Opencode;
            }
        }
    }
    ProviderKind::Orchestrator
}

pub(crate) fn resolve_session_id(attrs: &HashMap<String, Value>, provider: ProviderKind) -> String {
    let raw = get_str(
        attrs,
        &[
            "gen_ai.conversation.id",
            "session.id",
            "gen_ai.agent.id",
            "conversation.id",
        ],
    )
    .unwrap_or_else(|| "default".into());
    if raw.contains(':') {
        raw
    } else {
        format!("{}:{raw}", provider.as_str())
    }
}

pub(crate) fn nano_to_ms(v: &Value) -> Option<i64> {
    let n = v
        .as_i64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))?;
    if n <= 0 {
        return None;
    }
    Some(if n > 10_000_000_000_000 {
        n / 1_000_000
    } else {
        n
    })
}

pub(crate) fn val_to_f64(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_i64().map(|i| i as f64))
        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
}

pub(crate) fn metric_dp_to_canonical(
    metric_name: &str,
    dp: &Value,
    res_attrs: &HashMap<String, Value>,
) -> Option<CanonicalTelemetryEvent> {
    let mut attrs = res_attrs.clone();
    attrs.extend(extract_attrs(dp.get("attributes")));
    let provider = resolve_provider(&attrs);
    let session_id = resolve_session_id(&attrs, provider);
    let ts = dp
        .get("timeUnixNano")
        .and_then(nano_to_ms)
        .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let num = dp
        .get("asDouble")
        .and_then(Value::as_f64)
        .or_else(|| dp.get("asInt").and_then(val_to_f64))
        .or_else(|| dp.get("sum").and_then(Value::as_f64))
        .unwrap_or(0.0);

    let lower = metric_name.to_ascii_lowercase();
    let mut ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Otlp,
        provider,
        session_id,
        ts,
        SemanticState::Completed,
    );
    ev.end_ms = Some(ts);
    ev.model = get_str(
        &attrs,
        &["gen_ai.response.model", "gen_ai.request.model", "model"],
    );
    ev.operation_name = Some(sanitize_short_label(metric_name, 128));

    if lower.contains("cost") {
        ev.cost_usd = Some(num.max(0.0));
    } else if lower.contains("token") {
        let token_type = get_str(&attrs, &["gen_ai.token.type", "type"])
            .unwrap_or_default()
            .to_ascii_lowercase();
        let n = num.max(0.0) as u64;
        let mut t = TokenCounts::default();
        if token_type.contains("cache_read") || lower.contains("cache_read") {
            t.cache_read_tokens = n;
        } else if token_type.contains("cache_creation")
            || token_type.contains("cache_write")
            || lower.contains("cache_creation")
        {
            t.cache_write_tokens = n;
        } else if token_type.contains("reason") || lower.contains("reason") {
            t.reasoning_tokens = n;
        } else if token_type.contains("output") || lower.contains("output") {
            t.output_tokens = n;
        } else {
            t.input_tokens = n;
        }
        ev.tokens = Some(t);
    } else {
        return None;
    }
    Some(ev)
}
