use asteroide_domain::radar::{
    AgentPhase, ProviderKind, RadarConfig, TelemetryEvent, TelemetryEventKind,
};
use asteroide_mcp::{dispatch_tool, handle_mcp_message, McpLifecycle};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_store::RadarDb;
use serde_json::json;
use tempfile::tempdir;

#[tokio::test]
async fn mcp_exposes_only_readonly_radar_tools_and_enforces_handshake() {
    let dir = tempdir().unwrap();
    let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
    let radar = RadarService::start(db, ProviderRoots::default(), RadarConfig::default());

    let mut lc = McpLifecycle::default();
    let uninit = handle_mcp_message(
        json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
        &radar,
        &mut lc,
    )
    .await
    .unwrap();
    assert_eq!(uninit["error"]["code"], -32002);

    let disc = handle_mcp_message(
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "server/discover",
            "params": {
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }
        }),
        &radar,
        &mut lc,
    )
    .await
    .unwrap();
    assert_eq!(disc["result"]["resultType"], "complete");

    let list = handle_mcp_message(
        json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        &radar,
        &mut lc,
    )
    .await
    .unwrap();
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 3);
    for tool in tools {
        assert_eq!(tool["annotations"]["readOnlyHint"], true);
        assert_eq!(tool["annotations"]["destructiveHint"], false);
    }

    // Legacy orchestrator tools are completely removed
    let removed = dispatch_tool(&radar, "orchestrator_run", &json!({})).await;
    assert!(removed.is_err());

    radar.shutdown();
}

#[tokio::test]
async fn radar_tools_show_the_running_command_and_the_token_ledger() {
    let dir = tempdir().unwrap();
    let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
    let radar = RadarService::start(db, ProviderRoots::default(), RadarConfig::default());
    let mut ev = TelemetryEvent::new(
        "claude:s1",
        ProviderKind::Claude,
        "E:/demo",
        asteroide_radar::parsers::now_ms(),
        AgentPhase::RunningCommand,
        TelemetryEventKind::CommandExec,
    );
    ev.command_summary = Some("cargo test --workspace".into());
    ev.status = Some("running".into());
    ev.call_id = Some("c1".into());
    radar.ingest_events(vec![ev]);

    let live = dispatch_tool(&radar, "radar_live", &json!({}))
        .await
        .unwrap();
    assert_eq!(
        live["sessions"][0]["currentAction"],
        "cargo test --workspace"
    );
    assert_eq!(live["running"][0]["callId"], "c1");
    assert!(
        dispatch_tool(&radar, "radar_live", &json!({"provider": "nope"}))
            .await
            .is_err()
    );

    let detail = dispatch_tool(&radar, "radar_session", &json!({"sessionId": "claude:s1"}))
        .await
        .unwrap();
    assert_eq!(detail["session"]["id"], "claude:s1");

    let usage = dispatch_tool(&radar, "radar_usage", &json!({}))
        .await
        .unwrap();
    assert_eq!(usage["total"]["totalTokens"], 0);
    radar.shutdown();
}
