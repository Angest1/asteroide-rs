//! Cursor, the editor: `Cursor/User/globalStorage/state.vscdb` (SQLite in WAL mode).
//! Only `composerHeaders` and the chat keys of `cursorDiskKV` are read. `ItemTable` holds sign-in
//! tokens and no query names it.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::cursor::Claimed;
use super::vscode_chat::workspace_of_storage;
use super::{push, str_of, text};
use crate::feed::telemetry::push_telemetry;
use crate::feed::{ChatLogAdapter, FeedUpdate, SessionPatch, SourceState, WatchPath};
use crate::parsers::{clean_title, parse_ts_ms, tool_call_event};
use crate::scanner::{open_read_only, sqlite_stamp};

/// The last messages can still change while the answer is written.
const REREAD: usize = 12;
const MAX_BUBBLES: usize = 500;
/// These conversations are looked at on every change; the others only when their date changes.
const ALWAYS: usize = 5;

const HEADERS: &str = "SELECT composerId, workspaceId, COALESCE(lastUpdatedAt, createdAt),
        json_extract(value, '$.name')
 FROM composerHeaders WHERE COALESCE(lastUpdatedAt, createdAt) > ?1
 ORDER BY COALESCE(lastUpdatedAt, createdAt) DESC LIMIT 30";
const BUBBLES: &str = "SELECT json_extract(CAST(value AS TEXT), '$.fullConversationHeadersOnly')
 FROM cursorDiskKV WHERE key = ?1";
/// The result of a tool stays inside the database (`D-011`).
const BUBBLE: &str = "SELECT json_object(
        'type', json_extract(CAST(value AS TEXT), '$.type'),
        'text', json_extract(CAST(value AS TEXT), '$.text'),
        'createdAt', json_extract(CAST(value AS TEXT), '$.createdAt'),
        'thinking', json_extract(CAST(value AS TEXT), '$.thinking.text'),
        'tool', json_extract(CAST(value AS TEXT), '$.toolFormerData.name'),
        'status', json_extract(CAST(value AS TEXT), '$.toolFormerData.status'),
        'callId', json_extract(CAST(value AS TEXT), '$.toolFormerData.toolCallId'),
        'params', json_extract(CAST(value AS TEXT), '$.toolFormerData.params'))
 FROM cursorDiskKV WHERE key = ?1";

pub struct CursorIdeAdapter {
    user: PathBuf,
    db: PathBuf,
    claimed: Claimed,
    stamp: (u64, i64),
    composers: HashMap<String, Composer>,
}

#[derive(Default)]
struct Composer {
    updated: i64,
    seen: HashSet<String>,
}

impl CursorIdeAdapter {
    pub fn new(config: &Path, claimed: Claimed) -> Self {
        let user = config.join("Cursor").join("User");
        Self {
            db: user.join("globalStorage").join("state.vscdb"),
            user,
            claimed,
            stamp: (0, 0),
            composers: HashMap::new(),
        }
    }

    fn read(
        &mut self,
        conn: &Connection,
        cutoff_ms: i64,
        out: &mut Vec<FeedUpdate>,
    ) -> rusqlite::Result<()> {
        let mut stmt = conn.prepare_cached(HEADERS)?;
        let rows = stmt.query_map([cutoff_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?;
        for (i, row) in rows.enumerate() {
            let (id, storage, updated, name) = row?;
            let known = self.composers.entry(id.clone()).or_default();
            let first = known.seen.is_empty();
            if i >= ALWAYS && !first && known.updated == updated {
                continue;
            }
            known.updated = updated;
            let before = out.len();
            read_composer(conn, &id, updated, known, out)?;
            if out.len() == before {
                continue;
            }
            if let Ok(mut claimed) = self.claimed.lock() {
                claimed.insert(id.clone());
            }
            let workspace = storage
                .filter(|_| first)
                .and_then(|s| workspace_of_storage(&self.user.join("workspaceStorage").join(s)));
            out.push(FeedUpdate::Session(
                ProviderKind::Cursor,
                SessionPatch {
                    id: format!("cursor:{id}"),
                    workspace,
                    title: name.as_deref().and_then(clean_title),
                    title_final: true,
                    ..Default::default()
                },
            ));
        }
        Ok(())
    }
}

fn read_composer(
    conn: &Connection,
    id: &str,
    updated: i64,
    known: &mut Composer,
    out: &mut Vec<FeedUpdate>,
) -> rusqlite::Result<()> {
    let list: Option<Option<String>> = conn
        .prepare_cached(BUBBLES)?
        .query_row([format!("composerData:{id}")], |r| r.get(0))
        .optional()?;
    let list: Vec<Value> = list
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    let recent = &list[list.len().saturating_sub(MAX_BUBBLES)..];
    let settled = recent.len().saturating_sub(REREAD);
    let mut stmt = conn.prepare_cached(BUBBLE)?;
    for (i, header) in recent.iter().enumerate() {
        let Some(bubble) = str_of(header, "bubbleId") else {
            continue;
        };
        if i < settled && known.seen.contains(bubble) {
            continue;
        }
        let row: Option<String> = stmt
            .query_row(params![format!("bubbleId:{id}:{bubble}")], |r| r.get(0))
            .optional()?;
        let Some(value) = row.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
            continue;
        };
        known.seen.insert(bubble.to_string());
        show(&value, &format!("cursor:{id}"), bubble, updated, out);
    }
    Ok(())
}

fn show(value: &Value, sid: &str, bubble: &str, updated: i64, out: &mut Vec<FeedUpdate>) {
    let created = value.get("createdAt").filter(|v| !v.is_null());
    let ts = parse_ts_ms(created, updated);
    let role = if value.get("type").and_then(Value::as_i64) == Some(1) {
        ChatRole::User
    } else {
        ChatRole::Assistant
    };
    for (part, role) in [("thinking", ChatRole::ThinkingSummary), ("text", role)] {
        let mut draft = text(
            ProviderKind::Cursor,
            sid,
            format!("{bubble}:{part}"),
            ts,
            role,
            str_of(value, part).unwrap_or(""),
        );
        if let Some(d) = &mut draft {
            d.metadata.approximate_time = created.is_none();
        }
        push(out, draft);
    }
    if let Some(name) = str_of(value, "tool") {
        let input = str_of(value, "params")
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or(Value::Null);
        let call = str_of(value, "callId").unwrap_or(bubble).to_string();
        let mut ev = tool_call_event(sid, ProviderKind::Cursor, ts, name, &input, Some(call));
        ev.status = Some(
            match str_of(value, "status") {
                Some("error" | "cancelled" | "rejected") => "error",
                Some("completed") => "ok",
                _ => "running",
            }
            .into(),
        );
        push_telemetry(vec![ev], ToolSource::Log, bubble, out);
    }
}

impl ChatLogAdapter for CursorIdeAdapter {
    fn provider(&self) -> ProviderKind {
        ProviderKind::Cursor
    }

    fn label(&self) -> &'static str {
        "Cursor IDE"
    }

    fn watch_paths(&self) -> Vec<WatchPath> {
        vec![WatchPath {
            path: self.user.join("globalStorage"),
            recursive: false,
        }]
    }

    fn poll(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) -> SourceState {
        let stamp = sqlite_stamp(&self.db);
        if stamp == self.stamp && stamp.0 > 0 {
            return SourceState::Ready;
        }
        let Some(conn) = open_read_only(&self.db) else {
            return SourceState::Unavailable;
        };
        // A busy database is tried again; another format leaves the source without data.
        match self.read(&conn, cutoff_ms, out) {
            Ok(()) => {
                self.stamp = stamp;
                SourceState::Ready
            }
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
                SourceState::Ready
            }
            Err(_) => SourceState::Unavailable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{poll, shown, write};
    use super::*;
    use crate::feed::store::FeedStore;

    fn database(path: &Path) -> Connection {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE ItemTable (key TEXT, value BLOB);
             INSERT INTO ItemTable VALUES ('cursorAuth/accessToken', 'TOKEN');
             CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
             CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT,
               createdAt INTEGER, lastUpdatedAt INTEGER, value TEXT);
             INSERT INTO composerHeaders VALUES ('c1', 'w1', 1, 1766656800000, '{\"name\":\"Mi chat\"}');",
        )
        .unwrap();
        conn
    }

    fn put(conn: &Connection, key: &str, json: &str) {
        conn.execute(
            "INSERT INTO cursorDiskKV VALUES (?1, CAST(?2 AS BLOB))",
            [key, json],
        )
        .unwrap();
    }

    #[test]
    fn reads_only_chats_and_follows_a_message_while_it_grows() {
        let config = tempfile::tempdir().unwrap();
        let user = config.path().join("Cursor/User");
        write(
            &user.join("workspaceStorage/w1/workspace.json"),
            r#"{"folder":"file:///e%3A/demo"}"#,
        );
        let conn = database(&user.join("globalStorage/state.vscdb"));
        put(
            &conn,
            "composerData:c1",
            r#"{"fullConversationHeadersOnly":[{"bubbleId":"b1","type":1},{"bubbleId":"b2","type":2}]}"#,
        );
        put(
            &conn,
            "bubbleId:c1:b1",
            r#"{"type":1,"text":"Busca foo","createdAt":"2026-12-25T10:00:00Z"}"#,
        );
        put(
            &conn,
            "bubbleId:c1:b2",
            r#"{"type":2,"text":"Bus","thinking":{"text":"Pienso"},"createdAt":"2026-12-25T10:00:01Z","toolFormerData":{"name":"read_file_v2","status":"completed","toolCallId":"t","params":"{\"targetFile\":\"a.rs\"}","result":"SALIDA"}}"#,
        );
        let claimed = Claimed::default();
        let mut adapter = CursorIdeAdapter::new(config.path(), Arc::clone(&claimed));
        let mut store = FeedStore::default();
        let events = poll(&mut adapter, &mut store);
        assert_eq!(
            shown(&events),
            [
                (ChatRole::User, "Busca foo".to_string()),
                (ChatRole::ThinkingSummary, "Pienso".into()),
                (ChatRole::Assistant, "Bus".into()),
                (ChatRole::ToolEvent, "read_file_v2 a.rs [ok]".into()),
            ]
        );
        let all = format!("{events:?}");
        assert!(!all.contains("SALIDA") && !all.contains("TOKEN"));
        let session = store.session("cursor:c1").unwrap();
        assert_eq!(session.workspace, "e:\\demo");
        assert_eq!(session.title.as_deref(), Some("Mi chat"));
        assert!(claimed.lock().unwrap().contains("c1"));

        // The writer keeps its connection open: only the WAL file changes.
        put(
            &conn,
            "bubbleId:c1:b2",
            r#"{"type":2,"text":"Buscando foo","thinking":{"text":"Pienso"},"createdAt":"2026-12-25T10:00:01Z"}"#,
        );
        assert_eq!(
            shown(&poll(&mut adapter, &mut store)),
            [(ChatRole::Assistant, "Buscando foo".to_string())]
        );
    }

    #[test]
    fn another_format_is_unavailable() {
        let config = tempfile::tempdir().unwrap();
        let db = config.path().join("Cursor/User/globalStorage/state.vscdb");
        let mut out = Vec::new();
        let mut poll =
            || CursorIdeAdapter::new(config.path(), Claimed::default()).poll(0, &mut out);
        assert_eq!(poll(), SourceState::Unavailable);
        write(&db, "this is not a database");
        assert_eq!(poll(), SourceState::Unavailable);
        assert!(out.is_empty());
    }

    use std::sync::Arc;
}
