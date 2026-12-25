use asteroide_adapters::{
    AdapterRegistry, AgentSession, HarnessApproval, ModelCatalog, SendOptions,
};
use asteroide_domain::changes::TaskChangesSummary;
use asteroide_domain::config::{
    AgentId, GateConfig, GateMode, OrchestratorConfig, ProfileConfig, Role, StageCondition,
};
use asteroide_domain::consensus::ConsensusDocument;
use asteroide_domain::pipeline::{execution_waves, should_run_condition};
use asteroide_domain::security::{bounded_chars, redact_secrets, validate_artifact_id};
use asteroide_domain::task::{
    Approval, ApprovalKind, ApprovalStatus, Checkpoint, CheckpointKind, Message, StageResult,
    StageRunStatus, Task, TaskMode, TaskStatus, TaskSummary,
};
use asteroide_domain::terminals::TaskTerminals;
use asteroide_domain::DomainError;
use asteroide_store::OrchestratorStore;
use asteroide_workspace::GitService;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::chat_commands::try_apply_chat_command;
use crate::config_manager::ConfigManager;
use crate::error::{OrchestratorError, OrchestratorResult};
use crate::events::EventBus;
use crate::prompts::{compose_stage_prompt, extract_consensus, extract_verdict};

#[derive(Debug, Clone, Default)]
pub struct CreateTaskOptions {
    pub use_worktree: bool,
    pub mode: Option<TaskMode>,
    pub agent: Option<AgentId>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ChatRequestOptions {
    pub use_worktree: bool,
    pub mode: Option<TaskMode>,
    pub agent: Option<AgentId>,
    pub task_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInventory {
    pub id: AgentId,
    pub enabled: bool,
    pub installed: bool,
    pub runnable: bool,
    pub state: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInventory {
    pub id: String,
    pub agent: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub enabled: bool,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    pub roles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatus {
    pub workspace_path: String,
    pub agents: Vec<AgentInventory>,
    pub profiles: Vec<ProfileInventory>,
    pub config: OrchestratorConfig,
    pub tasks: Vec<TaskSummary>,
    pub active_runs: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub messages: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
    pub duration_ms: u64,
    pub tool_calls: u64,
}

impl UsageTotals {
    fn add(&mut self, usage: Option<&asteroide_domain::task::Usage>, tool_calls: u64) {
        self.messages += 1;
        self.tool_calls += usage.and_then(|u| u.tool_calls).unwrap_or(tool_calls);
        let Some(u) = usage else { return };
        let input = u.input_tokens.unwrap_or(0);
        let output = u.output_tokens.unwrap_or(0);
        let cr = u.cache_read_tokens.unwrap_or(0);
        let cw = u.cache_write_tokens.unwrap_or(0);
        self.input_tokens += input;
        self.output_tokens += output;
        self.cache_read_tokens += cr;
        self.cache_write_tokens += cw;
        self.reasoning_tokens += u.reasoning_tokens.unwrap_or(0);
        self.total_tokens += u.total_tokens.unwrap_or(input + cr + cw + output);
        self.cost_usd += u.cost_usd.unwrap_or(0.0);
        self.duration_ms += u.duration_ms.unwrap_or(0);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineMetricsSummary {
    pub tasks: u64,
    pub completed: u64,
    pub correction_rounds: u64,
    pub tokens_per_completed: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMetrics {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    pub totals: UsageTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorMetrics {
    pub total: UsageTotals,
    pub cache_hit_ratio: Option<f64>,
    pub by_agent: BTreeMap<AgentId, UsageTotals>,
    pub by_model: BTreeMap<String, UsageTotals>,
    pub by_role: BTreeMap<String, UsageTotals>,
    pub by_stage: BTreeMap<String, UsageTotals>,
    pub pipeline: PipelineMetricsSummary,
    pub conversations: Vec<ConversationMetrics>,
    pub by_day: BTreeMap<String, u64>,
}

pub struct Orchestrator {
    app_root: PathBuf,
    config_mgr: Arc<ConfigManager>,
    store: Arc<OrchestratorStore>,
    adapters: Arc<AdapterRegistry>,
    events: EventBus,
    active_runs: Mutex<HashMap<String, CancellationToken>>,
    pending_approvals: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    workspace_override: Mutex<Option<PathBuf>>,
}

impl Orchestrator {
    pub fn new(
        app_root: impl AsRef<Path>,
        config_mgr: ConfigManager,
        adapters: AdapterRegistry,
    ) -> Arc<Self> {
        let app_root = app_root.as_ref().to_path_buf();
        let cfg = config_mgr.get();
        adapters.configure_all(&cfg);
        let store = Arc::new(OrchestratorStore::new(&app_root));
        Arc::new(Self {
            app_root,
            config_mgr: Arc::new(config_mgr),
            store,
            adapters: Arc::new(adapters),
            events: EventBus::new(),
            active_runs: Mutex::new(HashMap::new()),
            pending_approvals: Mutex::new(HashMap::new()),
            workspace_override: Mutex::new(None),
        })
    }

    pub fn native_default(app_root: impl AsRef<Path>) -> OrchestratorResult<Arc<Self>> {
        let cfg_mgr = ConfigManager::load_or_default(app_root.as_ref())?;
        Ok(Self::new(
            app_root,
            cfg_mgr,
            AdapterRegistry::native_default(),
        ))
    }

    pub fn app_root(&self) -> &Path {
        &self.app_root
    }

    pub fn events(&self) -> &EventBus {
        &self.events
    }

    pub fn config_manager(&self) -> &ConfigManager {
        &self.config_mgr
    }

    pub fn store(&self) -> &OrchestratorStore {
        &self.store
    }

    pub fn get_config(&self) -> OrchestratorConfig {
        self.config_mgr.get()
    }

    pub fn get_workspace_path(&self) -> PathBuf {
        if let Some(p) = self.workspace_override.lock().expect("lock").clone() {
            return p;
        }
        let raw = self.config_mgr.get().workspace_root;
        let path = PathBuf::from(&raw);
        if path.is_absolute() && path.is_dir() {
            path
        } else {
            let joined = self.app_root.join(&raw);
            if joined.is_dir() {
                joined
            } else {
                self.app_root.clone()
            }
        }
    }

    pub fn set_workspace_path(&self, raw: &str) -> OrchestratorResult<String> {
        let path = PathBuf::from(raw.trim());
        if !path.is_dir() {
            return Err(DomainError::Validation(format!(
                "workspace directory does not exist: '{}'",
                raw
            ))
            .into());
        }
        let canonical = std::fs::canonicalize(&path).unwrap_or(path);
        let text = canonical.to_string_lossy().into_owned();
        *self.workspace_override.lock().expect("lock") = Some(canonical);
        let _ = self.config_mgr.mutate(|cfg| {
            cfg.workspace_root = text.clone();
            Ok(())
        });
        self.events
            .emit("workspace.changed", None, json!({ "workspacePath": text }));
        Ok(text)
    }

    pub fn is_running(&self, task_id: &str) -> bool {
        self.active_runs.lock().expect("lock").contains_key(task_id)
    }

    pub fn active_run_ids(&self) -> Vec<String> {
        self.active_runs
            .lock()
            .expect("lock")
            .keys()
            .cloned()
            .collect()
    }

    pub async fn get_agents(&self) -> Vec<AgentInventory> {
        let cfg = self.get_config();
        let mut out = Vec::new();
        for (id, adapter) in self.adapters.all() {
            let status = adapter.get_status(None).await;
            let enabled = cfg.agents.get(&id).map(|a| a.enabled).unwrap_or(false);
            out.push(AgentInventory {
                id,
                enabled,
                installed: status.native_detected,
                runnable: status.available,
                state: status.state,
                detail: status.detail,
            });
        }
        out
    }

    pub fn get_profiles(&self) -> Vec<ProfileInventory> {
        let cfg = self.get_config();
        cfg.profiles
            .iter()
            .map(|(id, p)| {
                let roles = cfg
                    .role_profiles
                    .iter()
                    .filter(|(_, pid)| pid.as_str() == id.as_str())
                    .map(|(role, _)| role.as_str().to_string())
                    .collect();
                ProfileInventory {
                    id: id.clone(),
                    agent: p.agent,
                    provider: p.provider.clone(),
                    model: p.model.clone(),
                    effort: p.effort.clone(),
                    enabled: p.enabled,
                    label: p.label.clone(),
                    prompt: p.prompt.clone(),
                    roles,
                }
            })
            .collect()
    }

    pub async fn get_model_catalogs(&self, refresh: bool) -> BTreeMap<AgentId, ModelCatalog> {
        let mut out = BTreeMap::new();
        for (id, adapter) in self.adapters.all() {
            if let Ok(cat) = adapter.list_models(refresh).await {
                out.insert(id, cat);
            }
        }
        out
    }

    pub fn list_tasks(&self) -> OrchestratorResult<Vec<Task>> {
        Ok(self.store.list_tasks()?)
    }

    pub fn get_task(&self, task_id: &str) -> OrchestratorResult<Task> {
        Ok(self.store.load_task(task_id)?)
    }

    pub fn get_artifact(&self, task_id: &str, artifact_id: &str) -> OrchestratorResult<Value> {
        validate_artifact_id(artifact_id)?;
        let content = self.store.read_artifact(task_id, artifact_id)?;
        Ok(json!({
            "taskId": task_id,
            "artifactId": artifact_id,
            "content": content
        }))
    }

    pub async fn get_system_status(&self) -> OrchestratorResult<SystemStatus> {
        let tasks = self
            .list_tasks()?
            .into_iter()
            .take(200)
            .map(|t| t.summarize())
            .collect();
        Ok(SystemStatus {
            workspace_path: self.get_workspace_path().to_string_lossy().into_owned(),
            agents: self.get_agents().await,
            profiles: self.get_profiles(),
            config: self.get_config(),
            tasks,
            active_runs: self.active_run_ids(),
        })
    }

    pub fn get_metrics(&self) -> OrchestratorResult<OrchestratorMetrics> {
        let tasks = self.list_tasks()?;
        let mut total = UsageTotals::default();
        let mut by_agent: BTreeMap<AgentId, UsageTotals> = BTreeMap::new();
        let mut by_model: BTreeMap<String, UsageTotals> = BTreeMap::new();
        let mut by_role: BTreeMap<String, UsageTotals> = BTreeMap::new();
        let mut by_stage: BTreeMap<String, UsageTotals> = BTreeMap::new();
        let mut by_day: BTreeMap<String, u64> = BTreeMap::new();
        let mut conversations = Vec::new();
        let mut pipe_tasks = 0u64;
        let mut pipe_completed = 0u64;
        let mut pipe_rounds = 0u64;
        let mut pipe_completed_tokens = 0u64;

        for task in &tasks {
            let mut own = UsageTotals::default();
            let is_pipeline = task.mode.unwrap_or(TaskMode::Pipeline) == TaskMode::Pipeline;
            for msg in &task.messages {
                if msg.role != "agent" && msg.role != "assistant" {
                    continue;
                }
                let tc = msg.tools.as_ref().map(|v| v.len() as u64).unwrap_or(0);
                total.add(msg.usage.as_ref(), tc);
                own.add(msg.usage.as_ref(), tc);
                if let Some(agent) = msg.agent {
                    by_agent
                        .entry(agent)
                        .or_default()
                        .add(msg.usage.as_ref(), tc);
                }
                let model = msg
                    .usage
                    .as_ref()
                    .and_then(|u| u.model.clone())
                    .unwrap_or_else(|| "desconocido".into());
                by_model
                    .entry(model)
                    .or_default()
                    .add(msg.usage.as_ref(), tc);
                if is_pipeline {
                    if let Some(sid) = &msg.stage_id {
                        by_stage
                            .entry(sid.clone())
                            .or_default()
                            .add(msg.usage.as_ref(), tc);
                        if let Some(st) = task.pipeline.iter().find(|s| &s.id == sid) {
                            by_role
                                .entry(st.role.as_str().to_string())
                                .or_default()
                                .add(msg.usage.as_ref(), tc);
                        }
                    }
                }
                let msg_tokens = msg
                    .usage
                    .as_ref()
                    .map(|u| {
                        u.total_tokens.unwrap_or(
                            u.input_tokens.unwrap_or(0)
                                + u.output_tokens.unwrap_or(0)
                                + u.cache_read_tokens.unwrap_or(0)
                                + u.cache_write_tokens.unwrap_or(0),
                        )
                    })
                    .unwrap_or(0);
                if msg_tokens > 0 && msg.timestamp.len() >= 10 {
                    *by_day.entry(msg.timestamp[..10].to_string()).or_insert(0) += msg_tokens;
                }
            }
            if own.messages > 0 {
                conversations.push(ConversationMetrics {
                    id: task.id.clone(),
                    title: task
                        .title
                        .clone()
                        .unwrap_or_else(|| task.prompt.chars().take(60).collect()),
                    updated_at: task.updated_at.clone(),
                    totals: own.clone(),
                });
            }
            if is_pipeline && own.messages > 0 {
                pipe_tasks += 1;
                if let Some(rounds) = &task.correction_rounds {
                    pipe_rounds += rounds.values().map(|&r| u64::from(r)).sum::<u64>();
                }
                if task.status == TaskStatus::Completed {
                    pipe_completed += 1;
                    pipe_completed_tokens += own.total_tokens;
                }
            }
        }

        conversations.sort_by_key(|c| std::cmp::Reverse(c.totals.total_tokens));
        conversations.truncate(30);

        let prompt_tokens = total.input_tokens + total.cache_read_tokens + total.cache_write_tokens;
        let cache_hit_ratio = if prompt_tokens > 0 {
            Some(total.cache_read_tokens as f64 / prompt_tokens as f64)
        } else {
            None
        };

        Ok(OrchestratorMetrics {
            total,
            cache_hit_ratio,
            by_agent,
            by_model,
            by_role,
            by_stage,
            pipeline: PipelineMetricsSummary {
                tasks: pipe_tasks,
                completed: pipe_completed,
                correction_rounds: pipe_rounds,
                tokens_per_completed: pipe_completed_tokens.checked_div(pipe_completed),
            },
            conversations,
            by_day,
        })
    }

    /// Handle incoming chat message: check natural-language config commands first, else start/continue a task.
    pub async fn handle_chat(
        self: &Arc<Self>,
        message: &str,
        opts: ChatRequestOptions,
    ) -> OrchestratorResult<Value> {
        if opts.task_id.is_none() {
            if let Some(cmd_res) = try_apply_chat_command(message, &self.config_mgr)? {
                self.adapters.configure_all(&cmd_res.config);
                self.events.emit(
                    "config.updated",
                    None,
                    json!({ "message": cmd_res.message }),
                );
                return Ok(json!({
                    "kind": "command",
                    "message": cmd_res.message,
                    "config": cmd_res.config
                }));
            }
        }

        if let Some(existing_id) = opts.task_id {
            let mut task = self.get_task(&existing_id)?;
            task.turn = Some(task.turn.unwrap_or(1) + 1);
            task.updated_at = Utc::now().to_rfc3339();
            task.status = TaskStatus::Queued;
            task.messages.push(Message {
                role: "user".into(),
                agent: None,
                stage_id: None,
                content: bounded_chars(message, 100_000),
                timestamp: task.updated_at.clone(),
                reasoning: None,
                step: None,
                streaming: None,
                outcome: None,
                error: None,
                tools: None,
                segments: None,
                superseded: None,
                turn: task.turn,
                usage: None,
                edited: None,
                hidden: None,
                rewind_id: None,
                checkpoint_id: None,
                branches: None,
                branch_active: None,
                branch: None,
            });
            self.store.save_task(&task)?;
            self.spawn_run(task.id.clone());
            return Ok(json!({ "kind": "task", "task": task }));
        }

        let task = self
            .create_task(
                message,
                CreateTaskOptions {
                    use_worktree: opts.use_worktree,
                    mode: opts.mode,
                    agent: opts.agent,
                    model: opts.model,
                    effort: opts.effort,
                },
            )
            .await?;
        Ok(json!({ "kind": "task", "task": task }))
    }

    pub async fn create_task(
        self: &Arc<Self>,
        prompt: &str,
        opts: CreateTaskOptions,
    ) -> OrchestratorResult<Task> {
        let trimmed = prompt.trim();
        if trimmed.is_empty() || trimmed.len() > 100_000 {
            return Err(DomainError::Validation("invalid task prompt length".into()).into());
        }
        let cfg = self.get_config();
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let mut workspace = self.get_workspace_path();

        if opts.use_worktree && GitService::is_repo(&workspace).await {
            let wt_dir = self
                .app_root
                .join(".orchestrator")
                .join("worktrees")
                .join(&id);
            let branch = format!("asteroide-{}", &id[..8]);
            if let Ok(created) = GitService::create_worktree(&workspace, &wt_dir, &branch).await {
                workspace = created;
            }
        }

        let mut checkpoints = Vec::new();
        let mut turn_cp_id = None;
        if let Ok(Some((tree, commit))) = GitService::write_tree_checkpoint(&workspace).await {
            let cp_id = Uuid::new_v4().to_string();
            checkpoints.push(Checkpoint {
                id: cp_id.clone(),
                created_at: now.clone(),
                kind: CheckpointKind::Turn,
                tree,
                commit,
                git_ref: "HEAD".into(),
                workspace_path: workspace.to_string_lossy().into_owned(),
                label: Some("Turn 1".into()),
                stage_id: None,
                stage_index: None,
            });
            turn_cp_id = Some(cp_id);
        }

        let task = Task {
            id: id.clone(),
            created_at: now.clone(),
            updated_at: now.clone(),
            prompt: trimmed.to_string(),
            workspace_path: workspace.to_string_lossy().into_owned(),
            status: TaskStatus::Queued,
            current_stage: None,
            stage_index: 0,
            messages: vec![Message {
                role: "user".into(),
                agent: None,
                stage_id: None,
                content: trimmed.to_string(),
                timestamp: now.clone(),
                reasoning: None,
                step: None,
                streaming: None,
                outcome: None,
                error: None,
                tools: None,
                segments: None,
                superseded: None,
                turn: Some(1),
                usage: None,
                edited: None,
                hidden: None,
                rewind_id: None,
                checkpoint_id: turn_cp_id,
                branches: None,
                branch_active: None,
                branch: None,
            }],
            approvals: vec![],
            results: vec![],
            pipeline: cfg.pipeline,
            session_ids: BTreeMap::new(),
            artifacts: vec![],
            error: None,
            title: Some(trimmed.chars().take(60).collect()),
            title_edited: Some(false),
            archived: Some(false),
            mode: Some(opts.mode.unwrap_or(TaskMode::Pipeline)),
            agent: opts.agent,
            model: opts.model,
            effort: opts.effort,
            turn: Some(1),
            stage_feedback: None,
            pending_question: None,
            pending_answer: None,
            checkpoints: Some(checkpoints),
            last_rewind_checkpoint_id: None,
            route: None,
            findings: None,
            correction_rounds: Some(BTreeMap::new()),
            active_correction: None,
            checks: None,
            saved_pipeline: None,
            gate: None,
        };

        self.store.save_task(&task)?;
        let _ = self.store.audit(&id)?.append(
            &id,
            "task.created",
            json!({ "mode": task.mode, "workspacePath": task.workspace_path }),
        );
        self.events
            .emit("task.created", Some(&id), json!(task.summarize()));
        self.spawn_run(id);
        Ok(task)
    }

    pub fn spawn_run(self: &Arc<Self>, task_id: String) {
        let token = CancellationToken::new();
        {
            let mut active = self.active_runs.lock().expect("lock");
            if active.contains_key(&task_id) {
                return;
            }
            active.insert(task_id.clone(), token.clone());
        }
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let _ = this.run_task_loop(&task_id, token).await;
            this.active_runs.lock().expect("lock").remove(&task_id);
        });
    }

    /// Execute the task pipeline (or direct single-agent chat mode) end-to-end.
    pub async fn run_task_synchronously(
        self: &Arc<Self>,
        task_id: &str,
    ) -> OrchestratorResult<Task> {
        let token = CancellationToken::new();
        self.active_runs
            .lock()
            .expect("lock")
            .insert(task_id.to_string(), token.clone());
        let res = self.run_task_loop(task_id, token).await;
        self.active_runs.lock().expect("lock").remove(task_id);
        res
    }

    async fn run_task_loop(
        self: &Arc<Self>,
        task_id: &str,
        cancel: CancellationToken,
    ) -> OrchestratorResult<Task> {
        let mut task = self.get_task(task_id)?;
        let cfg = self.get_config();
        task.status = TaskStatus::Running;
        task.error = None;
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        self.events
            .emit("task.updated", Some(task_id), json!(task.summarize()));

        let mode = task.mode.unwrap_or(TaskMode::Pipeline);
        if matches!(mode, TaskMode::Chat | TaskMode::Agent) {
            return self.run_single_agent_turn(task, &cfg, cancel).await;
        }

        let waves = execution_waves(&task.pipeline);
        let mut accumulated_context = String::new();
        let risk_gates = cfg.risk_gates.clone().unwrap_or_default();

        for wave in waves {
            if cancel.is_cancelled() {
                task.status = TaskStatus::Interrupted;
                task.updated_at = Utc::now().to_rfc3339();
                self.store.save_task(&task)?;
                return Ok(task);
            }

            for stage_id in wave {
                let Some(stage) = task.pipeline.iter().find(|s| s.id == stage_id).cloned() else {
                    continue;
                };
                if task
                    .results
                    .iter()
                    .any(|r| r.stage_id == stage.id && r.status == StageRunStatus::Completed)
                {
                    continue;
                }

                // Disabled or disabled-agent stage bypass
                let Some(profile) = cfg.profiles.get(&stage.profile).cloned() else {
                    continue;
                };
                let agent_enabled = cfg
                    .agents
                    .get(&profile.agent)
                    .map(|a| a.enabled)
                    .unwrap_or(false);
                let checks_failed = task
                    .checks
                    .as_ref()
                    .map(|c| c.results.iter().any(|r| !r.ok))
                    .unwrap_or(false);
                let condition_ok =
                    should_run_condition(stage.when, &[], checks_failed, &risk_gates);

                if !stage.enabled || !profile.enabled || !agent_enabled || !condition_ok {
                    task.results.push(StageResult {
                        stage_id: stage.id.clone(),
                        profile: stage.profile.clone(),
                        agent: profile.agent,
                        role: stage.role,
                        status: StageRunStatus::Bypassed,
                        started_at: None,
                        ended_at: Some(Utc::now().to_rfc3339()),
                        duration_ms: Some(0),
                        artifact: None,
                        error: None,
                        session_id: None,
                    });
                    self.store.save_task(&task)?;
                    continue;
                }

                // Human stage gate check (separate from harness tool approvals!)
                let gate_human = task
                    .gate
                    .as_ref()
                    .map(|g| g.human)
                    .unwrap_or(stage.gate.human);
                if gate_human == GateMode::Required {
                    let already_approved = task.approvals.iter().any(|a| {
                        a.kind == ApprovalKind::HumanStage
                            && a.stage_id.as_deref() == Some(&stage.id)
                            && a.status == ApprovalStatus::Approved
                    });
                    if !already_approved {
                        let approval = Approval {
                            id: Uuid::new_v4().to_string(),
                            kind: ApprovalKind::HumanStage,
                            status: ApprovalStatus::Pending,
                            stage_id: Some(stage.id.clone()),
                            created_at: Utc::now().to_rfc3339(),
                            resolved_at: None,
                            details: format!(
                                "Aprobación humana requerida antes de ejecutar la etapa '{}' ({}).",
                                stage.id, profile.label
                            ),
                            harness_request_id: None,
                        };
                        task.approvals.push(approval.clone());
                        task.status = TaskStatus::AwaitingApproval;
                        task.current_stage = Some(stage.id.clone());
                        task.updated_at = Utc::now().to_rfc3339();
                        self.store.save_task(&task)?;
                        let _ = self.store.audit(task_id)?.append(
                            task_id,
                            "gate.human.pending",
                            json!({ "stageId": stage.id, "approvalId": approval.id }),
                        );
                        self.events
                            .emit("approval.requested", Some(task_id), json!(approval));
                        return Ok(task);
                    }
                }

                // Execute stage via native/simulated adapter
                let Some(adapter) = self.adapters.get(profile.agent) else {
                    task.status = TaskStatus::Blocked;
                    task.error = Some(format!(
                        "Adapter '{}' not registered",
                        profile.agent.as_str()
                    ));
                    self.store.save_task(&task)?;
                    return Ok(task);
                };

                task.current_stage = Some(stage.id.clone());
                let started_at = Utc::now();
                let auto_approve = cfg
                    .agents
                    .get(&profile.agent)
                    .and_then(|a| a.auto_approve)
                    .unwrap_or(false);
                let custom_prompt = cfg
                    .role_configs
                    .as_ref()
                    .and_then(|rc| rc.get(&stage.role))
                    .and_then(|c| c.prompt.as_deref());
                let composed_prompt = compose_stage_prompt(
                    &stage,
                    &task.prompt,
                    &accumulated_context,
                    auto_approve,
                    custom_prompt,
                );

                let this_for_approval = Arc::clone(self);
                let tid_for_approval = task_id.to_string();
                let sid_for_approval = stage.id.clone();
                let this_for_progress = Arc::clone(self);
                let tid_for_progress = task_id.to_string();
                let sid_for_progress = stage.id.clone();
                let agent_for_progress = profile.agent;

                let send_opts = SendOptions {
                    profile_model: profile.model.clone(),
                    profile_effort: profile.effort.clone(),
                    stage: stage.clone(),
                    config: cfg.clone(),
                    cwd: PathBuf::from(&task.workspace_path),
                    on_approval: Arc::new(move |req: HarnessApproval| {
                        let orch = Arc::clone(&this_for_approval);
                        let tid = tid_for_approval.clone();
                        let stg = sid_for_approval.clone();
                        Box::pin(async move { orch.wait_harness_approval(&tid, &stg, req).await })
                    }),
                    on_progress: Some(Arc::new(move |ev| {
                        this_for_progress.events.emit(
                            "stage.progress",
                            Some(&tid_for_progress),
                            json!({
                                "stageId": sid_for_progress,
                                "agent": agent_for_progress,
                                "progress": ev
                            }),
                        );
                    })),
                    cancel: cancel.child_token(),
                    bridge_mcp_config: None,
                };

                self.events.emit(
                    "stage.started",
                    Some(task_id),
                    json!({ "stageId": stage.id, "agent": profile.agent, "role": stage.role }),
                );

                let mut session = if let Some(existing_sid) = task.session_ids.get(&stage.id) {
                    AgentSession {
                        agent: profile.agent,
                        id: existing_sid.clone(),
                        cwd: PathBuf::from(&task.workspace_path),
                    }
                } else {
                    match adapter.start_session(&send_opts).await {
                        Ok(s) => s,
                        Err(e) => {
                            let msg = redact_secrets(&e.to_string());
                            task.status = TaskStatus::Failed;
                            task.error = Some(msg.clone());
                            self.store.save_task(&task)?;
                            return Ok(task);
                        }
                    }
                };

                match adapter
                    .send(&mut session, &composed_prompt, &send_opts)
                    .await
                {
                    Ok(response) => {
                        let ended_at = Utc::now();
                        let duration_ms = (ended_at - started_at).num_milliseconds().max(0) as u64;
                        task.session_ids
                            .insert(stage.id.clone(), response.session_id.clone());

                        // Save stage artifact
                        let artifact_id = format!("stage-results/{}.md", stage.id);
                        let _ = self
                            .store
                            .write_artifact(task_id, &artifact_id, &response.text);
                        if !task.artifacts.contains(&artifact_id) {
                            task.artifacts.push(artifact_id.clone());
                        }
                        if stage.role == Role::Planner {
                            let _ = self.store.write_artifact(
                                task_id,
                                "implementation-plan.md",
                                &response.text,
                            );
                            if !task
                                .artifacts
                                .contains(&"implementation-plan.md".to_string())
                            {
                                task.artifacts.push("implementation-plan.md".into());
                            }
                        }
                        if stage.role == Role::Reconciler {
                            let consensus =
                                extract_consensus(&response.text).unwrap_or(ConsensusDocument {
                                    decision: bounded_chars(&response.text, 2000),
                                    rationale: "Reconciled stage output".into(),
                                    files_affected: vec![],
                                    acceptance_criteria: vec![],
                                    risks: vec![],
                                    tests: vec![],
                                    rollback_strategy: "git revert".into(),
                                    rounds: 1,
                                    participants: vec![profile.agent.as_str().into()],
                                });
                            if let Ok(json_str) = serde_json::to_string_pretty(&consensus) {
                                let _ =
                                    self.store
                                        .write_artifact(task_id, "consensus.json", &json_str);
                                if !task.artifacts.contains(&"consensus.json".to_string()) {
                                    task.artifacts.push("consensus.json".into());
                                }
                            }
                        }

                        if let Some(verdict) = extract_verdict(&response.text) {
                            if verdict.has_blocking_findings() {
                                let mut all = task.findings.take().unwrap_or_default();
                                for f in verdict.findings {
                                    all.push(asteroide_domain::task::TaskFinding {
                                        finding: f,
                                        source: stage.id.clone(),
                                        iteration: 1,
                                    });
                                }
                                task.findings = Some(all);
                            }
                        }

                        accumulated_context.push_str(&format!(
                            "\n### {} ({})\n{}\n",
                            stage.id,
                            profile.agent.as_str(),
                            bounded_chars(&response.text, 6000)
                        ));

                        task.results.push(StageResult {
                            stage_id: stage.id.clone(),
                            profile: stage.profile.clone(),
                            agent: profile.agent,
                            role: stage.role,
                            status: StageRunStatus::Completed,
                            started_at: Some(started_at.to_rfc3339()),
                            ended_at: Some(ended_at.to_rfc3339()),
                            duration_ms: Some(duration_ms),
                            artifact: Some(artifact_id),
                            error: None,
                            session_id: Some(response.session_id.clone()),
                        });
                        task.messages.push(Message {
                            role: "agent".into(),
                            agent: Some(profile.agent),
                            stage_id: Some(stage.id.clone()),
                            content: response.text,
                            timestamp: ended_at.to_rfc3339(),
                            reasoning: None,
                            step: None,
                            streaming: Some(false),
                            outcome: None,
                            error: None,
                            tools: None,
                            segments: None,
                            superseded: None,
                            turn: task.turn,
                            usage: response.usage,
                            edited: None,
                            hidden: None,
                            rewind_id: None,
                            checkpoint_id: None,
                            branches: None,
                            branch_active: None,
                            branch: None,
                        });
                        task.stage_index += 1;
                        task.updated_at = ended_at.to_rfc3339();
                        self.store.save_task(&task)?;
                        let _ = self.store.audit(task_id)?.append(
                            task_id,
                            "stage.completed",
                            json!({ "stageId": stage.id, "agent": profile.agent, "durationMs": duration_ms }),
                        );
                        self.events.emit(
                            "stage.completed",
                            Some(task_id),
                            json!({ "stageId": stage.id, "agent": profile.agent }),
                        );
                    }
                    Err(e) => {
                        let ended_at = Utc::now();
                        let err_msg = redact_secrets(&e.to_string());
                        task.results.push(StageResult {
                            stage_id: stage.id.clone(),
                            profile: stage.profile.clone(),
                            agent: profile.agent,
                            role: stage.role,
                            status: StageRunStatus::Failed,
                            started_at: Some(started_at.to_rfc3339()),
                            ended_at: Some(ended_at.to_rfc3339()),
                            duration_ms: Some(
                                (ended_at - started_at).num_milliseconds().max(0) as u64
                            ),
                            artifact: None,
                            error: Some(err_msg.clone()),
                            session_id: Some(session.id),
                        });
                        task.status = if matches!(e, asteroide_adapters::AdapterError::Interrupted)
                        {
                            TaskStatus::Interrupted
                        } else {
                            TaskStatus::Failed
                        };
                        task.error = Some(err_msg.clone());
                        task.updated_at = ended_at.to_rfc3339();
                        self.store.save_task(&task)?;
                        let _ = self.store.audit(task_id)?.append(
                            task_id,
                            "stage.failed",
                            json!({ "stageId": stage.id, "error": err_msg }),
                        );
                        self.events
                            .emit("task.updated", Some(task_id), json!(task.summarize()));
                        return Ok(task);
                    }
                }
            }
        }

        task.status = TaskStatus::Completed;
        task.current_stage = None;
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        let _ = self.store.audit(task_id)?.append(
            task_id,
            "task.completed",
            json!({ "stages": task.results.len() }),
        );
        self.events
            .emit("task.completed", Some(task_id), json!(task.summarize()));
        Ok(task)
    }

    async fn run_single_agent_turn(
        self: &Arc<Self>,
        mut task: Task,
        cfg: &OrchestratorConfig,
        cancel: CancellationToken,
    ) -> OrchestratorResult<Task> {
        let agent = task.agent.unwrap_or(AgentId::Claude);
        let Some(adapter) = self.adapters.get(agent) else {
            task.status = TaskStatus::Failed;
            task.error = Some(format!("Adapter '{}' unavailable", agent.as_str()));
            self.store.save_task(&task)?;
            return Ok(task);
        };
        let prompt = task
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.clone())
            .unwrap_or_else(|| task.prompt.clone());
        let stage =
            cfg.pipeline
                .first()
                .cloned()
                .unwrap_or(asteroide_domain::config::StageConfig {
                    id: "direct".into(),
                    profile: "direct".into(),
                    role: Role::Implementer,
                    enabled: true,
                    depends_on: vec![],
                    gate: GateConfig {
                        human: GateMode::Bypass,
                        consensus: GateMode::Bypass,
                        review: None,
                    },
                    parallel_safe: false,
                    when: None,
                });
        let send_opts = SendOptions {
            profile_model: task.model.clone(),
            profile_effort: task.effort.clone(),
            stage,
            config: cfg.clone(),
            cwd: PathBuf::from(&task.workspace_path),
            on_approval: Arc::new(|_| Box::pin(async { false })),
            on_progress: None,
            cancel,
            bridge_mcp_config: None,
        };
        let mut session = adapter.start_session(&send_opts).await?;
        let resp = adapter.send(&mut session, &prompt, &send_opts).await?;
        task.session_ids.insert("direct".into(), resp.session_id);
        task.messages.push(Message {
            role: "assistant".into(),
            agent: Some(agent),
            stage_id: None,
            content: resp.text,
            timestamp: Utc::now().to_rfc3339(),
            reasoning: None,
            step: None,
            streaming: Some(false),
            outcome: None,
            error: None,
            tools: None,
            segments: None,
            superseded: None,
            turn: task.turn,
            usage: resp.usage,
            edited: None,
            hidden: None,
            rewind_id: None,
            checkpoint_id: None,
            branches: None,
            branch_active: None,
            branch: None,
        });
        task.status = TaskStatus::Completed;
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        self.events
            .emit("task.completed", Some(&task.id), json!(task.summarize()));
        Ok(task)
    }

    async fn wait_harness_approval(
        &self,
        task_id: &str,
        stage_id: &str,
        req: HarnessApproval,
    ) -> bool {
        let approval_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending_approvals
            .lock()
            .expect("lock")
            .insert(approval_id.clone(), tx);

        if let Ok(mut task) = self.store.load_task(task_id) {
            let approval = Approval {
                id: approval_id.clone(),
                kind: if req.kind == "harness-file-change" {
                    ApprovalKind::HarnessFileChange
                } else {
                    ApprovalKind::HarnessCommand
                },
                status: ApprovalStatus::Pending,
                stage_id: Some(stage_id.to_string()),
                created_at: Utc::now().to_rfc3339(),
                resolved_at: None,
                details: req.details,
                harness_request_id: Some(req.request_id),
            };
            task.approvals.push(approval.clone());
            task.status = TaskStatus::AwaitingApproval;
            let _ = self.store.save_task(&task);
            self.events
                .emit("approval.requested", Some(task_id), json!(approval));
        }
        rx.await.unwrap_or(false)
    }

    pub fn approve(
        self: &Arc<Self>,
        task_id: &str,
        approval_id: &str,
        decision: &str,
    ) -> OrchestratorResult<Task> {
        let approved = decision == "approve";
        let mut task = self.get_task(task_id)?;
        let Some(ap) = task.approvals.iter_mut().find(|a| a.id == approval_id) else {
            return Err(OrchestratorError::NotFound(format!(
                "approval '{}'",
                approval_id
            )));
        };
        if ap.status != ApprovalStatus::Pending {
            return Err(OrchestratorError::InvalidState(
                "approval is already resolved".into(),
            ));
        }
        let kind = ap.kind;
        ap.status = if approved {
            ApprovalStatus::Approved
        } else {
            ApprovalStatus::Declined
        };
        ap.resolved_at = Some(Utc::now().to_rfc3339());
        if !approved {
            task.status = TaskStatus::Blocked;
        }
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;

        let _ = self.store.audit(task_id)?.append(
            task_id,
            "approval.resolved",
            json!({ "approvalId": approval_id, "decision": decision }),
        );

        if let Some(tx) = self
            .pending_approvals
            .lock()
            .expect("lock")
            .remove(approval_id)
        {
            let _ = tx.send(approved);
        } else if approved && kind == ApprovalKind::HumanStage {
            self.spawn_run(task_id.to_string());
        }

        self.events
            .emit("task.updated", Some(task_id), json!(task.summarize()));
        Ok(task)
    }

    pub fn interrupt(&self, task_id: &str) -> OrchestratorResult<Task> {
        if let Some(tok) = self.active_runs.lock().expect("lock").remove(task_id) {
            tok.cancel();
        }
        let mut task = self.get_task(task_id)?;
        task.status = TaskStatus::Interrupted;
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        let _ = self
            .store
            .audit(task_id)?
            .append(task_id, "task.interrupted", json!({}));
        self.events
            .emit("task.updated", Some(task_id), json!(task.summarize()));
        Ok(task)
    }

    pub fn resume(self: &Arc<Self>, task_id: &str) -> OrchestratorResult<Task> {
        let task = self.get_task(task_id)?;
        self.spawn_run(task_id.to_string());
        Ok(task)
    }

    pub fn reset(&self, task_id: &str) -> OrchestratorResult<Task> {
        let mut task = self.interrupt(task_id)?;
        for ap in &mut task.approvals {
            if ap.status == ApprovalStatus::Pending {
                ap.status = ApprovalStatus::Declined;
                ap.resolved_at = Some(Utc::now().to_rfc3339());
            }
        }
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        Ok(task)
    }

    pub fn rename_task(&self, task_id: &str, title: &str) -> OrchestratorResult<Task> {
        let mut task = self.get_task(task_id)?;
        task.title = Some(bounded_chars(title.trim(), 120));
        task.title_edited = Some(true);
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        Ok(task)
    }

    pub fn set_archived(&self, task_id: &str, archived: bool) -> OrchestratorResult<Task> {
        let mut task = self.get_task(task_id)?;
        task.archived = Some(archived);
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        Ok(task)
    }

    pub fn set_task_gate(&self, task_id: &str, gate: GateConfig) -> OrchestratorResult<Task> {
        let mut task = self.get_task(task_id)?;
        task.gate = Some(gate);
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        Ok(task)
    }

    pub fn change_task_mode(
        &self,
        task_id: &str,
        mode: TaskMode,
        agent: Option<AgentId>,
    ) -> OrchestratorResult<Task> {
        let mut task = self.get_task(task_id)?;
        task.mode = Some(mode);
        if let Some(a) = agent {
            task.agent = Some(a);
        }
        task.updated_at = Utc::now().to_rfc3339();
        self.store.save_task(&task)?;
        Ok(task)
    }

    pub fn get_task_changes(&self, task_id: &str) -> OrchestratorResult<TaskChangesSummary> {
        Ok(self
            .store
            .load_changes(task_id)?
            .unwrap_or(TaskChangesSummary {
                task_id: task_id.to_string(),
                total_files: 0,
                total_additions: 0,
                total_deletions: 0,
                files: vec![],
                last_updated: Utc::now().to_rfc3339(),
            }))
    }

    pub fn get_task_terminals(&self, task_id: &str) -> OrchestratorResult<TaskTerminals> {
        Ok(self
            .store
            .load_terminals(task_id)?
            .unwrap_or(TaskTerminals {
                task_id: task_id.to_string(),
                processes: vec![],
                last_updated: Utc::now().to_rfc3339(),
            }))
    }

    // Config mutations forwarded with adapter refresh
    pub fn set_agent_enabled(
        &self,
        agent: AgentId,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        let cfg = self.config_mgr.set_agent_enabled(agent, enabled)?;
        self.adapters.configure_all(&cfg);
        Ok(cfg)
    }

    pub fn set_agent_auto_approve(
        &self,
        agent: AgentId,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        let cfg = self.config_mgr.set_agent_auto_approve(agent, enabled)?;
        self.adapters.configure_all(&cfg);
        Ok(cfg)
    }

    pub fn set_stage_enabled(
        &self,
        stage_id: &str,
        enabled: bool,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.set_stage_enabled(stage_id, enabled)
    }

    pub fn set_pipeline_preset(&self, preset: &str) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.set_pipeline_preset(preset)
    }

    pub fn set_stage_condition(
        &self,
        stage_id: &str,
        when: StageCondition,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.mutate(|cfg| {
            let st = cfg
                .pipeline
                .iter_mut()
                .find(|s| s.id == stage_id)
                .ok_or_else(|| DomainError::NotFound(format!("stage '{}'", stage_id)))?;
            st.when = Some(when);
            Ok(())
        })
    }

    pub fn set_role_profile(
        &self,
        role: Role,
        profile_id: &str,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.set_role_profile(role, profile_id)
    }

    pub fn update_gate(
        &self,
        stage_id: &str,
        gate: GateConfig,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.update_gate(stage_id, gate)
    }

    pub fn move_stage(
        &self,
        stage_id: &str,
        before: Option<&str>,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.move_stage(stage_id, before)
    }

    pub fn upsert_profile(
        &self,
        id: &str,
        profile: ProfileConfig,
    ) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.mutate(|cfg| {
            cfg.profiles.insert(id.to_string(), profile);
            Ok(())
        })
    }

    pub fn delete_profile(&self, id: &str) -> OrchestratorResult<OrchestratorConfig> {
        self.config_mgr.mutate(|cfg| {
            cfg.profiles.remove(id);
            Ok(())
        })
    }
}
