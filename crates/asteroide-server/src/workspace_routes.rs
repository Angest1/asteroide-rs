//! Strictly read-only workspace exploration and Git inspection routes.

use asteroide_domain::security::{contain_path, redact_secrets};
use asteroide_workspace::{
    is_sensitive_path, GitService, SearchOptions, WorkspaceFiles, WorkspaceSearch,
};
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::routes::err_resp;
use crate::AppState;

pub async fn get_workspace_tree(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.workspace.get();
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    match WorkspaceFiles::list_directory(&root, rel) {
        Ok(listing) => Json(listing).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_workspace_tree_count(State(state): State<AppState>) -> Response {
    let root = state.workspace.get();
    match WorkspaceFiles::count_files(&root) {
        Ok(count) => Json(json!({ "count": count })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Converts Git Bash / MSYS2 paths (`/c/foo` -> `C:/foo`) on Windows so agent traces resolve cleanly.
fn normalize_client_path(raw: &str) -> String {
    let trimmed = raw.trim();
    #[cfg(windows)]
    {
        let bytes = trimmed.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b'/'
        {
            let drive = (bytes[1] as char).to_ascii_uppercase();
            return format!("{drive}:/{}", &trimmed[3..]);
        }
    }
    trimmed.to_string()
}

fn resolve_relative_across_workspaces(
    state: &AppState,
    rel: &str,
) -> Result<PathBuf, (StatusCode, String)> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "missing path".into()));
    }
    let root = state.workspace.get();
    if let Ok(found) = contain_path(&root, Path::new(trimmed)) {
        return Ok(found);
    }
    for ws in state.radar.detected_workspaces() {
        if let Ok(found) = contain_path(Path::new(&ws), Path::new(trimmed)) {
            return Ok(found);
        }
    }
    Err((StatusCode::NOT_FOUND, "file_not_found".into()))
}

fn resolve_observed_path(state: &AppState, raw: &str) -> Result<PathBuf, (StatusCode, String)> {
    let normalized = normalize_client_path(raw);
    if normalized.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "missing path".into()));
    }
    let candidate = Path::new(&normalized);
    if !candidate.is_absolute() {
        return resolve_relative_across_workspaces(state, &normalized);
    }
    let canonical = std::fs::canonicalize(candidate)
        .map_err(|_| (StatusCode::NOT_FOUND, "file_gone".into()))?;
    if is_sensitive_path(&canonical) {
        return Err((
            StatusCode::FORBIDDEN,
            "access to credential or secret files is forbidden".into(),
        ));
    }
    // 1. Inside active workspace
    if let Ok(active_root) = std::fs::canonicalize(state.workspace.get()) {
        if canonical.starts_with(&active_root) {
            return Ok(canonical);
        }
    }
    // 2. Inside any detected Radar workspace
    for ws in state.radar.detected_workspaces() {
        if let Ok(ws_root) = std::fs::canonicalize(Path::new(&ws)) {
            if canonical.starts_with(&ws_root) {
                return Ok(canonical);
            }
        }
    }
    // 3. Explicitly observed by an agent in radar.db (e.g. screenshots/artifacts viewed by the agent)
    if state
        .radar
        .db()
        .has_observed_file(&canonical)
        .unwrap_or(false)
    {
        return Ok(canonical);
    }
    Err((
        StatusCode::FORBIDDEN,
        "path is outside inspected workspaces and not observed by any agent".into(),
    ))
}

pub async fn get_workspace_file(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if let Some(obs) = q.get("observed").filter(|s| !s.trim().is_empty()) {
        return match resolve_observed_path(&state, obs) {
            Ok(canonical) => match WorkspaceFiles::read_observed_file(&canonical) {
                Ok(file) => Json(file).into_response(),
                Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
            },
            Err((code, msg)) => err_resp(code, msg),
        };
    }
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    match resolve_relative_across_workspaces(&state, rel) {
        Ok(canonical) => match WorkspaceFiles::read_observed_file(&canonical) {
            Ok(file) => Json(file).into_response(),
            Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
        },
        Err((code, msg)) => err_resp(code, msg),
    }
}

pub async fn get_workspace_media(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let target = if let Some(obs) = q.get("observed").filter(|s| !s.trim().is_empty()) {
        match resolve_observed_path(&state, obs) {
            Ok(c) => c,
            Err((code, msg)) => return err_resp(code, msg),
        }
    } else {
        let rel = q.get("path").map(String::as_str).unwrap_or("");
        match resolve_relative_across_workspaces(&state, rel) {
            Ok(c) => c,
            Err((code, msg)) => return err_resp(code, msg),
        }
    };

    match WorkspaceFiles::read_media_bytes(&target) {
        Ok((mime, bytes)) => {
            let mut resp = (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, HeaderValue::from_static(mime)),
                    (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
                    (
                        header::X_CONTENT_TYPE_OPTIONS,
                        HeaderValue::from_static("nosniff"),
                    ),
                ],
                bytes,
            )
                .into_response();
            if mime == "image/svg+xml" {
                resp.headers_mut().insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static("sandbox"),
                );
            }
            resp
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_workspace_select(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(p) = body.get("workspacePath").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing workspacePath");
    };
    match state.workspace.select(p) {
        Ok(ws) => {
            let ws_str = ws.to_string_lossy().into_owned();
            state.logs.info(
                "workspace",
                format!("Switched inspected workspace to {ws_str}"),
            );
            Json(json!({ "workspacePath": ws_str })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_workspace_search(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.workspace.get();
    let query = q.get("q").map(String::as_str).unwrap_or("");
    let flag = |k: &str| {
        q.get(k)
            .map(|v| matches!(v.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false)
    };
    let opts = SearchOptions {
        case_sensitive: flag("case"),
        whole_word: flag("word"),
        regex: flag("regex"),
        include: q.get("include").cloned().unwrap_or_default(),
        exclude: q.get("exclude").cloned().unwrap_or_default(),
        max_results: q
            .get("max")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(2000),
    };
    match WorkspaceSearch::search(&root, query, &opts) {
        Ok(res) => Json(res).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_status(State(state): State<AppState>) -> Response {
    match GitService::status(&state.workspace.get()).await {
        Ok(st) => Json(st).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_diff(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    let mode = q.get("mode").map(String::as_str).unwrap_or("worktree");
    match GitService::diff(&state.workspace.get(), rel, mode).await {
        Ok(diff) => Json(json!({
            "path": rel,
            "mode": mode,
            "diff": redact_secrets(&diff)
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_branches(State(state): State<AppState>) -> Response {
    match GitService::branches(&state.workspace.get()).await {
        Ok(b) => Json(b).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_log(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    match GitService::log(&state.workspace.get(), limit).await {
        Ok(commits) => Json(json!({ "commits": commits })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_commit_files(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(hash) = q.get("hash").map(String::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing hash");
    };
    match GitService::commit_files(&state.workspace.get(), hash).await {
        Ok(files) => Json(json!({ "files": files })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_show_commit(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(hash) = q.get("hash").map(String::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing hash");
    };
    match GitService::show_commit(&state.workspace.get(), hash).await {
        Ok(diff) => Json(json!({ "hash": hash, "diff": diff })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}
