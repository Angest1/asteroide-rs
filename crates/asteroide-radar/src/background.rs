//! Commands that go on after the call that started them, confirmed with the running processes.
//!
//! Two kinds: the ones the agent itself sends to the background, and the ones a command leaves behind
//! (`nohup … &`), whose call has already answered. Only names, parents and start times are used.

use asteroide_domain::radar::{
    AgentPhase, ProviderKind, TelemetryEvent, TelemetryEventKind, STATUS_BACKGROUND,
};
use asteroide_store::{RadarDb, RadarHistoryQuery};
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::{HashMap, HashSet};

use crate::processes::ProcessInfo;

/// Distance allowed between a call in the trace and the start of its shell.
const SHELL_START_MS: i64 = 30_000;
/// Start times of processes have a resolution of one second.
const CLOCK_MS: i64 = 2_000;
/// How long the start of a process waits for its call to be read from the trace.
const SETTLE_MS: i64 = 15_000;
/// Without a known shell, only a short call points clearly at the process it left.
const SHORT_CALL_MS: i64 = 10_000;
/// Two minutes, at one look every four seconds.
const MAX_LOOKS: u8 = 30;
const LOOKBACK_MS: i64 = 86_400_000;

/// `cmd &`, `nohup`, `setsid`, `disown` and `Start-Process`. Not `a && b`, `2>&1` nor PowerShell `& cmd`.
static DETACHES: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)\b(?:nohup|setsid|disown|start-process|start-job)\b|[^&>|<\s;{(=][ \t]*&[ \t]*(?:$|[\r\n;)}]|[a-z(])",
    )
    .expect("detach regex")
});

/// A process that no other one can replace: the system reuses pids.
type Key = (u32, i64);

/// An agent process: its pid and its session.
pub struct Agent<'a> {
    pub pid: u32,
    pub session: &'a str,
}

#[derive(Clone)]
struct Root {
    owner: String,
    shell: Key,
}

#[derive(Default)]
pub struct BackgroundJobs {
    /// Process -> shell of the agent it comes from. It is kept when the shell ends before it.
    roots: HashMap<Key, Root>,
    /// Process left behind -> its session and call, or nothing when it belongs to no agent.
    left: HashMap<Key, Option<(String, String)>>,
    /// Looks at a process without finding its call: the history may still be on its way.
    looks: HashMap<Key, u8>,
    /// Calls that left something: only that process tells their end, not a shell of the same moment.
    detached: HashSet<(String, String)>,
}

/// What a look at the processes found.
#[derive(Default)]
pub struct Found {
    pub sessions: HashSet<String>,
    /// Calls that ended, or that turned out to go on.
    pub changes: Vec<TelemetryEvent>,
}

impl BackgroundJobs {
    /// `recovered`: calls found in an old trace, whose end nobody saw.
    pub fn check(
        &mut self,
        db: &RadarDb,
        agents: &[Agent],
        procs: &HashMap<u32, ProcessInfo>,
        now: i64,
        recovered: &HashSet<String>,
    ) -> Found {
        self.track(agents, procs);
        let mut found = Found::default();
        let jobs = self.left_behind(db, procs, now);
        self.detached.extend(jobs.iter().cloned());
        let open = db.running_events(now - LOOKBACK_MS).unwrap_or_default();
        let is_open = |session: &str, call: &str| {
            open.iter()
                .any(|e| e.session_id == session && e.call_id.as_deref() == Some(call))
        };
        for (session, call) in &jobs {
            if !is_open(session, call) {
                found
                    .changes
                    .push(call_state(session, call.clone(), STATUS_BACKGROUND, now));
            }
            found.sessions.insert(session.clone());
        }
        for ev in open.iter().filter(|e| e.is_background()) {
            let call = ev.call_id.clone().unwrap_or_default();
            let id = (ev.session_id.clone(), call.clone());
            if jobs.contains(&id)
                || (!self.detached.contains(&id) && self.has_shell(db, ev, agents, procs, now))
            {
                found.sessions.insert(ev.session_id.clone());
            } else if !call.is_empty() {
                // One found when the radar starts ended at an unknown moment, not now.
                let ended = if recovered.contains(&call) {
                    ev.timestamp_ms
                } else {
                    now
                };
                found
                    .changes
                    .push(call_state(&ev.session_id, call, "ended", ended));
            }
        }
        found
    }

    /// Remember which shell of which agent each process comes from, while the chain can be seen.
    fn track(&mut self, agents: &[Agent], procs: &HashMap<u32, ProcessInfo>) {
        let alive = |key: &Key| procs.get(&key.0).is_some_and(|p| p.started_ms == key.1);
        self.roots.retain(|key, _| alive(key));
        self.left.retain(|key, _| alive(key));
        self.looks.retain(|key, _| alive(key));
        let mut fresh = Vec::new();
        for p in procs.values() {
            let mut cur = p;
            for _ in 0..24 {
                if let Some(root) = self.roots.get(&key_of(cur)) {
                    fresh.push((key_of(p), root.clone()));
                    break;
                }
                let Some(parent) = parent_of(cur, procs) else {
                    break;
                };
                if let Some(agent) = agents.iter().find(|a| a.pid == parent.pid) {
                    if is_shell(&cur.name) {
                        let root = Root {
                            owner: agent.session.to_string(),
                            shell: key_of(cur),
                        };
                        fresh.push((key_of(p), root));
                    }
                    break;
                }
                cur = parent;
            }
        }
        self.roots.extend(fresh);
    }

    /// Calls that answered but left a process working.
    fn left_behind(
        &mut self,
        db: &RadarDb,
        procs: &HashMap<u32, ProcessInfo>,
        now: i64,
    ) -> HashSet<(String, String)> {
        for p in procs.values() {
            let key = key_of(p);
            let age = now - p.started_ms;
            if self.left.contains_key(&key)
                || is_helper(&p.name)
                || !(SETTLE_MS..LOOKBACK_MS).contains(&age)
            {
                continue;
            }
            let root = self.roots.get(&key);
            let orphan = match root {
                Some(root) => procs
                    .get(&root.shell.0)
                    .is_none_or(|shell| shell.started_ms != root.shell.1),
                None => p.parent == Some(1) || parent_of(p, procs).is_none(),
            };
            if !orphan {
                continue;
            }
            if let Some(answer) = call_that_left(db, p, root) {
                let looks = self.looks.entry(key).or_default();
                *looks += 1;
                if answer.is_some() || *looks >= MAX_LOOKS {
                    self.left.insert(key, answer);
                }
            }
        }
        self.left.values().flatten().cloned().collect()
    }

    /// Whether a process of the shell that runs this call is still there.
    fn has_shell(
        &self,
        db: &RadarDb,
        ev: &TelemetryEvent,
        agents: &[Agent],
        procs: &HashMap<u32, ProcessInfo>,
        now: i64,
    ) -> bool {
        let Some(agent) = agents.iter().find(|a| owns(a.session, &ev.session_id)) else {
            return false;
        };
        if now - ev.timestamp_ms < SHELL_START_MS {
            return true;
        }
        let shells: HashSet<Key> = procs
            .values()
            .filter(|p| !is_helper(&p.name))
            .filter_map(|p| self.roots.get(&key_of(p)))
            .filter(|root| root.owner == agent.session)
            .map(|root| root.shell)
            .collect();
        if shells
            .iter()
            .any(|(_, start)| (start - ev.timestamp_ms).abs() <= SHELL_START_MS)
        {
            return true;
        }
        // It waited for a permission or for its turn: the shell is of the last call before it.
        shells
            .iter()
            .filter(|(_, start)| *start > ev.timestamp_ms)
            .any(|(_, start)| {
                calls_between(db, ev.timestamp_ms, start + CLOCK_MS)
                    .iter()
                    .filter(|e| owns(agent.session, &e.session_id))
                    .max_by_key(|e| e.timestamp_ms)
                    .is_some_and(|last| last.call_id == ev.call_id)
            })
    }
}

/// The call that left this process. The outer `None` means that it is too soon to know.
fn call_that_left(
    db: &RadarDb,
    p: &ProcessInfo,
    root: Option<&Root>,
) -> Option<Option<(String, String)>> {
    let start = root.map_or(p.started_ms, |r| r.shell.1);
    let name = stem(&p.name);
    let mut best: Option<&TelemetryEvent> = None;
    let calls = calls_between(db, start - 600_000, start + CLOCK_MS);
    for ev in &calls {
        let command = ev.command_summary.as_deref().unwrap_or("");
        if ev.call_id.is_none()
            || !DETACHES.is_match(command)
            || root.is_some_and(|r| !owns(&r.owner, &ev.session_id))
        {
            continue;
        }
        // One known to go on, from a radar that ran before this one, has no end to compare with.
        let ended = match ev.ended_at_ms {
            Some(ended) => ended,
            None if ev.is_background() => start,
            None => return None,
        };
        let clear = root.is_some()
            || ended - ev.timestamp_ms <= SHORT_CALL_MS
            || command.to_ascii_lowercase().contains(&name);
        if clear
            && start <= ended + CLOCK_MS
            && best.is_none_or(|b| ev.timestamp_ms > b.timestamp_ms)
        {
            best = Some(ev);
        }
    }
    Some(best.and_then(|ev| Some((ev.session_id.clone(), ev.call_id.clone()?))))
}

/// Commands started in this range.
fn calls_between(db: &RadarDb, from_ms: i64, to_ms: i64) -> Vec<TelemetryEvent> {
    let mut calls = db
        .query_events(&RadarHistoryQuery {
            from_ms: Some(from_ms),
            to_ms: Some(to_ms),
            limit: 1000,
            ..Default::default()
        })
        .unwrap_or_default();
    calls.retain(|e| e.command_summary.is_some());
    calls
}

/// New state of a call that is already known.
pub fn call_state(session: &str, call: String, status: &str, ts: i64) -> TelemetryEvent {
    let mut ev = TelemetryEvent::new(
        session,
        session
            .split(':')
            .next()
            .and_then(ProviderKind::from_str_id)
            .unwrap_or(ProviderKind::Claude),
        "",
        ts,
        AgentPhase::Idle,
        TelemetryEventKind::ToolCompleted,
    );
    ev.call_id = Some(call);
    ev.status = Some(status.into());
    ev.ended_at_ms = (status != STATUS_BACKGROUND).then_some(ts);
    ev
}

/// A subagent shares the process of the session that owns it.
fn owns(owner: &str, session: &str) -> bool {
    session
        .strip_prefix(owner)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
}

fn key_of(p: &ProcessInfo) -> Key {
    (p.pid, p.started_ms)
}

/// The real parent: a process that started later only reuses its pid.
fn parent_of<'a>(p: &ProcessInfo, procs: &'a HashMap<u32, ProcessInfo>) -> Option<&'a ProcessInfo> {
    procs
        .get(&p.parent?)
        .filter(|parent| parent.pid != p.pid && parent.started_ms <= p.started_ms)
}

fn stem(name: &str) -> String {
    let name = name.to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_string()
}

fn is_shell(name: &str) -> bool {
    matches!(
        stem(name).as_str(),
        "bash" | "sh" | "zsh" | "fish" | "pwsh" | "powershell" | "cmd"
    )
}

/// Services that tools leave running for the next time. They are not work of the agent.
fn is_helper(name: &str) -> bool {
    matches!(
        stem(name).as_str(),
        "conhost" | "mspdbsrv" | "vctip" | "sccache" | "adb" | "git" | "watchman"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::{tempdir, TempDir};

    const NOW: i64 = 1_800_000_000_000;
    const MIN: i64 = 60_000;

    fn p(pid: u32, parent: u32, name: &str, started_ms: i64) -> ProcessInfo {
        ProcessInfo {
            pid,
            parent: Some(parent),
            name: name.into(),
            args: Vec::new(),
            cwd: None,
            started_ms,
        }
    }

    fn table(list: &[ProcessInfo]) -> HashMap<u32, ProcessInfo> {
        list.iter().map(|p| (p.pid, p.clone())).collect()
    }

    fn command(session: &str, call: &str, text: &str, at: i64, end: Option<i64>) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            session,
            ProviderKind::Claude,
            "E:/demo",
            at,
            AgentPhase::RunningCommand,
            TelemetryEventKind::CommandExec,
        );
        ev.call_id = Some(call.into());
        ev.command_summary = Some(text.into());
        ev.status = Some(if end.is_some() { "ok" } else { "background" }.into());
        ev.ended_at_ms = end;
        ev
    }

    struct Radar {
        _dir: TempDir,
        db: RadarDb,
        jobs: BackgroundJobs,
    }

    impl Radar {
        fn new(events: &[TelemetryEvent]) -> Self {
            let dir = tempdir().unwrap();
            let db = RadarDb::open(dir.path().join("r.db")).unwrap();
            db.record_events(events).unwrap();
            Self {
                _dir: dir,
                db,
                jobs: BackgroundJobs::default(),
            }
        }

        fn look(&mut self, procs: &[ProcessInfo], now: i64) -> Vec<String> {
            let boss = Agent {
                pid: 10,
                session: "claude:boss",
            };
            let found = self
                .jobs
                .check(&self.db, &[boss], &table(procs), now, &HashSet::new());
            self.db.record_events(&found.changes).unwrap();
            let mut out: Vec<String> = found.sessions.into_iter().collect();
            out.sort();
            out
        }
    }

    #[test]
    fn knows_which_commands_leave_something_working() {
        for yes in [
            "nohup bash run.sh > a.log 2>&1 &",
            "python serve.py &\necho ok",
            "(bash a.sh > x 2>&1 &) ; sleep 1",
            "node s.mjs & echo $!",
            "Start-Process python -ArgumentList a.py",
        ] {
            assert!(DETACHES.is_match(yes), "{yes}");
        }
        for no in [
            "cargo build && cargo test",
            "make 2>&1 | tail",
            "a &> out.log",
            "& 'C:/x.exe' run",
            "cd x; & powershell -File a.ps1",
        ] {
            assert!(!DETACHES.is_match(no), "{no}");
        }
    }

    #[test]
    fn a_process_left_by_a_finished_command_keeps_its_subagent_live() {
        let at = NOW - 20 * MIN;
        let call = command(
            "claude:boss:a1",
            "t1",
            "nohup bash b.sh > l.log 2>&1 &",
            at,
            Some(at + 900),
        );
        let boss = p(10, 1, "claude.exe", at - 60 * MIN);
        // Its shell was gone before the radar could look: the parent does not exist any more.
        let job = p(30, 29, "bash.exe", at);
        let work = p(31, 30, "blender.exe", at);
        // The process can be seen before its call is read.
        let mut radar = Radar::new(&[]);
        let all = [boss.clone(), job, work];
        assert!(radar.look(&all, NOW - 4_000).is_empty());
        radar.db.record_events(&[call]).unwrap();
        assert_eq!(radar.look(&all, NOW), ["claude:boss:a1"]);
        assert!(radar.db.running_events(0).unwrap()[0].is_background());
        assert_eq!(radar.look(&all, NOW + 4_000), ["claude:boss:a1"]);
        // Another radar finds it already in the background.
        radar.jobs = BackgroundJobs::default();
        assert_eq!(radar.look(&all, NOW + 8_000), ["claude:boss:a1"]);

        assert!(radar.look(&[boss], NOW + 12_000).is_empty());
        let ended = &radar
            .db
            .query_events(&RadarHistoryQuery::default())
            .unwrap()[0];
        assert_eq!(ended.status.as_deref(), Some("ended"));
        assert_eq!(ended.ended_at_ms, Some(NOW + 12_000));
    }

    #[test]
    fn another_command_of_the_same_second_does_not_hold_it() {
        let at = NOW - 20 * MIN;
        let calls = [
            command("claude:boss", "t1", "nohup a &", at, Some(at + 900)),
            command("claude:boss", "t2", "serve", at + 1_000, None),
        ];
        let boss = p(10, 1, "claude.exe", at - 60 * MIN);
        let job = p(30, 29, "a.exe", at);
        let server = p(31, 10, "bash.exe", at + 1_000);
        let mut radar = Radar::new(&calls);
        let open = |radar: &Radar| -> Vec<_> {
            let events = radar.db.running_events(0).unwrap();
            events.into_iter().filter_map(|e| e.call_id).collect()
        };
        radar.look(&[boss.clone(), job, server.clone()], NOW);
        assert_eq!(open(&radar), ["t2", "t1"]);
        radar.look(&[boss, server], NOW + 4_000);
        assert_eq!(open(&radar), ["t2"]);
    }

    #[test]
    fn a_process_of_nobody_does_not_wake_an_agent() {
        let at = NOW - 20 * MIN;
        let calls = [
            command("claude:boss", "t1", "cargo test && ls", at, Some(at + 900)),
            command(
                "claude:boss",
                "t2",
                "serve & cargo test",
                at + MIN,
                Some(at + 5 * MIN),
            ),
        ];
        let mut radar = Radar::new(&calls);
        let procs = [
            p(10, 1, "claude.exe", at - 60 * MIN),
            // Same moment as a command that leaves nothing.
            p(30, 29, "notepad.exe", at),
            // Within a long command that does, but nothing says that it is its own.
            p(32, 29, "explorer.exe", at + 3 * MIN),
            // A service of the compiler.
            p(33, 29, "mspdbsrv.exe", at + MIN),
        ];
        assert!(radar.look(&procs, NOW).is_empty());
    }

    #[test]
    fn a_shell_that_started_late_still_belongs_to_its_call() {
        let at = NOW - 20 * MIN;
        let calls = [
            command("claude:boss", "t1", "cargo build", at, None),
            command("claude:boss", "t2", "ls", at + 5 * MIN, Some(at + 5 * MIN)),
        ];
        let boss = p(10, 1, "claude.exe", at - 60 * MIN);
        // It waited two minutes for a permission.
        let shell = p(30, 10, "bash.exe", at + 2 * MIN);
        let mut radar = Radar::new(&calls);
        assert_eq!(radar.look(&[boss.clone(), shell], NOW), ["claude:boss"]);

        // The shell of a later command does not keep an earlier one open.
        let later = p(31, 10, "bash.exe", at + 5 * MIN);
        assert!(Radar::new(&calls).look(&[boss, later], NOW).is_empty());
    }

    #[test]
    fn what_a_shell_started_goes_on_without_it() {
        let at = NOW - 20 * MIN;
        let calls = [command("claude:boss", "t1", "cargo build", at, None)];
        let boss = p(10, 1, "claude.exe", at - 60 * MIN);
        let shell = p(30, 10, "bash.exe", at);
        let build = p(31, 30, "cargo.exe", at + 1_000);
        let mut radar = Radar::new(&calls);
        let all = [boss.clone(), shell, build.clone()];
        assert_eq!(radar.look(&all, NOW), ["claude:boss"]);
        assert_eq!(radar.look(&[boss, build], NOW + 4_000), ["claude:boss"]);
    }
}
