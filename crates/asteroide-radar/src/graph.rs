use asteroide_domain::radar::{
    AgentPhase, FileAction, FileCollision, GraphEdge, GraphEdgeKind, GraphNode, GraphNodeKind,
    ProviderKind, ProviderSourceStatus, RadarSession, RadarSnapshot, RadarStats, SessionOrigin,
    TelemetryEvent, TelemetryEventKind,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use crate::parsers::now_ms;

/// A session with activity within the last 3 minutes is considered live/working.
pub const LIVE_ACTIVE_WINDOW_MS: i64 = 180_000;
/// A running call without a known process is trusted this long after the last sign of life.
pub const LIVE_RUNNING_MAX_MS: i64 = 600_000;
/// A finished turn stays on screen this long.
const IDLE_LINGER_MS: i64 = 60_000;
/// A finished command or a touched file stays in the live graph this long.
const COMMAND_LINGER_MS: i64 = 15_000;
const FILE_LINGER_MS: i64 = 45_000;
/// An image stays longer: the agent looks at it and thinks, without more signs of it.
const IMAGE_LINGER_MS: i64 = LIVE_ACTIVE_WINDOW_MS;

/// Whether an agent is working now (`D-012`).
pub fn is_session_live(s: &RadarSession, has_running_call: bool, now: i64) -> bool {
    let age = now - s.last_activity_ms;
    if s.process_alive == Some(false) && age > COMMAND_LINGER_MS {
        return false;
    }
    let process_alive = s.process_alive == Some(true);
    if matches!(s.current_phase, AgentPhase::Idle) {
        return age <= IDLE_LINGER_MS;
    }
    if has_running_call {
        return process_alive || age <= LIVE_RUNNING_MAX_MS;
    }
    if process_alive && s.origin == Some(SessionOrigin::Cli) {
        return true;
    }
    age <= if process_alive {
        LIVE_RUNNING_MAX_MS
    } else {
        LIVE_ACTIVE_WINDOW_MS
    }
}

fn is_image(path: &str) -> bool {
    let ext = path.rsplit_once('.').map_or("", |(_, ext)| ext);
    ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"]
        .iter()
        .any(|known| ext.eq_ignore_ascii_case(known))
}

/// Whether the live graph still shows the file or command of an event.
fn is_event_live(ev: &TelemetryEvent, now: i64) -> bool {
    let linger = if ev.command_summary.is_some() {
        COMMAND_LINGER_MS
    } else if ev.target_path.as_deref().is_some_and(is_image) {
        IMAGE_LINGER_MS
    } else {
        FILE_LINGER_MS
    };
    ev.is_running() || now - ev.ended_at_ms.unwrap_or(ev.timestamp_ms) <= linger
}

fn describe_action(ev: &TelemetryEvent) -> Option<String> {
    // The purpose of a command says more than its text.
    ev.command_summary
        .as_ref()
        .map(|cmd| ev.detail_redacted.as_ref().unwrap_or(cmd).clone())
        .or_else(|| ev.target_path.clone())
        .or_else(|| ev.tool_name.clone())
}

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

    // Events come newest first: keep the latest running call of each session.
    let mut running_by_session: HashMap<&str, &TelemetryEvent> = HashMap::new();
    for ev in events.iter().filter(|e| e.is_running()) {
        let known = running_by_session.entry(&ev.session_id).or_insert(ev);
        // What the agent does now says more than what it left in the background.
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
                .map(|w| s.workspace_path.to_ascii_lowercase().contains(w))
                .unwrap_or(true)
        })
        .cloned()
        .map(|mut s| {
            let running = running_by_session.get(s.id.as_str());
            let live = is_session_live(&s, running.is_some(), now);
            s.active = live && !matches!(s.current_phase, AgentPhase::Idle);
            if s.active {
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

    // Whoever launched a live agent is waiting for it, so it stays on screen too.
    let mut shown: HashSet<String> = evaluated
        .iter()
        .filter(|(live, _)| *live)
        .map(|(_, s)| s.id.clone())
        .collect();
    let parents: HashMap<String, String> = evaluated
        .iter()
        .filter_map(|(_, s)| Some((s.id.clone(), s.parent_session_id.clone()?)))
        .collect();
    let waiting: HashSet<String> = evaluated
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
            if !s.active && waiting.contains(&s.id) {
                s.active = true;
                s.current_phase = AgentPhase::Planning;
                s.current_action = Some("waiting_subagent".into());
            }
            s
        })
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

    let live_sessions: HashSet<&str> = filtered_sessions
        .iter()
        .filter(|s| s.active)
        .map(|s| s.id.as_str())
        .collect();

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
                detail: None,
                active: s.active,
                running: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
                meta: Default::default(),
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
                detail: None,
                active: s.active,
                running: s.active,
                heat,
                collision: false,
                last_activity_ms: s.last_activity_ms,
                event_count: s.total_events,
                meta: Default::default(),
            },
        );
        if let Some(parent) = s
            .parent_session_id
            .as_ref()
            .filter(|p| session_ids_allowed.contains(p.as_str()))
        {
            let source = format!("sess:{parent}");
            let id = format!("{source}=>{sess_node_id}");
            edges.insert(
                id.clone(),
                GraphEdge {
                    id,
                    source,
                    target: sess_node_id.clone(),
                    kind: GraphEdgeKind::Delegates,
                    weight: 1,
                    active: s.active,
                    last_activity_ms: s.last_activity_ms,
                },
            );
        }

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
        let in_live_session = live_sessions.contains(ev.session_id.as_str());
        let is_running = in_live_session && ev.is_running();
        let is_active = in_live_session && is_event_live(ev, now);
        // The live graph cleans itself: finished work leaves after a short linger (`D-012`).
        if live_only && !is_active {
            continue;
        }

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
                    meta: Default::default(),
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
            let cmd_node_id = format!("cmd:{}::{}", ev.session_id, cmd);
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
                    meta: Default::default(),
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
                GraphNodeKind::Worktree => 1,
                GraphNodeKind::Session => 2,
                GraphNodeKind::Subagent => 3,
                GraphNodeKind::TaskBatch => 4,
                GraphNodeKind::File if n.collision => 5,
                GraphNodeKind::File => 6,
                GraphNodeKind::Command
                | GraphNodeKind::McpServer
                | GraphNodeKind::ContextRule
                | GraphNodeKind::Browser => 7,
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
        spans: Vec::new(),
        worktrees: Vec::new(),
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
        ..Default::default()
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

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, phase: AgentPhase, age_ms: i64) -> RadarSession {
        let ts = now_ms() - age_ms;
        RadarSession {
            id: id.into(),
            provider: ProviderKind::Claude,
            workspace_path: "E:/demo".into(),
            title: id.into(),
            model: None,
            current_phase: phase,
            active_tool: None,
            active: true,
            started_at_ms: ts,
            last_activity_ms: ts,
            total_events: 1,
            parent_session_id: None,
            origin: None,
            pid: None,
            process_alive: None,
            current_action: None,
            usage: None,
            hub: Default::default(),
        }
    }

    fn command(session: &str, cmd: &str, age_ms: i64, ended_ago: Option<i64>) -> TelemetryEvent {
        let mut ev = TelemetryEvent::new(
            session,
            ProviderKind::Claude,
            "E:/demo",
            now_ms() - age_ms,
            AgentPhase::RunningCommand,
            TelemetryEventKind::CommandExec,
        );
        ev.command_summary = Some(cmd.into());
        ev.ended_at_ms = ended_ago.map(|a| now_ms() - a);
        ev.status = Some(if ended_ago.is_some() { "ok" } else { "running" }.into());
        ev
    }

    fn live(sessions: &[RadarSession], events: &[TelemetryEvent]) -> RadarSnapshot {
        build_radar_snapshot(
            "live",
            180_000,
            true,
            sessions,
            events,
            vec![],
            None,
            None,
            60,
            100,
        )
    }

    #[test]
    fn finished_commands_leave_the_live_graph_and_running_ones_stay() {
        let s = [session("a", AgentPhase::RunningCommand, 1_000)];
        let snap = live(
            &s,
            &[
                command("a", "just finished", 9_000, Some(5_000)),
                command("a", "long build", 170_000, None),
                command("a", "old finished", 100_000, Some(60_000)),
            ],
        );
        let mut labels: Vec<_> = snap
            .nodes
            .iter()
            .filter(|n| n.kind == GraphNodeKind::Command)
            .map(|n| (n.label.as_str(), n.running))
            .collect();
        labels.sort();
        assert_eq!(labels, [("just finished", false), ("long build", true)]);
        assert_eq!(
            snap.sessions[0].current_action.as_deref(),
            Some("long build")
        );
    }

    #[test]
    fn an_image_stays_on_the_live_graph_while_the_agent_thinks_about_it() {
        let read = |path: &str| {
            let mut ev = command("a", "", 100_000, Some(100_000));
            ev.command_summary = None;
            ev.kind = TelemetryEventKind::FileTouch;
            ev.target_path = Some(path.into());
            ev
        };
        let snap = live(
            &[session("a", AgentPhase::Thinking, 1_000)],
            &[read("C:/x/shot.PNG"), read("C:/x/main.rs")],
        );
        let files: Vec<_> = snap
            .nodes
            .iter()
            .filter(|n| n.kind == GraphNodeKind::File)
            .map(|n| n.label.as_str())
            .collect();
        assert_eq!(files, ["shot.PNG"]);
    }

    #[test]
    fn a_command_shows_what_the_agent_says_it_is_for() {
        let mut ev = command("a", "cargo test -q", 9_000, None);
        ev.detail_redacted = Some("Run the tests".into());
        let snap = live(&[session("a", AgentPhase::RunningCommand, 9_000)], &[ev]);
        let node = snap
            .nodes
            .iter()
            .find(|n| n.kind == GraphNodeKind::Command)
            .unwrap();
        assert_eq!(node.detail.as_deref(), Some("Run the tests"));
        assert_eq!(node.full_path.as_deref(), Some("cargo test -q"));
        assert_eq!(
            snap.sessions[0].current_action.as_deref(),
            Some("Run the tests")
        );
    }

    #[test]
    fn a_long_command_keeps_its_session_live_only_while_there_is_life() {
        let mut s = session("a", AgentPhase::RunningCommand, 20 * 60_000);
        let ev = [command("a", "cargo build", 20 * 60_000, None)];
        assert!(live(&[s.clone()], &ev).sessions.is_empty());
        s.process_alive = Some(true);
        assert_eq!(live(&[s.clone()], &ev).stats.active_sessions, 1);
        s.process_alive = Some(false);
        assert!(live(&[s], &ev).sessions.is_empty());
    }

    #[test]
    fn the_parent_of_a_delegated_agent_stays_visible_while_it_waits() {
        let boss = session("boss", AgentPhase::Idle, 40 * 60_000);
        let mut child = session("child", AgentPhase::Thinking, 1_000);
        child.parent_session_id = Some("boss".into());
        let snap = live(&[boss.clone(), child.clone()], &[]);
        assert_eq!(snap.sessions.len(), 2);
        assert!(snap.sessions.iter().all(|s| s.active));
        assert!(snap.edges.iter().any(|e| e.kind == GraphEdgeKind::Delegates
            && e.source == "sess:boss"
            && e.target == "sess:child"));

        child.current_phase = AgentPhase::Idle;
        child.last_activity_ms -= 120_000;
        assert!(live(&[boss, child], &[]).sessions.is_empty());
    }
}
