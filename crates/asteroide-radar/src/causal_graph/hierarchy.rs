//! Levels 0-3 session hierarchy builder (Project -> [Worktree] -> Root Session -> [Subagents]).

use asteroide_domain::radar::{
    AgentPhase, GraphEdge, GraphEdgeKind, GraphNode, GraphNodeKind, GraphNodeMeta, RadarSession,
};
use asteroide_domain::telemetry_hub::WorktreeInfo;
use std::collections::{HashMap, HashSet};

use crate::causal_graph::resources::compute_heat;
use crate::telemetry_hub::path_norm::{canonical_path_key, display_basename};

pub(super) fn build_session_hierarchy(
    sessions: &[RadarSession],
    worktrees: &[WorktreeInfo],
    allowed: &HashSet<&str>,
    now: i64,
    window_ms: i64,
    nodes: &mut HashMap<String, GraphNode>,
    edges: &mut HashMap<String, GraphEdge>,
) {
    let mut wt_by_key: HashMap<String, &WorktreeInfo> = HashMap::new();
    for wt in worktrees {
        wt_by_key.insert(canonical_path_key(&wt.worktree_path), wt);
    }

    for s in sessions {
        let ws_raw = if s.workspace_path.trim().is_empty() {
            "unassigned"
        } else {
            s.workspace_path.as_str()
        };
        let ws_key = canonical_path_key(ws_raw);
        let ws_node_id = format!("ws:{ws_key}");
        let ws_label = {
            let b = display_basename(ws_raw);
            if b.is_empty() {
                ws_raw.to_string()
            } else {
                b
            }
        };
        let heat = compute_heat(now, s.last_activity_ms, window_ms);

        nodes
            .entry(ws_node_id.clone())
            .and_modify(|n| {
                n.active = n.active || s.active;
                n.heat = n.heat.max(heat);
                n.last_activity_ms = n.last_activity_ms.max(s.last_activity_ms);
                n.event_count += s.total_events;
                n.meta.waiting_human = n.meta.waiting_human || s.hub.waiting_human;
            })
            .or_insert_with(|| GraphNode {
                id: ws_node_id.clone(),
                kind: GraphNodeKind::Workspace,
                label: ws_label,
                subtitle: Some(ws_raw.to_string()),
                provider: None,
                phase: None,
                workspace_path: Some(ws_raw.to_string()),
                full_path: Some(ws_raw.to_string()),
                detail: None,
                active: s.active,
                running: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
                meta: GraphNodeMeta {
                    level: 0,
                    waiting_human: s.hub.waiting_human,
                    ..Default::default()
                },
            });

        let mut parent_container_id = ws_node_id.clone();
        if let Some(wt_raw) = s.hub.worktree_path.as_deref().filter(|p| !p.is_empty()) {
            let wt_key = canonical_path_key(wt_raw);
            if wt_key != ws_key {
                let wt_node_id = format!("wt:{wt_key}");
                let wt_branch = s
                    .hub
                    .branch
                    .clone()
                    .or_else(|| wt_by_key.get(&wt_key).and_then(|w| w.branch.clone()));
                let wt_label = wt_branch
                    .clone()
                    .unwrap_or_else(|| display_basename(wt_raw));
                nodes
                    .entry(wt_node_id.clone())
                    .and_modify(|n| {
                        n.active = n.active || s.active;
                        n.heat = n.heat.max(heat);
                        n.last_activity_ms = n.last_activity_ms.max(s.last_activity_ms);
                    })
                    .or_insert_with(|| GraphNode {
                        id: wt_node_id.clone(),
                        kind: GraphNodeKind::Worktree,
                        label: wt_label,
                        subtitle: Some(wt_raw.to_string()),
                        provider: Some(s.provider),
                        phase: None,
                        workspace_path: Some(ws_raw.to_string()),
                        full_path: Some(wt_raw.to_string()),
                        detail: wt_branch,
                        active: s.active,
                        running: s.active,
                        heat,
                        collision: false,
                        last_activity_ms: s.last_activity_ms,
                        event_count: 1,
                        meta: GraphNodeMeta {
                            level: 1,
                            worktree_path: Some(wt_raw.to_string()),
                            ..Default::default()
                        },
                    });
                let e_id = format!("{ws_node_id}->{wt_node_id}");
                edges.entry(e_id.clone()).or_insert(GraphEdge {
                    id: e_id,
                    source: ws_node_id.clone(),
                    target: wt_node_id.clone(),
                    kind: GraphEdgeKind::WorktreeOf,
                    weight: 1,
                    active: s.active,
                    last_activity_ms: s.last_activity_ms,
                });
                parent_container_id = wt_node_id;
            }
        }

        let is_subagent = s
            .parent_session_id
            .as_deref()
            .is_some_and(|p| allowed.contains(p));
        let sess_node_id = format!("sess:{}", s.id);
        nodes.insert(
            sess_node_id.clone(),
            GraphNode {
                id: sess_node_id.clone(),
                kind: if is_subagent {
                    GraphNodeKind::Subagent
                } else {
                    GraphNodeKind::Session
                },
                label: s.title.clone(),
                subtitle: s
                    .model
                    .clone()
                    .or_else(|| Some(s.provider.display_name().into())),
                provider: Some(s.provider),
                phase: Some(s.current_phase),
                workspace_path: Some(ws_raw.to_string()),
                full_path: None,
                detail: s.current_action.clone(),
                active: s.active,
                running: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
                meta: GraphNodeMeta {
                    level: if is_subagent { 3 } else { 2 },
                    worktree_path: s.hub.worktree_path.clone(),
                    model: s.model.clone(),
                    semantic_state: s.hub.semantic_state,
                    waiting_human: s.hub.waiting_human
                        || s.current_phase == AgentPhase::WaitingHuman,
                },
            },
        );

        if is_subagent {
            if let Some(parent) = &s.parent_session_id {
                let src = format!("sess:{parent}");
                let id = format!("{src}=>{sess_node_id}");
                edges.insert(
                    id.clone(),
                    GraphEdge {
                        id,
                        source: src,
                        target: sess_node_id.clone(),
                        kind: GraphEdgeKind::Delegates,
                        weight: 1,
                        active: s.active,
                        last_activity_ms: s.last_activity_ms,
                    },
                );
            }
        } else {
            let edge_id = format!("{parent_container_id}->{sess_node_id}");
            edges.insert(
                edge_id.clone(),
                GraphEdge {
                    id: edge_id,
                    source: parent_container_id,
                    target: sess_node_id,
                    kind: GraphEdgeKind::BelongsTo,
                    weight: 1,
                    active: s.active,
                    last_activity_ms: s.last_activity_ms,
                },
            );
        }
    }
}
