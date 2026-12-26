//! Strictly read-only workspace exploration and Git inspection routes.

use asteroide_domain::security::redact_secrets;
use asteroide_workspace::{GitService, SearchOptions, WorkspaceFiles, WorkspaceSearch};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;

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

pub async fn get_workspace_file(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.workspace.get();
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    match WorkspaceFiles::read_file(&root, rel) {
        Ok(file) => Json(file).into_response(),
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
