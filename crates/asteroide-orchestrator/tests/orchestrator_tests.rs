use asteroide_adapters::{AdapterRegistry, AgentAdapter, MockAdapter, MockReply};
use asteroide_domain::config::{AgentId, GateConfig, GateMode};
use asteroide_domain::task::{ApprovalStatus, StageRunStatus, TaskStatus};
use asteroide_orchestrator::{ChatRequestOptions, ConfigManager, CreateTaskOptions, Orchestrator};
use std::collections::HashMap;
use std::sync::Arc;
use tempfile::tempdir;

fn make_orchestrator(dir: &std::path::Path) -> Arc<Orchestrator> {
    let cfg = ConfigManager::default_config(dir);
    let mgr =
        ConfigManager::from_config(dir.join("config").join("orchestrator.json"), cfg).unwrap();
    let mut map: HashMap<AgentId, Arc<dyn AgentAdapter>> = HashMap::new();
    map.insert(
        AgentId::Claude,
        Arc::new(MockAdapter::new(
            AgentId::Claude,
            vec![MockReply::ok("## Plan\n1. Add feature\n2. Test")],
        )),
    );
    map.insert(
        AgentId::Gemini,
        Arc::new(MockAdapter::new(
            AgentId::Gemini,
            vec![MockReply::ok("Implemented feature cleanly.")],
        )),
    );
    map.insert(
        AgentId::Codex,
        Arc::new(MockAdapter::new(
            AgentId::Codex,
            vec![MockReply::ok(
                "Looks good.\n```verdict\n{\"verdict\":\"pass\",\"findings\":[]}\n```",
            )],
        )),
    );
    Orchestrator::new(dir, mgr, AdapterRegistry::from_map(map))
}

#[tokio::test]
async fn runs_full_pipeline_with_simulated_adapters_and_verifies_audit_chain() {
    let dir = tempdir().unwrap();
    let orch = make_orchestrator(dir.path());
    let task = orch
        .create_task("Build feature X", CreateTaskOptions::default())
        .await
        .unwrap();

    // Wait briefly or run synchronously to ensure completion in deterministic tests.
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let done = orch.get_task(&task.id).unwrap();
    assert_eq!(done.status, TaskStatus::Completed);
    assert!(done
        .artifacts
        .contains(&"implementation-plan.md".to_string()));
    assert!(done
        .results
        .iter()
        .any(|r| r.stage_id == "planning" && r.status == StageRunStatus::Completed));
    assert!(done
        .results
        .iter()
        .any(|r| r.stage_id == "implementation" && r.status == StageRunStatus::Completed));
    assert!(done
        .results
        .iter()
        .any(|r| r.stage_id == "security-review" && r.status == StageRunStatus::Bypassed));

    let audit = orch.store().audit(&task.id).unwrap();
    assert!(audit.verify().unwrap());
    assert!(audit.read_all().unwrap().len() >= 3);
}

#[tokio::test]
async fn human_stage_gate_pauses_and_resumes_only_after_explicit_approval() {
    let dir = tempdir().unwrap();
    let orch = make_orchestrator(dir.path());
    orch.update_gate(
        "implementation",
        GateConfig {
            human: GateMode::Required,
            consensus: GateMode::Bypass,
            review: None,
        },
    )
    .unwrap();

    let task = orch
        .create_task("Implement gated change", CreateTaskOptions::default())
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;

    let paused = orch.get_task(&task.id).unwrap();
    assert_eq!(paused.status, TaskStatus::AwaitingApproval);
    let pending = paused
        .approvals
        .iter()
        .find(|a| a.status == ApprovalStatus::Pending)
        .expect("pending human approval");
    assert_eq!(pending.stage_id.as_deref(), Some("implementation"));

    orch.approve(&task.id, &pending.id, "approve").unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let finished = orch.get_task(&task.id).unwrap();
    assert_eq!(finished.status, TaskStatus::Completed);
}

#[tokio::test]
async fn chat_commands_mutate_config_without_starting_a_task() {
    let dir = tempdir().unwrap();
    let orch = make_orchestrator(dir.path());

    let res = orch
        .handle_chat("Desactiva Claude", ChatRequestOptions::default())
        .await
        .unwrap();
    assert_eq!(res["kind"], "command");
    assert!(!orch.get_config().agents[&AgentId::Claude].enabled);

    let res2 = orch
        .handle_chat("Usa el pipeline directo", ChatRequestOptions::default())
        .await
        .unwrap();
    assert_eq!(res2["kind"], "command");
    let cfg = orch.get_config();
    assert!(
        cfg.pipeline
            .iter()
            .find(|s| s.id == "implementation")
            .unwrap()
            .enabled
    );
    assert!(
        !cfg.pipeline
            .iter()
            .find(|s| s.id == "planning")
            .unwrap()
            .enabled
    );
}
