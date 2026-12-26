//! What the server asks from the feed. The reader starts with the first request and rests while
//! nobody looks.

use asteroide_domain::feed::{ChatFeedEvent, ChatRole};
use asteroide_domain::radar::ProviderKind;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use super::correlate::workspace_key;
use super::reader::Reader;
use super::roots::FeedRoots;
use super::store::{Changes, FeedSession, FeedStore};
use super::SourceState;
use crate::service::RadarService;

const REST_AFTER: Duration = Duration::from_secs(60);
const MAX_BATCH: usize = 100;
/// More changes at once are cheaper to ask for again than to send one by one.
const RESYNC_OVER: usize = 400;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedDelta {
    /// `feed.events`, or `feed.resync` when the reader must ask for a snapshot.
    pub kind: &'static str,
    pub sessions: Vec<FeedSession>,
    pub events: Vec<ChatFeedEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedSource {
    pub provider: ProviderKind,
    pub label: &'static str,
    /// Name of the WSL distribution, when it is not this computer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wsl: Option<String>,
    pub state: SourceState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedSnapshot {
    /// The first read is over: before that, more conversations may still appear.
    pub ready: bool,
    pub sessions: Vec<FeedSession>,
    pub events: Vec<ChatFeedEvent>,
    pub sources: Vec<FeedSource>,
}

#[derive(Debug, Clone, Default)]
pub struct FeedQuery {
    /// A provider of the Radar, or an API provider such as `deepseek`.
    pub provider: Option<String>,
    /// Whole path or part of it.
    pub workspace: Option<String>,
    pub session_id: Option<String>,
    /// Empty means all of them.
    pub roles: Vec<ChatRole>,
    pub limit: usize,
}

pub struct FeedService {
    pub(super) radar: Arc<RadarService>,
    pub(super) roots: FeedRoots,
    pub(super) store: Mutex<FeedStore>,
    pub(super) sources: Mutex<Vec<FeedSource>>,
    tx: broadcast::Sender<FeedDelta>,
    pub(super) cancel: CancellationToken,
    started: AtomicBool,
    pub(super) ready: AtomicBool,
    last_read: Mutex<Instant>,
}

pub(super) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl FeedService {
    pub fn new(radar: Arc<RadarService>, roots: FeedRoots) -> Arc<Self> {
        Arc::new(Self {
            radar,
            roots,
            store: Mutex::default(),
            sources: Mutex::default(),
            tx: broadcast::channel(256).0,
            cancel: CancellationToken::new(),
            started: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            last_read: Mutex::new(Instant::now()),
        })
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
    }

    /// Somebody looks at the feed. The first time, it starts reading.
    fn touch(self: &Arc<Self>) {
        *lock(&self.last_read) = Instant::now();
        if !self.started.swap(true, Ordering::Relaxed) {
            let service = Arc::clone(self);
            // Files are blocking work, so they never run on the async runtime.
            std::thread::spawn(move || Reader::new(&service).run());
        }
    }

    pub fn subscribe(self: &Arc<Self>) -> broadcast::Receiver<FeedDelta> {
        let rx = self.tx.subscribe();
        self.touch();
        rx
    }

    pub(super) fn is_watched(&self) -> bool {
        self.tx.receiver_count() > 0 || lock(&self.last_read).elapsed() < REST_AFTER
    }

    pub(super) fn is_enabled(&self, provider: ProviderKind) -> bool {
        let enabled = self.radar.get_config().enabled_providers;
        *enabled.get(&provider).unwrap_or(&true)
    }

    pub fn snapshot(self: &Arc<Self>, query: &FeedQuery) -> FeedSnapshot {
        self.touch();
        let enabled = self.radar.get_config().enabled_providers;
        let on = |p: ProviderKind| *enabled.get(&p).unwrap_or(&true);
        let project = query.workspace.as_deref().map(workspace_key);
        let store = lock(&self.store);
        let events = store.newest(
            query.limit,
            |s| {
                on(s.provider)
                    && query.provider.as_deref().is_none_or(|p| {
                        s.provider.as_str() == p || s.api_provider.as_deref() == Some(p)
                    })
                    && query.session_id.as_ref().is_none_or(|id| *id == s.id)
                    && project
                        .as_ref()
                        .is_none_or(|p| workspace_key(&s.workspace).contains(p.as_str()))
            },
            |e| query.roles.is_empty() || query.roles.contains(&e.role),
        );
        let sessions = store.sessions();
        FeedSnapshot {
            ready: self.ready.load(Ordering::Relaxed),
            sessions: sessions
                .into_iter()
                .filter(|s| on(s.provider))
                .cloned()
                .collect(),
            events,
            sources: lock(&self.sources).clone(),
        }
    }

    /// The whole text of a truncated event, while it is still in memory.
    pub fn full_text(&self, id: &str) -> Option<String> {
        lock(&self.store).full_text(id).map(ToString::to_string)
    }

    /// Inject live updates directly from the Telemetry Hub (milestones, MCP progress, hooks, OTLP).
    pub fn ingest_hub_updates(&self, updates: Vec<super::FeedUpdate>) {
        if updates.is_empty() {
            return;
        }
        let changes = lock(&self.store).apply(updates);
        self.send(changes);
    }

    pub(super) fn send(&self, changes: Changes) {
        if self.tx.receiver_count() == 0 || !self.ready.load(Ordering::Relaxed) {
            return;
        }
        if changes.events.len() > RESYNC_OVER {
            return self.resync();
        }
        let sessions: Vec<FeedSession> = {
            let store = lock(&self.store);
            changes
                .sessions
                .iter()
                .filter_map(|id| store.session(id).cloned())
                .collect()
        };
        let mut batches = changes.events.chunks(MAX_BATCH);
        let first = batches.next().unwrap_or_default();
        if first.is_empty() && sessions.is_empty() {
            return;
        }
        let _ = self.tx.send(FeedDelta {
            kind: "feed.events",
            sessions,
            events: first.to_vec(),
        });
        for events in batches {
            let _ = self.tx.send(FeedDelta {
                kind: "feed.events",
                sessions: Vec::new(),
                events: events.to_vec(),
            });
        }
    }

    pub(super) fn resync(&self) {
        let _ = self.tx.send(FeedDelta {
            kind: "feed.resync",
            sessions: Vec::new(),
            events: Vec::new(),
        });
    }
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
