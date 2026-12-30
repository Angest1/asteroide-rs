//! GitHub Copilot CLI: `~/.copilot/session-state/<id>/events.jsonl`.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::path::Path;

use super::jsonl::{JsonlAdapter, LineParser};
use super::{push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::telemetry::push_telemetry;
use crate::feed::FeedUpdate;
use crate::parsers::{parse_copilot_line, parse_ts_ms, CopilotState};
use crate::scanner::{file_mtime_ms, read_copilot_workspace_yaml};

pub fn adapter(home: &Path) -> JsonlAdapter {
    JsonlAdapter::new(
        ProviderKind::Copilot,
        "Copilot CLI",
        vec![home.join(".copilot").join("session-state")],
        |root, cutoff| {
            std::fs::read_dir(root)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path().join("events.jsonl"))
                .filter(|p| p.is_file() && file_mtime_ms(p) >= cutoff)
                .collect()
        },
        |_, file| {
            let dir = file.parent().unwrap_or(file);
            Box::new(CopilotLines {
                session: dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                workspace: read_copilot_workspace_yaml(&dir.join("workspace.yaml"))
                    .unwrap_or_default(),
            })
        },
    )
}

struct CopilotLines {
    session: String,
    workspace: String,
}

impl LineParser for CopilotLines {
    fn line(&mut self, val: &Value, line: &Line, mtime: i64, out: &mut Vec<FeedUpdate>) {
        let sid = format!("copilot:{}", self.session);
        let ts = parse_ts_ms(val.get("timestamp"), mtime);
        let id = str_of(val, "id").map_or_else(|| line.offset.to_string(), Into::into);
        let data = val.get("data").unwrap_or(&Value::Null);
        let mut say = |part: &str, role, body: Option<&str>| {
            let key = format!("{id}:{part}");
            let mut draft = text(
                ProviderKind::Copilot,
                &sid,
                key,
                ts,
                role,
                body.unwrap_or(""),
            );
            if let Some(d) = &mut draft {
                d.metadata.model = str_of(data, "model").map(Into::into);
            }
            push(out, draft);
        };
        match str_of(val, "type").unwrap_or("") {
            "user.message" => say("user", ChatRole::User, str_of(data, "content")),
            // `reasoningOpaque` and `encryptedContent` are hidden reasoning: never read.
            "assistant.message" => {
                let thinking = str_of(data, "reasoningText");
                say("thinking", ChatRole::ThinkingSummary, thinking);
                say("text", ChatRole::Assistant, str_of(data, "content"));
            }
            _ => {}
        }
        push_telemetry(
            parse_copilot_line(
                &line.text,
                &self.session,
                &self.workspace,
                mtime,
                // The chat does not show the end of a turn.
                &mut CopilotState::default(),
            ),
            ToolSource::Log,
            &id,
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
    fn reads_public_text_and_calls() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".copilot/session-state/s1");
        write(&dir.join("workspace.yaml"), "cwd: E:\\demo\n");
        write(
            &dir.join("events.jsonl"),
            r#"{"type":"user.message","id":"1","timestamp":"2026-12-25T10:00:00Z","data":{"content":"Hola"}}
{"type":"assistant.message","id":"2","timestamp":"2026-12-25T10:00:01Z","data":{"content":"Miro","reasoningText":"Pienso","reasoningOpaque":"OCULTO"}}
{"type":"tool.execution_start","id":"3","timestamp":"2026-12-25T10:00:02Z","data":{"toolCallId":"t","toolName":"view","arguments":{"path":"a.rs"}}}
{"type":"tool.execution_complete","id":"4","timestamp":"2026-12-25T10:00:03Z","data":{"toolCallId":"t","success":false,"result":"SALIDA"}}
"#,
        );
        let mut store = FeedStore::default();
        let events = poll(&mut adapter(home.path()), &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Hola".to_string()),
                (ChatRole::ThinkingSummary, "Pienso".into()),
                (ChatRole::Assistant, "Miro".into()),
                (ChatRole::ToolEvent, "view a.rs [error]".into()),
            ]
        );
        let all = format!("{events:?}");
        assert!(!all.contains("OCULTO") && !all.contains("SALIDA"));
        assert_eq!(events[0].workspace, "E:\\demo");
    }
}
