//! One adapter per storage format, and the list of sources of each home folder.

mod antigravity;
mod claude;
mod codex;
mod copilot;
mod cursor;
mod cursor_ide;
mod documents;
mod jsonl;
mod opencode;
mod vscode_chat;

use asteroide_domain::feed::{ChatRole, FeedDraft, FeedMetadata};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;

use super::roots::Home;
use super::{ChatLogAdapter, FeedUpdate};

/// Every source of one home folder. Order matters only for Cursor: the editor goes first because
/// it knows the time of each message.
pub fn for_home(home: &Home) -> Vec<Box<dyn ChatLogAdapter>> {
    let root = &home.path;
    let mut all: Vec<Box<dyn ChatLogAdapter>> = vec![
        Box::new(claude::adapter(root)),
        Box::new(codex::adapter(root)),
        Box::new(copilot::adapter(root)),
        Box::new(documents::gemini(root)),
    ];
    for (folder, label) in [
        ("antigravity", "Antigravity"),
        ("antigravity-cli", "Antigravity CLI"),
        ("antigravity-ide", "Antigravity IDE"),
    ] {
        all.push(Box::new(antigravity::adapter(root, folder, label)));
    }
    let claimed = Arc::default();
    if let Some(config) = &home.app_config {
        all.push(Box::new(vscode_chat::adapter(config)));
        all.push(Box::new(cursor_ide::CursorIdeAdapter::new(
            config,
            Arc::clone(&claimed),
        )));
    }
    all.push(Box::new(cursor::adapter(root, claimed)));
    // Its database can take gigabytes: the others do not wait for it.
    all.push(Box::new(opencode::OpencodeAdapter::new(root)));
    all
}

pub fn for_orchestrator(app_root: &Path) -> Box<dyn ChatLogAdapter> {
    Box::new(documents::orchestrator(app_root))
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// A text entry. Empty texts are dropped here.
fn text(
    provider: ProviderKind,
    session_id: &str,
    key: String,
    timestamp: i64,
    role: ChatRole,
    content: &str,
) -> Option<FeedDraft> {
    let content = content.trim();
    (!content.is_empty()).then(|| FeedDraft {
        provider,
        session_id: session_id.to_string(),
        key,
        timestamp,
        role,
        content: content.to_string(),
        metadata: FeedMetadata::default(),
    })
}

fn push(out: &mut Vec<FeedUpdate>, draft: Option<FeedDraft>) {
    out.extend(draft.map(FeedUpdate::Event));
}

/// Text between two tags, or the whole text when the tags are missing.
fn inside<'a>(raw: &'a str, tag: &str) -> &'a str {
    raw.split_once(&format!("<{tag}>"))
        .map_or(raw, |(_, rest)| {
            rest.split(&format!("</{tag}>")).next().unwrap_or(rest)
        })
        .trim()
}

#[cfg(test)]
mod testing {
    use super::*;
    use crate::feed::store::FeedStore;
    use asteroide_domain::feed::ChatFeedEvent;

    /// Role and text (or tool name and command) of what an adapter shows, in order.
    pub fn shown(events: &[ChatFeedEvent]) -> Vec<(ChatRole, String)> {
        events
            .iter()
            .map(|e| {
                let what = match e.tool() {
                    Some(t) => {
                        let on = t.command.as_ref().or(t.target.as_ref());
                        format!("{} {} [{}]", t.name, on.map_or("", |s| s), t.status)
                    }
                    None => e.content.clone(),
                };
                (e.role, what)
            })
            .collect()
    }

    pub fn poll(adapter: &mut dyn ChatLogAdapter, store: &mut FeedStore) -> Vec<ChatFeedEvent> {
        let mut out = Vec::new();
        adapter.poll(0, &mut out);
        store.apply(out).events
    }

    pub fn write(path: &Path, content: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
}
