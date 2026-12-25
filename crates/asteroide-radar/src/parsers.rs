use asteroide_domain::radar::{
    infer_phase_from_tool, AgentPhase, FileAction, ProviderKind, TelemetryEvent, TelemetryEventKind,
};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::path::Path;

static PATH_EXTRACT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?:[A-Za-z]:\\[^\s"'`,;<>|]{3,200}|/(?:Users|home|var|tmp|src|app|workspace)/[^\s"'`,;<>|]{3,200})"#)
        .expect("path regex")
});

fn parse_ts_ms(val: Option<&Value>, fallback_ms: i64) -> i64 {
    let Some(v) = val else { return fallback_ms };
    if let Some(n) = v.as_i64() {
        return if n > 10_000_000_000 { n } else { n * 1000 };
    }
    if let Some(s) = v.as_str() {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis();
        }
    }
    fallback_ms
}

fn extract_path_from_input(input: &Value) -> Option<String> {
    for key in [
        "file_path",
        "path",
        "Path",
        "TargetFile",
        "AbsolutePath",
        "filePath",
        "target_file",
        "filename",
        "notebook_path",
        "DirectoryPath",
    ] {
        if let Some(s) = input.get(key).and_then(Value::as_str) {
            if !s.trim().is_empty() {
                return Some(s.trim().to_string());
            }
        }
    }
    None
}

fn extract_command_from_input(input: &Value) -> Option<String> {
    for key in ["command", "CommandLine", "cmd", "script"] {
        if let Some(s) = input.get(key).and_then(Value::as_str) {
            if !s.trim().is_empty() {
                return Some(bounded_chars(&redact_secrets(s.trim()), 240));
            }
        }
    }
    None
}

/// Decode Claude/Cursor encoded project folder names like `E--Proyectos-swe-orchestrator` or `E-Proyectos-foo`.
pub fn decode_project_dir_hint(dir_name: &str) -> String {
    if dir_name.len() >= 3 && dir_name.as_bytes()[0].is_ascii_alphabetic() {
        let bytes = dir_name.as_bytes();
        if bytes[1] == b'-' && bytes[2] == b'-' {
            let drive = (bytes[0] as char).to_ascii_uppercase();
            let rest = &dir_name[3..].replace('-', "\\");
            return format!("{}:\\{}", drive, rest);
        }
    }
    dir_name.to_string()
}

/// Parse one JSONL line from Claude Code (`~/.claude/projects/<proj>/<session>.jsonl`).
/// Explicitly skips `api-request-route` / credential entries.
pub fn parse_claude_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    if matches!(ev_type, "api-request-route" | "bridge-session") {
        return Vec::new();
    }

    let ts = parse_ts_ms(val.get("timestamp"), fallback_ts);
    let workspace = val
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or(default_workspace)
        .to_string();
    let sid = format!(
        "claude:{}",
        val.get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or(session_id)
    );

    if ev_type == "custom-title" {
        if let Some(title) = val.get("customTitle").and_then(Value::as_str) {
            return vec![TelemetryEvent {
                session_id: sid,
                provider: ProviderKind::Claude,
                workspace_path: workspace,
                timestamp_ms: ts,
                phase: AgentPhase::Thinking,
                kind: TelemetryEventKind::SessionStarted,
                title: Some(bounded_chars(&redact_secrets(title), 120)),
                model: None,
                tool_name: None,
                target_path: None,
                file_action: None,
                command_summary: None,
                detail_redacted: None,
                status: Some("ok".into()),
            }];
        }
    }

    if ev_type == "file-history-snapshot" {
        let mut out = Vec::new();
        if let Some(files) = val
            .pointer("/snapshot/trackedFileBackups")
            .and_then(Value::as_object)
        {
            for path in files.keys().take(12) {
                out.push(TelemetryEvent {
                    session_id: sid.clone(),
                    provider: ProviderKind::Claude,
                    workspace_path: workspace.clone(),
                    timestamp_ms: ts,
                    phase: AgentPhase::Editing,
                    kind: TelemetryEventKind::FileTouch,
                    title: None,
                    model: None,
                    tool_name: Some("file-snapshot".into()),
                    target_path: Some(path.clone()),
                    file_action: Some(FileAction::Edit),
                    command_summary: None,
                    detail_redacted: None,
                    status: Some("ok".into()),
                });
            }
        }
        return out;
    }

    let mut events = Vec::new();
    let model = val
        .pointer("/message/model")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    if let Some(content) = val.pointer("/message/content").and_then(Value::as_array) {
        for block in content {
            let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
            match btype {
                "thinking" => {
                    events.push(TelemetryEvent {
                        session_id: sid.clone(),
                        provider: ProviderKind::Claude,
                        workspace_path: workspace.clone(),
                        timestamp_ms: ts,
                        phase: AgentPhase::Thinking,
                        kind: TelemetryEventKind::PhaseChanged,
                        title: None,
                        model: model.clone(),
                        tool_name: None,
                        target_path: None,
                        file_action: None,
                        command_summary: None,
                        detail_redacted: Some("Thinking…".into()),
                        status: Some("ok".into()),
                    });
                }
                "tool_use" => {
                    let tool_name = block
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let input = block.get("input").unwrap_or(&Value::Null);
                    let (phase, action) = infer_phase_from_tool(&tool_name);
                    let target_path = extract_path_from_input(input);
                    let cmd = extract_command_from_input(input);
                    let kind = if target_path.is_some() {
                        TelemetryEventKind::FileTouch
                    } else if cmd.is_some() {
                        TelemetryEventKind::CommandExec
                    } else {
                        TelemetryEventKind::ToolCall
                    };
                    events.push(TelemetryEvent {
                        session_id: sid.clone(),
                        provider: ProviderKind::Claude,
                        workspace_path: workspace.clone(),
                        timestamp_ms: ts,
                        phase,
                        kind,
                        title: None,
                        model: model.clone(),
                        tool_name: Some(tool_name),
                        target_path,
                        file_action: action,
                        command_summary: cmd,
                        detail_redacted: None,
                        status: Some("ok".into()),
                    });
                }
                _ => {}
            }
        }
    } else if ev_type == "user" {
        let prompt_preview = val
            .pointer("/message/content")
            .and_then(Value::as_str)
            .map(|s| bounded_chars(&redact_secrets(s), 90));
        events.push(TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Claude,
            workspace_path: workspace,
            timestamp_ms: ts,
            phase: AgentPhase::Thinking,
            kind: TelemetryEventKind::SessionStarted,
            title: prompt_preview,
            model,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: Some("ok".into()),
        });
    }

    events
}

/// Parse one JSONL line from Codex (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
pub fn parse_codex_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ts = parse_ts_ms(val.get("timestamp"), fallback_ts);
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = val.get("payload").unwrap_or(&Value::Null);
    let sid = format!("codex:{}", session_id);

    match ev_type {
        "session_meta" => {
            let cwd = payload
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or(default_workspace)
                .to_string();
            let model = payload
                .get("model")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            vec![TelemetryEvent {
                session_id: sid,
                provider: ProviderKind::Codex,
                workspace_path: cwd,
                timestamp_ms: ts,
                phase: AgentPhase::Thinking,
                kind: TelemetryEventKind::SessionStarted,
                title: Some(format!("Codex {}", &session_id[..session_id.len().min(8)])),
                model,
                tool_name: None,
                target_path: None,
                file_action: None,
                command_summary: None,
                detail_redacted: None,
                status: Some("ok".into()),
            }]
        }
        "response_item" => {
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if ptype == "function_call" || ptype == "custom_tool_call" {
                let tool = payload
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let args_val = payload
                    .get("arguments")
                    .and_then(Value::as_str)
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .or_else(|| payload.get("input").cloned())
                    .unwrap_or(Value::Null);
                let (phase, action) = infer_phase_from_tool(&tool);
                let target_path = extract_path_from_input(&args_val);
                let cmd = extract_command_from_input(&args_val);
                let kind = if target_path.is_some() {
                    TelemetryEventKind::FileTouch
                } else if cmd.is_some() {
                    TelemetryEventKind::CommandExec
                } else {
                    TelemetryEventKind::ToolCall
                };
                return vec![TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Codex,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase,
                    kind,
                    title: None,
                    model: None,
                    tool_name: Some(tool),
                    target_path,
                    file_action: action,
                    command_summary: cmd,
                    detail_redacted: None,
                    status: Some("ok".into()),
                }];
            }
            if ptype == "reasoning" {
                return vec![TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Codex,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase: AgentPhase::Thinking,
                    kind: TelemetryEventKind::PhaseChanged,
                    title: None,
                    model: None,
                    tool_name: None,
                    target_path: None,
                    file_action: None,
                    command_summary: None,
                    detail_redacted: Some("Reasoning…".into()),
                    status: Some("ok".into()),
                }];
            }
            Vec::new()
        }
        "event_msg" => {
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            match ptype {
                "exec_command_begin" => {
                    let cmd = payload
                        .get("command")
                        .and_then(|c| {
                            if let Some(arr) = c.as_array() {
                                Some(
                                    arr.iter()
                                        .filter_map(Value::as_str)
                                        .collect::<Vec<_>>()
                                        .join(" "),
                                )
                            } else {
                                c.as_str().map(ToString::to_string)
                            }
                        })
                        .map(|s| bounded_chars(&redact_secrets(&s), 240));
                    vec![TelemetryEvent {
                        session_id: sid,
                        provider: ProviderKind::Codex,
                        workspace_path: payload
                            .get("cwd")
                            .and_then(Value::as_str)
                            .unwrap_or(default_workspace)
                            .to_string(),
                        timestamp_ms: ts,
                        phase: AgentPhase::RunningCommand,
                        kind: TelemetryEventKind::CommandExec,
                        title: None,
                        model: None,
                        tool_name: Some("exec_command".into()),
                        target_path: None,
                        file_action: None,
                        command_summary: cmd,
                        detail_redacted: None,
                        status: Some("running".into()),
                    }]
                }
                "patch_apply_begin" | "patch_apply_end" => {
                    let mut out = Vec::new();
                    if let Some(changes) = payload.get("changes").and_then(Value::as_object) {
                        for file in changes.keys().take(16) {
                            out.push(TelemetryEvent {
                                session_id: sid.clone(),
                                provider: ProviderKind::Codex,
                                workspace_path: default_workspace.to_string(),
                                timestamp_ms: ts,
                                phase: AgentPhase::Editing,
                                kind: TelemetryEventKind::FileTouch,
                                title: None,
                                model: None,
                                tool_name: Some("apply_patch".into()),
                                target_path: Some(file.clone()),
                                file_action: Some(FileAction::Edit),
                                command_summary: None,
                                detail_redacted: None,
                                status: Some("ok".into()),
                            });
                        }
                    }
                    out
                }
                "turn_complete" | "task_complete" => vec![TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Codex,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase: AgentPhase::Idle,
                    kind: TelemetryEventKind::TurnCompleted,
                    title: None,
                    model: None,
                    tool_name: None,
                    target_path: None,
                    file_action: None,
                    command_summary: None,
                    detail_redacted: None,
                    status: Some("completed".into()),
                }],
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// Parse one JSONL line from Antigravity (`~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl`).
pub fn parse_antigravity_line(
    line: &str,
    conv_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ts = parse_ts_ms(val.get("created_at"), fallback_ts);
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let sid = format!("antigravity:{}", conv_id);
    let content = val.get("content").and_then(Value::as_str).unwrap_or("");
    let model = val
        .get("model")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    match ev_type {
        "USER_INPUT" => vec![TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Antigravity,
            workspace_path: default_workspace.to_string(),
            timestamp_ms: ts,
            phase: AgentPhase::Thinking,
            kind: TelemetryEventKind::SessionStarted,
            title: Some(bounded_chars(&redact_secrets(content), 90)),
            model,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: Some("ok".into()),
        }],
        "PLANNER_RESPONSE" => {
            let mut out = Vec::new();
            if let Some(calls) = val.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    let name = call
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let args = call.get("arguments").unwrap_or(&Value::Null);
                    let (phase, action) = infer_phase_from_tool(&name);
                    let target = extract_path_from_input(args);
                    let cmd = extract_command_from_input(args);
                    let ws = target
                        .as_deref()
                        .and_then(infer_workspace_from_file_path)
                        .unwrap_or_else(|| default_workspace.to_string());
                    out.push(TelemetryEvent {
                        session_id: sid.clone(),
                        provider: ProviderKind::Antigravity,
                        workspace_path: ws,
                        timestamp_ms: ts,
                        phase,
                        kind: if target.is_some() {
                            TelemetryEventKind::FileTouch
                        } else if cmd.is_some() {
                            TelemetryEventKind::CommandExec
                        } else {
                            TelemetryEventKind::ToolCall
                        },
                        title: None,
                        model: model.clone(),
                        tool_name: Some(name),
                        target_path: target,
                        file_action: action,
                        command_summary: cmd,
                        detail_redacted: None,
                        status: Some("ok".into()),
                    });
                }
            }
            if out.is_empty() {
                let phase = if val.get("thinking").is_some() {
                    AgentPhase::Thinking
                } else {
                    AgentPhase::Planning
                };
                out.push(TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Antigravity,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase,
                    kind: TelemetryEventKind::PhaseChanged,
                    title: None,
                    model,
                    tool_name: None,
                    target_path: None,
                    file_action: None,
                    command_summary: None,
                    detail_redacted: None,
                    status: val
                        .get("status")
                        .and_then(Value::as_str)
                        .map(ToString::to_string),
                });
            }
            out
        }
        _ => {
            let status = val.get("status").and_then(Value::as_str).unwrap_or("ok");
            let has_exit = val.get("exit_code").is_some();
            if has_exit {
                let exit_code = val.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
                return vec![TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Antigravity,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase: if exit_code == 0 {
                        AgentPhase::RunningCommand
                    } else {
                        AgentPhase::Error
                    },
                    kind: TelemetryEventKind::CommandExec,
                    title: None,
                    model,
                    tool_name: Some("run_command".into()),
                    target_path: None,
                    file_action: None,
                    command_summary: Some(format!("command (exit {})", exit_code)),
                    detail_redacted: None,
                    status: Some(status.to_string()),
                }];
            }
            if let Some(m) = PATH_EXTRACT_RE.find(content) {
                let found = m.as_str().to_string();
                let ws = infer_workspace_from_file_path(&found)
                    .unwrap_or_else(|| default_workspace.to_string());
                let action = if content.contains("Created file") || content.contains("Wrote") {
                    FileAction::Write
                } else if content.contains("Made ") && content.contains("replacement") {
                    FileAction::Edit
                } else {
                    FileAction::Read
                };
                return vec![TelemetryEvent {
                    session_id: sid,
                    provider: ProviderKind::Antigravity,
                    workspace_path: ws,
                    timestamp_ms: ts,
                    phase: if action.is_mutating() {
                        AgentPhase::Editing
                    } else {
                        AgentPhase::Exploring
                    },
                    kind: TelemetryEventKind::FileTouch,
                    title: None,
                    model,
                    tool_name: Some(
                        if action.is_mutating() {
                            "edit_file"
                        } else {
                            "read_file"
                        }
                        .into(),
                    ),
                    target_path: Some(found),
                    file_action: Some(action),
                    command_summary: None,
                    detail_redacted: None,
                    status: Some(status.to_string()),
                }];
            }
            Vec::new()
        }
    }
}

/// Parse one JSONL line from GitHub Copilot CLI (`~/.copilot/session-state/<uuid>/events.jsonl`).
pub fn parse_copilot_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ts = parse_ts_ms(val.get("timestamp"), fallback_ts);
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let data = val.get("data").unwrap_or(&Value::Null);
    let sid = format!("copilot:{}", session_id);

    match ev_type {
        "session.start" => vec![TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Copilot,
            workspace_path: default_workspace.to_string(),
            timestamp_ms: ts,
            phase: AgentPhase::Thinking,
            kind: TelemetryEventKind::SessionStarted,
            title: Some(format!(
                "Copilot {}",
                &session_id[..session_id.len().min(8)]
            )),
            model: data
                .get("model")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: Some("ok".into()),
        }],
        "tool.execution_start" | "tool.execution_complete" => {
            let tool = data
                .get("toolName")
                .or_else(|| data.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let args = data
                .get("arguments")
                .or_else(|| data.get("input"))
                .unwrap_or(&Value::Null);
            let (phase, action) = infer_phase_from_tool(&tool);
            let target = extract_path_from_input(args);
            let cmd = extract_command_from_input(args);
            vec![TelemetryEvent {
                session_id: sid,
                provider: ProviderKind::Copilot,
                workspace_path: default_workspace.to_string(),
                timestamp_ms: ts,
                phase,
                kind: if target.is_some() {
                    TelemetryEventKind::FileTouch
                } else if cmd.is_some() {
                    TelemetryEventKind::CommandExec
                } else {
                    TelemetryEventKind::ToolCall
                },
                title: None,
                model: None,
                tool_name: Some(tool),
                target_path: target,
                file_action: action,
                command_summary: cmd,
                detail_redacted: None,
                status: Some("ok".into()),
            }]
        }
        "assistant.turn_start" => vec![TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Copilot,
            workspace_path: default_workspace.to_string(),
            timestamp_ms: ts,
            phase: AgentPhase::Thinking,
            kind: TelemetryEventKind::PhaseChanged,
            title: None,
            model: None,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: Some("running".into()),
        }],
        "assistant.turn_end" => vec![TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Copilot,
            workspace_path: default_workspace.to_string(),
            timestamp_ms: ts,
            phase: AgentPhase::Idle,
            kind: TelemetryEventKind::TurnCompleted,
            title: None,
            model: None,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: Some("completed".into()),
        }],
        _ => Vec::new(),
    }
}

/// Parse one JSONL line from Cursor (`~/.cursor/projects/<proj>/agent-transcripts/<id>/*.jsonl`).
pub fn parse_cursor_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ts = parse_ts_ms(val.get("timestamp"), fallback_ts);
    let sid = format!("cursor:{}", session_id);

    if val.get("type").and_then(Value::as_str) == Some("turn_ended") {
        return vec![TelemetryEvent {
            session_id: sid,
            provider: ProviderKind::Cursor,
            workspace_path: default_workspace.to_string(),
            timestamp_ms: ts,
            phase: AgentPhase::Idle,
            kind: TelemetryEventKind::TurnCompleted,
            title: None,
            model: None,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: val
                .get("status")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        }];
    }

    let role = val.get("role").and_then(Value::as_str).unwrap_or("");
    let mut out = Vec::new();
    if let Some(content) = val.pointer("/message/content").and_then(Value::as_array) {
        for block in content {
            let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
            if btype == "tool_use" {
                let tool = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let input = block.get("input").unwrap_or(&Value::Null);
                let (phase, action) = infer_phase_from_tool(&tool);
                let target = extract_path_from_input(input);
                let cmd = extract_command_from_input(input);
                out.push(TelemetryEvent {
                    session_id: sid.clone(),
                    provider: ProviderKind::Cursor,
                    workspace_path: default_workspace.to_string(),
                    timestamp_ms: ts,
                    phase,
                    kind: if target.is_some() {
                        TelemetryEventKind::FileTouch
                    } else if cmd.is_some() {
                        TelemetryEventKind::CommandExec
                    } else {
                        TelemetryEventKind::ToolCall
                    },
                    title: None,
                    model: None,
                    tool_name: Some(tool),
                    target_path: target,
                    file_action: action,
                    command_summary: cmd,
                    detail_redacted: None,
                    status: Some("ok".into()),
                });
            } else if btype == "text" && role == "user" {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    out.push(TelemetryEvent {
                        session_id: sid.clone(),
                        provider: ProviderKind::Cursor,
                        workspace_path: default_workspace.to_string(),
                        timestamp_ms: ts,
                        phase: AgentPhase::Thinking,
                        kind: TelemetryEventKind::SessionStarted,
                        title: Some(bounded_chars(&redact_secrets(t), 90)),
                        model: None,
                        tool_name: None,
                        target_path: None,
                        file_action: None,
                        command_summary: None,
                        detail_redacted: None,
                        status: Some("ok".into()),
                    });
                }
            }
        }
    }
    out
}

/// Infer a project root directory from an absolute file path (e.g. `E:\Proyectos\foo\src\a.rs` -> `E:\Proyectos\foo`).
pub fn infer_workspace_from_file_path(file_path: &str) -> Option<String> {
    let p = Path::new(file_path);
    let mut cur = p.parent();
    while let Some(dir) = cur {
        if dir.join(".git").exists()
            || dir.join("Cargo.toml").exists()
            || dir.join("package.json").exists()
        {
            return Some(dir.to_string_lossy().into_owned());
        }
        cur = dir.parent();
    }
    None
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}
