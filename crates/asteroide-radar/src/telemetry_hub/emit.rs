//! Conversion from `CanonicalTelemetryEvent` to Radar `TelemetryEvent` and Live Chat `FeedUpdate`.

use asteroide_domain::feed::{
    ChatRole, FeedDraft, FeedHubMeta, FeedMetadata, ToolInfo, ToolSource,
};
use asteroide_domain::radar::{AgentPhase, TelemetryEvent, TelemetryEventKind};
use asteroide_domain::telemetry_hub::{CanonicalTelemetryEvent, SemanticState, WaterfallSpan};

use crate::feed::{FeedUpdate, SessionPatch};
use crate::telemetry_hub::path_norm::canonical_file_in_root;

pub(super) fn to_radar_event(
    ev: &CanonicalTelemetryEvent,
    span: &WaterfallSpan,
) -> Option<TelemetryEvent> {
    let phase = match ev.semantic_state {
        SemanticState::WaitingHuman => AgentPhase::WaitingHuman,
        SemanticState::Failed | SemanticState::TurnFailed | SemanticState::PermissionDenied => {
            AgentPhase::Error
        }
        SemanticState::Idle | SemanticState::Completed => AgentPhase::Idle,
        SemanticState::Thinking => AgentPhase::Thinking,
        _ if ev.command_summary.is_some() => AgentPhase::RunningCommand,
        _ if ev.file_action.is_some_and(|a| a.is_mutating()) => AgentPhase::Editing,
        _ if ev.file_action.is_some() => AgentPhase::Exploring,
        _ => AgentPhase::Thinking,
    };

    let kind = if ev.end_ms.is_some() && ev.tool_call_id.is_some() && ev.tool_name.is_some() {
        TelemetryEventKind::ToolCompleted
    } else if ev.parent_session_id.is_some()
        && matches!(ev.hook_event.as_deref(), Some("SubagentStart"))
    {
        TelemetryEventKind::SubagentSpawn
    } else if ev.command_summary.is_some() {
        TelemetryEventKind::CommandExec
    } else if ev.target_path.is_some() {
        TelemetryEventKind::FileTouch
    } else if ev.tool_name.is_some() {
        TelemetryEventKind::ToolCall
    } else if matches!(
        ev.hook_event.as_deref(),
        Some("Stop" | "SessionEnd" | "Interrupt")
    ) {
        TelemetryEventKind::TurnCompleted
    } else if matches!(
        ev.semantic_state,
        SemanticState::Failed | SemanticState::TurnFailed | SemanticState::PermissionDenied
    ) {
        TelemetryEventKind::Error
    } else if matches!(ev.hook_event.as_deref(), Some("SessionStart")) {
        TelemetryEventKind::SessionStarted
    } else {
        TelemetryEventKind::PhaseChanged
    };

    let mut out = TelemetryEvent::new(
        ev.session_id.clone(),
        ev.provider,
        ev.workspace_path.clone(),
        ev.start_ms,
        phase,
        kind,
    );
    out.title = ev.agent_name.clone();
    out.model = ev.model.clone().or_else(|| span.model.clone());
    out.tool_name = ev.tool_name.clone();
    out.target_path = ev
        .target_path
        .as_deref()
        .map(|p| canonical_file_in_root(p, &ev.workspace_path));
    out.file_action = ev.file_action;
    out.command_summary = ev.command_summary.clone();
    out.detail_redacted = ev.detail_redacted.clone();
    out.status = Some(ev.semantic_state.as_str().to_string());
    out.call_id = ev.tool_call_id.clone().or_else(|| ev.span_id.clone());
    out.ended_at_ms = ev.end_ms;
    out.parent_session_id = ev.parent_session_id.clone();
    Some(out)
}

pub(super) fn build_feed_updates(
    ev: &CanonicalTelemetryEvent,
    span: &WaterfallSpan,
    milestone: Option<&str>,
    out: &mut Vec<FeedUpdate>,
) {
    if !ev.workspace_path.is_empty()
        || ev.agent_name.is_some()
        || ev.parent_session_id.is_some()
        || ev.api_provider.is_some()
    {
        out.push(FeedUpdate::Session(
            ev.provider,
            SessionPatch {
                id: ev.session_id.clone(),
                workspace: (!ev.workspace_path.is_empty()).then(|| ev.workspace_path.clone()),
                title: ev.agent_name.clone(),
                title_final: false,
                parent: ev.parent_session_id.clone(),
                api_provider: ev.api_provider.clone(),
            },
        ));
    }

    if let Some(code) = milestone {
        let content = ev
            .detail_redacted
            .clone()
            .or_else(|| ev.model.clone())
            .unwrap_or_else(|| code.to_string());
        out.push(FeedUpdate::Event(FeedDraft {
            provider: ev.provider,
            session_id: ev.session_id.clone(),
            key: format!("milestone:{code}:{}", ev.start_ms),
            timestamp: ev.end_ms.unwrap_or(ev.start_ms),
            role: ChatRole::System,
            content,
            metadata: FeedMetadata {
                model: ev.model.clone(),
                api_provider: ev.api_provider.clone(),
                hub: Some(Box::new(FeedHubMeta {
                    milestone: Some(code.to_string()),
                    parent_session_id: ev.parent_session_id.clone(),
                    subagent_name: ev.agent_name.clone(),
                    ..Default::default()
                })),
                ..Default::default()
            },
        }));
    }

    if let Some(prog) = &ev.mcp_progress {
        out.push(FeedUpdate::Event(FeedDraft {
            provider: ev.provider,
            session_id: ev.session_id.clone(),
            key: format!("mcp-progress:{}", prog.progress_token),
            timestamp: ev.start_ms,
            role: ChatRole::ToolEvent,
            content: prog.message.clone().unwrap_or_default(),
            metadata: FeedMetadata {
                model: ev.model.clone(),
                hub: Some(Box::new(FeedHubMeta {
                    mcp_progress: Some(prog.clone()),
                    parent_session_id: ev.parent_session_id.clone(),
                    subagent_name: ev.agent_name.clone(),
                    ..Default::default()
                })),
                tool: Some(ToolInfo {
                    name: ev
                        .tool_name
                        .clone()
                        .or_else(|| ev.mcp_server.clone())
                        .unwrap_or_else(|| "mcp".into()),
                    call_id: Some(prog.progress_token.clone()),
                    command: None,
                    target: ev.mcp_server.clone(),
                    action: None,
                    status: if prog.total.is_some_and(|t| t > 0.0 && prog.progress >= t) {
                        "completed".into()
                    } else {
                        "running".into()
                    },
                    ended_at_ms: ev.end_ms,
                    source: ToolSource::Radar,
                }),
                ..Default::default()
            },
        }));
        return;
    }

    if let Some(tool_name) = &ev.tool_name {
        if ev.end_ms.is_some() {
            if let Some(call_id) = ev.tool_call_id.as_ref().or(ev.span_id.as_ref()) {
                out.push(FeedUpdate::ToolDone {
                    session_id: ev.session_id.clone(),
                    call_id: call_id.clone(),
                    status: ev.semantic_state.as_str().to_string(),
                    ended_at_ms: ev.end_ms,
                    source: ToolSource::Radar,
                });
                return;
            }
        }
        out.push(FeedUpdate::Event(FeedDraft {
            provider: ev.provider,
            session_id: ev.session_id.clone(),
            key: format!("hub:{}", span.id),
            timestamp: ev.start_ms,
            role: ChatRole::ToolEvent,
            content: ev.detail_redacted.clone().unwrap_or_default(),
            metadata: FeedMetadata {
                model: ev.model.clone(),
                api_provider: ev.api_provider.clone(),
                hub: (ev.parent_session_id.is_some() || ev.agent_name.is_some()).then(|| {
                    Box::new(FeedHubMeta {
                        parent_session_id: ev.parent_session_id.clone(),
                        subagent_name: ev.agent_name.clone(),
                        ..Default::default()
                    })
                }),
                tool: Some(ToolInfo {
                    name: tool_name.clone(),
                    call_id: ev.tool_call_id.clone().or_else(|| ev.span_id.clone()),
                    command: ev.command_summary.clone(),
                    target: ev.target_path.clone(),
                    action: ev.file_action,
                    status: ev.semantic_state.as_str().to_string(),
                    ended_at_ms: ev.end_ms,
                    source: ToolSource::Radar,
                }),
                ..Default::default()
            },
        }));
    }
}
