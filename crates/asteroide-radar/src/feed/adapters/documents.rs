//! Tools that rewrite or replace a whole JSON file: AsteroIDE tasks and Gemini CLI chats.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::path::{Path, PathBuf};

use super::{push, str_of, text};
use crate::feed::snapshot_file::JsonFiles;
use crate::feed::telemetry::push_telemetry;
use crate::feed::{ChatLogAdapter, FeedUpdate, SessionPatch, SourceState, WatchPath};
use crate::parsers::{clean_title, parse_ts_ms, tool_call_event};
use crate::scanner::file_mtime_ms;

const MAX_FILES: usize = 40;

pub struct DocumentAdapter {
    provider: ProviderKind,
    label: &'static str,
    root: PathBuf,
    /// Files inside each folder of the root.
    list: fn(&Path) -> Vec<PathBuf>,
    read: fn(&Value, i64, &mut Vec<FeedUpdate>),
    files: JsonFiles,
}

pub fn orchestrator(app_root: &Path) -> DocumentAdapter {
    DocumentAdapter {
        provider: ProviderKind::Orchestrator,
        label: "AsteroIDE",
        root: app_root.join(".orchestrator").join("tasks"),
        list: |task| vec![task.join("state.json")],
        read: read_task,
        files: JsonFiles::default(),
    }
}

/// Format taken from its public documentation: no copy was available to check it.
pub fn gemini(home: &Path) -> DocumentAdapter {
    DocumentAdapter {
        provider: ProviderKind::GeminiCli,
        label: "Gemini CLI",
        root: home.join(".gemini").join("tmp"),
        list: |project| {
            std::fs::read_dir(project.join("chats"))
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    let name = p.file_name().unwrap_or_default().to_string_lossy();
                    name.starts_with("session-") && name.ends_with(".json")
                })
                .collect()
        },
        read: read_gemini,
        files: JsonFiles::default(),
    }
}

impl ChatLogAdapter for DocumentAdapter {
    fn provider(&self) -> ProviderKind {
        self.provider
    }

    fn label(&self) -> &'static str {
        self.label
    }

    fn watch_paths(&self) -> Vec<WatchPath> {
        vec![WatchPath {
            path: self.root.clone(),
            recursive: true,
        }]
    }

    fn poll(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) -> SourceState {
        let Ok(folders) = std::fs::read_dir(&self.root) else {
            return SourceState::Unavailable;
        };
        let mut files: Vec<(i64, PathBuf)> = folders
            .flatten()
            .flat_map(|e| (self.list)(&e.path()))
            .filter(|p| p.is_file())
            .map(|p| (file_mtime_ms(&p), p))
            .filter(|(mtime, _)| *mtime >= cutoff_ms)
            .collect();
        files.sort_by_key(|f| std::cmp::Reverse(f.0));
        files.truncate(MAX_FILES);
        for (mtime, path) in files {
            if let Some(value) = self.files.read_changed(&path) {
                (self.read)(&value, mtime, out);
            }
        }
        SourceState::Ready
    }
}

fn messages(doc: &Value) -> impl Iterator<Item = (usize, &Value)> {
    let all = doc
        .get("messages")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    // More would not fit in the memory of the session.
    let skip = all.len().saturating_sub(500);
    all.iter().enumerate().skip(skip)
}

fn read_task(task: &Value, mtime: i64, out: &mut Vec<FeedUpdate>) {
    let Some(id) = str_of(task, "id") else { return };
    let sid = format!("orchestrator:{id}");
    out.push(FeedUpdate::Session(
        ProviderKind::Orchestrator,
        SessionPatch {
            id: sid.clone(),
            workspace: str_of(task, "workspacePath").map(Into::into),
            title: str_of(task, "title")
                .or_else(|| str_of(task, "prompt"))
                .and_then(clean_title),
            title_final: str_of(task, "title").is_some(),
            ..Default::default()
        },
    ));
    for (i, msg) in messages(task) {
        let flag = |name: &str| msg.get(name).and_then(Value::as_bool) == Some(true);
        if flag("hidden") || flag("superseded") {
            continue;
        }
        let ts = parse_ts_ms(msg.get("timestamp"), mtime);
        let role = match str_of(msg, "role") {
            Some("user") => ChatRole::User,
            Some("system") => ChatRole::System,
            _ => ChatRole::Assistant,
        };
        for (part, role, body) in [
            ("r", ChatRole::ThinkingSummary, str_of(msg, "reasoning")),
            ("c", role, str_of(msg, "content")),
        ] {
            let mut draft = text(
                ProviderKind::Orchestrator,
                &sid,
                format!("{i}:{part}"),
                ts,
                role,
                body.unwrap_or(""),
            );
            if let Some(d) = &mut draft {
                d.metadata.model = str_of(msg, "agent").map(Into::into);
            }
            push(out, draft);
        }
    }
}

fn read_gemini(chat: &Value, mtime: i64, out: &mut Vec<FeedUpdate>) {
    let Some(id) = str_of(chat, "sessionId") else {
        return;
    };
    let sid = format!("gemini_cli:{id}");
    let mut title = None;
    for (i, msg) in messages(chat) {
        let ts = parse_ts_ms(msg.get("timestamp"), mtime);
        let key = str_of(msg, "id").map_or_else(|| i.to_string(), Into::into);
        let body = str_of(msg, "content").unwrap_or("");
        let mut say = |part: &str, role, body: &str| {
            let mut draft = text(
                ProviderKind::GeminiCli,
                &sid,
                format!("{key}:{part}"),
                ts,
                role,
                body,
            );
            if let Some(d) = &mut draft {
                d.metadata.model = str_of(msg, "model").map(Into::into);
            }
            push(out, draft);
        };
        match str_of(msg, "type") {
            Some("user") => {
                title = title.or_else(|| clean_title(body));
                say("c", ChatRole::User, body);
            }
            Some("gemini") => {
                let thoughts = msg.get("thoughts").and_then(Value::as_array);
                for (n, t) in thoughts.into_iter().flatten().enumerate() {
                    let subject = str_of(t, "subject").unwrap_or("");
                    let detail = str_of(t, "description").unwrap_or("");
                    let body = format!("{subject}\n{detail}");
                    say(&format!("t{n}"), ChatRole::ThinkingSummary, &body);
                }
                say("c", ChatRole::Assistant, body);
                let calls = msg.get("toolCalls").and_then(Value::as_array);
                for call in calls.into_iter().flatten() {
                    let mut ev = tool_call_event(
                        &sid,
                        ProviderKind::GeminiCli,
                        ts,
                        str_of(call, "name").unwrap_or("tool"),
                        call.get("args").unwrap_or(&Value::Null),
                        str_of(call, "id").map(Into::into),
                    );
                    ev.status = Some(
                        match str_of(call, "status") {
                            Some("error" | "cancelled") => "error",
                            Some("executing" | "scheduled" | "validating") => "running",
                            _ => "ok",
                        }
                        .into(),
                    );
                    push_telemetry(vec![ev], ToolSource::Log, &key, out);
                }
            }
            Some("info" | "error" | "warning") => say("c", ChatRole::System, body),
            _ => {}
        }
    }
    let patch = SessionPatch {
        id: sid,
        title,
        ..Default::default()
    };
    out.push(FeedUpdate::Session(ProviderKind::GeminiCli, patch));
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;

    #[test]
    fn a_task_is_read_again_when_it_is_replaced() {
        let app = tempfile::tempdir().unwrap();
        let file = app.path().join(".orchestrator/tasks/t1/state.json");
        let state = |last: &str| {
            format!(
                r#"{{"id":"t1","title":"Tarea","workspacePath":"E:\\demo","messages":[
                {{"role":"user","content":"Hazlo","timestamp":"2026-12-25T10:00:00Z"}},
                {{"role":"user","content":"oculto","hidden":true,"timestamp":"2026-12-25T10:00:00Z"}},
                {{"role":"assistant","agent":"claude","reasoning":"Pienso","content":"{last}","timestamp":"2026-12-25T10:00:01Z"}}]}}"#
            )
        };
        write(&file, &state("Voy"));
        let (mut adapter, mut store) = (orchestrator(app.path()), FeedStore::default());
        assert_eq!(
            shown(&poll(&mut adapter, &mut store)),
            [
                (ChatRole::User, "Hazlo".to_string()),
                (ChatRole::ThinkingSummary, "Pienso".into()),
                (ChatRole::Assistant, "Voy".into()),
            ]
        );
        assert!(poll(&mut adapter, &mut store).is_empty());
        write(&file, &state("Voy, y termino"));
        assert_eq!(
            shown(&poll(&mut adapter, &mut store)),
            [(ChatRole::Assistant, "Voy, y termino".to_string())]
        );
    }

    #[test]
    fn gemini_chats_give_thoughts_and_calls_without_results() {
        let home = tempfile::tempdir().unwrap();
        write(
            &home.path().join(".gemini/tmp/hash/chats/session-1.json"),
            r#"{"sessionId":"g1","messages":[
            {"id":"1","timestamp":"2026-12-25T10:00:00Z","type":"user","content":"Hola"},
            {"id":"2","timestamp":"2026-12-25T10:00:01Z","type":"gemini","content":"Leo","model":"gemini-pro",
             "thoughts":[{"subject":"Plan","description":"leer"}],
             "toolCalls":[{"id":"c","name":"read_file","args":{"path":"a.rs"},"status":"success","result":"SALIDA"}]}]}"#,
        );
        let mut store = FeedStore::default();
        let events = poll(&mut gemini(home.path()), &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Hola".to_string()),
                (ChatRole::ThinkingSummary, "Plan\nleer".into()),
                (ChatRole::Assistant, "Leo".into()),
                (ChatRole::ToolEvent, "read_file a.rs [ok]".into()),
            ]
        );
        assert!(!format!("{events:?}").contains("SALIDA"));
    }
}
