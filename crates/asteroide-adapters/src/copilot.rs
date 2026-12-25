use asteroide_domain::config::{AgentId, OrchestratorConfig};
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

pub struct CopilotAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for CopilotAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl CopilotAdapter {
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
            .get(&AgentId::Copilot)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false);
        let effort = normalize_effort(AgentId::Copilot, options.profile_effort.as_deref());

        let mut args = vec![
            "-p".into(),
            safe_msg,
            "--output-format".into(),
            "json".into(),
            "--no-color".into(),
        ];
        if auto {
            args.push("--allow-all".into());
            args.push("--no-ask-user".into());
        } else {
            args.push("--allow-all-tools".into());
            args.push("--no-ask-user".into());
        }
        args.push("-C".into());
        args.push(options.cwd.to_string_lossy().into_owned());
        if let Some(m) = options.profile_model.as_deref().filter(|s| !s.is_empty()) {
            args.push("--model".into());
            args.push(m.into());
        }
        if let Some(ef) = effort {
            args.push("--reasoning-effort".into());
            args.push(ef);
        }
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            args.push("--resume".into());
            args.push(sid.into());
        }
        args
    }

    pub fn parse_stream(output: &str) -> AdapterResult<(String, String, Option<Usage>)> {
        let mut text = String::new();
        let mut session_id: Option<String> = None;
        for line in output.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if let Some(sid) = val
                .pointer("/data/sessionId")
                .or_else(|| val.get("sessionId"))
                .and_then(Value::as_str)
            {
                session_id = Some(sid.to_string());
            }
            if val.get("type").and_then(Value::as_str) == Some("assistant.message") {
                if let Some(c) = val.pointer("/data/content").and_then(Value::as_str) {
                    text.push_str(c);
                }
            }
        }
        if text.trim().is_empty() {
            return Err(AdapterError::Protocol(
                "Copilot CLI stream did not emit an assistant message.".into(),
            ));
        }
        Ok((
            text,
            session_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
            None,
        ))
    }
}

#[async_trait]
impl AgentAdapter for CopilotAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Copilot
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Copilot)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        resolve_harness_executable("copilot", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("GitHub Copilot CLI not found".into()))?;
        Ok(AgentSession {
            agent: AgentId::Copilot,
            id: format!("pending:copilot:{}", Uuid::new_v4()),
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
        let exe = resolve_harness_executable("copilot", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("GitHub Copilot CLI not found".into()))?;
        let resume_id = if session.id.starts_with("pending:") {
            None
        } else {
            Some(session.id.strip_prefix("copilot:").unwrap_or(&session.id))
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
                if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                    if let Some(c) = val.pointer("/data/content").and_then(Value::as_str) {
                        let ev = ProgressEvent {
                            delta: Some(c.to_string()),
                            ..Default::default()
                        };
                        if let Some(ref f) = cb {
                            f(ev.clone());
                        }
                        return vec![ev];
                    }
                }
                vec![]
            },
        )
        .await;
        self.active_cancels
            .lock()
            .expect("lock")
            .remove(&session.id);
        let output = run?;
        let (text, sid, usage) = Self::parse_stream(&output.stdout)?;
        session.id = format!("copilot:{}", sid);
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

    async fn resume(&self, _session: &AgentSession, _options: &SendOptions) -> AdapterResult<()> {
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
        let Some(exe) = resolve_harness_executable("copilot", cmd.as_deref()) else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "GitHub Copilot CLI no encontrado.".into(),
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
            detail: format!("GitHub Copilot CLI disponible ({})", exe.display()),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        let cap = effort_capability(AgentId::Copilot);
        Ok(ModelCatalog {
            agent: AgentId::Copilot,
            source: "copilot catalog".into(),
            models: vec![
                AvailableModel {
                    id: "auto".into(),
                    name: "Auto (Intelligent routing)".into(),
                    efforts: None,
                    default_effort: None,
                    default: Some(true),
                },
                AvailableModel {
                    id: "gpt-5.4".into(),
                    name: "GPT-5.4".into(),
                    efforts: None,
                    default_effort: None,
                    default: None,
                },
                AvailableModel {
                    id: "claude-sonnet-4".into(),
                    name: "Claude Sonnet 4".into(),
                    efforts: None,
                    default_effort: None,
                    default: None,
                },
                AvailableModel {
                    id: "claude-opus-4".into(),
                    name: "Claude Opus 4".into(),
                    efforts: None,
                    default_effort: None,
                    default: None,
                },
            ],
            detail: "Modelos de GitHub Copilot CLI con soporte de reasoning effort.".into(),
            supports_effort: Some(cap.supports),
            efforts: Some(cap.efforts),
            effort_free_form: Some(false),
        })
    }
}
