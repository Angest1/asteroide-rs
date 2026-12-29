//! Read-only view of the operating system processes that belong to agents (`D-014`).
//! It links each running CLI with its trace session and with the agent that launched it.

use asteroide_domain::radar::{
    AgentPhase, ProviderKind, RadarSession, SessionOrigin, TelemetryEvent, TelemetryEventKind,
    STATUS_BACKGROUND,
};
use asteroide_store::{RadarDb, RadarHistoryQuery};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::parsers::{claude_open_background, clean_title, now_ms};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub started_ms: i64,
}

/// A provider CLI doing one delegated job, as told by its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegatedCli {
    pub provider: ProviderKind,
    pub prompt: Option<String>,
    pub conversation: Option<String>,
}

/// Process names that can match `classify_cli` and therefore need `cmd` and `cwd`.
fn is_cli_candidate(name: &str) -> bool {
    let base = name.to_ascii_lowercase();
    let base = base.strip_suffix(".exe").unwrap_or(&base);
    matches!(
        base,
        "agy" | "codex" | "opencode" | "copilot" | "cursor-agent"
    )
}

/// Recognize a one-shot CLI. Interactive terminals and servers are covered by their traces.
pub fn classify_cli(name: &str, args: &[String]) -> Option<DelegatedCli> {
    let base = name.to_ascii_lowercase();
    let base = base.strip_suffix(".exe").unwrap_or(&base);
    let after = |flags: &[&str]| {
        args.iter().enumerate().skip(1).find_map(|(i, a)| {
            if flags.contains(&a.as_str()) {
                return args.get(i + 1).cloned();
            }
            let (flag, value) = a.split_once('=')?;
            flags.contains(&flag).then(|| value.to_string())
        })
    };
    let has = |flag: &str| args.iter().skip(1).any(|a| a == flag);
    // Last free argument: the prompt of `codex exec …` and `opencode run …`.
    let last_free = || {
        args.last()
            .filter(|a| !a.starts_with('-') && !matches!(a.as_str(), "exec" | "run"))
            .cloned()
    };

    let print_flags = ["-p", "--print", "--prompt"];
    let (provider, prompt, conversation) = match base {
        "agy" => (
            ProviderKind::Antigravity,
            Some(after(&print_flags)?),
            after(&["--conversation"]),
        ),
        "codex" if has("exec") => (ProviderKind::Codex, last_free(), None),
        "opencode" if args.get(1).map(String::as_str) == Some("run") => (
            ProviderKind::Opencode,
            last_free(),
            after(&["--session", "-s"]),
        ),
        "copilot" => (
            ProviderKind::Copilot,
            Some(after(&print_flags)?),
            after(&["--resume"]),
        ),
        "cursor-agent" if has("-p") || has("--print") => {
            (ProviderKind::Cursor, last_free(), after(&["--resume"]))
        }
        _ => return None,
    };
    Some(DelegatedCli {
        provider,
        prompt,
        conversation,
    })
}

/// Pick the trace session of a CLI: explicit id, then same prompt, then closest start.
pub fn match_session<'a>(
    cli: &DelegatedCli,
    started_ms: i64,
    sessions: &'a [RadarSession],
    taken: &HashSet<String>,
) -> Option<&'a RadarSession> {
    let candidates = || {
        sessions.iter().filter(|s| {
            s.provider == cli.provider
                && !is_placeholder(&s.id)
                && !taken.contains(&s.id)
                && s.last_activity_ms >= started_ms - 5_000
        })
    };
    if let Some(conv) = &cli.conversation {
        let id = format!("{}:{conv}", cli.provider.as_str());
        if let Some(found) = candidates().find(|s| s.id == id) {
            return Some(found);
        }
    }
    let title = cli.prompt.as_deref().and_then(clean_title);
    let distance = |s: &&RadarSession| (s.started_at_ms - started_ms).abs();
    candidates()
        .filter(|s| Some(&s.title) == title.as_ref())
        .min_by_key(distance)
        .or_else(|| {
            candidates()
                .filter(|s| (-5_000..=60_000).contains(&(s.started_at_ms - started_ms)))
                .filter(|s| s.origin != Some(SessionOrigin::Subagent))
                .min_by_key(distance)
        })
}

fn is_placeholder(id: &str) -> bool {
    id.contains(":pid-")
}

/// Nearest ancestor that is a known agent process. A reused pid is discarded by its start time.
pub fn agent_ancestor(
    pid: u32,
    procs: &HashMap<u32, ProcessInfo>,
    agents: &HashMap<u32, String>,
) -> Option<String> {
    let mut cur = procs.get(&pid)?;
    for _ in 0..24 {
        let parent = procs.get(&cur.parent?)?;
        if parent.started_ms > cur.started_ms {
            return None;
        }
        if let Some(session) = agents.get(&parent.pid) {
            return Some(session.clone());
        }
        cur = parent;
    }
    None
}

#[derive(Debug, Clone)]
struct ClaudeProcess {
    pid: u32,
    session: String,
    cwd: Option<String>,
    name: Option<String>,
    origin: SessionOrigin,
    started_ms: i64,
    busy: bool,
}

/// Claude Code publishes `<pid>.json` for each running session. The `.key` files are never opened.
fn read_claude_processes(dir: &Path, procs: &HashMap<u32, ProcessInfo>) -> Vec<ClaudeProcess> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if path.extension()? != "json" {
                return None;
            }
            let pid: u32 = path.file_stem()?.to_str()?.parse().ok()?;
            let proc_info = procs.get(&pid)?;
            let val: Value = serde_json::from_str(&std::fs::read_to_string(&path).ok()?).ok()?;
            let started_ms = val.get("startedAt").and_then(Value::as_i64)?;
            // The file outlives a crash, and Windows reuses pids.
            if proc_info.started_ms > started_ms + 5_000 {
                return None;
            }
            let text = |k: &str| val.get(k).and_then(Value::as_str).map(ToString::to_string);
            Some(ClaudeProcess {
                pid,
                session: format!("claude:{}", text("sessionId")?),
                cwd: text("cwd"),
                name: text("name").as_deref().and_then(clean_title),
                origin: if text("entrypoint").as_deref() == Some("claude-desktop") {
                    SessionOrigin::App
                } else {
                    SessionOrigin::Cli
                },
                started_ms,
                busy: text("status").is_some_and(|s| s != "idle"),
            })
        })
        .collect()
}

/// Copilot keeps `inuse.<pid>.lock` inside the folder of each open session.
fn read_copilot_processes(dir: &Path, sessions: &[RadarSession]) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    for s in sessions
        .iter()
        .filter(|s| s.provider == ProviderKind::Copilot)
    {
        let Some(id) = s.id.strip_prefix("copilot:") else {
            continue;
        };
        for entry in std::fs::read_dir(dir.join(id))
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(pid) = name
                .strip_prefix("inuse.")
                .and_then(|n| n.strip_suffix(".lock"))
                .and_then(|n| n.parse().ok())
            {
                out.push((pid, s.id.clone()));
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct LiveProcesses {
    /// Session -> pid of its running process.
    pub by_session: HashMap<String, u32>,
    /// Sessions whose process says it is working, or that exist only to do one job.
    pub busy: HashSet<String>,
    /// Sessions with a background command whose shell is still running.
    pub background: HashSet<String>,
    /// False until the first look at the process list.
    pub ready: bool,
}

pub struct ProcessTracker {
    /// `None` when the platform does not let us list processes.
    system: Option<System>,
    claude_sessions: PathBuf,
    copilot_sessions: PathBuf,
    bound: HashMap<(u32, i64), String>,
    /// Claude processes whose earlier background commands were already looked up.
    recovered: HashSet<u32>,
    /// Finished CLIs whose launcher was already looked up.
    linked: HashSet<String>,
}

impl ProcessTracker {
    pub fn new(claude_sessions: PathBuf, copilot_sessions: PathBuf) -> Self {
        Self {
            system: System::new().ok(),
            claude_sessions,
            copilot_sessions,
            bound: HashMap::new(),
            recovered: HashSet::new(),
            linked: HashSet::new(),
        }
    }

    fn list(&mut self) -> HashMap<u32, ProcessInfo> {
        let Some(system) = &mut self.system else {
            return HashMap::new();
        };
        // Phase 1: fast process table snapshot without per-process `OpenProcess`/`ReadProcessMemory`.
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks(),
        );
        // Phase 2: query cmdline + cwd ONLY for the tiny subset of candidate agent CLI PIDs.
        let candidates: Vec<sysinfo::Pid> = system
            .processes()
            .iter()
            .filter_map(|(&pid, p)| {
                let name = p.name().to_string_lossy();
                is_cli_candidate(&name).then_some(pid)
            })
            .collect();
        if !candidates.is_empty() {
            system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&candidates),
                false,
                ProcessRefreshKind::nothing()
                    .with_cmd(UpdateKind::OnlyIfNotSet)
                    .with_cwd(UpdateKind::OnlyIfNotSet)
                    .without_tasks(),
            );
        }
        system
            .processes()
            .iter()
            .map(|(pid, p)| {
                let name = p.name().to_string_lossy().into_owned();
                let is_cli = is_cli_candidate(&name);
                let info = ProcessInfo {
                    pid: pid.as_u32(),
                    parent: p.parent().map(|p| p.as_u32()),
                    args: if is_cli {
                        p.cmd()
                            .iter()
                            .map(|a| a.to_string_lossy().into_owned())
                            .collect()
                    } else {
                        Vec::new()
                    },
                    cwd: if is_cli {
                        p.cwd()
                            .map(|c| {
                                c.to_string_lossy()
                                    .trim_end_matches(['\\', '/'])
                                    .to_string()
                            })
                            .filter(|c| !c.is_empty())
                    } else {
                        None
                    },
                    name,
                    started_ms: p.start_time() as i64 * 1000,
                };
                (info.pid, info)
            })
            .collect()
    }

    /// Look at the running processes and, when this process is the collector, save the links.
    pub fn refresh(&mut self, db: &RadarDb, collector: bool) -> LiveProcesses {
        let procs = self.list();
        self.refresh_from(db, collector, &procs)
    }

    pub fn refresh_from(
        &mut self,
        db: &RadarDb,
        collector: bool,
        procs: &HashMap<u32, ProcessInfo>,
    ) -> LiveProcesses {
        let now = now_ms();
        let sessions = db.list_sessions(now - 86_400_000, 500).unwrap_or_default();
        let mut live = LiveProcesses {
            ready: true,
            ..Default::default()
        };
        let mut agents: HashMap<u32, String> = HashMap::new();

        let claude = read_claude_processes(&self.claude_sessions, procs);
        for c in &claude {
            agents.insert(c.pid, c.session.clone());
            live.by_session.insert(c.session.clone(), c.pid);
            if c.busy {
                live.busy.insert(c.session.clone());
            }
        }
        for (pid, session) in read_copilot_processes(&self.copilot_sessions, &sessions) {
            if procs.contains_key(&pid) {
                agents.insert(pid, session.clone());
                live.by_session.insert(session, pid);
            }
        }

        let recovered = if collector {
            self.recover_background(db, &claude)
        } else {
            HashSet::new()
        };
        check_background(db, collector, &claude, procs, now, &recovered, &mut live);

        // One-shot CLIs, oldest first so that a nested one finds its parent already known.
        let mut clis: Vec<(&ProcessInfo, DelegatedCli)> = procs
            .values()
            .filter_map(|p| Some((p, classify_cli(&p.name, &p.args)?)))
            .collect();
        clis.sort_by_key(|(p, _)| (p.started_ms, p.pid));
        // A launcher and its real binary share arguments: keep only the inner one.
        let launchers: HashSet<u32> = clis
            .iter()
            .filter_map(|(p, cli)| {
                let parent = p.parent?;
                clis.iter()
                    .any(|(q, other)| q.pid == parent && other == cli)
                    .then_some(parent)
            })
            .collect();
        clis.retain(|(p, _)| !launchers.contains(&p.pid));

        let alive: HashSet<(u32, i64)> = clis.iter().map(|(p, _)| (p.pid, p.started_ms)).collect();
        let mut taken: HashSet<String> = self
            .bound
            .iter()
            .filter(|(k, id)| alive.contains(k) && !is_placeholder(id))
            .map(|(_, id)| id.clone())
            .collect();

        for (p, cli) in &clis {
            let key = (p.pid, p.started_ms);
            let placeholder = format!("{}:pid-{}-{}", cli.provider.as_str(), p.pid, p.started_ms);
            let known = self
                .bound
                .get(&key)
                .filter(|id| !is_placeholder(id))
                .cloned();
            let is_new = known.is_none();
            let session = known
                .or_else(|| {
                    match_session(cli, p.started_ms, &sessions, &taken).map(|s| s.id.clone())
                })
                .unwrap_or_else(|| placeholder.clone());

            if collector && session == placeholder && !self.bound.contains_key(&key) {
                let mut ev = TelemetryEvent::new(
                    placeholder.clone(),
                    cli.provider,
                    p.cwd.clone().unwrap_or_default(),
                    p.started_ms,
                    AgentPhase::Thinking,
                    TelemetryEventKind::SessionStarted,
                );
                ev.title = cli.prompt.as_deref().and_then(clean_title);
                ev.origin = Some(SessionOrigin::Cli);
                let _ = db.record_events(&[ev]);
            }
            if session != placeholder {
                taken.insert(session.clone());
                if collector && is_new {
                    let _ = db.delete_session(&placeholder);
                }
            }
            agents.insert(p.pid, session.clone());
            live.by_session.insert(session.clone(), p.pid);
            live.busy.insert(session.clone());
            if collector && (is_new || session == placeholder) {
                let parent = agent_ancestor(p.pid, procs, &agents)
                    .or_else(|| parent_by_command(db, p, &session));
                let _ = db.bind_process(
                    &session,
                    p.pid,
                    SessionOrigin::Cli,
                    parent.as_deref(),
                    p.cwd.as_deref(),
                );
            }
            self.bound.insert(key, session);
        }

        // Processes that ended close their session, whatever the trace says.
        let ended: Vec<(u32, i64)> = self
            .bound
            .keys()
            .filter(|k| !alive.contains(k))
            .copied()
            .collect();
        for key in ended {
            let Some(session) = self.bound.remove(&key) else {
                continue;
            };
            if collector && !live.by_session.contains_key(&session) {
                close_session(db, &sessions, &session, now);
            }
        }
        if collector {
            for s in sessions.iter().filter(|s| {
                s.pid.is_some_and(|pid| !procs.contains_key(&pid))
                    && s.current_phase != AgentPhase::Idle
                    && now - s.last_activity_ms > 15_000
                    && !live.by_session.contains_key(&s.id)
            }) {
                close_session(db, &sessions, &s.id, s.last_activity_ms);
            }
            self.link_finished_clis(db, &sessions, now);
            for c in &claude {
                let parent = agent_ancestor(c.pid, procs, &agents).filter(|p| *p != c.session);
                let _ = db.bind_process(
                    &c.session,
                    c.pid,
                    c.origin,
                    parent.as_deref(),
                    c.cwd.as_deref(),
                );
                if let Some(name) = &c.name {
                    let _ = db.set_session_title(&c.session, name);
                }
                // A busy session that has not written its trace yet.
                if c.busy
                    && now - c.started_ms < 60_000
                    && !sessions.iter().any(|s| s.id == c.session)
                {
                    let mut ev = TelemetryEvent::new(
                        c.session.clone(),
                        ProviderKind::Claude,
                        c.cwd.clone().unwrap_or_default(),
                        c.started_ms,
                        AgentPhase::Thinking,
                        TelemetryEventKind::SessionStarted,
                    );
                    ev.title = c.name.clone();
                    ev.origin = Some(c.origin);
                    let _ = db.record_events(&[ev]);
                }
            }
        }
        live
    }

    /// A command left in the background before the radar started has no new line in the trace.
    fn recover_background(&mut self, db: &RadarDb, claude: &[ClaudeProcess]) -> HashSet<String> {
        let mut found = HashSet::new();
        for c in claude {
            if !self.recovered.insert(c.pid) {
                continue;
            }
            let id = c.session.trim_start_matches("claude:");
            let Some(trace) = self
                .claude_sessions
                .parent()
                .and_then(|home| std::fs::read_dir(home.join("projects")).ok())
                .into_iter()
                .flatten()
                .flatten()
                .map(|dir| dir.path().join(format!("{id}.jsonl")))
                .find(|p| p.is_file())
            else {
                continue;
            };
            let mut traces = subagent_traces(&trace.with_extension(""), &c.session, c.started_ms);
            traces.push((c.session.clone(), trace));
            for (session, path) in traces {
                let Some(text) = read_tail(&path, TRACE_TAIL) else {
                    continue;
                };
                let open = claude_open_background(&text);
                found.extend(open.iter().cloned());
                let events: Vec<TelemetryEvent> = open
                    .into_iter()
                    .map(|call| call_state(&session, call, STATUS_BACKGROUND, 0))
                    .collect();
                let _ = db.record_events(&events);
            }
        }
        found
    }

    /// CLIs that ended before the radar could see their process still say who launched them.
    fn link_finished_clis(&mut self, db: &RadarDb, sessions: &[RadarSession], now: i64) {
        for s in sessions {
            if s.origin != Some(SessionOrigin::Cli)
                || s.parent_session_id.is_some()
                || now - s.started_at_ms < 60_000
                || !self.linked.insert(s.id.clone())
            {
                continue;
            }
            let exe = match s.provider {
                ProviderKind::Antigravity => "agy",
                ProviderKind::Codex => "codex",
                ProviderKind::Claude => "claude",
                ProviderKind::Opencode => "opencode",
                ProviderKind::Copilot => "copilot",
                _ => continue,
            };
            if let Some(parent) = launcher_of(db, exe, s.started_at_ms, &s.id) {
                let _ = db.set_parent(&s.id, &parent);
            }
        }
    }
}

const TRACE_TAIL: u64 = 8 * 1024 * 1024;
/// Distance allowed between a call in the trace and the start of its shell.
const SHELL_START_MS: i64 = 30_000;

/// Subagents of a session written since its process started, with the name the radar gives them.
fn subagent_traces(dir: &Path, session: &str, since_ms: i64) -> Vec<(String, PathBuf)> {
    std::fs::read_dir(dir.join("subagents"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            let agent = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
            let id = format!("{session}:{agent}");
            let written = entry.metadata().ok()?.modified().ok()?;
            let written = written.duration_since(std::time::UNIX_EPOCH).ok()?;
            (written.as_millis() as i64 >= since_ms).then_some((id, path))
        })
        .collect()
}

fn read_tail(path: &Path, max: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(max))).ok()?;
    let mut bytes = Vec::new();
    file.take(max).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn call_state(session: &str, call: String, status: &str, ts: i64) -> TelemetryEvent {
    let mut ev = TelemetryEvent::new(
        session,
        ProviderKind::Claude,
        "",
        ts,
        AgentPhase::Idle,
        TelemetryEventKind::ToolCompleted,
    );
    ev.call_id = Some(call);
    ev.status = Some(status.into());
    ev
}

/// Confirm each background command with its shell, and close those whose shell is gone.
fn check_background(
    db: &RadarDb,
    collector: bool,
    claude: &[ClaudeProcess],
    procs: &HashMap<u32, ProcessInfo>,
    now: i64,
    recovered: &HashSet<String>,
    live: &mut LiveProcesses,
) {
    let open = db.running_events(now - 86_400_000).unwrap_or_default();
    for ev in open.iter().filter(|e| e.is_background()) {
        // A subagent shares the process of the session that owns it.
        let owner = claude.iter().find(|c| {
            ev.session_id == c.session || ev.session_id.starts_with(&format!("{}:", c.session))
        });
        let running = owner.is_some_and(|c| {
            now - ev.timestamp_ms < SHELL_START_MS
                || procs.values().any(|p| {
                    p.parent == Some(c.pid)
                        && is_shell(&p.name)
                        && (p.started_ms - ev.timestamp_ms).abs() <= SHELL_START_MS
                })
        });
        if running {
            live.background.insert(ev.session_id.clone());
        } else if collector {
            if let Some(call) = ev.call_id.clone() {
                // One found when the radar starts ended at an unknown moment, not now.
                let ended = if recovered.contains(&call) {
                    ev.timestamp_ms
                } else {
                    now
                };
                let _ = db.record_events(&[call_state(&ev.session_id, call, "ended", ended)]);
            }
        }
    }
}

fn is_shell(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(
        name.strip_suffix(".exe").unwrap_or(&name),
        "bash" | "sh" | "zsh" | "fish" | "pwsh" | "powershell" | "cmd"
    )
}

/// The shell that launched a detached CLI may be gone: look for the command that started it.
fn parent_by_command(db: &RadarDb, p: &ProcessInfo, own_session: &str) -> Option<String> {
    let exe = p.name.to_ascii_lowercase();
    let exe = exe.strip_suffix(".exe").unwrap_or(&exe);
    launcher_of(db, exe, p.started_ms, own_session)
}

fn launcher_of(db: &RadarDb, exe: &str, started_ms: i64, own_session: &str) -> Option<String> {
    db.query_events(&RadarHistoryQuery {
        from_ms: Some(started_ms - 20_000),
        to_ms: Some(started_ms + 2_000),
        limit: 200,
        ..Default::default()
    })
    .ok()?
    .into_iter()
    .find(|e| {
        e.session_id != own_session
            && e.command_summary.as_ref().is_some_and(|c| {
                c.to_ascii_lowercase()
                    .split(|ch: char| !ch.is_alphanumeric() && ch != '-' && ch != '_')
                    .any(|word| word == exe)
            })
    })
    .map(|e| e.session_id)
}

fn close_session(db: &RadarDb, sessions: &[RadarSession], id: &str, ts: i64) {
    let Some(s) = sessions.iter().find(|s| s.id == id) else {
        return;
    };
    let mut ev = TelemetryEvent::new(
        id,
        s.provider,
        s.workspace_path.clone(),
        ts,
        AgentPhase::Idle,
        TelemetryEventKind::TurnCompleted,
    );
    ev.status = Some("closed".into());
    let _ = db.record_events(&[ev]);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(ToString::to_string).collect()
    }

    fn process(pid: u32, parent: Option<u32>, name: &str, list: &[&str], ts: i64) -> ProcessInfo {
        ProcessInfo {
            pid,
            parent,
            name: name.into(),
            args: args(list),
            cwd: Some("E:/demo".into()),
            started_ms: ts,
        }
    }

    fn table(list: Vec<ProcessInfo>) -> HashMap<u32, ProcessInfo> {
        list.into_iter().map(|p| (p.pid, p)).collect()
    }

    fn started(session: &str, provider: ProviderKind, title: &str, ts: i64) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            session,
            provider,
            "E:/demo",
            ts,
            AgentPhase::Thinking,
            TelemetryEventKind::SessionStarted,
        );
        ev.title = Some(title.into());
        ev
    }

    #[test]
    fn recognizes_one_shot_clis_only() {
        let agy = classify_cli(
            "agy.exe",
            &args(&["agy", "--conversation", "c1", "-p", "Fix it"]),
        )
        .unwrap();
        assert_eq!(agy.provider, ProviderKind::Antigravity);
        assert_eq!(agy.prompt.as_deref(), Some("Fix it"));
        assert_eq!(agy.conversation.as_deref(), Some("c1"));

        let codex = classify_cli("codex", &args(&["codex", "exec", "--json", "Do x"])).unwrap();
        assert_eq!(codex.prompt.as_deref(), Some("Do x"));

        assert!(classify_cli("agy.exe", &args(&["agy"])).is_none());
        // AsteroIDE's own question about limits is not an agent (`D-051`).
        assert!(classify_cli("agy.exe", &args(&["agy", "usage", "--json"])).is_none());
        assert!(classify_cli("codex.exe", &args(&["codex", "app-server"])).is_none());
        assert!(classify_cli("opencode.exe", &args(&["opencode", "serve"])).is_none());
        assert!(classify_cli("bash.exe", &args(&["bash", "-p", "agy"])).is_none());
    }

    #[test]
    fn a_delegated_cli_is_linked_to_the_claude_session_that_launched_it() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let now = now_ms();
        let claude_dir = dir.path().join("sessions");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(
            claude_dir.join("10.json"),
            format!(
                r#"{{"pid":10,"sessionId":"boss","cwd":"E:/demo","startedAt":{},"status":"busy","entrypoint":"claude-desktop"}}"#,
                now - 60_000
            ),
        )
        .unwrap();
        db.record_events(&[started(
            "claude:boss",
            ProviderKind::Claude,
            "Boss",
            now - 60_000,
        )])
        .unwrap();

        let boss = process(10, None, "claude.exe", &["claude"], now - 61_000);
        let shell = process(11, Some(10), "bash.exe", &["bash"], now - 9_000);
        let agy = process(
            12,
            Some(11),
            "agy.exe",
            &["agy", "-p", "Phase two"],
            now - 8_000,
        );
        let procs = table(vec![boss.clone(), shell, agy]);

        let mut tracker = ProcessTracker::new(claude_dir, dir.path().join("none"));
        // Before its trace exists, the CLI is already visible under its parent.
        let live = tracker.refresh_from(&db, true, &procs);
        let placeholder = live
            .by_session
            .keys()
            .find(|id| id.starts_with("antigravity:pid-12-"))
            .cloned()
            .unwrap();
        let get = |id: &str| {
            db.list_sessions(0, 50)
                .unwrap()
                .into_iter()
                .find(|s| s.id == id)
        };
        let shown = get(&placeholder).unwrap();
        assert_eq!(shown.title, "Phase two");
        assert_eq!(shown.parent_session_id.as_deref(), Some("claude:boss"));

        // The trace appears: it replaces the placeholder and inherits the link.
        db.record_events(&[started(
            "antigravity:conv",
            ProviderKind::Antigravity,
            "Phase two",
            now - 6_000,
        )])
        .unwrap();
        let live = tracker.refresh_from(&db, true, &procs);
        assert_eq!(live.by_session.get("antigravity:conv"), Some(&12));
        assert!(get(&placeholder).is_none());
        let real = get("antigravity:conv").unwrap();
        assert_eq!(real.parent_session_id.as_deref(), Some("claude:boss"));
        assert_eq!(real.origin, Some(SessionOrigin::Cli));

        // The process ends: the session closes even without a final line in the trace.
        let live = tracker.refresh_from(&db, true, &table(vec![boss]));
        assert!(!live.by_session.contains_key("antigravity:conv"));
        assert_eq!(
            get("antigravity:conv").unwrap().current_phase,
            AgentPhase::Idle
        );
    }

    #[test]
    fn a_paused_session_stays_live_while_its_background_shell_runs() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let now = now_ms();
        let start = now - 40 * 60_000;
        let claude_dir = dir.path().join("sessions");
        let project = dir.path().join("projects").join("E--demo");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            claude_dir.join("10.json"),
            format!(
                r#"{{"pid":10,"sessionId":"boss","cwd":"E:/demo","startedAt":{},"status":"idle"}}"#,
                start - 60_000
            ),
        )
        .unwrap();
        // The radar starts after the command: it only finds it in the trace.
        std::fs::write(
            project.join("boss.jsonl"),
            r#"{"type":"user","sessionId":"boss","toolUseResult":{"backgroundTaskId":"b"},"message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}"#,
        )
        .unwrap();
        let mut call = TelemetryEvent::new(
            "claude:boss",
            ProviderKind::Claude,
            "E:/demo",
            start,
            AgentPhase::RunningCommand,
            TelemetryEventKind::CommandExec,
        );
        call.call_id = Some("t1".into());
        call.command_summary = Some("python mutate.py".into());
        call.status = Some("ok".into());
        call.ended_at_ms = Some(start + 1_000);
        db.record_events(&[call]).unwrap();

        let boss = process(10, None, "claude.exe", &["claude"], start - 61_000);
        let shell = process(11, Some(10), "bash.exe", &["bash"], start - 4_000);
        let server = process(12, Some(10), "node.exe", &["node"], start);
        let mut tracker = ProcessTracker::new(claude_dir, dir.path().join("none"));
        let live =
            tracker.refresh_from(&db, true, &table(vec![boss.clone(), shell, server.clone()]));
        assert!(live.background.contains("claude:boss"));
        assert_eq!(db.running_events(0).unwrap().len(), 1);

        // The shell ends without a notice: the command does not stay forever.
        let live = tracker.refresh_from(&db, true, &table(vec![boss, server]));
        assert!(live.background.is_empty());
        assert!(db.running_events(0).unwrap().is_empty());
    }

    #[test]
    fn a_subagent_stays_live_while_its_background_shell_runs() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let start = now_ms() - 12 * 60_000;
        let claude_dir = dir.path().join("sessions");
        let agents = dir.path().join("projects/E--demo/boss/subagents");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::write(
            claude_dir.join("10.json"),
            format!(
                r#"{{"pid":10,"sessionId":"boss","cwd":"E:/demo","startedAt":{},"status":"idle"}}"#,
                start - 60_000
            ),
        )
        .unwrap();
        std::fs::write(dir.path().join("projects/E--demo/boss.jsonl"), "").unwrap();
        std::fs::write(
            agents.join("agent-a1.jsonl"),
            r#"{"type":"user","isSidechain":true,"agentId":"a1","sessionId":"boss","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Command running in background with ID: b1. x"}]}}"#,
        )
        .unwrap();
        let mut call = started("claude:boss:a1", ProviderKind::Claude, "Suite", start);
        call.kind = TelemetryEventKind::CommandExec;
        call.call_id = Some("t1".into());
        call.command_summary = Some("cargo test".into());
        call.status = Some("ok".into());
        call.ended_at_ms = Some(start + 1_000);
        db.record_events(std::slice::from_ref(&call)).unwrap();

        let boss = process(10, None, "claude.exe", &["claude"], start - 61_000);
        let shell = process(11, Some(10), "bash.exe", &["bash"], start + 1_000);
        let mut tracker = ProcessTracker::new(claude_dir.clone(), dir.path().join("none"));
        let live = tracker.refresh_from(&db, true, &table(vec![boss.clone(), shell]));
        assert!(live.background.contains("claude:boss:a1"));
        let live = tracker.refresh_from(&db, true, &table(vec![boss.clone()]));
        assert!(live.background.is_empty());

        // A radar that starts when it is over does not take it for something recent.
        let late = RadarDb::open(dir.path().join("late.db")).unwrap();
        late.record_events(&[call]).unwrap();
        let mut tracker = ProcessTracker::new(claude_dir, dir.path().join("none"));
        tracker.refresh_from(&late, true, &table(vec![boss]));
        assert!(late.running_events(0).unwrap().is_empty());
        assert_eq!(late.list_sessions(0, 5).unwrap()[0].last_activity_ms, start);
    }

    #[test]
    fn a_detached_cli_finds_its_parent_by_the_command_that_started_it() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let now = now_ms();
        let mut cmd = started("opencode:boss", ProviderKind::Opencode, "Boss", now - 9_000);
        cmd.kind = TelemetryEventKind::CommandExec;
        cmd.command_summary = Some("nohup agy.exe -p 'Phase two' &".into());
        db.record_events(&[cmd]).unwrap();
        let agy = process(
            12,
            Some(999),
            "agy.exe",
            &["agy", "-p", "Phase two"],
            now - 8_000,
        );
        let mut tracker = ProcessTracker::new(dir.path().join("a"), dir.path().join("b"));
        tracker.refresh_from(&db, true, &table(vec![agy]));
        let s = db.list_sessions(0, 50).unwrap();
        let child = s.iter().find(|s| s.id.contains(":pid-")).unwrap();
        assert_eq!(child.parent_session_id.as_deref(), Some("opencode:boss"));
    }

    #[test]
    fn a_reused_parent_pid_is_not_an_ancestor() {
        let procs = table(vec![
            process(10, None, "claude.exe", &["claude"], 9_000),
            process(12, Some(10), "agy.exe", &["agy", "-p", "x"], 5_000),
        ]);
        let agents = HashMap::from([(10, "claude:late".to_string())]);
        assert_eq!(agent_ancestor(12, &procs, &agents), None);
    }
}
