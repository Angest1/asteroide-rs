//! Adapter for append-only JSONL files. Each tool only provides how to list its files and how to
//! read one line.

use asteroide_domain::radar::ProviderKind;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::feed::tail::{head_lines, JsonlTail, Line};
use crate::feed::{ChatLogAdapter, FeedUpdate, SourceState, WatchPath};
use crate::scanner::{file_meta_len_mtime, file_mtime_ms};

const MAX_FILES: usize = 40;
/// The output of the commands fills most of a log, so with less the requests of the user are left out.
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
const HEAD_BYTES: u64 = 128 * 1024;
const LIST_EVERY: Duration = Duration::from_secs(10);
/// Chunks of 2 MB read from one file per visit.
const READS_PER_VISIT: usize = 4;

pub trait LineParser: Send {
    fn line(&mut self, value: &Value, line: &Line, mtime_ms: i64, out: &mut Vec<FeedUpdate>);
    /// After the new lines of a visit, for formats that build a state.
    fn flush(&mut self, _out: &mut Vec<FeedUpdate>) {}
}

type ListFiles = Box<dyn Fn(&Path, i64) -> Vec<PathBuf> + Send>;
type OpenFile = Box<dyn Fn(&Path, &Path) -> Box<dyn LineParser> + Send>;

pub struct JsonlAdapter {
    pub provider: ProviderKind,
    pub label: &'static str,
    /// Folders to read; each parser receives the one its file comes from.
    pub roots: Vec<PathBuf>,
    /// Recent files of a root.
    pub list: ListFiles,
    pub open: OpenFile,
    /// Every line edits the previous state, so the file is read from its start.
    pub whole: bool,
    files: HashMap<PathBuf, Followed>,
    listed: Option<Instant>,
}

struct Followed {
    root: PathBuf,
    tail: JsonlTail,
    parser: Box<dyn LineParser>,
    /// Size and date of the last complete read.
    stamp: (u64, i64),
}

impl JsonlAdapter {
    pub fn new(
        provider: ProviderKind,
        label: &'static str,
        roots: Vec<PathBuf>,
        list: impl Fn(&Path, i64) -> Vec<PathBuf> + Send + 'static,
        open: impl Fn(&Path, &Path) -> Box<dyn LineParser> + Send + 'static,
    ) -> Self {
        Self {
            provider,
            label,
            roots,
            list: Box::new(list),
            open: Box::new(open),
            whole: false,
            files: HashMap::new(),
            listed: None,
        }
    }

    fn discover(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) {
        if self.listed.is_some_and(|t| t.elapsed() < LIST_EVERY) {
            return;
        }
        self.listed = Some(Instant::now());
        let mut found: Vec<(i64, PathBuf, &PathBuf)> = Vec::new();
        for root in &self.roots {
            for file in (self.list)(root, cutoff_ms) {
                found.push((file_mtime_ms(&file), file, root));
            }
        }
        found.sort_by_key(|f| std::cmp::Reverse(f.0));
        found.truncate(MAX_FILES);
        self.files
            .retain(|path, _| found.iter().any(|(_, file, _)| file == path));
        for (mtime, file, root) in found {
            if self.files.contains_key(&file) {
                continue;
            }
            let len = fs::metadata(&file).map_or(0, |m| m.len());
            let tail = if self.whole {
                JsonlTail::default()
            } else {
                JsonlTail::from_end(len, TAIL_BYTES)
            };
            if tail.offset() > 0 {
                // The start of a long file only gives its project and title.
                let mut head = Vec::new();
                let mut parser = (self.open)(root, &file);
                for line in head_lines(&file, HEAD_BYTES.min(tail.offset())) {
                    if let Ok(value) = serde_json::from_str(&line.text) {
                        parser.line(&value, &line, mtime, &mut head);
                    }
                }
                out.extend(
                    head.into_iter()
                        .filter(|u| matches!(u, FeedUpdate::Session(..))),
                );
            }
            self.files.insert(
                file.clone(),
                Followed {
                    root: root.clone(),
                    tail,
                    parser: (self.open)(root, &file),
                    stamp: (u64::MAX, 0),
                },
            );
        }
    }
}

impl ChatLogAdapter for JsonlAdapter {
    fn provider(&self) -> ProviderKind {
        self.provider
    }

    fn label(&self) -> &'static str {
        self.label
    }

    fn watch_paths(&self) -> Vec<WatchPath> {
        self.roots
            .iter()
            .map(|path| WatchPath {
                path: path.clone(),
                recursive: true,
            })
            .collect()
    }

    fn poll(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) -> SourceState {
        if !self.roots.iter().any(|r| r.is_dir()) {
            return SourceState::Unavailable;
        }
        self.discover(cutoff_ms, out);
        for (path, file) in &mut self.files {
            let Some((len, mtime)) = file_meta_len_mtime(path) else {
                continue;
            };
            if file.stamp == (len, mtime) {
                continue;
            }
            for _ in 0..if self.whole { 32 } else { READS_PER_VISIT } {
                // A locked or deleted file is tried again on the next visit.
                let Ok(read) = file.tail.read(path) else {
                    break;
                };
                if read.restarted {
                    file.parser = (self.open)(&file.root, path);
                }
                for line in &read.lines {
                    if let Ok(value) = serde_json::from_str::<Value>(&line.text) {
                        file.parser.line(&value, line, mtime, out);
                    }
                }
                if !read.more {
                    file.stamp = (len, mtime);
                    break;
                }
            }
            file.parser.flush(out);
        }
        SourceState::Ready
    }
}
