//! Hook lifecycle classification, usage/cost extraction, and provider resolution helpers.

use asteroide_domain::radar::{infer_phase_from_tool, FileAction, ProviderKind, TokenCounts};
use asteroide_domain::telemetry_hub::{
    sanitize_short_label, CanonicalTelemetryEvent, SemanticState, WaterfallSpanKind,
};
use serde_json::Value;

pub(crate) fn classify_hook_lifecycle(
    hook_name: &str,
    val: &Value,
) -> (SemanticState, bool, Option<WaterfallSpanKind>) {
    match hook_name {
        "PermissionRequest" | "Elicitation" | "ask_question" => (
            SemanticState::WaitingHuman,
            false,
            Some(WaterfallSpanKind::WaitingHuman),
        ),
        "PermissionDenied" => (
            SemanticState::PermissionDenied,
            true,
            Some(WaterfallSpanKind::Tool),
        ),
        "ElicitationResult" => (
            SemanticState::Completed,
            true,
            Some(WaterfallSpanKind::WaitingHuman),
        ),
        "PreCompact" | "PostCompact" => (
            SemanticState::Compacted,
            hook_name == "PostCompact",
            Some(WaterfallSpanKind::Context),
        ),
        "PreModelSwitch" | "PostModelSwitch" | "model_routing" => (
            SemanticState::ModelSwitched,
            hook_name != "PreModelSwitch",
            Some(WaterfallSpanKind::Context),
        ),
        "StopFailure" => (
            SemanticState::TurnFailed,
            true,
            Some(WaterfallSpanKind::Model),
        ),
        "PostToolUseFailure" => (SemanticState::Failed, true, Some(WaterfallSpanKind::Tool)),
        "tool_output_truncated" => (
            SemanticState::Truncated,
            false,
            Some(WaterfallSpanKind::Tool),
        ),
        "SessionEnd" | "Stop" | "Interrupt" | "SubagentStop" | "TaskCompleted" | "TeammateIdle"
        | "WorktreeRemove" => (SemanticState::Idle, true, None),
        "PostToolUse" | "PostToolBatch" | "afterFileEdit" | "afterMCPExecution" => {
            let failed = val.get("error").is_some()
                || val.get("success").and_then(Value::as_bool) == Some(false);
            (
                if failed {
                    SemanticState::Failed
                } else {
                    SemanticState::Completed
                },
                true,
                Some(WaterfallSpanKind::Tool),
            )
        }
        "SubagentStart" => (
            SemanticState::Running,
            false,
            Some(WaterfallSpanKind::Subagent),
        ),
        "UserPromptSubmit" | "beforeSubmitPrompt" | "MessageDisplay" | "SessionStart" => (
            SemanticState::Thinking,
            false,
            Some(WaterfallSpanKind::Model),
        ),
        "InstructionsLoaded" | "CwdChanged" | "DirectoryAdded" | "WorktreeCreate" => (
            SemanticState::Completed,
            true,
            Some(WaterfallSpanKind::Context),
        ),
        _ => (SemanticState::Running, false, Some(WaterfallSpanKind::Tool)),
    }
}

pub(crate) fn extract_hook_usage_and_cost(val: &Value, ev: &mut CanonicalTelemetryEvent) {
    let usage = val
        .get("usage")
        .or_else(|| val.get("trajectory_usages"))
        .or_else(|| val.get("metrics"));
    if let Some(u) = usage {
        let get = |keys: &[&str]| {
            keys.iter()
                .find_map(|k| u.get(*k).and_then(Value::as_u64))
                .unwrap_or(0)
        };
        let t = TokenCounts {
            input_tokens: get(&["input_tokens", "inputTokens", "prompt_tokens"]),
            output_tokens: get(&["output_tokens", "outputTokens", "completion_tokens"]),
            cache_read_tokens: get(&[
                "cache_read_tokens",
                "cacheReadTokens",
                "cache_read_input_tokens",
            ]),
            cache_write_tokens: get(&[
                "cache_write_tokens",
                "cacheWriteTokens",
                "cache_creation_input_tokens",
            ]),
            reasoning_tokens: get(&["reasoning_tokens", "reasoningTokens"]),
        };
        if t != TokenCounts::default() {
            ev.tokens = Some(t);
        }
    }

    let cost = val
        .get("cost_usd")
        .or_else(|| val.get("costUsd"))
        .or_else(|| val.get("cost"))
        .and_then(Value::as_f64)
        .or_else(|| {
            val.pointer("/cost_details/total_usd")
                .or_else(|| val.pointer("/cost_details/total"))
                .or_else(|| val.pointer("/trajectory_usages/cost_usd"))
                .and_then(Value::as_f64)
        });
    if let Some(c) = cost.filter(|c| *c > 0.0) {
        ev.cost_usd = Some(c);
    }
    if val
        .get("is_subagent")
        .or_else(|| val.get("isSubagent"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        ev.cost_is_subagent = true;
    }
}

pub(crate) fn infer_hook_file_action(hook_name: &str, tool_name: Option<&str>) -> FileAction {
    match hook_name {
        "beforeReadFile" => FileAction::Read,
        "afterFileEdit" => FileAction::Edit,
        _ => tool_name
            .and_then(|t| infer_phase_from_tool(t).1)
            .unwrap_or(FileAction::Read),
    }
}

pub(crate) fn infer_mcp_server(tool_name: Option<&str>) -> Option<String> {
    let t = tool_name?;
    let rest = t.strip_prefix("mcp__")?;
    let (server, _) = rest.split_once("__")?;
    (!server.is_empty()).then(|| sanitize_short_label(server, 128))
}

pub(crate) fn is_browser_hook(hook_name: &str, tool_name: Option<&str>) -> bool {
    let h = hook_name.to_ascii_lowercase();
    h.contains("browser") || tool_name.is_some_and(|t| t.to_ascii_lowercase().contains("browser"))
}

pub(crate) fn resolve_provider(param: &str, val: &Value) -> ProviderKind {
    let raw = if !param.trim().is_empty() && param != "auto" {
        param.to_string()
    } else {
        extract_str(val, &["provider", "source", "client"]).unwrap_or_default()
    };
    let low = raw.trim().to_ascii_lowercase();
    match low.as_str() {
        "claude" | "claude_code" | "claude-code" => ProviderKind::Claude,
        "codex" | "codex_cli" | "codex-cli" => ProviderKind::Codex,
        "antigravity" | "agy" => ProviderKind::Antigravity,
        "gemini" | "gemini_cli" | "gemini-cli" => ProviderKind::GeminiCli,
        "copilot" | "vscode" | "github_copilot" | "github-copilot" => ProviderKind::Copilot,
        "cursor" => ProviderKind::Cursor,
        "opencode" => ProviderKind::Opencode,
        _ => ProviderKind::from_str_id(&low).unwrap_or(ProviderKind::Orchestrator),
    }
}

pub(crate) fn resolve_session_id(val: &Value, provider: ProviderKind) -> String {
    let raw = extract_str(
        val,
        &[
            "session_id",
            "sessionId",
            "conversation_id",
            "conversationId",
            "thread_id",
        ],
    )
    .unwrap_or_else(|| "hook-session".into());
    qualify_session_id(&raw, provider)
}

pub(crate) fn qualify_session_id(raw: &str, provider: ProviderKind) -> String {
    if raw.contains(':') {
        raw.to_string()
    } else {
        format!("{}:{raw}", provider.as_str())
    }
}

pub(crate) fn extract_str(val: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = val.get(*k).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}
