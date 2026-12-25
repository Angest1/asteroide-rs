//! OpenCode, and the API providers used through it such as DeepSeek and OpenRouter (`D-017`).
//! `~/.local/share/opencode/opencode.db` (SQLite in WAL mode). Two layouts coexist: messages with
//! all their content, and messages split in parts. Tool output is left inside the database.

use asteroide_domain::feed::{ChatRole, ToolSource};
use asteroide_domain::radar::ProviderKind;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::{push, str_of, text};
use crate::feed::telemetry::push_telemetry;
use crate::feed::{ChatLogAdapter, FeedUpdate, SessionPatch, SourceState, WatchPath};
use crate::parsers::{clean_title, parse_opencode_part};
use crate::scanner::{open_read_only, sqlite_stamp};

/// Fields of a part, without the output of its tool (`D-011`). `X` is the JSON to read.
const PART: &str = "json_object(
    'type', json_extract(X, '$.type'), 'text', json_extract(X, '$.text'),
    'synthetic', json_extract(X, '$.synthetic'), 'tool', json_extract(X, '$.tool'),
    'name', json_extract(X, '$.name'),
    'callID', COALESCE(json_extract(X, '$.callID'), json_extract(X, '$.id')),
    'time', json_extract(X, '$.time'),
    'state', json_object('status', json_extract(X, '$.state.status'),
        'input', json_extract(X, '$.state.input'), 'time', json_extract(X, '$.state.time'),
        'metadata', json_object('exit', json_extract(X, '$.state.metadata.exit'))))";

/// These sessions are looked at on every change; the others only when their date changes.
const ALWAYS: usize = 5;

const SESSIONS: [&str; 2] = [
    "SELECT id, directory, title, parent_id, model,
            MAX(time_updated, COALESCE(time_busy, 0), COALESCE(time_idle, 0)) AS changed
     FROM session_v2 WHERE changed > ?1 ORDER BY changed DESC LIMIT 40",
    "SELECT id, directory, title, parent_id, model, time_updated
     FROM session WHERE time_updated > ?1 ORDER BY time_updated DESC LIMIT 40",
];

pub struct OpencodeAdapter {
    db: PathBuf,
    stamp: (u64, i64),
    /// Last part read and last date of the session.
    seen: HashMap<String, (i64, i64)>,
}

struct Session {
    id: String,
    directory: Option<String>,
    title: Option<String>,
    parent: Option<String>,
    model: Option<String>,
    changed: i64,
}

/// One text, thought or tool of a message.
struct Part {
    key: String,
    is_user: bool,
    created: i64,
    updated: i64,
    data: String,
    model: Option<String>,
}

impl OpencodeAdapter {
    pub fn new(home: &Path) -> Self {
        let dir = home.join(".local").join("share").join("opencode");
        Self {
            db: dir.join("opencode.db"),
            stamp: (0, 0),
            seen: HashMap::new(),
        }
    }

    fn read(
        &mut self,
        conn: &Connection,
        cutoff_ms: i64,
        out: &mut Vec<FeedUpdate>,
    ) -> rusqlite::Result<()> {
        let mut done: Vec<String> = Vec::new();
        let mut worked = Err(rusqlite::Error::InvalidQuery);
        for sql in SESSIONS {
            let sessions = match list_sessions(conn, sql, cutoff_ms) {
                Ok(list) => list,
                // Each version has one of the two tables, or both.
                Err(e) if is_busy(&e) => return Err(e),
                Err(_) => continue,
            };
            worked = Ok(());
            for (i, s) in sessions.into_iter().enumerate() {
                let known = self.seen.get(&s.id).copied();
                if done.contains(&s.id)
                    || (i >= ALWAYS && known.is_some_and(|(_, changed)| changed == s.changed))
                {
                    continue;
                }
                done.push(s.id.clone());
                let since = known.map_or(cutoff_ms, |(last, _)| last);
                let parts = read_parts(conn, &s.id, since)?;
                let last = parts.iter().map(|p| p.updated).max().unwrap_or(since);
                self.seen.insert(s.id.clone(), (last.max(since), s.changed));
                if !parts.is_empty() {
                    show(s, parts, out);
                }
            }
        }
        worked
    }
}

fn is_busy(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

fn list_sessions(conn: &Connection, sql: &str, cutoff: i64) -> rusqlite::Result<Vec<Session>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([cutoff], |r| {
        Ok(Session {
            id: r.get(0)?,
            directory: r.get(1)?,
            title: r.get(2)?,
            parent: r.get(3)?,
            model: r.get(4)?,
            changed: r.get(5)?,
        })
    })?;
    rows.collect()
}

/// Both layouts can hold the same conversation with other ids, so only one is read.
fn read_parts(conn: &Connection, session: &str, since: i64) -> rusqlite::Result<Vec<Part>> {
    let whole = conn
        .prepare_cached("SELECT EXISTS (SELECT 1 FROM session_message WHERE session_id = ?1)")
        .and_then(|mut s| s.query_row([session], |r| r.get::<_, bool>(0)))
        .unwrap_or(false);
    if !whole {
        let sql = format!(
            "SELECT p.id, json_extract(m.data, '$.role') = 'user', p.time_created, p.time_updated,
                    {}, json_extract(m.data, '$.modelID')
             FROM part p JOIN message m ON m.id = p.message_id
             WHERE p.session_id = ?1 AND p.time_updated >= ?2
             ORDER BY p.time_updated DESC LIMIT 500",
            PART.replace('X', "p.data")
        );
        return query_parts(conn, &sql, session, since);
    }
    let sql = format!(
        "SELECT m.id || ':' || COALESCE(e.key, 0), m.type = 'user', m.time_created, m.time_updated,
                CASE m.type
                  WHEN 'user' THEN json_object('type', 'text', 'text', json_extract(m.data, '$.text'))
                  WHEN 'compaction' THEN json_object('type', 'compaction')
                  ELSE {} END,
                json_extract(m.data, '$.model.id')
         FROM (SELECT * FROM session_message
               WHERE session_id = ?1 AND time_updated >= ?2
                 AND type IN ('user', 'assistant', 'compaction')
               ORDER BY seq DESC LIMIT 200) m
         LEFT JOIN json_each(m.data, '$.content') e ON m.type = 'assistant'
         ORDER BY m.seq, e.key",
        PART.replace('X', "e.value")
    );
    let mut parts = query_parts(conn, &sql, session, since)?;
    // Some versions keep the content of the message being written in its own table.
    let sql = format!(
        "SELECT p.message_id || ':' || p.ordinal, 0, p.time_created, p.time_updated, {}, NULL
         FROM session_part p WHERE p.session_id = ?1 AND p.time_updated >= ?2
         ORDER BY p.time_updated DESC LIMIT 500",
        PART.replace('X', "p.data")
    );
    match query_parts(conn, &sql, session, since) {
        Ok(more) => parts.extend(more),
        Err(e) if is_busy(&e) => return Err(e),
        Err(_) => {}
    }
    Ok(parts)
}

fn query_parts(
    conn: &Connection,
    sql: &str,
    session: &str,
    since: i64,
) -> rusqlite::Result<Vec<Part>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map(params![session, since], |r| {
        Ok(Part {
            key: r.get(0)?,
            is_user: r.get::<_, Option<bool>>(1)?.unwrap_or(false),
            created: r.get(2)?,
            updated: r.get(3)?,
            data: r.get(4)?,
            model: r.get(5)?,
        })
    })?;
    // A damaged row does not hide the others.
    let mut parts = Vec::new();
    for row in rows {
        match row {
            Err(e) if is_busy(&e) => return Err(e),
            Err(_) => {}
            Ok(part) => parts.push(part),
        }
    }
    Ok(parts)
}

fn show(session: Session, mut parts: Vec<Part>, out: &mut Vec<FeedUpdate>) {
    parts.sort_by_key(|p| p.created);
    let sid = format!("opencode:{}", session.id);
    let model: Value = session
        .model
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(Value::Null);
    let api = str_of(&model, "providerID").map(str::to_lowercase);
    out.push(FeedUpdate::Session(
        ProviderKind::Opencode,
        SessionPatch {
            id: sid.clone(),
            workspace: session.directory.filter(|d| !d.is_empty()),
            title: session.title.as_deref().and_then(clean_title),
            title_final: true,
            parent: session.parent.map(|p| format!("opencode:{p}")),
            api_provider: api.clone(),
        },
    ));
    for part in parts {
        let Ok(data) = serde_json::from_str::<Value>(&part.data) else {
            continue;
        };
        // Text added by the tool, not written by the person.
        if data.get("synthetic").is_some_and(|v| *v == true || *v == 1) {
            continue;
        }
        let time = |name: &str| {
            data.pointer(&format!("/time/{name}"))
                .and_then(Value::as_i64)
        };
        let ts = time("created")
            .or_else(|| time("start"))
            .unwrap_or(part.created);
        let body = str_of(&data, "text").unwrap_or("");
        let (role, body) = match str_of(&data, "type") {
            Some("text") if part.is_user => (ChatRole::User, body),
            Some("text") => (ChatRole::Assistant, body),
            Some("reasoning") => (ChatRole::ThinkingSummary, body),
            Some("compaction") => (ChatRole::System, "Conversación resumida por OpenCode."),
            Some("tool") => {
                let events =
                    parse_opencode_part(&part.data, Some(&part.key), &session.id, "", part.updated);
                push_telemetry(events, ToolSource::Log, &part.key, out);
                continue;
            }
            _ => continue,
        };
        let mut draft = text(ProviderKind::Opencode, &sid, part.key, ts, role, body);
        if let Some(d) = draft.as_mut().filter(|d| d.role != ChatRole::User) {
            d.metadata.model = part.model;
            d.metadata.api_provider.clone_from(&api);
        }
        push(out, draft);
    }
}

impl ChatLogAdapter for OpencodeAdapter {
    fn provider(&self) -> ProviderKind {
        ProviderKind::Opencode
    }

    fn label(&self) -> &'static str {
        "OpenCode"
    }

    fn watch_paths(&self) -> Vec<WatchPath> {
        self.db
            .parent()
            .map(|path| WatchPath {
                path: path.to_path_buf(),
                recursive: false,
            })
            .into_iter()
            .collect()
    }

    fn poll(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) -> SourceState {
        let stamp = sqlite_stamp(&self.db);
        if stamp == self.stamp && stamp.0 > 0 {
            return SourceState::Ready;
        }
        let Some(conn) = open_read_only(&self.db) else {
            return SourceState::Unavailable;
        };
        match self.read(&conn, cutoff_ms, out) {
            Ok(()) => {
                self.stamp = stamp;
                SourceState::Ready
            }
            Err(e) if is_busy(&e) => SourceState::Ready,
            Err(_) => SourceState::Unavailable,
        }
    }
}

#[cfg(test)]
#[path = "opencode_tests.rs"]
mod tests;
