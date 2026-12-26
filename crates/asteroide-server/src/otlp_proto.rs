//! Lightweight pure-Rust (`unsafe_code = "forbid"`) OTLP protobuf wire decoder (`D-036`).
//! Decodes `ExportTraceServiceRequest`, `ExportMetricsServiceRequest`, and
//! `ExportLogsServiceRequest` into canonical OTLP JSON `Value` objects.

use serde_json::{json, Map, Value};

pub use crate::otlp_proto_wire::ProtoError;
use crate::otlp_proto_wire::{
    check_depth, decode_any_value, decode_key_value, decode_resource, hex_encode, Cursor, MAX_ITEMS,
};

pub fn decode_traces_proto(bytes: &[u8]) -> Result<Value, ProtoError> {
    let mut cur = Cursor::new(bytes);
    let mut resource_spans = Vec::new();
    while !cur.is_eof() && resource_spans.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 1 && wt == 2 {
            resource_spans.push(decode_resource_spans(cur.read_bytes()?, 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "resourceSpans": resource_spans }))
}

pub fn decode_metrics_proto(bytes: &[u8]) -> Result<Value, ProtoError> {
    let mut cur = Cursor::new(bytes);
    let mut resource_metrics = Vec::new();
    while !cur.is_eof() && resource_metrics.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 1 && wt == 2 {
            resource_metrics.push(decode_resource_metrics(cur.read_bytes()?, 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "resourceMetrics": resource_metrics }))
}

pub fn decode_logs_proto(bytes: &[u8]) -> Result<Value, ProtoError> {
    let mut cur = Cursor::new(bytes);
    let mut resource_logs = Vec::new();
    while !cur.is_eof() && resource_logs.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 1 && wt == 2 {
            resource_logs.push(decode_resource_logs(cur.read_bytes()?, 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "resourceLogs": resource_logs }))
}

fn decode_resource_spans(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut resource = json!({});
    let mut scope_spans = Vec::new();
    while !cur.is_eof() && scope_spans.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => resource = decode_resource(cur.read_bytes()?, depth + 1)?,
            (2, 2) => scope_spans.push(decode_scope_spans(cur.read_bytes()?, depth + 1)?),
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "resource": resource, "scopeSpans": scope_spans }))
}

fn decode_scope_spans(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut spans = Vec::new();
    while !cur.is_eof() && spans.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 2 && wt == 2 {
            spans.push(decode_span(cur.read_bytes()?, depth + 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "spans": spans }))
}

fn decode_span(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut obj = Map::new();
    let mut attrs = Vec::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => {
                obj.insert(
                    "traceId".into(),
                    Value::String(hex_encode(cur.read_bytes()?)),
                );
            }
            (2, 2) => {
                obj.insert(
                    "spanId".into(),
                    Value::String(hex_encode(cur.read_bytes()?)),
                );
            }
            (4, 2) => {
                let raw = cur.read_bytes()?;
                if !raw.is_empty() {
                    obj.insert("parentSpanId".into(), Value::String(hex_encode(raw)));
                }
            }
            (5, 2) => {
                obj.insert(
                    "name".into(),
                    Value::String(String::from_utf8_lossy(cur.read_bytes()?).into_owned()),
                );
            }
            (7, 1) => {
                obj.insert(
                    "startTimeUnixNano".into(),
                    Value::String(cur.read_fixed64()?.to_string()),
                );
            }
            (8, 1) => {
                obj.insert(
                    "endTimeUnixNano".into(),
                    Value::String(cur.read_fixed64()?.to_string()),
                );
            }
            (9, 2) if attrs.len() < 128 => {
                attrs.push(decode_key_value(cur.read_bytes()?, depth + 1)?);
            }
            (15, 2) => {
                obj.insert(
                    "status".into(),
                    decode_status(cur.read_bytes()?, depth + 1)?,
                );
            }
            _ => cur.skip(wt)?,
        }
    }
    obj.insert("attributes".into(), Value::Array(attrs));
    Ok(Value::Object(obj))
}

fn decode_status(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut code = 0u64;
    let mut message = String::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (2, 2) => message = String::from_utf8_lossy(cur.read_bytes()?).into_owned(),
            (3, 0) => code = cur.read_varint()?,
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "code": code, "message": message }))
}

fn decode_resource_metrics(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut resource = json!({});
    let mut scope_metrics = Vec::new();
    while !cur.is_eof() && scope_metrics.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => resource = decode_resource(cur.read_bytes()?, depth + 1)?,
            (2, 2) => scope_metrics.push(decode_scope_metrics(cur.read_bytes()?, depth + 1)?),
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "resource": resource, "scopeMetrics": scope_metrics }))
}

fn decode_scope_metrics(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut metrics = Vec::new();
    while !cur.is_eof() && metrics.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 2 && wt == 2 {
            metrics.push(decode_metric(cur.read_bytes()?, depth + 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "metrics": metrics }))
}

fn decode_metric(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut name = String::new();
    let mut data_points = Vec::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => name = String::from_utf8_lossy(cur.read_bytes()?).into_owned(),
            (5, 2) | (7, 2) => {
                decode_number_container(cur.read_bytes()?, depth + 1, &mut data_points)?;
            }
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "name": name, "sum": { "dataPoints": data_points } }))
}

fn decode_number_container(
    bytes: &[u8],
    depth: usize,
    out: &mut Vec<Value>,
) -> Result<(), ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    while !cur.is_eof() && out.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 1 && wt == 2 {
            out.push(decode_number_dp(cur.read_bytes()?, depth + 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(())
}

fn decode_number_dp(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut obj = Map::new();
    let mut attrs = Vec::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (7, 2) if attrs.len() < 128 => {
                attrs.push(decode_key_value(cur.read_bytes()?, depth + 1)?);
            }
            (3, 1) => {
                obj.insert(
                    "timeUnixNano".into(),
                    Value::String(cur.read_fixed64()?.to_string()),
                );
            }
            (4, 1) => {
                let v = f64::from_bits(cur.read_fixed64()?);
                obj.insert("asDouble".into(), json!(v));
            }
            (6, 1) => {
                let v = cur.read_fixed64()? as i64;
                obj.insert("asInt".into(), Value::String(v.to_string()));
            }
            _ => cur.skip(wt)?,
        }
    }
    obj.insert("attributes".into(), Value::Array(attrs));
    Ok(Value::Object(obj))
}

fn decode_resource_logs(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut resource = json!({});
    let mut scope_logs = Vec::new();
    while !cur.is_eof() && scope_logs.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => resource = decode_resource(cur.read_bytes()?, depth + 1)?,
            (2, 2) => scope_logs.push(decode_scope_logs(cur.read_bytes()?, depth + 1)?),
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "resource": resource, "scopeLogs": scope_logs }))
}

fn decode_scope_logs(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut records = Vec::new();
    while !cur.is_eof() && records.len() < MAX_ITEMS {
        let (field, wt) = cur.read_tag()?;
        if field == 2 && wt == 2 {
            records.push(decode_log_record(cur.read_bytes()?, depth + 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "logRecords": records }))
}

fn decode_log_record(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut obj = Map::new();
    let mut attrs = Vec::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 1) => {
                obj.insert(
                    "timeUnixNano".into(),
                    Value::String(cur.read_fixed64()?.to_string()),
                );
            }
            (3, 2) => {
                obj.insert(
                    "severityText".into(),
                    Value::String(String::from_utf8_lossy(cur.read_bytes()?).into_owned()),
                );
            }
            (5, 2) => {
                obj.insert(
                    "body".into(),
                    decode_any_value(cur.read_bytes()?, depth + 1)?,
                );
            }
            (6, 2) if attrs.len() < 128 => {
                attrs.push(decode_key_value(cur.read_bytes()?, depth + 1)?);
            }
            (9, 2) => {
                obj.insert(
                    "traceId".into(),
                    Value::String(hex_encode(cur.read_bytes()?)),
                );
            }
            (10, 2) => {
                obj.insert(
                    "spanId".into(),
                    Value::String(hex_encode(cur.read_bytes()?)),
                );
            }
            _ => cur.skip(wt)?,
        }
    }
    obj.insert("attributes".into(), Value::Array(attrs));
    Ok(Value::Object(obj))
}
