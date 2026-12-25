use asteroide_domain::config::AgentId;
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use std::collections::VecDeque;
use std::sync::Mutex;
use uuid::Uuid;

use crate::traits::{
    AdapterError, AdapterResult, AgentAdapter, AgentResponse, AgentSession, AgentStatus,
    HarnessApproval, ProgressEvent, SendOptions,
};

#[derive(Debug, Clone)]
pub struct MockReply {
    pub text: String,
    pub require_harness_approval: bool,
    pub fail_with: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

impl MockReply {
    pub fn ok(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            require_harness_approval: false,
            fail_with: None,
            input_tokens: 120,
            output_tokens: 80,
        }
    }
}

/// Deterministic simulated adapter for unit & E2E tests (never calls real models).
pub struct MockAdapter {
    agent: AgentId,
    replies: Mutex<VecDeque<MockReply>>,
    recorded_prompts: Mutex<Vec<String>>,
}

impl MockAdapter {
    pub fn new(agent: AgentId, replies: Vec<MockReply>) -> Self {
        Self {
            agent,
            replies: Mutex::new(replies.into()),
            recorded_prompts: Mutex::new(Vec::new()),
        }
    }

    pub fn recorded_prompts(&self) -> Vec<String> {
        self.recorded_prompts.lock().expect("lock").clone()
    }
}

#[async_trait]
impl AgentAdapter for MockAdapter {
    fn agent(&self) -> AgentId {
        self.agent
    }

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession> {
        Ok(AgentSession {
            agent: self.agent,
            id: format!("mock:{}:{}", self.agent.as_str(), Uuid::new_v4()),
            cwd: options.cwd.clone(),
        })
    }

    async fn send(
        &self,
        session: &mut AgentSession,
        message: &str,
        options: &SendOptions,
    ) -> AdapterResult<AgentResponse> {
        self.recorded_prompts
            .lock()
            .expect("lock")
            .push(message.to_string());

        let reply = self
            .replies
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or_else(|| MockReply::ok(format!("[mock {}] completed", self.agent.as_str())));

        if reply.require_harness_approval {
            let accepted = (options.on_approval)(HarnessApproval {
                kind: "harness-command".into(),
                request_id: serde_json::json!(1),
                details: "Simulated command approval".into(),
            })
            .await;
            if !accepted {
                return Err(AdapterError::Interrupted);
            }
        }

        if let Some(err) = reply.fail_with {
            return Err(AdapterError::Process(err));
        }

        if let Some(ref cb) = options.on_progress {
            cb(ProgressEvent {
                step: Some(format!("Ejecutando {}…", self.agent.as_str())),
                delta: Some(reply.text.clone()),
                session_id: Some(session.id.clone()),
                ..Default::default()
            });
        }

        Ok(AgentResponse {
            text: reply.text,
            session_id: session.id.clone(),
            exit_code: 0,
            usage: Some(Usage {
                input_tokens: Some(reply.input_tokens),
                output_tokens: Some(reply.output_tokens),
                total_tokens: Some(reply.input_tokens + reply.output_tokens),
                ..Default::default()
            }),
        })
    }

    async fn resume(&self, _session: &AgentSession, _options: &SendOptions) -> AdapterResult<()> {
        Ok(())
    }

    async fn interrupt(&self, _session: &AgentSession) -> AdapterResult<()> {
        Ok(())
    }

    async fn get_status(&self, _session: Option<&AgentSession>) -> AgentStatus {
        AgentStatus {
            available: true,
            native_detected: true,
            state: "ready".into(),
            detail: format!("Simulated {} adapter ready.", self.agent.as_str()),
        }
    }
}
