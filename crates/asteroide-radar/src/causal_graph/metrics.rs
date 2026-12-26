//! KPI, execution health, cache hit rate, cost breakdown, and fallback Waterfall span synthesis
//! for `causal_graph` (`ADR-0009`).

use asteroide_domain::radar::{
    AgentPhase, FileAction, RadarSession, RadarStats, TelemetryEvent, TelemetryEventKind,
};
use asteroide_domain::telemetry_hub::{
    SemanticState, TelemetrySourceKind, WaterfallSpan, WaterfallSpanKind,
};
use std::collections::{BTreeMap, HashSet};

use crate::telemetry_hub::HubKpiSnapshot;

pub fn compute_enriched_stats(
    now_ms: i64,
    window_ms: i64,
    sessions: &[RadarSession],
    events: &[TelemetryEvent],
    collision_count: usize,
    hub_kpi: &HubKpiSnapshot,
) -> RadarStats {
    let mut files_read = 0u64;
    let mut files_edited = 0u64;
    let mut files_written = 0u64;
    let mut files_deleted = 0u64;
    let mut commands_run = 0u64;
    let mut phase_counts: BTreeMap<String, u64> = BTreeMap::new();
    let mut provider_counts: BTreeMap<String, u64> = BTreeMap::new();

    const BUCKETS: usize = 24;
    let mut activity_buckets = vec![0u32; BUCKETS];
    let span = window_ms.max(60_000);
    let start_ms = now_ms - span;
    let mut last_min_events = 0u64;
    let mut ev_tool_calls = 0u64;
    let mut ev_tool_failures = 0u64;

    for ev in events {
        *phase_counts
            .entry(ev.phase.as_str().to_string())
            .or_insert(0) += 1;
        *provider_counts
            .entry(ev.provider.as_str().to_string())
            .or_insert(0) += 1;

        if let Some(action) = ev.file_action {
            match action {
                FileAction::Read | FileAction::Search => files_read += 1,
                FileAction::Edit => files_edited += 1,
                FileAction::Write => files_written += 1,
                FileAction::Delete => files_deleted += 1,
            }
        }
        if ev.kind == TelemetryEventKind::CommandExec || ev.command_summary.is_some() {
            commands_run += 1;
        }
        if matches!(
            ev.kind,
            TelemetryEventKind::ToolCall
                | TelemetryEventKind::FileTouch
                | TelemetryEventKind::CommandExec
        ) {
            ev_tool_calls += 1;
            if ev
                .status
                .as_deref()
                .is_some_and(|s| s == "error" || s == "failed")
            {
                ev_tool_failures += 1;
            }
        }
        if now_ms - ev.timestamp_ms <= 60_000 {
            last_min_events += 1;
        }
        if ev.timestamp_ms >= start_ms && ev.timestamp_ms <= now_ms {
            let ratio = (ev.timestamp_ms - start_ms) as f64 / span as f64;
            let idx = ((ratio * BUCKETS as f64) as usize).min(BUCKETS - 1);
            activity_buckets[idx] = activity_buckets[idx].saturating_add(1);
        }
    }

    let active_sessions = sessions.iter().filter(|s| s.active).count();
    let events_per_minute = if last_min_events > 0 {
        last_min_events as f32
    } else if !events.is_empty() {
        let mins = (span as f32 / 60_000.0).max(1.0);
        ((events.len() as f32 / mins) * 10.0).round() / 10.0
    } else {
        0.0
    };

    // Combine persisted session usage with live Hub token metrics for Cache Hit Rate.
    let mut cache_read = hub_kpi.cache_read_tokens;
    let mut prompt_input = hub_kpi.prompt_input_tokens;
    for s in sessions {
        if let Some(u) = &s.usage {
            cache_read = cache_read.max(u.tokens.cache_read_tokens);
            prompt_input = prompt_input.max(u.tokens.context());
        }
    }
    // If multiple sessions carry usage, sum session usages when larger than live hub sum.
    let sum_sess_cache: u64 = sessions
        .iter()
        .filter_map(|s| s.usage.as_ref())
        .map(|u| u.tokens.cache_read_tokens)
        .sum();
    let sum_sess_prompt: u64 = sessions
        .iter()
        .filter_map(|s| s.usage.as_ref())
        .map(|u| u.tokens.context())
        .sum();
    if sum_sess_prompt > prompt_input {
        prompt_input = sum_sess_prompt;
        cache_read = sum_sess_cache;
    }

    let cache_hit_rate_pct = compute_cache_hit_rate(cache_read, prompt_input);

    let waiting_human_sessions = sessions
        .iter()
        .filter(|s| s.hub.waiting_human || s.current_phase == AgentPhase::WaitingHuman)
        .count()
        .max(hub_kpi.waiting_human_sessions);
    let session_wait_ms: u64 = sessions.iter().map(|s| s.hub.waiting_human_total_ms).sum();
    let waiting_human_total_ms = hub_kpi.waiting_human_total_ms.max(session_wait_ms);

    let tool_calls_total = hub_kpi.tool_calls_total.max(ev_tool_calls);
    let tool_failures_total = hub_kpi.tool_failures_total.max(ev_tool_failures);
    let tool_failure_rate_pct = if tool_calls_total > 0 {
        ((tool_failures_total as f64 / tool_calls_total as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    RadarStats {
        active_sessions,
        total_sessions: sessions.len(),
        events_per_minute,
        files_read,
        files_edited,
        files_written,
        files_deleted,
        commands_run,
        collision_count,
        phase_counts,
        provider_counts,
        activity_buckets,
        waiting_human_sessions,
        waiting_human_total_ms,
        cache_hit_rate_pct,
        cache_read_tokens_window: cache_read,
        prompt_input_tokens_window: prompt_input,
        total_cost_usd: hub_kpi.total_cost_usd,
        root_cost_usd: hub_kpi.root_cost_usd,
        subagent_cost_usd: hub_kpi.subagent_cost_usd,
        tool_calls_total,
        tool_failures_total,
        tool_failure_rate_pct,
        permission_denials: hub_kpi.permission_denials,
        compactions: hub_kpi.compactions,
    }
}

/// Pure helper: cache read percentage over total prompt input (`cache_read / prompt_input * 100`).
pub fn compute_cache_hit_rate(
    cache_read_tokens: u64,
    total_prompt_input_tokens: u64,
) -> Option<f64> {
    if total_prompt_input_tokens == 0 {
        return None;
    }
    let pct = (cache_read_tokens.min(total_prompt_input_tokens) as f64
        / total_prompt_input_tokens as f64)
        * 100.0;
    Some((pct * 10.0).round() / 10.0)
}

/// Merge Hub OTLP/hook spans with synthesized transcript spans so Waterfall Cronología always has data.
pub fn merge_waterfall_spans(
    mut hub_spans: Vec<WaterfallSpan>,
    events: &[TelemetryEvent],
    sessions: &[RadarSession],
    limit: usize,
) -> Vec<WaterfallSpan> {
    let existing_calls: HashSet<String> = hub_spans
        .iter()
        .filter_map(|s| s.span_id.clone().or_else(|| Some(s.id.clone())))
        .collect();
    let parent_by_session: BTreeMap<&str, Option<&str>> = sessions
        .iter()
        .map(|s| (s.id.as_str(), s.parent_session_id.as_deref()))
        .collect();

    for (idx, ev) in events.iter().take(240).enumerate() {
        if ev.kind == TelemetryEventKind::PhaseChanged {
            continue;
        }
        let call_key = ev
            .call_id
            .as_deref()
            .map(|c| format!("call:{}:{c}", ev.session_id))
            .unwrap_or_else(|| format!("ev:{}:{}:{idx}", ev.session_id, ev.timestamp_ms));
        if existing_calls.contains(&call_key)
            || ev
                .call_id
                .as_deref()
                .is_some_and(|c| existing_calls.contains(c))
        {
            continue;
        }
        let kind = match ev.phase {
            AgentPhase::WaitingHuman | AgentPhase::WaitingInput => WaterfallSpanKind::WaitingHuman,
            _ if ev.kind == TelemetryEventKind::SubagentSpawn => WaterfallSpanKind::Subagent,
            _ if ev
                .tool_name
                .as_deref()
                .is_some_and(|t| t.starts_with("mcp__")) =>
            {
                WaterfallSpanKind::Mcp
            }
            _ if ev.command_summary.is_some()
                || ev.target_path.is_some()
                || ev.tool_name.is_some() =>
            {
                WaterfallSpanKind::Tool
            }
            _ => WaterfallSpanKind::Model,
        };
        let state = match ev.status.as_deref() {
            Some("waiting_human") => SemanticState::WaitingHuman,
            Some("error" | "failed") => SemanticState::Failed,
            Some("background") => SemanticState::Background,
            Some("running") if ev.ended_at_ms.is_none() => SemanticState::Running,
            _ if ev.phase == AgentPhase::WaitingHuman => SemanticState::WaitingHuman,
            _ if ev.phase == AgentPhase::Error => SemanticState::Failed,
            _ => SemanticState::Completed,
        };
        let name = ev
            .tool_name
            .clone()
            .or_else(|| ev.command_summary.clone())
            .or_else(|| ev.target_path.clone())
            .unwrap_or_else(|| ev.kind.as_str().to_string());

        hub_spans.push(WaterfallSpan {
            id: call_key,
            trace_id: None,
            span_id: ev.call_id.clone(),
            parent_span_id: None,
            session_id: ev.session_id.clone(),
            parent_session_id: ev.parent_session_id.clone().or_else(|| {
                parent_by_session
                    .get(ev.session_id.as_str())
                    .and_then(|p| p.map(str::to_string))
            }),
            provider: ev.provider,
            kind,
            name,
            detail: ev.detail_redacted.clone(),
            model: ev.model.clone(),
            semantic_state: state,
            start_ms: ev.timestamp_ms,
            end_ms: ev.ended_at_ms,
            tokens: None,
            cost_usd: None,
            mcp_server: None,
            target_path: ev.target_path.clone(),
            command_summary: ev.command_summary.clone(),
            worktree_path: None,
            batch_id: None,
            sources: vec![TelemetrySourceKind::Transcript],
        });
    }

    hub_spans.sort_by_key(|s| (s.start_ms, s.id.clone()));
    if hub_spans.len() > limit {
        let drop_n = hub_spans.len() - limit;
        hub_spans.drain(..drop_n);
    }
    hub_spans
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_cache_hit_rate_accurately_and_handles_zero_prompt() {
        assert_eq!(compute_cache_hit_rate(0, 0), None);
        assert_eq!(compute_cache_hit_rate(750, 1000), Some(75.0));
        assert_eq!(compute_cache_hit_rate(2, 3), Some(66.7));
        assert_eq!(compute_cache_hit_rate(1500, 1000), Some(100.0));
    }
}
