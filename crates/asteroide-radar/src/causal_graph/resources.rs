//! Level 4 (Tasks/Batches) and Level 5 (Files, Commands, MCP Servers, Context Rules, Browser)
//! projection for `causal_graph` (`ADR-0009`).

use asteroide_domain::radar::{
    AgentPhase, FileAction, GraphEdge, GraphEdgeKind, GraphNode, GraphNodeKind, GraphNodeMeta,
    RadarSession, TelemetryEvent,
};
use asteroide_domain::telemetry_hub::SemanticState;
use std::collections::{HashMap, HashSet};

use crate::telemetry_hub::path_norm::{canonical_file_in_root, display_basename};
use crate::telemetry_hub::{ResourceNodeKind, TelemetryHub};

const COMMAND_LINGER_MS: i64 = 15_000;
const FILE_LINGER_MS: i64 = 45_000;

#[allow(clippy::too_many_arguments)]
pub(super) fn build_resource_layer(
    sessions: &[RadarSession],
    events: &[TelemetryEvent],
    live_sessions: &HashSet<&str>,
    collided_files: &HashSet<String>,
    session_worktree: &HashMap<&str, String>,
    live_only: bool,
    now: i64,
    window_ms: i64,
    hub: Option<&TelemetryHub>,
    nodes: &mut HashMap<String, GraphNode>,
    edges: &mut HashMap<String, GraphEdge>,
) {
    if let Some(h) = hub {
        add_hub_resources(sessions, h, live_only, now, window_ms, nodes, edges);
    }

    for ev in events {
        let sess_node_id = format!("sess:{}", ev.session_id);
        if !nodes.contains_key(&sess_node_id) {
            continue;
        }
        let heat = compute_heat(now, ev.timestamp_ms, window_ms);
        let in_live_session = live_sessions.contains(ev.session_id.as_str());
        let is_running = in_live_session && ev.is_running();
        let is_active = in_live_session && is_event_live(ev, now);
        if live_only && !is_active {
            continue;
        }
        let is_error = ev
            .status
            .as_deref()
            .is_some_and(|st| st == "error" || st == "failed" || st == "permission_denied");

        if let Some(target_path) = &ev.target_path {
            let root = session_worktree
                .get(ev.session_id.as_str())
                .map(String::as_str)
                .unwrap_or(&ev.workspace_path);
            let norm = canonical_file_in_root(target_path, root);
            let file_node_id = format!("file:{norm}");
            let label = {
                let b = display_basename(target_path);
                if b.is_empty() {
                    target_path.clone()
                } else {
                    b
                }
            };
            let is_collided = collided_files.contains(&norm);

            nodes
                .entry(file_node_id.clone())
                .and_modify(|n| {
                    n.active = n.active || is_active;
                    n.running = n.running || is_running;
                    n.heat = n.heat.max(heat);
                    n.collision = n.collision || is_collided;
                    n.last_activity_ms = n.last_activity_ms.max(ev.timestamp_ms);
                    n.event_count += 1;
                })
                .or_insert_with(|| GraphNode {
                    id: file_node_id.clone(),
                    kind: GraphNodeKind::File,
                    label,
                    subtitle: Some(shorten_display_path(target_path)),
                    provider: Some(ev.provider),
                    phase: None,
                    workspace_path: Some(ev.workspace_path.clone()),
                    full_path: Some(target_path.clone()),
                    detail: None,
                    active: is_active,
                    running: is_running,
                    heat,
                    collision: is_collided,
                    last_activity_ms: ev.timestamp_ms,
                    event_count: 1,
                    meta: GraphNodeMeta {
                        level: 5,
                        ..Default::default()
                    },
                });

            let edge_kind = if is_collided && ev.file_action.is_some_and(|a| a.is_mutating()) {
                GraphEdgeKind::Collision
            } else if is_error {
                GraphEdgeKind::ToolError
            } else {
                match ev.file_action.unwrap_or(FileAction::Read) {
                    FileAction::Read => GraphEdgeKind::Read,
                    FileAction::Edit => GraphEdgeKind::Edit,
                    FileAction::Write => GraphEdgeKind::Write,
                    FileAction::Delete => GraphEdgeKind::Delete,
                    FileAction::Search => GraphEdgeKind::Search,
                }
            };
            let edge_id = format!("{sess_node_id}->{file_node_id}::{edge_kind:?}");
            edges
                .entry(edge_id.clone())
                .and_modify(|e| {
                    e.weight = e.weight.saturating_add(1);
                    e.active = e.active || is_active;
                    e.last_activity_ms = e.last_activity_ms.max(ev.timestamp_ms);
                })
                .or_insert_with(|| GraphEdge {
                    id: edge_id,
                    source: sess_node_id.clone(),
                    target: file_node_id,
                    kind: edge_kind,
                    weight: 1,
                    active: is_active,
                    last_activity_ms: ev.timestamp_ms,
                });
        } else if let Some(cmd) = &ev.command_summary {
            let short_cmd: String = cmd.chars().take(48).collect();
            let cmd_node_id = format!("cmd:{}::{cmd}", ev.session_id);
            nodes
                .entry(cmd_node_id.clone())
                .and_modify(|n| {
                    n.active = n.active || is_active;
                    n.running = n.running || is_running;
                    n.heat = n.heat.max(heat);
                    n.last_activity_ms = n.last_activity_ms.max(ev.timestamp_ms);
                    n.event_count += 1;
                })
                .or_insert_with(|| GraphNode {
                    id: cmd_node_id.clone(),
                    kind: GraphNodeKind::Command,
                    label: short_cmd,
                    subtitle: ev.status.clone(),
                    provider: Some(ev.provider),
                    phase: Some(AgentPhase::RunningCommand),
                    workspace_path: Some(ev.workspace_path.clone()),
                    full_path: Some(cmd.clone()),
                    detail: ev.detail_redacted.clone(),
                    active: is_active,
                    running: is_running,
                    heat,
                    collision: false,
                    last_activity_ms: ev.timestamp_ms,
                    event_count: 1,
                    meta: GraphNodeMeta {
                        level: 5,
                        ..Default::default()
                    },
                });
            let edge_kind = if is_error {
                GraphEdgeKind::ToolError
            } else {
                GraphEdgeKind::Exec
            };
            let edge_id = format!("{sess_node_id}->{cmd_node_id}");
            edges
                .entry(edge_id.clone())
                .and_modify(|e| {
                    e.weight = e.weight.saturating_add(1);
                    e.active = e.active || is_active;
                    e.last_activity_ms = e.last_activity_ms.max(ev.timestamp_ms);
                })
                .or_insert_with(|| GraphEdge {
                    id: edge_id,
                    source: sess_node_id,
                    target: cmd_node_id,
                    kind: edge_kind,
                    weight: 1,
                    active: is_active,
                    last_activity_ms: ev.timestamp_ms,
                });
        }
    }
}

fn add_hub_resources(
    sessions: &[RadarSession],
    hub: &TelemetryHub,
    live_only: bool,
    now: i64,
    window_ms: i64,
    nodes: &mut HashMap<String, GraphNode>,
    edges: &mut HashMap<String, GraphEdge>,
) {
    for s in sessions {
        let sess_node_id = format!("sess:{}", s.id);
        if !nodes.contains_key(&sess_node_id) {
            continue;
        }
        for res in hub.session_resources(&s.id) {
            if live_only && !res.active && now - res.last_seen_ms > FILE_LINGER_MS {
                continue;
            }
            let heat = compute_heat(now, res.last_seen_ms, window_ms);
            let (node_id, kind, edge_kind, level) = match res.kind {
                ResourceNodeKind::TaskBatch => (
                    format!("batch:{}::{}", s.id, res.label),
                    GraphNodeKind::TaskBatch,
                    GraphEdgeKind::BatchOf,
                    4,
                ),
                ResourceNodeKind::McpServer => (
                    format!("mcp:{}", res.label.to_ascii_lowercase()),
                    GraphNodeKind::McpServer,
                    if res.errored {
                        GraphEdgeKind::ToolError
                    } else {
                        GraphEdgeKind::McpCall
                    },
                    5,
                ),
                ResourceNodeKind::ContextRule => (
                    format!("ctx:{}::{}", s.id, res.label),
                    GraphNodeKind::ContextRule,
                    GraphEdgeKind::ContextLoad,
                    5,
                ),
                ResourceNodeKind::Browser => (
                    format!("browser:{}::{}", s.id, res.label),
                    GraphNodeKind::Browser,
                    if res.errored {
                        GraphEdgeKind::ToolError
                    } else {
                        GraphEdgeKind::Exec
                    },
                    5,
                ),
            };
            nodes
                .entry(node_id.clone())
                .and_modify(|n| {
                    n.active = n.active || res.active;
                    n.running = n.running || res.active;
                    n.heat = n.heat.max(heat);
                    n.last_activity_ms = n.last_activity_ms.max(res.last_seen_ms);
                    n.event_count += 1;
                })
                .or_insert_with(|| GraphNode {
                    id: node_id.clone(),
                    kind,
                    label: res.label.clone(),
                    subtitle: res.detail.clone(),
                    provider: Some(s.provider),
                    phase: None,
                    workspace_path: Some(s.workspace_path.clone()),
                    full_path: None,
                    detail: res.detail.clone(),
                    active: res.active,
                    running: res.active,
                    heat,
                    collision: false,
                    last_activity_ms: res.last_seen_ms,
                    event_count: 1,
                    meta: GraphNodeMeta {
                        level,
                        semantic_state: if res.errored {
                            Some(SemanticState::Failed)
                        } else if res.active {
                            Some(SemanticState::Running)
                        } else {
                            Some(SemanticState::Completed)
                        },
                        ..Default::default()
                    },
                });
            let edge_id = format!("{sess_node_id}->{node_id}");
            edges.entry(edge_id.clone()).or_insert(GraphEdge {
                id: edge_id,
                source: sess_node_id.clone(),
                target: node_id,
                kind: edge_kind,
                weight: 1,
                active: res.active,
                last_activity_ms: res.last_seen_ms,
            });
        }
    }
}

fn is_event_live(ev: &TelemetryEvent, now: i64) -> bool {
    let linger = if ev.command_summary.is_some() {
        COMMAND_LINGER_MS
    } else {
        FILE_LINGER_MS
    };
    ev.is_running() || now - ev.ended_at_ms.unwrap_or(ev.timestamp_ms) <= linger
}

fn shorten_display_path(path: &str) -> String {
    let norm = path.replace('\\', "/");
    let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 3 {
        norm
    } else {
        format!("…/{}", parts[parts.len() - 3..].join("/"))
    }
}

pub(super) fn compute_heat(now_ms: i64, event_ms: i64, window_ms: i64) -> f32 {
    let age = (now_ms - event_ms).max(0) as f32;
    let span = window_ms.max(60_000) as f32;
    (1.0 - (age / span)).clamp(0.08, 1.0)
}
