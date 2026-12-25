use asteroide_domain::radar::{
    AgentPhase, FileAction, ProviderKind, RadarSession, TelemetryEvent, TelemetryEventKind,
};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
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
    writer: Arc<Mutex<Connection>>,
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
        conn.pragma_update(None, "mmap_size", 67_108_864i64)?;

        let db = Self {
            path,
            writer: Arc::new(Mutex::new(conn)),
        };
        db.migrate()?;
        db.recover_stale_active_sessions()?;
        Ok(db)
    }

    pub fn path(&self) -> &Path {
        &self.path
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
        Ok(())
    }

    /// Startup recovery (`OPS-05.17`): any session marked active before a crash/restart becomes idle.
    fn recover_stale_active_sessions(&self) -> StoreResult<()> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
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
                .map(|c| bounded_chars(&redact_secrets(c), 400));
            let safe_detail = ev
                .detail_redacted
                .as_deref()
                .map(|d| bounded_chars(&redact_secrets(d), 1200));
            let safe_status = ev.status.as_deref().map(|s| bounded_chars(s, 40));
            let active_flag = i64::from(!matches!(ev.phase, AgentPhase::Idle | AgentPhase::Error));

            tx.execute(
                r#"
                INSERT INTO radar_sessions (
                    id, provider, workspace_path, title, model, current_phase, active_tool, active,
                    started_at_ms, last_activity_ms, total_events
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, 1)
                ON CONFLICT(id) DO UPDATE SET
                    workspace_path = CASE WHEN excluded.workspace_path != '' THEN excluded.workspace_path ELSE radar_sessions.workspace_path END,
                    title = CASE WHEN ?10 = 1 THEN excluded.title ELSE radar_sessions.title END,
                    model = COALESCE(excluded.model, radar_sessions.model),
                    current_phase = excluded.current_phase,
                    active_tool = COALESCE(excluded.active_tool, radar_sessions.active_tool),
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
                ],
            )?;

            tx.execute(
                r#"
                INSERT INTO radar_events (
                    session_id, provider, workspace_path, timestamp_ms, phase, kind,
                    tool_name, target_path, file_action, command_summary, detail_redacted, status
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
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
        let mut stmt = conn.prepare(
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
        conn.execute(
            r#"
            INSERT INTO radar_cursor_offsets (source_path, byte_offset, mtime_ms, updated_at_ms)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(source_path) DO UPDATE SET
                byte_offset = excluded.byte_offset,
                mtime_ms = excluded.mtime_ms,
                updated_at_ms = excluded.updated_at_ms
            "#,
            params![source_path, byte_offset as i64, mtime_ms, now],
        )?;
        Ok(())
    }

    pub fn list_sessions(&self, since_ms: i64, limit: usize) -> StoreResult<Vec<RadarSession>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT id, provider, workspace_path, title, model, current_phase, active_tool, active,
                   started_at_ms, last_activity_ms, total_events
            FROM radar_sessions
            WHERE last_activity_ms >= ?1
            ORDER BY last_activity_ms DESC
            LIMIT ?2
            "#,
        )?;
        let rows = stmt.query_map(params![since_ms, limit.min(500) as i64], |row| {
            let provider_str: String = row.get(1)?;
            let phase_str: String = row.get(5)?;
            let active_i: i64 = row.get(7)?;
            let total_i: i64 = row.get(10)?;
            Ok(RadarSession {
                id: row.get(0)?,
                provider: ProviderKind::from_str_id(&provider_str)
                    .unwrap_or(ProviderKind::Orchestrator),
                workspace_path: row.get(2)?,
                title: row.get(3)?,
                model: row.get(4)?,
                current_phase: AgentPhase::from_str_id(&phase_str),
                active_tool: row.get(6)?,
                active: active_i != 0,
                started_at_ms: row.get(8)?,
                last_activity_ms: row.get(9)?,
                total_events: total_i.max(0) as u64,
            })
        })?;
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

        let mut stmt = conn.prepare(
            r#"
            SELECT session_id, provider, workspace_path, timestamp_ms, phase, kind,
                   tool_name, target_path, file_action, command_summary, detail_redacted, status
            FROM radar_events
            WHERE timestamp_ms >= ?1
              AND timestamp_ms <= ?2
              AND (?3 IS NULL OR provider = ?3)
              AND (?4 IS NULL OR workspace_path LIKE ?4)
              AND (?5 IS NULL OR session_id = ?5)
            ORDER BY timestamp_ms DESC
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
                limit
            ],
            |row| {
                let provider_str: String = row.get(1)?;
                let phase_str: String = row.get(4)?;
                let kind_str: String = row.get(5)?;
                let action_str: Option<String> = row.get(8)?;
                Ok(TelemetryEvent {
                    session_id: row.get(0)?,
                    provider: ProviderKind::from_str_id(&provider_str)
                        .unwrap_or(ProviderKind::Orchestrator),
                    workspace_path: row.get(2)?,
                    timestamp_ms: row.get(3)?,
                    phase: AgentPhase::from_str_id(&phase_str),
                    kind: parse_event_kind(&kind_str),
                    title: None,
                    model: None,
                    tool_name: row.get(6)?,
                    target_path: row.get(7)?,
                    file_action: action_str.as_deref().map(FileAction::from_str_id),
                    command_summary: row.get(9)?,
                    detail_redacted: row.get(10)?,
                    status: row.get(11)?,
                })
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
                   started_at_ms, last_activity_ms, total_events
            FROM radar_sessions
            WHERE id = ?1
            "#,
        )?;
        let mut rows = stmt.query(params![session_id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let provider_str: String = row.get(1)?;
        let phase_str: String = row.get(5)?;
        let active_i: i64 = row.get(7)?;
        let total_i: i64 = row.get(10)?;
        let session = RadarSession {
            id: row.get(0)?,
            provider: ProviderKind::from_str_id(&provider_str)
                .unwrap_or(ProviderKind::Orchestrator),
            workspace_path: row.get(2)?,
            title: row.get(3)?,
            model: row.get(4)?,
            current_phase: AgentPhase::from_str_id(&phase_str),
            active_tool: row.get(6)?,
            active: active_i != 0,
            started_at_ms: row.get(8)?,
            last_activity_ms: row.get(9)?,
            total_events: total_i.max(0) as u64,
        };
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
        tx.execute("DELETE FROM radar_cursor_offsets", [])?;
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
        TelemetryEvent {
            session_id: session_id.into(),
            provider: ProviderKind::Claude,
            workspace_path: r"E:\Proyectos\demo".into(),
            timestamp_ms: ts,
            phase: AgentPhase::Editing,
            kind: TelemetryEventKind::FileTouch,
            title: Some("Refactor auth".into()),
            model: Some("claude-sonnet-5".into()),
            tool_name: Some("Edit".into()),
            target_path: Some("src/main.rs".into()),
            file_action: Some(FileAction::Edit),
            command_summary: Some("cargo test --token sk-secret1234567890abcdef".into()),
            detail_redacted: Some(detail.into()),
            status: Some("ok".into()),
        }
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
}
