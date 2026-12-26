//! Deterministic 3-tier correlator and deduplicator (`ADR-0009`).
//!
//! Priority order:
//! 1. `(trace_id, span_id)` (preserving `parent_span_id` exact causality).
//! 2. `(provider, session_id, tool_call_id)`.
//! 3. Fallback `(provider, session_id, normalized_tool_name)` within `CORRELATE_WINDOW_MS`.
//!
//! Multi-source enrichment: when OTLP, native hook, and local transcript report the same action,
//! attributes are merged onto one canonical span instead of creating duplicate entities.

use asteroide_domain::radar::{ProviderKind, TokenCounts};
use asteroide_domain::telemetry_hub::{
    CanonicalTelemetryEvent, SemanticState, TelemetrySourceKind, WaterfallSpan, WaterfallSpanKind,
};
use std::collections::{HashMap, VecDeque};

use crate::telemetry_hub::path_norm::{canonical_file_in_root, canonical_path_key};

pub const CORRELATE_WINDOW_MS: i64 = 3_000;
pub const MAX_SPANS_PER_SESSION: usize = 500;
pub const MAX_CORRELATOR_SESSIONS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CorrelationOutcome {
    Inserted(String),
    Merged(String),
}

#[derive(Default)]
struct SessionSpans {
    spans: VecDeque<WaterfallSpan>,
    by_trace_span: HashMap<(String, String), String>,
    by_call_id: HashMap<String, String>,
    last_activity_ms: i64,
}

#[derive(Default)]
pub struct TelemetryCorrelator {
    sessions: HashMap<String, SessionSpans>,
    seq: u64,
}

impl TelemetryCorrelator {
    /// Insert or enrich a span from a canonical event, returning whether it was inserted or merged.
    pub fn correlate(
        &mut self,
        ev: &CanonicalTelemetryEvent,
    ) -> (CorrelationOutcome, WaterfallSpan) {
        let sess = self.sessions.entry(ev.session_id.clone()).or_default();
        sess.last_activity_ms = sess.last_activity_ms.max(ev.end_ms.unwrap_or(ev.start_ms));

        let existing_id = find_existing_id(sess, ev);
        if let Some(id) = existing_id {
            if let Some(span) = sess.spans.iter_mut().find(|s| s.id == id) {
                enrich_span(span, ev);
                let out = span.clone();
                index_span_keys(sess, &id, ev);
                return (CorrelationOutcome::Merged(id), out);
            }
        }

        self.seq += 1;
        let id = make_span_id(ev, self.seq);
        let span = build_span(id.clone(), ev);

        let sess = self.sessions.entry(ev.session_id.clone()).or_default();
        if sess.spans.len() >= MAX_SPANS_PER_SESSION {
            if let Some(dropped) = sess.spans.pop_front() {
                prune_indexes(sess, &dropped.id);
            }
        }
        index_span_keys(sess, &id, ev);
        sess.spans.push_back(span.clone());
        self.evict_excess_sessions();
        (CorrelationOutcome::Inserted(id), span)
    }

    /// Return recent spans across all sessions filtered by cutoff timestamp and optional filters.
    pub fn spans_since(
        &self,
        since_ms: i64,
        provider_filter: Option<ProviderKind>,
        session_ids: Option<&std::collections::HashSet<&str>>,
        limit: usize,
    ) -> Vec<WaterfallSpan> {
        let mut out: Vec<WaterfallSpan> = self
            .sessions
            .values()
            .flat_map(|s| s.spans.iter())
            .filter(|sp| sp.end_ms.unwrap_or(sp.start_ms) >= since_ms || sp.end_ms.is_none())
            .filter(|sp| provider_filter.is_none_or(|p| sp.provider == p))
            .filter(|sp| session_ids.is_none_or(|set| set.contains(sp.session_id.as_str())))
            .cloned()
            .collect();
        out.sort_by_key(|sp| (sp.start_ms, sp.id.clone()));
        if out.len() > limit {
            let drain = out.len() - limit;
            out.drain(..drain);
        }
        out
    }

    pub fn clear(&mut self) {
        self.sessions.clear();
    }

    fn evict_excess_sessions(&mut self) {
        while self.sessions.len() > MAX_CORRELATOR_SESSIONS {
            let oldest = self
                .sessions
                .iter()
                .min_by_key(|(_, s)| s.last_activity_ms)
                .map(|(k, _)| k.clone());
            if let Some(key) = oldest {
                self.sessions.remove(&key);
            } else {
                break;
            }
        }
    }
}

fn find_existing_id(sess: &SessionSpans, ev: &CanonicalTelemetryEvent) -> Option<String> {
    // Priority 1: exact (trace_id, span_id)
    if let (Some(t), Some(s)) = (&ev.trace_id, &ev.span_id) {
        if let Some(id) = sess.by_trace_span.get(&(t.clone(), s.clone())) {
            return Some(id.clone());
        }
    }

    // Priority 2: exact (provider, session_id, tool_call_id)
    if let Some(call_id) = &ev.tool_call_id {
        if let Some(id) = sess.by_call_id.get(call_id) {
            return Some(id.clone());
        }
    }

    // Priority 3: fallback (provider, session_id, normalized_tool_name, short time window)
    let tool_key = ev.tool_name.as_deref().map(normalize_tool_name)?;
    let ev_target = ev
        .target_path
        .as_deref()
        .map(|p| canonical_file_in_root(p, &ev.workspace_path));
    let ev_cmd = ev.command_summary.as_deref().map(str::trim);

    sess.spans.iter().rev().find_map(|sp| {
        if sp.provider != ev.provider {
            return None;
        }
        // Only merge across different sources OR when closing an open span from the same source.
        let same_source_only = sp.sources.len() == 1 && sp.sources[0] == ev.source;
        let is_closing = sp.end_ms.is_none() && ev.end_ms.is_some();
        if same_source_only && !is_closing {
            return None;
        }
        if normalize_tool_name(&sp.name) != tool_key {
            return None;
        }
        let ref_ts = sp.end_ms.unwrap_or(sp.start_ms);
        if (ref_ts - ev.start_ms).abs() > CORRELATE_WINDOW_MS
            && (sp.start_ms - ev.start_ms).abs() > CORRELATE_WINDOW_MS
        {
            return None;
        }
        if let (Some(a), Some(b)) = (&sp.target_path, &ev_target) {
            if canonical_path_key(a) != *b {
                return None;
            }
        }
        if let (Some(a), Some(b)) = (&sp.command_summary, ev_cmd) {
            if a.trim() != b {
                return None;
            }
        }
        Some(sp.id.clone())
    })
}

fn index_span_keys(sess: &mut SessionSpans, id: &str, ev: &CanonicalTelemetryEvent) {
    if let (Some(t), Some(s)) = (&ev.trace_id, &ev.span_id) {
        sess.by_trace_span
            .insert((t.clone(), s.clone()), id.to_string());
    }
    if let Some(call_id) = &ev.tool_call_id {
        sess.by_call_id.insert(call_id.clone(), id.to_string());
    }
}

fn prune_indexes(sess: &mut SessionSpans, dropped_id: &str) {
    sess.by_trace_span.retain(|_, v| v != dropped_id);
    sess.by_call_id.retain(|_, v| v != dropped_id);
}

fn make_span_id(ev: &CanonicalTelemetryEvent, seq: u64) -> String {
    if let (Some(t), Some(s)) = (&ev.trace_id, &ev.span_id) {
        return format!("otel:{t}:{s}");
    }
    if let Some(call) = &ev.tool_call_id {
        return format!("call:{}:{call}", ev.session_id);
    }
    format!("span:{}:{seq}", ev.session_id)
}

fn infer_span_kind(ev: &CanonicalTelemetryEvent) -> WaterfallSpanKind {
    if let Some(k) = ev.span_kind {
        return k;
    }
    if ev.semantic_state == SemanticState::WaitingHuman {
        return WaterfallSpanKind::WaitingHuman;
    }
    if ev.mcp_server.is_some() {
        return WaterfallSpanKind::Mcp;
    }
    if ev.batch_id.is_some() {
        return WaterfallSpanKind::Batch;
    }
    if ev.context_rule.is_some()
        || matches!(
            ev.semantic_state,
            SemanticState::Compacted | SemanticState::ModelSwitched
        )
    {
        return WaterfallSpanKind::Context;
    }
    if ev.parent_session_id.is_some() && ev.tool_name.is_none() {
        return WaterfallSpanKind::Subagent;
    }
    if ev.tool_name.is_some() || ev.target_path.is_some() || ev.command_summary.is_some() {
        return WaterfallSpanKind::Tool;
    }
    WaterfallSpanKind::Model
}

fn build_span(id: String, ev: &CanonicalTelemetryEvent) -> WaterfallSpan {
    let name = ev
        .tool_name
        .clone()
        .or_else(|| ev.operation_name.clone())
        .or_else(|| ev.hook_event.clone())
        .or_else(|| ev.agent_name.clone())
        .unwrap_or_else(|| ev.semantic_state.as_str().to_string());
    let target_path = ev
        .target_path
        .as_deref()
        .map(|p| canonical_file_in_root(p, &ev.workspace_path));
    WaterfallSpan {
        id,
        trace_id: ev.trace_id.clone(),
        span_id: ev.span_id.clone(),
        parent_span_id: ev.parent_span_id.clone(),
        session_id: ev.session_id.clone(),
        parent_session_id: ev.parent_session_id.clone(),
        provider: ev.provider,
        kind: infer_span_kind(ev),
        name,
        detail: ev.detail_redacted.clone(),
        model: ev.model.clone(),
        semantic_state: ev.semantic_state,
        start_ms: ev.start_ms,
        end_ms: ev.end_ms,
        tokens: ev.tokens,
        cost_usd: ev.cost_usd,
        mcp_server: ev.mcp_server.clone(),
        target_path,
        command_summary: ev.command_summary.clone(),
        worktree_path: ev.worktree_path.clone(),
        batch_id: ev.batch_id.clone(),
        sources: vec![ev.source],
    }
}

fn enrich_span(span: &mut WaterfallSpan, ev: &CanonicalTelemetryEvent) {
    if !span.sources.contains(&ev.source) {
        span.sources.push(ev.source);
    }
    if span.trace_id.is_none() {
        span.trace_id = ev.trace_id.clone();
    }
    if span.span_id.is_none() {
        span.span_id = ev.span_id.clone();
    }
    if span.parent_span_id.is_none() {
        span.parent_span_id = ev.parent_span_id.clone();
    }
    if span.parent_session_id.is_none() {
        span.parent_session_id = ev.parent_session_id.clone();
    }
    if ev.model.is_some() && (span.model.is_none() || ev.source == TelemetrySourceKind::Otlp) {
        span.model = ev.model.clone();
    }
    if ev.detail_redacted.is_some() && span.detail.is_none() {
        span.detail = ev.detail_redacted.clone();
    }
    if ev.mcp_server.is_some() && span.mcp_server.is_none() {
        span.mcp_server = ev.mcp_server.clone();
        span.kind = WaterfallSpanKind::Mcp;
    }
    if let Some(p) = &ev.target_path {
        if span.target_path.is_none() {
            span.target_path = Some(canonical_file_in_root(p, &ev.workspace_path));
        }
    }
    if ev.command_summary.is_some() && span.command_summary.is_none() {
        span.command_summary = ev.command_summary.clone();
    }
    if ev.worktree_path.is_some() && span.worktree_path.is_none() {
        span.worktree_path = ev.worktree_path.clone();
    }
    if ev.batch_id.is_some() && span.batch_id.is_none() {
        span.batch_id = ev.batch_id.clone();
    }
    if ev.start_ms > 0 && ev.start_ms < span.start_ms {
        span.start_ms = ev.start_ms;
    }
    if let Some(end) = ev.end_ms {
        span.end_ms = Some(span.end_ms.map_or(end, |prev| prev.max(end)));
    }
    if let Some(tok) = ev.tokens {
        span.tokens = Some(merge_tokens(span.tokens.unwrap_or_default(), tok));
    }
    if let Some(cost) = ev.cost_usd {
        if cost > 0.0 {
            span.cost_usd = Some(span.cost_usd.map_or(cost, |c| c.max(cost)));
        }
    }
    // Terminal states override open states.
    if !is_terminal_state(span.semantic_state) || is_terminal_state(ev.semantic_state) {
        span.semantic_state = ev.semantic_state;
    }
}

fn is_terminal_state(state: SemanticState) -> bool {
    matches!(
        state,
        SemanticState::Completed
            | SemanticState::Failed
            | SemanticState::PermissionDenied
            | SemanticState::TurnFailed
    )
}

fn merge_tokens(a: TokenCounts, b: TokenCounts) -> TokenCounts {
    TokenCounts {
        input_tokens: a.input_tokens.max(b.input_tokens),
        output_tokens: a.output_tokens.max(b.output_tokens),
        cache_read_tokens: a.cache_read_tokens.max(b.cache_read_tokens),
        cache_write_tokens: a.cache_write_tokens.max(b.cache_write_tokens),
        reasoning_tokens: a.reasoning_tokens.max(b.reasoning_tokens),
    }
}

/// Normalize `mcp__fs__Read-File`, `Read`, and `read_file` to comparable lowercase alphanumeric keys.
pub fn normalize_tool_name(raw: &str) -> String {
    raw.rsplit("__")
        .next()
        .unwrap_or(raw)
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

#[cfg(test)]
#[path = "correlator_tests.rs"]
mod tests;
