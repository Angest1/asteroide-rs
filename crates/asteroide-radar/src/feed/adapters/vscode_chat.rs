//! GitHub Copilot inside VS Code. Its chats are not in SQLite: each one is a JSONL log of changes
//! to a document. `kind` 0 gives the document, 1 sets a value, 2 adds to a list, 3 deletes.

use asteroide_domain::feed::{ChatRole, FeedDraft, FeedMetadata, ToolInfo, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use super::jsonl::{JsonlAdapter, LineParser};
use super::{push, str_of, text};
use crate::feed::tail::Line;
use crate::feed::{FeedUpdate, SessionPatch};
use crate::parsers::clean_title;
use crate::scanner::{file_mtime_ms, file_stem};

pub fn adapter(config: &Path) -> JsonlAdapter {
    let user = config.join("Code").join("User");
    let mut adapter = JsonlAdapter::new(
        ProviderKind::Copilot,
        "Copilot en VS Code",
        vec![
            user.join("workspaceStorage"),
            user.join("globalStorage").join("emptyWindowChatSessions"),
        ],
        |root, cutoff| {
            if root.ends_with("emptyWindowChatSessions") {
                return chats(root, cutoff);
            }
            std::fs::read_dir(root)
                .into_iter()
                .flatten()
                .flatten()
                .flat_map(|e| chats(&e.path().join("chatSessions"), cutoff))
                .collect()
        },
        |_, file| {
            Box::new(VsCodeChat {
                sid: format!("copilot:{}", file_stem(file, "vscode")),
                workspace: file
                    .parent()
                    .and_then(Path::parent)
                    .and_then(workspace_of_storage),
                doc: Value::Null,
                changed: BTreeSet::new(),
            })
        },
    );
    adapter.whole = true;
    adapter
}

fn chats(dir: &Path, cutoff: i64) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl") && file_mtime_ms(p) >= cutoff)
        .collect()
}

/// Folder that a VS Code or Cursor `workspaceStorage/<id>` belongs to.
pub fn workspace_of_storage(storage: &Path) -> Option<String> {
    let raw = std::fs::read(storage.join("workspace.json")).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let uri = str_of(&value, "folder").or_else(|| str_of(&value, "workspace"))?;
    Some(folder_of_uri(uri))
}

/// `file:///e%3A/mi%20app` -> `e:\mi app`. Remote folders keep their address.
fn folder_of_uri(uri: &str) -> String {
    let Some(path) = uri.strip_prefix("file://") else {
        return uri.to_string();
    };
    let mut bytes = Vec::new();
    let mut rest = path.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        let hex = tail
            .get(..2)
            .and_then(|h| std::str::from_utf8(h).ok())
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) if first == b'%' => {
                bytes.push(byte);
                rest = &tail[2..];
            }
            _ => {
                bytes.push(first);
                rest = tail;
            }
        }
    }
    let path = String::from_utf8_lossy(&bytes).into_owned();
    match path.strip_prefix('/') {
        Some(windows) if windows.as_bytes().get(1) == Some(&b':') => windows.replace('/', "\\"),
        _ => path,
    }
}

struct VsCodeChat {
    sid: String,
    workspace: Option<String>,
    /// Only `customTitle` and what is shown of `requests`.
    doc: Value,
    changed: BTreeSet<usize>,
}

const REQUEST_KEYS: [&str; 5] = ["requestId", "timestamp", "message", "response", "modelId"];
const PART_KEYS: [&str; 9] = [
    "kind",
    "value",
    "name",
    "toolId",
    "toolCallId",
    "isComplete",
    "invocationMessage",
    "inlineReference",
    "toolSpecificData",
];

impl LineParser for VsCodeChat {
    fn line(&mut self, val: &Value, _: &Line, _: i64, _: &mut Vec<FeedUpdate>) {
        let new = val.get("v").cloned().unwrap_or(Value::Null);
        let path = val
            .get("k")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        match val.get("kind").and_then(Value::as_u64) {
            Some(0) => {
                self.doc = serde_json::json!({
                    "customTitle": new.get("customTitle"),
                    "requests": new.get("requests").cloned().map_or(Value::Array(vec![]), |mut r| {
                        slim(&mut r, 1);
                        r
                    }),
                });
                self.changed = (0..self.requests()).collect();
            }
            Some(kind @ 1..=3) if is_shown(path) => {
                let start = val.get("i").and_then(Value::as_u64);
                self.edit(kind, path, new, start.map(|i| i as usize));
            }
            _ => {}
        }
    }

    fn flush(&mut self, out: &mut Vec<FeedUpdate>) {
        if self.doc.is_null() || (self.changed.is_empty() && self.workspace.is_none()) {
            return;
        }
        let requests = self.doc.get("requests").and_then(Value::as_array);
        let requests = requests.map_or(&[][..], Vec::as_slice);
        for i in std::mem::take(&mut self.changed) {
            if let Some(request) = requests.get(i) {
                self.show(i, request, out);
            }
        }
        let first = requests
            .first()
            .and_then(|r| r.pointer("/message/text"))
            .and_then(Value::as_str);
        let custom = str_of(&self.doc, "customTitle").filter(|t| !t.is_empty());
        out.push(FeedUpdate::Session(
            ProviderKind::Copilot,
            SessionPatch {
                id: self.sid.clone(),
                workspace: self.workspace.take(),
                title: custom.or(first).and_then(clean_title),
                title_final: custom.is_some(),
                ..Default::default()
            },
        ));
    }
}

/// Changes to anything else (drafts, permissions, tool results) are not kept.
fn is_shown(path: &[Value]) -> bool {
    let name = |i: usize| path.get(i).and_then(Value::as_str);
    match name(0) {
        Some("customTitle") => true,
        Some("requests") => {
            name(2).is_none_or(|k| REQUEST_KEYS.contains(&k))
                && (name(2) != Some("response") || name(4).is_none_or(|k| PART_KEYS.contains(&k)))
        }
        _ => false,
    }
}

/// Keep only what is shown. `depth` is the place in the document: 1 is the list of requests, 3 the
/// list of parts, 4 one part.
fn slim(value: &mut Value, depth: usize) {
    match (depth, value) {
        (1 | 3, Value::Array(items)) => items.iter_mut().for_each(|v| slim(v, depth + 1)),
        (2, Value::Object(map)) => {
            map.retain(|k, _| REQUEST_KEYS.contains(&k.as_str()));
            if let Some(response) = map.get_mut("response") {
                slim(response, 3);
            }
        }
        (4, Value::Object(map)) => {
            map.retain(|k, _| PART_KEYS.contains(&k.as_str()));
            if let Some(data) = map.get_mut("toolSpecificData") {
                slim(data, 5);
            }
        }
        // The terminal data of a call also holds its output (`D-011`).
        (5, Value::Object(map)) => map.retain(|k, _| k == "kind" || k == "commandLine"),
        _ => {}
    }
}

fn child<'a>(value: &'a mut Value, step: &Value) -> Option<&'a mut Value> {
    match step {
        Value::String(key) => value.get_mut(key.as_str()),
        _ => value.get_mut(step.as_u64()? as usize),
    }
}

fn put(value: &mut Value, step: &Value, new: Value) {
    match (step.as_str(), value) {
        (Some(key), Value::Object(map)) => {
            map.insert(key.to_string(), new);
        }
        (None, list) => {
            if let Some(old) = child(list, step) {
                *old = new;
            } else if let Some(items) = list.as_array_mut() {
                items.push(new);
            }
        }
        _ => {}
    }
}

impl VsCodeChat {
    fn requests(&self) -> usize {
        self.doc
            .get("requests")
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    }

    fn edit(&mut self, kind: u64, path: &[Value], mut new: Value, start: Option<usize>) {
        // Adding to a list leaves each new value one level below the list.
        slim(&mut new, path.len());
        let Some((last, parents)) = path.split_last() else {
            return;
        };
        let mut at = &mut self.doc;
        for step in parents {
            let Some(next) = child(at, step) else { return };
            at = next;
        }
        match kind {
            2 => {
                if child(at, last).is_none_or(|v| !v.is_array()) {
                    put(at, last, Value::Array(vec![]));
                }
                let Some(list) = child(at, last).and_then(Value::as_array_mut) else {
                    return;
                };
                if let Some(start) = start {
                    list.truncate(start);
                }
                match new {
                    Value::Array(items) => list.extend(items),
                    Value::Null => {}
                    one => list.push(one),
                }
            }
            3 => {
                if let (Some(map), Some(key)) = (at.as_object_mut(), last.as_str()) {
                    map.remove(key);
                }
            }
            _ => put(at, last, new),
        }
        match path.get(1).and_then(Value::as_u64) {
            Some(i) => {
                self.changed.insert(i as usize);
            }
            None => self
                .changed
                .extend(start.unwrap_or(0)..self.requests().max(1)),
        }
    }

    fn show(&self, index: usize, request: &Value, out: &mut Vec<FeedUpdate>) {
        let id = str_of(request, "requestId").map_or_else(|| index.to_string(), Into::into);
        let ts = request
            .get("timestamp")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let user = request.pointer("/message/text").and_then(Value::as_str);
        push(
            out,
            text(
                ProviderKind::Copilot,
                &self.sid,
                format!("{id}:user"),
                ts,
                ChatRole::User,
                user.unwrap_or(""),
            ),
        );
        let model = str_of(request, "modelId");
        for (n, (role, body, tool)) in segments(request).into_iter().enumerate() {
            let is_tool = tool.is_some();
            let draft = FeedDraft {
                provider: ProviderKind::Copilot,
                session_id: self.sid.clone(),
                key: format!("{id}:{n}"),
                timestamp: ts,
                role,
                content: body.trim().to_string(),
                metadata: FeedMetadata {
                    model: model.map(Into::into),
                    // Only the request has a time.
                    approximate_time: true,
                    tool,
                    ..Default::default()
                },
            };
            if is_tool || !draft.content.is_empty() {
                out.push(FeedUpdate::Event(draft));
            }
        }
    }
}

/// Parts of an answer: the text comes in many pieces, which are joined until something else appears.
fn segments(request: &Value) -> Vec<(ChatRole, String, Option<ToolInfo>)> {
    let mut out: Vec<(ChatRole, String, Option<ToolInfo>)> = Vec::new();
    let parts = request.get("response").and_then(Value::as_array);
    for part in parts.into_iter().flatten() {
        let (role, piece) = match str_of(part, "kind") {
            None => (
                ChatRole::Assistant,
                str_of(part, "value").unwrap_or("").to_string(),
            ),
            Some("inlineReference") => {
                let name = str_of(part, "name").or_else(|| {
                    part.pointer("/inlineReference/name")
                        .and_then(Value::as_str)
                });
                (
                    ChatRole::Assistant,
                    format!("`{}`", name.unwrap_or("archivo")),
                )
            }
            Some("thinking") => (
                ChatRole::ThinkingSummary,
                str_of(part, "value").unwrap_or("").to_string(),
            ),
            Some("toolInvocationSerialized") => {
                out.push(tool(part));
                continue;
            }
            _ => continue,
        };
        match out.last_mut() {
            Some((last, body, None)) if *last == role => body.push_str(&piece),
            _ => out.push((role, piece, None)),
        }
    }
    out
}

fn tool(part: &Value) -> (ChatRole, String, Option<ToolInfo>) {
    let message = part.get("invocationMessage").unwrap_or(&Value::Null);
    let message = message.as_str().or_else(|| str_of(message, "value"));
    let line = part.pointer("/toolSpecificData/commandLine");
    let command = line.and_then(|c| c.as_str().or_else(|| str_of(c, "original")));
    let done = part.get("isComplete").and_then(Value::as_bool) != Some(false);
    let info = ToolInfo {
        name: str_of(part, "toolId").unwrap_or("tool").to_string(),
        call_id: str_of(part, "toolCallId").map(Into::into),
        command: command.map(Into::into),
        target: None,
        action: None,
        status: if done { "ok" } else { "running" }.into(),
        ended_at_ms: None,
        source: ToolSource::Log,
    };
    let body = message.unwrap_or("").to_string();
    (ChatRole::ToolEvent, body, Some(info))
}

#[cfg(test)]
#[path = "vscode_chat_tests.rs"]
mod tests;
