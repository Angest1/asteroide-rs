//! The thread that reads every source, joins the conversations with the graph and tells the
//! service what changed.

use asteroide_domain::feed::ToolSource;
use asteroide_domain::radar::STATUS_BACKGROUND;
use asteroide_store::RadarHistoryQuery;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

use super::adapters::{for_home, for_orchestrator};
use super::correlate::radar_session_for;
use super::roots::{is_remote, wsl_homes, Home};
use super::service::{lock, FeedService, FeedSource};
use super::store::Changes;
use super::telemetry::push_telemetry;
use super::watch::{covers, LocalWatch, Pace};
use super::{ChatLogAdapter, FeedUpdate, SourceState, WatchPath};
use crate::parsers::now_ms;
use crate::service::RadarDelta;

const DAY_MS: i64 = 86_400_000;
const TICK: Duration = Duration::from_millis(200);
const LINK_EVERY: Duration = Duration::from_secs(5);
/// The Radar can take this long to read the history when it starts.
const UNKNOWN_AFTER_MS: i64 = 600_000;
const ROOTS_EVERY: Duration = Duration::from_secs(30);

struct Source {
    adapter: Box<dyn ChatLogAdapter>,
    home: Option<PathBuf>,
    paths: Vec<WatchPath>,
    remote: bool,
    pace: Pace,
    status: FeedSource,
}

/// What only the reader thread touches.
pub(super) struct Reader<'a> {
    feed: &'a FeedService,
    sources: Vec<Source>,
    watch: LocalWatch,
    changes: Receiver<PathBuf>,
    radar: broadcast::Receiver<RadarDelta>,
    linked: Option<Instant>,
}

impl<'a> Reader<'a> {
    pub(super) fn new(feed: &'a FeedService) -> Self {
        let (tx, changes) = channel();
        Self {
            feed,
            sources: Vec::new(),
            watch: LocalWatch::new(tx),
            changes,
            radar: feed.radar.subscribe(),
            linked: None,
        }
    }

    pub(super) fn run(&mut self) {
        for home in &self.feed.roots.homes {
            self.add_home(home);
        }
        if let Some(app) = &self.feed.roots.app_root {
            self.add(for_orchestrator(app), None, None, is_remote(app));
        }
        let mut looked: Option<Instant> = None;
        while !self.feed.cancel.is_cancelled() {
            if !self.feed.is_watched() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            self.poll();
            self.read_radar();
            self.link();
            if !self.feed.ready.swap(true, Ordering::Relaxed) {
                self.feed.resync();
            }
            if looked.is_none_or(|t| t.elapsed() >= ROOTS_EVERY) {
                self.refresh_roots();
                looked = Some(Instant::now());
            }
            self.wait();
        }
    }

    /// Until something changes or the next check is due.
    fn wait(&mut self) {
        let now = Instant::now();
        let next = self.sources.iter().map(|s| s.pace.next()).min();
        let pause = next.map_or(TICK, |t| t.saturating_duration_since(now).min(TICK));
        if let Ok(first) = self
            .changes
            .recv_timeout(pause.max(Duration::from_millis(10)))
        {
            let mut changed = vec![first];
            changed.extend(self.changes.try_iter().take(2_000));
            let now = Instant::now();
            for source in self.sources.iter_mut().filter(|s| !s.remote) {
                if changed.iter().any(|path| covers(&source.paths, path)) {
                    source.pace.hurry(now);
                }
            }
        }
    }

    fn poll(&mut self) {
        let cutoff = now_ms() - DAY_MS;
        let mut news = false;
        for source in &mut self.sources {
            if self.feed.cancel.is_cancelled() {
                return;
            }
            let provider = source.status.provider;
            if !source.pace.is_due(Instant::now()) || !self.feed.is_enabled(provider) {
                continue;
            }
            let mut updates = Vec::new();
            let state = source.adapter.poll(cutoff, &mut updates);
            source.pace.done(!updates.is_empty(), Instant::now());
            news |= source.status.state != state;
            source.status.state = state;
            if !updates.is_empty() {
                let changes = lock(&self.feed.store).apply(updates);
                self.feed.send(changes);
            }
        }
        if news {
            self.publish_sources();
        }
    }

    fn read_radar(&mut self) {
        let cutoff = now_ms() - DAY_MS;
        let mut updates: Vec<FeedUpdate> = Vec::new();
        loop {
            match self.radar.try_recv() {
                Ok(delta) => {
                    for ev in delta.events {
                        if ev.timestamp_ms >= cutoff && self.feed.is_enabled(ev.provider) {
                            let key = format!(
                                "radar:{}:{}:{}",
                                ev.timestamp_ms,
                                ev.tool_name.as_deref().unwrap_or(""),
                                ev.target_path.as_deref().unwrap_or("")
                            );
                            push_telemetry(vec![ev], ToolSource::Radar, &key, &mut updates);
                        }
                    }
                }
                // The log has the same calls, so nothing is lost.
                Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => break,
            }
        }
        if !updates.is_empty() {
            let changes = lock(&self.feed.store).apply(updates);
            self.feed.send(changes);
        }
    }

    /// Join each conversation with its node of the graph.
    fn link(&mut self) {
        if self.linked.is_some_and(|t| t.elapsed() < LINK_EVERY) {
            return;
        }
        self.linked = Some(Instant::now());
        let Ok(radar) = self.feed.radar.db().list_sessions(now_ms() - DAY_MS, 300) else {
            return;
        };
        let mut changes = Changes::default();
        {
            let mut store = lock(&self.feed.store);
            let links: Vec<(String, Option<String>)> = store
                .sessions()
                .into_iter()
                .map(|s| (s.id.clone(), radar_session_for(s, &radar)))
                .collect();
            for (id, link) in links {
                // A link by activity is kept when both go quiet at different times.
                if link.is_some() && store.link(&id, link) {
                    changes.sessions.insert(id);
                }
            }
        }
        self.feed.send(changes);
        self.sync_background();
    }

    /// The log does not always tell that a command goes on, nor its end, but the Radar saw it.
    fn sync_background(&self) {
        let now = now_ms();
        let done = |session_id, call_id, status: &str, ended_at_ms| FeedUpdate::ToolDone {
            session_id,
            call_id,
            status: status.into(),
            ended_at_ms,
            source: ToolSource::Radar,
        };
        let Ok(running) = self.feed.radar.db().running_events(now - DAY_MS) else {
            return;
        };
        let mut updates: Vec<FeedUpdate> = running
            .into_iter()
            .filter(|ev| ev.is_background() && self.feed.is_enabled(ev.provider))
            .filter_map(|ev| Some(done(ev.session_id, ev.call_id?, STATUS_BACKGROUND, None)))
            .collect();
        let open = lock(&self.feed.store).background_calls();
        for (session_id, call_id, started) in open {
            let known = self.feed.radar.db().query_events(&RadarHistoryQuery {
                session_id: Some(session_id.clone()),
                from_ms: Some(started - 1_000),
                to_ms: Some(started + 1_000),
                limit: 100,
                ..Default::default()
            });
            let Ok(known) = known else { continue };
            let call = known
                .into_iter()
                .find(|ev| ev.call_id.as_deref() == Some(call_id.as_str()));
            match call {
                Some(ev) if ev.ended_at_ms.is_some() => {
                    let status = ev.status.as_deref().unwrap_or("ended");
                    updates.push(done(session_id, call_id, status, ev.ended_at_ms));
                }
                // Its record was deleted: nobody can say that it still runs.
                None if now - started > UNKNOWN_AFTER_MS => {
                    updates.push(done(session_id, call_id, "ended", Some(started)));
                }
                _ => {}
            }
        }
        if !updates.is_empty() {
            let changes = lock(&self.feed.store).apply(updates);
            self.feed.send(changes);
        }
    }

    /// Distributions that started or stopped, and folders created after the start.
    fn refresh_roots(&mut self) {
        if self.feed.roots.look_for_wsl {
            let homes = wsl_homes();
            self.sources.retain(|s| {
                s.status.wsl.is_none() || homes.iter().any(|h| Some(&h.path) == s.home.as_ref())
            });
            for home in &homes {
                if !self
                    .sources
                    .iter()
                    .any(|s| s.home.as_ref() == Some(&home.path))
                {
                    self.add_home(home);
                }
            }
        }
        for source in self.sources.iter().filter(|s| !s.remote) {
            self.watch.add(&source.paths);
        }
        self.publish_sources();
    }

    fn add_home(&mut self, home: &Home) {
        for adapter in for_home(home) {
            self.add(
                adapter,
                Some(home.path.clone()),
                home.wsl.clone(),
                home.wsl.is_some(),
            );
        }
    }

    fn add(
        &mut self,
        adapter: Box<dyn ChatLogAdapter>,
        home: Option<PathBuf>,
        wsl: Option<String>,
        remote: bool,
    ) {
        let paths = adapter.watch_paths();
        if !remote {
            self.watch.add(&paths);
        }
        self.sources.push(Source {
            status: FeedSource {
                provider: adapter.provider(),
                label: adapter.label(),
                wsl,
                state: SourceState::Unavailable,
            },
            pace: Pace::new(remote, Instant::now()),
            adapter,
            home,
            paths,
            remote,
        });
    }

    fn publish_sources(&self) {
        *lock(&self.feed.sources) = self.sources.iter().map(|s| s.status.clone()).collect();
    }
}
