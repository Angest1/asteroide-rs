//! Claude Code: `~/.claude/projects/**/*.jsonl`, with its subagents.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::path::Path;

use super::jsonl::{JsonlAdapter, LineParser};
use super::{inside, push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::telemetry::push_telemetry;
use crate::feed::FeedUpdate;
use crate::parsers::{parse_claude_line, parse_ts_ms};
use crate::scanner::{file_stem, find_recent_files};

/// Notes that the tool adds to a request. Its own window does not show them.
static REMINDER: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?s)<system-reminder>.*?</system-reminder>").expect("reminder regex")
});

pub fn adapter(home: &Path) -> JsonlAdapter {
    JsonlAdapter::new(
        ProviderKind::Claude,
        "Claude Code",
        vec![home.join(".claude").join("projects")],
        |root, cutoff| find_recent_files(root, ".jsonl", 6, cutoff, 40),
        |_, file| {
            Box::new(ClaudeLines {
                stem: file_stem(file, "claude"),
            })
        },
    )
}

struct ClaudeLines {
    stem: String,
}

impl LineParser for ClaudeLines {
    fn line(&mut self, val: &Value, line: &Line, mtime: i64, out: &mut Vec<FeedUpdate>) {
        let events = parse_claude_line(&line.text, &self.stem, "", mtime);
        let kind = str_of(val, "type").unwrap_or("");
        if matches!(kind, "assistant" | "user") {
            let mut sid = format!("claude:{}", str_of(val, "sessionId").unwrap_or(&self.stem));
            if val.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                if let Some(agent) = str_of(val, "agentId") {
                    sid = format!("{sid}:{agent}");
                }
            }
            let uuid = str_of(val, "uuid").map_or_else(|| line.offset.to_string(), Into::into);
            let ts = parse_ts_ms(val.get("timestamp"), mtime);
            let content = val.pointer("/message/content").unwrap_or(&Value::Null);
            if kind == "assistant" {
                assistant(content, &sid, &uuid, ts, val, out);
            } else {
                user(content, &sid, &uuid, ts, val, out);
            }
        }
        push_telemetry(
            events,
            ToolSource::Log,
            &format!("line:{}", line.offset),
            out,
        );
    }
}

fn assistant(
    content: &Value,
    sid: &str,
    uuid: &str,
    ts: i64,
    line: &Value,
    out: &mut Vec<FeedUpdate>,
) {
    let model = line
        .pointer("/message/model")
        .and_then(Value::as_str)
        .filter(|m| *m != "<synthetic>");
    for (i, block) in content.as_array().into_iter().flatten().enumerate() {
        let (role, body) = match str_of(block, "type") {
            Some("text") => (ChatRole::Assistant, str_of(block, "text")),
            // Often saved empty: then the provider shows nothing, and neither does the feed.
            Some("thinking") => (ChatRole::ThinkingSummary, str_of(block, "thinking")),
            _ => continue,
        };
        let mut draft = text(
            ProviderKind::Claude,
            sid,
            format!("{uuid}:{i}"),
            ts,
            role,
            body.unwrap_or(""),
        );
        if let Some(d) = &mut draft {
            d.metadata.model = model.map(Into::into);
        }
        push(out, draft);
    }
}

fn user(content: &Value, sid: &str, uuid: &str, ts: i64, line: &Value, out: &mut Vec<FeedUpdate>) {
    let flag = |name: &str| line.get(name).and_then(Value::as_bool) == Some(true);
    if flag("isMeta") || str_of(line, "promptSource") == Some("system") {
        return;
    }
    let mut say = |i: usize, role, body: &str| {
        push(
            out,
            text(
                ProviderKind::Claude,
                sid,
                format!("{uuid}:{i}"),
                ts,
                role,
                body,
            ),
        );
    };
    if flag("isCompactSummary") {
        return say(
            0,
            ChatRole::System,
            "Conversación resumida por Claude Code.",
        );
    }
    match content {
        Value::String(body) => {
            if let Some((role, body)) = request(body) {
                say(0, role, &body);
            }
        }
        Value::Array(blocks) => {
            for (i, block) in blocks.iter().enumerate() {
                match str_of(block, "type") {
                    Some("text") => {
                        if let Some((role, body)) = request(str_of(block, "text").unwrap_or("")) {
                            say(i, role, &body);
                        }
                    }
                    Some("image") => say(i, ChatRole::User, "[Imagen adjunta]"),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// What the person wrote, without the internal marks of the tool.
fn request(raw: &str) -> Option<(ChatRole, String)> {
    let body = REMINDER.replace_all(raw, "");
    let body = body.trim();
    if body.starts_with("[Request interrupted") {
        return Some((ChatRole::System, "Interrumpido por el usuario.".into()));
    }
    if body.contains("<command-name>") {
        let args = if body.contains("<command-args>") {
            inside(body, "command-args")
        } else {
            ""
        };
        let command = format!("{} {args}", inside(body, "command-name"));
        return Some((ChatRole::User, command.trim().to_string()));
    }
    if body.starts_with("<bash-input>") {
        return Some((ChatRole::User, format!("! {}", inside(body, "bash-input"))));
    }
    let internal = [
        "<task-notification>",
        "<local-command-",
        "<bash-stdout>",
        "<bash-stderr>",
    ];
    if body.is_empty() || internal.iter().any(|tag| body.starts_with(tag)) {
        return None;
    }
    Some((ChatRole::User, body.to_string()))
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;
    use std::io::Write;

    #[test]
    fn shows_what_the_window_shows_and_never_a_tool_result() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join(".claude/projects/E--demo/s1.jsonl");
        let at = |t: &str| {
            format!(r#""sessionId":"s1","cwd":"E:\\demo","timestamp":"2026-12-25T10:00:{t}Z""#)
        };
        write(
            &file,
            &[
                format!(r#"{{"type":"user","uuid":"u1",{},"message":{{"content":"Arregla el bug<system-reminder>nota interna</system-reminder>"}}}}"#, at("01")),
                format!(r#"{{"type":"user","uuid":"u2","isMeta":true,{},"message":{{"content":"oculto"}}}}"#, at("02")),
                format!(r#"{{"type":"assistant","uuid":"a1",{},"message":{{"model":"opus","content":[{{"type":"thinking","thinking":"","signature":"zz"}},{{"type":"thinking","thinking":"Miro el código"}},{{"type":"text","text":"Voy a mirar"}},{{"type":"tool_use","id":"t1","name":"Bash","input":{{"command":"cargo test"}}}}]}}}}"#, at("03")),
                format!(r#"{{"type":"user","uuid":"u3",{},"message":{{"content":[{{"type":"tool_result","tool_use_id":"t1","content":"SALIDA PRIVADA"}}]}}}}"#, at("04")),
                format!(r#"{{"type":"user","uuid":"u4",{},"message":{{"content":"<command-name>/review</command-name><command-args>42</command-args>"}}}}"#, at("05")),
                format!(r#"{{"type":"user","uuid":"u5",{},"message":{{"content":[{{"type":"text","text":"[Request interrupted by user]"}}]}}}}"#, at("06")),
            ]
            .map(|l| l + "\n")
            .concat(),
        );
        let (mut adapter, mut store) = (adapter(home.path()), FeedStore::default());
        let events = poll(&mut adapter, &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Arregla el bug".to_string()),
                (ChatRole::ThinkingSummary, "Miro el código".into()),
                (ChatRole::Assistant, "Voy a mirar".into()),
                (ChatRole::ToolEvent, "Bash cargo test [ok]".into()),
                (ChatRole::User, "/review 42".into()),
                (ChatRole::System, "Interrumpido por el usuario.".into()),
            ]
        );
        assert!(!format!("{events:?}").contains("PRIVADA"));
        let session = store.session("claude:s1").unwrap();
        assert_eq!(session.workspace, "E:\\demo");

        // Only what is new, and a half-written line waits.
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap();
        let line = format!(
            r#"{{"type":"assistant","uuid":"a2",{},"message":{{"content":[{{"type":"text","text":"Listo"}}]}}}}"#,
            at("09")
        );
        f.write_all(line.as_bytes()).unwrap();
        assert!(poll(&mut adapter, &mut store).is_empty());
        f.write_all(b"\n").unwrap();
        let fresh = poll(&mut adapter, &mut store);
        assert_eq!(shown(&fresh), [(ChatRole::Assistant, "Listo".to_string())]);
    }

    #[test]
    fn a_long_file_gives_its_end_and_keeps_its_project_and_title() {
        let home = tempfile::tempdir().unwrap();
        let mut body = String::from(
            r#"{"type":"user","uuid":"u0","sessionId":"s","cwd":"E:\\demo","timestamp":"2026-12-25T09:00:00Z","message":{"content":"Primera petición"}}"#,
        );
        let filler = "x".repeat(900);
        for i in 0..900 {
            body.push_str(&format!("\n{{\"type\":\"assistant\",\"uuid\":\"a{i}\",\"sessionId\":\"s\",\"timestamp\":\"2026-12-25T10:00:00Z\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{i} {filler}\"}}]}}}}"));
        }
        body.push('\n');
        write(&home.path().join(".claude/projects/p/s.jsonl"), &body);
        let mut store = FeedStore::default();
        let events = poll(&mut adapter(home.path()), &mut store);
        assert!(events.len() < 600 && events.last().unwrap().content.starts_with("899 "));
        let session = store.session("claude:s").unwrap();
        assert_eq!(session.title.as_deref(), Some("Primera petición"));
        assert_eq!(session.workspace, "E:\\demo");
    }

    #[test]
    fn a_missing_tool_is_unavailable_and_broken_lines_are_ignored() {
        use crate::feed::{ChatLogAdapter, SourceState};
        let home = tempfile::tempdir().unwrap();
        let mut out = Vec::new();
        assert_eq!(
            adapter(home.path()).poll(0, &mut out),
            SourceState::Unavailable
        );
        write(
            &home.path().join(".claude/projects/p/s.jsonl"),
            "not json\n[1,2]\n{\"type\":\"assistant\",\"message\":7}\n\u{0}\u{0}\n",
        );
        assert_eq!(adapter(home.path()).poll(0, &mut out), SourceState::Ready);
        assert!(out.is_empty());
    }
}
