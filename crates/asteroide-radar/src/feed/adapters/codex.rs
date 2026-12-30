//! Codex: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use asteroide_domain::radar::TelemetryEventKind;
use serde_json::Value;
use std::path::{Path, PathBuf};

use super::jsonl::{JsonlAdapter, LineParser};
use super::{push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::telemetry::push_telemetry;
use crate::feed::FeedUpdate;
use crate::parsers::{parse_codex_line, parse_ts_ms, CodexState};
use crate::scanner::{file_stem, find_recent_files, link_codex_parent};

pub fn adapter(home: &Path) -> JsonlAdapter {
    JsonlAdapter::new(
        ProviderKind::Codex,
        "Codex",
        vec![home.join(".codex").join("sessions")],
        |root, cutoff| find_recent_files(root, ".jsonl", 4, cutoff, 40),
        |_, file| {
            Box::new(CodexLines {
                stem: file_stem(file, "codex"),
                file: file.to_path_buf(),
                last_request: (String::new(), 0),
                state: CodexState::default(),
            })
        },
    )
}

struct CodexLines {
    stem: String,
    file: PathBuf,
    /// Some versions write each request twice, in two formats.
    last_request: (String, i64),
    state: CodexState,
}

impl LineParser for CodexLines {
    fn line(&mut self, val: &Value, line: &Line, mtime: i64, out: &mut Vec<FeedUpdate>) {
        let sid = format!("codex:{}", self.stem);
        let ts = parse_ts_ms(val.get("timestamp"), mtime);
        let payload = val.get("payload").unwrap_or(&Value::Null);
        let kind = (
            str_of(val, "type").unwrap_or(""),
            str_of(payload, "type").unwrap_or(""),
        );
        let mut say = |i: usize, role, body: &str| {
            let key = format!("{}:{i}", line.offset);
            push(out, text(ProviderKind::Codex, &sid, key, ts, role, body));
        };
        match kind {
            // The same item of a `user` role also holds context added by the tool: it is not read.
            ("response_item", "message") if str_of(payload, "role") == Some("assistant") => {
                for (i, block) in blocks(payload, "content").enumerate() {
                    say(i, ChatRole::Assistant, str_of(block, "text").unwrap_or(""));
                }
            }
            // `encrypted_content` is hidden reasoning: only the public summary is shown.
            ("response_item", "reasoning") => {
                for (i, block) in blocks(payload, "summary").enumerate() {
                    say(
                        i,
                        ChatRole::ThinkingSummary,
                        str_of(block, "text").unwrap_or(""),
                    );
                }
            }
            ("event_msg", "user_message" | "item_completed") => {
                let item = payload.get("item").unwrap_or(&Value::Null);
                let body = if kind.1 == "user_message" {
                    str_of(payload, "message").unwrap_or("").to_string()
                } else if str_of(item, "type") == Some("UserMessage") {
                    blocks(item, "content")
                        .filter_map(|b| str_of(b, "text"))
                        .collect::<Vec<_>>()
                        .join("\n")
                } else {
                    String::new()
                };
                let repeated = self.last_request.0 == body && (ts - self.last_request.1) <= 5_000;
                if !repeated && !body.trim().is_empty() {
                    say(0, ChatRole::User, &body);
                    self.last_request = (body, ts);
                }
            }
            ("event_msg", "turn_aborted") => {
                say(0, ChatRole::System, "Interrumpido por el usuario.");
            }
            _ => {}
        }
        let mut events = parse_codex_line(&line.text, &self.stem, "", mtime, &mut self.state);
        // A script, or the wait for one, says nothing by itself: what it did comes in its own lines.
        events.retain(|ev| {
            ev.command_summary.is_some()
                || ev.kind != TelemetryEventKind::ToolCall
                || !matches!(ev.tool_name.as_deref(), Some("exec" | "wait"))
        });
        link_codex_parent(&self.file, &mut events);
        push_telemetry(
            events,
            ToolSource::Log,
            &format!("line:{}", line.offset),
            out,
        );
    }
}

fn blocks<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v.get(key).and_then(Value::as_array).into_iter().flatten()
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;

    #[test]
    fn shows_public_text_and_ignores_hidden_reasoning_and_context() {
        let home = tempfile::tempdir().unwrap();
        write(
            &home
                .path()
                .join(".codex/sessions/2026/12/25/rollout-1.jsonl"),
            r#"{"timestamp":"2026-12-25T10:00:00Z","type":"session_meta","payload":{"cwd":"E:\\demo"}}
{"timestamp":"2026-12-25T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>interno"}]}}
{"timestamp":"2026-12-25T10:00:02Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"Haz los tests"}]}}}
{"timestamp":"2026-12-25T10:00:03Z","type":"event_msg","payload":{"type":"user_message","message":"Haz los tests"}}
{"timestamp":"2026-12-25T10:00:04Z","type":"response_item","payload":{"type":"reasoning","summary":[{"type":"summary_text","text":"Plan breve"}],"encrypted_content":"OCULTO"}}
{"timestamp":"2026-12-25T10:00:05Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c1","input":"tools.exec_command({cmd:\"git status\"}); tools.exec_command({cmd:\"cargo test\"})"}}
{"timestamp":"2026-12-25T10:00:06Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c1","output":"SALIDA"}}
{"timestamp":"2026-12-25T10:00:06Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"c2","input":"tools.exec_command({cmd})"}}
{"timestamp":"2026-12-25T10:00:06Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"i1","status":"failed","command":["pwsh.exe","-Command","npm test"],"aggregated_output":"SALIDA"}}}
{"timestamp":"2026-12-25T10:00:07Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hecho"}]}}
"#,
        );
        let mut store = FeedStore::default();
        let events = poll(&mut adapter(home.path()), &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Haz los tests".to_string()),
                (ChatRole::ThinkingSummary, "Plan breve".into()),
                (ChatRole::ToolEvent, "exec git status [ok]".into()),
                (ChatRole::ToolEvent, "exec cargo test [ok]".into()),
                (ChatRole::ToolEvent, "exec_command npm test [error]".into()),
                (ChatRole::Assistant, "Hecho".into()),
            ]
        );
        let all = format!("{events:?}");
        assert!(!all.contains("OCULTO") && !all.contains("SALIDA"));
        assert_eq!(events[0].workspace, "E:\\demo");
    }

    #[test]
    fn a_subagent_knows_the_conversation_that_launched_it() {
        let home = tempfile::tempdir().unwrap();
        let day = home.path().join(".codex/sessions/2026/12/25");
        write(
            &day.join("rollout-1-boss.jsonl"),
            r#"{"timestamp":"2026-12-25T10:00:00Z","type":"session_meta","payload":{"cwd":"E:\\demo"}}
"#,
        );
        write(
            &day.join("rollout-2-kid.jsonl"),
            r#"{"timestamp":"2026-12-25T10:00:01Z","type":"session_meta","payload":{"cwd":"E:\\demo","parent_thread_id":"boss"}}
"#,
        );
        let mut store = FeedStore::default();
        poll(&mut adapter(home.path()), &mut store);
        let parent = |id: &str| store.session(id).unwrap().parent_session_id.clone();
        assert_eq!(
            parent("codex:rollout-2-kid").as_deref(),
            Some("codex:rollout-1-boss")
        );
        assert_eq!(parent("codex:rollout-1-boss"), None);
    }
}
