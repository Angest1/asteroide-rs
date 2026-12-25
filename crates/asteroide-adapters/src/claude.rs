use asteroide_domain::config::{AgentId, OrchestratorConfig, Role};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

use crate::capabilities::{effort_capability, normalize_effort};
use crate::process::{resolve_harness_executable, run_cli_process, MAX_PROMPT_CHARS};
use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    AvailableModel, ModelCatalog, ProgressEvent, SendOptions,
};

pub struct ClaudeAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for ClaudeAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeAdapter {
    pub fn new() -> Self {
        Self {
            configured_cmd: Mutex::new(None),
            active_cancels: Mutex::new(HashMap::new()),
        }
    }

    pub fn build_args(
        message: &str,
        session_id: Option<&str>,
        options: &SendOptions,
    ) -> Vec<String> {
        let safe_msg = bounded_chars(message, MAX_PROMPT_CHARS);
        let auto = options
            .config
            .agents
            .get(&AgentId::Claude)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false);
        let effort = normalize_effort(AgentId::Claude, options.profile_effort.as_deref());

        let mut args = vec![
            "--print".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
            "--include-partial-messages".into(),
        ];

        if auto {
            args.push("--dangerously-skip-permissions".into());
        } else {
            args.push("--permission-mode".into());
            args.push(if options.stage.role == Role::Implementer {
                "manual".into()
            } else {
                "plan".into()
            });
            args.push("--permission-prompts".into());
            if let Some(mcp_cfg) = &options.bridge_mcp_config {
                args.push("host".into());
                args.push("--permission-prompt-tool".into());
                args.push("mcp__swe_bridge__approve".into());
                args.push(format!("--mcp-config={}", mcp_cfg));
            } else {
                args.push("none".into());
            }
        }

        if let Some(model) = options.profile_model.as_deref().filter(|m| !m.is_empty()) {
            args.push("--model".into());
            args.push(model.into());
        }
        if let Some(ef) = effort {
            args.push("--effort".into());
            args.push(ef);
        }
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            args.push("--resume".into());
            args.push(sid.into());
        }
        args.push(safe_msg);
        args
    }

    pub fn parse_stream(output: &str) -> AdapterResult<(String, String, Option<Usage>)> {
        let mut last_result: Option<Value> = None;
        for line in output.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if val.get("type").and_then(Value::as_str) == Some("result") {
                    last_result = Some(val);
                }
            }
        }

        let res = last_result.ok_or_else(|| {
            AdapterError::Protocol("Claude CLI stream ended without a result event.".into())
        })?;
        if res.get("is_error").and_then(Value::as_bool) == Some(true) {
            let reason = res
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or("unknown error");
            return Err(AdapterError::Protocol(format!(
                "Claude CLI returned error: {}",
                redact_secrets(reason)
            )));
        }
        let text = res
            .get("result")
            .and_then(Value::as_str)
            .ok_or_else(|| AdapterError::Protocol("Claude result missing text".into()))?
            .to_string();
        let session_id = res
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AdapterError::Protocol("Claude result missing session_id".into()))?
            .to_string();

        let usage = res.get("usage").map(|u| Usage {
            input_tokens: u.get("input_tokens").and_then(Value::as_u64),
            output_tokens: u.get("output_tokens").and_then(Value::as_u64),
            cache_read_tokens: u.get("cache_read_input_tokens").and_then(Value::as_u64),
            cache_write_tokens: u.get("cache_creation_input_tokens").and_then(Value::as_u64),
            cost_usd: res.get("total_cost_usd").and_then(Value::as_f64),
            duration_ms: res.get("duration_ms").and_then(Value::as_u64),
            turns: res.get("num_turns").and_then(Value::as_u64),
            ..Default::default()
        });
        Ok((text, session_id, usage))
    }

    pub fn parse_progress_line(line: &str) -> Vec<ProgressEvent> {
        let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        if ev_type == "system" && val.get("subtype").and_then(Value::as_str) == Some("init") {
            out.push(ProgressEvent {
                step: Some("Sesión de Claude iniciada. Pensando…".into()),
                session_id: val
                    .get("session_id")
                    .and_then(Value::as_str)
                    .map(|s| format!("claude:{}", s)),
                ..Default::default()
            });
        } else if ev_type == "stream_event" {
            if let Some(inner) = val.get("event") {
                match inner.get("type").and_then(Value::as_str).unwrap_or("") {
                    "content_block_start" => {
                        if let Some(block) = inner.get("content_block") {
                            if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                                if let Some(name) = block.get("name").and_then(Value::as_str) {
                                    out.push(ProgressEvent {
                                        step: Some(format!("Preparando {}…", name)),
                                        tool: Some(name.to_string()),
                                        ..Default::default()
                                    });
                                }
                            }
                        }
                    }
                    "content_block_delta" => {
                        if let Some(delta) = inner.get("delta") {
                            if delta.get("type").and_then(Value::as_str) == Some("text_delta") {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    out.push(ProgressEvent {
                                        delta: Some(text.to_string()),
                                        ..Default::default()
                                    });
                                }
                            } else if delta.get("type").and_then(Value::as_str)
                                == Some("thinking_delta")
                            {
                                if let Some(th) = delta.get("thinking").and_then(Value::as_str) {
                                    out.push(ProgressEvent {
                                        reasoning: Some(th.to_string()),
                                        ..Default::default()
                                    });
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        out
    }
}

#[async_trait]
impl AgentAdapter for ClaudeAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Claude
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Claude)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        resolve_harness_executable("claude", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Claude CLI not found".into()))?;
        Ok(AgentSession {
            agent: AgentId::Claude,
            id: format!("pending:claude:{}", Uuid::new_v4()),
            cwd: options.cwd.clone(),
        })
    }

    async fn send(
        &self,
        session: &mut AgentSession,
        message: &str,
        options: &SendOptions,
    ) -> AdapterResult<AgentResponse> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        let exe = resolve_harness_executable("claude", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Claude CLI not found".into()))?;
        let resume_id = if session.id.starts_with("pending:") {
            None
        } else {
            Some(session.id.strip_prefix("claude:").unwrap_or(&session.id))
        };
        let args = Self::build_args(message, resume_id, options);
        let cancel = options.cancel.child_token();
        self.active_cancels
            .lock()
            .expect("lock")
            .insert(session.id.clone(), cancel.clone());

        let cb = options.on_progress.clone();
        let run = run_cli_process(
            &exe,
            &args,
            &options.cwd,
            options.config.limits.agent_timeout_ms,
            options.config.limits.max_output_bytes,
            &HashMap::new(),
            cancel,
            move |line| {
                let events = Self::parse_progress_line(line);
                if let Some(ref f) = cb {
                    for ev in &events {
                        f(ev.clone());
                    }
                }
                events
            },
        )
        .await;
        self.active_cancels
            .lock()
            .expect("lock")
            .remove(&session.id);
        let output = run?;
        let (text, native_id, usage) = Self::parse_stream(&output.stdout)?;
        session.id = format!("claude:{}", native_id);
        Ok(AgentResponse {
            text: bounded_chars(
                &redact_secrets(&text),
                options.config.limits.max_output_bytes,
            ),
            session_id: session.id.clone(),
            exit_code: output.exit_code,
            usage,
        })
    }

    async fn resume(&self, session: &AgentSession, _options: &SendOptions) -> AdapterResult<()> {
        if session.id.trim().is_empty() {
            return Err(AdapterError::Protocol("invalid Claude session id".into()));
        }
        Ok(())
    }

    async fn interrupt(&self, session: &AgentSession) -> AdapterResult<()> {
        if let Some(tok) = self
            .active_cancels
            .lock()
            .expect("lock")
            .remove(&session.id)
        {
            tok.cancel();
        }
        Ok(())
    }

    async fn get_status(&self, session: Option<&AgentSession>) -> AgentStatus {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        let Some(exe) = resolve_harness_executable("claude", cmd.as_deref()) else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "Claude Code CLI no encontrado.".into(),
            };
        };
        let active = self.active_cancels.lock().expect("lock");
        let running = session
            .map(|s| active.contains_key(&s.id))
            .unwrap_or(!active.is_empty());
        AgentStatus {
            available: true,
            native_detected: true,
            state: if running { "running" } else { "ready" }.into(),
            detail: format!("Claude Code CLI disponible ({})", exe.display()),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        let cap = effort_capability(AgentId::Claude);
        Ok(ModelCatalog {
            agent: AgentId::Claude,
            source: "Claude Code aliases".into(),
            models: vec![
                AvailableModel {
                    id: "sonnet".into(),
                    name: "Claude Sonnet (alias)".into(),
                    efforts: None,
                    default_effort: None,
                    default: Some(true),
                },
                AvailableModel {
                    id: "opus".into(),
                    name: "Claude Opus (alias)".into(),
                    efforts: None,
                    default_effort: None,
                    default: None,
                },
                AvailableModel {
                    id: "haiku".into(),
                    name: "Claude Haiku (alias)".into(),
                    efforts: None,
                    default_effort: None,
                    default: None,
                },
            ],
            detail: "Aliases oficiales de Claude Code; puedes ingresar cualquier ID de modelo compatible.".into(),
            supports_effort: Some(cap.supports),
            efforts: Some(cap.efforts),
            effort_free_form: Some(false),
        })
    }
}
