use asteroide_domain::config::{AgentId, OrchestratorConfig};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

use crate::capabilities::normalize_effort;
use crate::process::{
    resolve_harness_executable, run_catalog_command, run_cli_process, MAX_PROMPT_CHARS,
};
use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    AvailableModel, ModelCatalog, ProgressEvent, SendOptions,
};

pub struct OpenCodeAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for OpenCodeAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl OpenCodeAdapter {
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
        let profile = options.config.profiles.get(&options.stage.profile);
        let provider = profile.and_then(|p| p.provider.as_deref());
        let variant = normalize_effort(AgentId::Opencode, options.profile_effort.as_deref());

        let mut model = match (provider, options.profile_model.as_deref().map(str::trim)) {
            (_, Some(m)) if m.contains('/') => Some(m.to_string()),
            (Some(p), Some(m)) if !m.is_empty() => Some(format!("{}/{}", p, m)),
            (_, Some(m)) if !m.is_empty() => Some(m.to_string()),
            _ => None,
        };
        if let (Some(ref mut m), Some(v)) = (&mut model, variant) {
            if !m.contains('#') {
                m.push('#');
                m.push_str(&v);
            }
        }

        let mut args = vec![
            "run".into(),
            "--standalone".into(),
            "--format".into(),
            "json".into(),
            "--thinking".into(),
        ];
        if let Some(m) = model {
            args.push("--model".into());
            args.push(m);
        }
        if options
            .config
            .agents
            .get(&AgentId::Opencode)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false)
        {
            args.push("--auto".into());
        }
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            args.push("--session".into());
            args.push(sid.into());
        }
        args.push("--".into());
        args.push(safe_msg);
        args
    }

    pub fn parse_stream(output: &str) -> AdapterResult<(String, String, Option<Usage>)> {
        let mut text = String::new();
        let mut session_id: Option<String> = None;
        let mut usage: Option<Usage> = None;

        for line in output.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if let Some(sid) = val
                .get("sessionID")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
            {
                session_id = Some(sid.to_string());
            }
            match val.get("type").and_then(Value::as_str).unwrap_or("") {
                "text" => {
                    if let Some(t) = val
                        .pointer("/part/text")
                        .or_else(|| val.get("text"))
                        .and_then(Value::as_str)
                    {
                        text.push_str(t);
                    }
                }
                "step_finish" => {
                    if let Some(toks) = val.pointer("/part/tokens") {
                        usage = Some(Usage {
                            input_tokens: toks.get("input").and_then(Value::as_u64),
                            output_tokens: toks.get("output").and_then(Value::as_u64),
                            reasoning_tokens: toks.get("reasoning").and_then(Value::as_u64),
                            cost_usd: val.pointer("/part/cost").and_then(Value::as_f64),
                            ..Default::default()
                        });
                    }
                }
                "error" => {
                    let msg = val
                        .get("error")
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "OpenCode error".into());
                    if text.trim().is_empty() {
                        return Err(AdapterError::Protocol(redact_secrets(&msg)));
                    }
                }
                _ => {}
            }
        }
        if text.trim().is_empty() {
            return Err(AdapterError::Protocol(
                "OpenCode CLI stream did not emit text output.".into(),
            ));
        }
        Ok((
            text,
            session_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
            usage,
        ))
    }
}

#[async_trait]
impl AgentAdapter for OpenCodeAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Opencode
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Opencode)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        resolve_harness_executable("opencode", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("OpenCode CLI not found".into()))?;
        Ok(AgentSession {
            agent: AgentId::Opencode,
            id: format!("pending:opencode:{}", Uuid::new_v4()),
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
        let exe = resolve_harness_executable("opencode", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("OpenCode CLI not found".into()))?;
        let resume_id = if session.id.starts_with("pending:") {
            None
        } else {
            Some(session.id.strip_prefix("opencode:").unwrap_or(&session.id))
        };
        let args = Self::build_args(message, resume_id, options);
        let cancel = options.cancel.child_token();
        self.active_cancels
            .lock()
            .expect("lock")
            .insert(session.id.clone(), cancel.clone());
        let mut extra_env = HashMap::new();
        extra_env.insert(
            "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS".into(),
            "1800000".into(),
        );
        let cb = options.on_progress.clone();
        let run = run_cli_process(
            &exe,
            &args,
            &options.cwd,
            options.config.limits.agent_timeout_ms,
            options.config.limits.max_output_bytes,
            &extra_env,
            cancel,
            move |line| {
                if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
                    if val.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(t) = val.pointer("/part/text").and_then(Value::as_str) {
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
        session.id = format!("opencode:{}", sid);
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
            return Err(AdapterError::Protocol("invalid OpenCode session id".into()));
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
        let Some(exe) = resolve_harness_executable("opencode", cmd.as_deref()) else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "OpenCode CLI no encontrado.".into(),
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
            detail: format!("OpenCode CLI disponible ({})", exe.display()),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        let Some(exe) = resolve_harness_executable("opencode", cmd.as_deref()) else {
            return Ok(ModelCatalog {
                agent: AgentId::Opencode,
                source: "manual".into(),
                models: vec![],
                detail: "OpenCode CLI no detectado.".into(),
                supports_effort: Some(true),
                efforts: None,
                effort_free_form: Some(true),
            });
        };
        let stdout = run_catalog_command(&exe, &[], &["models"])
            .await
            .unwrap_or_default();
        let models: Vec<AvailableModel> = stdout
            .lines()
            .filter_map(|line| {
                let id = line.trim();
                if id.contains('/') && !id.contains(' ') {
                    Some(AvailableModel {
                        id: id.into(),
                        name: id.into(),
                        efforts: None,
                        default_effort: None,
                        default: None,
                    })
                } else {
                    None
                }
            })
            .collect();
        Ok(ModelCatalog {
            agent: AgentId::Opencode,
            source: "opencode models".into(),
            models,
            detail: "Modelos provider/model de OpenCode (effort libre con #variant).".into(),
            supports_effort: Some(true),
            efforts: None,
            effort_free_form: Some(true),
        })
    }
}
