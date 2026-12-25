use asteroide_domain::config::{AgentId, OrchestratorConfig, Role};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

use crate::process::{resolve_harness_executable, run_cli_process, MAX_PROMPT_CHARS};
use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    ModelCatalog, ProgressEvent, SendOptions,
};

pub struct CursorAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for CursorAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl CursorAdapter {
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
            .get(&AgentId::Cursor)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false);
        let read_only = options.stage.role != Role::Implementer && !auto;

        let mut args = vec![
            "--print".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--trust".into(),
            "--workspace".into(),
            options.cwd.to_string_lossy().into_owned(),
        ];
        if read_only {
            args.push("--mode".into());
            args.push("plan".into());
        } else {
            args.push("--force".into());
        }
        #[cfg(windows)]
        {
            args.push("--sandbox".into());
            args.push("disabled".into());
        }
        #[cfg(not(windows))]
        if auto {
            args.push("--sandbox".into());
            args.push("disabled".into());
        }
        if let Some(m) = options.profile_model.as_deref().filter(|s| !s.is_empty()) {
            args.push("--model".into());
            args.push(m.into());
        }
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            args.push("--resume".into());
            args.push(sid.into());
        }
        args.push(safe_msg);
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
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                session_id = Some(sid.to_string());
            }
            if val.get("type").and_then(Value::as_str) == Some("result") {
                if let Some(r) = val.get("result").and_then(Value::as_str) {
                    text = r.to_string();
                }
            } else if val.get("type").and_then(Value::as_str) == Some("assistant") {
                if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                    for item in arr {
                        if let Some(t) = item.get("text").and_then(Value::as_str) {
                            text.push_str(t);
                        }
                    }
                }
            }
        }
        if text.trim().is_empty() {
            return Err(AdapterError::Protocol(
                "Cursor CLI stream did not emit a response.".into(),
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
impl AgentAdapter for CursorAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Cursor
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Cursor)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        resolve_harness_executable("cursor", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Cursor Agent CLI not found".into()))?;
        Ok(AgentSession {
            agent: AgentId::Cursor,
            id: format!("pending:cursor:{}", Uuid::new_v4()),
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
        let exe = resolve_harness_executable("cursor", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Cursor Agent CLI not found".into()))?;
        let resume_id = if session.id.starts_with("pending:") {
            None
        } else {
            Some(session.id.strip_prefix("cursor:").unwrap_or(&session.id))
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
                    if let Some(t) = val
                        .pointer("/message/content/0/text")
                        .and_then(Value::as_str)
                    {
                        let ev = ProgressEvent {
                            delta: Some(t.to_string()),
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
        session.id = format!("cursor:{}", sid);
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
        let Some(exe) = resolve_harness_executable("cursor", cmd.as_deref()) else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "Cursor Agent CLI no encontrado.".into(),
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
            detail: format!("Cursor CLI disponible ({})", exe.display()),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        Ok(ModelCatalog {
            agent: AgentId::Cursor,
            source: "manual".into(),
            models: vec![],
            detail: "Cursor CLI admite IDs de modelo con esfuerzo integrado ([effort=high])."
                .into(),
            supports_effort: Some(false),
            efforts: None,
            effort_free_form: None,
        })
    }
}
