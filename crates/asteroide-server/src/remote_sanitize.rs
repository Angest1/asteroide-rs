//! Mandatory in-memory secret sanitization and project-relative path projection (`D-029`)
//! for every HTTP and WebSocket payload emitted by the read-only remote server.

use asteroide_domain::feed::{ChatFeedEvent, FeedMetadata};
use asteroide_domain::radar::{
    AgentPhase, ProviderKind, RadarSession, RadarSnapshot, TelemetryEvent,
};
use asteroide_domain::sanitize::sanitize_chat_text;
use asteroide_domain::security::redact_json_value;
use asteroide_radar::feed::store::FeedSession;
use asteroide_radar::feed::{FeedDelta, FeedSnapshot};
use asteroide_radar::RadarDelta;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSnapshotPayload {
    pub server_time_ms: i64,
    pub radar: RemoteRadarSummary,
    pub feed: RemoteFeedSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRadarSummary {
    pub generated_at_ms: i64,
    pub active_sessions: usize,
    pub total_sessions: usize,
    pub collision_count: usize,
    pub waiting_human_count: usize,
    pub waiting_human_total_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_hit_rate_pct: Option<f64>,
    pub total_cost_usd: f64,
    pub projects: Vec<RemoteProjectGroup>,
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProjectGroup {
    pub name: String,
    pub active_count: usize,
    pub agents: Vec<RemoteAgentCard>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentCard {
    pub id: String,
    pub provider: ProviderKind,
    pub provider_name: &'static str,
    pub title: String,
    pub phase: AgentPhase,
    pub active: bool,
    pub waiting_human: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_task: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFeedSummary {
    pub ready: bool,
    pub sessions: Vec<RemoteFeedSession>,
    pub events: Vec<RemoteFeedEvent>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFeedSession {
    pub id: String,
    pub provider: ProviderKind,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_provider: Option<String>,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFeedEvent {
    pub id: String,
    pub provider: ProviderKind,
    pub session_id: String,
    pub project: String,
    pub timestamp: i64,
    pub seq: u64,
    pub role: asteroide_domain::feed::ChatRole,
    pub content: String,
    pub is_truncated: bool,
    pub full_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<FeedMetadata>,
}

pub fn deep_sanitize_json(value: Value) -> Value {
    sanitize_strings_recursive(redact_json_value(value))
}

fn sanitize_strings_recursive(value: Value) -> Value {
    match value {
        Value::String(s) => Value::String(sanitize_chat_text(&s)),
        Value::Array(arr) => {
            Value::Array(arr.into_iter().map(sanitize_strings_recursive).collect())
        }
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| (k, sanitize_strings_recursive(v)))
                .collect(),
        ),
        other => other,
    }
}

/// Project a workspace path to its concise project display name without leaking OS user prefixes (`D-029`).
pub fn project_name_from_workspace(workspace: &str) -> String {
    let clean = workspace.trim().trim_end_matches(['/', '\\']);
    if clean.is_empty() {
        return "Sin proyecto".to_string();
    }
    sanitize_chat_text(
        clean
            .rsplit(['/', '\\'])
            .find(|seg| !seg.is_empty())
            .unwrap_or("Proyecto"),
    )
}

fn relativize_by_prefix(norm_raw: &str, prefix: &str, replacement_root: &str) -> Option<String> {
    if prefix.is_empty() {
        return None;
    }
    let raw_lower = norm_raw.to_ascii_lowercase();
    let pref_lower = prefix.to_ascii_lowercase();
    if raw_lower == pref_lower {
        return Some(replacement_root.to_string());
    }
    let rest = raw_lower.strip_prefix(&pref_lower)?.strip_prefix('/')?;
    let rel = &norm_raw[norm_raw.len() - rest.len()..];
    Some(sanitize_chat_text(&format!("{replacement_root}/{rel}")))
}

/// Convert an absolute or mixed path into a project-relative path, stripping `C:\Users\<user>` or `/home/<user>` (`D-029`).
pub fn relativize_path(raw_path: &str, workspace: &str, home_dir: Option<&Path>) -> String {
    let clean_raw = raw_path.trim();
    if clean_raw.is_empty() {
        return String::new();
    }
    let norm_raw = clean_raw.replace('\\', "/");
    let norm_ws = workspace
        .trim()
        .trim_end_matches(['/', '\\'])
        .replace('\\', "/");
    let project = project_name_from_workspace(workspace);
    if let Some(rel) = relativize_by_prefix(&norm_raw, &norm_ws, &project) {
        return rel;
    }
    if let Some(home) = home_dir {
        let norm_home = home
            .to_string_lossy()
            .trim_end_matches(['/', '\\'])
            .replace('\\', "/");
        if let Some(rel) = relativize_by_prefix(&norm_raw, &norm_home, "~") {
            return rel;
        }
    }
    sanitize_chat_text(&strip_generic_home_prefix(&norm_raw))
}

fn strip_generic_home_prefix(norm: &str) -> String {
    let lower = norm.to_ascii_lowercase();
    let after =
        if lower.len() > 10 && lower.as_bytes()[1] == b':' && lower[2..].starts_with("/users/") {
            norm.get(9..)
        } else if lower.starts_with("/users/") {
            norm.get(7..)
        } else if lower.starts_with("/home/") {
            norm.get(6..)
        } else {
            return norm.to_string();
        };
    after
        .and_then(|t| t.split_once('/').map(|(_, r)| format!("~/{r}")))
        .unwrap_or_else(|| "~".to_string())
}

/// Build the strictly read-only, secret-redacted initial snapshot for mobile clients.
pub fn build_remote_snapshot_json(
    radar: &RadarSnapshot,
    feed: &FeedSnapshot,
    home_dir: Option<&Path>,
    server_time_ms: i64,
) -> Value {
    let mut latest_file_by_session: BTreeMap<&str, String> = BTreeMap::new();
    for ev in &radar.recent_events {
        if let Some(target) = ev.target_path.as_deref().filter(|t| !t.is_empty()) {
            latest_file_by_session
                .entry(ev.session_id.as_str())
                .or_insert_with(|| relativize_path(target, &ev.workspace_path, home_dir));
        }
    }

    let mut groups: BTreeMap<String, Vec<RemoteAgentCard>> = BTreeMap::new();
    let mut providers_set: BTreeMap<String, ()> = BTreeMap::new();
    for s in &radar.sessions {
        providers_set.insert(s.provider.as_str().to_string(), ());
        let project = project_name_from_workspace(&s.workspace_path);
        let current_file = latest_file_by_session.get(s.id.as_str()).cloned();
        let card = project_agent_card(s, current_file, home_dir);
        groups.entry(project).or_default().push(card);
    }

    let mut projects: Vec<RemoteProjectGroup> = groups
        .into_iter()
        .map(|(name, mut agents)| {
            agents.sort_by(|a, b| {
                b.active
                    .cmp(&a.active)
                    .then_with(|| b.last_activity_ms.cmp(&a.last_activity_ms))
            });
            let active_count = agents.iter().filter(|a| a.active).count();
            RemoteProjectGroup {
                name,
                active_count,
                agents,
            }
        })
        .collect();
    projects.sort_by(|a, b| {
        b.active_count
            .cmp(&a.active_count)
            .then_with(|| a.name.cmp(&b.name))
    });

    let feed_sessions: Vec<RemoteFeedSession> = feed
        .sessions
        .iter()
        .map(|s| {
            providers_set.insert(s.provider.as_str().to_string(), ());
            project_feed_session(s)
        })
        .collect();
    let feed_events: Vec<RemoteFeedEvent> = feed
        .events
        .iter()
        .map(|ev| project_feed_event(ev, home_dir))
        .collect();

    let payload = RemoteSnapshotPayload {
        server_time_ms,
        radar: RemoteRadarSummary {
            generated_at_ms: radar.generated_at_ms,
            active_sessions: radar.stats.active_sessions,
            total_sessions: radar.stats.total_sessions,
            collision_count: radar.stats.collision_count,
            waiting_human_count: radar.stats.waiting_human_sessions,
            waiting_human_total_ms: radar.stats.waiting_human_total_ms,
            cache_hit_rate_pct: radar.stats.cache_hit_rate_pct,
            total_cost_usd: radar.stats.total_cost_usd,
            projects,
            providers: providers_set.into_keys().collect(),
        },
        feed: RemoteFeedSummary {
            ready: feed.ready,
            sessions: feed_sessions,
            events: feed_events,
        },
    };

    let raw_val = serde_json::to_value(payload).unwrap_or(Value::Null);
    deep_sanitize_json(raw_val)
}

fn project_agent_card(
    s: &RadarSession,
    current_file: Option<String>,
    home_dir: Option<&Path>,
) -> RemoteAgentCard {
    let current_task = s
        .current_action
        .as_deref()
        .map(|act| relativize_path(act, &s.workspace_path, home_dir))
        .filter(|act| !act.is_empty());
    RemoteAgentCard {
        id: s.id.clone(),
        provider: s.provider,
        provider_name: s.provider.display_name(),
        title: sanitize_chat_text(&s.title),
        phase: s.current_phase,
        active: s.active,
        waiting_human: s.hub.waiting_human || s.current_phase == AgentPhase::WaitingHuman,
        worktree: s
            .hub
            .branch
            .as_deref()
            .or(s.hub.worktree_path.as_deref())
            .map(project_name_from_workspace),
        parent_session_id: s.parent_session_id.clone(),
        active_tool: s.active_tool.as_deref().map(sanitize_chat_text),
        current_task,
        current_file,
        model: s.model.as_deref().map(sanitize_chat_text),
        last_activity_ms: s.last_activity_ms,
    }
}

fn project_feed_session(s: &FeedSession) -> RemoteFeedSession {
    RemoteFeedSession {
        id: s.id.clone(),
        provider: s.provider,
        project: project_name_from_workspace(&s.workspace),
        title: s.title.as_deref().map(sanitize_chat_text),
        api_provider: s.api_provider.as_deref().map(sanitize_chat_text),
        last_activity_ms: s.last_activity_ms,
    }
}

fn project_feed_event(ev: &ChatFeedEvent, home_dir: Option<&Path>) -> RemoteFeedEvent {
    let mut metadata = ev.metadata.clone();
    if let Some(meta) = &mut metadata {
        if let Some(tool) = &mut meta.tool {
            if let Some(target) = &mut tool.target {
                *target = relativize_path(target, &ev.workspace, home_dir);
            }
            if let Some(cmd) = &mut tool.command {
                *cmd = sanitize_chat_text(cmd);
            }
        }
    }
    RemoteFeedEvent {
        id: ev.id.clone(),
        provider: ev.provider,
        session_id: ev.session_id.clone(),
        project: project_name_from_workspace(&ev.workspace),
        timestamp: ev.timestamp,
        seq: ev.seq,
        role: ev.role,
        content: sanitize_chat_text(&ev.content),
        is_truncated: ev.is_truncated,
        full_bytes: ev.full_bytes,
        metadata,
    }
}

/// Sanitize a live `RadarDelta` for WebSocket emission.
pub fn sanitize_radar_delta_json(delta: &RadarDelta, home_dir: Option<&Path>) -> Value {
    let events: Vec<Value> = delta
        .events
        .iter()
        .map(|ev| sanitize_telemetry_event(ev, home_dir))
        .collect();
    deep_sanitize_json(serde_json::json!({
        "type": "radar.delta",
        "kind": delta.kind,
        "timestampMs": delta.timestamp_ms,
        "events": events,
    }))
}

fn sanitize_telemetry_event(ev: &TelemetryEvent, home_dir: Option<&Path>) -> Value {
    let project = project_name_from_workspace(&ev.workspace_path);
    let target = ev
        .target_path
        .as_deref()
        .map(|t| relativize_path(t, &ev.workspace_path, home_dir));
    serde_json::json!({
        "sessionId": ev.session_id,
        "provider": ev.provider,
        "project": project,
        "timestampMs": ev.timestamp_ms,
        "phase": ev.phase,
        "kind": ev.kind,
        "title": ev.title,
        "model": ev.model,
        "toolName": ev.tool_name,
        "targetPath": target,
        "commandSummary": ev.command_summary,
        "detailRedacted": ev.detail_redacted,
        "status": ev.status,
    })
}

/// Sanitize a live `FeedDelta` for WebSocket emission.
pub fn sanitize_feed_delta_json(delta: &FeedDelta, home_dir: Option<&Path>) -> Value {
    let sessions: Vec<RemoteFeedSession> =
        delta.sessions.iter().map(project_feed_session).collect();
    let events: Vec<RemoteFeedEvent> = delta
        .events
        .iter()
        .map(|ev| project_feed_event(ev, home_dir))
        .collect();
    deep_sanitize_json(serde_json::json!({
        "type": if delta.kind == "feed.resync" { "resync" } else { "feed.delta" },
        "kind": delta.kind,
        "sessions": sessions,
        "events": events,
    }))
}

/// Sanitize expanded full text of a truncated chat entry (`D-029`).
pub fn sanitize_full_event_text(raw: &str) -> String {
    sanitize_chat_text(raw)
}
