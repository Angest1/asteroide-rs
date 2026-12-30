use asteroide_domain::radar::{
    AgentPhase, FileAction, ProviderKind, ProviderSourceStatus, SessionOrigin, TelemetryEvent,
    TelemetryEventKind,
};
use asteroide_domain::security::is_denied_credential_path;
use asteroide_store::RadarDb;
use rusqlite::{params, Connection, OpenFlags};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::parsers::{
    clean_title, now_ms, parse_antigravity_line, parse_claude_line, parse_codex_line,
    parse_copilot_line, parse_cursor_line, parse_opencode_part, AntigravityState, CodexState,
    CopilotState,
};

/// Folders are listed again at this pace; known files are checked on every tick.
const DISCOVERY_EVERY: Duration = Duration::from_secs(12);
const OPENCODE_EVERY: Duration = Duration::from_secs(2);
const TAIL_BYTES: u64 = 256 * 1024;
const HEAD_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Default)]
pub struct ProviderRoots {
    pub claude_projects: PathBuf,
    /// One `<pid>.json` per running Claude Code session.
    pub claude_sessions: PathBuf,
    pub codex_sessions: PathBuf,
    /// Codex thread index: totals of threads whose trace was deleted.
    pub codex_state_db: PathBuf,
    pub antigravity_brain: PathBuf,
    /// Traces of the `agy` CLI, kept apart from the desktop app.
    pub antigravity_cli_brain: PathBuf,
    pub antigravity_ide_brain: PathBuf,
    pub copilot_sessions: PathBuf,
    pub copilot_db: PathBuf,
    pub cursor_projects: PathBuf,
    pub opencode_data: PathBuf,
    /// Look at the processes of this computer to link delegated CLIs.
    pub watch_processes: bool,
}

impl ProviderRoots {
    pub fn detect_user_home() -> Self {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        let gemini = home.join(".gemini");
        Self {
            claude_projects: home.join(".claude").join("projects"),
            claude_sessions: home.join(".claude").join("sessions"),
            codex_sessions: home.join(".codex").join("sessions"),
            codex_state_db: home.join(".codex").join("state_5.sqlite"),
            antigravity_brain: gemini.join("antigravity").join("brain"),
            antigravity_cli_brain: gemini.join("antigravity-cli").join("brain"),
            antigravity_ide_brain: gemini.join("antigravity-ide").join("brain"),
            copilot_sessions: home.join(".copilot").join("session-state"),
            copilot_db: home.join(".copilot").join("session-store.db"),
            cursor_projects: home.join(".cursor").join("projects"),
            opencode_data: home.join(".local").join("share").join("opencode"),
            watch_processes: true,
        }
    }

    pub fn antigravity(&self) -> [(&Path, SessionOrigin); 3] {
        [
            (&self.antigravity_brain, SessionOrigin::App),
            (&self.antigravity_cli_brain, SessionOrigin::Cli),
            (&self.antigravity_ide_brain, SessionOrigin::App),
        ]
    }
}

/// Open a provider database without any way to change it.
pub(crate) fn open_read_only(path: &Path) -> Option<Connection> {
    if !path.is_file() || is_denied_credential_path(path) {
        return None;
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.pragma_update(None, "busy_timeout", 500);
    Some(conn)
}

/// Size and date of a database and its WAL file: they change with every write.
pub(crate) fn sqlite_stamp(db: &Path) -> (u64, i64) {
    let mut wal = db.as_os_str().to_owned();
    wal.push("-wal");
    [db, Path::new(&wal)]
        .into_iter()
        .filter_map(|p| Some((fs::metadata(p).ok()?.len(), file_mtime_ms(p))))
        .fold((0, 0), |acc, m| (acc.0 + m.0, acc.1.max(m.1)))
}

/// Size and mtime of a file from a single `metadata` syscall.
pub(crate) fn file_meta_len_mtime(path: &Path) -> Option<(u64, i64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms);
    Some((meta.len(), mtime))
}

/// Transcripts of one Antigravity root modified at or after `cutoff_ms` (single `stat` per folder).
pub(crate) fn antigravity_transcripts_since(
    root: &Path,
    cutoff_ms: i64,
) -> Vec<(String, PathBuf, i64)> {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let path = e
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            let (_, mtime) = file_meta_len_mtime(&path)?;
            if mtime < cutoff_ms {
                return None;
            }
            Some((e.file_name().to_string_lossy().into_owned(), path, mtime))
        })
        .collect()
}

#[derive(Default)]
struct OpencodeState {
    last_poll: Option<Instant>,
    last_change: (u64, i64),
    /// Last part change already read, per session.
    seen: HashMap<String, i64>,
    /// Title and idle mark already reported, per session.
    reported: HashMap<String, (String, i64)>,
    diffs_seen_ms: i64,
}

/// Incremental, strictly read-only multi-provider trace scanner.
pub struct TraceScanner {
    roots: ProviderRoots,
    session_workspaces: HashMap<String, String>,
    antigravity: HashMap<String, AntigravityState>,
    codex: HashMap<String, CodexState>,
    copilot: HashMap<String, CopilotState>,
    opencode: OpencodeState,
    listings: HashMap<PathBuf, (Instant, Vec<PathBuf>)>,
    /// Bytes already read, to skip unchanged files without asking the database.
    offsets: HashMap<PathBuf, u64>,
}

impl TraceScanner {
    pub fn new(roots: ProviderRoots) -> Self {
        Self {
            roots,
            session_workspaces: HashMap::new(),
            antigravity: HashMap::new(),
            codex: HashMap::new(),
            copilot: HashMap::new(),
            opencode: OpencodeState::default(),
            listings: HashMap::new(),
            offsets: HashMap::new(),
        }
    }

    /// Forget read positions kept in memory (after the history is cleared).
    pub fn reset(&mut self) {
        *self = Self::new(self.roots.clone());
    }

    pub fn source_statuses(
        &self,
        enabled_map: &std::collections::BTreeMap<ProviderKind, bool>,
        active_counts: &HashMap<ProviderKind, (usize, usize)>,
    ) -> Vec<ProviderSourceStatus> {
        let pairs = [
            (
                ProviderKind::Claude,
                vec![self.roots.claude_projects.clone()],
            ),
            (ProviderKind::Codex, vec![self.roots.codex_sessions.clone()]),
            (
                ProviderKind::Antigravity,
                vec![
                    self.roots.antigravity_brain.clone(),
                    self.roots.antigravity_cli_brain.clone(),
                    self.roots.antigravity_ide_brain.clone(),
                ],
            ),
            (
                ProviderKind::Copilot,
                vec![self.roots.copilot_sessions.clone()],
            ),
            (
                ProviderKind::Cursor,
                vec![self.roots.cursor_projects.clone()],
            ),
            (
                ProviderKind::Opencode,
                vec![self.roots.opencode_data.clone()],
            ),
            (ProviderKind::Orchestrator, vec![]),
        ];

        pairs
            .into_iter()
            .map(|(provider, paths)| {
                let detected =
                    provider == ProviderKind::Orchestrator || paths.iter().any(|p| p.exists());
                let enabled = *enabled_map.get(&provider).unwrap_or(&true);
                let &(active_sessions, total_sessions) =
                    active_counts.get(&provider).unwrap_or(&(0, 0));
                ProviderSourceStatus {
                    provider,
                    display_name: provider.display_name().to_string(),
                    detected,
                    enabled,
                    watch_paths: paths
                        .into_iter()
                        .map(|p| p.to_string_lossy().into_owned())
                        .collect(),
                    active_sessions,
                    total_sessions,
                }
            })
            .collect()
    }

    /// Scan all enabled provider directories for newly appended trace lines since saved byte offsets.
    /// Limits initial cold scan to files modified within `initial_lookback_hours` so startup is instant.
    pub fn scan_once(
        &mut self,
        db: &RadarDb,
        enabled: &BTreeMap<ProviderKind, bool>,
        initial_lookback_hours: u64,
    ) -> Vec<TelemetryEvent> {
        let mut out = Vec::new();
        let cutoff_ms = now_ms() - (initial_lookback_hours as i64) * 3_600_000;
        let on = |p: ProviderKind| *enabled.get(&p).unwrap_or(&true);

        if on(ProviderKind::Claude) {
            self.scan_claude(db, cutoff_ms, &mut out);
        }
        if on(ProviderKind::Codex) {
            self.scan_codex(db, cutoff_ms, &mut out);
        }
        if on(ProviderKind::Antigravity) {
            self.scan_antigravity(db, cutoff_ms, &mut out);
        }
        if on(ProviderKind::Copilot) {
            self.scan_copilot(db, cutoff_ms, &mut out);
        }
        if on(ProviderKind::Cursor) {
            self.scan_cursor(db, cutoff_ms, &mut out);
        }
        if on(ProviderKind::Opencode) {
            self.scan_opencode(cutoff_ms, &mut out);
        }
        out
    }

    /// Recent files of a folder, listed again only every few seconds.
    fn recent_files(
        &mut self,
        root: &Path,
        list: impl FnOnce(&Path) -> Vec<PathBuf>,
    ) -> Vec<PathBuf> {
        if let Some((at, files)) = self.listings.get(root) {
            if at.elapsed() < DISCOVERY_EVERY {
                return files.clone();
            }
        }
        let files = list(root);
        self.listings
            .insert(root.to_path_buf(), (Instant::now(), files.clone()));
        files
    }

    fn scan_claude(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let root = self.roots.claude_projects.clone();
        // Depth reaches `<project>/<session>/subagents/**/agent-*.jsonl`.
        let files = self.recent_files(&root, |r| find_recent_files(r, ".jsonl", 6, cutoff_ms, 200));
        for file in files {
            let session_id = file_stem(&file, "claude");
            let ws_hint =
                project_dir_hint(&root, &file).unwrap_or_else(|| "Claude Workspace".into());
            let tail = self.tail(db, &file);
            for line in tail.head.iter().chain(&tail.lines) {
                out.extend(parse_claude_line(
                    line,
                    &session_id,
                    &ws_hint,
                    tail.mtime_ms,
                ));
            }
        }
    }

    fn scan_codex(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let root = self.roots.codex_sessions.clone();
        let files = self.recent_files(&root, |r| find_recent_files(r, ".jsonl", 4, cutoff_ms, 100));
        for file in files {
            let session_id = file_stem(&file, "codex");
            let tail = self.tail(db, &file);
            if tail.lines.is_empty() {
                continue;
            }
            let mut state = self.codex.remove(&session_id).unwrap_or_default();
            for line in tail.head.iter().chain(&tail.lines) {
                let ws = self.workspace_of(&session_id, "Codex Workspace");
                let mut evs = parse_codex_line(line, &session_id, &ws, tail.mtime_ms, &mut state);
                link_codex_parent(&file, &mut evs);
                self.remember_workspace(&session_id, &evs, "Codex Workspace");
                out.extend(evs);
            }
            self.codex.insert(session_id, state);
        }
    }

    fn scan_antigravity(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        const UNKNOWN: &str = "Antigravity Workspace";
        for (root, origin) in self
            .roots
            .antigravity()
            .map(|(root, origin)| (root.to_path_buf(), origin))
        {
            let files = self.recent_files(&root, |r| {
                antigravity_transcripts_since(r, cutoff_ms)
                    .into_iter()
                    .map(|(_, p, _)| p)
                    .filter(|p| !is_denied_credential_path(p))
                    .collect()
            });
            for file in files {
                let Some(conv_id) = file
                    .ancestors()
                    .nth(3)
                    .and_then(Path::file_name)
                    .map(|n| n.to_string_lossy().into_owned())
                else {
                    continue;
                };
                let tail = self.tail(db, &file);
                if tail.lines.is_empty() {
                    continue;
                }
                let mut state = self.antigravity.remove(&conv_id).unwrap_or_else(|| {
                    // Results refer to calls by order: after a restart, replay what came before.
                    let mut state = AntigravityState::default();
                    for line in lines_before(&file, tail.start) {
                        parse_antigravity_line(&line, &conv_id, UNKNOWN, 0, &mut state);
                    }
                    state
                });
                let mut ignored = AntigravityState::default();
                for (is_head, line) in tail
                    .head
                    .iter()
                    .map(|l| (true, l))
                    .chain(tail.lines.iter().map(|l| (false, l)))
                {
                    let ws = self.workspace_of(&conv_id, UNKNOWN);
                    let state = if is_head { &mut ignored } else { &mut state };
                    let mut evs = parse_antigravity_line(line, &conv_id, &ws, tail.mtime_ms, state);
                    for ev in &mut evs {
                        ev.origin = Some(origin);
                    }
                    self.remember_workspace(&conv_id, &evs, UNKNOWN);
                    out.extend(evs);
                }
                self.antigravity.insert(conv_id, state);
            }
        }
    }

    fn scan_copilot(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let root = self.roots.copilot_sessions.clone();
        let files = self.recent_files(&root, |r| {
            fs::read_dir(r)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .map(|e| e.path().join("events.jsonl"))
                .filter(|p| {
                    !is_denied_credential_path(p)
                        && file_meta_len_mtime(p).is_some_and(|(_, mtime)| mtime >= cutoff_ms)
                })
                .collect()
        });
        for file in files {
            let Some(dir) = file.parent() else { continue };
            let sid = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let tail = self.tail(db, &file);
            if tail.lines.is_empty() {
                continue;
            }
            let ws = read_copilot_workspace_yaml(&dir.join("workspace.yaml"))
                .unwrap_or_else(|| "Copilot Workspace".into());
            let state = self.copilot.entry(sid.clone()).or_default();
            for line in tail.head.iter().chain(&tail.lines) {
                out.extend(parse_copilot_line(line, &sid, &ws, tail.mtime_ms, state));
            }
        }
    }

    fn scan_cursor(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let root = self.roots.cursor_projects.clone();
        let files = self.recent_files(&root, |r| find_recent_files(r, ".jsonl", 4, cutoff_ms, 60));
        for file in files {
            let sid = file_stem(&file, "cursor");
            let ws_hint =
                project_dir_hint(&root, &file).unwrap_or_else(|| "Cursor Workspace".into());
            let tail = self.tail(db, &file);
            for line in tail.head.iter().chain(&tail.lines) {
                out.extend(parse_cursor_line(line, &sid, &ws_hint, tail.mtime_ms));
            }
        }
    }

    fn workspace_of(&self, session: &str, unknown: &str) -> String {
        self.session_workspaces
            .get(session)
            .cloned()
            .unwrap_or_else(|| unknown.to_string())
    }

    fn remember_workspace(&mut self, session: &str, evs: &[TelemetryEvent], unknown: &str) {
        for ev in evs {
            if ev.workspace_path != unknown && !ev.workspace_path.is_empty() {
                self.session_workspaces
                    .insert(session.to_string(), ev.workspace_path.clone());
            }
        }
    }

    /// OpenCode keeps its history in SQLite. Only sessions, titles and tool parts are read:
    /// never accounts, credentials, or the output of a tool.
    fn scan_opencode(&mut self, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        if self
            .opencode
            .last_poll
            .is_some_and(|t| t.elapsed() < OPENCODE_EVERY)
        {
            return;
        }
        self.opencode.last_poll = Some(Instant::now());
        let db_path = self.roots.opencode_data.join("opencode.db");
        let change = sqlite_stamp(&db_path);
        if change != self.opencode.last_change {
            if let Some(conn) = open_read_only(&db_path) {
                self.opencode.last_change = change;
                self.scan_opencode_db(&conn, cutoff_ms, out);
            }
        }
        self.scan_opencode_diffs(cutoff_ms, out);
    }

    fn scan_opencode_db(
        &mut self,
        conn: &Connection,
        cutoff_ms: i64,
        out: &mut Vec<TelemetryEvent>,
    ) {
        struct Row {
            id: String,
            dir: String,
            title: String,
            parent: Option<String>,
            created: i64,
            updated: i64,
            idle: i64,
        }
        let mut sessions: HashMap<String, Row> = HashMap::new();
        for sql in [
            "SELECT id, directory, title, parent_id, time_created, time_updated, 0
             FROM session WHERE time_updated > ?1 ORDER BY time_updated DESC LIMIT 60",
            "SELECT id, directory, title, parent_id, time_created,
                    MAX(time_updated, COALESCE(time_busy, 0), COALESCE(time_idle, 0)),
                    CASE WHEN COALESCE(time_idle, 0) >= COALESCE(time_busy, 0)
                         THEN COALESCE(time_idle, 0) ELSE 0 END
             FROM session_v2
             WHERE MAX(time_updated, COALESCE(time_busy, 0), COALESCE(time_idle, 0)) > ?1
             ORDER BY time_updated DESC LIMIT 60",
            // Older versions have fewer columns.
            "SELECT id, directory, title, NULL, time_updated, time_updated, 0
             FROM session WHERE time_updated > ?1 ORDER BY time_updated DESC LIMIT 60",
        ] {
            if sql.contains("NULL, time_updated") && !sessions.is_empty() {
                break;
            }
            let Ok(mut stmt) = conn.prepare(sql) else {
                continue;
            };
            let rows = stmt.query_map([cutoff_ms], |r| {
                Ok(Row {
                    id: r.get(0)?,
                    dir: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    title: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    parent: r.get(3)?,
                    created: r.get(4)?,
                    updated: r.get(5)?,
                    idle: r.get(6)?,
                })
            });
            for row in rows.into_iter().flatten().flatten() {
                match sessions.get(&row.id) {
                    Some(old) if old.updated > row.updated => {}
                    _ => {
                        sessions.insert(row.id.clone(), row);
                    }
                }
            }
        }

        for s in sessions.into_values() {
            let sid = format!("opencode:{}", s.id);
            let ws = if s.dir.is_empty() {
                "OpenCode Workspace".to_string()
            } else {
                s.dir.clone()
            };
            let event = |ts: i64, phase, kind| {
                TelemetryEvent::new(
                    sid.clone(),
                    ProviderKind::Opencode,
                    ws.clone(),
                    ts,
                    phase,
                    kind,
                )
            };
            let known = self.opencode.reported.get(&s.id).cloned();
            if known.as_ref().map(|(title, _)| title) != Some(&s.title) {
                let mut ev = event(
                    if known.is_some() {
                        s.updated
                    } else {
                        s.created
                    },
                    AgentPhase::Thinking,
                    TelemetryEventKind::SessionStarted,
                );
                ev.title = clean_title(&s.title);
                ev.status = Some("title".into());
                if let Some(parent) = &s.parent {
                    ev.parent_session_id = Some(format!("opencode:{parent}"));
                    ev.origin = Some(SessionOrigin::Subagent);
                }
                out.push(ev);
            }

            // A part is updated in place while its tool runs. The output is removed inside SQLite.
            let since = *self.opencode.seen.entry(s.id.clone()).or_insert(cutoff_ms);
            let mut newest = since;
            for sql in [
                "SELECT json_remove(data, '$.state.output', '$.state.content', '$.text',
                        '$.state.metadata.output', '$.state.metadata.diff'), time_updated, id
                 FROM part WHERE session_id = ?1 AND time_updated > ?2
                 ORDER BY time_updated LIMIT 400",
                "SELECT json_remove(data, '$.state.output', '$.state.content', '$.text',
                        '$.state.metadata.output', '$.state.metadata.diff'), time_updated, call_id
                 FROM session_part WHERE session_id = ?1 AND time_updated > ?2
                 ORDER BY time_updated LIMIT 400",
            ] {
                let Ok(mut stmt) = conn.prepare_cached(sql) else {
                    continue;
                };
                let rows = stmt.query_map(params![s.id, since], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                });
                for (data, updated, id) in rows.into_iter().flatten().flatten() {
                    newest = newest.max(updated);
                    let Some(data) = data else { continue };
                    out.extend(parse_opencode_part(
                        &data,
                        id.as_deref(),
                        &s.id,
                        &ws,
                        updated,
                    ));
                }
            }
            self.opencode.seen.insert(s.id.clone(), newest);

            let idle_known = known.map(|(_, idle)| idle).unwrap_or(0);
            if s.idle > idle_known {
                let mut ev = event(s.idle, AgentPhase::Idle, TelemetryEventKind::TurnCompleted);
                // Older versions have no column for how it ended.
                let outcome: Option<String> = conn
                    .query_row(
                        "SELECT idle_outcome FROM session_v2 WHERE id = ?1",
                        [&s.id],
                        |r| r.get(0),
                    )
                    .unwrap_or(None);
                ev.status = Some(
                    match outcome.as_deref() {
                        Some("failed") => "error",
                        Some("interrupted") => "interrupted",
                        _ => "completed",
                    }
                    .into(),
                );
                out.push(ev);
            }
            self.opencode
                .reported
                .insert(s.id, (s.title, s.idle.max(idle_known)));
        }
    }

    fn scan_opencode_diffs(&mut self, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let dir = self
            .roots
            .opencode_data
            .join("storage")
            .join("session_diff");
        let since = self.opencode.diffs_seen_ms.max(cutoff_ms);
        for file in self.recent_files(&dir, |r| find_recent_files(r, ".json", 1, cutoff_ms, 30)) {
            let mtime = file_mtime_ms(&file);
            if mtime <= since {
                continue;
            }
            self.opencode.diffs_seen_ms = self.opencode.diffs_seen_ms.max(mtime);
            let sid = format!("opencode:{}", file_stem(&file, "opencode"));
            let Some(serde_json::Value::Array(entries)) = fs::read_to_string(&file)
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
            else {
                continue;
            };
            for path in entries
                .iter()
                .take(20)
                .filter_map(|e| e.get("file").and_then(serde_json::Value::as_str))
            {
                let mut ev = TelemetryEvent::new(
                    sid.clone(),
                    ProviderKind::Opencode,
                    "OpenCode Workspace",
                    mtime,
                    AgentPhase::Editing,
                    TelemetryEventKind::FileTouch,
                );
                ev.tool_name = Some("session_diff".into());
                ev.target_path = Some(path.to_string());
                ev.file_action = Some(FileAction::Edit);
                ev.status = Some("ok".into());
                out.push(ev);
            }
        }
    }

    /// Read the complete lines appended since the last visit, at most 512 KB per tick.
    /// A long file seen for the first time gives its tail, plus the head for title and workspace.
    fn tail(&mut self, db: &RadarDb, path: &Path) -> Tail {
        let mut tail = Tail::default();
        let Some((len, mtime_ms)) = file_meta_len_mtime(path) else {
            return tail;
        };
        if self.offsets.get(path) == Some(&len) {
            return tail;
        }
        let key = path.to_string_lossy().to_string();
        let prev = db.get_cursor(&key).ok().flatten().map(|(off, _)| off);
        let first_visit = prev.is_none();
        let mut offset = match prev {
            Some(off) if off <= len => off,
            Some(_) => 0, // File rotated or truncated.
            None => len.saturating_sub(TAIL_BYTES),
        };
        tail.start = offset;
        tail.mtime_ms = mtime_ms;
        if offset < len {
            let Ok(mut file) = File::open(path) else {
                return tail;
            };
            if first_visit && offset > 0 {
                tail.head = head_lines(&mut file, offset.min(HEAD_BYTES));
            }
            if file.seek(SeekFrom::Start(offset)).is_err() {
                return tail;
            }
            let mut reader = BufReader::new(file);
            let mut buf = Vec::new();
            let mut skip_partial = first_visit && offset > 0;
            let mut read = 0;
            while read < 2 * TAIL_BYTES {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    // Only complete lines, so half-written JSON is never parsed.
                    Ok(n) if n > 0 && buf.ends_with(b"\n") => {
                        read += n as u64;
                        offset += n as u64;
                        if std::mem::take(&mut skip_partial) {
                            continue;
                        }
                        let line = String::from_utf8_lossy(&buf);
                        if !line.trim().is_empty() {
                            tail.lines.push(line.trim().to_string());
                        }
                    }
                    _ => break,
                }
            }
            let _ = db.set_cursor(&key, offset, tail.mtime_ms);
        }
        self.offsets.insert(path.to_path_buf(), offset);
        tail
    }
}

#[derive(Default)]
struct Tail {
    /// First lines of a long file on its first visit: only the ones that open the session.
    head: Vec<String>,
    lines: Vec<String>,
    start: u64,
    mtime_ms: i64,
}

fn head_lines(file: &mut File, bytes: u64) -> Vec<String> {
    let mut buf = Vec::new();
    if file.take(bytes).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let end = text.rfind('\n').unwrap_or(0);
    text[..end]
        .lines()
        .filter(|l| {
            let start: String = l.chars().take(400).collect();
            [
                "\"user\"",
                "session_meta",
                "USER_INPUT",
                "session.start",
                "user.message",
            ]
            .iter()
            .any(|k| start.contains(k))
        })
        .take(12)
        .map(ToString::to_string)
        .collect()
}

/// Up to 256 KB of complete lines that end at `offset`.
fn lines_before(path: &Path, offset: u64) -> Vec<String> {
    let start = offset.saturating_sub(TAIL_BYTES);
    let mut buf = Vec::new();
    let ok = File::open(path).and_then(|mut f| {
        f.seek(SeekFrom::Start(start))?;
        f.take(offset - start).read_to_end(&mut buf)
    });
    if ok.is_err() {
        return Vec::new();
    }
    String::from_utf8_lossy(&buf)
        .lines()
        .skip(usize::from(start > 0))
        .map(ToString::to_string)
        .collect()
}

pub(crate) fn file_stem(path: &Path, fallback: &str) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(fallback)
        .to_string()
}

/// Codex names the parent of a subagent by its thread, but a session is the name of its log
/// (`rollout-<date>-<thread>.jsonl`). A parent without a log is no parent: nothing could show it.
pub(crate) fn link_codex_parent(file: &Path, events: &mut [TelemetryEvent]) {
    for ev in events {
        ev.parent_session_id = ev
            .parent_session_id
            .take()
            .and_then(|id| codex_log_of(file, id.trim_start_matches("codex:")))
            .filter(|parent| parent != file)
            .map(|parent| format!("codex:{}", file_stem(&parent, "codex")));
    }
}

/// Log of a thread, searched from the log of one it launched: first its day, then all of them.
fn codex_log_of(near: &Path, thread: &str) -> Option<PathBuf> {
    if thread.is_empty() {
        return None;
    }
    let suffix = format!("-{thread}.jsonl");
    let day = near.parent()?;
    find_by_suffix(day, &suffix, 0).or_else(|| {
        // `sessions/YYYY/MM/DD`: any other layout is not walked, or it would leave the folder.
        let dated = day.ancestors().take(3).all(|d| {
            d.file_name()
                .is_some_and(|n| n.to_string_lossy().bytes().all(|b| b.is_ascii_digit()))
        });
        let root = day.ancestors().nth(3).filter(|_| dated)?;
        find_by_suffix(root, &suffix, 3)
    })
}

fn find_by_suffix(dir: &Path, suffix: &str, depth: usize) -> Option<PathBuf> {
    let mut folders = Vec::new();
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            folders.push(entry.path());
        } else if entry.file_name().to_string_lossy().ends_with(suffix) {
            return Some(entry.path());
        }
    }
    // The newest first: a subagent starts soon after its parent.
    folders.sort_unstable_by(|a, b| b.cmp(a));
    folders
        .iter()
        .filter(|_| depth > 0)
        .find_map(|d| find_by_suffix(d, suffix, depth - 1))
}

/// Workspace encoded in the folder right below `root`.
pub(crate) fn project_dir_hint(root: &Path, file: &Path) -> Option<String> {
    let first = file.strip_prefix(root).ok()?.components().next()?;
    Some(crate::project_dir::decode_project_dir_hint(
        first.as_os_str().to_str()?,
    ))
}

pub(crate) fn read_copilot_workspace_yaml(path: &Path) -> Option<String> {
    if !path.is_file() || is_denied_credential_path(path) {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        for prefix in ["cwd:", "workspace:", "root:", "path:"] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let val = rest.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

pub(crate) fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms)
}

pub(crate) fn find_recent_files(
    root: &Path,
    ext: &str,
    max_depth: usize,
    cutoff_ms: i64,
    max_files: usize,
) -> Vec<PathBuf> {
    if !root.is_dir() {
        return Vec::new();
    }
    let mut found: Vec<(i64, PathBuf)> = Vec::new();
    walk_recent(root, ext, max_depth, cutoff_ms, &mut found);
    found.sort_by_key(|a| std::cmp::Reverse(a.0));
    found.truncate(max_files);
    found.into_iter().map(|(_, p)| p).collect()
}

fn walk_recent(dir: &Path, ext: &str, depth: usize, cutoff_ms: i64, out: &mut Vec<(i64, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            // Claude keeps command output here: it is never opened (`D-011`).
            if depth > 0 && entry.file_name() != "tool-results" {
                walk_recent(&path, ext, depth - 1, cutoff_ms, out);
            }
        } else if ft.is_file() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(ext) && !is_denied_credential_path(&path) {
                let mtime = file_mtime_ms(&path);
                if mtime >= cutoff_ms {
                    out.push((mtime, path));
                }
            }
        }
    }
}
