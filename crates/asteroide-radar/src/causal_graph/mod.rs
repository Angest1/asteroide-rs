//! 6-level Causal Graph builder with intelligent level collapsing (`ADR-0009`).
//!
//! Hierarchy (levels collapse automatically when not applicable):
//! 0. Project / Repository (canonical Windows/WSL2 root)
//! 1. Worktree / Isolated environment (`WorktreeCreate`/`WorktreeRemove`)
//! 2. Root Session / Agent (live model badge + `waiting_human` state)
//! 3. Subagents & Teammates (`Delegates` edges from parent session/span)
//! 4. Tasks & Parallel Batches (`PostToolBatch`, `TaskCreated`)
//! 5. Resources & MCP Servers (files, commands, `InstructionsLoaded` rules, browser, MCP servers)

mod hierarchy;
pub mod metrics;
mod resources;

use asteroide_domain::radar::{
    AgentPhase, FileCollision, GraphEdge, GraphNode, GraphNodeKind, ProviderKind,
    ProviderSourceStatus, RadarSession, RadarSnapshot, TelemetryEvent,
};
use asteroide_domain::telemetry_hub::{SemanticState, WorktreeInfo};
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::graph::{is_session_live, LIVE_ACTIVE_WINDOW_MS};
use crate::parsers::now_ms;
use crate::telemetry_hub::path_norm::{canonical_file_in_root, canonical_path_key};
use crate::telemetry_hub::TelemetryHub;
use hierarchy::build_session_hierarchy;
use metrics::{compute_enriched_stats, merge_waterfall_spans};
use resources::build_resource_layer;

type CollisionBucket = (HashSet<String>, HashSet<ProviderKind>, i64);

/// Build an enriched 6-level causal graph snapshot combining DB sessions/events with the live Hub.
#[allow(clippy::too_many_arguments)]
pub fn build_causal_snapshot(
    window_label: &str,
    window_ms: i64,
    live_only: bool,
    sessions: &[RadarSession],
    events: &[TelemetryEvent],
    sources: Vec<ProviderSourceStatus>,
    provider_filter: Option<ProviderKind>,
    workspace_filter: Option<&str>,
    collision_window_secs: u64,
    max_nodes: usize,
    hub: Option<&TelemetryHub>,
) -> RadarSnapshot {
    let now = now_ms();
    let ws_filter_lower = workspace_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut running_by_session: HashMap<&str, &TelemetryEvent> = HashMap::new();
    for ev in events.iter().filter(|e| e.is_running()) {
        let known = running_by_session.entry(&ev.session_id).or_insert(ev);
        if known.is_background() && !ev.is_background() {
            *known = ev;
        }
    }

    let evaluated: Vec<(bool, RadarSession)> = sessions
        .iter()
        .filter(|s| provider_filter.map(|p| s.provider == p).unwrap_or(true))
        .filter(|s| {
            ws_filter_lower
                .as_ref()
                .map(|w| canonical_path_key(&s.workspace_path).contains(w))
                .unwrap_or(true)
        })
        .cloned()
        .map(|mut s| {
            if let Some(h) = hub {
                if let Some(meta) = h.session_meta(&s.id, now) {
                    s.hub = meta;
                }
                if let Some(m) = h.session_model(&s.id) {
                    s.model = Some(m);
                }
            }
            let running = running_by_session.get(s.id.as_str());
            let waiting_human = s.hub.waiting_human || s.current_phase == AgentPhase::WaitingHuman;
            let live = waiting_human || is_session_live(&s, running.is_some(), now);
            s.active = waiting_human || (live && !matches!(s.current_phase, AgentPhase::Idle));
            if waiting_human {
                s.current_phase = AgentPhase::WaitingHuman;
                s.hub.waiting_human = true;
                s.hub.semantic_state = Some(SemanticState::WaitingHuman);
            } else if s.active {
                s.current_action = running.and_then(|ev| describe_action(ev));
                if let Some(ev) = running.filter(|ev| !ev.is_background()) {
                    s.current_phase = ev.phase;
                }
            } else {
                s.active_tool = None;
                if !matches!(s.current_phase, AgentPhase::Error) {
                    s.current_phase = AgentPhase::Idle;
                }
            }
            (live, s)
        })
        .collect();

    // Keep parent sessions visible while a delegated subagent is active.
    let mut shown: HashSet<String> = evaluated
        .iter()
        .filter(|(live, _)| *live)
        .map(|(_, s)| s.id.clone())
        .collect();
    let parents: HashMap<String, String> = evaluated
        .iter()
        .filter_map(|(_, s)| Some((s.id.clone(), s.parent_session_id.clone()?)))
        .collect();
    let waiting_for_child: HashSet<String> = evaluated
        .iter()
        .filter(|(_, s)| s.active)
        .filter_map(|(_, s)| {
            let mut last = None;
            let mut cur = s.id.clone();
            for _ in 0..8 {
                let Some(parent) = parents.get(&cur) else {
                    break;
                };
                shown.insert(parent.clone());
                last.get_or_insert_with(|| parent.clone());
                cur = parent.clone();
            }
            last
        })
        .collect();

    let filtered_sessions: Vec<RadarSession> = evaluated
        .into_iter()
        .filter(|(_, s)| !live_only || shown.contains(&s.id))
        .map(|(_, mut s)| {
            if !s.active && waiting_for_child.contains(&s.id) {
                s.active = true;
                s.current_phase = AgentPhase::Planning;
                s.hub.semantic_state = Some(SemanticState::Running);
            }
            s
        })
        .collect();

    let session_ids_allowed: HashSet<&str> =
        filtered_sessions.iter().map(|s| s.id.as_str()).collect();
    let session_worktree_map: HashMap<&str, String> = filtered_sessions
        .iter()
        .map(|s| {
            let root = s
                .hub
                .worktree_path
                .as_deref()
                .filter(|p| !p.is_empty())
                .unwrap_or(&s.workspace_path);
            (s.id.as_str(), canonical_path_key(root))
        })
        .collect();

    let filtered_events: Vec<TelemetryEvent> = events
        .iter()
        .filter(|e| session_ids_allowed.contains(e.session_id.as_str()))
        .cloned()
        .collect();

    // Real collision detection: distinct sessions mutating the SAME canonical file inside the SAME worktree.
    let (collisions, collided_files) = detect_same_worktree_collisions(
        &filtered_events,
        &session_worktree_map,
        now - (collision_window_secs as i64) * 1000,
    );

    let active_worktrees: Vec<WorktreeInfo> = hub
        .map(|h| h.worktrees(live_only))
        .unwrap_or_default()
        .into_iter()
        .filter(|w| session_ids_allowed.contains(w.session_id.as_str()) || !live_only)
        .collect();

    let mut nodes: HashMap<String, GraphNode> = HashMap::new();
    let mut edges: HashMap<String, GraphEdge> = HashMap::new();
    let live_sessions: HashSet<&str> = filtered_sessions
        .iter()
        .filter(|s| s.active)
        .map(|s| s.id.as_str())
        .collect();

    // Levels 0, 1, 2, 3: Workspace -> [Worktree] -> Root Session -> [Subagents]
    build_session_hierarchy(
        &filtered_sessions,
        &active_worktrees,
        &session_ids_allowed,
        now,
        window_ms,
        &mut nodes,
        &mut edges,
    );

    // Levels 4 & 5: Tasks/Batches + Files, Commands, MCP Servers, Context Rules, Browser
    build_resource_layer(
        &filtered_sessions,
        &filtered_events,
        &live_sessions,
        &collided_files,
        &session_worktree_map,
        live_only,
        now,
        window_ms,
        hub,
        &mut nodes,
        &mut edges,
    );

    // Bounded projection prioritizing higher hierarchy levels and critical nodes (`waiting_human`, collisions).
    let mut node_list: Vec<GraphNode> = nodes.into_values().collect();
    node_list.sort_by(|a, b| {
        node_priority(a)
            .cmp(&node_priority(b))
            .then_with(|| b.meta.waiting_human.cmp(&a.meta.waiting_human))
            .then_with(|| b.active.cmp(&a.active))
            .then_with(|| b.last_activity_ms.cmp(&a.last_activity_ms))
    });
    let truncated_nodes = node_list.len().saturating_sub(max_nodes);
    node_list.truncate(max_nodes);
    let kept_ids: HashSet<&str> = node_list.iter().map(|n| n.id.as_str()).collect();
    let edge_list: Vec<GraphEdge> = edges
        .into_values()
        .filter(|e| kept_ids.contains(e.source.as_str()) && kept_ids.contains(e.target.as_str()))
        .collect();

    let hub_kpi = hub
        .map(|h| h.kpi_snapshot(Some(&session_ids_allowed), now))
        .unwrap_or_default();
    let total_events_in_window = filtered_events.len() as u64;
    let stats = compute_enriched_stats(
        now,
        window_ms,
        &filtered_sessions,
        &filtered_events,
        collisions.len(),
        &hub_kpi,
    );

    let since_ms = now
        - if live_only {
            window_ms.min(LIVE_ACTIVE_WINDOW_MS)
        } else {
            window_ms
        };
    let hub_spans = hub
        .map(|h| h.spans_since(since_ms, provider_filter, Some(&session_ids_allowed), 300))
        .unwrap_or_default();
    let spans = merge_waterfall_spans(hub_spans, &filtered_events, &filtered_sessions, 300);
    let recent_events = filtered_events.into_iter().take(200).collect();

    RadarSnapshot {
        generated_at_ms: now,
        window_label: window_label.to_string(),
        live_only,
        stats,
        nodes: node_list,
        edges: edge_list,
        sessions: filtered_sessions,
        collisions,
        sources,
        recent_events,
        total_events_in_window,
        truncated_nodes,
        spans,
        worktrees: active_worktrees,
    }
}

fn detect_same_worktree_collisions(
    events: &[TelemetryEvent],
    session_worktree: &HashMap<&str, String>,
    cutoff_ms: i64,
) -> (Vec<FileCollision>, HashSet<String>) {
    // Key: (canonical_worktree, canonical_file_path)
    let mut mutators: BTreeMap<(String, String), CollisionBucket> = BTreeMap::new();
    for ev in events {
        if ev.timestamp_ms < cutoff_ms {
            continue;
        }
        let (Some(path), Some(action)) = (&ev.target_path, ev.file_action) else {
            continue;
        };
        if !action.is_mutating() {
            continue;
        }
        let wt_key = session_worktree
            .get(ev.session_id.as_str())
            .cloned()
            .unwrap_or_else(|| canonical_path_key(&ev.workspace_path));
        let file_key = canonical_file_in_root(path, &wt_key);
        let entry = mutators
            .entry((wt_key, file_key))
            .or_insert_with(|| (HashSet::new(), HashSet::new(), ev.timestamp_ms));
        entry.0.insert(ev.session_id.clone());
        entry.1.insert(ev.provider);
        entry.2 = entry.2.max(ev.timestamp_ms);
    }

    let mut collisions = Vec::new();
    let mut collided_files = HashSet::new();
    for ((_wt, file_path), (sids, provs, last_ms)) in mutators {
        if sids.len() >= 2 {
            collided_files.insert(file_path.clone());
            let mut session_ids: Vec<String> = sids.into_iter().collect();
            session_ids.sort();
            let mut providers: Vec<ProviderKind> = provs.into_iter().collect();
            providers.sort();
            collisions.push(FileCollision {
                file_path,
                session_ids,
                providers,
                last_touch_ms: last_ms,
            });
        }
    }
    (collisions, collided_files)
}

fn node_priority(n: &GraphNode) -> u8 {
    match n.kind {
        GraphNodeKind::Workspace => 0,
        GraphNodeKind::Worktree => 1,
        GraphNodeKind::Session => 2,
        GraphNodeKind::Subagent => 3,
        GraphNodeKind::TaskBatch => 4,
        GraphNodeKind::File if n.collision => 5,
        GraphNodeKind::McpServer => 6,
        GraphNodeKind::File => 7,
        GraphNodeKind::Command | GraphNodeKind::ContextRule | GraphNodeKind::Browser => 8,
    }
}

fn describe_action(ev: &TelemetryEvent) -> Option<String> {
    ev.command_summary
        .as_ref()
        .map(|cmd| ev.detail_redacted.as_ref().unwrap_or(cmd).clone())
        .or_else(|| ev.target_path.clone())
        .or_else(|| ev.tool_name.clone())
}
