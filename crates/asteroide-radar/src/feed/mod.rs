//! Live Chat Feed: read-only, in memory. Joins what each tool already saves on this computer
//! (`ADR-0006`). Nothing here writes to disk or opens a connection.

pub mod adapters;
pub mod correlate;
mod dedupe;
mod reader;
pub mod roots;
pub mod service;
mod snapshot_file;
pub mod store;
mod tail;
pub mod telemetry;
mod watch;

use asteroide_domain::feed::{FeedDraft, ToolSource};
use asteroide_domain::radar::ProviderKind;
use serde::Serialize;
use std::path::PathBuf;

pub use roots::FeedRoots;
pub use service::{FeedDelta, FeedQuery, FeedService, FeedSnapshot};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceState {
    /// The tool is not installed here, or its data cannot be opened.
    Unavailable,
    Ready,
}

/// What is known about a session. `None` keeps the current value.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionPatch {
    pub id: String,
    pub workspace: Option<String>,
    pub title: Option<String>,
    /// The title was chosen by the tool or the person, so it replaces a first request.
    pub title_final: bool,
    pub parent: Option<String>,
    /// API behind the tool, such as `deepseek` inside OpenCode (`D-017`).
    pub api_provider: Option<String>,
}

#[derive(Debug, Clone)]
pub enum FeedUpdate {
    Session(ProviderKind, SessionPatch),
    Event(FeedDraft),
    ToolDone {
        session_id: String,
        call_id: String,
        status: String,
        ended_at_ms: Option<i64>,
        source: ToolSource,
    },
}

/// A place to observe. Remote folders give no reliable notifications, so they are only polled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchPath {
    pub path: PathBuf,
    pub recursive: bool,
}

/// One source of chats. It never fails: a missing tool or an unknown format gives
/// `Unavailable` or no events, and the other sources go on.
pub trait ChatLogAdapter: Send {
    fn provider(&self) -> ProviderKind;
    /// Name of the application, when a provider has several (`Cursor IDE`, `Cursor CLI`).
    fn label(&self) -> &'static str;
    fn watch_paths(&self) -> Vec<WatchPath>;
    /// Read what is new since the last visit. The first visit only looks back to `cutoff_ms`.
    fn poll(&mut self, cutoff_ms: i64, out: &mut Vec<FeedUpdate>) -> SourceState;
}
