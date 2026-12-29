use asteroide_domain::radar::{
    AgentPhase, ProviderKind, ProviderSourceStatus, RadarConfig, RadarSession, RadarSnapshot,
    SessionOrigin, TelemetryEvent, UsageProgress, UsageReport,
};
use asteroide_store::{PrefsStore, RadarDb, RadarHistoryQuery, SessionDetail, StoreResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::agent_plan::{AgentPlan, PlanReader};
use crate::causal_graph::build_causal_snapshot;
use crate::graph::is_session_live;
use crate::limits::LimitsEngine;
use crate::parsers::now_ms;
use crate::processes::{LiveProcesses, ProcessTracker};
use crate::scanner::{ProviderRoots, TraceScanner};
use crate::telemetry_hub::{HubIngestResult, TelemetryHub};
use crate::usage::UsageCollector;

const LEASE_TTL_MS: i64 = 12_000;
const LEASE_RENEW_EVERY: Duration = Duration::from_secs(4);
const PROCESSES_EVERY: Duration = Duration::from_secs(4);
const USAGE_EVERY: Duration = Duration::from_secs(15);
const SCANNER_TICK: Duration = Duration::from_millis(1000);
const LIMITS_TICK: Duration = Duration::from_secs(2);
/// How far back a session that is still running is looked for.
const RUNNING_LOOKBACK_MS: i64 = 12 * 3_600_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarDelta {
    pub kind: String,
    pub timestamp_ms: i64,
    pub events: Vec<TelemetryEvent>,
}

pub struct RadarService {
    db: RadarDb,
    hub: Arc<TelemetryHub>,
    config: RwLock<RadarConfig>,
    scanner: Mutex<TraceScanner>,
    tx: broadcast::Sender<RadarDelta>,
    cancel: CancellationToken,
    wake_lock: Mutex<bool>,
    wake_cv: Condvar,
    /// Identifies this process in the collector lease.
    owner: String,
    watch_processes: bool,
    is_collector: AtomicBool,
    tracker: Mutex<ProcessTracker>,
    processes: RwLock<LiveProcesses>,
    usage_progress: RwLock<UsageProgress>,
    usage_cache: Mutex<Option<(u64, Instant, UsageReport)>>,
    limits: LimitsEngine,
    plans: Mutex<PlanReader>,
}

impl RadarService {
    pub fn start(db: RadarDb, roots: ProviderRoots, config: RadarConfig) -> Arc<Self> {
        let _ = db.prune_older_than_days(config.retention_days);
        let (tx, _) = broadcast::channel(256);
        let service = Arc::new(Self {
            db,
            hub: TelemetryHub::new(),
            config: RwLock::new(config),
            tracker: Mutex::new(ProcessTracker::new(
                roots.claude_sessions.clone(),
                roots.copilot_sessions.clone(),
            )),
            scanner: Mutex::new(TraceScanner::new(roots.clone())),
            tx,
            cancel: CancellationToken::new(),
            wake_lock: Mutex::new(false),
            wake_cv: Condvar::new(),
            owner: format!("{}-{}", std::process::id(), now_ms()),
            is_collector: AtomicBool::new(false),
            watch_processes: roots.watch_processes,
            processes: RwLock::new(LiveProcesses::default()),
            usage_progress: RwLock::new(UsageProgress::default()),
            usage_cache: Mutex::new(None),
            limits: LimitsEngine::new(roots.clone(), PrefsStore::default_app_data_dir()),
            plans: Mutex::new(PlanReader::new(&roots)),
        });

        // Initial synchronous scan of recent 24h logs so the very first snapshot is populated.
        if service.hold_lease() {
            let _ = service
                .db
                .repair_workspaces(crate::project_dir::repair_split_path);
            service.poll_once(24);
        }

        // Files and processes are blocking work: they run on their own threads, never on the async
        // runtime, and stop with the token.
        let bg = Arc::clone(&service);
        std::thread::spawn(move || bg.run_scanner());
        let bg = Arc::clone(&service);
        std::thread::spawn(move || {
            let mut collector = UsageCollector::new(roots);
            while !bg.cancel.is_cancelled() {
                if bg.is_collector.load(Ordering::Relaxed) {
                    collector.collect(&bg.db, &bg.cancel, &bg.usage_progress);
                }
                bg.pause(USAGE_EVERY);
            }
        });
        let bg = Arc::clone(&service);
        std::thread::spawn(move || {
            while !bg.cancel.is_cancelled() {
                let collector = bg.is_collector.load(Ordering::Relaxed);
                bg.limits.tick(&bg.db, collector, &bg.cancel);
                bg.pause(LIMITS_TICK);
            }
        });

        service
    }

    fn run_scanner(&self) {
        let mut last_lease: Option<Instant> = None;
        let mut collector = self.is_collector.load(Ordering::Relaxed);
        let mut last_processes: Option<Instant> = None;
        let mut last_prune = Instant::now();
        while !self.cancel.is_cancelled() {
            // Renew lease every 4 s (1/3 of 12 s TTL) instead of writing SQLite on every tick.
            if last_lease.is_none_or(|t| t.elapsed() >= LEASE_RENEW_EVERY) {
                collector = self.hold_lease();
                last_lease = Some(Instant::now());
            }
            if collector {
                self.poll_once(24);
            }
            for res in self.hub.poll_local_otel_files() {
                self.apply_hub_ingest(&res);
            }
            if self.watch_processes && last_processes.is_none_or(|t| t.elapsed() >= PROCESSES_EVERY)
            {
                self.refresh_processes(collector);
                last_processes = Some(Instant::now());
            }
            // Hourly retention prune (`D-008`).
            if collector && last_prune.elapsed() >= Duration::from_secs(3600) {
                let _ = self
                    .db
                    .prune_older_than_days(self.get_config().retention_days);
                last_prune = Instant::now();
            }
            self.pause(SCANNER_TICK);
        }
        let _ = self.db.release_lease(&self.owner);
    }

    fn pause(&self, total: Duration) {
        if self.cancel.is_cancelled() {
            return;
        }
        let guard = self.wake_lock.lock().expect("wake lock");
        if *guard || self.cancel.is_cancelled() {
            return;
        }
        let _ = self.wake_cv.wait_timeout(guard, total);
    }

    /// Renew or take the collector lease. Taking it closes what a dead collector left open.
    fn hold_lease(&self) -> bool {
        let held = self
            .db
            .try_acquire_lease(&self.owner, now_ms(), LEASE_TTL_MS)
            .unwrap_or(false);
        if held && !self.is_collector.swap(held, Ordering::Relaxed) {
            let _ = self.db.recover_stale_active_sessions();
        }
        self.is_collector.store(held, Ordering::Relaxed);
        held
    }

    /// Look at the processes now, for callers that need one complete snapshot (CLI and MCP).
    pub fn refresh_now(&self) {
        if self.watch_processes {
            self.refresh_processes(self.is_collector.load(Ordering::Relaxed));
        }
    }

    fn refresh_processes(&self, collector: bool) {
        let live = self
            .tracker
            .lock()
            .expect("process tracker lock")
            .refresh(&self.db, collector);
        if !live.changes.is_empty() {
            let _ = self.tx.send(RadarDelta {
                kind: "radar.events".into(),
                timestamp_ms: now_ms(),
                events: live.changes.clone(),
            });
        }
        *self.processes.write().expect("processes lock") = live;
    }

    /// Token totals of every provider since its first saved session.
    pub fn usage_report(&self) -> StoreResult<UsageReport> {
        let current_ver = self.db.usage_version();
        let mut cache = self.usage_cache.lock().expect("usage cache lock");
        if let Some((cached_ver, at, report)) = cache.as_ref() {
            // Once the initial scan is complete and no new usage rows were inserted, reuse O(1).
            if report.progress.complete && *cached_ver == current_ver {
                return Ok(report.clone());
            }
            let ttl = if report.progress.complete { 15 } else { 4 };
            if at.elapsed() < Duration::from_secs(ttl) {
                return Ok(report.clone());
            }
        }
        let mut report = self.db.usage_report()?;
        report.progress = self.usage_progress.read().expect("usage progress").clone();
        if !self.is_collector.load(Ordering::Relaxed) {
            // Another AsteroIDE process collects; this one only reads the result.
            report.progress.complete = true;
        }
        report.notes.insert(
            "cursor".into(),
            "Cursor does not save token counters on this computer.".into(),
        );
        report.notes.insert(
            "antigravity".into(),
            "Includes the app and the agy CLI. Antigravity IDE does not save counters.".into(),
        );
        if report.total.unsplit_tokens > 0 {
            report.notes.insert(
                "codex".into(),
                "Codex deleted the trace of some threads. Only a total that includes cache is left, so it is shown apart.".into(),
            );
        }
        *cache = Some((current_ver, Instant::now(), report.clone()));
        Ok(report)
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
        *self.wake_lock.lock().expect("wake lock") = true;
        self.wake_cv.notify_all();
        let _ = self.db.release_lease(&self.owner);
    }

    /// Lightweight list of recent workspace paths (used by `/api/state` without building a graph).
    pub fn detected_workspaces(&self) -> Vec<String> {
        self.db
            .list_recent_workspaces(now_ms() - 7 * 86_400_000, 100)
            .unwrap_or_default()
    }

    pub fn db(&self) -> &RadarDb {
        &self.db
    }

    /// Whether the whole token history has been read.
    pub fn usage_ready(&self) -> bool {
        // When another process collects, this one only reads the result.
        !self.is_collector.load(Ordering::Relaxed)
            || self.usage_progress.read().expect("usage progress").complete
    }

    /// Steps that each recent agent wrote in its own plan.
    pub fn agent_plans(&self) -> Vec<AgentPlan> {
        self.plans.lock().expect("agent plans lock").refresh()
    }

    /// Usage limits of every provider (`ADR-0011`).
    pub fn limits(&self) -> &LimitsEngine {
        &self.limits
    }

    pub fn cancel_token(&self) -> &CancellationToken {
        &self.cancel
    }

    pub fn hub(&self) -> &Arc<TelemetryHub> {
        &self.hub
    }

    /// Persist and broadcast outputs of a Telemetry Hub ingest (`D-037`).
    pub fn apply_hub_ingest(&self, res: &HubIngestResult) {
        if !res.usage_records.is_empty() {
            let _ = self.db.upsert_usage(&res.usage_records);
        }
        if !res.radar_events.is_empty() {
            self.ingest_events(res.radar_events.clone());
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<RadarDelta> {
        self.tx.subscribe()
    }

    pub fn get_config(&self) -> RadarConfig {
        self.config.read().expect("radar config lock").clone()
    }

    pub fn update_config(&self, next: RadarConfig) -> RadarConfig {
        let mut guard = self.config.write().expect("radar config lock");
        *guard = next.clone();
        next
    }

    /// Start or stop reading the history of one provider.
    pub fn set_source_enabled(&self, provider: ProviderKind, enabled: bool) {
        self.config
            .write()
            .expect("radar config lock")
            .enabled_providers
            .insert(provider, enabled);
    }

    pub fn poll_once(&self, lookback_hours: u64) -> usize {
        let cfg = self.get_config();
        let new_events = {
            let mut scanner = self.scanner.lock().expect("scanner lock");
            scanner.scan_once(&self.db, &cfg.enabled_providers, lookback_hours)
        };
        if new_events.is_empty() {
            return 0;
        }
        let count = new_events.len();
        let _ = self.db.record_events(&new_events);
        let _ = self.tx.send(RadarDelta {
            kind: "radar.events".into(),
            timestamp_ms: now_ms(),
            events: new_events.into_iter().take(80).collect(),
        });
        count
    }

    /// Inject live events directly (e.g. from AsteroIDE Orchestrator EventBus tap).
    pub fn ingest_events(&self, events: Vec<TelemetryEvent>) {
        if events.is_empty() {
            return;
        }
        let _ = self.db.record_events(&events);
        let _ = self.tx.send(RadarDelta {
            kind: "radar.events".into(),
            timestamp_ms: now_ms(),
            events,
        });
    }

    pub fn get_snapshot(
        &self,
        window: &str,
        live_only: bool,
        provider_filter: Option<ProviderKind>,
        workspace_filter: Option<&str>,
    ) -> StoreResult<RadarSnapshot> {
        let cfg = self.get_config();
        let (window_label, window_ms) = parse_window(window);
        let effective_window_ms = if live_only {
            window_ms.min(crate::graph::LIVE_ACTIVE_WINDOW_MS)
        } else {
            window_ms
        };
        let now = now_ms();
        let since_ms = now - effective_window_ms;
        // A command can run for longer than the window: running work is always included.
        let mut sessions = self
            .db
            .list_sessions(since_ms.min(now - RUNNING_LOOKBACK_MS), 300)?;
        self.add_live_details(&mut sessions)?;
        let mut events = self.db.query_events(&RadarHistoryQuery {
            from_ms: Some(since_ms),
            provider: provider_filter,
            workspace_contains: workspace_filter.map(ToString::to_string),
            limit: 1500,
            ..Default::default()
        })?;
        let oldest = events.last().map_or(now, |e| e.timestamp_ms);
        let running = self.db.running_events(now - RUNNING_LOOKBACK_MS)?;
        events.extend(running.into_iter().filter(|e| e.timestamp_ms < oldest));
        if !live_only {
            let with_running: std::collections::HashSet<String> = events
                .iter()
                .filter(|e| e.is_running())
                .map(|e| e.session_id.clone())
                .collect();
            sessions.retain(|s| s.last_activity_ms >= since_ms || with_running.contains(&s.id));
        }
        let sources = self.compute_sources(&sessions);

        Ok(build_causal_snapshot(
            if live_only { "live" } else { window_label },
            effective_window_ms,
            live_only,
            &sessions,
            &events,
            sources,
            provider_filter,
            workspace_filter,
            cfg.collision_window_secs,
            cfg.max_graph_nodes,
            Some(&self.hub),
        ))
    }

    /// Add what only the running system knows: process state and token counters.
    fn add_live_details(&self, sessions: &mut [RadarSession]) -> StoreResult<()> {
        let live = self.processes.read().expect("processes lock").clone();
        let now = now_ms();
        let batch_ids: Vec<&str> = sessions.iter().take(80).map(|s| s.id.as_str()).collect();
        let mut usage_map = self.db.session_usage_batch(&batch_ids)?;
        for (i, s) in sessions.iter_mut().enumerate() {
            if let Some(pid) = live.by_session.get(&s.id) {
                s.pid = Some(*pid);
                s.process_alive = Some(true);
            } else if s.pid.is_some() && live.ready {
                s.process_alive = Some(false);
            } else if s.origin == Some(SessionOrigin::Subagent) && live.ready {
                // A subagent lives inside the process of the session that launched it.
                let owner = s.id.rsplit_once(':').map_or("", |(owner, _)| owner);
                s.process_alive = live.by_session.contains_key(owner).then_some(true);
            }
            // The process itself says it is working, even if its trace is quiet.
            if live.busy.contains(&s.id) {
                if s.current_phase == AgentPhase::Idle {
                    s.current_phase = AgentPhase::Thinking;
                }
                s.last_activity_ms = s.last_activity_ms.max(now - 1_000);
            }
            // Its turn ended, but it waits for a command that is still running.
            if live.background.contains(&s.id) {
                if s.current_phase == AgentPhase::Idle {
                    s.current_phase = AgentPhase::RunningCommand;
                }
                s.last_activity_ms = s.last_activity_ms.max(now - 1_000);
            }
            if i < 80 {
                s.usage = usage_map.remove(&s.id);
            }
        }
        Ok(())
    }

    pub fn get_sources(&self) -> StoreResult<Vec<ProviderSourceStatus>> {
        let since_ms = now_ms() - 86_400_000;
        let mut sessions = self.db.list_sessions(since_ms, 300)?;
        self.add_live_details(&mut sessions)?;
        Ok(self.compute_sources(&sessions))
    }

    fn compute_sources(&self, sessions: &[RadarSession]) -> Vec<ProviderSourceStatus> {
        let cfg = self.get_config();
        let now = now_ms();
        let mut counts: HashMap<ProviderKind, (usize, usize)> = HashMap::new();
        for s in sessions {
            let entry = counts.entry(s.provider).or_insert((0, 0));
            entry.1 += 1;
            if is_session_live(s, false, now) && s.current_phase != AgentPhase::Idle {
                entry.0 += 1;
            }
        }
        let scanner = self.scanner.lock().expect("scanner lock");
        scanner.source_statuses(&cfg.enabled_providers, &counts)
    }

    pub fn get_session_detail(&self, session_id: &str) -> StoreResult<Option<SessionDetail>> {
        let mut detail = self.db.get_session_detail(session_id)?;
        if let Some(d) = &mut detail {
            self.add_live_details(std::slice::from_mut(&mut d.session))?;
        }
        Ok(detail)
    }

    pub fn query_history(&self, query: &RadarHistoryQuery) -> StoreResult<Vec<TelemetryEvent>> {
        self.db.query_events(query)
    }

    pub fn clear_history(&self) -> StoreResult<()> {
        self.db.clear_all()?;
        self.hub.clear();
        self.scanner.lock().expect("scanner lock").reset();
        Ok(())
    }
}

pub fn parse_window(raw: &str) -> (&'static str, i64) {
    match raw.trim().to_ascii_lowercase().as_str() {
        "live" | "3m" => ("live", 3 * 60_000),
        "15m" => ("15m", 15 * 60_000),
        "1h" => ("1h", 3_600_000),
        "6h" => ("6h", 6 * 3_600_000),
        "7d" => ("7d", 7 * 86_400_000),
        "30d" => ("30d", 30 * 86_400_000),
        _ => ("24h", 86_400_000),
    }
}
