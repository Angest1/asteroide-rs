use asteroide_domain::radar::{
    ProviderKind, ProviderSourceStatus, RadarConfig, RadarSnapshot, TelemetryEvent,
};
use asteroide_store::{RadarDb, RadarHistoryQuery, SessionDetail, StoreResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use crate::graph::build_radar_snapshot;
use crate::parsers::now_ms;
use crate::scanner::{ProviderRoots, TraceScanner};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarDelta {
    pub kind: String,
    pub timestamp_ms: i64,
    pub events: Vec<TelemetryEvent>,
}

pub struct RadarService {
    db: RadarDb,
    config: RwLock<RadarConfig>,
    scanner: Mutex<TraceScanner>,
    tx: broadcast::Sender<RadarDelta>,
    cancel: CancellationToken,
}

impl RadarService {
    pub fn start(db: RadarDb, roots: ProviderRoots, config: RadarConfig) -> Arc<Self> {
        let _ = db.prune_older_than_days(config.retention_days);
        let (tx, _) = broadcast::channel(256);
        let service = Arc::new(Self {
            db,
            config: RwLock::new(config),
            scanner: Mutex::new(TraceScanner::new(roots)),
            tx,
            cancel: CancellationToken::new(),
        });

        // Initial synchronous scan of recent 24h logs so the very first snapshot is populated.
        service.poll_once(24);

        // Background polling loop (every 900ms, off UI thread, cleanly cancellable on shutdown).
        let bg = Arc::clone(&service);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(900));
            let mut ticks = 0u64;
            loop {
                tokio::select! {
                    _ = bg.cancel.cancelled() => break,
                    _ = interval.tick() => {
                        bg.poll_once(24);
                        ticks += 1;
                        // Periodic hourly retention prune (`D-008`)
                        if ticks.is_multiple_of(4000) {
                            let days = bg.get_config().retention_days;
                            let _ = bg.db.prune_older_than_days(days);
                        }
                    }
                }
            }
        });

        service
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
    }

    pub fn db(&self) -> &RadarDb {
        &self.db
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
        let since_ms = now_ms() - effective_window_ms;
        let sessions = self.db.list_sessions(since_ms, 200)?;
        let events = self.db.query_events(&RadarHistoryQuery {
            from_ms: Some(since_ms),
            provider: provider_filter,
            workspace_contains: workspace_filter.map(ToString::to_string),
            limit: 1500,
            ..Default::default()
        })?;
        let sources = self.compute_sources(&sessions);

        Ok(build_radar_snapshot(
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
        ))
    }

    pub fn get_sources(&self) -> StoreResult<Vec<ProviderSourceStatus>> {
        let since_ms = now_ms() - 86_400_000;
        let sessions = self.db.list_sessions(since_ms, 200)?;
        Ok(self.compute_sources(&sessions))
    }

    fn compute_sources(
        &self,
        sessions: &[asteroide_domain::radar::RadarSession],
    ) -> Vec<ProviderSourceStatus> {
        let cfg = self.get_config();
        let now = now_ms();
        let mut counts: HashMap<ProviderKind, (usize, usize)> = HashMap::new();
        for s in sessions {
            let entry = counts.entry(s.provider).or_insert((0, 0));
            entry.1 += 1;
            if now - s.last_activity_ms <= crate::graph::LIVE_ACTIVE_WINDOW_MS {
                entry.0 += 1;
            }
        }
        let scanner = self.scanner.lock().expect("scanner lock");
        scanner.source_statuses(&cfg.enabled_providers, &counts)
    }

    pub fn get_session_detail(&self, session_id: &str) -> StoreResult<Option<SessionDetail>> {
        self.db.get_session_detail(session_id)
    }

    pub fn query_history(&self, query: &RadarHistoryQuery) -> StoreResult<Vec<TelemetryEvent>> {
        self.db.query_events(query)
    }

    pub fn clear_history(&self) -> StoreResult<()> {
        self.db.clear_all()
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
