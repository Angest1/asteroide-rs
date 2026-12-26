//! Per-session runtime state updates, `waiting_human` state machine, worktree lifecycle,
//! and conversion from `CanonicalTelemetryEvent` to Radar/Feed updates (`ADR-0009`).

use asteroide_domain::radar::{ProviderKind, TokenCounts};
use asteroide_domain::telemetry_hub::{
    sanitize_and_truncate_8kb, sanitize_short_label, CanonicalTelemetryEvent, SemanticState,
    WorktreeInfo,
};
use std::collections::{HashMap, VecDeque};

use crate::telemetry_hub::path_norm::canonical_path_key;
use crate::telemetry_hub::{ResourceNodeKind, SessionResourceNode};

const MAX_RESOURCE_NODES_PER_SESSION: usize = 64;

#[derive(Default)]
pub(super) struct SessionRuntime {
    pub provider: Option<ProviderKind>,
    pub workspace_path: String,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub parent_session_id: Option<String>,
    pub waiting_human: bool,
    pub waiting_human_since_ms: Option<i64>,
    pub waiting_human_total_ms: u64,
    pub model_switches: u32,
    pub compactions: u32,
    pub permission_denials: u32,
    pub tool_failures: u32,
    pub tool_calls: u32,
    pub tokens: TokenCounts,
    pub cost_usd: f64,
    pub subagent_cost_usd: f64,
    pub semantic_state: Option<SemanticState>,
    pub last_activity_ms: i64,
    pub resources: VecDeque<SessionResourceNode>,
}

pub(super) fn sanitize_canonical_event(ev: &mut CanonicalTelemetryEvent) {
    if let Some(detail) = ev.detail_redacted.take() {
        let (clean, cut) = sanitize_and_truncate_8kb(&detail);
        ev.truncated |= cut;
        if !clean.is_empty() {
            ev.detail_redacted = Some(clean);
        }
    }
    if let Some(cmd) = ev.command_summary.take() {
        let (clean, cut) = sanitize_and_truncate_8kb(&cmd);
        ev.truncated |= cut;
        if !clean.is_empty() {
            ev.command_summary = Some(clean);
        }
    }
    for v in [
        &mut ev.model,
        &mut ev.previous_model,
        &mut ev.agent_name,
        &mut ev.tool_name,
        &mut ev.mcp_server,
        &mut ev.context_rule,
        &mut ev.browser_action,
        &mut ev.branch,
    ]
    .into_iter()
    .flatten()
    {
        *v = sanitize_short_label(v, 256);
    }
    if let Some(prog) = &mut ev.mcp_progress {
        prog.progress_token = sanitize_short_label(&prog.progress_token, 128);
        if let Some(msg) = &mut prog.message {
            *msg = sanitize_short_label(msg, 400);
        }
    }
}

pub(super) fn handle_worktree_lifecycle(
    worktrees: &mut HashMap<String, WorktreeInfo>,
    ev: &CanonicalTelemetryEvent,
    now: i64,
) {
    let Some(hook) = ev.hook_event.as_deref() else {
        return;
    };
    let Some(wt_path) = ev.worktree_path.as_deref().filter(|s| !s.is_empty()) else {
        return;
    };
    let wt_key = canonical_path_key(wt_path);
    match hook {
        "WorktreeCreate" => {
            let ws = if ev.workspace_path.is_empty() {
                wt_path.to_string()
            } else {
                ev.workspace_path.clone()
            };
            worktrees.insert(
                wt_key.clone(),
                WorktreeInfo {
                    id: format!("wt:{wt_key}"),
                    workspace_path: ws,
                    worktree_path: wt_path.to_string(),
                    branch: ev.branch.clone(),
                    session_id: ev.session_id.clone(),
                    provider: ev.provider,
                    active: true,
                    created_at_ms: now,
                    removed_at_ms: None,
                },
            );
        }
        "WorktreeRemove" => {
            if let Some(wt) = worktrees.get_mut(&wt_key) {
                wt.active = false;
                wt.removed_at_ms = Some(now);
            }
        }
        _ => {}
    }
}

pub(super) fn update_session_runtime(
    sessions: &mut HashMap<String, SessionRuntime>,
    ev: &CanonicalTelemetryEvent,
    now: i64,
    is_subagent: bool,
) -> Option<String> {
    let sess = sessions.entry(ev.session_id.clone()).or_default();
    sess.provider = Some(ev.provider);
    sess.last_activity_ms = sess.last_activity_ms.max(now);
    if !ev.workspace_path.is_empty() {
        sess.workspace_path = ev.workspace_path.clone();
    }
    if let Some(wt) = &ev.worktree_path {
        sess.worktree_path =
            (ev.hook_event.as_deref() != Some("WorktreeRemove")).then(|| wt.clone());
    }
    if let Some(br) = &ev.branch {
        sess.branch = Some(br.clone());
    }
    if let Some(parent) = &ev.parent_session_id {
        sess.parent_session_id = Some(parent.clone());
    }

    let mut milestone = update_model_and_wait(sess, ev, now);
    milestone = update_health_and_milestones(sess, ev, milestone);
    update_tokens_and_cost(sess, ev, is_subagent);
    record_session_resources(sess, ev, now);
    milestone
}

fn update_model_and_wait(
    sess: &mut SessionRuntime,
    ev: &CanonicalTelemetryEvent,
    now: i64,
) -> Option<String> {
    let mut milestone = None;
    if let Some(model) = &ev.model {
        if sess.model.as_deref().is_some_and(|m| m != model)
            || matches!(
                ev.hook_event.as_deref(),
                Some("PostModelSwitch" | "model_routing")
            )
        {
            sess.model_switches += 1;
            milestone = Some("model_switched".into());
        }
        sess.model = Some(model.clone());
    }

    let enters_wait = ev.semantic_state == SemanticState::WaitingHuman
        || matches!(
            ev.hook_event.as_deref(),
            Some("PermissionRequest" | "Elicitation" | "ask_question")
        );
    let clears_wait = matches!(
        ev.hook_event.as_deref(),
        Some(
            "ElicitationResult"
                | "PermissionDenied"
                | "PostToolUse"
                | "PostToolUseFailure"
                | "Stop"
                | "StopFailure"
                | "Interrupt"
                | "SessionEnd"
        )
    ) || matches!(
        ev.semantic_state,
        SemanticState::Completed
            | SemanticState::Failed
            | SemanticState::PermissionDenied
            | SemanticState::TurnFailed
            | SemanticState::Idle
    );

    if enters_wait {
        if !sess.waiting_human {
            sess.waiting_human = true;
            sess.waiting_human_since_ms = Some(now);
        }
        sess.semantic_state = Some(SemanticState::WaitingHuman);
    } else if clears_wait {
        if sess.waiting_human {
            if let Some(since) = sess.waiting_human_since_ms.take() {
                sess.waiting_human_total_ms = sess
                    .waiting_human_total_ms
                    .saturating_add((now - since).max(0) as u64);
            }
            sess.waiting_human = false;
        }
        sess.semantic_state = Some(ev.semantic_state);
    } else if !sess.waiting_human {
        sess.semantic_state = Some(ev.semantic_state);
    }
    milestone
}

fn update_health_and_milestones(
    sess: &mut SessionRuntime,
    ev: &CanonicalTelemetryEvent,
    mut milestone: Option<String>,
) -> Option<String> {
    match ev.hook_event.as_deref() {
        Some("PostCompact" | "PreCompact") => {
            if ev.hook_event.as_deref() == Some("PostCompact") {
                sess.compactions += 1;
            }
            milestone = Some("compacted".into());
        }
        Some("PermissionDenied") => {
            sess.permission_denials += 1;
            milestone = Some("permission_denied".into());
        }
        Some("tool_output_truncated") => milestone = Some("truncated".into()),
        Some("StopFailure") => milestone = Some("turn_failed".into()),
        Some("WorktreeCreate") => milestone = Some("worktree_created".into()),
        Some("WorktreeRemove") => milestone = Some("worktree_removed".into()),
        Some("PreToolUse" | "beforeShellExecution" | "beforeReadFile" | "beforeMCPExecution") => {
            sess.tool_calls += 1;
        }
        Some("PostToolUseFailure") => sess.tool_failures += 1,
        _ => match ev.semantic_state {
            SemanticState::PermissionDenied => {
                sess.permission_denials += 1;
                milestone = Some("permission_denied".into());
            }
            SemanticState::Compacted => {
                sess.compactions += 1;
                milestone = Some("compacted".into());
            }
            SemanticState::TurnFailed => milestone = Some("turn_failed".into()),
            SemanticState::Failed if ev.tool_name.is_some() => sess.tool_failures += 1,
            _ => {}
        },
    }
    if ev.truncated && milestone.is_none() {
        milestone = Some("truncated".into());
    }
    milestone
}

fn update_tokens_and_cost(
    sess: &mut SessionRuntime,
    ev: &CanonicalTelemetryEvent,
    is_subagent: bool,
) {
    if let Some(tok) = ev.tokens {
        sess.tokens.input_tokens = sess.tokens.input_tokens.saturating_add(tok.input_tokens);
        sess.tokens.output_tokens = sess.tokens.output_tokens.saturating_add(tok.output_tokens);
        sess.tokens.cache_read_tokens = sess
            .tokens
            .cache_read_tokens
            .saturating_add(tok.cache_read_tokens);
        sess.tokens.cache_write_tokens = sess
            .tokens
            .cache_write_tokens
            .saturating_add(tok.cache_write_tokens);
        sess.tokens.reasoning_tokens = sess
            .tokens
            .reasoning_tokens
            .saturating_add(tok.reasoning_tokens);
    }
    if let Some(cost) = ev.cost_usd.filter(|c| *c > 0.0) {
        sess.cost_usd += cost;
        if is_subagent || sess.parent_session_id.is_some() {
            sess.subagent_cost_usd += cost;
        }
    }
}

fn record_session_resources(sess: &mut SessionRuntime, ev: &CanonicalTelemetryEvent, now: i64) {
    let errored = matches!(
        ev.semantic_state,
        SemanticState::Failed | SemanticState::PermissionDenied
    );
    let active = matches!(
        ev.semantic_state,
        SemanticState::Running | SemanticState::Background | SemanticState::WaitingHuman
    );
    let push_unique = |list: &mut VecDeque<SessionResourceNode>, node: SessionResourceNode| {
        if let Some(existing) = list
            .iter_mut()
            .find(|n| n.kind == node.kind && n.label.eq_ignore_ascii_case(&node.label))
        {
            existing.last_seen_ms = existing.last_seen_ms.max(node.last_seen_ms);
            existing.active = node.active;
            existing.errored = existing.errored || node.errored;
            if node.detail.is_some() {
                existing.detail = node.detail;
            }
            return;
        }
        if list.len() >= MAX_RESOURCE_NODES_PER_SESSION {
            list.pop_front();
        }
        list.push_back(node);
    };

    if let Some(server) = &ev.mcp_server {
        push_unique(
            &mut sess.resources,
            SessionResourceNode {
                kind: ResourceNodeKind::McpServer,
                label: server.clone(),
                detail: ev.tool_name.clone(),
                batch_id: ev.batch_id.clone(),
                last_seen_ms: now,
                active,
                errored,
            },
        );
    }
    if let Some(rule) = &ev.context_rule {
        push_unique(
            &mut sess.resources,
            SessionResourceNode {
                kind: ResourceNodeKind::ContextRule,
                label: rule.clone(),
                detail: ev.detail_redacted.clone(),
                batch_id: None,
                last_seen_ms: now,
                active: false,
                errored: false,
            },
        );
    }
    if let Some(browser) = &ev.browser_action {
        push_unique(
            &mut sess.resources,
            SessionResourceNode {
                kind: ResourceNodeKind::Browser,
                label: browser.clone(),
                detail: ev.detail_redacted.clone(),
                batch_id: ev.batch_id.clone(),
                last_seen_ms: now,
                active,
                errored,
            },
        );
    }
    if let Some(batch) = ev.batch_id.as_ref().or(ev.task_id.as_ref()) {
        push_unique(
            &mut sess.resources,
            SessionResourceNode {
                kind: ResourceNodeKind::TaskBatch,
                label: batch.clone(),
                detail: ev.tool_name.clone().or_else(|| ev.detail_redacted.clone()),
                batch_id: Some(batch.clone()),
                last_seen_ms: now,
                active,
                errored,
            },
        );
    }
}
