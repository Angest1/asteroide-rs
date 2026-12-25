use asteroide_domain::config::{
    AgentId, GateConfig, GateMode, ProfileConfig, Role, StageCondition,
};
use asteroide_domain::radar::{ProviderKind, RadarConfig};
use asteroide_domain::security::redact_secrets;
use asteroide_domain::task::TaskMode;
use asteroide_orchestrator::ChatRequestOptions;
use asteroide_store::RadarHistoryQuery;
use asteroide_workspace::{GitService, SearchOptions, WorkspaceFiles, WorkspaceSearch};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::stream::Stream;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::time::Duration;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use crate::AppState;

pub(crate) fn err_resp(status: StatusCode, msg: impl std::fmt::Display) -> Response {
    (
        status,
        Json(json!({ "error": redact_secrets(&msg.to_string()) })),
    )
        .into_response()
}

pub async fn health(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "engine": "asteroide-rs",
        "version": env!("CARGO_PKG_VERSION"),
        "defaultMode": state.default_mode
    }))
}

pub async fn get_state(State(state): State<AppState>) -> Response {
    match state.orchestrator.get_system_status().await {
        Ok(status) => Json(json!({
            "apiVersion": 5,
            "assets": env!("CARGO_PKG_VERSION"),
            "defaultMode": state.default_mode,
            "config": status.config,
            "workspacePath": status.workspace_path,
            "agents": status.agents,
            "profiles": status.profiles,
            "tasks": status.tasks,
            "activeRuns": status.active_runs
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_metrics(State(state): State<AppState>) -> Response {
    match state.orchestrator.get_metrics() {
        Ok(m) => Json(m).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_logs() -> impl IntoResponse {
    Json(json!({ "logs": [] }))
}

pub async fn get_models(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let refresh = q.get("refresh").map(|v| v == "1").unwrap_or(false);
    Json(state.orchestrator.get_model_catalogs(refresh).await)
}

pub async fn get_profiles(State(state): State<AppState>) -> impl IntoResponse {
    let cfg = state.orchestrator.get_config();
    Json(json!({
        "profiles": cfg.profiles,
        "roleProfiles": cfg.role_profiles
    }))
}

pub async fn orchestrator_sse(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.orchestrator.events().subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(ev) => Some(Ok(Event::default()
            .event(ev.event_type.clone())
            .data(serde_json::to_string(&ev).unwrap_or_default()))),
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPayload {
    message: String,
    use_worktree: Option<bool>,
    mode: Option<TaskMode>,
    agent: Option<AgentId>,
    task_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
}

pub async fn post_chat(State(state): State<AppState>, Json(body): Json<ChatPayload>) -> Response {
    match state
        .orchestrator
        .handle_chat(
            &body.message,
            ChatRequestOptions {
                use_worktree: body.use_worktree.unwrap_or(false),
                mode: body.mode,
                agent: body.agent,
                task_id: body.task_id,
                model: body.model,
                effort: body.effort,
            },
        )
        .await
    {
        Ok(res) => (StatusCode::ACCEPTED, Json(res)).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_task(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    match state.orchestrator.get_task(&id) {
        Ok(task) => Json(task).into_response(),
        Err(e) => err_resp(StatusCode::NOT_FOUND, e),
    }
}

pub async fn get_task_changes(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.orchestrator.get_task_changes(&id) {
        Ok(summary) => Json(json!({
            "taskId": summary.task_id,
            "totalFiles": summary.total_files,
            "totalAdditions": summary.total_additions,
            "totalDeletions": summary.total_deletions,
            "files": summary.files,
            "lastUpdated": summary.last_updated,
            "turns": []
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::NOT_FOUND, e),
    }
}

pub async fn get_task_terminals(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.orchestrator.get_task_terminals(&id) {
        Ok(terms) => Json(json!({
            "terminals": terms.processes,
            "processes": terms.processes
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::NOT_FOUND, e),
    }
}

pub async fn get_artifact(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(task_id) = q.get("taskId") else {
        return err_resp(StatusCode::BAD_REQUEST, "missing taskId");
    };
    let Some(artifact_id) = q.get("artifactId") else {
        return err_resp(StatusCode::BAD_REQUEST, "missing artifactId");
    };
    match state.orchestrator.get_artifact(task_id, artifact_id) {
        Ok(val) => Json(val).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_task_action(
    State(state): State<AppState>,
    AxumPath((id, action)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let res = match action.as_str() {
        "approve" => {
            let Some(aid) = body.get("approvalId").and_then(Value::as_str) else {
                return err_resp(StatusCode::BAD_REQUEST, "missing approvalId");
            };
            let Some(dec) = body.get("decision").and_then(Value::as_str) else {
                return err_resp(StatusCode::BAD_REQUEST, "missing decision");
            };
            state.orchestrator.approve(&id, aid, dec)
        }
        "interrupt" => state.orchestrator.interrupt(&id),
        "resume" => state.orchestrator.resume(&id),
        "reset" => state.orchestrator.reset(&id),
        "rename" => {
            let Some(title) = body.get("title").and_then(Value::as_str) else {
                return err_resp(StatusCode::BAD_REQUEST, "missing title");
            };
            state.orchestrator.rename_task(&id, title)
        }
        "archive" => {
            let archived = body
                .get("archived")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            state.orchestrator.set_archived(&id, archived)
        }
        "gate" => {
            let Ok(gate) = serde_json::from_value::<GateConfig>(body) else {
                return err_resp(StatusCode::BAD_REQUEST, "invalid gate payload");
            };
            state.orchestrator.set_task_gate(&id, gate)
        }
        "mode" => {
            let Ok(mode) = serde_json::from_value::<TaskMode>(
                body.get("mode").cloned().unwrap_or(Value::Null),
            ) else {
                return err_resp(StatusCode::BAD_REQUEST, "invalid mode");
            };
            let agent = body
                .get("agent")
                .and_then(|v| serde_json::from_value::<AgentId>(v.clone()).ok());
            state.orchestrator.change_task_mode(&id, mode, agent)
        }
        _ => {
            return err_resp(
                StatusCode::NOT_FOUND,
                format!("unknown task action '{}'", action),
            )
        }
    };

    match res {
        Ok(task) => Json(task).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

// ---------- Config mutations ----------

pub async fn post_config_agent(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(agent) = body
        .get("agent")
        .and_then(Value::as_str)
        .and_then(AgentId::parse_loose)
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid agent");
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing enabled");
    };
    match state.orchestrator.set_agent_enabled(agent, enabled) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_auto_approve(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(agent) = body
        .get("agent")
        .and_then(Value::as_str)
        .and_then(AgentId::parse_loose)
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid agent");
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing enabled");
    };
    match state.orchestrator.set_agent_auto_approve(agent, enabled) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_stage(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(stage_id) = body.get("stageId").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing stageId");
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing enabled");
    };
    match state.orchestrator.set_stage_enabled(stage_id, enabled) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_preset(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(preset) = body.get("preset").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing preset");
    };
    match state.orchestrator.set_pipeline_preset(preset) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_stage_when(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(stage_id) = body.get("stageId").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing stageId");
    };
    let Ok(when) =
        serde_json::from_value::<StageCondition>(body.get("when").cloned().unwrap_or(Value::Null))
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid stage condition");
    };
    match state.orchestrator.set_stage_condition(stage_id, when) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_role(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Ok(role) = serde_json::from_value::<Role>(body.get("role").cloned().unwrap_or(Value::Null))
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid role");
    };
    let Some(pid) = body.get("profileId").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing profileId");
    };
    match state.orchestrator.set_role_profile(role, pid) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_gate(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(stage_id) = body.get("stageId").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing stageId");
    };
    let Ok(human) =
        serde_json::from_value::<GateMode>(body.get("human").cloned().unwrap_or(Value::Null))
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid human gate");
    };
    let Ok(consensus) =
        serde_json::from_value::<GateMode>(body.get("consensus").cloned().unwrap_or(Value::Null))
    else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid consensus gate");
    };
    let review = body
        .get("review")
        .and_then(|v| serde_json::from_value::<GateMode>(v.clone()).ok());
    match state.orchestrator.update_gate(
        stage_id,
        GateConfig {
            human,
            consensus,
            review,
        },
    ) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_move(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(stage_id) = body.get("stageId").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing stageId");
    };
    let before = body.get("beforeStageId").and_then(Value::as_str);
    match state.orchestrator.move_stage(stage_id, before) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_profile_create(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(id) = body.get("id").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing profile id");
    };
    let Ok(profile) = serde_json::from_value::<ProfileConfig>(
        body.get("profile").cloned().unwrap_or(Value::Null),
    ) else {
        return err_resp(StatusCode::BAD_REQUEST, "invalid profile");
    };
    match state.orchestrator.upsert_profile(id, profile) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_config_profile_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let Some(id) = body.get("id").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing profile id");
    };
    match state.orchestrator.delete_profile(id) {
        Ok(cfg) => Json(cfg).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

// ---------- Workspace ----------

pub async fn get_workspace_tree(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let rel = q.get("path").map(String::as_str).unwrap_or("");
    match WorkspaceFiles::list_directory(&root, rel) {
        Ok(listing) => Json(listing).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_workspace_tree_count(State(state): State<AppState>) -> Response {
    let root = state.orchestrator.get_workspace_path();
    match WorkspaceFiles::count_files(&root) {
        Ok(count) => Json(json!({ "count": count })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_workspace_file(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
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
    match state.orchestrator.set_workspace_path(p) {
        Ok(ws) => Json(json!({ "workspacePath": ws })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_workspace_file(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let Some(path) = body.get("path").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing path");
    };
    let Some(content) = body.get("content").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing content");
    };
    match WorkspaceFiles::write_file(&root, path, content) {
        Ok(_) => Json(json!({ "path": path, "content": content })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_workspace_create(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let Some(path) = body.get("path").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing path");
    };
    let kind = body.get("type").and_then(Value::as_str).unwrap_or("file");
    match WorkspaceFiles::create_entry(&root, path, kind) {
        Ok(_) => Json(json!({ "ok": true, "path": path })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_workspace_rename(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let Some(from) = body.get("from").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing from");
    };
    let Some(to) = body.get("to").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing to");
    };
    match WorkspaceFiles::rename_entry(&root, from, to) {
        Ok(_) => Json(json!({ "ok": true, "from": from, "to": to })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_workspace_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let Some(path) = body.get("path").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing path");
    };
    match WorkspaceFiles::delete_entry(&root, path) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_workspace_search(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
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

pub async fn post_workspace_replace(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let root = state.orchestrator.get_workspace_path();
    let Some(query) = body.get("query").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing query");
    };
    let replacement = body
        .get("replacement")
        .and_then(Value::as_str)
        .unwrap_or("");
    let opts = SearchOptions {
        case_sensitive: body
            .get("caseSensitive")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        whole_word: body
            .get("wholeWord")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        regex: body.get("regex").and_then(Value::as_bool).unwrap_or(false),
        include: body
            .get("include")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
        exclude: body
            .get("exclude")
            .and_then(Value::as_str)
            .unwrap_or("")
            .into(),
        max_results: 5000,
    };
    let paths: Option<Vec<String>> = body.get("paths").and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .map(ToString::to_string)
            .collect()
    });
    match WorkspaceSearch::replace(&root, query, replacement, &opts, paths.as_deref()) {
        Ok(res) => Json(res).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

// ---------- Git ----------

pub async fn get_git_status(State(state): State<AppState>) -> Response {
    match GitService::status(&state.orchestrator.get_workspace_path()).await {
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
    match GitService::diff(&state.orchestrator.get_workspace_path(), rel, mode).await {
        Ok(diff) => Json(json!({ "path": rel, "mode": mode, "diff": diff })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn get_git_branches(State(state): State<AppState>) -> Response {
    match GitService::branches(&state.orchestrator.get_workspace_path()).await {
        Ok(b) => Json(b).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_git_branches(State(state): State<AppState>) -> Response {
    get_git_branches(State(state)).await
}

pub async fn post_git_init(State(state): State<AppState>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    if let Err(e) = GitService::init(&ws).await {
        return err_resp(StatusCode::BAD_REQUEST, e);
    }
    get_git_status(State(state)).await
}

pub async fn post_git_stage(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let paths: Vec<String> = body
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    if let Err(e) = GitService::stage(&ws, &paths).await {
        return err_resp(StatusCode::BAD_REQUEST, e);
    }
    get_git_status(State(state)).await
}

pub async fn post_git_unstage(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let paths: Vec<String> = body
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    if let Err(e) = GitService::unstage(&ws, &paths).await {
        return err_resp(StatusCode::BAD_REQUEST, e);
    }
    get_git_status(State(state)).await
}

pub async fn post_git_commit(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let Some(msg) = body.get("message").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing commit message");
    };
    let all = body.get("all").and_then(Value::as_bool).unwrap_or(false);
    let amend = body.get("amend").and_then(Value::as_bool).unwrap_or(false);
    match GitService::commit(&ws, msg, all, amend).await {
        Ok(out) => {
            let status = GitService::status(&ws).await.ok();
            Json(json!({ "output": out, "status": status })).into_response()
        }
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_git_log(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
    match GitService::log(&ws, limit).await {
        Ok(commits) => Json(json!({ "commits": commits })).into_response(),
        Err(e) => err_resp(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn post_git_checkout(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let Some(branch) = body.get("branch").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing branch");
    };
    if let Err(e) = GitService::checkout(&ws, branch).await {
        return err_resp(StatusCode::BAD_REQUEST, e);
    }
    get_git_status(State(state)).await
}

pub async fn post_git_branch_create(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let ws = state.orchestrator.get_workspace_path();
    let Some(name) = body.get("name").and_then(Value::as_str) else {
        return err_resp(StatusCode::BAD_REQUEST, "missing branch name");
    };
    let from = body.get("from").and_then(Value::as_str);
    if let Err(e) = GitService::create_branch(&ws, name, from).await {
        return err_resp(StatusCode::BAD_REQUEST, e);
    }
    get_git_status(State(state)).await
}

// ---------- Live Multi-Provider Radar ----------

pub async fn get_radar_snapshot(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let window = q.get("window").map(String::as_str).unwrap_or("live");
    let live_only = q
        .get("liveOnly")
        .map(|v| matches!(v.as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(window == "live");
    let provider = q.get("provider").and_then(|p| ProviderKind::from_str_id(p));
    let workspace = q.get("workspace").map(String::as_str);
    match state
        .radar
        .get_snapshot(window, live_only, provider, workspace)
    {
        Ok(snap) => Json(snap).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn radar_sse(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.radar.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(delta) => Some(Ok(Event::default()
            .event(delta.kind.clone())
            .data(serde_json::to_string(&delta).unwrap_or_default()))),
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
}

pub async fn get_radar_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state.radar.get_session_detail(&id) {
        Ok(Some(detail)) => Json(detail).into_response(),
        Ok(None) => err_resp(StatusCode::NOT_FOUND, "Radar session not found"),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_radar_history(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let query = RadarHistoryQuery {
        from_ms: q.get("from").and_then(|v| v.parse::<i64>().ok()),
        to_ms: q.get("to").and_then(|v| v.parse::<i64>().ok()),
        provider: q.get("provider").and_then(|p| ProviderKind::from_str_id(p)),
        workspace_contains: q.get("workspace").cloned(),
        session_id: q.get("sessionId").cloned(),
        running_only: false,
        limit: q
            .get("limit")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(500),
    };
    match state.radar.query_history(&query) {
        Ok(events) => Json(json!({ "events": events })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

/// Token totals of every provider, from their own local history.
pub async fn get_usage(State(state): State<AppState>) -> Response {
    // Adds up the whole ledger: blocking work.
    let radar = state.radar.clone();
    match tokio::task::spawn_blocking(move || radar.usage_report()).await {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(e)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn get_radar_sources(State(state): State<AppState>) -> Response {
    match state.radar.get_sources() {
        Ok(sources) => Json(json!({
            "sources": sources,
            "config": state.radar.get_config()
        }))
        .into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

pub async fn post_radar_config(
    State(state): State<AppState>,
    Json(body): Json<RadarConfig>,
) -> impl IntoResponse {
    let updated = state.radar.update_config(body);
    Json(updated)
}

pub async fn post_radar_clear(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    if body.get("confirm").and_then(Value::as_bool) != Some(true) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "Explicit confirm: true is required to clear Radar history.",
        );
    }
    match state.radar.clear_history() {
        Ok(()) => Json(json!({ "cleared": true })).into_response(),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}
