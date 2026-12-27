//! Token collector (`D-010`, `D-015`): reads the counters that each provider already saved,
//! from its first session until now, and keeps following them. Counters only, never content.

use asteroide_domain::radar::{ProviderKind, TokenCounts, UsageProgress, UsageRecord};
use asteroide_store::RadarDb;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use crate::parsers::{now_ms, parse_ts_ms};
use crate::scanner::{
    antigravity_transcripts_since, find_recent_files, open_read_only, sqlite_stamp, ProviderRoots,
};

const BATCH: usize = 1000;
const LIVE_EVERY: Duration = Duration::from_secs(5);
const LIVE_FILES: usize = 12;
/// After the initial full scan, incremental passes only inspect files touched within 24 h.
const INCREMENTAL_LOOKBACK_MS: i64 = 24 * 3_600_000;
/// Periodic full sweep interval after the initial pass, to catch restored or backdated traces.
const FULL_SWEEP_EVERY: Duration = Duration::from_secs(600);
/// Skip re-opening unchanged external SQLite databases once their mtime has settled past this window.
const SQLITE_SETTLE_MS: i64 = 2_000;
/// OpenCode completes the counters of a message after creating it: read the last ones again.
const REREAD_ROWS: i64 = 200;

fn n(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// Claude repeats the same request on several lines: the id is the request, not the line.
pub fn claude_usage(line: &str, file_session: &str) -> Option<UsageRecord> {
    if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
        return None;
    }
    let val: Value = serde_json::from_str(line).ok()?;
    if val.get("type")?.as_str()? != "assistant" {
        return None;
    }
    let msg = val.get("message")?;
    let model = msg.get("model")?.as_str()?;
    if model == "<synthetic>" {
        return None;
    }
    let usage = msg.get("usage")?;
    let root = val
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or(file_session);
    let agent = val
        .get("agentId")
        .and_then(Value::as_str)
        .filter(|_| val.get("isSidechain").and_then(Value::as_bool) == Some(true));
    Some(UsageRecord {
        id: format!("claude:{}", msg.get("id")?.as_str()?),
        provider: ProviderKind::Claude,
        session_id: match agent {
            Some(a) => format!("claude:{root}:{a}"),
            None => format!("claude:{root}"),
        },
        model: Some(model.to_string()),
        timestamp_ms: parse_ts_ms(val.get("timestamp"), 0),
        tokens: TokenCounts {
            input_tokens: n(usage, "input_tokens"),
            output_tokens: n(usage, "output_tokens"),
            cache_read_tokens: n(usage, "cache_read_input_tokens"),
            cache_write_tokens: n(usage, "cache_creation_input_tokens"),
            reasoning_tokens: usage
                .pointer("/output_tokens_details/thinking_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        },
        context_window: None,
        cost_usd: 0.0,
        unsplit_tokens: 0,
    })
}

/// Codex counts cached tokens inside `input_tokens`: they are taken out.
pub fn codex_usage(line: &str, session: &str, window: &mut Option<u64>) -> Option<UsageRecord> {
    let is_record = line.contains("\"token_usage_record\"");
    if !is_record && !line.contains("\"model_context_window\"") {
        return None;
    }
    let val: Value = serde_json::from_str(line).ok()?;
    let payload = val.get("payload")?;
    if let Some(w) = payload
        .pointer("/info/model_context_window")
        .and_then(Value::as_u64)
    {
        *window = Some(w);
    }
    if val.get("type")?.as_str()? != "token_usage_record" {
        return None;
    }
    let usage = payload.get("usage")?;
    let cache_read = n(usage, "cached_input_tokens");
    let cache_write = n(usage, "cache_write_input_tokens");
    Some(UsageRecord {
        id: format!("codex:{}", payload.get("response_id")?.as_str()?),
        provider: ProviderKind::Codex,
        session_id: format!("codex:{session}"),
        model: payload
            .get("model")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        timestamp_ms: parse_ts_ms(val.get("timestamp"), 0),
        tokens: TokenCounts {
            input_tokens: n(usage, "input_tokens").saturating_sub(cache_read + cache_write),
            output_tokens: n(usage, "output_tokens"),
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            reasoning_tokens: n(usage, "reasoning_output_tokens"),
        },
        context_window: *window,
        cost_usd: 0.0,
        unsplit_tokens: 0,
    })
}

pub fn antigravity_usage(line: &str, conversation: &str) -> Option<UsageRecord> {
    if !line.contains("\"output_tokens\"") {
        return None;
    }
    let val: Value = serde_json::from_str(line).ok()?;
    if val.get("type")?.as_str()? != "PLANNER_RESPONSE" {
        return None;
    }
    Some(UsageRecord {
        id: format!(
            "antigravity:{conversation}:{}",
            val.get("step_index")?.as_i64()?
        ),
        provider: ProviderKind::Antigravity,
        session_id: format!("antigravity:{conversation}"),
        model: val
            .get("model")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        timestamp_ms: parse_ts_ms(val.get("created_at"), 0),
        tokens: TokenCounts {
            input_tokens: n(&val, "input_tokens"),
            output_tokens: n(&val, "output_tokens"),
            cache_read_tokens: n(&val, "cache_read_tokens"),
            ..Default::default()
        },
        context_window: None,
        cost_usd: 0.0,
        unsplit_tokens: 0,
    })
}

#[derive(Clone)]
struct TraceFile {
    provider: ProviderKind,
    session: String,
    path: PathBuf,
}

pub struct UsageCollector {
    roots: ProviderRoots,
    offsets: HashMap<PathBuf, u64>,
    windows: HashMap<PathBuf, Option<u64>>,
    initial_done: bool,
    last_full_sweep: Option<Instant>,
    opencode_stamp: (u64, i64),
    copilot_stamp: (u64, i64),
    codex_index_stamp: (u64, i64),
}

impl UsageCollector {
    pub fn new(roots: ProviderRoots) -> Self {
        Self {
            roots,
            offsets: HashMap::new(),
            windows: HashMap::new(),
            initial_done: false,
            last_full_sweep: None,
            opencode_stamp: (0, 0),
            copilot_stamp: (0, 0),
            codex_index_stamp: (0, 0),
        }
    }

    fn trace_files(&self, cutoff_ms: Option<i64>) -> Vec<TraceFile> {
        let mut files = Vec::new();
        for (provider, root) in [
            (ProviderKind::Claude, &self.roots.claude_projects),
            (ProviderKind::Codex, &self.roots.codex_sessions),
        ] {
            let found = match cutoff_ms {
                Some(cutoff) => find_recent_files(root, ".jsonl", 7, cutoff, 200),
                None => {
                    let mut all = Vec::new();
                    list_jsonl(root, 7, &mut all);
                    all
                }
            };
            files.extend(found.into_iter().map(|path| {
                TraceFile {
                    provider,
                    session: path
                        .file_stem()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    path,
                }
            }));
        }
        let ag_cutoff = cutoff_ms.unwrap_or(i64::MIN);
        for (root, _) in self.roots.antigravity() {
            files.extend(
                antigravity_transcripts_since(root, ag_cutoff)
                    .into_iter()
                    .map(|(session, path, _)| TraceFile {
                        provider: ProviderKind::Antigravity,
                        session,
                        path,
                    }),
            );
        }
        if cutoff_ms.is_none() {
            // Newest first on full history sweep: what is running now counts before old history.
            files.sort_by_cached_key(|f| {
                std::cmp::Reverse(std::fs::metadata(&f.path).and_then(|m| m.modified()).ok())
            });
        }
        files
    }

    /// Read everything that is new in every source. The first pass reads the whole history;
    /// subsequent passes inspect only recent files (and run a periodic full sweep every 10 min).
    pub fn collect(
        &mut self,
        db: &RadarDb,
        cancel: &CancellationToken,
        progress: &RwLock<UsageProgress>,
    ) {
        let full_sweep = !self.initial_done
            || self
                .last_full_sweep
                .is_none_or(|t| t.elapsed() >= FULL_SWEEP_EVERY);
        let cutoff = (!full_sweep).then(|| now_ms() - INCREMENTAL_LOOKBACK_MS);
        let files = self.trace_files(cutoff);
        let first_pass = {
            let mut p = progress.write().expect("usage progress lock");
            if full_sweep || !p.complete {
                p.sources_total = files.len() as u64 + 3;
            }
            if !p.complete {
                p.sources_done = 0;
            }
            !p.complete
        };
        let step = || {
            if first_pass {
                progress.write().expect("usage progress lock").sources_done += 1;
            }
        };
        // Databases first: they are quick and cover a lot of history.
        let _ = self.collect_opencode(db);
        step();
        let _ = self.collect_copilot(db);
        step();
        let _ = self.collect_codex_index(db);
        step();
        let mut last_live = Instant::now();
        for file in &files {
            if cancel.is_cancelled() {
                return;
            }
            self.collect_file(db, file, cancel);
            step();
            // The first pass takes minutes: keep the live sessions up to date meanwhile.
            if first_pass && last_live.elapsed() >= LIVE_EVERY {
                for live in files.iter().take(LIVE_FILES) {
                    self.collect_file(db, live, cancel);
                }
                last_live = Instant::now();
            }
        }
        if full_sweep {
            self.initial_done = true;
            self.last_full_sweep = Some(Instant::now());
        }
        let mut p = progress.write().expect("usage progress lock");
        p.sources_done = p.sources_total;
        p.complete = true;
    }

    fn collect_file(&mut self, db: &RadarDb, file: &TraceFile, cancel: &CancellationToken) {
        let Ok(len) = std::fs::metadata(&file.path).map(|m| m.len()) else {
            return;
        };
        if self.offsets.get(&file.path) == Some(&len) {
            return;
        }
        let key = format!("usage:{}", file.path.display());
        let mut offset = db
            .get_cursor(&key)
            .ok()
            .flatten()
            .map(|(off, _)| off)
            .filter(|off| *off <= len)
            .unwrap_or(0);
        if offset == len {
            self.offsets.insert(file.path.clone(), len);
            return;
        }
        let Ok(mut handle) = File::open(&file.path) else {
            return;
        };
        if handle.seek(SeekFrom::Start(offset)).is_err() {
            return;
        }
        let mut window = self.windows.get(&file.path).copied().flatten();
        let mut reader = BufReader::with_capacity(64 * 1024, handle);
        let mut batch: Vec<UsageRecord> = Vec::new();
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let read = reader.read_until(b'\n', &mut buf).unwrap_or(0);
            let ended = read == 0 || !buf.ends_with(b"\n");
            if !ended {
                offset += read as u64;
                if let Ok(line) = std::str::from_utf8(&buf) {
                    batch.extend(match file.provider {
                        ProviderKind::Claude => claude_usage(line, &file.session),
                        ProviderKind::Codex => codex_usage(line, &file.session, &mut window),
                        _ => antigravity_usage(line, &file.session),
                    });
                }
            }
            let stop = ended || cancel.is_cancelled();
            if batch.len() >= BATCH || stop {
                // The position only advances after its records are safe.
                if db.upsert_usage(&batch).is_err() || db.set_cursor(&key, offset, 0).is_err() {
                    return;
                }
                batch.clear();
            }
            if stop {
                break;
            }
        }
        self.windows.insert(file.path.clone(), window);
        self.offsets.insert(file.path.clone(), offset);
    }

    fn collect_opencode(&mut self, db: &RadarDb) -> rusqlite::Result<()> {
        let path = self.roots.opencode_data.join("opencode.db");
        let stamp = sqlite_stamp(&path);
        if stamp == (0, 0)
            || (stamp == self.opencode_stamp && now_ms() - stamp.1 > SQLITE_SETTLE_MS)
        {
            return Ok(());
        }
        let Some(conn) = open_read_only(&path) else {
            return Ok(());
        };
        self.opencode_stamp = stamp;
        // Both tables hold the same messages during OpenCode's migration: the id removes repeats.
        for (table, filter, model) in [
            (
                "session_message",
                "type = 'assistant'",
                "json_extract(data, '$.model.id')",
            ),
            (
                "message",
                "json_extract(data, '$.role') = 'assistant'",
                "json_extract(data, '$.modelID')",
            ),
        ] {
            let sql = format!(
                "SELECT rowid, id, session_id, {model}, time_created,
                    json_extract(data, '$.tokens.input'), json_extract(data, '$.tokens.output'),
                    json_extract(data, '$.tokens.cache.read'), json_extract(data, '$.tokens.cache.write'),
                    json_extract(data, '$.tokens.reasoning'), json_extract(data, '$.cost')
                 FROM {table} WHERE rowid > ?1 AND {filter} ORDER BY rowid LIMIT 5000"
            );
            let build = |r: &rusqlite::Row<'_>| {
                let reasoning = count(r, 9)?;
                Ok(UsageRecord {
                    id: format!("opencode:{}", r.get::<_, String>(1)?),
                    provider: ProviderKind::Opencode,
                    session_id: format!("opencode:{}", r.get::<_, String>(2)?),
                    model: r.get(3)?,
                    timestamp_ms: r.get(4)?,
                    tokens: TokenCounts {
                        input_tokens: count(r, 5)?,
                        // OpenCode reports reasoning apart from the output.
                        output_tokens: count(r, 6)? + reasoning,
                        cache_read_tokens: count(r, 7)?,
                        cache_write_tokens: count(r, 8)?,
                        reasoning_tokens: reasoning,
                    },
                    context_window: None,
                    cost_usd: r.get::<_, Option<f64>>(10)?.unwrap_or(0.0),
                    unsplit_tokens: 0,
                })
            };
            collect_rows(
                db,
                &conn,
                &format!("usage:{}#{table}", path.display()),
                &sql,
                build,
            )?;
        }
        Ok(())
    }

    fn collect_copilot(&mut self, db: &RadarDb) -> rusqlite::Result<()> {
        let path = &self.roots.copilot_db;
        let stamp = sqlite_stamp(path);
        if stamp == (0, 0) || (stamp == self.copilot_stamp && now_ms() - stamp.1 > SQLITE_SETTLE_MS)
        {
            return Ok(());
        }
        let Some(conn) = open_read_only(path) else {
            return Ok(());
        };
        self.copilot_stamp = stamp;
        let sql = "SELECT rowid, COALESCE(event_id, id), session_id, model, created_at,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
                   FROM assistant_usage_events WHERE rowid > ?1 ORDER BY rowid LIMIT 5000";
        collect_rows(db, &conn, &format!("usage:{}", path.display()), sql, |r| {
            let (read, write) = (count(r, 7)?, count(r, 8)?);
            let id: rusqlite::types::Value = r.get(1)?;
            let created: Option<String> = r.get(4)?;
            Ok(UsageRecord {
                id: match id {
                    rusqlite::types::Value::Text(t) => format!("copilot:{t}"),
                    other => format!("copilot:{other:?}"),
                },
                provider: ProviderKind::Copilot,
                session_id: format!("copilot:{}", r.get::<_, String>(2)?),
                model: r.get(3)?,
                timestamp_ms: parse_ts_ms(created.map(Value::String).as_ref(), 0),
                tokens: TokenCounts {
                    // Copilot counts the cache inside the input.
                    input_tokens: count(r, 5)?.saturating_sub(read + write),
                    output_tokens: count(r, 6)?,
                    cache_read_tokens: read,
                    cache_write_tokens: write,
                    reasoning_tokens: count(r, 9)?,
                },
                context_window: None,
                cost_usd: 0.0,
                unsplit_tokens: 0,
            })
        })
    }

    /// Threads whose trace was deleted only keep a total, which includes the cache.
    fn collect_codex_index(&mut self, db: &RadarDb) -> rusqlite::Result<()> {
        let stamp = sqlite_stamp(&self.roots.codex_state_db);
        if stamp == (0, 0)
            || (stamp == self.codex_index_stamp && now_ms() - stamp.1 > SQLITE_SETTLE_MS)
        {
            return Ok(());
        }
        let Some(conn) = open_read_only(&self.roots.codex_state_db) else {
            return Ok(());
        };
        self.codex_index_stamp = stamp;
        let mut stmt = conn.prepare(
            "SELECT id, rollout_path, model, tokens_used, updated_at FROM threads WHERE tokens_used > 0",
        )?;
        let records: Vec<UsageRecord> = stmt
            .query_map([], |r| {
                let secs: i64 = r.get(4)?;
                Ok((
                    r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    UsageRecord {
                        id: format!("codex-thread:{}", r.get::<_, String>(0)?),
                        provider: ProviderKind::Codex,
                        session_id: format!("codex:{}", r.get::<_, String>(0)?),
                        model: r.get(2)?,
                        timestamp_ms: if secs > 10_000_000_000 {
                            secs
                        } else {
                            secs * 1000
                        },
                        tokens: TokenCounts::default(),
                        context_window: None,
                        cost_usd: 0.0,
                        unsplit_tokens: count(r, 3)?,
                    },
                ))
            })?
            .flatten()
            .filter(|(rollout, _)| !Path::new(rollout.trim_start_matches(r"\\?\")).is_file())
            .map(|(_, record)| record)
            .collect();
        let _ = db.upsert_usage(&records);
        Ok(())
    }
}

fn count(r: &rusqlite::Row<'_>, i: usize) -> rusqlite::Result<u64> {
    Ok(r.get::<_, Option<f64>>(i)?.unwrap_or(0.0).max(0.0) as u64)
}

fn collect_rows(
    db: &RadarDb,
    conn: &Connection,
    key: &str,
    sql: &str,
    build: impl Fn(&rusqlite::Row<'_>) -> rusqlite::Result<UsageRecord>,
) -> rusqlite::Result<()> {
    let last = db
        .get_cursor(key)
        .ok()
        .flatten()
        .map_or(0, |(o, _)| o as i64);
    let mut from = (last - REREAD_ROWS).max(0);
    let mut stmt = conn.prepare(sql)?;
    loop {
        let mut seen = 0;
        let mut newest = from;
        let mut records = Vec::new();
        let mut rows = stmt.query([from])?;
        while let Some(row) = rows.next()? {
            seen += 1;
            newest = row.get(0)?;
            let record = build(row)?;
            // A message without counters has not finished, or failed before using tokens.
            if record.tokens.total() + record.tokens.cache_read_tokens > 0 {
                records.push(record);
            }
        }
        drop(rows);
        if db.upsert_usage(&records).is_err()
            || db.set_cursor(key, newest.max(last) as u64, 0).is_err()
        {
            return Ok(());
        }
        if seen < 5000 {
            return Ok(());
        }
        from = newest;
    }
}

fn list_jsonl(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() && depth > 0 && entry.file_name() != "tool-results" {
            list_jsonl(&entry.path(), depth - 1, out);
        } else if kind.is_file() && entry.path().extension().is_some_and(|e| e == "jsonl") {
            out.push(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const CLAUDE: &str = r#"{"type":"assistant","sessionId":"s","timestamp":"2026-10-02T10:00:00Z","message":{"id":"m1","model":"opus","usage":{"input_tokens":3,"output_tokens":OUT,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}"#;

    #[test]
    fn codex_input_excludes_what_came_from_the_cache() {
        let mut window = None;
        assert!(codex_usage(
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"model_context_window":258400}}}"#,
            "r1",
            &mut window
        )
        .is_none());
        let r = codex_usage(
            r#"{"timestamp":"2026-12-23T17:44:08Z","type":"token_usage_record","payload":{"response_id":"x","model":"gpt","usage":{"input_tokens":1000,"cached_input_tokens":700,"cache_write_input_tokens":100,"output_tokens":40,"reasoning_output_tokens":30}}}"#,
            "r1",
            &mut window,
        )
        .unwrap();
        assert_eq!(r.tokens.input_tokens, 200);
        assert_eq!(r.tokens.total(), 340);
        assert_eq!(r.context_window, Some(258_400));
    }

    #[test]
    fn reads_old_history_once_and_then_only_what_is_new() {
        let dir = tempdir().unwrap();
        let projects = dir.path().join("projects/p/s/subagents");
        std::fs::create_dir_all(&projects).unwrap();
        let file = dir.path().join("projects/p/s.jsonl");
        let line = |out: &str| CLAUDE.replace("OUT", out) + "\n";
        std::fs::write(&file, line("1") + &line("20")).unwrap();
        std::fs::write(
            projects.join("agent-a.jsonl"),
            line("5").replace("\"m1\"", "\"m2\"").replace(
                "{\"type\"",
                "{\"isSidechain\":true,\"agentId\":\"a\",\"type\"",
            ),
        )
        .unwrap();

        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let roots = ProviderRoots {
            claude_projects: dir.path().join("projects"),
            ..Default::default()
        };
        let progress = RwLock::new(UsageProgress::default());
        let cancel = CancellationToken::new();
        let mut collector = UsageCollector::new(roots.clone());
        collector.collect(&db, &cancel, &progress);
        let report = db.usage_report().unwrap();
        assert!(progress.read().unwrap().complete);
        assert_eq!(report.total.requests, 2);
        assert_eq!(report.total.total_tokens, (3 + 50 + 20) + (3 + 50 + 5));
        assert!(db.session_usage("claude:s:a").unwrap().is_some());

        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap();
        f.write_all(line("7").replace("\"m1\"", "\"m3\"").as_bytes())
            .unwrap();
        // A new collector (a restart) continues from the saved position.
        UsageCollector::new(roots).collect(&db, &cancel, &progress);
        assert_eq!(db.usage_report().unwrap().total.requests, 3);
    }

    #[test]
    fn opencode_counts_a_migrated_message_once_and_updates_the_unfinished_one() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("opencode.db");
        let oc = Connection::open(&path).unwrap();
        oc.execute_batch(
            r#"CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
               CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
               INSERT INTO message VALUES ('m1','s',1000,'{"role":"assistant","modelID":"k","tokens":{"input":10,"output":2,"reasoning":3,"cache":{"read":100,"write":4}}}');
               INSERT INTO session_message VALUES ('m1','s','assistant',1000,'{"model":{"id":"k"},"tokens":{"input":10,"output":2,"reasoning":3,"cache":{"read":100,"write":4}}}');
               INSERT INTO session_message VALUES ('m2','s','assistant',2000,'{"model":{"id":"k"}}');"#,
        )
        .unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let progress = RwLock::new(UsageProgress::default());
        let mut c = UsageCollector::new(ProviderRoots {
            opencode_data: dir.path().to_path_buf(),
            ..Default::default()
        });
        c.collect(&db, &CancellationToken::new(), &progress);
        let t = db.usage_report().unwrap().total;
        assert_eq!((t.requests, t.total_tokens), (1, 19));
        oc.execute(
            r#"UPDATE session_message SET data = '{"model":{"id":"k"},"tokens":{"input":5,"output":1}}' WHERE id = 'm2'"#,
            [],
        )
        .unwrap();
        c.collect(&db, &CancellationToken::new(), &progress);
        assert_eq!(db.usage_report().unwrap().total.total_tokens, 25);
    }
}
