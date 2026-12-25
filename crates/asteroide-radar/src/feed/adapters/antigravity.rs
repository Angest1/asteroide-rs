//! Antigravity (app, `agy` CLI and IDE): `brain/<conversation>/.system_generated/logs/transcript.jsonl`.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::path::Path;

use super::jsonl::{JsonlAdapter, LineParser};
use super::{inside, push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::telemetry::push_telemetry;
use crate::feed::FeedUpdate;
use crate::parsers::{parse_antigravity_line, parse_ts_ms, AntigravityState};
use crate::scanner::{antigravity_transcripts, file_mtime_ms};

pub fn adapter(home: &Path, folder: &str, label: &'static str) -> JsonlAdapter {
    JsonlAdapter::new(
        ProviderKind::Antigravity,
        label,
        vec![home.join(".gemini").join(folder).join("brain")],
        |root, cutoff| {
            antigravity_transcripts(root)
                .into_iter()
                .map(|(_, path)| path)
                .filter(|p| file_mtime_ms(p) >= cutoff)
                .collect()
        },
        |_, file| {
            let conversation = file.ancestors().nth(3).and_then(Path::file_name);
            Box::new(AntigravityLines {
                conversation: conversation
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                state: AntigravityState::default(),
            })
        },
    )
}

struct AntigravityLines {
    conversation: String,
    state: AntigravityState,
}

impl LineParser for AntigravityLines {
    fn line(&mut self, val: &Value, line: &Line, mtime: i64, out: &mut Vec<FeedUpdate>) {
        let sid = format!("antigravity:{}", self.conversation);
        let ts = parse_ts_ms(val.get("created_at"), mtime);
        let step = val
            .get("step_index")
            .and_then(Value::as_i64)
            .map_or_else(|| line.offset.to_string(), |s| format!("step-{s}"));
        let content = str_of(val, "content").unwrap_or("");
        let mut say = |part: &str, role, body: &str| {
            let key = format!("{step}:{part}");
            push(
                out,
                text(ProviderKind::Antigravity, &sid, key, ts, role, body),
            );
        };
        match str_of(val, "type").unwrap_or("") {
            "USER_INPUT" => say("user", ChatRole::User, inside(content, "USER_REQUEST")),
            "PLANNER_RESPONSE" => {
                let thinking = str_of(val, "thinking").unwrap_or("");
                say("thinking", ChatRole::ThinkingSummary, thinking);
                say("text", ChatRole::Assistant, content);
            }
            "ERROR_MESSAGE" => say("error", ChatRole::System, content),
            _ => {}
        }
        push_telemetry(
            parse_antigravity_line(&line.text, &self.conversation, "", mtime, &mut self.state),
            ToolSource::Log,
            &step,
            out,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;

    #[test]
    fn reads_requests_answers_and_calls_in_order() {
        let home = tempfile::tempdir().unwrap();
        write(
            &home
                .path()
                .join(".gemini/antigravity/brain/c1/.system_generated/logs/transcript.jsonl"),
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-12-25T10:00:00Z","content":"<USER_REQUEST>\nCompila\n</USER_REQUEST><ADDITIONAL_METADATA>interno</ADDITIONAL_METADATA>"}
{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-12-25T10:00:01Z","thinking":"Primero compilo","content":"Compilo ahora","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"cargo build\""}}]}
{"type":"RUN_COMMAND","step_index":2,"created_at":"2026-12-25T10:00:02Z","status":"DONE","content":"SALIDA"}
{"type":"ERROR_MESSAGE","step_index":3,"created_at":"2026-12-25T10:00:03Z","content":"Sin cuota"}
"#,
        );
        let mut store = FeedStore::default();
        let events = poll(
            &mut adapter(home.path(), "antigravity", "Antigravity"),
            &mut store,
        );
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Compila".to_string()),
                (ChatRole::ThinkingSummary, "Primero compilo".into()),
                (ChatRole::Assistant, "Compilo ahora".into()),
                (ChatRole::ToolEvent, "run_command cargo build [ok]".into()),
                (ChatRole::System, "Sin cuota".into()),
            ]
        );
        assert!(!format!("{events:?}").contains("SALIDA"));
    }
}
