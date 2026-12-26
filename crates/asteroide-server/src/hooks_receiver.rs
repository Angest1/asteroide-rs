//! Non-blocking HTTP receiver for native provider lifecycle hooks & MCP progress (`ADR-0009`).
//!
//! Validates payload bounds (512 KB), immediately enqueues onto a bounded async channel via
//! `try_send`, and responds `200 OK` within milliseconds so no external agent ever stalls.
//! Raw tool stdout/stderr is NEVER persisted or displayed (`D-011`, `D-018`, `D-034`).

use asteroide_domain::radar::ProviderKind;
use asteroide_domain::telemetry_hub::{
    sanitize_and_truncate_8kb, sanitize_short_label, CanonicalTelemetryEvent, McpProgressInfo,
    SemanticState, TelemetrySourceKind, WaterfallSpanKind,
};
use serde_json::Value;

use crate::hooks_classify::{
    classify_hook_lifecycle, extract_hook_usage_and_cost, extract_str, infer_hook_file_action,
    infer_mcp_server, is_browser_hook, qualify_session_id, resolve_provider, resolve_session_id,
};

pub const MAX_HOOK_BODY_BYTES: usize = 512 * 1024;
pub const HOOK_QUEUE_CAPACITY: usize = 1024;

#[derive(Debug, Clone)]
pub struct QueuedHook {
    pub provider_param: String,
    pub is_mcp_progress: bool,
    pub received_at_ms: i64,
    pub body: Vec<u8>,
}

/// Normalize one raw hook JSON payload into zero or more canonical events.
pub fn normalize_hook_payload(queued: &QueuedHook) -> Vec<CanonicalTelemetryEvent> {
    let Ok(val) = serde_json::from_slice::<Value>(&queued.body) else {
        return Vec::new();
    };
    if queued.is_mcp_progress
        || val.get("progressToken").is_some()
        || val.get("progress_token").is_some()
    {
        return normalize_mcp_progress(&val, &queued.provider_param, queued.received_at_ms)
            .into_iter()
            .collect();
    }

    let provider = resolve_provider(&queued.provider_param, &val);
    let session_id = resolve_session_id(&val, provider);
    let hook_name = extract_str(
        &val,
        &["hook_event_name", "hookEvent", "event", "type", "hook"],
    )
    .unwrap_or_else(|| "PreToolUse".to_string());

    if hook_name == "PostToolBatch" {
        if let Some(items) = val
            .get("tools")
            .or_else(|| val.get("calls"))
            .or_else(|| val.get("batch"))
            .and_then(Value::as_array)
        {
            let batch_id = extract_str(&val, &["batch_id", "batchId"])
                .unwrap_or_else(|| format!("batch:{}", queued.received_at_ms));
            let mut out = Vec::new();
            for item in items.iter().take(32) {
                let mut ev = build_single_hook_event(
                    &hook_name,
                    item,
                    Some(&val),
                    provider,
                    &session_id,
                    queued.received_at_ms,
                );
                ev.batch_id = Some(batch_id.clone());
                ev.span_kind = Some(WaterfallSpanKind::Batch);
                out.push(ev);
            }
            if !out.is_empty() {
                return out;
            }
        }
    }

    vec![build_single_hook_event(
        &hook_name,
        &val,
        None,
        provider,
        &session_id,
        queued.received_at_ms,
    )]
}

fn normalize_mcp_progress(
    val: &Value,
    provider_param: &str,
    now_ms: i64,
) -> Option<CanonicalTelemetryEvent> {
    let params = val.get("params").unwrap_or(val);
    let token = extract_str(params, &["progressToken", "progress_token"])?;
    let progress = params
        .get("progress")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let total = params.get("total").and_then(Value::as_f64);
    let message = extract_str(params, &["message", "status"]).map(|m| {
        let (clean, _) = sanitize_and_truncate_8kb(&m);
        sanitize_short_label(&clean, 400)
    });

    let provider = resolve_provider(provider_param, val);
    let session_id = resolve_session_id(val, provider);
    let state = if total.is_some_and(|t| t > 0.0 && progress >= t) {
        SemanticState::Completed
    } else {
        SemanticState::Running
    };
    let mut ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::McpProgress,
        provider,
        session_id,
        now_ms,
        state,
    );
    ev.tool_call_id = Some(token.clone());
    ev.mcp_server = extract_str(params, &["server", "mcp_server", "mcpServer"]);
    ev.tool_name = extract_str(params, &["tool", "tool_name", "toolName"]);
    ev.span_kind = Some(WaterfallSpanKind::Mcp);
    ev.mcp_progress = Some(McpProgressInfo {
        progress_token: token,
        progress,
        total,
        message,
    });
    if state == SemanticState::Completed {
        ev.end_ms = Some(now_ms);
    }
    Some(ev)
}

fn build_single_hook_event(
    hook_name: &str,
    val: &Value,
    parent_val: Option<&Value>,
    provider: ProviderKind,
    session_id: &str,
    now_ms: i64,
) -> CanonicalTelemetryEvent {
    let pick = |keys: &[&str]| {
        extract_str(val, keys).or_else(|| parent_val.and_then(|p| extract_str(p, keys)))
    };

    let (state, is_end, span_kind) = classify_hook_lifecycle(hook_name, val);
    let ts = val
        .get("timestamp_ms")
        .or_else(|| val.get("timestampMs"))
        .and_then(Value::as_i64)
        .unwrap_or(now_ms);

    let mut ev = CanonicalTelemetryEvent::new(
        TelemetrySourceKind::Hook,
        provider,
        session_id.to_string(),
        ts,
        state,
    );
    ev.hook_event = Some(sanitize_short_label(hook_name, 80));
    ev.span_kind = span_kind;
    if is_end {
        ev.end_ms = Some(ts);
    }

    ev.trace_id = pick(&["trace_id", "traceId"]);
    ev.span_id = pick(&["span_id", "spanId"]);
    ev.parent_span_id = pick(&["parent_span_id", "parentSpanId"]);
    ev.tool_call_id = pick(&[
        "tool_use_id",
        "tool_call_id",
        "toolCallId",
        "call_id",
        "callId",
    ]);
    ev.parent_session_id = pick(&[
        "parent_session_id",
        "parentSessionId",
        "parent_conversation_id",
    ])
    .map(|id| qualify_session_id(&id, provider));
    ev.workspace_path = pick(&[
        "cwd",
        "workspace_path",
        "workspacePath",
        "project_dir",
        "repo_root",
    ])
    .unwrap_or_default();
    ev.worktree_path = pick(&["worktree_path", "worktreePath", "worktree"]);
    ev.branch = pick(&["branch", "git_branch", "gitBranch"]);
    ev.model = pick(&["model", "new_model", "target_model", "to_model"]);
    ev.previous_model = pick(&["previous_model", "from_model", "old_model"]);
    ev.agent_id = pick(&["agent_id", "agentId", "subagent_id", "teammate_id"]);
    ev.agent_name = pick(&[
        "agent_name",
        "agentName",
        "subagent_name",
        "teammate_name",
        "title",
    ]);
    ev.api_provider = pick(&["api_provider", "apiProvider"]);
    ev.task_id = pick(&["task_id", "taskId"]);
    ev.batch_id = pick(&["batch_id", "batchId"]);

    let tool_input = val
        .get("tool_input")
        .or_else(|| val.get("toolInput"))
        .or_else(|| val.get("input"))
        .or_else(|| val.get("args"));

    ev.tool_name = pick(&["tool_name", "toolName", "tool"]);
    if let Some(mcp) = pick(&["mcp_server", "mcpServer", "server_name", "serverName"])
        .or_else(|| infer_mcp_server(ev.tool_name.as_deref()))
    {
        ev.mcp_server = Some(mcp);
        ev.span_kind = Some(WaterfallSpanKind::Mcp);
    }

    let raw_target = pick(&["file_path", "filePath", "target_path", "path"]).or_else(|| {
        tool_input.and_then(|ti| {
            extract_str(
                ti,
                &[
                    "file_path",
                    "filePath",
                    "path",
                    "target_path",
                    "TargetFile",
                    "AbsolutePath",
                ],
            )
        })
    });
    let raw_cmd = pick(&["command", "cmd"])
        .or_else(|| tool_input.and_then(|ti| extract_str(ti, &["command", "CommandLine", "cmd"])));

    if let Some(cmd) = raw_cmd {
        let (clean, cut) = sanitize_and_truncate_8kb(&cmd);
        ev.command_summary = Some(clean);
        ev.truncated |= cut;
    }
    if let Some(target) = raw_target {
        ev.target_path = Some(target);
        ev.file_action = Some(infer_hook_file_action(hook_name, ev.tool_name.as_deref()));
    }
    if matches!(hook_name, "InstructionsLoaded") {
        ev.context_rule = pick(&["rule", "instruction_file", "file_path", "path", "name"])
            .or_else(|| Some("instructions".into()));
    }
    if is_browser_hook(hook_name, ev.tool_name.as_deref()) {
        ev.browser_action =
            pick(&["action", "url", "tool_name"]).or_else(|| Some(hook_name.into()));
    }
    if hook_name == "tool_output_truncated"
        || val
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        ev.truncated = true;
    }

    if let Some(detail) = pick(&[
        "error",
        "reason",
        "message",
        "description",
        "prompt_summary",
    ]) {
        let (clean, cut) = sanitize_and_truncate_8kb(&detail);
        if !clean.is_empty() {
            ev.detail_redacted = Some(clean);
            ev.truncated |= cut;
        }
    }

    extract_hook_usage_and_cost(val, &mut ev);
    ev
}
