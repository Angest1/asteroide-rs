//! Bounded memory of the feed: a ring per session, a budget for all of them and a small cache with
//! the whole text of truncated events.

use asteroide_domain::feed::{ChatFeedEvent, FeedDraft, ToolSource};
use asteroide_domain::radar::{ProviderKind, STATUS_BACKGROUND};
use asteroide_domain::sanitize::sanitize_chat_text;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};

use super::correlate::is_inside;
#[cfg(test)]
use super::dedupe::is_open;
use super::dedupe::{close, merge, same_call};
use super::{FeedUpdate, SessionPatch};

pub const MAX_EVENTS_PER_SESSION: usize = 500;
const MAX_SESSIONS: usize = 80;
const MAX_BYTES: usize = 48 * 1024 * 1024;
const MAX_FULL_TOTAL: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedSession {
    pub id: String,
    pub provider: ProviderKind,
    pub workspace: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_provider: Option<String>,
    pub last_activity_ms: i64,
    /// Node of the graph this conversation belongs to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radar_session_id: Option<String>,
    #[serde(skip)]
    title_final: bool,
}

struct Ring {
    info: FeedSession,
    /// Oldest first.
    events: VecDeque<ChatFeedEvent>,
}

#[derive(Default)]
struct FullTexts {
    texts: HashMap<String, String>,
    order: VecDeque<String>,
    bytes: usize,
}

impl FullTexts {
    fn put(&mut self, id: &str, text: String) {
        self.bytes += text.len();
        match self.texts.insert(id.to_string(), text) {
            Some(old) => self.bytes -= old.len(),
            None => self.order.push_back(id.to_string()),
        }
        while self.bytes > MAX_FULL_TOTAL {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            self.bytes -= self.texts.remove(&old).map_or(0, |t| t.len());
        }
    }
}

/// What changed after some updates, to tell the readers.
#[derive(Default)]
pub struct Changes {
    pub events: Vec<ChatFeedEvent>,
    pub sessions: HashSet<String>,
}

#[derive(Default)]
pub struct FeedStore {
    rings: HashMap<String, Ring>,
    full: FullTexts,
    seq: u64,
    bytes: usize,
}

impl FeedStore {
    pub fn apply(&mut self, updates: Vec<FeedUpdate>) -> Changes {
        let mut ids: Vec<(String, String)> = Vec::new();
        let mut changes = Changes::default();
        for update in updates {
            let touched = match update {
                FeedUpdate::Session(provider, patch) => {
                    let id = patch.id.clone();
                    if self.patch(provider, patch) {
                        changes.sessions.insert(id);
                    }
                    Vec::new()
                }
                FeedUpdate::Event(draft) => {
                    let session = draft.session_id.clone();
                    self.upsert(draft)
                        .map(|id| {
                            changes.sessions.insert(session.clone());
                            (session, id)
                        })
                        .into_iter()
                        .collect()
                }
                FeedUpdate::ToolDone {
                    session_id,
                    call_id,
                    status,
                    ended_at_ms,
                    source,
                } => self.close_calls(&session_id, &call_id, &status, ended_at_ms, source),
            };
            ids.extend(touched);
        }
        self.trim();
        // The last version of each event is sent once, in order.
        let mut seen = HashSet::new();
        ids.retain(|(_, id)| seen.insert(id.clone()));
        changes.events = ids
            .iter()
            .filter_map(|(session, id)| self.find(session, id).cloned())
            .collect();
        changes.events.sort_by_key(|e| (e.timestamp, e.seq));
        changes.sessions.retain(|id| self.is_visible(id));
        changes
    }

    fn ring(&mut self, id: &str, provider: ProviderKind) -> &mut Ring {
        self.rings.entry(id.to_string()).or_insert_with(|| Ring {
            info: FeedSession {
                id: id.to_string(),
                provider,
                workspace: String::new(),
                title: None,
                parent_session_id: None,
                api_provider: None,
                last_activity_ms: 0,
                radar_session_id: None,
                title_final: false,
            },
            events: VecDeque::new(),
        })
    }

    fn patch(&mut self, provider: ProviderKind, patch: SessionPatch) -> bool {
        let ring = self.ring(&patch.id, provider);
        let before = ring.info.clone();
        let info = &mut ring.info;
        if let Some(ws) = patch.workspace {
            // An agent that enters a folder of its project is still in the same project.
            if info.workspace != ws && !is_inside(&ws, &info.workspace) {
                for ev in &mut ring.events {
                    ev.workspace.clone_from(&ws);
                }
                info.workspace = ws;
            }
        }
        if let Some(title) = patch.title {
            if info.title.is_none() || (patch.title_final && info.title.as_ref() != Some(&title)) {
                info.title = Some(sanitize_chat_text(&title));
                info.title_final |= patch.title_final;
            }
        }
        info.parent_session_id = patch.parent.or(info.parent_session_id.take());
        info.api_provider = patch.api_provider.or(info.api_provider.take());
        *info != before
    }

    /// Returns the id of the event that changed, which may be an older report of the same call.
    fn upsert(&mut self, draft: FeedDraft) -> Option<String> {
        self.seq += 1;
        let seq = self.seq;
        let ring = self.ring(&draft.session_id, draft.provider);
        let (mut ev, full) = ChatFeedEvent::build(draft, &ring.info.workspace, seq);
        // An empty message says nothing.
        if ev.content.is_empty() && ev.tool().is_none() {
            return None;
        }
        let same = ring.events.iter().rposition(|old| {
            old.id == ev.id
                || matches!((old.tool(), ev.tool()), (Some(a), Some(b))
                    if same_call(a, old.timestamp, b, ev.timestamp))
        });
        let (id, before, after) = match same {
            Some(at) => {
                let old = &mut ring.events[at];
                let before = old.weight();
                if let Some(new) = ev.metadata.as_mut().and_then(|m| m.tool.take()) {
                    let filled = old.content.is_empty() && !ev.content.is_empty();
                    if filled {
                        old.content = std::mem::take(&mut ev.content);
                    }
                    let merged = old.tool_mut().is_some_and(|t| merge(t, new));
                    if !merged && !filled {
                        return None;
                    }
                } else {
                    if old.content == ev.content && old.full_bytes == ev.full_bytes {
                        return None;
                    }
                    ev.seq = old.seq;
                    ev.timestamp = old.timestamp;
                    *old = ev;
                }
                (old.id.clone(), before, old.weight())
            }
            None => {
                let full_ring = ring.events.len() >= MAX_EVENTS_PER_SESSION;
                if full_ring
                    && ring
                        .events
                        .front()
                        .is_some_and(|f| ev.timestamp < f.timestamp)
                {
                    return None;
                }
                let at = ring
                    .events
                    .partition_point(|e| (e.timestamp, e.seq) <= (ev.timestamp, ev.seq));
                ring.info.last_activity_ms = ring.info.last_activity_ms.max(ev.timestamp);
                let (id, weight) = (ev.id.clone(), ev.weight());
                ring.events.insert(at, ev);
                let dropped = if full_ring {
                    ring.events.pop_front().map_or(0, |e| e.weight())
                } else {
                    0
                };
                (id, dropped, weight)
            }
        };
        self.bytes = (self.bytes + after).saturating_sub(before);
        if let Some(text) = full {
            self.full.put(&id, text);
        }
        Some(id)
    }

    fn close_calls(
        &mut self,
        session: &str,
        call: &str,
        status: &str,
        ended_at_ms: Option<i64>,
        source: ToolSource,
    ) -> Vec<(String, String)> {
        let Some(ring) = self.rings.get_mut(session) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for ev in ring.events.iter_mut().rev() {
            let id = ev.id.clone();
            let Some(tool) = ev.tool_mut().filter(|t| t.call_id.as_deref() == Some(call)) else {
                continue;
            };
            let before = tool.status.clone();
            close(tool, status, ended_at_ms, source == ToolSource::Radar);
            if tool.status != before {
                out.push((session.to_string(), id));
            }
        }
        out
    }

    /// Commands said to go on in the background: session, call and start.
    pub fn background_calls(&self) -> Vec<(String, String, i64)> {
        let mut out = Vec::new();
        for (id, ring) in &self.rings {
            for ev in &ring.events {
                let tool = ev.metadata.as_ref().and_then(|m| m.tool.as_ref());
                if let Some(tool) = tool.filter(|t| t.status == STATUS_BACKGROUND) {
                    if let Some(call) = &tool.call_id {
                        out.push((id.clone(), call.clone(), ev.timestamp));
                    }
                }
            }
        }
        out
    }

    /// The conversation that has been quiet for longest loses its events first.
    fn trim(&mut self) {
        while self.rings.len() > MAX_SESSIONS || self.bytes > MAX_BYTES {
            let Some(id) = self
                .rings
                .values()
                .min_by_key(|r| r.info.last_activity_ms)
                .map(|r| r.info.id.clone())
            else {
                return;
            };
            if self.rings.len() > MAX_SESSIONS || self.rings[&id].events.len() <= 20 {
                let gone = self.rings.remove(&id).map_or(0, |r| weight_of(&r.events));
                self.bytes = self.bytes.saturating_sub(gone);
                if self.rings.is_empty() {
                    return;
                }
                continue;
            }
            let events = &mut self.rings.get_mut(&id).expect("ring exists").events;
            let half = events.len() / 2;
            let gone: usize = events.drain(..half).map(|e| e.weight()).sum();
            self.bytes = self.bytes.saturating_sub(gone);
        }
    }

    fn find(&self, session: &str, id: &str) -> Option<&ChatFeedEvent> {
        self.rings
            .get(session)?
            .events
            .iter()
            .rev()
            .find(|e| e.id == id)
    }

    fn is_visible(&self, id: &str) -> bool {
        self.rings.get(id).is_some_and(|r| !r.events.is_empty())
    }

    /// Conversations with something to show, the most recent first.
    pub fn sessions(&self) -> Vec<&FeedSession> {
        let mut all: Vec<&FeedSession> = self
            .rings
            .values()
            .filter(|r| !r.events.is_empty())
            .map(|r| &r.info)
            .collect();
        all.sort_by_key(|s| std::cmp::Reverse(s.last_activity_ms));
        all
    }

    pub fn session(&self, id: &str) -> Option<&FeedSession> {
        self.rings.get(id).map(|r| &r.info)
    }

    /// Returns whether the link to the graph changed.
    pub fn link(&mut self, id: &str, radar: Option<String>) -> bool {
        let Some(ring) = self.rings.get_mut(id) else {
            return false;
        };
        let changed = ring.info.radar_session_id != radar;
        ring.info.radar_session_id = radar;
        changed
    }

    /// The newest events that pass both filters, oldest first.
    pub fn newest(
        &self,
        limit: usize,
        session: impl Fn(&FeedSession) -> bool,
        event: impl Fn(&ChatFeedEvent) -> bool,
    ) -> Vec<ChatFeedEvent> {
        let mut found: Vec<&ChatFeedEvent> = self
            .rings
            .values()
            .filter(|r| session(&r.info))
            .flat_map(|r| r.events.iter().rev().filter(|e| event(e)).take(limit))
            .collect();
        found.sort_by_key(|e| std::cmp::Reverse((e.timestamp, e.seq)));
        found.truncate(limit);
        found.into_iter().rev().cloned().collect()
    }

    pub fn full_text(&self, id: &str) -> Option<&str> {
        self.full.texts.get(id).map(String::as_str)
    }

    /// Calls that are still open in the feed.
    #[cfg(test)]
    fn open_calls(&self) -> usize {
        self.rings
            .values()
            .flat_map(|r| &r.events)
            .filter(|e| e.tool().is_some_and(|t| is_open(&t.status)))
            .count()
    }
}

fn weight_of(events: &VecDeque<ChatFeedEvent>) -> usize {
    events.iter().map(ChatFeedEvent::weight).sum()
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
