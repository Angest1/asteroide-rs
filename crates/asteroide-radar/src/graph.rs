use asteroide_domain::radar::{
    AgentPhase, FileAction, FileCollision, GraphEdge, GraphEdgeKind, GraphNode, GraphNodeKind,
    ProviderKind, ProviderSourceStatus, RadarSession, RadarSnapshot, RadarStats, TelemetryEvent,
    TelemetryEventKind,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use crate::parsers::now_ms;

/// A session with activity within the last 3 minutes is considered live/working.
pub const LIVE_ACTIVE_WINDOW_MS: i64 = 180_000;

/// Build a bounded, collision-aware live telemetry graph snapshot from sessions and events.
#[allow(clippy::too_many_arguments)]
pub fn build_radar_snapshot(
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
) -> RadarSnapshot {
    let now = now_ms();
    let ws_filter_lower = workspace_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let filtered_sessions: Vec<RadarSession> = sessions
        .iter()
        .filter(|s| provider_filter.map(|p| s.provider == p).unwrap_or(true))
        .filter(|s| {
            ws_filter_lower
                .as_ref()
                .map(|w| s.workspace_path.to_ascii_lowercase().contains(w))
                .unwrap_or(true)
        })
        .cloned()
        .map(|mut s| {
            let is_recent = now - s.last_activity_ms <= LIVE_ACTIVE_WINDOW_MS;
            s.active = is_recent && !matches!(s.current_phase, AgentPhase::Idle);
            if !is_recent && !matches!(s.current_phase, AgentPhase::Error) {
                s.current_phase = AgentPhase::Idle;
            }
            s
        })
        .filter(|s| !live_only || (now - s.last_activity_ms <= LIVE_ACTIVE_WINDOW_MS))
        .collect();

    let session_ids_allowed: HashSet<&str> =
        filtered_sessions.iter().map(|s| s.id.as_str()).collect();
    let filtered_events: Vec<TelemetryEvent> = events
        .iter()
        .filter(|e| session_ids_allowed.contains(e.session_id.as_str()))
        .cloned()
        .collect();

    // Detect multi-agent file collisions (>=2 distinct sessions editing/writing same file within collision window).
    let collision_cutoff = now - (collision_window_secs as i64) * 1000;
    let mut mutators_by_file: BTreeMap<String, (HashSet<String>, HashSet<ProviderKind>, i64)> =
        BTreeMap::new();
    for ev in &filtered_events {
        if ev.timestamp_ms < collision_cutoff {
            continue;
        }
        if let (Some(path), Some(action)) = (&ev.target_path, ev.file_action) {
            if action.is_mutating() {
                let norm = normalize_file_key(path);
                let entry = mutators_by_file
                    .entry(norm)
                    .or_insert_with(|| (HashSet::new(), HashSet::new(), ev.timestamp_ms));
                entry.0.insert(ev.session_id.clone());
                entry.1.insert(ev.provider);
                entry.2 = entry.2.max(ev.timestamp_ms);
            }
        }
    }

    let mut collisions = Vec::new();
    let mut collided_files: HashSet<String> = HashSet::new();
    for (file_path, (sids, provs, last_ms)) in mutators_by_file {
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

    let mut nodes: HashMap<String, GraphNode> = HashMap::new();
    let mut edges: HashMap<String, GraphEdge> = HashMap::new();

    // 1. Workspace Hub nodes + Session nodes + BelongsTo edges
    for s in &filtered_sessions {
        let ws_key = if s.workspace_path.trim().is_empty() {
            "Unassigned Workspace".to_string()
        } else {
            s.workspace_path.clone()
        };
        let ws_node_id = format!("ws:{}", ws_key);
        let ws_label = Path::new(&ws_key)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(&ws_key)
            .to_string();
        let heat = compute_heat(now, s.last_activity_ms, window_ms);

        nodes
            .entry(ws_node_id.clone())
            .and_modify(|n| {
                n.active = n.active || s.active;
                n.heat = n.heat.max(heat);
                n.last_activity_ms = n.last_activity_ms.max(s.last_activity_ms);
                n.event_count += s.total_events;
            })
            .or_insert_with(|| GraphNode {
                id: ws_node_id.clone(),
                kind: GraphNodeKind::Workspace,
                label: ws_label,
                subtitle: Some(ws_key.clone()),
                provider: None,
                phase: None,
                workspace_path: Some(ws_key.clone()),
                full_path: Some(ws_key.clone()),
                active: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
            });

        let sess_node_id = format!("sess:{}", s.id);
        nodes.insert(
            sess_node_id.clone(),
            GraphNode {
                id: sess_node_id.clone(),
                kind: GraphNodeKind::Session,
                label: s.title.clone(),
                subtitle: s
                    .model
                    .clone()
                    .or_else(|| Some(s.provider.display_name().into())),
                provider: Some(s.provider),
                phase: Some(s.current_phase),
                workspace_path: Some(ws_key.clone()),
                full_path: None,
                active: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
            },
        );

        let edge_id = format!("{}->{}", ws_node_id, sess_node_id);
        edges.insert(
            edge_id.clone(),
            GraphEdge {
                id: edge_id,
                source: ws_node_id,
                target: sess_node_id,
                kind: GraphEdgeKind::BelongsTo,
                weight: 1,
                active: s.active,
                last_activity_ms: s.last_activity_ms,
            },
        );
    }

    // 2. File & Command nodes + action edges from events
    for ev in &filtered_events {
        let sess_node_id = format!("sess:{}", ev.session_id);
        if !nodes.contains_key(&sess_node_id) {
            continue;
        }
        let heat = compute_heat(now, ev.timestamp_ms, window_ms);
        let is_active = now - ev.timestamp_ms <= LIVE_ACTIVE_WINDOW_MS;

        if let Some(target_path) = &ev.target_path {
            let norm = normalize_file_key(target_path);
            let file_node_id = format!("file:{}", norm);
            let label = Path::new(target_path)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|n| !n.is_empty())
                .unwrap_or(target_path)
                .to_string();
            let is_collided = collided_files.contains(&norm);

            nodes
                .entry(file_node_id.clone())
                .and_modify(|n| {
                    n.active = n.active || is_active;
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
                    active: is_active,
                    heat,
                    collision: is_collided,
                    last_activity_ms: ev.timestamp_ms,
                    event_count: 1,
                });

            let edge_kind =
                if is_collided && ev.file_action.map(|a| a.is_mutating()).unwrap_or(false) {
                    GraphEdgeKind::Collision
                } else {
                    match ev.file_action.unwrap_or(FileAction::Read) {
                        FileAction::Read => GraphEdgeKind::Read,
                        FileAction::Edit => GraphEdgeKind::Edit,
                        FileAction::Write => GraphEdgeKind::Write,
                        FileAction::Delete => GraphEdgeKind::Delete,
                        FileAction::Search => GraphEdgeKind::Search,
                    }
                };
            let edge_id = format!("{}->{}::{:?}", sess_node_id, file_node_id, edge_kind);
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
            let cmd_node_id = format!("cmd:{}::{}", ev.session_id, short_cmd);
            nodes
                .entry(cmd_node_id.clone())
                .and_modify(|n| {
                    n.active = n.active || is_active;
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
                    active: is_active,
                    heat,
                    collision: false,
                    last_activity_ms: ev.timestamp_ms,
                    event_count: 1,
                });

            let edge_id = format!("{}->{}", sess_node_id, cmd_node_id);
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
                    kind: GraphEdgeKind::Exec,
                    weight: 1,
                    active: is_active,
                    last_activity_ms: ev.timestamp_ms,
                });
        }
    }

    // Bounded projection (`DSK-01.7`): prioritize workspaces, collisions, active sessions, then hottest files/commands.
    let mut node_list: Vec<GraphNode> = nodes.into_values().collect();
    node_list.sort_by(|a, b| {
        let prio = |n: &GraphNode| -> u8 {
            match n.kind {
                GraphNodeKind::Workspace => 0,
                GraphNodeKind::Session => 1,
                GraphNodeKind::File if n.collision => 2,
                GraphNodeKind::File => 3,
                GraphNodeKind::Command => 4,
            }
        };
        prio(a)
            .cmp(&prio(b))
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

    let total_events_in_window = filtered_events.len() as u64;
    let stats = compute_stats(
        now,
        window_ms,
        &filtered_sessions,
        &filtered_events,
        collisions.len(),
    );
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
    }
}

fn compute_stats(
    now_ms: i64,
    window_ms: i64,
    sessions: &[RadarSession],
    events: &[TelemetryEvent],
    collision_count: usize,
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
    }
}

fn normalize_file_key(path: &str) -> String {
    path.trim().replace('\\', "/").to_ascii_lowercase()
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

fn compute_heat(now_ms: i64, event_ms: i64, window_ms: i64) -> f32 {
    let age = (now_ms - event_ms).max(0) as f32;
    let span = window_ms.max(60_000) as f32;
    (1.0 - (age / span)).clamp(0.08, 1.0)
}
