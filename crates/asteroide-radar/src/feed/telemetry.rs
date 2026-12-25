//! Tool calls come from the parsers of the Radar, so ids match the graph and `D-011` holds: those
//! parsers never read the output of a tool.

use asteroide_domain::feed::{ChatRole, FeedDraft, FeedMetadata, ToolInfo, ToolSource};
use asteroide_domain::radar::{TelemetryEvent, TelemetryEventKind};

use super::{FeedUpdate, SessionPatch};

/// `fallback_key` identifies calls that the provider saves without an id.
pub fn push_telemetry(
    events: Vec<TelemetryEvent>,
    source: ToolSource,
    fallback_key: &str,
    out: &mut Vec<FeedUpdate>,
) {
    for (i, ev) in events.into_iter().enumerate() {
        let patch = session_patch(&ev);
        if patch.workspace.is_some() || patch.title.is_some() || patch.parent.is_some() {
            out.push(FeedUpdate::Session(ev.provider, patch));
        }
        match ev.kind {
            TelemetryEventKind::ToolCall
            | TelemetryEventKind::FileTouch
            | TelemetryEventKind::CommandExec
            | TelemetryEventKind::SubagentSpawn => {
                out.push(FeedUpdate::Event(tool_draft(ev, source, fallback_key, i)));
            }
            TelemetryEventKind::ToolCompleted => {
                if let Some(call_id) = ev.call_id {
                    out.push(FeedUpdate::ToolDone {
                        session_id: ev.session_id,
                        call_id,
                        status: ev.status.unwrap_or_else(|| "ok".into()),
                        ended_at_ms: ev.ended_at_ms,
                        source,
                    });
                }
            }
            _ => {}
        }
    }
}

fn session_patch(ev: &TelemetryEvent) -> SessionPatch {
    SessionPatch {
        id: ev.session_id.clone(),
        // The Radar uses names such as "Codex Workspace" when it does not know the folder.
        workspace: Some(&ev.workspace_path)
            .filter(|w| w.contains(['/', '\\']))
            .cloned(),
        title: ev.title.clone(),
        title_final: ev.status.as_deref() == Some("title"),
        parent: ev.parent_session_id.clone(),
        api_provider: None,
    }
}

fn tool_draft(ev: TelemetryEvent, source: ToolSource, fallback_key: &str, i: usize) -> FeedDraft {
    let subject = ev.command_summary.as_ref().or(ev.target_path.as_ref());
    let key = match &ev.call_id {
        // Codex runs several commands inside one call.
        Some(id) => format!("call:{id}:{}", subject.map_or("", String::as_str)),
        None => format!("{fallback_key}:{i}"),
    };
    FeedDraft {
        provider: ev.provider,
        session_id: ev.session_id,
        key,
        timestamp: ev.timestamp_ms,
        role: ChatRole::ToolEvent,
        content: ev.detail_redacted.unwrap_or_default(),
        metadata: FeedMetadata {
            model: ev.model,
            tool: Some(ToolInfo {
                name: ev.tool_name.unwrap_or_else(|| "tool".into()),
                call_id: ev.call_id,
                command: ev.command_summary,
                target: ev.target_path,
                action: ev.file_action,
                status: ev.status.unwrap_or_else(|| "ok".into()),
                ended_at_ms: ev.ended_at_ms,
                source,
            }),
            ..Default::default()
        },
    }
}
