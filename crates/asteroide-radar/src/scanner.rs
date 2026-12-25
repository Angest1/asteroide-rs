use asteroide_domain::radar::{
    infer_phase_from_tool, AgentPhase, FileAction, ProviderKind, ProviderSourceStatus,
    TelemetryEvent, TelemetryEventKind,
};
use asteroide_domain::security::{bounded_chars, is_denied_credential_path, redact_secrets};
use asteroide_store::RadarDb;
use rusqlite::{Connection, OpenFlags};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::parsers::{
    decode_project_dir_hint, now_ms, parse_antigravity_line, parse_claude_line, parse_codex_line,
    parse_copilot_line, parse_cursor_line,
};

#[derive(Debug, Clone)]
pub struct ProviderRoots {
    pub claude_projects: PathBuf,
    pub codex_sessions: PathBuf,
    pub antigravity_brain: PathBuf,
    pub copilot_sessions: PathBuf,
    pub cursor_projects: PathBuf,
    pub opencode_data: PathBuf,
}

impl ProviderRoots {
    pub fn detect_user_home() -> Self {
        let home = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
        Self {
            claude_projects: home.join(".claude").join("projects"),
            codex_sessions: home.join(".codex").join("sessions"),
            antigravity_brain: home.join(".gemini").join("antigravity").join("brain"),
            copilot_sessions: home.join(".copilot").join("session-state"),
            cursor_projects: home.join(".cursor").join("projects"),
            opencode_data: home.join(".local").join("share").join("opencode"),
        }
    }
}

/// Incremental, strictly read-only multi-provider trace scanner.
pub struct TraceScanner {
    roots: ProviderRoots,
    session_workspaces: HashMap<String, String>,
    opencode_last_seen_ms: i64,
}

impl TraceScanner {
    pub fn new(roots: ProviderRoots) -> Self {
        Self {
            roots,
            session_workspaces: HashMap::new(),
            opencode_last_seen_ms: 0,
        }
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
                vec![self.roots.antigravity_brain.clone()],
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
        enabled: &std::collections::BTreeMap<ProviderKind, bool>,
        initial_lookback_hours: u64,
    ) -> Vec<TelemetryEvent> {
        let mut collected = Vec::new();
        let cutoff_ms = now_ms() - (initial_lookback_hours as i64) * 3_600_000;

        if *enabled.get(&ProviderKind::Claude).unwrap_or(&true) {
            self.scan_claude(db, cutoff_ms, &mut collected);
        }
        if *enabled.get(&ProviderKind::Codex).unwrap_or(&true) {
            self.scan_codex(db, cutoff_ms, &mut collected);
        }
        if *enabled.get(&ProviderKind::Antigravity).unwrap_or(&true) {
            self.scan_antigravity(db, cutoff_ms, &mut collected);
        }
        if *enabled.get(&ProviderKind::Copilot).unwrap_or(&true) {
            self.scan_copilot(db, cutoff_ms, &mut collected);
        }
        if *enabled.get(&ProviderKind::Cursor).unwrap_or(&true) {
            self.scan_cursor(db, cutoff_ms, &mut collected);
        }
        if *enabled.get(&ProviderKind::Opencode).unwrap_or(&true) {
            self.scan_opencode(cutoff_ms, &mut collected);
        }

        collected
    }

    fn scan_claude(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let files = find_recent_files(&self.roots.claude_projects, ".jsonl", 2, cutoff_ms, 60);
        for file in files {
            if is_denied_credential_path(&file) {
                continue;
            }
            let session_id = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("claude")
                .to_string();
            let ws_hint = file
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                .map(decode_project_dir_hint)
                .unwrap_or_else(|| "Claude Workspace".into());
            let mtime = file_mtime_ms(&file);
            for line in tail_new_lines(db, &file, mtime) {
                out.extend(parse_claude_line(&line, &session_id, &ws_hint, mtime));
            }
        }
    }

    fn scan_codex(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let files = find_recent_files(&self.roots.codex_sessions, ".jsonl", 4, cutoff_ms, 60);
        for file in files {
            if is_denied_credential_path(&file) {
                continue;
            }
            let session_id = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("codex")
                .to_string();
            let mtime = file_mtime_ms(&file);
            let mut ws = self
                .session_workspaces
                .get(&session_id)
                .cloned()
                .unwrap_or_else(|| "Codex Workspace".into());
            for line in tail_new_lines(db, &file, mtime) {
                let evs = parse_codex_line(&line, &session_id, &ws, mtime);
                for ev in evs {
                    if ev.workspace_path != "Codex Workspace" && !ev.workspace_path.is_empty() {
                        ws = ev.workspace_path.clone();
                        self.session_workspaces
                            .insert(session_id.clone(), ws.clone());
                    }
                    out.push(ev);
                }
            }
        }
    }

    fn scan_antigravity(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let Ok(entries) = fs::read_dir(&self.roots.antigravity_brain) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let conv_id = entry.file_name().to_string_lossy().to_string();
            let transcript = entry
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            if !transcript.is_file() || is_denied_credential_path(&transcript) {
                continue;
            }
            let mtime = file_mtime_ms(&transcript);
            if mtime < cutoff_ms {
                continue;
            }
            let mut ws = self
                .session_workspaces
                .get(&conv_id)
                .cloned()
                .unwrap_or_else(|| "Antigravity Workspace".into());
            for line in tail_new_lines(db, &transcript, mtime) {
                let evs = parse_antigravity_line(&line, &conv_id, &ws, mtime);
                for ev in evs {
                    if ev.workspace_path != "Antigravity Workspace" && !ev.workspace_path.is_empty()
                    {
                        ws = ev.workspace_path.clone();
                        self.session_workspaces.insert(conv_id.clone(), ws.clone());
                    }
                    out.push(ev);
                }
            }
        }
    }

    fn scan_copilot(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let Ok(entries) = fs::read_dir(&self.roots.copilot_sessions) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let sid = entry.file_name().to_string_lossy().to_string();
            if sid.starts_with('.') {
                continue;
            }
            let events_file = entry.path().join("events.jsonl");
            if !events_file.is_file() || is_denied_credential_path(&events_file) {
                continue;
            }
            let mtime = file_mtime_ms(&events_file);
            if mtime < cutoff_ms {
                continue;
            }
            let ws = read_copilot_workspace_yaml(&entry.path().join("workspace.yaml"))
                .unwrap_or_else(|| "Copilot Workspace".into());
            for line in tail_new_lines(db, &events_file, mtime) {
                out.extend(parse_copilot_line(&line, &sid, &ws, mtime));
            }
        }
    }

    fn scan_cursor(&mut self, db: &RadarDb, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let files = find_recent_files(&self.roots.cursor_projects, ".jsonl", 4, cutoff_ms, 60);
        for file in files {
            if is_denied_credential_path(&file) {
                continue;
            }
            let sid = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("cursor")
                .to_string();
            let ws_hint = file
                .ancestors()
                .find(|a| a.parent() == Some(self.roots.cursor_projects.as_path()))
                .and_then(|a| a.file_name())
                .and_then(|s| s.to_str())
                .map(decode_project_dir_hint)
                .unwrap_or_else(|| "Cursor Workspace".into());
            let mtime = file_mtime_ms(&file);
            for line in tail_new_lines(db, &file, mtime) {
                out.extend(parse_cursor_line(&line, &sid, &ws_hint, mtime));
            }
        }
    }

    /// Read-only inspection of OpenCode (`storage/session_diff/*.json` + read-only `opencode.db`).
    /// Strictly NEVER opens `auth.json` or any credential file.
    fn scan_opencode(&mut self, cutoff_ms: i64, out: &mut Vec<TelemetryEvent>) {
        let db_path = self.roots.opencode_data.join("opencode.db");
        if db_path.is_file() && !is_denied_credential_path(&db_path) {
            if let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                let _ = conn.pragma_update(None, "busy_timeout", 500);
                let since = self.opencode_last_seen_ms.max(cutoff_ms);
                let query = "SELECT id, directory, title, time_updated FROM session WHERE time_updated > ?1 ORDER BY time_updated ASC LIMIT 60";
                if let Ok(mut stmt) = conn.prepare(query) {
                    if let Ok(rows) = stmt.query_map([since], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    }) {
                        for item in rows.flatten() {
                            let (id, dir, title, updated) = item;
                            if updated > self.opencode_last_seen_ms {
                                self.opencode_last_seen_ms = updated;
                            }
                            let (phase, action) = infer_phase_from_tool("opencode");
                            let _ = (phase, action);
                            out.push(TelemetryEvent {
                                session_id: format!("opencode:{}", id),
                                provider: ProviderKind::Opencode,
                                workspace_path: dir.unwrap_or_else(|| "OpenCode Workspace".into()),
                                timestamp_ms: updated,
                                phase: AgentPhase::Thinking,
                                kind: TelemetryEventKind::SessionStarted,
                                title: title.map(|t| bounded_chars(&redact_secrets(&t), 120)),
                                model: None,
                                tool_name: None,
                                target_path: None,
                                file_action: None,
                                command_summary: None,
                                detail_redacted: None,
                                status: Some("ok".into()),
                            });
                        }
                    }
                }
            }
        }

        // Also scan storage/session_diff/*.json for touched file diffs
        let diff_dir = self
            .roots
            .opencode_data
            .join("storage")
            .join("session_diff");
        let files = find_recent_files(&diff_dir, ".json", 1, cutoff_ms, 30);
        for file in files {
            if is_denied_credential_path(&file) {
                continue;
            }
            let mtime = file_mtime_ms(&file);
            if mtime <= self.opencode_last_seen_ms && self.opencode_last_seen_ms > 0 {
                continue;
            }
            let sid = file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("opencode")
                .to_string();
            if let Ok(raw) = fs::read_to_string(&file) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(arr) = val.as_array() {
                        for entry in arr.iter().take(20) {
                            if let Some(path) = entry.get("file").and_then(|v| v.as_str()) {
                                out.push(TelemetryEvent {
                                    session_id: format!("opencode:{}", sid),
                                    provider: ProviderKind::Opencode,
                                    workspace_path: "OpenCode Workspace".into(),
                                    timestamp_ms: mtime,
                                    phase: AgentPhase::Editing,
                                    kind: TelemetryEventKind::FileTouch,
                                    title: None,
                                    model: None,
                                    tool_name: Some("session_diff".into()),
                                    target_path: Some(path.to_string()),
                                    file_action: Some(FileAction::Edit),
                                    command_summary: None,
                                    detail_redacted: None,
                                    status: Some("ok".into()),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
}

fn read_copilot_workspace_yaml(path: &Path) -> Option<String> {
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

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(now_ms)
}

fn find_recent_files(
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
            if depth > 0 {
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

/// Tail newly appended lines from `path` using persisted byte offsets in `RadarDb`.
/// Caps each read chunk to 512KB per scan tick to prevent blocking or memory spikes.
fn tail_new_lines(db: &RadarDb, path: &Path, mtime_ms: i64) -> Vec<String> {
    let key = path.to_string_lossy().to_string();
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    let file_len = meta.len();
    let prev = db.get_cursor(&key).ok().flatten();
    let mut start_offset = match prev {
        Some((off, _)) if off <= file_len => off,
        Some(_) => 0, // File rotated/truncated
        None => {
            // Cold start on huge log file: read only the last 256KB tail for instant boot.
            file_len.saturating_sub(256 * 1024)
        }
    };
    if start_offset >= file_len {
        return Vec::new();
    }

    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    if file.seek(SeekFrom::Start(start_offset)).is_err() {
        return Vec::new();
    }

    let mut reader = BufReader::new(file);
    let mut lines = Vec::new();
    let mut bytes_read = 0u64;
    let mut buf = String::new();

    // If we jumped into the middle of a huge file on cold start, skip the partial first line.
    if prev.is_none() && start_offset > 0 {
        if let Ok(n) = reader.read_line(&mut buf) {
            start_offset += n as u64;
            bytes_read += n as u64;
            buf.clear();
        }
    }

    while bytes_read < 512 * 1024 {
        buf.clear();
        match reader.read_line(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                // Only advance over complete newline-terminated lines so we never parse half-written JSON.
                if !buf.ends_with('\n') {
                    break;
                }
                bytes_read += n as u64;
                start_offset += n as u64;
                let trimmed = buf.trim();
                if !trimmed.is_empty() {
                    lines.push(trimmed.to_string());
                }
            }
            Err(_) => break,
        }
    }

    let _ = db.set_cursor(&key, start_offset, mtime_ms);
    lines
}
