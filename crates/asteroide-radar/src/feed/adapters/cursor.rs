//! Cursor CLI: `~/.cursor/projects/<project>/agent-transcripts/**/*.jsonl`. It saves no time per
//! message, so the time of the file is used and marked as approximate.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

use super::jsonl::{JsonlAdapter, LineParser};
use super::{inside, push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::telemetry::push_telemetry;
use crate::feed::{FeedUpdate, SessionPatch};
use crate::parsers::parse_cursor_line;
use crate::scanner::{file_stem, find_recent_files, project_dir_hint};

/// Conversations that the editor adapter already shows.
pub type Claimed = Arc<Mutex<HashSet<String>>>;

pub fn adapter(home: &Path, claimed: Claimed) -> JsonlAdapter {
    JsonlAdapter::new(
        ProviderKind::Cursor,
        "Cursor CLI",
        vec![home.join(".cursor").join("projects")],
        |root, cutoff| find_recent_files(root, ".jsonl", 4, cutoff, 40),
        move |root, file| {
            Box::new(CursorLines {
                stem: file_stem(file, "cursor"),
                workspace: project_of(root, file),
                claimed: Arc::clone(&claimed),
            })
        },
    )
}

/// The folder of the project, when its name tells one.
fn project_of(root: &Path, file: &Path) -> Option<String> {
    project_dir_hint(root, file).filter(|w| w.contains('\\'))
}

struct CursorLines {
    stem: String,
    workspace: Option<String>,
    claimed: Claimed,
}

impl LineParser for CursorLines {
    fn line(&mut self, val: &Value, line: &Line, mtime: i64, out: &mut Vec<FeedUpdate>) {
        if self
            .claimed
            .lock()
            .is_ok_and(|ids| ids.contains(&self.stem))
        {
            return;
        }
        let sid = format!("cursor:{}", self.stem);
        let is_user = str_of(val, "role") == Some("user");
        let start = out.len();
        let blocks = val.pointer("/message/content").and_then(Value::as_array);
        for (i, block) in blocks.into_iter().flatten().enumerate() {
            let body = str_of(block, "text").unwrap_or("");
            let (role, body) = match (str_of(block, "type"), is_user) {
                (Some("text"), true) => (ChatRole::User, inside(body, "user_query")),
                (Some("text"), false) => (ChatRole::Assistant, body),
                _ => continue,
            };
            let key = format!("{}:{i}", line.offset);
            push(
                out,
                text(ProviderKind::Cursor, &sid, key, mtime, role, body),
            );
        }
        push_telemetry(
            parse_cursor_line(&line.text, &self.stem, "", mtime),
            ToolSource::Log,
            &format!("line:{}", line.offset),
            out,
        );
        if val.get("timestamp").is_none() {
            for update in &mut out[start..] {
                if let FeedUpdate::Event(draft) = update {
                    draft.metadata.approximate_time = true;
                }
            }
        }
        if out.len() > start {
            if let Some(ws) = self.workspace.take() {
                let patch = SessionPatch {
                    id: sid,
                    workspace: Some(ws),
                    ..Default::default()
                };
                out.push(FeedUpdate::Session(ProviderKind::Cursor, patch));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;

    const CHAT: &str = r#"{"role":"user","message":{"content":[{"type":"text","text":"<user_query>\nBusca foo\n</user_query>"}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Busco"},{"type":"tool_use","name":"Read","input":{"path":"a.rs"}}]}}
"#;

    #[test]
    fn marks_the_time_as_approximate_and_skips_what_the_editor_shows() {
        let home = tempfile::tempdir().unwrap();
        for id in ["mine", "theirs"] {
            let dir = home.path().join(".cursor/projects/p/agent-transcripts");
            write(&dir.join(id).join(format!("{id}.jsonl")), CHAT);
        }
        let claimed = Claimed::default();
        claimed.lock().unwrap().insert("theirs".into());
        let mut store = FeedStore::default();
        let events = poll(&mut adapter(home.path(), claimed), &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Busca foo".to_string()),
                (ChatRole::Assistant, "Busco".into()),
                (ChatRole::ToolEvent, "Read a.rs [ok]".into()),
            ]
        );
        assert!(events.iter().all(
            |e| e.session_id == "cursor:mine" && e.metadata.as_ref().unwrap().approximate_time
        ));
    }
}
