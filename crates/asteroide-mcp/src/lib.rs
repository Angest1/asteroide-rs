//! Strict read-only stdio JSON-RPC 2.0 MCP server (Modern 2026-07-28 + Legacy 2025-11-25..2024-11-05)
//! exposing strictly read-only Live Agent Radar tools (`D-043`).

use asteroide_domain::radar::ProviderKind;
use asteroide_domain::security::redact_secrets;
use asteroide_radar::RadarService;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const PROTOCOL_MODERN: &str = "2026-07-28";
const PROTOCOL_LEGACY: &str = "2025-11-25";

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
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required
        },
        "annotations": {
            "readOnlyHint": true,
            "destructiveHint": false,
            "openWorldHint": false
        }
    })
}

pub async fn dispatch_tool(
    radar: &Arc<RadarService>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    match name {
        "radar_live" => {
            let provider = match args.get("provider").and_then(Value::as_str) {
                Some(raw) if !raw.trim().is_empty() => Some(
                    ProviderKind::from_str_id(raw)
                        .ok_or_else(|| format!("unknown provider '{}'", raw))?,
                ),
                _ => None,
            };
            let workspace = args.get("workspace").and_then(Value::as_str);
            let snap = radar
                .get_snapshot("live", true, provider, workspace)
                .map_err(|e| redact_secrets(&e.to_string()))?;
            let running: Vec<Value> = snap
                .recent_events
                .iter()
                .filter(|e| e.status.as_deref() == Some("running"))
                .map(|e| {
                    json!({
                        "sessionId": e.session_id,
                        "provider": e.provider,
                        "callId": e.call_id,
                        "command": e.command_summary,
                        "file": e.target_path,
                        "timestampMs": e.timestamp_ms,
                    })
                })
                .collect();
            Ok(json!({
                "windowLabel": snap.window_label,
                "stats": snap.stats,
                "sessions": snap.sessions,
                "running": running,
                "collisions": snap.collisions,
            }))
        }
        "radar_session" => {
            let id = args
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or("missing sessionId")?;
            let detail = radar
                .get_session_detail(id)
                .map_err(|e| redact_secrets(&e.to_string()))?
                .ok_or_else(|| format!("session '{}' not found", id))?;
            Ok(json!(detail))
        }
        "radar_usage" => {
            let radar = radar.clone();
            let report = tokio::task::spawn_blocking(move || radar.usage_report())
                .await
                .map_err(|e| redact_secrets(&e.to_string()))?
                .map_err(|e| redact_secrets(&e.to_string()))?;
            Ok(json!(report))
        }
        _ => Err(format!("unknown read-only MCP tool '{}'", name)),
    }
}

pub async fn handle_mcp_message(
    msg: Value,
    radar: &Arc<RadarService>,
    lifecycle: &mut McpLifecycle,
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    if method == "notifications/initialized" || method == "notifications/cancelled" {
        return None;
    }

    if method == "server/discover" {
        lifecycle.era = McpEra::Modern;
        lifecycle.initialized = true;
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "resultType": "complete",
                "protocolVersion": PROTOCOL_MODERN,
                "serverInfo": {
                    "name": "asteroide-radar",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": { "tools": { "listChanged": false } }
            }
        }));
    }

    if method == "initialize" {
        lifecycle.era = McpEra::Legacy;
        lifecycle.initialized = true;
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": PROTOCOL_LEGACY,
                "serverInfo": {
                    "name": "asteroide-radar",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": { "tools": { "listChanged": false } }
            }
        }));
    }

    if !lifecycle.initialized {
        return Some(rpc_error(
            id,
            -32002,
            "Server not initialized (call server/discover or initialize first)",
        ));
    }

    match method {
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": list_tool_descriptors() }
        })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "missing tool name"));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match dispatch_tool(radar, name, &args).await {
                Ok(data) => {
                    let text = serde_json::to_string_pretty(&data).unwrap_or_default();
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": data,
                            "isError": false
                        }
                    }))
                }
                Err(err) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": redact_secrets(&err) }],
                        "isError": true
                    }
                })),
            }
        }
        _ => Some(rpc_error(
            id,
            -32601,
            format!("method '{}' not found", method),
        )),
    }
}

fn rpc_error(id: Option<Value>, code: i32, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

pub async fn serve_mcp_stdio(radar: Arc<RadarService>) -> Result<(), String> {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut lines = BufReader::new(stdin).lines();
    let mut lifecycle = McpLifecycle::default();

    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(trimmed) {
            Ok(msg) => handle_mcp_message(msg, &radar, &mut lifecycle).await,
            Err(_) => Some(rpc_error(None, -32700, "Parse error")),
        };
        if let Some(reply) = resp {
            let out = serde_json::to_string(&reply).map_err(|e| e.to_string())?;
            stdout
                .write_all(format!("{out}\n").as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            stdout.flush().await.map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
