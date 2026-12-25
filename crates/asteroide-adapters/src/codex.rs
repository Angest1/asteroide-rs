use asteroide_domain::config::{AgentId, OrchestratorConfig};
use asteroide_domain::security::{bounded_chars, redact_secrets};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::capabilities::normalize_effort;
use crate::process::{resolve_harness_executable, MAX_PROMPT_CHARS};
use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    AvailableEffort, AvailableModel, HarnessApproval, ModelCatalog, ProgressEvent, SendOptions,
};

pub struct CodexAdapter {
    configured_cmd: Mutex<Option<String>>,
    active_cancels: Mutex<HashMap<String, tokio_util::sync::CancellationToken>>,
}

impl Default for CodexAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl CodexAdapter {
    pub fn new() -> Self {
        Self {
            configured_cmd: Mutex::new(None),
            active_cancels: Mutex::new(HashMap::new()),
        }
    }

    async fn run_app_server_turn(
        exe: &Path,
        cwd: &Path,
        existing_thread: Option<&str>,
        message: &str,
        options: &SendOptions,
        cancel: tokio_util::sync::CancellationToken,
    ) -> AdapterResult<(String, String, Option<Usage>)> {
        let mut cmd = Command::new(exe);
        cmd.args(["app-server", "--listen", "stdio://"])
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if std::env::var_os("HOME").is_none() {
            if let Some(up) = std::env::var_os("USERPROFILE") {
                cmd.env("HOME", up);
            }
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| AdapterError::Process(format!("failed to spawn codex app-server: {e}")))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| AdapterError::Process("missing codex stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AdapterError::Process("missing codex stdout".into()))?;
        let mut lines = BufReader::new(stdout).lines();

        let auto = options
            .config
            .agents
            .get(&AgentId::Codex)
            .and_then(|a| a.auto_approve)
            .unwrap_or(false);
        let approval_policy = if auto { "never" } else { "on-request" };
        let sandbox_mode = if auto {
            "danger-full-access"
        } else {
            "workspace-write"
        };

        // 1. Initialize
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "asteroide-rs", "version": "0.1.0" },
                "capabilities": {}
            }
        });
        write_jsonl(&mut stdin, &init_req).await?;
        wait_response(&mut lines, 1, &cancel).await?;
        write_jsonl(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
        )
        .await?;

        // 2. Start or resume thread
        let thread_id = if let Some(tid) = existing_thread.filter(|s| !s.is_empty()) {
            write_jsonl(
                &mut stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "thread/resume",
                    "params": {
                        "threadId": tid,
                        "cwd": cwd.to_string_lossy(),
                        "approvalPolicy": approval_policy,
                        "sandbox": sandbox_mode
                    }
                }),
            )
            .await?;
            let _ = wait_response(&mut lines, 2, &cancel).await?;
            tid.to_string()
        } else {
            write_jsonl(
                &mut stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "thread/start",
                    "params": {
                        "cwd": cwd.to_string_lossy(),
                        "model": options.profile_model,
                        "approvalPolicy": approval_policy,
                        "sandbox": sandbox_mode
                    }
                }),
            )
            .await?;
            let res = wait_response(&mut lines, 2, &cancel).await?;
            res.pointer("/thread/id")
                .or_else(|| res.get("threadId"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AdapterError::Protocol("codex thread/start missing thread id".into())
                })?
                .to_string()
        };

        // 3. Start turn
        let safe_msg = bounded_chars(message, MAX_PROMPT_CHARS);
        let effort = normalize_effort(AgentId::Codex, options.profile_effort.as_deref());
        let mut turn_params = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": safe_msg }],
            "approvalPolicy": approval_policy,
            "sandbox": sandbox_mode
        });
        if let Some(m) = options.profile_model.as_deref().filter(|s| !s.is_empty()) {
            turn_params["model"] = json!(m);
        }
        if let Some(ef) = effort {
            turn_params["effort"] = json!(ef);
        }
        write_jsonl(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "turn/start", "params": turn_params }),
        )
        .await?;

        let mut text = String::new();
        let mut usage: Option<Usage> = None;

        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = child.kill().await;
                    return Err(AdapterError::Interrupted);
                }
                next = lines.next_line() => {
                    let Some(line) = next.map_err(|e| AdapterError::Process(e.to_string()))? else {
                        break;
                    };
                    let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    // Handle server-initiated approval requests
                    if let (Some(req_id), Some(method)) = (msg.get("id"), msg.get("method").and_then(Value::as_str)) {
                        let approved = if auto {
                            true
                        } else {
                            let details = redact_secrets(&msg.get("params").map(|p| p.to_string()).unwrap_or_default());
                            let kind = if method.contains("file") { "harness-file-change" } else { "harness-command" };
                            (options.on_approval)(HarnessApproval {
                                kind: kind.into(),
                                request_id: req_id.clone(),
                                details: bounded_chars(&details, 2000),
                            }).await
                        };
                        let decision = if approved { "accept" } else { "decline" };
                        let _ = write_jsonl(&mut stdin, &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": { "decision": decision }
                        })).await;
                        continue;
                    }
                    if let Some(method) = msg.get("method").and_then(Value::as_str) {
                        let params = msg.get("params").unwrap_or(&Value::Null);
                        match method {
                            "item/agentMessage/delta" => {
                                if let Some(d) = params.get("delta").and_then(Value::as_str) {
                                    text.push_str(d);
                                    if let Some(ref cb) = options.on_progress {
                                        cb(ProgressEvent { delta: Some(d.into()), ..Default::default() });
                                    }
                                }
                            }
                            "item/reasoning/delta" => {
                                if let Some(d) = params.get("delta").and_then(Value::as_str) {
                                    if let Some(ref cb) = options.on_progress {
                                        cb(ProgressEvent { reasoning: Some(d.into()), ..Default::default() });
                                    }
                                }
                            }
                            "thread/tokenUsage/updated" => {
                                let cached = params.pointer("/tokenUsage/total/cachedInputTokens").and_then(Value::as_u64);
                                usage = Some(Usage {
                                    // Codex counts the cache inside the input.
                                    input_tokens: params.pointer("/tokenUsage/total/inputTokens").and_then(Value::as_u64)
                                        .map(|i| i.saturating_sub(cached.unwrap_or(0))),
                                    cache_read_tokens: cached,
                                    output_tokens: params.pointer("/tokenUsage/total/outputTokens").and_then(Value::as_u64),
                                    total_tokens: params.pointer("/tokenUsage/total/totalTokens").and_then(Value::as_u64),
                                    ..Default::default()
                                });
                            }
                            "turn/completed" => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        let _ = child.kill().await;
        Ok((text, thread_id, usage))
    }
}

async fn write_jsonl(stdin: &mut tokio::process::ChildStdin, val: &Value) -> AdapterResult<()> {
    let mut line = serde_json::to_string(val).map_err(|e| AdapterError::Protocol(e.to_string()))?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| AdapterError::Process(e.to_string()))?;
    stdin
        .flush()
        .await
        .map_err(|e| AdapterError::Process(e.to_string()))?;
    Ok(())
}

async fn wait_response(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    id: u64,
    cancel: &tokio_util::sync::CancellationToken,
) -> AdapterResult<Value> {
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return Err(AdapterError::Interrupted),
            next = lines.next_line() => {
                let Some(line) = next.map_err(|e| AdapterError::Process(e.to_string()))? else {
                    return Err(AdapterError::Protocol("codex app-server closed before response".into()));
                };
                let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if val.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(err) = val.get("error") {
                        return Err(AdapterError::Protocol(format!("codex error: {}", err)));
                    }
                    return Ok(val.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
    }
}

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn agent(&self) -> AgentId {
        AgentId::Codex
    }

    fn configure(&self, config: &OrchestratorConfig) {
        let cmd = config
            .agents
            .get(&AgentId::Codex)
            .and_then(|a| a.command.clone());
        *self.configured_cmd.lock().expect("lock") = cmd;
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        let cmd = self.configured_cmd.lock().expect("lock").clone();
        resolve_harness_executable("codex", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Codex CLI not found".into()))?;
        Ok(AgentSession {
            agent: AgentId::Codex,
            id: format!("pending:codex:{}", uuid::Uuid::new_v4()),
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
        let exe = resolve_harness_executable("codex", cmd.as_deref())
            .ok_or_else(|| AdapterError::Unavailable("Codex CLI not found".into()))?;
        let existing = if session.id.starts_with("pending:") {
            None
        } else {
            Some(session.id.as_str())
        };
        let cancel = options.cancel.child_token();
        self.active_cancels
            .lock()
            .expect("lock")
            .insert(session.id.clone(), cancel.clone());
        let res =
            Self::run_app_server_turn(&exe, &options.cwd, existing, message, options, cancel).await;
        self.active_cancels
            .lock()
            .expect("lock")
            .remove(&session.id);
        let (text, thread_id, usage) = res?;
        session.id = thread_id.clone();
        Ok(AgentResponse {
            text: bounded_chars(
                &redact_secrets(&text),
                options.config.limits.max_output_bytes,
            ),
            session_id: thread_id,
            exit_code: 0,
            usage,
        })
    }

    async fn resume(&self, session: &AgentSession, _options: &SendOptions) -> AdapterResult<()> {
        if session.id.trim().is_empty() {
            return Err(AdapterError::Protocol("invalid Codex session id".into()));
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
        let Some(exe) = resolve_harness_executable("codex", cmd.as_deref()) else {
            return AgentStatus {
                available: false,
                native_detected: false,
                state: "unavailable".into(),
                detail: "Codex CLI no encontrado.".into(),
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
                "Codex CLI disponible ({}); app-server bajo demanda.",
                exe.display()
            ),
        }
    }

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        let efforts = vec![
            AvailableEffort {
                id: "low".into(),
                name: "Low".into(),
                description: None,
            },
            AvailableEffort {
                id: "medium".into(),
                name: "Medium".into(),
                description: None,
            },
            AvailableEffort {
                id: "high".into(),
                name: "High".into(),
                description: None,
            },
            AvailableEffort {
                id: "xhigh".into(),
                name: "Extra high".into(),
                description: None,
            },
        ];
        Ok(ModelCatalog {
            agent: AgentId::Codex,
            source: "Codex app-server".into(),
            models: vec![AvailableModel {
                id: "gpt-6-luna".into(),
                name: "GPT-6 Luna".into(),
                efforts: Some(efforts.clone()),
                default_effort: Some("high".into()),
                default: Some(true),
            }],
            detail: "Catálogo de Codex; soporta niveles de esfuerzo por turno.".into(),
            supports_effort: Some(true),
            efforts: Some(efforts),
            effort_free_form: Some(false),
        })
    }
}
