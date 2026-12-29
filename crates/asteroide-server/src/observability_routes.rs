//! Read-only live observability projections for the right drawer (`D-045`, `D-011`):
//! - `/api/workspace/changes`: live Git diffs + Radar touched-file attribution.
//! - `/api/workspace/terminals`: Radar command executions (metadata only, never raw stdout).

use asteroide_domain::changes::{
    DiffHunk, DiffHunkLine, DiffLineKind, FileChangeStatus, ObservedFileChange,
};
use asteroide_domain::radar::TelemetryEventKind;
use asteroide_domain::security::redact_secrets;
use asteroide_workspace::{compute_file_diff, GitService, WorkspaceFiles};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;

use crate::routes::err_resp;
use crate::AppState;

/// Project of the request: the active one, or another that an agent worked in. Any other folder is
/// refused, because the answer carries the content of its files.
fn changes_root(state: &AppState, asked: Option<&str>) -> Option<PathBuf> {
    let active = state.workspace.get();
    let Some(asked) = asked.map(str::trim).filter(|p| !p.is_empty()) else {
        return Some(active);
    };
    let wanted = std::fs::canonicalize(asked).ok()?;
    std::iter::once(active)
        .chain(
            state
                .radar
                .detected_workspaces()
                .into_iter()
                .map(PathBuf::from),
        )
        .find(|known| std::fs::canonicalize(known).is_ok_and(|path| path == wanted))
}

pub async fn get_workspace_changes(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(root) = changes_root(&state, q.get("workspace").map(String::as_str)) else {
        return err_resp(StatusCode::FORBIDDEN, "workspace_unknown");
    };
    let now_iso = Utc::now().to_rfc3339();
    let session_filter = q.get("sessionId").map(String::as_str);

    let mut attribution: HashMap<String, (String, String)> = HashMap::new();
    if let Ok(snap) = state.radar.get_snapshot("24h", false, None, None) {
        let root_norm = root
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        for ev in snap.recent_events.iter().rev() {
            if let Some(sid) = session_filter {
                if ev.session_id != sid {
                    continue;
                }
            }
            if let Some(fp) = &ev.target_path {
                let norm = fp.replace('\\', "/");
                let rel = norm
                    .to_ascii_lowercase()
                    .strip_prefix(&root_norm)
                    .map(|rest| {
                        norm[norm.len() - rest.len()..]
                            .trim_start_matches('/')
                            .to_string()
                    })
                    .unwrap_or(norm);
                attribution
                    .entry(rel)
                    .or_insert_with(|| (ev.provider.as_str().to_string(), ev.session_id.clone()));
            }
        }
    }

    let mut files = Vec::new();
    let mut total_additions = 0usize;
    let mut total_deletions = 0usize;
    let mut is_repo = false;

    if let Ok(git_st) = GitService::status(&root).await {
        is_repo = git_st.is_repo;
        if is_repo {
            for f in git_st.files.into_iter().take(60) {
                let status = if f.untracked {
                    FileChangeStatus::Untracked
                } else if f.index == "A" || f.worktree == "A" {
                    FileChangeStatus::Added
                } else if f.index == "D" || f.worktree == "D" {
                    FileChangeStatus::Deleted
                } else if f.index == "R" || f.worktree == "R" {
                    FileChangeStatus::Renamed
                } else {
                    FileChangeStatus::Modified
                };

                let (additions, deletions, hunks, latest_diff) = if f.untracked {
                    match WorkspaceFiles::read_file(&root, &f.path) {
                        Ok(fc) if !fc.binary => {
                            let summary = compute_file_diff(&f.path, "", &fc.content);
                            (
                                summary.additions,
                                summary.deletions,
                                summary.hunks,
                                redact_secrets(&summary.unified),
                            )
                        }
                        _ => (0, 0, Vec::new(), String::new()),
                    }
                } else {
                    let raw_diff = GitService::diff(&root, &f.path, "head")
                        .await
                        .unwrap_or_default();
                    let safe_diff = redact_secrets(&raw_diff);
                    let hunks = parse_unified_hunks(&safe_diff);
                    let add = if f.additions > 0 {
                        f.additions
                    } else {
                        count_diff_lines(&hunks, DiffLineKind::Add)
                    };
                    let del = if f.deletions > 0 {
                        f.deletions
                    } else {
                        count_diff_lines(&hunks, DiffLineKind::Del)
                    };
                    (add, del, hunks, safe_diff)
                };

                total_additions += additions;
                total_deletions += deletions;
                let (provider, session_id) = attribution
                    .get(&f.path)
                    .map(|(p, s)| (Some(p.clone()), Some(s.clone())))
                    .unwrap_or((None, None));
                files.push(ObservedFileChange {
                    path: f.path,
                    status,
                    old_path: None,
                    additions,
                    deletions,
                    hunks,
                    latest_diff,
                    last_updated: now_iso.clone(),
                    provider,
                    session_id,
                });
            }
        }
    }

    Json(json!({
        "workspacePath": root.to_string_lossy(),
        "isRepo": is_repo,
        "totalFiles": files.len(),
        "totalAdditions": total_additions,
        "totalDeletions": total_deletions,
        "files": files,
        "lastUpdated": now_iso,
    }))
    .into_response()
}

pub async fn get_workspace_terminals(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let window = q.get("window").map(String::as_str).unwrap_or("24h");
    let session_filter = q.get("sessionId").map(String::as_str);
    let snap = match state.radar.get_snapshot(window, false, None, None) {
        Ok(s) => s,
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    };

    // Latest first, so the limit leaves out the oldest ones.
    let mut processes = Vec::new();
    for ev in &snap.recent_events {
        if ev.kind != TelemetryEventKind::CommandExec {
            continue;
        }
        if let Some(sid) = session_filter {
            if ev.session_id != sid {
                continue;
            }
        }
        let Some(cmd) = ev
            .command_summary
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            continue;
        };
        let ts_iso = DateTime::from_timestamp_millis(ev.timestamp_ms)
            .map(|dt| dt.to_rfc3339())
            .unwrap_or_default();
        let status = ev.status.clone().unwrap_or_else(|| "completed".to_string());
        let id = ev
            .call_id
            .clone()
            .unwrap_or_else(|| format!("{}:{}", ev.session_id, ev.timestamp_ms));
        let duration_ms = ev.ended_at_ms.map(|end| (end - ev.timestamp_ms).max(0));
        processes.push(json!({
            "id": id,
            "processId": id,
            "command": redact_secrets(cmd),
            "provider": ev.provider.as_str(),
            "sessionId": ev.session_id,
            "workspacePath": ev.workspace_path,
            "status": status,
            "startedAt": ts_iso,
            "timestampMs": ev.timestamp_ms,
            "durationMs": duration_ms,
            "summary": ev.detail_redacted.as_deref().map(redact_secrets),
        }));
        if processes.len() >= 100 {
            break;
        }
    }
    Json(json!({
        "terminals": processes,
        "processes": processes
    }))
    .into_response()
}

fn count_diff_lines(hunks: &[DiffHunk], kind: DiffLineKind) -> usize {
    hunks
        .iter()
        .flat_map(|h| h.lines.iter())
        .filter(|l| l.kind == kind)
        .count()
}

fn parse_unified_hunks(diff: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();
    let mut current: Option<DiffHunk> = None;
    let mut old_ln = 0usize;
    let mut new_ln = 0usize;

    for line in diff.lines() {
        if line.starts_with("@@ ") {
            if let Some(h) = current.take() {
                hunks.push(h);
            }
            let (os, ol, ns, nl) = parse_hunk_header(line);
            old_ln = os;
            new_ln = ns;
            current = Some(DiffHunk {
                old_start: os,
                old_lines: ol,
                new_start: ns,
                new_lines: nl,
                header: line.to_string(),
                lines: Vec::new(),
            });
            continue;
        }
        let Some(hunk) = current.as_mut() else {
            continue;
        };
        if let Some(rest) = line.strip_prefix('+') {
            hunk.lines.push(DiffHunkLine {
                kind: DiffLineKind::Add,
                text: rest.to_string(),
                old_line_number: None,
                new_line_number: Some(new_ln),
            });
            new_ln += 1;
        } else if let Some(rest) = line.strip_prefix('-') {
            hunk.lines.push(DiffHunkLine {
                kind: DiffLineKind::Del,
                text: rest.to_string(),
                old_line_number: Some(old_ln),
                new_line_number: None,
            });
            old_ln += 1;
        } else if let Some(rest) = line.strip_prefix(' ') {
            hunk.lines.push(DiffHunkLine {
                kind: DiffLineKind::Context,
                text: rest.to_string(),
                old_line_number: Some(old_ln),
                new_line_number: Some(new_ln),
            });
            old_ln += 1;
            new_ln += 1;
        }
    }
    if let Some(h) = current {
        hunks.push(h);
    }
    hunks
}

fn parse_hunk_header(header: &str) -> (usize, usize, usize, usize) {
    let parts: Vec<&str> = header.split_whitespace().collect();
    let parse_range = |tok: &str| -> (usize, usize) {
        let clean = tok.trim_start_matches(['-', '+']);
        let mut it = clean.split(',');
        let start = it.next().and_then(|v| v.parse().ok()).unwrap_or(1);
        let len = it.next().and_then(|v| v.parse().ok()).unwrap_or(1);
        (start, len)
    };
    let (os, ol) = parts.get(1).map(|s| parse_range(s)).unwrap_or((1, 0));
    let (ns, nl) = parts.get(2).map(|s| parse_range(s)).unwrap_or((1, 0));
    (os, ol, ns, nl)
}
