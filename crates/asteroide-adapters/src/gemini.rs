use asteroide_domain::config::{AgentId, OrchestratorConfig, Role};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use uuid::Uuid;

use crate::process::{
    resolve_executable, resolve_harness_executable, run_catalog_command, run_cli_process,
    MAX_PROMPT_CHARS,
};
use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    AvailableModel, ModelCatalog, ProgressEvent, SendOptions,
};

pub struct GeminiAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for GeminiAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl GeminiAdapter {
    pub fn new() -> Self {
        Self {
            configured_cmd: Mutex::new(None),
            active_cancels: Mutex::new(HashMap::new()),
        }
    }

    fn resolve_cli(&self) -> Option<(PathBuf, bool)> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        if let Some(path) = resolve_harness_executable("gemini", cmd.as_deref()) {
            let is_agy = path
                .file_name()
                .and_then(|s| s.to_str())
                .map(|n| n.to_ascii_lowercase().starts_with("agy"))
                .unwrap_or(false);
            return Some((path, is_agy));
        }
        if let Some(agy) = resolve_executable("agy") {
            return Some((agy, true));
        }
        resolve_executable("gemini").map(|p| (p, false))
    }

    pub fn build_args(
        message: &str,
        session_id: Option<&str>,
        options: &SendOptions,
        is_agy: bool,
    ) -> Vec<String> {
        let safe_msg = bounded_chars(message, MAX_PROMPT_CHARS);
        let auto = options
            .config
            .agents
            .get(&AgentId::Gemini)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false);

        let mut args = vec![
            "--prompt".into(),
            safe_msg,
            "--output-format".into(),
            "stream-json".into(),
        ];

        if is_agy {
            if auto {
                args.push("--dangerously-skip-permissions".into());
            }
            if options.stage.role != Role::Implementer {
                args.push("--mode=plan".into());
            }
            if let Some(model) = options.profile_model.as_deref().filter(|m| !m.is_empty()) {
                args.push("--model".into());
                args.push(model.into());
            }
            if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
                args.push("--conversation".into());
                args.push(sid.into());
            }
        } else {
            args.push("--approval-mode".into());
            args.push(if auto {
                "yolo".into()
            } else {
                "default".into()
            });
            if let Some(model) = options.profile_model.as_deref().filter(|m| !m.is_empty()) {
                args.push("--model".into());
                args.push(model.into());
            }
            if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
                args.push("--resume".into());
                args.push(sid.into());
            }
        }
        args
    }

    pub fn parse_stream(
        output: &str,
        is_agy: bool,
    ) -> AdapterResult<(String, String, Option<Usage>)> {
        let mut session_id: Option<String> = None;
        let mut text = String::new();
        let mut final_response: Option<String> = None;
        let mut usage: Option<Usage> = None;

        for line in output.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if is_agy {
                if let Some(cid) = val.get("conversation_id").and_then(Value::as_str) {
                    session_id = Some(cid.to_string());
                }
                if val.get("event").and_then(Value::as_str) == Some("step_update") {
                    if let Some(su) = val.get("step_update") {
                        if let Some(cid) = su.get("conversation_id").and_then(Value::as_str) {
                            session_id = Some(cid.to_string());
                        }
                        if let Some(d) = su.get("text_delta").and_then(Value::as_str) {
                            text.push_str(d);
                        }
                    }
                }
                if val.get("event").and_then(Value::as_str) == Some("result") {
                    if let Some(res) = val.get("result") {
                        if let Some(cid) = res.get("conversation_id").and_then(Value::as_str) {
                            session_id = Some(cid.to_string());
                        }
                        if let Some(r) = res.get("response").and_then(Value::as_str) {
                            final_response = Some(r.to_string());
                        }
                        if let Some(u) = res.get("usage") {
                            usage = Some(Usage {
                                input_tokens: u.get("input_tokens").and_then(Value::as_u64),
                                output_tokens: u.get("output_tokens").and_then(Value::as_u64),
                                cache_read_tokens: u
                                    .get("cache_read_tokens")
                                    .and_then(Value::as_u64),
                                reasoning_tokens: u.get("thinking_tokens").and_then(Value::as_u64),
                                total_tokens: u.get("total_tokens").and_then(Value::as_u64),
                                ..Default::default()
                            });
                        }
                    }
                }
            } else {
                if val.get("type").and_then(Value::as_str) == Some("init") {
                    if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                        session_id = Some(sid.to_string());
                    }
                }
                if val.get("type").and_then(Value::as_str) == Some("message")
                    && val.get("role").and_then(Value::as_str) == Some("assistant")
                {
                    if let Some(c) = val.get("content").and_then(Value::as_str) {
                        text.push_str(c);
                    }
                }
                if val.get("type").and_then(Value::as_str) == Some("result") {
                    if let Some(stats) = val.get("stats") {
                        usage = Some(Usage {
                            input_tokens: stats.get("input_tokens").and_then(Value::as_u64),
                            output_tokens: stats.get("output_tokens").and_then(Value::as_u64),
                            total_tokens: stats.get("total_tokens").and_then(Value::as_u64),
                            duration_ms: stats.get("duration_ms").and_then(Value::as_u64),
                            ..Default::default()
                        });
                    }
                }
            }
        }

        let out_text = final_response
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(text);
        if out_text.trim().is_empty() {
            return Err(AdapterError::Protocol(
                "Gemini/Antigravity stream did not include a response.".into(),
            ));
        }
        let sid = session_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        Ok((out_text, sid, usage))
    }
}

#[async_trait]
impl AgentAdapter for GeminiAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Gemini
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Gemini)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        self.resolve_cli().ok_or_else(|| {
            AdapterError::Unavailable("Gemini CLI / Antigravity CLI not found".into())
        })?;
        Ok(AgentSession {
            agent: AgentId::Gemini,
            id: format!("pending:gemini:{}", Uuid::new_v4()),
            cwd: options.cwd.clone(),
        })
    }

    async fn send(
        &self,
        session: &mut AgentSession,
        message: &str,
        options: &SendOptions,
    ) -> AdapterResult<AgentResponse> {
        let (exe, is_agy) = self.resolve_cli().ok_or_else(|| {
            AdapterError::Unavailable("Gemini CLI / Antigravity CLI not found".into())
        })?;
        let resume_id = if session.id.starts_with("pending:") {
            None
        } else {
            Some(
                session
                    .id
                    .strip_prefix("agy:")
                    .or_else(|| session.id.strip_prefix("gemini:"))
                    .unwrap_or(&session.id),
            )
        };
        let args = Self::build_args(message, resume_id, options, is_agy);
        let cancel = options.cancel.child_token();
        self.active_cancels
            .lock()
            .expect("lock")
            .insert(session.id.clone(), cancel.clone());
        let cb = options.on_progress.clone();
        let res = run_cli_process(
            &exe,
            &args,
            &options.cwd,
            options.config.limits.agent_timeout_ms,
            options.config.limits.max_output_bytes,
            &HashMap::new(),
            cancel,
            move |line| {
                if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                    let delta = val
                        .pointer("/step_update/text_delta")
                        .or_else(|| val.get("content"))
                        .and_then(Value::as_str);
                    if let Some(d) = delta {
                        let ev = ProgressEvent {
                            delta: Some(d.to_string()),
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
        let output = res?;
        let (text, sid, usage) = Self::parse_stream(&output.stdout, is_agy)?;
        session.id = if is_agy {
            format!("agy:{}", sid)
        } else {
            format!("gemini:{}", sid)
        };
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
            return Err(AdapterError::Protocol("invalid Gemini session id".into()));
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
        let Some((exe, is_agy)) = self.resolve_cli() else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "Gemini CLI / Antigravity CLI no encontrado.".into(),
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
            detail: format!(
                "{} disponible ({})",
                if is_agy {
                    "Antigravity CLI"
                } else {
                    "Gemini CLI"
                },
                exe.display()
            ),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        let Some((exe, is_agy)) = self.resolve_cli() else {
            return Ok(ModelCatalog {
                agent: AgentId::Gemini,
                source: "manual".into(),
                models: vec![],
                detail: "Gemini CLI / Antigravity CLI no detectado.".into(),
                supports_effort: Some(false),
                efforts: None,
                effort_free_form: None,
            });
        };
        if !is_agy {
            return Ok(ModelCatalog {
                agent: AgentId::Gemini,
                source: "manual".into(),
                models: vec![],
                detail: "Escribe un ID de modelo compatible con Gemini CLI.".into(),
                supports_effort: Some(false),
                efforts: None,
                effort_free_form: None,
            });
        }
        let stdout = run_catalog_command(&exe, &[], &["models"])
            .await
            .unwrap_or_default();
        let models: Vec<AvailableModel> = stdout
            .lines()
            .filter_map(|line| {
                let mut parts = line.split_whitespace();
                let id = parts.next()?;
                if !id.contains('-') || id.starts_with('-') {
                    return None;
                }
                let rest: Vec<&str> = parts.collect();
                Some(AvailableModel {
                    id: id.into(),
                    name: if rest.is_empty() {
                        id.into()
                    } else {
                        rest.join(" ")
                    },
                    efforts: None,
                    default_effort: None,
                    default: None,
                })
            })
            .collect();
        Ok(ModelCatalog {
            agent: AgentId::Gemini,
            source: "agy models".into(),
            models,
            detail: "Modelos disponibles en tu sesión de Antigravity.".into(),
            supports_effort: Some(false),
            efforts: None,
            effort_free_form: None,
        })
    }
}
