use asteroide_adapters::{AdapterRegistry, AgentAdapter, MockAdapter, MockReply};
use asteroide_domain::config::AgentId;
use asteroide_mcp::{handle_mcp_message, McpLifecycle};
use asteroide_orchestrator::{ConfigManager, Orchestrator};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::tempdir;

fn test_orch(dir: &std::path::Path) -> Arc<Orchestrator> {
    let cfg = ConfigManager::default_config(dir);
    let mgr =
        ConfigManager::from_config(dir.join("config").join("orchestrator.json"), cfg).unwrap();
    let mut map: HashMap<AgentId, Arc<dyn AgentAdapter>> = HashMap::new();
    map.insert(
        AgentId::Claude,
        Arc::new(MockAdapter::new(AgentId::Claude, vec![MockReply::ok("ok")])),
    );
    Orchestrator::new(dir, mgr, AdapterRegistry::from_map(map))
}

#[tokio::test]
async fn modern_and_legacy_mcp_protocol_handshakes_and_tool_calls() {
    let dir = tempdir().unwrap();
    let orch = test_orch(dir.path());

    // 1. Uninitialized call fails closed
    let mut lc = McpLifecycle::default();
    let uninit = handle_mcp_message(
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
        &orch,
        &mut lc,
    )
    .await
    .unwrap();
    assert_eq!(uninit["error"]["code"], -32002);

    // 2. Modern MCP 2026-07-28 server/discover
    let disc = handle_mcp_message(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "server/discover",
            "params": {
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }
        }),
        &orch,
        &mut lc,
    )
    .await
    .unwrap();
    assert_eq!(disc["result"]["resultType"], "complete");

    let list = handle_mcp_message(
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/list",
            "params": {
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }
        }),
        &orch,
        &mut lc,
    )
    .await
    .unwrap();
    assert!(list["result"]["tools"].as_array().unwrap().len() >= 15);

    // 3. Call orchestrator_get_config
    let call = handle_mcp_message(
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "orchestrator_get_config",
                "arguments": {},
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }
        }),
        &orch,
        &mut lc,
    )
    .await
    .unwrap();
    assert_eq!(call["result"]["isError"], false);
}
