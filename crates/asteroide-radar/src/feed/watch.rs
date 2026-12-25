//! When to read each source. `notify` announces changes in local folders; a slow check covers the
//! ones it misses. Remote folders are only checked, faster while there is activity.

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use super::WatchPath;

/// Windows delays the notifications of files that their program keeps open.
const LOCAL_SWEEP: Duration = Duration::from_secs(3);
const REMOTE_FAST: Duration = Duration::from_secs(1);
const REMOTE_SLOW: Duration = Duration::from_secs(10);
/// Many writes in a row are read together.
const SETTLE: Duration = Duration::from_millis(250);

#[derive(Debug)]
pub struct Pace {
    remote: bool,
    interval: Duration,
    next: Instant,
    last: Option<Instant>,
}

impl Pace {
    pub fn new(remote: bool, now: Instant) -> Self {
        Self {
            remote,
            interval: if remote { REMOTE_FAST } else { LOCAL_SWEEP },
            next: now,
            last: None,
        }
    }

    pub fn is_due(&self, now: Instant) -> bool {
        now >= self.next
    }

    pub fn next(&self) -> Instant {
        self.next
    }

    /// Something changed: read it soon, but not on every write.
    pub fn hurry(&mut self, now: Instant) {
        let soon = self.last.map_or(now, |t| (t + SETTLE).max(now));
        self.next = self.next.min(soon);
    }

    pub fn done(&mut self, found: bool, now: Instant) {
        if self.remote {
            self.interval = if found {
                REMOTE_FAST
            } else {
                (self.interval * 2).min(REMOTE_SLOW)
            };
        }
        self.last = Some(now);
        self.next = now + self.interval;
    }
}

/// Notifications of the local folders. Without them the feed still works with the slow check.
pub struct LocalWatch {
    watcher: Option<RecommendedWatcher>,
    watched: Vec<PathBuf>,
}

impl LocalWatch {
    pub fn new(changes: Sender<PathBuf>) -> Self {
        let watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
            let Ok(event) = event else { return };
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            for path in event.paths {
                // The reader left: nobody needs the change.
                let _ = changes.send(path);
            }
        });
        Self {
            watcher: watcher.ok(),
            watched: Vec::new(),
        }
    }

    /// Folders created later are added when this runs again.
    pub fn add(&mut self, paths: &[WatchPath]) {
        let Some(watcher) = &mut self.watcher else {
            return;
        };
        for w in paths {
            if self.watched.contains(&w.path) || !w.path.is_dir() {
                continue;
            }
            let mode = if w.recursive {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            if watcher.watch(&w.path, mode).is_ok() {
                self.watched.push(w.path.clone());
            }
        }
    }
}

pub fn covers(paths: &[WatchPath], changed: &Path) -> bool {
    paths.iter().any(|w| changed.starts_with(&w.path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quiet_remote_folder_is_checked_less_and_less() {
        let mut now = Instant::now();
        let mut pace = Pace::new(true, now);
        let mut gaps = Vec::new();
        for found in [false, false, false, false, true] {
            assert!(pace.is_due(now));
            pace.done(found, now);
            gaps.push((pace.next() - now).as_secs());
            now = pace.next();
        }
        assert_eq!(gaps, [2, 4, 8, 10, 1]);
    }

    #[test]
    fn a_local_change_is_read_soon_but_writes_are_grouped() {
        let start = Instant::now();
        let mut pace = Pace::new(false, start);
        pace.done(true, start);
        assert_eq!(pace.next() - start, LOCAL_SWEEP);
        pace.hurry(start + Duration::from_millis(10));
        assert_eq!(pace.next() - start, SETTLE);
        pace.done(true, start);
        pace.hurry(start + Duration::from_secs(1));
        assert!(pace.is_due(start + Duration::from_secs(1)));
    }

    #[test]
    fn a_change_in_a_local_folder_is_announced() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let mut watch = LocalWatch::new(tx);
        let paths = [WatchPath {
            path: dir.path().to_path_buf(),
            recursive: true,
        }];
        watch.add(&paths);
        std::fs::write(dir.path().join("a.jsonl"), "x").unwrap();
        let changed = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(covers(&paths, &changed));
        assert!(!covers(&paths, Path::new("Z:\\other\\a.jsonl")));
    }
}
