//! Unified canonical Telemetry Hub (`ADR-0009`).
//! Owns the 3-tier correlator, bounded per-session ring buffers, `waiting_human` tracker,
//! worktree registry, execution health/cost ledger, and optional local OTel JSONL tailer.

pub mod correlator;
mod emit;
pub mod otel_files;
pub mod path_norm;
mod runtime;

use asteroide_domain::radar::{ProviderKind, SessionHubMeta, TelemetryEvent, UsageRecord};
use asteroide_domain::telemetry_hub::{
    CanonicalTelemetryEvent, HubSourceCounters, HubStatusSnapshot, McpProgressInfo,
    TelemetrySourceKind, WaterfallSpan, WorktreeInfo,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock};

use crate::feed::FeedUpdate;
use crate::parsers::now_ms;
use correlator::{CorrelationOutcome, TelemetryCorrelator};
use emit::{build_feed_updates, to_radar_event};
use otel_files::LocalOtelFileTailer;
use runtime::{
    handle_worktree_lifecycle, sanitize_canonical_event, update_session_runtime, SessionRuntime,
};

const MAX_HUB_SESSIONS: usize = 128;

#[derive(Debug, Clone)]
pub struct SessionResourceNode {
    pub kind: ResourceNodeKind,
    pub label: String,
    pub detail: Option<String>,
    pub batch_id: Option<String>,
    pub last_seen_ms: i64,
    pub active: bool,
    pub errored: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceNodeKind {
    McpServer,
    ContextRule,
    Browser,
    TaskBatch,
}

#[derive(Default)]
struct HubInner {
    correlator: TelemetryCorrelator,
    sessions: HashMap<String, SessionRuntime>,
    worktrees: HashMap<String, WorktreeInfo>,
    mcp_progress: HashMap<String, McpProgressInfo>,
    counters: HubSourceCounters,
    providers_seen: BTreeMap<String, u64>,
    otel_files: LocalOtelFileTailer,
}

#[derive(Debug, Clone, Default)]
pub struct HubListenerState {
    pub enabled: bool,
    pub listening: bool,
    pub configured_port: u16,
    pub active_port: Option<u16>,
    pub fallback_used: bool,
    pub require_token: bool,
    pub token: Option<String>,
    pub locale: String,
    pub local_otel_files: Vec<String>,
}

#[derive(Debug, Default)]
pub struct HubIngestResult {
    pub radar_events: Vec<TelemetryEvent>,
    pub usage_records: Vec<UsageRecord>,
    pub feed_updates: Vec<FeedUpdate>,
    pub merged: bool,
}

#[derive(Debug, Clone, Default)]
pub struct HubKpiSnapshot {
    pub waiting_human_sessions: usize,
    pub waiting_human_total_ms: u64,
    pub cache_read_tokens: u64,
    pub prompt_input_tokens: u64,
    pub total_cost_usd: f64,
    pub root_cost_usd: f64,
    pub subagent_cost_usd: f64,
    pub tool_calls_total: u64,
    pub tool_failures_total: u64,
    pub permission_denials: u64,
    pub compactions: u64,
}

pub struct TelemetryHub {
    inner: Mutex<HubInner>,
    listener: RwLock<HubListenerState>,
}

impl TelemetryHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(HubInner::default()),
            listener: RwLock::new(HubListenerState {
                enabled: true,
                configured_port: 4318,
                locale: "es".to_string(),
                ..Default::default()
            }),
        })
    }

    pub fn set_listener_state(&self, next: HubListenerState) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.otel_files.set_custom_paths(&next.local_otel_files);
        }
        *self.listener.write().expect("listener state lock") = next;
    }

    pub fn listener_state(&self) -> HubListenerState {
        self.listener.read().expect("listener state lock").clone()
    }

    pub fn record_backpressure_drop(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.counters.dropped_backpressure += 1;
        }
    }

    /// Ingest a canonical event, sanitizing and capping to 8 KB before storage/broadcast (`D-034`).
    pub fn ingest(&self, mut ev: CanonicalTelemetryEvent) -> HubIngestResult {
        sanitize_canonical_event(&mut ev);
        let mut inner = self.inner.lock().expect("telemetry hub lock");
        bump_source_counter(&mut inner, &ev);

        let now = ev.end_ms.unwrap_or(ev.start_ms).max(1);
        let (outcome, span) = inner.correlator.correlate(&ev);
        let merged = matches!(outcome, CorrelationOutcome::Merged(_));
        if merged {
            inner.counters.deduplicated += 1;
        }

        let mut res = HubIngestResult {
            merged,
            ..Default::default()
        };

        handle_worktree_lifecycle(&mut inner.worktrees, &ev, now);
        if let Some(prog) = &ev.mcp_progress {
            inner
                .mcp_progress
                .insert(prog.progress_token.clone(), prog.clone());
        }

        let is_subagent = ev.parent_session_id.is_some() || ev.cost_is_subagent;
        let milestone = update_session_runtime(&mut inner.sessions, &ev, now, is_subagent);

        if ev.tokens.is_some() || ev.cost_usd.is_some_and(|c| c > 0.0) {
            res.usage_records.push(UsageRecord {
                id: format!("hub:{}:{}", ev.source.as_str(), span.id),
                provider: ev.provider,
                session_id: ev.session_id.clone(),
                model: ev.model.clone(),
                timestamp_ms: now,
                tokens: ev.tokens.unwrap_or_default(),
                context_window: None,
                cost_usd: ev.cost_usd.unwrap_or(0.0).max(0.0),
                unsplit_tokens: 0,
            });
        }

        if let Some(radar_ev) = to_radar_event(&ev, &span) {
            res.radar_events.push(radar_ev);
        }
        build_feed_updates(&ev, &span, milestone.as_deref(), &mut res.feed_updates);
        evict_excess_sessions(&mut inner);
        res
    }

    pub fn poll_local_otel_files(&self) -> Vec<HubIngestResult> {
        let events = {
            let mut inner = self.inner.lock().expect("telemetry hub lock");
            inner.otel_files.poll_once()
        };
        events.into_iter().map(|ev| self.ingest(ev)).collect()
    }

    pub fn status_snapshot(&self) -> HubStatusSnapshot {
        let listener = self.listener.read().expect("listener state lock").clone();
        let inner = self.inner.lock().expect("telemetry hub lock");
        let waiting_human_sessions = inner.sessions.values().filter(|s| s.waiting_human).count();
        let active_worktrees = inner.worktrees.values().filter(|w| w.active).count();
        let token_preview = listener.token.as_deref().map(|t| {
            let prefix: String = t.chars().take(6).collect();
            format!("{prefix}…")
        });
        HubStatusSnapshot {
            enabled: listener.enabled,
            listening: listener.listening,
            bind_address: format!(
                "127.0.0.1:{}",
                listener.active_port.unwrap_or(listener.configured_port)
            ),
            configured_port: listener.configured_port,
            active_port: listener.active_port,
            fallback_used: listener.fallback_used,
            require_token: listener.require_token,
            token_preview,
            locale: listener.locale,
            local_otel_files: listener.local_otel_files,
            detected_otel_files: inner.otel_files.detected_path_strings(),
            counters: inner.counters.clone(),
            waiting_human_sessions,
            active_worktrees,
            providers_seen: inner.providers_seen.clone(),
        }
    }

    pub fn session_meta(&self, session_id: &str, now: i64) -> Option<SessionHubMeta> {
        let inner = self.inner.lock().expect("telemetry hub lock");
        let s = inner.sessions.get(session_id)?;
        let open_wait = s
            .waiting_human_since_ms
            .filter(|_| s.waiting_human)
            .map_or(0, |since| (now - since).max(0) as u64);
        Some(SessionHubMeta {
            worktree_path: s.worktree_path.clone(),
            branch: s.branch.clone(),
            waiting_human: s.waiting_human,
            waiting_human_since_ms: s.waiting_human_since_ms,
            waiting_human_total_ms: s.waiting_human_total_ms.saturating_add(open_wait),
            model_switches: s.model_switches,
            compactions: s.compactions,
            permission_denials: s.permission_denials,
            tool_failures: s.tool_failures,
            tool_calls: s.tool_calls,
            cost_usd: s.cost_usd,
            semantic_state: s.semantic_state,
        })
    }

    pub fn session_model(&self, session_id: &str) -> Option<String> {
        let inner = self.inner.lock().expect("telemetry hub lock");
        inner.sessions.get(session_id)?.model.clone()
    }

    pub fn session_resources(&self, session_id: &str) -> Vec<SessionResourceNode> {
        let inner = self.inner.lock().expect("telemetry hub lock");
        inner
            .sessions
            .get(session_id)
            .map(|s| s.resources.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn spans_since(
        &self,
        since_ms: i64,
        provider_filter: Option<ProviderKind>,
        session_ids: Option<&HashSet<&str>>,
        limit: usize,
    ) -> Vec<WaterfallSpan> {
        let inner = self.inner.lock().expect("telemetry hub lock");
        inner
            .correlator
            .spans_since(since_ms, provider_filter, session_ids, limit)
    }

    pub fn worktrees(&self, active_only: bool) -> Vec<WorktreeInfo> {
        let inner = self.inner.lock().expect("telemetry hub lock");
        inner
            .worktrees
            .values()
            .filter(|w| !active_only || w.active)
            .cloned()
            .collect()
    }

    pub fn kpi_snapshot(&self, session_ids: Option<&HashSet<&str>>, now: i64) -> HubKpiSnapshot {
        let inner = self.inner.lock().expect("telemetry hub lock");
        let mut out = HubKpiSnapshot::default();
        for (id, s) in &inner.sessions {
            if let Some(allowed) = session_ids {
                if !allowed.contains(id.as_str()) {
                    continue;
                }
            }
            if s.waiting_human {
                out.waiting_human_sessions += 1;
            }
            let open_wait = s
                .waiting_human_since_ms
                .filter(|_| s.waiting_human)
                .map_or(0, |since| (now - since).max(0) as u64);
            out.waiting_human_total_ms = out
                .waiting_human_total_ms
                .saturating_add(s.waiting_human_total_ms)
                .saturating_add(open_wait);
            out.cache_read_tokens = out
                .cache_read_tokens
                .saturating_add(s.tokens.cache_read_tokens);
            out.prompt_input_tokens = out.prompt_input_tokens.saturating_add(s.tokens.context());
            out.total_cost_usd += s.cost_usd;
            out.subagent_cost_usd += s.subagent_cost_usd;
            out.tool_calls_total = out.tool_calls_total.saturating_add(s.tool_calls as u64);
            out.tool_failures_total = out
                .tool_failures_total
                .saturating_add(s.tool_failures as u64);
            out.permission_denials = out
                .permission_denials
                .saturating_add(s.permission_denials as u64);
            out.compactions = out.compactions.saturating_add(s.compactions as u64);
        }
        out.root_cost_usd = (out.total_cost_usd - out.subagent_cost_usd).max(0.0);
        out
    }

    pub fn clear(&self) {
        let mut inner = self.inner.lock().expect("telemetry hub lock");
        inner.correlator.clear();
        inner.sessions.clear();
        inner.worktrees.clear();
        inner.mcp_progress.clear();
    }
}

fn bump_source_counter(inner: &mut HubInner, ev: &CanonicalTelemetryEvent) {
    match ev.source {
        TelemetrySourceKind::Otlp => inner.counters.otlp += 1,
        TelemetrySourceKind::Hook => inner.counters.hooks += 1,
        TelemetrySourceKind::McpProgress => inner.counters.mcp_progress += 1,
        TelemetrySourceKind::OtelFile => inner.counters.otel_files += 1,
        TelemetrySourceKind::Transcript | TelemetrySourceKind::Orchestrator => {
            inner.counters.transcripts += 1;
        }
    }
    *inner
        .providers_seen
        .entry(ev.provider.as_str().to_string())
        .or_insert(0) += 1;
}

fn evict_excess_sessions(inner: &mut HubInner) {
    while inner.sessions.len() > MAX_HUB_SESSIONS {
        let oldest = inner
            .sessions
            .iter()
            .min_by_key(|(_, s)| s.last_activity_ms)
            .map(|(k, _)| k.clone());
        if let Some(key) = oldest {
            inner.sessions.remove(&key);
        } else {
            break;
        }
    }
}

pub fn current_timestamp_ms() -> i64 {
    now_ms()
}
