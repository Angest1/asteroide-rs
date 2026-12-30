//! Pure parsers: one trace line in, normalized events out. Tool output is never read (`D-011`):
//! a result only closes its call, using its id and whether it failed.

use asteroide_domain::radar::{
    infer_phase_from_tool, AgentPhase, FileAction, ProviderKind, SessionOrigin, TelemetryEvent,
    TelemetryEventKind, STATUS_BACKGROUND, STATUS_RUNNING,
};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::path::Path;

const COMMAND_CHARS: usize = 2000;
const TITLE_CHARS: usize = 120;

/// `cmd: "…"` inside the script that Codex passes to its `exec` tool.
static CODEX_CMD_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)"#)
        .expect("codex cmd regex")
});

static AGY_TASK_STARTED_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"background task with task id: \S*?/task-(\d+)").expect("agy task"));
static AGY_TASK_FINISHED_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"Task id "[^"]*/task-(\d+)" (\w+)"#).expect("agy task end"));

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn parse_ts_ms(val: Option<&Value>, fallback_ms: i64) -> i64 {
    let Some(v) = val else { return fallback_ms };
    if let Some(n) = v.as_i64() {
        return if n > 10_000_000_000 { n } else { n * 1000 };
    }
    v.as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(fallback_ms)
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn owned(v: &Value, key: &str) -> Option<String> {
    str_of(v, key).map(ToString::to_string)
}

/// Prompt or title as one redacted line.
pub fn clean_title(raw: &str) -> Option<String> {
    let flat = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return None;
    }
    let redacted = redact_secrets(&flat);
    if redacted.chars().count() <= TITLE_CHARS {
        return Some(redacted);
    }
    let mut cut: String = redacted.chars().take(TITLE_CHARS - 1).collect();
    cut.push('…');
    Some(cut)
}

pub fn clean_command(raw: &str) -> String {
    bounded_chars(&redact_secrets(raw.trim()), COMMAND_CHARS)
}

fn first_str(input: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|k| str_of(input, k))
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn extract_path(input: &Value) -> Option<String> {
    first_str(
        input,
        &[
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
            "targetFile",
            "relativeWorkspacePath",
            "targetDirectory",
        ],
    )
}

fn extract_command(input: &Value) -> Option<String> {
    first_str(input, &["command", "CommandLine", "cmd", "script"]).map(|c| clean_command(&c))
}

fn num(input: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|k| {
        let v = input.get(k)?;
        v.as_i64().or_else(|| v.as_str()?.trim().parse().ok())
    })
}

fn line_count(input: &Value, keys: &[&str]) -> Option<usize> {
    keys.iter()
        .find_map(|k| str_of(input, k))
        // Antigravity cuts long arguments: their real size is unknown.
        .filter(|s| !s.contains("<truncated "))
        .map(|s| if s.is_empty() { 0 } else { s.lines().count() })
}

/// What exactly a call does, without copying file contents: line range, pattern, or lines changed.
fn describe_input(input: &Value) -> Option<String> {
    let mut parts = Vec::new();
    let start = num(input, &["offset", "StartLine", "start_line", "startLine"]);
    let end = num(input, &["EndLine", "end_line", "endLine"]);
    let limit = num(input, &["limit"]);
    match (start, end, limit) {
        (Some(a), Some(b), _) => parts.push(format!("L{a}–{b}")),
        (Some(a), None, Some(n)) => parts.push(format!("L{a}–{}", a + n - 1)),
        (Some(a), None, None) => parts.push(format!("L{a}+")),
        _ => {}
    }
    if let Some(p) = first_str(input, &["pattern", "query", "Query", "regex"]) {
        parts.push(format!("“{}”", bounded_chars(&redact_secrets(&p), 200)));
    }
    let added = line_count(
        input,
        &["new_string", "newString", "Replacement", "new_str"],
    );
    let removed = line_count(input, &["old_string", "oldString", "Target", "old_str"]);
    if let (Some(a), Some(r)) = (added, removed) {
        parts.push(format!("+{a} −{r}"));
    } else if let Some(n) = line_count(input, &["content", "Content", "file_text"]) {
        parts.push(format!("+{n}"));
    }
    if let Some(edits) = input
        .get("edits")
        .or_else(|| input.get("Edits"))
        .and_then(Value::as_array)
    {
        parts.push(format!("×{}", edits.len()));
    }
    if let Some(d) = first_str(input, &["description", "toolSummary", "justification"]) {
        parts.push(bounded_chars(&redact_secrets(&d), 200));
    }
    if let Some(u) = first_str(input, &["url"]) {
        parts.push(bounded_chars(&redact_secrets(&u), 200));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Context shared by every event of a line.
struct Ctx<'a> {
    sid: String,
    provider: ProviderKind,
    ws: &'a str,
    ts: i64,
    model: Option<String>,
}

impl Ctx<'_> {
    fn event(&self, phase: AgentPhase, kind: TelemetryEventKind) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            self.sid.clone(),
            self.provider,
            self.ws,
            self.ts,
            phase,
            kind,
        );
        ev.model = self.model.clone();
        ev
    }

    fn started(&self, title: Option<String>) -> TelemetryEvent {
        let mut ev = self.event(AgentPhase::Thinking, TelemetryEventKind::SessionStarted);
        ev.title = title;
        ev
    }

    fn thinking(&self) -> TelemetryEvent {
        self.event(AgentPhase::Thinking, TelemetryEventKind::PhaseChanged)
    }

    fn turn_done(&self, status: &str) -> TelemetryEvent {
        let mut ev = self.event(AgentPhase::Idle, TelemetryEventKind::TurnCompleted);
        ev.status = Some(status.to_string());
        ev
    }

    fn call(&self, tool: &str, input: &Value, call_id: Option<String>) -> TelemetryEvent {
        let (phase, action) = infer_phase_from_tool(tool);
        let target = extract_path(input);
        let command = extract_command(input);
        let is_agent = matches!(tool, "Agent" | "Task" | "subagent" | "task");
        let kind = if command.is_some() {
            TelemetryEventKind::CommandExec
        } else if target.is_some() {
            TelemetryEventKind::FileTouch
        } else if is_agent {
            TelemetryEventKind::SubagentSpawn
        } else {
            TelemetryEventKind::ToolCall
        };
        let mut ev = self.event(
            if command.is_some() {
                AgentPhase::RunningCommand
            } else {
                phase
            },
            kind,
        );
        ev.tool_name = Some(tool.to_string());
        // A command that also carries a working directory is a command, not a file.
        if command.is_none() {
            ev.file_action = target.as_ref().and(action);
            ev.target_path = target;
        }
        ev.command_summary = command;
        ev.detail_redacted = describe_input(input);
        // Without an id nothing can close the call, so it is an instant event.
        ev.status = Some(
            if call_id.is_some() {
                STATUS_RUNNING
            } else {
                "ok"
            }
            .into(),
        );
        ev.call_id = call_id;
        ev
    }

    fn call_done(&self, call_id: &str, ok: bool) -> TelemetryEvent {
        let mut ev = self.event(AgentPhase::Thinking, TelemetryEventKind::ToolCompleted);
        ev.call_id = Some(call_id.to_string());
        ev.status = Some(if ok { "ok" } else { "error" }.into());
        ev.ended_at_ms = Some(self.ts);
        ev
    }
}

/// A tool call from a source that gives its name and arguments directly.
pub(crate) fn tool_call_event(
    session_id: &str,
    provider: ProviderKind,
    ts: i64,
    tool: &str,
    input: &Value,
    call_id: Option<String>,
) -> TelemetryEvent {
    Ctx {
        sid: session_id.to_string(),
        provider,
        ws: "",
        ts,
        model: None,
    }
    .call(tool, input, call_id)
}

/// One line of Claude Code (`~/.claude/projects/<proj>/<session>.jsonl` and its `subagents/`).
pub fn parse_claude_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ev_type = str_of(&val, "type").unwrap_or("");
    if !matches!(
        ev_type,
        "custom-title" | "assistant" | "user" | "queue-operation"
    ) {
        return Vec::new();
    }

    let root = format!("claude:{}", str_of(&val, "sessionId").unwrap_or(session_id));
    let subagent = (val.get("isSidechain").and_then(Value::as_bool) == Some(true))
        .then(|| str_of(&val, "agentId"))
        .flatten();
    let ctx = Ctx {
        sid: match subagent {
            Some(agent) => format!("{root}:{agent}"),
            None => root.clone(),
        },
        provider: ProviderKind::Claude,
        ws: str_of(&val, "cwd").unwrap_or(default_workspace),
        ts: parse_ts_ms(val.get("timestamp"), fallback_ts),
        model: val
            .pointer("/message/model")
            .and_then(Value::as_str)
            .filter(|m| *m != "<synthetic>")
            .map(ToString::to_string),
    };

    let mut out = Vec::new();
    match ev_type {
        // The notice of a finished background command is queued as soon as it ends.
        "queue-operation" => {
            let ended = str_of(&val, "content").map(claude_tasks_ended);
            out.extend(
                ended
                    .into_iter()
                    .flatten()
                    .map(|(call, ok)| ctx.call_done(&call, ok)),
            );
        }
        "custom-title" => {
            if let Some(title) = str_of(&val, "customTitle").and_then(clean_title) {
                let mut ev = ctx.started(Some(title));
                // Titles are rewritten at any moment and are not activity.
                ev.status = Some("title".into());
                out.push(ev);
            }
        }
        "assistant" => {
            for block in val
                .pointer("/message/content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                match str_of(block, "type").unwrap_or("") {
                    // A subagent that hands its report back has finished.
                    "tool_use" if str_of(block, "name") == Some("SubagentHandback") => {
                        out.push(ctx.turn_done("completed"));
                    }
                    "tool_use" => out.push(ctx.call(
                        str_of(block, "name").unwrap_or("tool"),
                        block.get("input").unwrap_or(&Value::Null),
                        owned(block, "id"),
                    )),
                    "thinking" | "text" => out.push(ctx.thinking()),
                    _ => {}
                }
            }
            // A usage limit also ends the turn, with a message that the tool itself writes.
            let failed = val.get("isApiErrorMessage").and_then(Value::as_bool) == Some(true);
            match val.pointer("/message/stop_reason").and_then(Value::as_str) {
                Some("stop_sequence") if failed => out.push(ctx.turn_done("error")),
                Some("end_turn" | "stop_sequence") => out.push(ctx.turn_done("completed")),
                _ => {}
            }
        }
        // Only these are new: `api-request-blob` lines repeat old messages, and an old answer read
        // again would end a command that still runs.
        "user" => match val.pointer("/message/content") {
            Some(Value::String(text)) => out.extend(claude_prompt(&ctx, &val, text)),
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    match str_of(block, "type").unwrap_or("") {
                        "tool_result" => {
                            if let Some(id) = str_of(block, "tool_use_id") {
                                let failed =
                                    block.get("is_error").and_then(Value::as_bool) == Some(true);
                                let mut done = ctx.call_done(id, !failed);
                                if val.pointer("/toolUseResult/backgroundTaskId").is_some()
                                    || claude_went_to_background(block)
                                {
                                    done.status = Some(STATUS_BACKGROUND.into());
                                    done.ended_at_ms = None;
                                }
                                out.push(done);
                            }
                        }
                        "text" => {
                            if let Some(text) = str_of(block, "text") {
                                out.extend(claude_prompt(&ctx, &val, text));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        },
        _ => {}
    }

    if subagent.is_some() {
        for ev in &mut out {
            ev.parent_session_id = Some(root.clone());
            ev.origin = Some(SessionOrigin::Subagent);
        }
    }
    out
}

/// Traces of subagents only say in the text of the answer that the command goes on. After a time
/// limit, the notice comes behind what the command had printed: only the last lines are looked at.
fn claude_went_to_background(result: &Value) -> bool {
    let content = result.get("content").unwrap_or(&Value::Null);
    let text = content
        .as_str()
        .or_else(|| content.pointer("/0/text").and_then(Value::as_str))
        .unwrap_or("");
    let moved =
        |line: &str| line.starts_with("Command ") && line.contains(" moved to the background (ID:");
    let first = text.lines().next().unwrap_or("");
    first.starts_with("Command running in background with ID:")
        || moved(first)
        || text.lines().rev().take(4).any(moved)
}

/// Calls and results of the `<task-notification>` blocks that start a text.
fn claude_tasks_ended(text: &str) -> Vec<(String, bool)> {
    if !text.trim_start().starts_with("<task-notification>") {
        return Vec::new();
    }
    text.split("<task-notification>")
        .filter_map(claude_task_ended)
        .collect()
}

fn claude_task_ended(text: &str) -> Option<(String, bool)> {
    let tag = |name: &str| {
        let (_, rest) = text.split_once(&format!("<{name}>"))?;
        Some(rest.split_once("</")?.0.trim())
    };
    // Without a final status it is only news from a command that goes on.
    let status = tag("status")?;
    Some((tag("tool-use-id")?.to_string(), status == "completed"))
}

/// Background commands of a Claude trace that have not ended, for a radar that starts later.
pub fn claude_open_background(trace: &str) -> Vec<String> {
    let mut open: Vec<String> = Vec::new();
    for line in trace.lines().filter(|l| {
        [
            "backgroundTaskId",
            "in background with ID:",
            "to the background (ID:",
            "<task-notification>",
        ]
        .iter()
        .any(|mark| l.contains(mark))
    }) {
        for ev in parse_claude_line(line, "", "", 0) {
            let Some(call) = ev.call_id else { continue };
            open.retain(|c| *c != call);
            if ev.status.as_deref() == Some(STATUS_BACKGROUND) {
                open.push(call);
            }
        }
    }
    open
}

fn claude_prompt(ctx: &Ctx, line: &Value, text: &str) -> Vec<TelemetryEvent> {
    let flag = |name: &str| line.get(name).and_then(Value::as_bool) == Some(true);
    // A subagent gets the notice inside a longer note that the tool itself wrote.
    let notice = match text.find("<task-notification>") {
        Some(at) if flag("isMeta") => &text[at..],
        _ => text,
    };
    let ended = claude_tasks_ended(notice);
    if !ended.is_empty() {
        return ended
            .iter()
            .map(|(call, ok)| ctx.call_done(call, *ok))
            .collect();
    }
    if text.starts_with("[Request interrupted") {
        return vec![ctx.turn_done("interrupted")];
    }
    // Neither notes of the tool nor the summary of an earlier conversation are requests.
    if flag("isMeta") || flag("isCompactSummary") || text.trim_start().starts_with('<') {
        return Vec::new();
    }
    vec![ctx.started(clean_title(text))]
}

/// Commands inside the script of Codex's `exec` tool.
fn codex_script_commands(script: &str) -> Vec<String> {
    CODEX_CMD_RE
        .captures_iter(script)
        .map(|c| {
            let raw = &c[1];
            let text = serde_json::from_str::<String>(raw)
                .unwrap_or_else(|_| raw[1..raw.len() - 1].to_string());
            clean_command(&text)
        })
        .filter(|c| !c.is_empty())
        .take(8)
        .collect()
}

/// What the earlier lines of a Codex trace say about the next ones.
#[derive(Debug, Default)]
pub struct CodexState {
    /// Command read in a script -> its call, when it is the only one of that call.
    shown: std::collections::HashMap<String, Option<String>>,
    /// The turn ended: a command that ends later does not start it again.
    resting: bool,
}

/// One line of Codex (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
pub fn parse_codex_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
    state: &mut CodexState,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let payload = val.get("payload").unwrap_or(&Value::Null);
    let ptype = str_of(payload, "type").unwrap_or("");
    let ctx = Ctx {
        sid: format!("codex:{session_id}"),
        provider: ProviderKind::Codex,
        ws: str_of(payload, "cwd").unwrap_or(default_workspace),
        ts: parse_ts_ms(val.get("timestamp"), fallback_ts),
        model: owned(payload, "model"),
    };

    match ptype {
        "task_started" | "user_message" => state.resting = false,
        "turn_complete" | "task_complete" | "turn_aborted" => state.resting = true,
        _ => {}
    }
    match (str_of(&val, "type").unwrap_or(""), ptype) {
        ("session_meta", _) => {
            let mut ev = ctx.started(None);
            ev.origin = str_of(payload, "originator").map(|o| {
                if o.contains("exec") || o.contains("cli") {
                    SessionOrigin::Cli
                } else {
                    SessionOrigin::App
                }
            });
            // Its own reviewers say it only in `source`.
            if str_of(payload, "thread_source") == Some("subagent")
                || payload.pointer("/source/subagent").is_some()
            {
                ev.origin = Some(SessionOrigin::Subagent);
            }
            // The id of the thread: `link_codex_parent` turns it into the session of its log.
            ev.parent_session_id =
                str_of(payload, "parent_thread_id").map(|id| format!("codex:{id}"));
            vec![ev]
        }
        ("turn_context", _) | ("event_msg", "task_started") | ("response_item", "reasoning") => {
            vec![ctx.thinking()]
        }
        ("response_item", "function_call" | "custom_tool_call") => {
            let tool = str_of(payload, "name").unwrap_or("tool");
            let call_id = owned(payload, "call_id");
            let raw = str_of(payload, "arguments").or_else(|| str_of(payload, "input"));
            let args = raw
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .or_else(|| payload.get("input").filter(|v| v.is_object()).cloned())
                .unwrap_or(Value::Null);
            let commands = raw
                .filter(|_| !args.is_object())
                .map(codex_script_commands)
                .unwrap_or_default();
            if commands.is_empty() {
                return vec![ctx.call(tool, &args, call_id)];
            }
            let only = call_id.clone().filter(|_| commands.len() == 1);
            for cmd in &commands {
                state.shown.insert(cmd.clone(), only.clone());
            }
            commands
                .into_iter()
                .map(|cmd| {
                    let mut ev = ctx.call(tool, &Value::Null, call_id.clone());
                    ev.kind = TelemetryEventKind::CommandExec;
                    ev.phase = AgentPhase::RunningCommand;
                    ev.command_summary = Some(cmd);
                    ev
                })
                .collect()
        }
        ("response_item", "function_call_output" | "custom_tool_call_output") => {
            str_of(payload, "call_id")
                .map(|id| vec![ctx.call_done(id, true)])
                .unwrap_or_default()
        }
        ("event_msg", "user_message") => {
            vec![ctx.started(str_of(payload, "message").and_then(clean_title))]
        }
        ("event_msg", "item_completed") => codex_item(&ctx, payload, state),
        ("event_msg", "exec_command_begin") => {
            let command = match payload.get("command") {
                Some(Value::Array(parts)) => parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
                Some(Value::String(s)) => s.clone(),
                _ => return Vec::new(),
            };
            let input = serde_json::json!({ "command": command });
            vec![ctx.call("exec_command", &input, owned(payload, "call_id"))]
        }
        ("event_msg", "exec_command_end") => str_of(payload, "call_id")
            .map(|id| {
                let ok = payload
                    .get("exit_code")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    == 0;
                vec![ctx.call_done(id, ok)]
            })
            .unwrap_or_default(),
        ("event_msg", "patch_apply_begin") => codex_changes(&ctx, payload.get("changes")),
        ("event_msg", "turn_complete" | "task_complete") => vec![ctx.turn_done("completed")],
        ("event_msg", "turn_aborted") => vec![ctx.turn_done("interrupted")],
        _ => Vec::new(),
    }
}

/// The script of `exec` rarely holds its commands as text: the finished item is the one that has the
/// real command, with its result and its times. Its output is never read (`D-011`).
fn codex_item(ctx: &Ctx, payload: &Value, state: &mut CodexState) -> Vec<TelemetryEvent> {
    let Some(item) = payload.get("item") else {
        return Vec::new();
    };
    let ok = str_of(item, "status") != Some("failed");
    let finished = |tool: &str, input: &Value| {
        let mut ev = ctx.call(tool, input, owned(item, "id"));
        let time = |key: &str| payload.get(key).and_then(Value::as_i64);
        ev.timestamp_ms = time("started_at_ms").unwrap_or(ctx.ts);
        ev.ended_at_ms = Some(time("completed_at_ms").unwrap_or(ctx.ts));
        ev.status = Some(if ok { "ok" } else { "error" }.into());
        if state.resting {
            ev.phase = AgentPhase::Idle;
        }
        vec![ev]
    };
    match str_of(item, "type").unwrap_or("") {
        "CommandExecution" => {
            let Some(command) = codex_command(item.get("command")) else {
                return Vec::new();
            };
            // Already on screen since its script was read: only a failure is news.
            if let Some(call) = state.shown.remove(&clean_command(&command)) {
                return call
                    .filter(|_| !ok)
                    .map(|id| vec![ctx.call_done(&id, false)])
                    .unwrap_or_default();
            }
            finished("exec_command", &serde_json::json!({ "command": command }))
        }
        "McpToolCall" => {
            let part = |key: &str| str_of(item, key).unwrap_or("tool");
            let tool = format!("mcp__{}__{}", part("server"), part("tool"));
            finished(&tool, item.get("arguments").unwrap_or(&Value::Null))
        }
        "ImageView" => finished("view_image", item),
        "Extension" => {
            let tool = str_of(item, "kind").unwrap_or("tool").replace('.', "_");
            let query = str_of(item, "query").unwrap_or("");
            finished(&tool, &serde_json::json!({ "query": query }))
        }
        "FileChange" => codex_changes(ctx, item.get("changes")),
        "UserMessage" => {
            let text = item.pointer("/content/0/text").and_then(Value::as_str);
            vec![ctx.started(text.filter(|t| !t.starts_with('<')).and_then(clean_title))]
        }
        _ => Vec::new(),
    }
}

/// `["powershell.exe", "-Command", "<command>"]` -> `<command>`.
fn codex_command(command: Option<&Value>) -> Option<String> {
    let parts: Vec<&str> = match command? {
        Value::String(s) => vec![s],
        Value::Array(parts) => parts.iter().filter_map(Value::as_str).collect(),
        _ => return None,
    };
    let is_shell = parts.first().is_some_and(|p| {
        let name = p
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(p)
            .to_ascii_lowercase();
        let name = name.strip_suffix(".exe").unwrap_or(&name);
        matches!(name, "powershell" | "pwsh" | "cmd" | "bash" | "sh" | "zsh")
    });
    let text = if is_shell && parts.len() > 2 {
        parts.last()?.to_string()
    } else {
        parts.join(" ")
    };
    (!text.trim().is_empty()).then_some(text)
}

fn codex_changes(ctx: &Ctx, changes: Option<&Value>) -> Vec<TelemetryEvent> {
    changes
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .take(32)
        .map(|(path, change)| {
            let mut ev = ctx.event(AgentPhase::Editing, TelemetryEventKind::FileTouch);
            ev.tool_name = Some("apply_patch".into());
            ev.target_path = Some(path.clone());
            ev.file_action = Some(match str_of(change, "type") {
                Some("add") => FileAction::Write,
                Some("delete") => FileAction::Delete,
                _ => FileAction::Edit,
            });
            ev.status = Some("ok".into());
            ev
        })
        .collect()
}

/// Antigravity writes every argument as JSON inside a string: `"\"E:\\\\a.rs\""`.
pub(crate) fn decode_antigravity_args(args: &Value) -> Value {
    let Some(map) = args.as_object() else {
        return Value::Null;
    };
    Value::Object(
        map.iter()
            .map(|(k, v)| {
                let decoded = v
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .unwrap_or_else(|| v.clone());
                (k.clone(), decoded)
            })
            .collect(),
    )
}

/// Antigravity results carry no call id: they arrive in the same order as the calls.
#[derive(Debug, Default)]
pub struct AntigravityState {
    pending: std::collections::VecDeque<String>,
    /// Step of a background task -> call that started it.
    background: std::collections::HashMap<String, String>,
}

/// One line of Antigravity (`brain/<conv>/.system_generated/logs/transcript.jsonl`), app or `agy` CLI.
pub fn parse_antigravity_line(
    line: &str,
    conv_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
    state: &mut AntigravityState,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let content = str_of(&val, "content").unwrap_or("");
    let ctx = Ctx {
        sid: format!("antigravity:{conv_id}"),
        provider: ProviderKind::Antigravity,
        ws: default_workspace,
        ts: parse_ts_ms(val.get("created_at"), fallback_ts),
        model: owned(&val, "model"),
    };
    let step = val.get("step_index").and_then(Value::as_i64).unwrap_or(-1);

    match str_of(&val, "type").unwrap_or("") {
        "USER_INPUT" => {
            state.pending.clear();
            vec![ctx.started(clean_title(strip_user_request_tag(content)))]
        }
        "PLANNER_RESPONSE" => {
            let calls = val.get("tool_calls").and_then(Value::as_array);
            let mut out = Vec::new();
            for (i, call) in calls.into_iter().flatten().enumerate() {
                let args = call
                    .get("args")
                    .or_else(|| call.get("arguments"))
                    .map(decode_antigravity_args)
                    .unwrap_or(Value::Null);
                let call_id = format!("step-{step}-{i}");
                state.pending.push_back(call_id.clone());
                let mut ev = ctx.call(str_of(call, "name").unwrap_or("tool"), &args, Some(call_id));
                if let Some(ws) = ev
                    .target_path
                    .as_deref()
                    .and_then(infer_workspace_from_file_path)
                {
                    ev.workspace_path = ws;
                }
                out.push(ev);
            }
            if out.is_empty() {
                // Text without calls ends the turn, unless a background task will wake the agent up.
                out.push(if state.background.is_empty() && !content.is_empty() {
                    ctx.turn_done("completed")
                } else {
                    ctx.thinking()
                });
            }
            out
        }
        "SYSTEM_MESSAGE" => AGY_TASK_FINISHED_RE
            .captures_iter(content)
            .filter_map(|c| {
                let call = state.background.remove(&c[1])?;
                Some(ctx.call_done(&call, !c[2].starts_with("fail")))
            })
            .collect(),
        _ => {
            let Some(call_id) = state.pending.pop_front() else {
                return Vec::new();
            };
            let status = str_of(&val, "status").unwrap_or("DONE");
            if status == "RUNNING" {
                let task = AGY_TASK_STARTED_RE
                    .captures(content)
                    .map(|c| c[1].to_string())
                    .unwrap_or_else(|| step.to_string());
                state.background.insert(task, call_id);
                return Vec::new();
            }
            let exit = val.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
            vec![ctx.call_done(&call_id, status != "ERROR" && exit == 0)]
        }
    }
}

fn strip_user_request_tag(content: &str) -> &str {
    let t = content.trim_start();
    let t = t.strip_prefix("<USER_REQUEST>").unwrap_or(t);
    t.split("</USER_REQUEST>").next().unwrap_or(t)
}

/// Copilot ends a "turn" after each answer of the model: only one that asks for no tool is the end.
#[derive(Debug, Default)]
pub struct CopilotState {
    goes_on: bool,
}

/// One line of GitHub Copilot (`~/.copilot/session-state/<uuid>/events.jsonl`).
pub fn parse_copilot_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
    state: &mut CopilotState,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let data = val.get("data").unwrap_or(&Value::Null);
    let ctx = Ctx {
        sid: format!("copilot:{session_id}"),
        provider: ProviderKind::Copilot,
        ws: default_workspace,
        ts: parse_ts_ms(val.get("timestamp"), fallback_ts),
        model: owned(data, "model"),
    };

    match str_of(&val, "type").unwrap_or("") {
        "session.start" => vec![ctx.started(None)],
        "user.message" => vec![ctx.started(str_of(data, "content").and_then(clean_title))],
        "tool.execution_start" => {
            let tool = str_of(data, "toolName")
                .or_else(|| str_of(data, "name"))
                .unwrap_or("tool");
            let args = data
                .get("arguments")
                .or_else(|| data.get("input"))
                .unwrap_or(&Value::Null);
            vec![ctx.call(tool, args, owned(data, "toolCallId"))]
        }
        "tool.execution_complete" => str_of(data, "toolCallId")
            .map(|id| {
                let ok = data.get("success").and_then(Value::as_bool) != Some(false);
                vec![ctx.call_done(id, ok)]
            })
            .unwrap_or_default(),
        "assistant.turn_start" => vec![ctx.thinking()],
        "assistant.message" => {
            // The messages of a subagent say nothing about the turn of its agent.
            if str_of(data, "parentToolCallId").is_none() {
                state.goes_on = data
                    .get("toolRequests")
                    .and_then(Value::as_array)
                    .is_some_and(|calls| !calls.is_empty());
            }
            Vec::new()
        }
        "assistant.turn_end" if state.goes_on => Vec::new(),
        "assistant.turn_end" => vec![ctx.turn_done("completed")],
        "abort" => {
            state.goes_on = false;
            vec![ctx.turn_done("interrupted")]
        }
        "session.shutdown" => vec![ctx.turn_done("closed")],
        _ => Vec::new(),
    }
}

/// One line of Cursor (`~/.cursor/projects/<proj>/agent-transcripts/<id>/*.jsonl`).
/// Cursor writes neither call ids nor results, so its calls are instant events.
pub fn parse_cursor_line(
    line: &str,
    session_id: &str,
    default_workspace: &str,
    fallback_ts: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let ctx = Ctx {
        sid: format!("cursor:{session_id}"),
        provider: ProviderKind::Cursor,
        ws: default_workspace,
        ts: parse_ts_ms(val.get("timestamp"), fallback_ts),
        model: None,
    };
    if str_of(&val, "type") == Some("turn_ended") {
        return vec![ctx.turn_done(str_of(&val, "status").unwrap_or("completed"))];
    }
    let is_user = str_of(&val, "role") == Some("user");
    val.pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|block| match str_of(block, "type")? {
            "tool_use" => Some(ctx.call(
                str_of(block, "name").unwrap_or("tool"),
                block.get("input").unwrap_or(&Value::Null),
                None,
            )),
            "text" if is_user => {
                let text = str_of(block, "text")?;
                let text = text.trim().strip_prefix("<user_query>").unwrap_or(text);
                let text = text.split("</user_query>").next().unwrap_or(text);
                Some(ctx.started(clean_title(text)))
            }
            _ => None,
        })
        .collect()
}

/// One tool part of OpenCode (`session_part.data`): the row is updated in place while it runs.
pub fn parse_opencode_part(
    data: &str,
    call_id: Option<&str>,
    session_id: &str,
    workspace: &str,
    updated_ms: i64,
) -> Vec<TelemetryEvent> {
    let Ok(val) = serde_json::from_str::<Value>(data) else {
        return Vec::new();
    };
    let state = val.get("state").unwrap_or(&Value::Null);
    // Two layouts coexist: `time.ran/completed` in the part, or `state.time.start/end`.
    let time = |keys: [&str; 2]| {
        val.pointer(&format!("/time/{}", keys[0]))
            .or_else(|| state.pointer(&format!("/time/{}", keys[1])))
            .and_then(Value::as_i64)
    };
    let mut ctx = Ctx {
        sid: format!("opencode:{session_id}"),
        provider: ProviderKind::Opencode,
        ws: workspace,
        ts: time(["ran", "start"]).unwrap_or(updated_ms),
        model: None,
    };
    match str_of(&val, "type") {
        Some("tool") => {}
        Some("reasoning" | "step-start" | "text") => {
            ctx.ts = updated_ms;
            return vec![ctx.thinking()];
        }
        _ => return Vec::new(),
    }
    let Some(call_id) = owned(&val, "callID")
        .or_else(|| owned(&val, "id"))
        .or_else(|| call_id.map(ToString::to_string))
    else {
        return Vec::new();
    };
    let tool = str_of(&val, "name")
        .or_else(|| str_of(&val, "tool"))
        .unwrap_or("tool");
    let input = state.get("input").unwrap_or(&Value::Null);
    let mut out = vec![ctx.call(tool, input, Some(call_id.clone()))];
    if let Some(status @ ("completed" | "error")) = str_of(state, "status") {
        let exit = state.pointer("/metadata/exit").and_then(Value::as_i64);
        ctx.ts = time(["completed", "end"]).unwrap_or(updated_ms);
        out.push(ctx.call_done(&call_id, status == "completed" && exit.unwrap_or(0) == 0));
    }
    out
}

/// Infer a project root from an absolute file path (`E:\foo\src\a.rs` -> `E:\foo`).
pub fn infer_workspace_from_file_path(file_path: &str) -> Option<String> {
    let mut cur = Path::new(file_path).parent();
    let mut manifest_root = None;
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        if manifest_root.is_none()
            && (dir.join("Cargo.toml").exists() || dir.join("package.json").exists())
        {
            manifest_root = Some(dir.to_string_lossy().into_owned());
        }
        cur = dir.parent();
    }
    manifest_root
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_call_is_running_until_its_result_and_keeps_no_output() {
        let call = parse_claude_line(
            r#"{"type":"assistant","sessionId":"s","cwd":"E:/d","timestamp":"2026-12-25T10:00:00Z","message":{"model":"opus","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"cargo test","description":"Run tests"}},{"type":"tool_use","id":"t2","name":"Read","input":{"file_path":"E:/d/a.rs","offset":10,"limit":20}},{"type":"tool_use","id":"t3","name":"Edit","input":{"file_path":"E:/d/a.rs","old_string":"private\nx","new_string":"y"}}]}}"#,
            "s",
            "",
            0,
        );
        assert!(call.iter().all(TelemetryEvent::is_running));
        assert_eq!(call[0].command_summary.as_deref(), Some("cargo test"));
        assert_eq!(call[0].detail_redacted.as_deref(), Some("Run tests"));
        assert_eq!(call[1].detail_redacted.as_deref(), Some("L10–29"));
        assert_eq!(call[2].detail_redacted.as_deref(), Some("+1 −2"));

        let done = parse_claude_line(
            r#"{"type":"user","sessionId":"s","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"SECRET OUTPUT"}]}}"#,
            "s",
            "",
            7,
        );
        assert_eq!(done[0].kind, TelemetryEventKind::ToolCompleted);
        assert_eq!(done[0].call_id.as_deref(), Some("t1"));
        assert_eq!(done[0].status.as_deref(), Some("error"));
        assert!(!format!("{done:?}").contains("SECRET OUTPUT"));
    }

    #[test]
    fn claude_subagent_is_its_own_session_under_its_parent() {
        let ev = parse_claude_line(
            r#"{"type":"assistant","isSidechain":true,"agentId":"a1","sessionId":"s","message":{"content":[{"type":"text","text":"hi"}]}}"#,
            "agent-a1",
            "",
            0,
        );
        assert_eq!(ev[0].session_id, "claude:s:a1");
        assert_eq!(ev[0].parent_session_id.as_deref(), Some("claude:s"));
        assert_eq!(ev[0].origin, Some(SessionOrigin::Subagent));
    }

    #[test]
    fn codex_shows_the_commands_inside_its_script() {
        let ev = parse_codex_line(
            r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c1","input":"text(await tools.exec_command({cmd:\"git status\"})); text(await tools.exec_command({cmd:'rg foo'}))"}}"#,
            "r",
            "",
            0,
            &mut CodexState::default(),
        );
        let commands: Vec<_> = ev
            .iter()
            .map(|e| e.command_summary.as_deref().unwrap())
            .collect();
        assert_eq!(commands, ["git status", "rg foo"]);
        assert!(ev.iter().all(TelemetryEvent::is_running));
        let done = parse_codex_line(
            r#"{"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":"x"}}"#,
            "r",
            "",
            0,
            &mut CodexState::default(),
        );
        assert_eq!(done[0].call_id.as_deref(), Some("c1"));
    }

    #[test]
    fn codex_items_tell_the_real_command_and_its_result() {
        let mut st = CodexState::default();
        let mut feed = |payload: Value| {
            let kind = if payload["type"] == "custom_tool_call" {
                "response_item"
            } else {
                "event_msg"
            };
            let line = serde_json::json!({ "type": kind, "payload": payload }).to_string();
            parse_codex_line(&line, "r", "", 9, &mut st)
        };
        let item = |id: &str, command: &str, status: &str| {
            serde_json::json!({ "type": "item_completed", "started_at_ms": 5, "completed_at_ms": 8,
                "item": { "type": "CommandExecution", "id": id, "status": status,
                    "command": ["C:\\\\pwsh.exe", "-Command", command], "aggregated_output": "SALIDA" } })
        };
        // The script hides its command in a variable.
        let script = |id: &str, input: &str| serde_json::json!({ "type": "custom_tool_call", "name": "exec", "call_id": id, "input": input });
        assert_eq!(
            feed(script("c1", "tools.exec_command({cmd})"))[0].command_summary,
            None
        );
        let ev = feed(item("i1", "cargo test", "failed")).remove(0);
        assert_eq!(ev.command_summary.as_deref(), Some("cargo test"));
        assert_eq!((ev.timestamp_ms, ev.ended_at_ms), (5, Some(8)));
        assert_eq!(
            (ev.status.as_deref(), ev.phase),
            (Some("error"), AgentPhase::RunningCommand)
        );
        assert!(!format!("{ev:?}").contains("SALIDA"));

        // One that the script does show is not repeated: only its failure is news.
        feed(script("c2", "tools.exec_command({cmd:\"git status\"})"));
        assert!(feed(item("i2", "git status", "completed")).is_empty());
        feed(script("c3", "tools.exec_command({cmd:\"git push\"})"));
        let failed = feed(item("i3", "git push", "failed")).remove(0);
        assert_eq!(
            (failed.call_id.as_deref(), failed.status.as_deref()),
            (Some("c3"), Some("error"))
        );

        // What ends after the turn does not wake the agent up.
        feed(serde_json::json!({ "type": "task_complete" }));
        assert_eq!(
            feed(item("i4", "npm run dev", "completed"))[0].phase,
            AgentPhase::Idle
        );
    }

    #[test]
    fn copilot_ends_its_turn_only_without_more_tools() {
        let mut st = CopilotState::default();
        let mut feed = |kind: &str, data: Value| {
            let line = serde_json::json!({ "type": kind, "data": data }).to_string();
            parse_copilot_line(&line, "c", "", 0, &mut st)
        };
        feed(
            "assistant.message",
            serde_json::json!({ "toolRequests": [{ "name": "view" }] }),
        );
        feed(
            "assistant.message",
            serde_json::json!({ "toolRequests": [], "parentToolCallId": "t" }),
        );
        assert!(feed("assistant.turn_end", Value::Null).is_empty());
        feed(
            "assistant.message",
            serde_json::json!({ "content": "Hecho", "toolRequests": [] }),
        );
        let end = feed("assistant.turn_end", Value::Null);
        assert_eq!(end[0].kind, TelemetryEventKind::TurnCompleted);
        let abort = feed("abort", serde_json::json!({ "reason": "user_initiated" }));
        assert_eq!(abort[0].status.as_deref(), Some("interrupted"));
    }

    #[test]
    fn a_claude_turn_stopped_by_a_limit_has_ended() {
        let line = |error: bool, stop: &str| {
            let line = serde_json::json!({ "type": "assistant", "sessionId": "s", "isApiErrorMessage": error,
                "message": { "stop_reason": stop, "content": [{ "type": "text", "text": "x" }] } });
            let last = parse_claude_line(&line.to_string(), "s", "", 0)
                .pop()
                .unwrap();
            (last.kind, last.status)
        };
        let done = TelemetryEventKind::TurnCompleted;
        assert_eq!(line(true, "stop_sequence"), (done, Some("error".into())));
        assert_eq!(line(false, "end_turn"), (done, Some("completed".into())));
        // It tries again by itself.
        assert_eq!(line(true, "tool_use").0, TelemetryEventKind::PhaseChanged);
    }

    #[test]
    fn antigravity_results_close_calls_in_order_and_background_tasks_stay_open() {
        let mut st = AntigravityState::default();
        let mut feed = |line: &str| parse_antigravity_line(line, "c", "w", 0, &mut st);
        let calls = feed(
            r#"{"type":"PLANNER_RESPONSE","step_index":4,"tool_calls":[{"name":"read_file","args":{"Path":"\"Z:/none/a.rs\"","StartLine":"3","EndLine":"9"}},{"name":"run_command","args":{"CommandLine":"\"cargo build\""}}]}"#,
        );
        assert_eq!(calls[0].target_path.as_deref(), Some("Z:/none/a.rs"));
        assert_eq!(calls[0].detail_redacted.as_deref(), Some("L3–9"));
        assert_eq!(calls[1].command_summary.as_deref(), Some("cargo build"));

        let read = feed(r#"{"type":"GENERIC","step_index":5,"status":"DONE"}"#);
        assert_eq!(read[0].call_id.as_deref(), Some("step-4-0"));
        assert!(feed(r#"{"type":"GENERIC","step_index":6,"status":"RUNNING"}"#).is_empty());
        // Text while a task runs in the background does not end the turn.
        let wait = feed(r#"{"type":"PLANNER_RESPONSE","step_index":7,"content":"waiting"}"#);
        assert_eq!(wait[0].kind, TelemetryEventKind::PhaseChanged);
        let end = feed(
            r#"{"type":"SYSTEM_MESSAGE","step_index":8,"content":"Task id \"c/task-6\" finished with result"}"#,
        );
        assert_eq!(end[0].call_id.as_deref(), Some("step-4-1"));
        let done = feed(r#"{"type":"PLANNER_RESPONSE","step_index":9,"content":"ready"}"#);
        assert_eq!(done[0].kind, TelemetryEventKind::TurnCompleted);
    }

    #[test]
    fn a_repeated_copy_of_the_conversation_is_not_news() {
        let line = |kind: &str| {
            format!(
                r#"{{"type":"{kind}","sessionId":"s","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":"[Result not shown]"}},{{"type":"text","text":"Hola"}}]}}}}"#
            )
        };
        assert!(parse_claude_line(&line("api-request-blob"), "s", "", 1).is_empty());
        assert_eq!(parse_claude_line(&line("user"), "s", "", 1).len(), 2);
    }

    #[test]
    fn a_subagent_tells_its_background_commands_only_in_the_text() {
        let line = |kind: &str, meta: bool, content: &str| {
            format!(
                r#"{{"type":"{kind}","isSidechain":true,"agentId":"a1","sessionId":"s","isMeta":{meta},"message":{{"content":{content}}}}}"#
            )
        };
        let parse = |l: &str| parse_claude_line(l, "s", "E:/d", 1);
        for said in [
            "Command running in background with ID: b1. Output is being written to: x",
            "Command did not complete within its 120s timeout and was moved to the background (ID: b1). x",
            "Command was moved to the background (ID: b1) after running for 180s. x",
            "test a ok\\ntest b ok\\n\\nCommand did not complete within its 178s timeout and was moved to the background (ID: b1). x\\nmore",
        ] {
            let l = line("user", false, &format!(r#"[{{"type":"tool_result","tool_use_id":"t1","content":"{said}"}}]"#));
            let ev = parse(&l);
            assert_eq!(ev[0].status.as_deref(), Some(STATUS_BACKGROUND), "{said}");
            assert_eq!(ev[0].session_id, "claude:s:a1");
            assert_eq!(claude_open_background(&l), ["t1"]);
        }
        let plain = parse(&line(
            "user",
            false,
            r#"[{"type":"tool_result","tool_use_id":"t1","content":"ok, moved to the background (ID: b1)"}]"#,
        ));
        assert_eq!(plain[0].status.as_deref(), Some("ok"));

        let note = "Note of the tool <task-notification><tool-use-id>t1</tool-use-id><status>completed</status></task-notification> <task-notification><tool-use-id>t2</tool-use-id><status>failed</status></task-notification>";
        let ended = parse(&line("user", true, &format!(r#""{note}""#)));
        let calls: Vec<_> = ended
            .iter()
            .map(|e| (e.call_id.as_deref(), e.status.as_deref()))
            .collect();
        assert_eq!(
            calls,
            [(Some("t1"), Some("ok")), (Some("t2"), Some("error"))]
        );
        // The same words written by a person are a request.
        assert_eq!(
            parse(&line("user", false, &format!(r#""{note}""#)))[0].kind,
            TelemetryEventKind::SessionStarted
        );

        let end = parse(&line(
            "assistant",
            false,
            r#"[{"type":"tool_use","id":"t3","name":"SubagentHandback","input":{"message":"done"}}]"#,
        ));
        assert_eq!(end[0].kind, TelemetryEventKind::TurnCompleted);
    }

    #[test]
    fn the_summary_of_a_long_conversation_is_not_its_title() {
        let line = |extra: &str| {
            format!(
                r#"{{"type":"user","sessionId":"s"{extra},"message":{{"content":"This session is being continued"}}}}"#
            )
        };
        assert_eq!(parse_claude_line(&line(""), "s", "", 0).len(), 1);
        assert!(parse_claude_line(&line(r#","isCompactSummary":true"#), "s", "", 0).is_empty());
    }

    #[test]
    fn claude_background_commands_stay_open_until_the_notice() {
        let result = |id: &str| {
            format!(
                r#"{{"type":"user","sessionId":"s","timestamp":"2026-12-25T06:36:04Z","toolUseResult":{{"backgroundTaskId":"b"}},"message":{{"content":[{{"type":"tool_result","tool_use_id":"{id}","content":"x"}}]}}}}"#
            )
        };
        let started = &parse_claude_line(&result("t1"), "s", "", 0)[0];
        assert_eq!(started.status.as_deref(), Some("background"));
        assert_eq!(started.ended_at_ms, None);

        let notice = r#"{"type":"queue-operation","operation":"enqueue","sessionId":"s","timestamp":"2026-12-25T06:40:00Z","content":"<task-notification>\n<task-id>b</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>failed</status>\n</task-notification>"}"#;
        let ended = &parse_claude_line(notice, "s", "", 0)[0];
        assert_eq!(ended.call_id.as_deref(), Some("t1"));
        assert_eq!(ended.status.as_deref(), Some("error"));

        let trace = [result("t1"), result("t2"), notice.to_string()].join("\n");
        assert_eq!(claude_open_background(&trace), ["t2"]);
    }

    #[test]
    fn a_cut_argument_gives_no_line_count() {
        let whole = serde_json::json!({ "Content": "a\nb" });
        let cut = serde_json::json!({ "Content": "a\nb\n<truncated 900 bytes>" });
        assert_eq!(line_count(&whole, &["Content"]), Some(2));
        assert_eq!(line_count(&cut, &["Content"]), None);
    }

    #[test]
    fn opencode_part_in_both_layouts() {
        let running = parse_opencode_part(
            r#"{"type":"tool","callID":"c","tool":"bash","state":{"status":"running","input":{"command":"npm test"},"time":{"start":5}}}"#,
            Some("prt"),
            "s",
            "w",
            9,
        );
        assert_eq!(running.len(), 1);
        assert!(running[0].is_running());
        assert_eq!(running[0].timestamp_ms, 5);
        let done = parse_opencode_part(
            r#"{"type":"tool","name":"read","state":{"status":"completed","input":{"path":"a.rs"}},"time":{"ran":6,"completed":8}}"#,
            Some("c2"),
            "s",
            "w",
            9,
        );
        assert_eq!(done[0].target_path.as_deref(), Some("a.rs"));
        assert_eq!(done[1].timestamp_ms, 8);
        assert_eq!(done[1].call_id.as_deref(), Some("c2"));
    }
}
