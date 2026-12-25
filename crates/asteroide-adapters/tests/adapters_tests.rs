use asteroide_adapters::{
    normalize_effort, resolve_check_command, resolve_harness_executable, ClaudeAdapter,
    CopilotAdapter, CursorAdapter, GeminiAdapter, OpenCodeAdapter, SendOptions,
};
use asteroide_domain::config::{
    AgentConfig, AgentId, ConsensusConfig, GateConfig, GateMode, IntegrationKind, LimitsConfig,
    OrchestratorConfig, ProfileConfig, Role, SandboxConfig, StageConfig,
};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

fn test_options(agent: AgentId, role: Role, auto_approve: bool) -> SendOptions {
    let mut agents = BTreeMap::new();
    for id in AgentId::ALL {
        agents.insert(
            id,
            AgentConfig {
                enabled: true,
                executable: id,
                integration: IntegrationKind::Cli,
                command: None,
                auto_approve: Some(auto_approve),
            },
        );
    }
    let mut profiles = BTreeMap::new();
    profiles.insert(
        "p".into(),
        ProfileConfig {
            agent,
            provider: Some("deepseek".into()),
            model: Some("deepseek-flash".into()),
            effort: Some("high".into()),
            enabled: true,
            label: "P".into(),
            prompt: None,
        },
    );
    let mut role_profiles = BTreeMap::new();
    role_profiles.insert(role, "p".into());
    let stage = StageConfig {
        id: "s1".into(),
        profile: "p".into(),
        role,
        enabled: true,
        depends_on: vec![],
        gate: GateConfig {
            human: GateMode::Optional,
            consensus: GateMode::Bypass,
            review: None,
        },
        parallel_safe: false,
        when: None,
    };
    let config = OrchestratorConfig {
        version: 1,
        workspace_root: ".".into(),
        consensus: ConsensusConfig { max_rounds: 2 },
        limits: LimitsConfig {
            agent_timeout_ms: 0,
            max_output_bytes: 1_000_000,
            idle_timeout_ms: None,
        },
        sandbox: SandboxConfig {
            network_access: false,
        },
        auto_resume: None,
        agents,
        profiles,
        role_profiles,
        role_models: None,
        role_efforts: None,
        role_configs: None,
        pipeline: vec![stage.clone()],
        new_chat_defaults: None,
        correction_loop: None,
        checks: None,
        routing: None,
        plan_handoff: None,
        risk_gates: None,
        memory: None,
    };
    SendOptions {
        profile_model: Some("model-x".into()),
        profile_effort: Some("high".into()),
        stage,
        config,
        cwd: PathBuf::from("."),
        on_approval: Arc::new(|_| Box::pin(async { false })),
        on_progress: None,
        cancel: CancellationToken::new(),
        bridge_mcp_config: None,
    }
}

#[test]
fn claude_args_never_auto_approve_when_flag_is_off() {
    let off = test_options(AgentId::Claude, Role::Implementer, false);
    let args_off = ClaudeAdapter::build_args("hi", None, &off);
    assert!(!args_off
        .iter()
        .any(|a| a == "--dangerously-skip-permissions"));
    assert!(args_off.iter().any(|a| a == "--permission-mode"));

    let on = test_options(AgentId::Claude, Role::Implementer, true);
    let args_on = ClaudeAdapter::build_args("hi", Some("sess-1"), &on);
    assert!(args_on
        .iter()
        .any(|a| a == "--dangerously-skip-permissions"));
    assert!(args_on.iter().any(|a| a == "--resume"));
}

#[test]
fn parses_all_cli_provider_stream_formats() {
    let claude_out = r#"{"type":"system","subtype":"init","session_id":"c1"}
{"type":"result","result":"Plan ready","session_id":"c1","usage":{"input_tokens":10,"output_tokens":5}}"#;
    let (txt, sid, usage) = ClaudeAdapter::parse_stream(claude_out).unwrap();
    assert_eq!(txt, "Plan ready");
    assert_eq!(sid, "c1");
    assert_eq!(usage.unwrap().input_tokens, Some(10));

    let agy_out = r#"{"event":"init","conversation_id":"ag-1"}
{"event":"result","result":{"conversation_id":"ag-1","response":"Done","status":"SUCCESS"}}"#;
    let (txt, sid, _) = GeminiAdapter::parse_stream(agy_out, true).unwrap();
    assert_eq!(txt, "Done");
    assert_eq!(sid, "ag-1");

    let oc_out = r#"{"type":"text","sessionID":"oc-9","part":{"text":"Hello"}}"#;
    let (txt, sid, _) = OpenCodeAdapter::parse_stream(oc_out).unwrap();
    assert_eq!(txt, "Hello");
    assert_eq!(sid, "oc-9");

    let cur_out = r#"{"type":"result","session_id":"cur-3","result":"Fixed"}"#;
    let (txt, sid, _) = CursorAdapter::parse_stream(cur_out).unwrap();
    assert_eq!(txt, "Fixed");
    assert_eq!(sid, "cur-3");

    let cp_out = r#"{"type":"assistant.message","data":{"sessionId":"cp-7","content":"Ship it"}}"#;
    let (txt, sid, _) = CopilotAdapter::parse_stream(cp_out).unwrap();
    assert_eq!(txt, "Ship it");
    assert_eq!(sid, "cp-7");
}

#[test]
fn opencode_and_cursor_and_copilot_args_respect_auto_approve_and_effort() {
    let oc = test_options(AgentId::Opencode, Role::Planner, false);
    let oc_args = OpenCodeAdapter::build_args("plan", None, &oc);
    assert!(oc_args.contains(&"deepseek/model-x#high".to_string()));
    assert!(!oc_args.contains(&"--auto".to_string()));

    let cur = test_options(AgentId::Cursor, Role::Reviewer, false);
    let cur_args = CursorAdapter::build_args("review", None, &cur);
    assert!(cur_args.contains(&"--mode".to_string()));
    assert!(cur_args.contains(&"plan".to_string()));

    let cp = test_options(AgentId::Copilot, Role::Implementer, true);
    let cp_args = CopilotAdapter::build_args("build", None, &cp);
    assert!(cp_args.contains(&"--allow-all".to_string()));
    assert!(cp_args.contains(&"--reasoning-effort".to_string()));
}

#[test]
fn rejects_non_allowlisted_executables_and_bad_efforts() {
    assert!(resolve_harness_executable("claude", Some("powershell.exe")).is_none());
    assert!(resolve_check_command(&["rm".into(), "-rf".into()]).is_err());
    assert_eq!(
        normalize_effort(AgentId::Claude, Some("high")),
        Some("high".into())
    );
    assert_eq!(normalize_effort(AgentId::Claude, Some("bogus")), None);
    assert_eq!(normalize_effort(AgentId::Gemini, Some("high")), None);
}
