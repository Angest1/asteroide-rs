//! Lightweight compact snapshot builder for the PiP Mini-HUD.
//! Reads directly from the shared `RadarService` and `FeedService` without spawning any new
//! watchers or duplicating buffers.

use asteroide_domain::feed::{clip, ChatFeedEvent, ChatRole};
use asteroide_domain::radar::{AgentPhase, ProviderKind, RadarSession, RadarSnapshot};
use asteroide_radar::feed::{FeedQuery, FeedService};
use asteroide_radar::RadarService;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;

const MAX_FEED_ENTRIES: usize = 4;
const MAX_SUMMARY_BYTES: usize = 160;
const MAX_ACTION_BYTES: usize = 120;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipFeaturedAgent {
    pub session_id: String,
    pub provider: ProviderKind,
    pub provider_label: String,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub phase: AgentPhase,
    /// Stable semantic phase code for frontend i18n (`D-035`).
    pub phase_label: &'static str,
    pub status_tone: &'static str,
    pub waiting_human: bool,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    pub active: bool,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipFeedEntry {
    pub id: String,
    pub provider: ProviderKind,
    pub provider_label: String,
    pub project: String,
    pub role: ChatRole,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipSnapshot {
    pub generated_at_ms: i64,
    pub active_count: usize,
    pub total_live_count: usize,
    pub collision_count: usize,
    pub waiting_human_count: usize,
    /// Aggregate semantic state: `"waiting_human"`, `"error"`, `"working"`, `"waiting"`, or `"idle"`.
    pub overall_status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub featured_agent: Option<PipFeaturedAgent>,
    pub recent_feed: Vec<PipFeedEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub radar_snapshot: Option<RadarSnapshot>,
}

pub fn build_pip_snapshot(radar: &Arc<RadarService>, feed: &Arc<FeedService>) -> PipSnapshot {
    let radar_snap = radar.get_snapshot("live", true, None, None).ok();
    let feed_snap = feed.snapshot(&FeedQuery {
        limit: 16,
        ..Default::default()
    });

    let (
        generated_at_ms,
        active_count,
        total_live_count,
        collision_count,
        waiting_human_count,
        overall_status,
        featured_agent,
    ) = match radar_snap.as_ref() {
        Some(snap) => {
            let active_sessions: Vec<&RadarSession> =
                snap.sessions.iter().filter(|s| s.active).collect();
            let waiting_human_count = snap.stats.waiting_human_sessions;
            let status = compute_overall_status(&active_sessions, snap.stats.collision_count);
            let featured = select_featured_agent(snap);
            (
                snap.generated_at_ms,
                active_sessions.len(),
                snap.sessions.len(),
                snap.stats.collision_count,
                waiting_human_count,
                status,
                featured,
            )
        }
        None => (0, 0, 0, 0, 0, "idle", None),
    };

    let session_projects: HashMap<&str, String> = feed_snap
        .sessions
        .iter()
        .map(|s| (s.id.as_str(), project_basename(&s.workspace)))
        .collect();

    let mut recent_feed: Vec<PipFeedEntry> = feed_snap
        .events
        .iter()
        .rev()
        .filter_map(|ev| format_feed_entry(ev, &session_projects))
        .take(MAX_FEED_ENTRIES)
        .collect();
    recent_feed.reverse();

    PipSnapshot {
        generated_at_ms,
        active_count,
        total_live_count,
        collision_count,
        waiting_human_count,
        overall_status,
        featured_agent,
        recent_feed,
        radar_snapshot: radar_snap,
    }
}

fn compute_overall_status(active: &[&RadarSession], collisions: usize) -> &'static str {
    if active
        .iter()
        .any(|s| s.hub.waiting_human || matches!(s.current_phase, AgentPhase::WaitingHuman))
    {
        return "waiting_human";
    }
    if collisions > 0
        || active
            .iter()
            .any(|s| matches!(s.current_phase, AgentPhase::Error))
    {
        return "error";
    }
    if active.iter().any(|s| is_working_phase(s.current_phase)) {
        return "working";
    }
    if !active.is_empty() {
        return "waiting";
    }
    "idle"
}

fn is_working_phase(phase: AgentPhase) -> bool {
    matches!(
        phase,
        AgentPhase::Thinking
            | AgentPhase::Exploring
            | AgentPhase::Planning
            | AgentPhase::Editing
            | AgentPhase::RunningCommand
            | AgentPhase::Reviewing
    )
}

fn phase_priority(phase: AgentPhase) -> u8 {
    match phase {
        AgentPhase::WaitingHuman => 6,
        AgentPhase::Error => 5,
        AgentPhase::RunningCommand | AgentPhase::Editing => 4,
        AgentPhase::Thinking
        | AgentPhase::Exploring
        | AgentPhase::Planning
        | AgentPhase::Reviewing => 3,
        AgentPhase::WaitingInput => 2,
        AgentPhase::Idle => 1,
    }
}

/// Stable semantic phase code (`D-035`); localized by the frontend via `i18n.js`.
pub fn phase_code(phase: AgentPhase) -> &'static str {
    phase.as_str()
}

fn phase_tone(phase: AgentPhase) -> &'static str {
    match phase {
        AgentPhase::WaitingHuman => "waiting_human",
        AgentPhase::Error => "error",
        AgentPhase::WaitingInput => "waiting",
        AgentPhase::Idle => "idle",
        _ => "working",
    }
}

fn select_featured_agent(snap: &RadarSnapshot) -> Option<PipFeaturedAgent> {
    let best = snap.sessions.iter().max_by(|a, b| {
        a.active
            .cmp(&b.active)
            .then_with(|| phase_priority(a.current_phase).cmp(&phase_priority(b.current_phase)))
            .then_with(|| a.last_activity_ms.cmp(&b.last_activity_ms))
    })?;

    let fallback_action = snap
        .recent_events
        .iter()
        .rev()
        .find(|ev| ev.session_id == best.id)
        .and_then(|ev| {
            ev.command_summary
                .as_deref()
                .or(ev.target_path.as_deref().map(path_leaf))
                .or(ev.tool_name.as_deref())
        });

    let current_action = best
        .current_action
        .as_deref()
        .or(fallback_action)
        .map(|raw| collapse_and_clip(raw, MAX_ACTION_BYTES))
        .filter(|s| !s.is_empty());

    let project = project_basename(&best.workspace_path);
    let title = if best.title.trim().is_empty() {
        project.clone()
    } else {
        collapse_and_clip(&best.title, MAX_ACTION_BYTES)
    };

    Some(PipFeaturedAgent {
        session_id: best.id.clone(),
        provider: best.provider,
        provider_label: best.provider.display_name().to_string(),
        project,
        model: best.model.clone(),
        phase: best.current_phase,
        phase_label: phase_code(best.current_phase),
        status_tone: phase_tone(best.current_phase),
        waiting_human: best.hub.waiting_human
            || matches!(best.current_phase, AgentPhase::WaitingHuman),
        title,
        current_action,
        active: best.active,
        last_activity_ms: best.last_activity_ms,
    })
}

fn format_feed_entry(
    ev: &ChatFeedEvent,
    session_projects: &HashMap<&str, String>,
) -> Option<PipFeedEntry> {
    let (summary, status) = if ev.role == ChatRole::ToolEvent {
        let tool = ev.tool()?;
        let label = tool
            .command
            .as_deref()
            .or(tool.target.as_deref().map(path_leaf))
            .unwrap_or(tool.name.as_str());
        let text = collapse_and_clip(label, MAX_SUMMARY_BYTES);
        if text.is_empty() {
            return None;
        }
        (text, Some(tool.status.clone()))
    } else {
        let text = collapse_and_clip(&ev.content, MAX_SUMMARY_BYTES);
        if text.is_empty() {
            return None;
        }
        (text, None)
    };

    let project = session_projects
        .get(ev.session_id.as_str())
        .cloned()
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| project_basename(&ev.workspace));

    Some(PipFeedEntry {
        id: ev.id.clone(),
        provider: ev.provider,
        provider_label: ev.provider.display_name().to_string(),
        project,
        role: ev.role,
        summary,
        status,
        timestamp_ms: ev.timestamp,
    })
}

fn project_basename(path: &str) -> String {
    path_leaf(path).to_string()
}

fn path_leaf(path: &str) -> &str {
    path.trim()
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
}

fn collapse_and_clip(raw: &str, max_bytes: usize) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() <= max_bytes {
        return collapsed;
    }
    let clipped = clip(&collapsed, max_bytes.saturating_sub(3)).trim_end();
    format!("{clipped}…")
}

#[cfg(test)]
mod tests {
    use super::*;
    use asteroide_domain::radar::RadarStats;

    fn sample_session(id: &str, phase: AgentPhase, active: bool, last_ms: i64) -> RadarSession {
        RadarSession {
            id: id.into(),
            provider: ProviderKind::Claude,
            workspace_path: r"E:\Proyectos\asteroide-rs".into(),
            title: "Implementar modo PiP".into(),
            model: None,
            current_phase: phase,
            active,
            active_tool: None,
            started_at_ms: last_ms - 1000,
            last_activity_ms: last_ms,
            total_events: 4,
            parent_session_id: None,
            origin: None,
            pid: None,
            process_alive: Some(true),
            current_action: Some("cargo test --workspace".into()),
            usage: None,
            hub: Default::default(),
        }
    }

    #[test]
    fn overall_status_prioritizes_error_then_working_then_waiting_then_idle() {
        let idle = sample_session("s1", AgentPhase::WaitingInput, true, 100);
        let working = sample_session("s2", AgentPhase::Editing, true, 200);
        let errored = sample_session("s3", AgentPhase::Error, true, 150);

        assert_eq!(compute_overall_status(&[], 0), "idle");
        assert_eq!(compute_overall_status(&[&idle], 0), "waiting");
        assert_eq!(compute_overall_status(&[&idle, &working], 0), "working");
        assert_eq!(compute_overall_status(&[&working, &errored], 0), "error");
        assert_eq!(compute_overall_status(&[&working], 1), "error");
    }

    #[test]
    fn featured_agent_prefers_active_higher_priority_session() {
        let snap = RadarSnapshot {
            generated_at_ms: 500,
            window_label: "live".into(),
            live_only: true,
            stats: RadarStats::default(),
            nodes: Vec::new(),
            edges: Vec::new(),
            sessions: vec![
                sample_session("old-idle", AgentPhase::Idle, false, 900),
                sample_session("waiting", AgentPhase::WaitingInput, true, 400),
                sample_session("editing", AgentPhase::Editing, true, 300),
            ],
            collisions: Vec::new(),
            sources: Vec::new(),
            recent_events: Vec::new(),
            total_events_in_window: 0,
            truncated_nodes: 0,
            spans: Vec::new(),
            worktrees: Vec::new(),
        };
        let featured = select_featured_agent(&snap).expect("featured");
        assert_eq!(featured.session_id, "editing");
        assert_eq!(featured.project, "asteroide-rs");
        assert_eq!(featured.phase_label, "editing");
        assert_eq!(featured.status_tone, "working");
    }

    #[test]
    fn collapse_and_clip_preserves_utf8_boundaries() {
        let text = "Línea   con\nespacios  y   acentos: árbol, canción, programación";
        let clipped = collapse_and_clip(text, 28);
        assert!(clipped.ends_with('…'));
        assert!(clipped.len() <= 28);
        assert!(!clipped.contains("  "));
        assert!(!clipped.contains('\n'));
    }
}
