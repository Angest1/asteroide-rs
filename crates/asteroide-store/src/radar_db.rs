use asteroide_domain::radar::{
    AgentPhase, FileAction, ProviderKind, RadarSession, SessionOrigin, TelemetryEvent,
    TelemetryEventKind, STATUS_BACKGROUND,
};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags, Row, Transaction};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::error::StoreResult;
use crate::prefs::PrefsStore;

#[derive(Debug, Clone, Default)]
pub struct RadarHistoryQuery {
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub provider: Option<ProviderKind>,
    pub workspace_contains: Option<String>,
    pub session_id: Option<String>,
    /// Only calls that have not finished.
    pub running_only: bool,
    pub limit: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTouchSummary {
    pub file_path: String,
    pub action: FileAction,
    pub touch_count: u64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub session: RadarSession,
    pub events: Vec<TelemetryEvent>,
    pub file_touches: Vec<FileTouchSummary>,
}

/// SQLite WAL repository for Live Radar telemetry (`%LOCALAPPDATA%\AsteroIDE\radar.db`).
/// Enforces WAL mode, `busy_timeout = 5000`, `foreign_keys = ON`, single writer mutex (`OPS-05.4`),
/// covering indexes (`OPS-05.18`), startup stale-session recovery (`OPS-05.17`), and mandatory
/// secret redaction before insert (`D-007`).
#[derive(Clone)]
pub struct RadarDb {
    path: PathBuf,
    pub(crate) writer: Arc<Mutex<Connection>>,
    pub(crate) usage_version: Arc<AtomicU64>,
}

impl RadarDb {
    pub fn default_path() -> PathBuf {
        PrefsStore::default_app_data_dir().join("radar.db")
    }

    pub fn open_default() -> StoreResult<Self> {
        Self::open(Self::default_path())
    }

    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "cache_size", -4000i64)?;
        conn.pragma_update(None, "mmap_size", 8_388_608i64)?;

        let db = Self {
            path,
            writer: Arc::new(Mutex::new(conn)),
            usage_version: Arc::new(AtomicU64::new(0)),
        };
        db.migrate()?;
        Ok(db)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn usage_version(&self) -> u64 {
        self.usage_version.load(Ordering::Relaxed)
    }

    /// Lightweight query of distinct workspace paths seen since `since_ms` (avoids building a full snapshot).
    pub fn list_recent_workspaces(&self, since_ms: i64, limit: usize) -> StoreResult<Vec<String>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT workspace_path FROM radar_sessions
             WHERE last_activity_ms >= ?1 AND workspace_path != ''
             ORDER BY last_activity_ms DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![since_ms, limit.min(200) as i64], |r| {
            r.get::<_, String>(0)
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    /// Returns true if `canonical` matches a file path recorded in `radar_file_touches`
    /// or `radar_events` (case-insensitive, normalized `/` separators, stripping Windows `\\?\`).
    pub fn has_observed_file(&self, canonical: &Path) -> StoreResult<bool> {
        let raw = canonical.to_string_lossy();
        let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
        let norm = stripped.replace('\\', "/").to_ascii_lowercase();
        if norm.is_empty() {
            return Ok(false);
        }
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let in_touches = match conn
            .prepare_cached(
                "SELECT 1 FROM radar_file_touches
                 WHERE LOWER(REPLACE(file_path, '\\', '/')) = ?1
                 LIMIT 1",
            )?
            .query_row(params![norm], |r| r.get::<_, i64>(0))
        {
            Ok(_) => true,
            Err(rusqlite::Error::QueryReturnedNoRows) => false,
            Err(e) => return Err(e.into()),
        };
        if in_touches {
            return Ok(true);
        }
        let in_events = match conn
            .prepare_cached(
                "SELECT 1 FROM radar_events
                 WHERE target_path IS NOT NULL
                   AND LOWER(REPLACE(target_path, '\\', '/')) = ?1
                 LIMIT 1",
            )?
            .query_row(params![norm], |r| r.get::<_, i64>(0))
        {
            Ok(_) => true,
            Err(rusqlite::Error::QueryReturnedNoRows) => false,
            Err(e) => return Err(e.into()),
        };
        Ok(in_events)
    }

    fn migrate(&self) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS radar_sessions (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                workspace_path TEXT NOT NULL,
                title TEXT NOT NULL,
                model TEXT,
                current_phase TEXT NOT NULL,
                active_tool TEXT,
                active INTEGER NOT NULL DEFAULT 0,
                started_at_ms INTEGER NOT NULL,
                last_activity_ms INTEGER NOT NULL,
                total_events INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS radar_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES radar_sessions(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                workspace_path TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                phase TEXT NOT NULL,
                kind TEXT NOT NULL,
                tool_name TEXT,
                target_path TEXT,
                file_action TEXT,
                command_summary TEXT,
                detail_redacted TEXT,
                status TEXT
            );

            CREATE TABLE IF NOT EXISTS radar_file_touches (
                session_id TEXT NOT NULL REFERENCES radar_sessions(id) ON DELETE CASCADE,
                file_path TEXT NOT NULL,
                action TEXT NOT NULL,
                touch_count INTEGER NOT NULL DEFAULT 1,
                first_seen_ms INTEGER NOT NULL,
                last_seen_ms INTEGER NOT NULL,
                PRIMARY KEY (session_id, file_path, action)
            );

            CREATE TABLE IF NOT EXISTS radar_cursor_offsets (
                source_path TEXT PRIMARY KEY,
                byte_offset INTEGER NOT NULL,
                mtime_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_radar_events_time
                ON radar_events(timestamp_ms DESC, provider);
            CREATE INDEX IF NOT EXISTS idx_radar_events_session_time
                ON radar_events(session_id, timestamp_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_radar_sessions_activity
                ON radar_sessions(last_activity_ms DESC, provider);
            CREATE INDEX IF NOT EXISTS idx_radar_file_touches_path
                ON radar_file_touches(file_path, last_seen_ms DESC);
            "#,
        )?;

        let now = Utc::now().timestamp_millis();
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (1, ?1)",
            params![now],
        )?;
        // Version 2 (`ADR-0005`) only adds nullable columns and tables: older binaries keep working.
        for (table, column, sql_type) in [
            ("radar_events", "call_id", "TEXT"),
            ("radar_events", "ended_at_ms", "INTEGER"),
            ("radar_sessions", "parent_session_id", "TEXT"),
            ("radar_sessions", "origin", "TEXT"),
            ("radar_sessions", "pid", "INTEGER"),
        ] {
            let exists = conn
                .prepare(&format!("PRAGMA table_info({table})"))?
                .query_map([], |r| r.get::<_, String>(1))?
                .flatten()
                .any(|name| name == column);
            if !exists {
                conn.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN {column} {sql_type}"
                ))?;
            }
        }
        conn.execute_batch(
            r#"
            CREATE INDEX IF NOT EXISTS idx_radar_events_call
                ON radar_events(session_id, call_id) WHERE call_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_radar_events_running
                ON radar_events(session_id) WHERE status = 'running' AND ended_at_ms IS NULL;

            CREATE TABLE IF NOT EXISTS usage_requests (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                session_id TEXT NOT NULL,
                model TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                input_tokens INTEGER NOT NULL,
                output_tokens INTEGER NOT NULL,
                cache_read_tokens INTEGER NOT NULL,
                cache_write_tokens INTEGER NOT NULL,
                reasoning_tokens INTEGER NOT NULL,
                context_window INTEGER,
                cost_usd REAL NOT NULL DEFAULT 0,
                unsplit_tokens INTEGER NOT NULL DEFAULT 0
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS idx_usage_session
                ON usage_requests(session_id, timestamp_ms DESC);

            CREATE TABLE IF NOT EXISTS radar_lease (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                owner TEXT NOT NULL,
                heartbeat_ms INTEGER NOT NULL
            );
            "#,
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (2, ?1)",
            params![now],
        )?;
        // Version 3 (`ADR-0011`) only adds a table and an index.
        conn.execute_batch(crate::limits_db::SCHEMA)?;
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (3, ?1)",
            params![now],
        )?;
        // Titles saved by older versions with the provider's tag.
        conn.execute(
            "UPDATE radar_sessions
             SET title = TRIM(REPLACE(REPLACE(title, '<USER_REQUEST>', ''), char(10), ' '))
             WHERE title LIKE '<USER_REQUEST>%'",
            [],
        )?;
        Ok(())
    }

    /// Only one AsteroIDE process collects at a time. Returns whether `owner` holds the lease.
    pub fn try_acquire_lease(&self, owner: &str, now_ms: i64, ttl_ms: i64) -> StoreResult<bool> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let changed = conn.execute(
            r#"
            INSERT INTO radar_lease (id, owner, heartbeat_ms) VALUES (1, ?1, ?2)
            ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, heartbeat_ms = excluded.heartbeat_ms
            WHERE radar_lease.owner = excluded.owner
               OR radar_lease.heartbeat_ms < excluded.heartbeat_ms - ?3
            "#,
            params![owner, now_ms, ttl_ms],
        )?;
        Ok(changed == 1)
    }

    pub fn release_lease(&self, owner: &str) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute("DELETE FROM radar_lease WHERE owner = ?1", params![owner])?;
        Ok(())
    }

    /// Link a session with its operating system process and with the session that launched it.
    pub fn bind_process(
        &self,
        session_id: &str,
        pid: u32,
        origin: SessionOrigin,
        parent: Option<&str>,
        cwd: Option<&str>,
    ) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute(
            r#"
            UPDATE radar_sessions
            SET pid = ?2, origin = COALESCE(origin, ?3),
                parent_session_id = COALESCE(?4, parent_session_id),
                workspace_path = CASE
                    WHEN ?5 IS NOT NULL AND (workspace_path = '' OR workspace_path LIKE '% Workspace')
                    THEN ?5 ELSE workspace_path END
            WHERE id = ?1
            "#,
            params![session_id, pid, origin.as_str(), parent, cwd],
        )?;
        Ok(())
    }

    /// Corrects the folders that an older version saved wrong. `right` gives the good one, if any.
    pub fn repair_workspaces(&self, right: impl Fn(&str) -> Option<String>) -> StoreResult<usize> {
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let saved: Vec<String> = conn
            .prepare(
                "SELECT workspace_path FROM radar_sessions
                 UNION SELECT workspace_path FROM radar_events",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let tx = conn.transaction()?;
        let mut changed = 0;
        for old in saved {
            let Some(new) = right(&old) else { continue };
            for table in ["radar_sessions", "radar_events"] {
                changed += tx.execute(
                    &format!("UPDATE {table} SET workspace_path = ?2 WHERE workspace_path = ?1"),
                    params![old, new],
                )?;
            }
        }
        tx.commit()?;
        Ok(changed)
    }

    /// Link a session with the one that launched it, without changing a known link.
    pub fn set_parent(&self, session_id: &str, parent: &str) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute(
            "UPDATE radar_sessions SET parent_session_id = ?2
             WHERE id = ?1 AND parent_session_id IS NULL AND id <> ?2",
            params![session_id, parent],
        )?;
        Ok(())
    }

    pub fn set_session_title(&self, session_id: &str, title: &str) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute(
            "UPDATE radar_sessions SET title = ?2 WHERE id = ?1 AND title <> ?2",
            params![session_id, bounded_chars(&redact_secrets(title), 160)],
        )?;
        Ok(())
    }

    /// Calls that have not finished, whatever their age inside `since_ms`.
    pub fn running_events(&self, since_ms: i64) -> StoreResult<Vec<TelemetryEvent>> {
        self.query_events(&RadarHistoryQuery {
            from_ms: Some(since_ms),
            running_only: true,
            limit: 500,
            ..Default::default()
        })
    }

    /// Remove the placeholder of a CLI once its real trace session is known.
    pub fn delete_session(&self, session_id: &str) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute(
            "DELETE FROM radar_sessions WHERE id = ?1",
            params![session_id],
        )?;
        Ok(())
    }

    /// Startup recovery (`OPS-05.17`): any session marked active before a crash/restart becomes idle.
    /// Called by the process that takes the collector lease, never by plain readers.
    pub fn recover_stale_active_sessions(&self) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        conn.execute(
            "UPDATE radar_events SET status = 'unknown', ended_at_ms = timestamp_ms
             WHERE status IN ('running', 'background') AND ended_at_ms IS NULL AND timestamp_ms < ?1",
            params![Utc::now().timestamp_millis() - 86_400_000],
        )?;
        conn.execute(
            "UPDATE radar_sessions SET active = 0, current_phase = 'idle' WHERE active = 1",
            [],
        )?;
        Ok(())
    }

    /// Insert a batch of telemetry events inside a single transaction, enforcing secret redaction before write.
    pub fn record_events(&self, events: &[TelemetryEvent]) -> StoreResult<usize> {
        if events.is_empty() {
            return Ok(0);
        }
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        let mut inserted = 0usize;

        for ev in events {
            if ev.kind == TelemetryEventKind::ToolCompleted {
                close_call(&tx, ev)?;
                continue;
            }
            if ev.kind == TelemetryEventKind::TurnCompleted {
                tx.execute(
                    "UPDATE radar_events SET status = 'ended', ended_at_ms = ?2
                     WHERE session_id = ?1 AND status = 'running' AND ended_at_ms IS NULL",
                    params![ev.session_id, ev.timestamp_ms],
                )?;
            }
            // Providers rewrite titles at any moment: a new title is not activity.
            if ev.status.as_deref() == Some("title") {
                let safe = bounded_chars(&redact_secrets(ev.title.as_deref().unwrap_or("")), 160);
                let known = tx.execute(
                    "UPDATE radar_sessions SET title = ?2 WHERE id = ?1",
                    params![ev.session_id, safe],
                )?;
                if known > 0 {
                    continue;
                }
            }
            let safe_title = ev
                .title
                .as_deref()
                .map(|t| bounded_chars(&redact_secrets(t), 160))
                .unwrap_or_else(|| format!("{} session", ev.provider.display_name()));
            let safe_model = ev.model.as_deref().map(|m| bounded_chars(m, 160));
            let safe_tool = ev
                .tool_name
                .as_deref()
                .map(|t| bounded_chars(&redact_secrets(t), 120));
            let safe_target = ev
                .target_path
                .as_deref()
                .map(|p| bounded_chars(&redact_secrets(p), 1000));
            let safe_cmd = ev
                .command_summary
                .as_deref()
                .map(|c| bounded_chars(&redact_secrets(c), 2000));
            let safe_detail = ev
                .detail_redacted
                .as_deref()
                .map(|d| bounded_chars(&redact_secrets(d), 1200));
            let safe_status = ev.status.as_deref().map(|s| bounded_chars(s, 40));
            if let Some(call_id) = &ev.call_id {
                let known: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM radar_events WHERE session_id = ?1 AND call_id = ?2
                     AND command_summary IS ?3 AND target_path IS ?4)",
                    params![ev.session_id, call_id, safe_cmd, safe_target],
                    |r| r.get(0),
                )?;
                if known {
                    continue;
                }
            }
            let active_flag = i64::from(!matches!(ev.phase, AgentPhase::Idle | AgentPhase::Error));

            tx.execute(
                r#"
                INSERT INTO radar_sessions (
                    id, provider, workspace_path, title, model, current_phase, active_tool, active,
                    started_at_ms, last_activity_ms, total_events, parent_session_id, origin
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, 1, ?11, ?12)
                ON CONFLICT(id) DO UPDATE SET
                    -- A `cd` into a subfolder is still the same project.
                    workspace_path = CASE
                        WHEN excluded.workspace_path = '' THEN radar_sessions.workspace_path
                        WHEN radar_sessions.workspace_path != '' AND LOWER(REPLACE(substr(excluded.workspace_path, 1, length(radar_sessions.workspace_path) + 1), '\', '/'))
                            = LOWER(REPLACE(radar_sessions.workspace_path, '\', '/')) || '/' THEN radar_sessions.workspace_path
                        ELSE excluded.workspace_path END,
                    title = CASE WHEN ?10 = 1 THEN excluded.title ELSE radar_sessions.title END,
                    model = COALESCE(excluded.model, radar_sessions.model),
                    current_phase = excluded.current_phase,
                    active_tool = excluded.active_tool,
                    parent_session_id = COALESCE(radar_sessions.parent_session_id, excluded.parent_session_id),
                    origin = COALESCE(radar_sessions.origin, excluded.origin),
                    active = excluded.active,
                    started_at_ms = MIN(radar_sessions.started_at_ms, excluded.started_at_ms),
                    last_activity_ms = MAX(radar_sessions.last_activity_ms, excluded.last_activity_ms),
                    total_events = radar_sessions.total_events + 1
                "#,
                params![
                    ev.session_id,
                    ev.provider.as_str(),
                    ev.workspace_path,
                    safe_title,
                    safe_model,
                    ev.phase.as_str(),
                    safe_tool,
                    active_flag,
                    ev.timestamp_ms,
                    i64::from(ev.title.is_some()),
                    ev.parent_session_id,
                    ev.origin.map(SessionOrigin::as_str),
                ],
            )?;

            tx.execute(
                r#"
                INSERT INTO radar_events (
                    session_id, provider, workspace_path, timestamp_ms, phase, kind,
                    tool_name, target_path, file_action, command_summary, detail_redacted, status,
                    call_id, ended_at_ms
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                "#,
                params![
                    ev.session_id,
                    ev.provider.as_str(),
                    ev.workspace_path,
                    ev.timestamp_ms,
                    ev.phase.as_str(),
                    ev.kind.as_str(),
                    safe_tool,
                    safe_target,
                    ev.file_action.map(|a| a.as_str()),
                    safe_cmd,
                    safe_detail,
                    safe_status,
                    ev.call_id,
                    ev.ended_at_ms,
                ],
            )?;

            if let (Some(target_path), Some(action)) = (&safe_target, ev.file_action) {
                tx.execute(
                    r#"
                    INSERT INTO radar_file_touches (
                        session_id, file_path, action, touch_count, first_seen_ms, last_seen_ms
                    )
                    VALUES (?1, ?2, ?3, 1, ?4, ?4)
                    ON CONFLICT(session_id, file_path, action) DO UPDATE SET
                        touch_count = radar_file_touches.touch_count + 1,
                        first_seen_ms = MIN(radar_file_touches.first_seen_ms, excluded.first_seen_ms),
                        last_seen_ms = MAX(radar_file_touches.last_seen_ms, excluded.last_seen_ms)
                    "#,
                    params![ev.session_id, target_path, action.as_str(), ev.timestamp_ms],
                )?;
            }

            inserted += 1;
        }

        tx.commit()?;
        Ok(inserted)
    }

    pub fn get_cursor(&self, source_path: &str) -> StoreResult<Option<(u64, i64)>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            "SELECT byte_offset, mtime_ms FROM radar_cursor_offsets WHERE source_path = ?1",
        )?;
        let mut rows = stmt.query(params![source_path])?;
        if let Some(row) = rows.next()? {
            let offset: i64 = row.get(0)?;
            let mtime: i64 = row.get(1)?;
            Ok(Some((offset.max(0) as u64, mtime)))
        } else {
            Ok(None)
        }
    }

    pub fn set_cursor(
        &self,
        source_path: &str,
        byte_offset: u64,
        mtime_ms: i64,
    ) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let now = Utc::now().timestamp_millis();
        let mut stmt = conn.prepare_cached(
            r#"
            INSERT INTO radar_cursor_offsets (source_path, byte_offset, mtime_ms, updated_at_ms)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(source_path) DO UPDATE SET
                byte_offset = excluded.byte_offset,
                mtime_ms = excluded.mtime_ms,
                updated_at_ms = excluded.updated_at_ms
            "#,
        )?;
        stmt.execute(params![source_path, byte_offset as i64, mtime_ms, now])?;
        Ok(())
    }

    pub fn list_sessions(&self, since_ms: i64, limit: usize) -> StoreResult<Vec<RadarSession>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT id, provider, workspace_path, title, model, current_phase, active_tool, active,
                   started_at_ms, last_activity_ms, total_events, parent_session_id, origin, pid
            FROM radar_sessions
            WHERE last_activity_ms >= ?1
            ORDER BY last_activity_ms DESC
            LIMIT ?2
            "#,
        )?;
        let rows = stmt.query_map(params![since_ms, limit.min(500) as i64], session_from_row)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn query_events(&self, q: &RadarHistoryQuery) -> StoreResult<Vec<TelemetryEvent>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let limit = if q.limit == 0 { 500 } else { q.limit.min(5000) } as i64;
        let from_ms = q.from_ms.unwrap_or(0);
        let to_ms = q.to_ms.unwrap_or(i64::MAX);
        let provider_filter = q.provider.map(|p| p.as_str().to_string());
        let workspace_like = q
            .workspace_contains
            .as_ref()
            .filter(|w| !w.trim().is_empty())
            .map(|w| format!("%{}%", w.trim()));

        let mut stmt = conn.prepare_cached(
            r#"
            SELECT session_id, provider, workspace_path, timestamp_ms, phase, kind,
                   tool_name, target_path, file_action, command_summary, detail_redacted, status,
                   call_id, ended_at_ms
            FROM radar_events
            WHERE timestamp_ms >= ?1
              AND timestamp_ms <= ?2
              AND (?3 IS NULL OR provider = ?3)
              AND (?4 IS NULL OR workspace_path LIKE ?4)
              AND (?5 IS NULL OR session_id = ?5)
              AND (?7 = 0 OR (status IN ('running', 'background') AND ended_at_ms IS NULL))
            ORDER BY timestamp_ms DESC, id DESC
            LIMIT ?6
            "#,
        )?;
        let rows = stmt.query_map(
            params![
                from_ms,
                to_ms,
                provider_filter,
                workspace_like,
                q.session_id,
                limit,
                q.running_only
            ],
            |row| {
                let provider_str: String = row.get(1)?;
                let phase_str: String = row.get(4)?;
                let kind_str: String = row.get(5)?;
                let action_str: Option<String> = row.get(8)?;
                let session_id: String = row.get(0)?;
                let workspace: String = row.get(2)?;
                let mut ev = TelemetryEvent::new(
                    session_id,
                    ProviderKind::from_str_id(&provider_str).unwrap_or(ProviderKind::Orchestrator),
                    workspace,
                    row.get(3)?,
                    AgentPhase::from_str_id(&phase_str),
                    parse_event_kind(&kind_str),
                );
                ev.tool_name = row.get(6)?;
                ev.target_path = row.get(7)?;
                ev.file_action = action_str.as_deref().map(FileAction::from_str_id);
                ev.command_summary = row.get(9)?;
                ev.detail_redacted = row.get(10)?;
                ev.status = row.get(11)?;
                ev.call_id = row.get(12)?;
                ev.ended_at_ms = row.get(13)?;
                Ok(ev)
            },
        )?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_session_detail(&self, session_id: &str) -> StoreResult<Option<SessionDetail>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT id, provider, workspace_path, title, model, current_phase, active_tool, active,
                   started_at_ms, last_activity_ms, total_events, parent_session_id, origin, pid
            FROM radar_sessions
            WHERE id = ?1
            "#,
        )?;
        let mut rows = stmt.query(params![session_id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let session = session_from_row(row)?;
        drop(rows);
        drop(stmt);

        let mut touch_stmt = conn.prepare(
            r#"
            SELECT file_path, action, touch_count, first_seen_ms, last_seen_ms
            FROM radar_file_touches
            WHERE session_id = ?1
            ORDER BY last_seen_ms DESC
            LIMIT 250
            "#,
        )?;
        let file_touches = touch_stmt
            .query_map(params![session_id], |r| {
                let action_str: String = r.get(1)?;
                let count: i64 = r.get(2)?;
                Ok(FileTouchSummary {
                    file_path: r.get(0)?,
                    action: FileAction::from_str_id(&action_str),
                    touch_count: count.max(0) as u64,
                    first_seen_ms: r.get(3)?,
                    last_seen_ms: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(touch_stmt);
        drop(conn);

        let events = self.query_events(&RadarHistoryQuery {
            session_id: Some(session_id.to_string()),
            limit: 300,
            ..Default::default()
        })?;

        Ok(Some(SessionDetail {
            session,
            events,
            file_touches,
        }))
    }

    /// Prune events and sessions older than `retention_days` (`D-008`).
    pub fn prune_older_than_days(&self, retention_days: u32) -> StoreResult<usize> {
        let days = i64::from(retention_days.max(1));
        let cutoff_ms = Utc::now().timestamp_millis() - days * 86_400_000;
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        let deleted_events = tx.execute(
            "DELETE FROM radar_events WHERE timestamp_ms < ?1",
            params![cutoff_ms],
        )?;
        tx.execute(
            "DELETE FROM radar_sessions WHERE last_activity_ms < ?1",
            params![cutoff_ms],
        )?;
        tx.execute(
            "DELETE FROM limit_readings WHERE observed_at_ms < ?1",
            params![cutoff_ms],
        )?;
        tx.commit()?;
        Ok(deleted_events)
    }

    /// Clear all historical telemetry cleanly (keeps cursor offsets optional or resets them).
    pub fn clear_all(&self) -> StoreResult<()> {
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM radar_events", [])?;
        tx.execute("DELETE FROM radar_file_touches", [])?;
        tx.execute("DELETE FROM radar_sessions", [])?;
        tx.execute("DELETE FROM limit_readings", [])?;
        // The token ledger is kept, so its read positions are kept too.
        tx.execute(
            "DELETE FROM radar_cursor_offsets WHERE source_path NOT LIKE 'usage:%'",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Safe online SQLite backup via `VACUUM INTO` (`OPS-05.4`).
    pub fn backup_to(&self, dest: &Path) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let dest_str = dest.to_string_lossy().replace('\'', "''");
        conn.execute(&format!("VACUUM INTO '{}'", dest_str), [])?;
        Ok(())
    }
}

fn session_from_row(row: &Row<'_>) -> rusqlite::Result<RadarSession> {
    let provider: String = row.get(1)?;
    let phase: String = row.get(5)?;
    let active: i64 = row.get(7)?;
    let total: i64 = row.get(10)?;
    let origin: Option<String> = row.get(12)?;
    Ok(RadarSession {
        id: row.get(0)?,
        provider: ProviderKind::from_str_id(&provider).unwrap_or(ProviderKind::Orchestrator),
        workspace_path: row.get(2)?,
        title: row.get(3)?,
        model: row.get(4)?,
        current_phase: AgentPhase::from_str_id(&phase),
        active_tool: row.get(6)?,
        active: active != 0,
        started_at_ms: row.get(8)?,
        last_activity_ms: row.get(9)?,
        total_events: total.max(0) as u64,
        parent_session_id: row.get(11)?,
        origin: origin.as_deref().and_then(SessionOrigin::from_str_id),
        pid: row.get(13)?,
        process_alive: None,
        current_action: None,
        usage: None,
        hub: Default::default(),
    })
}

/// Close the running call with this id. The result itself is never stored (`D-011`).
fn close_call(tx: &Transaction<'_>, ev: &TelemetryEvent) -> StoreResult<()> {
    let closed = if ev.status.as_deref() == Some(STATUS_BACKGROUND) {
        // The call answered, but its command goes on: neither the answer nor the turn ends it.
        tx.execute(
            "UPDATE radar_events SET status = 'background', ended_at_ms = NULL
             WHERE session_id = ?1 AND call_id = ?2",
            params![ev.session_id, ev.call_id],
        )?
    } else {
        tx.execute(
            "UPDATE radar_events SET status = ?3, ended_at_ms = ?4
             WHERE session_id = ?1 AND call_id = ?2 AND ended_at_ms IS NULL",
            params![ev.session_id, ev.call_id, ev.status, ev.timestamp_ms],
        )?
    };
    if closed > 0 {
        tx.execute(
            r#"
            UPDATE radar_sessions
            SET last_activity_ms = MAX(last_activity_ms, ?2),
                current_phase = CASE WHEN current_phase = 'idle' THEN 'idle' ELSE 'thinking' END,
                active_tool = NULL
            WHERE id = ?1
              AND NOT EXISTS (SELECT 1 FROM radar_events
                              WHERE session_id = ?1 AND status = 'running' AND ended_at_ms IS NULL)
            "#,
            params![ev.session_id, ev.timestamp_ms],
        )?;
    }
    Ok(())
}

fn parse_event_kind(raw: &str) -> TelemetryEventKind {
    match raw {
        "session_started" => TelemetryEventKind::SessionStarted,
        "phase_changed" => TelemetryEventKind::PhaseChanged,
        "tool_call" => TelemetryEventKind::ToolCall,
        "file_touch" => TelemetryEventKind::FileTouch,
        "command_exec" => TelemetryEventKind::CommandExec,
        "subagent_spawn" => TelemetryEventKind::SubagentSpawn,
        "turn_completed" => TelemetryEventKind::TurnCompleted,
        "error" => TelemetryEventKind::Error,
        _ => TelemetryEventKind::ToolCall,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_event(session_id: &str, ts: i64, detail: &str) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            session_id,
            ProviderKind::Claude,
            r"E:\Proyectos\demo",
            ts,
            AgentPhase::Editing,
            TelemetryEventKind::FileTouch,
        );
        ev.title = Some("Refactor auth".into());
        ev.model = Some("claude-sonnet-5".into());
        ev.tool_name = Some("Edit".into());
        ev.target_path = Some("src/main.rs".into());
        ev.file_action = Some(FileAction::Edit);
        ev.command_summary = Some("cargo test --token sk-secret1234567890abcdef".into());
        ev.detail_redacted = Some(detail.into());
        ev.status = Some("ok".into());
        ev
    }

    #[test]
    fn redacts_secrets_before_sqlite_persistence_and_supports_replay() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let now = Utc::now().timestamp_millis();
        let ev = sample_event("s1", now, "Bearer super_secret_token_99999");
        db.record_events(&[ev]).unwrap();

        let events = db
            .query_events(&RadarHistoryQuery {
                session_id: Some("s1".into()),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(events.len(), 1);
        let stored = &events[0];
        assert!(!stored
            .detail_redacted
            .as_deref()
            .unwrap_or("")
            .contains("super_secret_token_99999"));
        assert!(!stored
            .command_summary
            .as_deref()
            .unwrap_or("")
            .contains("sk-secret1234567890abcdef"));

        let detail = db.get_session_detail("s1").unwrap().unwrap();
        assert_eq!(detail.file_touches.len(), 1);
        assert_eq!(detail.file_touches[0].file_path, "src/main.rs");
    }

    #[test]
    fn prunes_old_records_while_keeping_recent_ones() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let now = Utc::now().timestamp_millis();
        let old = now - 45 * 86_400_000;
        db.record_events(&[
            sample_event("old-session", old, "old"),
            sample_event("new-session", now, "new"),
        ])
        .unwrap();

        let deleted = db.prune_older_than_days(30).unwrap();
        assert_eq!(deleted, 1);
        let sessions = db.list_sessions(0, 50).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "new-session");
    }

    #[test]
    fn startup_recovers_stale_active_sessions_to_idle() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("radar.db");
        let now = Utc::now().timestamp_millis();
        {
            let db = RadarDb::open(&db_path).unwrap();
            db.record_events(&[sample_event("active-before-crash", now, "running")])
                .unwrap();
            let s = db.list_sessions(0, 10).unwrap();
            assert!(s[0].active);
        }
        // Re-opening simulates restart recovery (`OPS-05.17`).
        let db2 = RadarDb::open(&db_path).unwrap();
        db2.recover_stale_active_sessions().unwrap();
        let s2 = db2.list_sessions(0, 10).unwrap();
        assert!(!s2[0].active);
        assert_eq!(s2[0].current_phase, AgentPhase::Idle);
    }

    #[test]
    fn online_backup_creates_valid_copy() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let now = Utc::now().timestamp_millis();
        db.record_events(&[sample_event("s-bak", now, "ok")])
            .unwrap();
        let bak_path = dir.path().join("radar-backup.db");
        db.backup_to(&bak_path).unwrap();
        let restored = RadarDb::open(&bak_path).unwrap();
        assert_eq!(restored.list_sessions(0, 10).unwrap().len(), 1);
    }

    fn running_command(session: &str, call: &str, ts: i64) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            session,
            ProviderKind::Claude,
            "E:/demo",
            ts,
            AgentPhase::RunningCommand,
            TelemetryEventKind::CommandExec,
        );
        ev.command_summary = Some("cargo build".into());
        ev.status = Some("running".into());
        ev.call_id = Some(call.into());
        ev
    }

    #[test]
    fn a_result_closes_its_running_call_and_repeats_are_ignored() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        db.record_events(&[running_command("s", "c1", 1000)])
            .unwrap();
        db.record_events(&[running_command("s", "c1", 1000)])
            .unwrap();
        db.record_events(&[running_command("s", "c2", 1500)])
            .unwrap();

        let mut done = running_command("s", "c1", 4000);
        done.kind = TelemetryEventKind::ToolCompleted;
        done.status = Some("error".into());
        db.record_events(&[done]).unwrap();

        let events = db.query_events(&RadarHistoryQuery::default()).unwrap();
        assert_eq!(events.len(), 2, "a repeated call is stored once");
        assert!(events[0].is_running());
        assert_eq!(events[1].ended_at_ms, Some(4000));
        assert_eq!(events[1].status.as_deref(), Some("error"));
    }

    #[test]
    fn the_end_of_a_turn_closes_every_open_call() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let mut end = running_command("s", "x", 9000);
        end.kind = TelemetryEventKind::TurnCompleted;
        end.phase = AgentPhase::Idle;
        end.command_summary = None;
        end.call_id = None;
        end.status = Some("completed".into());
        db.record_events(&[running_command("s", "c1", 1000), end])
            .unwrap();
        let events = db.query_events(&RadarHistoryQuery::default()).unwrap();
        assert!(events.iter().all(|e| !e.is_running()));
    }

    #[test]
    fn a_background_command_outlives_its_turn_until_its_end_is_reported() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let done = |status: &str, ts: i64| {
            let mut ev = running_command("s", "c1", ts);
            ev.kind = TelemetryEventKind::ToolCompleted;
            ev.status = Some(status.into());
            ev
        };
        let mut turn = running_command("s", "c1", 1200);
        turn.kind = TelemetryEventKind::TurnCompleted;
        turn.phase = AgentPhase::Idle;
        turn.command_summary = None;
        turn.call_id = None;
        turn.status = Some("completed".into());
        db.record_events(&[
            running_command("s", "c1", 1000),
            done("background", 1100),
            turn,
        ])
        .unwrap();
        let open = db.running_events(0).unwrap();
        assert_eq!(open.len(), 1);
        assert!(open[0].is_background());

        db.record_events(&[done("ok", 9000)]).unwrap();
        assert!(db.running_events(0).unwrap().is_empty());
    }

    #[test]
    fn a_subfolder_does_not_change_the_project_of_a_session() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let workspace_after = |ws: &str, ts: i64| {
            let mut ev = running_command("s", &format!("c{ts}"), ts);
            ev.workspace_path = ws.into();
            db.record_events(&[ev]).unwrap();
            db.list_sessions(0, 10).unwrap()[0].workspace_path.clone()
        };
        assert_eq!(workspace_after(r"E:\demo", 1), r"E:\demo");
        assert_eq!(workspace_after(r"E:\demo\web", 2), r"E:\demo");
        assert_eq!(workspace_after(r"E:\demo-two", 3), r"E:\demo-two");
    }

    #[test]
    fn a_folder_saved_wrong_is_corrected_everywhere() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let mut ev = running_command("s", "c1", 1);
        ev.workspace_path = r"E:\mi\app".into();
        db.record_events(&[ev.clone()]).unwrap();
        let wrong = ev.workspace_path.clone();
        let right = |p: &str| (p == wrong).then(|| r"E:\mi-app".to_string());
        assert_eq!(db.repair_workspaces(right).unwrap(), 2);
        assert_eq!(
            db.list_sessions(0, 5).unwrap()[0].workspace_path,
            r"E:\mi-app"
        );
        assert_eq!(
            db.running_events(0).unwrap()[0].workspace_path,
            r"E:\mi-app"
        );
        assert_eq!(db.repair_workspaces(right).unwrap(), 0);
    }

    #[test]
    fn only_one_owner_holds_the_collector_lease_until_it_expires() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        assert!(db.try_acquire_lease("a", 1_000, 5_000).unwrap());
        assert!(!db.try_acquire_lease("b", 2_000, 5_000).unwrap());
        assert!(db.try_acquire_lease("a", 5_000, 5_000).unwrap());
        assert!(!db.try_acquire_lease("b", 9_000, 5_000).unwrap());
        assert!(db.try_acquire_lease("b", 10_001, 5_000).unwrap());
        db.release_lease("b").unwrap();
        assert!(db.try_acquire_lease("a", 10_002, 5_000).unwrap());
    }

    #[test]
    fn has_observed_file_matches_recorded_touches_case_insensitively() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let mut ev = running_command("s1", "read-img", 5000);
        ev.command_summary = None;
        ev.target_path = Some(r"C:\Users\Demo\shot.png".into());
        ev.file_action = Some(asteroide_domain::radar::FileAction::Read);
        db.record_events(&[ev]).unwrap();

        assert!(db
            .has_observed_file(Path::new(r"\\?\c:\users\demo\shot.png"))
            .unwrap());
        assert!(!db
            .has_observed_file(Path::new(r"C:\Users\Demo\other.png"))
            .unwrap());
    }
}
