//! Canonical domain types for AsteroIDE's read-only Local Telemetry Hub (`ADR-0009`).
//! Rust emits only stable semantic state codes; UI localization lives in `es.json` / `en.json`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::feed::{clip, MAX_CONTENT_BYTES};
use crate::radar::{FileAction, ProviderKind, TokenCounts};
use crate::sanitize::sanitize_chat_text;

/// Maximum sanitized bytes kept per content block or tool summary in memory (`D-034`).
pub const MAX_TELEMETRY_BLOCK_BYTES: usize = MAX_CONTENT_BYTES; // 8 * 1024

/// Stable semantic state codes emitted by Rust for i18n (`D-035`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SemanticState {
    Running,
    Thinking,
    WaitingHuman,
    Background,
    Completed,
    Failed,
    Compacted,
    ModelSwitched,
    PermissionDenied,
    Truncated,
    TurnFailed,
    Idle,
}

impl SemanticState {
    pub const ALL_CODES: [&'static str; 12] = [
        "running",
        "thinking",
        "waiting_human",
        "background",
        "completed",
        "failed",
        "compacted",
        "model_switched",
        "permission_denied",
        "truncated",
        "turn_failed",
        "idle",
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Thinking => "thinking",
            Self::WaitingHuman => "waiting_human",
            Self::Background => "background",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Compacted => "compacted",
            Self::ModelSwitched => "model_switched",
            Self::PermissionDenied => "permission_denied",
            Self::Truncated => "truncated",
            Self::TurnFailed => "turn_failed",
            Self::Idle => "idle",
        }
    }
}

/// Telemetry ingestion source channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TelemetrySourceKind {
    Otlp,
    Hook,
    McpProgress,
    OtelFile,
    Transcript,
    Orchestrator,
}

impl TelemetrySourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Otlp => "otlp",
            Self::Hook => "hook",
            Self::McpProgress => "mcp_progress",
            Self::OtelFile => "otel_file",
            Self::Transcript => "transcript",
            Self::Orchestrator => "orchestrator",
        }
    }
}

/// Standard MCP incremental progress notification payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProgressInfo {
    pub progress_token: String,
    pub progress: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Kind of span shown in the parallel Waterfall timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaterfallSpanKind {
    Model,
    Tool,
    Subagent,
    WaitingHuman,
    Batch,
    Mcp,
    Context,
}

/// One bounded execution span for the Waterfall Cronología view.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterfallSpan {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub provider: ProviderKind,
    pub kind: WaterfallSpanKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub semantic_state: SemanticState,
    pub start_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<TokenCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub sources: Vec<TelemetrySourceKind>,
}

/// Live or recently closed Git worktree / isolated environment (`WorktreeCreate`/`WorktreeRemove`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub id: String,
    pub workspace_path: String,
    pub worktree_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub session_id: String,
    pub provider: ProviderKind,
    pub active: bool,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_at_ms: Option<i64>,
}

/// Unified canonical event accepted by the Telemetry Hub correlator from OTLP, hooks, files, or transcripts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalTelemetryEvent {
    pub source: TelemetrySourceKind,
    pub provider: ProviderKind,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_provider: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_name: Option<String>,
    pub semantic_state: SemanticState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_kind: Option<WaterfallSpanKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_action: Option<FileAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_rule: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub start_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<TokenCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub cost_is_subagent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_redacted: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_progress: Option<McpProgressInfo>,
}

impl CanonicalTelemetryEvent {
    pub fn new(
        source: TelemetrySourceKind,
        provider: ProviderKind,
        session_id: impl Into<String>,
        start_ms: i64,
        semantic_state: SemanticState,
    ) -> Self {
        Self {
            source,
            provider,
            session_id: session_id.into(),
            parent_session_id: None,
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            tool_call_id: None,
            api_provider: None,
            workspace_path: String::new(),
            worktree_path: None,
            branch: None,
            model: None,
            previous_model: None,
            agent_id: None,
            agent_name: None,
            hook_event: None,
            operation_name: None,
            semantic_state,
            span_kind: None,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            mcp_server: None,
            context_rule: None,
            browser_action: None,
            batch_id: None,
            task_id: None,
            start_ms,
            end_ms: None,
            tokens: None,
            cost_usd: None,
            cost_is_subagent: false,
            detail_redacted: None,
            truncated: false,
            mcp_progress: None,
        }
    }
}

/// Per-source event counters exposed to the Settings Telemetry Assistant.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSourceCounters {
    pub otlp: u64,
    pub hooks: u64,
    pub mcp_progress: u64,
    pub otel_files: u64,
    pub transcripts: u64,
    pub deduplicated: u64,
    pub dropped_backpressure: u64,
}

/// Read-only status payload returned by `GET /api/telemetry/status`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStatusSnapshot {
    pub enabled: bool,
    pub listening: bool,
    pub bind_address: String,
    pub configured_port: u16,
    pub active_port: Option<u16>,
    pub fallback_used: bool,
    pub require_token: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_preview: Option<String>,
    pub locale: String,
    pub local_otel_files: Vec<String>,
    pub detected_otel_files: Vec<String>,
    pub counters: HubSourceCounters,
    pub waiting_human_sessions: usize,
    pub active_worktrees: usize,
    pub providers_seen: BTreeMap<String, u64>,
}

/// Sanitize secrets FIRST, then truncate safely on a UTF-8 char boundary to 8 KB (`D-034`).
pub fn sanitize_and_truncate_8kb(raw: &str) -> (String, bool) {
    let sanitized = sanitize_chat_text(raw.trim());
    if sanitized.len() <= MAX_TELEMETRY_BLOCK_BYTES {
        (sanitized, false)
    } else {
        (
            clip(&sanitized, MAX_TELEMETRY_BLOCK_BYTES).to_string(),
            true,
        )
    }
}

/// Sanitize a short identifier/label (model name, server name, branch, tool name).
pub fn sanitize_short_label(raw: &str, max_bytes: usize) -> String {
    let cleaned = sanitize_chat_text(raw.trim());
    clip(&cleaned, max_bytes).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secret_across_8kb_boundary_before_truncation() {
        let marker = "FAKEfake1234567890FAKE";
        let secret = format!("sk-ant-api03-{marker}");
        let payload = format!("{} {secret} {}", "x".repeat(8180), "y".repeat(200));
        let (clean, truncated) = sanitize_and_truncate_8kb(&payload);
        assert!(truncated);
        assert!(clean.len() <= MAX_TELEMETRY_BLOCK_BYTES);
        assert!(!clean.contains(marker));
        assert!(!clean.contains("sk-ant-"));
    }
}
