//! Strict stdio JSON-RPC 2.0 MCP server (Modern 2026-07-28 + Legacy 2025-11-25..2024-11-05)
//! and Claude Code stdio permission-bridge.

use asteroide_domain::config::{AgentId, GateConfig, GateMode, Role, StageCondition};
use asteroide_domain::radar::ProviderKind;
use asteroide_domain::security::redact_secrets;
use asteroide_orchestrator::{CreateTaskOptions, Orchestrator};
use asteroide_radar::RadarService;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpEra {
    Unknown,
    Modern,
    Legacy,
}

#[derive(Debug, Clone)]
pub struct McpLifecycle {
    pub era: McpEra,
    pub initialized: bool,
}

impl Default for McpLifecycle {
    fn default() -> Self {
        Self {
            era: McpEra::Unknown,
            initialized: false,
        }
    }
}

pub fn list_tool_descriptors() -> Vec<Value> {
    vec![
        tool(
            "orchestrator_get_config",
            "Get orchestrator configuration",
            true,
        ),
        tool(
            "orchestrator_list_agents",
            "List detected native harness agents",
            true,
        ),
        tool(
            "orchestrator_list_profiles",
            "List configured agent profiles",
            true,
        ),
        tool(
            "orchestrator_set_agent_enabled",
            "Enable or disable an agent",
            false,
        ),
        tool(
            "orchestrator_set_stage_enabled",
            "Enable or disable a pipeline stage",
            false,
        ),
        tool(
            "orchestrator_set_pipeline_preset",
            "Set pipeline preset (direct/standard/planned/full)",
            false,
        ),
        tool(
            "orchestrator_set_stage_condition",
            "Set stage condition (always/on_risk/on_red_checks)",
            false,
        ),
        tool(
            "orchestrator_set_role_profile",
            "Assign a profile to a role",
            false,
        ),
        tool(
            "orchestrator_set_gate",
            "Configure human and consensus gates for a stage",
            false,
        ),
        tool(
            "orchestrator_move_stage",
            "Move a stage in the pipeline order",
            false,
        ),
        tool(
            "orchestrator_run",
            "Create and execute an orchestration task",
            false,
        ),
        tool("orchestrator_status", "Get full system status", true),
        tool(
            "orchestrator_get_task",
            "Get persisted task state by UUID",
            true,
        ),
        tool(
            "orchestrator_get_artifact",
            "Read an allowlisted artifact from a task",
            true,
        ),
        tool(
            "orchestrator_approve",
            "Approve or deny a pending gate/harness request",
            false,
        ),
        tool("orchestrator_interrupt", "Interrupt a running task", false),
        tool(
            "orchestrator_resume",
            "Resume a paused/interrupted task",
            false,
        ),
        tool(
            "orchestrator_reset",
            "Reset a task while preserving audit history",
            false,
        ),
        tool_with(
            "radar_live",
            "What every local agent is doing now: sessions with their phase, running command or file, parent agent, process and tokens. Covers Claude Code, Codex, Antigravity (app and agy CLI), Copilot, Cursor and OpenCode, including CLIs launched by another agent. Command output is never included.",
            json!({
                "provider": { "type": "string", "enum": ["claude", "codex", "antigravity", "copilot", "cursor", "opencode"] },
                "workspace": { "type": "string", "description": "Only sessions whose folder contains this text" }
            }),
            &[],
        ),
        tool_with(
            "radar_session",
            "One session in detail: recent commands, files read or edited with their line ranges, and token counters. Use an id from radar_live.",
            json!({ "sessionId": { "type": "string" } }),
            &["sessionId"],
        ),
        tool_with(
            "radar_usage",
            "Token totals per provider, model and day, from each provider's own local history. The total excludes cache reads, which are reported apart.",
            json!({}),
            &[],
        ),
    ]
}

fn tool_with(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    let mut out = tool(name, description, true);
    out["inputSchema"] =
        json!({ "type": "object", "properties": properties, "required": required });
    out
}

fn tool(name: &str, description: &str, read_only: bool) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object" },
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": false,
            "openWorldHint": false
        }
    })
}

pub async fn dispatch_tool(
    orchestrator: &Arc<Orchestrator>,
    radar: &Arc<RadarService>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let map_err = |e: asteroide_orchestrator::OrchestratorError| redact_secrets(&e.to_string());
    match name {
        "orchestrator_get_config" => Ok(json!(orchestrator.get_config())),
        "orchestrator_list_agents" => Ok(json!(orchestrator.get_agents().await)),
        "orchestrator_list_profiles" => {
            let cfg = orchestrator.get_config();
            Ok(json!({ "profiles": cfg.profiles, "roleProfiles": cfg.role_profiles }))
        }
        "orchestrator_set_agent_enabled" => {
            let agent = args
                .get("agent")
                .and_then(Value::as_str)
                .and_then(AgentId::parse_loose)
                .ok_or("invalid agent")?;
            let enabled = args
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or("missing enabled")?;
            Ok(json!(orchestrator
                .set_agent_enabled(agent, enabled)
                .map_err(map_err)?))
        }
        "orchestrator_set_stage_enabled" => {
            let stage_id = args
                .get("stageId")
                .and_then(Value::as_str)
                .ok_or("missing stageId")?;
            let enabled = args
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or("missing enabled")?;
            Ok(json!(orchestrator
                .set_stage_enabled(stage_id, enabled)
                .map_err(map_err)?))
        }
        "orchestrator_set_pipeline_preset" => {
            let preset = args
                .get("preset")
                .and_then(Value::as_str)
                .ok_or("missing preset")?;
            Ok(json!(orchestrator
                .set_pipeline_preset(preset)
                .map_err(map_err)?))
        }
        "orchestrator_set_stage_condition" => {
            let stage_id = args
                .get("stageId")
                .and_then(Value::as_str)
                .ok_or("missing stageId")?;
            let when: StageCondition =
                serde_json::from_value(args.get("when").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            Ok(json!(orchestrator
                .set_stage_condition(stage_id, when)
                .map_err(map_err)?))
        }
        "orchestrator_set_role_profile" => {
            let role: Role =
                serde_json::from_value(args.get("role").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let profile_id = args
                .get("profileId")
                .and_then(Value::as_str)
                .ok_or("missing profileId")?;
            Ok(json!(orchestrator
                .set_role_profile(role, profile_id)
                .map_err(map_err)?))
        }
        "orchestrator_set_gate" => {
            let stage_id = args
                .get("stageId")
                .and_then(Value::as_str)
                .ok_or("missing stageId")?;
            let human: GateMode =
                serde_json::from_value(args.get("human").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let consensus: GateMode =
                serde_json::from_value(args.get("consensus").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            Ok(json!(orchestrator
                .update_gate(
                    stage_id,
                    GateConfig {
                        human,
                        consensus,
                        review: None
                    }
                )
                .map_err(map_err)?))
        }
        "orchestrator_move_stage" => {
            let stage_id = args
                .get("stageId")
                .and_then(Value::as_str)
                .ok_or("missing stageId")?;
            let before = args.get("beforeStageId").and_then(Value::as_str);
            Ok(json!(orchestrator
                .move_stage(stage_id, before)
                .map_err(map_err)?))
        }
        "orchestrator_run" => {
            let prompt = args
                .get("prompt")
                .and_then(Value::as_str)
                .ok_or("missing prompt")?;
            let use_worktree = args
                .get("useWorktree")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(json!(orchestrator
                .create_task(
                    prompt,
                    CreateTaskOptions {
                        use_worktree,
                        ..Default::default()
                    }
                )
                .await
                .map_err(map_err)?))
        }
        "orchestrator_status" => Ok(json!(orchestrator
            .get_system_status()
            .await
            .map_err(map_err)?)),
        "orchestrator_get_task" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            Ok(json!(orchestrator.get_task(task_id).map_err(map_err)?))
        }
        "orchestrator_get_artifact" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            let artifact_id = args
                .get("artifactId")
                .and_then(Value::as_str)
                .ok_or("missing artifactId")?;
            orchestrator
                .get_artifact(task_id, artifact_id)
                .map_err(map_err)
        }
        "orchestrator_approve" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            let approval_id = args
                .get("approvalId")
                .and_then(Value::as_str)
                .ok_or("missing approvalId")?;
            let decision = args
                .get("decision")
                .and_then(Value::as_str)
                .ok_or("missing decision")?;
            Ok(json!(orchestrator
                .approve(task_id, approval_id, decision)
                .map_err(map_err)?))
        }
        "orchestrator_interrupt" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            Ok(json!(orchestrator.interrupt(task_id).map_err(map_err)?))
        }
        "orchestrator_resume" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            Ok(json!(orchestrator.resume(task_id).map_err(map_err)?))
        }
        "orchestrator_reset" => {
            let task_id = args
                .get("taskId")
                .and_then(Value::as_str)
                .ok_or("missing taskId")?;
            Ok(json!(orchestrator.reset(task_id).map_err(map_err)?))
        }
        "radar_live" => {
            let provider = match args.get("provider").and_then(Value::as_str) {
                Some(raw) => Some(ProviderKind::from_str_id(raw).ok_or("invalid provider")?),
                None => None,
            };
            let workspace = args.get("workspace").and_then(Value::as_str);
            radar.refresh_now();
            let snap = radar
                .get_snapshot("live", true, provider, workspace)
                .map_err(|e| redact_secrets(&e.to_string()))?;
            Ok(json!({
                "generatedAtMs": snap.generated_at_ms,
                "sessions": snap.sessions,
                "running": snap.recent_events.iter().filter(|e| e.is_running()).collect::<Vec<_>>(),
                "collisions": snap.collisions,
            }))
        }
        "radar_session" => {
            let id = args
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or("missing sessionId")?;
            radar
                .get_session_detail(id)
                .map_err(|e| redact_secrets(&e.to_string()))?
                .map(|d| json!(d))
                .ok_or_else(|| "Radar session not found".into())
        }
        "radar_usage" => radar
            .usage_report()
            .map(|r| json!(r))
            .map_err(|e| redact_secrets(&e.to_string())),
        _ => Err(format!("Unknown tool: {}", name)),
    }
}

pub async fn handle_mcp_message(
    raw: Value,
    orchestrator: &Arc<Orchestrator>,
    radar: &Arc<RadarService>,
    lifecycle: &mut McpLifecycle,
) -> Option<Value> {
    let id = raw.get("id").cloned();
    if raw.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "error": { "code": -32600, "message": "Invalid JSON-RPC message." }
        }));
    }
    let Some(method) = raw.get("method").and_then(Value::as_str) else {
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id.unwrap_or(Value::Null),
            "error": { "code": -32600, "message": "Missing method." }
        }));
    };
    let params = raw.get("params").cloned().unwrap_or_else(|| json!({}));
    let modern_ver = params
        .pointer("/_meta/io.modelcontextprotocol~1protocolVersion")
        .and_then(Value::as_str);
    let is_modern = modern_ver.map(|v| v.starts_with("2026-")).unwrap_or(false);
    if is_modern {
        lifecycle.era = McpEra::Modern;
    } else if method == "initialize" {
        lifecycle.era = McpEra::Legacy;
    }

    let ok = |result: Value| {
        id.clone()
            .map(|req_id| json!({ "jsonrpc": "2.0", "id": req_id, "result": result }))
    };
    let fail = |code: i32, msg: &str| {
        id.clone().map(|req_id| {
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": code, "message": redact_secrets(msg) }
            })
        })
    };

    if method == "server/discover" {
        if !is_modern || modern_ver != Some("2026-07-28") {
            return fail(-32022, "Unsupported protocol version.");
        }
        return ok(json!({
            "resultType": "complete",
            "supportedVersions": ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
            "capabilities": { "tools": { "listChanged": false } },
            "_meta": { "io.modelcontextprotocol/serverInfo": { "name": "asteroide-rs", "version": "0.1.0" } },
            "instructions": "Local SWE Orchestrator control plane. Task gates and native harness approvals are independent."
        }));
    }

    if method == "initialize" {
        if is_modern {
            return fail(
                -32601,
                "Modern MCP uses server/discover instead of initialize.",
            );
        }
        lifecycle.era = McpEra::Legacy;
        lifecycle.initialized = false;
        return ok(json!({
            "protocolVersion": "2025-11-25",
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "asteroide-rs", "version": "0.1.0" }
        }));
    }

    if method == "notifications/initialized" {
        lifecycle.initialized = true;
        return None;
    }

    if lifecycle.era == McpEra::Unknown {
        return fail(-32002, "Call initialize or server/discover first.");
    }
    if lifecycle.era == McpEra::Legacy && !lifecycle.initialized {
        return fail(-32002, "Legacy MCP server not yet initialized.");
    }

    match method {
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({ "tools": list_tool_descriptors() })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return fail(-32602, "Missing tool name.");
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match dispatch_tool(orchestrator, radar, name, &args).await {
                Ok(result) => ok(json!({
                    "content": [{ "type": "text", "text": serde_json::to_string_pretty(&result).unwrap_or_default() }],
                    "isError": false
                })),
                Err(err) => ok(json!({
                    "content": [{ "type": "text", "text": err }],
                    "isError": true
                })),
            }
        }
        _ => fail(-32601, &format!("Method not found: {}", method)),
    }
}

/// Serve JSON-RPC 2.0 MCP over stdio cleanly (zero non-JSON stdout noise).
pub async fn serve_mcp_stdio(
    orchestrator: Arc<Orchestrator>,
    radar: Arc<RadarService>,
) -> std::io::Result<()> {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut lines = BufReader::new(stdin).lines();
    let mut lifecycle = McpLifecycle::default();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": "Parse error" }
                });
                stdout.write_all(err.to_string().as_bytes()).await?;
                stdout.write_all(b"\n").await?;
                stdout.flush().await?;
                continue;
            }
        };
        if let Some(resp) = handle_mcp_message(parsed, &orchestrator, &radar, &mut lifecycle).await
        {
            stdout.write_all(resp.to_string().as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

/// Claude Code stdio MCP permission-prompt bridge (`permission-bridge` subcommand).
pub async fn serve_permission_bridge_stdio() -> std::io::Result<()> {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut lines = BufReader::new(stdin).lines();

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = req.get("id").cloned();
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let response = match method {
            "initialize" => id.map(|req_id| {
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": { "name": "asteroide-permission-bridge", "version": "0.1.0" }
                    }
                })
            }),
            "tools/list" => id.map(|req_id| {
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "tools": [{
                            "name": "approve",
                            "description": "Deny-by-default safe permission prompt bridge",
                            "inputSchema": { "type": "object" }
                        }]
                    }
                })
            }),
            "tools/call" => id.map(|req_id| {
                // Fail-closed: never auto-approve native harness requests through the bridge.
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{ "type": "text", "text": "{\"behavior\":\"deny\",\"message\":\"Approval required in AsteroIDE UI\"}" }]
                    }
                })
            }),
            _ => None,
        };
        if let Some(resp) = response {
            stdout.write_all(resp.to_string().as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}
