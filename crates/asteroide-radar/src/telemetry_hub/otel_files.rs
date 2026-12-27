//! Optional passive read-only local OTel JSONL file tailer (`D-038`).
//! Auto-detects known local Gemini CLI / VS Code telemetry JSONL files (strictly enforcing
//! `is_denied_credential_path`) plus optional user-configured JSONL paths from `prefs.json`.

use asteroide_domain::radar::ProviderKind;
use asteroide_domain::security::is_denied_credential_path;
use asteroide_domain::telemetry_hub::{
    sanitize_and_truncate_8kb, sanitize_short_label, CanonicalTelemetryEvent, SemanticState,
    TelemetrySourceKind,
};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MAX_LINE_BYTES: usize = 256 * 1024;
const MAX_LINES_PER_POLL: usize = 200;
const DETECT_EVERY: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct LocalOtelFileTailer {
    offsets: HashMap<PathBuf, u64>,
    custom_paths: Vec<PathBuf>,
    cached_known: Vec<PathBuf>,
    known_checked_at: Option<Instant>,
}

impl LocalOtelFileTailer {
    pub fn set_custom_paths(&mut self, paths: &[String]) {
        self.custom_paths = paths
            .iter()
            .map(PathBuf::from)
            .filter(|p| !is_denied_credential_path(p))
            .collect();
        self.known_checked_at = None;
    }

    /// Auto-detect known read-only local telemetry JSONL files on this machine (`D-038`).
    pub fn detect_known_paths() -> Vec<PathBuf> {
        let mut found = Vec::new();
        if let Some(home) = dirs::home_dir() {
            for rel in [
                ".gemini/telemetry.jsonl",
                ".gemini/telemetry.log",
                ".gemini/otel.jsonl",
                ".codex/telemetry.jsonl",
            ] {
                let p = home.join(rel);
                if p.is_file() && !is_denied_credential_path(&p) {
                    found.push(p);
                }
            }
        }
        if let Some(cfg) = dirs::config_dir() {
            let p = cfg.join("Code/User/globalStorage/otel-telemetry.jsonl");
            if p.is_file() && !is_denied_credential_path(&p) {
                found.push(p);
            }
        }
        found
    }

    pub fn detected_path_strings(&self) -> Vec<String> {
        Self::detect_known_paths()
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    }

    /// Incrementally tail all detected + custom JSONL files without blocking or mutating files.
    pub fn poll_once(&mut self) -> Vec<CanonicalTelemetryEvent> {
        if self
            .known_checked_at
            .is_none_or(|t| t.elapsed() >= DETECT_EVERY)
        {
            self.cached_known = Self::detect_known_paths();
            self.known_checked_at = Some(Instant::now());
        }
        let mut targets = self.cached_known.clone();
        for custom in &self.custom_paths {
            if custom.is_file() && !is_denied_credential_path(custom) && !targets.contains(custom) {
                targets.push(custom.clone());
            }
        }
        let mut events = Vec::new();
        for path in targets {
            self.tail_file(&path, &mut events);
        }
        events
    }

    fn tail_file(&mut self, path: &Path, out: &mut Vec<CanonicalTelemetryEvent>) {
        if is_denied_credential_path(path) {
            return;
        }
        let Ok(file) = File::open(path) else {
            return;
        };
        let Ok(meta) = file.metadata() else {
            return;
        };
        let len = meta.len();
        let entry = self.offsets.entry(path.to_path_buf()).or_insert_with(|| {
            // Start near the tail of large pre-existing files (last 64 KB) to stay fast & bounded.
            len.saturating_sub(64 * 1024)
        });
        if len < *entry {
            *entry = 0; // file rotated/truncated
        }
        if len == *entry {
            return;
        }

        let mut reader = BufReader::new(file);
        if reader.seek(SeekFrom::Start(*entry)).is_err() {
            return;
        }
        let fallback_provider = infer_provider_from_path(path);
        let mut lines_read = 0usize;
        let mut buf = Vec::new();
        while lines_read < MAX_LINES_PER_POLL {
            buf.clear();
            let Ok(n) = reader.read_until(b'\n', &mut buf) else {
                break;
            };
            if n == 0 {
                break;
            }
            *entry += n as u64;
            lines_read += 1;
            if buf.len() > MAX_LINE_BYTES {
                continue;
            }
            let Ok(line) = std::str::from_utf8(&buf) else {
                continue;
            };
            if let Some(ev) = parse_otel_jsonl_line(line, fallback_provider) {
                out.push(ev);
            }
        }
    }
}

fn infer_provider_from_path(path: &Path) -> ProviderKind {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("gemini") {
        ProviderKind::GeminiCli
    } else if lower.contains("codex") {
        ProviderKind::Codex
    } else if lower.contains("claude") {
        ProviderKind::Claude
    } else if lower.contains("code") || lower.contains("copilot") {
        ProviderKind::Copilot
    } else if lower.contains("cursor") {
        ProviderKind::Cursor
    } else {
        ProviderKind::Antigravity
    }
}

/// Parse one line of a local OTel JSONL file (supports span/log JSON objects).
pub fn parse_otel_jsonl_line(
    line: &str,
    fallback_provider: ProviderKind,
) -> Option<CanonicalTelemetryEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let obj = val.as_object()?;
    let attrs = obj.get("attributes").and_then(Value::as_object);

    let attr_str = |key: &str| -> Option<String> {
        attrs
            .and_then(|m| m.get(key))
            .or_else(|| obj.get(key))
            .and_then(Value::as_str)
            .map(|s| sanitize_short_label(s, 256))
            .filter(|s| !s.is_empty())
    };

    let provider = attr_str("gen_ai.provider.name")
        .or_else(|| attr_str("service.name"))
        .and_then(|s| ProviderKind::from_str_id(&s))
        .unwrap_or(fallback_provider);

    let session_id = attr_str("gen_ai.conversation.id")
        .or_else(|| attr_str("session.id"))
        .or_else(|| attr_str("sessionId"))
        .unwrap_or_else(|| format!("{}:local-otel", provider.as_str()));

    let now = chrono::Utc::now().timestamp_millis();
    let start_ms = obj
        .get("startTimeUnixNano")
        .and_then(value_to_ms)
        .or_else(|| obj.get("timestampMs").and_then(Value::as_i64))
        .unwrap_or(now);
    let end_ms = obj.get("endTimeUnixNano").and_then(value_to_ms);

    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 180));
    let failed = obj
        .get("status")
        .and_then(|s| s.get("code"))
        .and_then(Value::as_i64)
        == Some(2);

    let state = if failed {
        SemanticState::Failed
    } else if end_ms.is_some() {
        SemanticState::Completed
    } else {
        SemanticState::Running
    };

    let mut ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::OtelFile,
        provider,
        session_id,
        start_ms,
        state,
    );
    ev.trace_id = obj
        .get("traceId")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 64));
    ev.span_id = obj
        .get("spanId")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 64));
    ev.parent_span_id = obj
        .get("parentSpanId")
        .and_then(Value::as_str)
        .map(|s| sanitize_short_label(s, 64));
    ev.model = attr_str("gen_ai.response.model").or_else(|| attr_str("gen_ai.request.model"));
    ev.operation_name = attr_str("gen_ai.operation.name").or(name);
    ev.end_ms = end_ms;
    if let Some(body) = obj.get("body").and_then(Value::as_str) {
        let (clean, truncated) = sanitize_and_truncate_8kb(body);
        if !clean.is_empty() {
            ev.detail_redacted = Some(clean);
            ev.truncated = truncated;
        }
    }
    Some(ev)
}

fn value_to_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(if n > 10_000_000_000_000 {
            n / 1_000_000
        } else {
            n
        });
    }
    if let Some(s) = v.as_str() {
        if let Ok(n) = s.parse::<i64>() {
            return Some(if n > 10_000_000_000_000 {
                n / 1_000_000
            } else {
                n
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn tails_local_jsonl_and_redacts_secrets() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("gemini-telemetry.jsonl");
        let line = r#"{"traceId":"abc","spanId":"def","name":"gen_ai.chat","startTimeUnixNano":"1700000000000000000","endTimeUnixNano":"1700000001000000000","attributes":{"gen_ai.conversation.id":"g1","gen_ai.request.model":"gemini-2.5-pro"},"body":"token=sk-SUPERSECRET1234567890"}"#;
        std::fs::write(&file, format!("{line}\n")).unwrap();

        let mut tailer = LocalOtelFileTailer::default();
        tailer.set_custom_paths(&[file.to_string_lossy().into_owned()]);
        let events = tailer.poll_once();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].session_id, "g1");
        assert_eq!(events[0].model.as_deref(), Some("gemini-2.5-pro"));
        let detail = events[0].detail_redacted.as_deref().unwrap_or("");
        assert!(!detail.contains("SUPERSECRET"));
        // Polling again yields nothing new.
        assert!(tailer.poll_once().is_empty());
    }
}
