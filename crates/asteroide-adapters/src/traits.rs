use asteroide_domain::config::{AgentId, OrchestratorConfig, StageConfig};
use asteroide_domain::task::Usage;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use thiserror::Error;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Error)]
pub enum AdapterError {
    #[error("harness unavailable: {0}")]
    Unavailable(String),

    #[error("security violation: {0}")]
    Security(String),

    #[error("process error: {0}")]
    Process(String),

    #[error("protocol error: {0}")]
    Protocol(String),

    #[error("interrupted")]
    Interrupted,

    #[error("timeout after {0}ms")]
    Timeout(u64),
}

pub type AdapterResult<T> = Result<T, AdapterError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub agent: AgentId,
    pub id: String,
    pub cwd: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessApproval {
    pub kind: String,
    pub request_id: serde_json::Value,
    pub details: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub text: String,
    pub failed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<ToolResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentResponse {
    pub text: String,
    pub session_id: String,
    pub exit_code: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub available: bool,
    pub native_detected: bool,
    pub state: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableEffort {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableModel {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<AvailableEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    pub agent: AgentId,
    pub source: String,
    pub models: Vec<AvailableModel>,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_effort: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<AvailableEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_free_form: Option<bool>,
}

pub type ApprovalCallback = Arc<
    dyn Fn(HarnessApproval) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        + Send
        + Sync,
>;
pub type ProgressCallback = Arc<dyn Fn(ProgressEvent) + Send + Sync>;

#[derive(Clone)]
pub struct SendOptions {
    pub profile_model: Option<String>,
    pub profile_effort: Option<String>,
    pub stage: StageConfig,
    pub config: OrchestratorConfig,
    pub cwd: PathBuf,
    pub on_approval: ApprovalCallback,
    pub on_progress: Option<ProgressCallback>,
    pub cancel: CancellationToken,
    pub bridge_mcp_config: Option<String>,
}

#[async_trait]
pub trait AgentAdapter: Send + Sync {
    fn agent(&self) -> AgentId;

    fn configure(&self, _config: &OrchestratorConfig) {}

    async fn start_session(&self, options: &SendOptions) -> AdapterResult<AgentSession>;

    async fn send(
        &self,
        session: &mut AgentSession,
        message: &str,
        options: &SendOptions,
    ) -> AdapterResult<AgentResponse>;

    async fn resume(&self, session: &AgentSession, options: &SendOptions) -> AdapterResult<()>;

    async fn interrupt(&self, session: &AgentSession) -> AdapterResult<()>;

    async fn get_status(&self, session: Option<&AgentSession>) -> AgentStatus;

    async fn list_models(&self, _refresh: bool) -> AdapterResult<ModelCatalog> {
        Ok(ModelCatalog {
            agent: self.agent(),
            source: "manual".into(),
            models: vec![],
            detail: "Manual model entry supported.".into(),
            supports_effort: Some(false),
            efforts: None,
            effort_free_form: None,
        })
    }
}

pub struct AdapterRegistry {
    adapters: HashMap<AgentId, Arc<dyn AgentAdapter>>,
}

impl AdapterRegistry {
    pub fn native_default() -> Self {
        let mut adapters: HashMap<AgentId, Arc<dyn AgentAdapter>> = HashMap::new();
        adapters.insert(AgentId::Claude, Arc::new(crate::ClaudeAdapter::new()));
        adapters.insert(AgentId::Codex, Arc::new(crate::CodexAdapter::new()));
        adapters.insert(AgentId::Gemini, Arc::new(crate::GeminiAdapter::new()));
        adapters.insert(AgentId::Opencode, Arc::new(crate::OpenCodeAdapter::new()));
        adapters.insert(AgentId::Cursor, Arc::new(crate::CursorAdapter::new()));
        adapters.insert(AgentId::Copilot, Arc::new(crate::CopilotAdapter::new()));
        Self { adapters }
    }

    pub fn from_map(adapters: HashMap<AgentId, Arc<dyn AgentAdapter>>) -> Self {
        Self { adapters }
    }

    pub fn get(&self, agent: AgentId) -> Option<Arc<dyn AgentAdapter>> {
        self.adapters.get(&agent).cloned()
    }

    pub fn configure_all(&self, config: &OrchestratorConfig) {
        for adapter in self.adapters.values() {
            adapter.configure(config);
        }
    }

    pub fn all(&self) -> Vec<(AgentId, Arc<dyn AgentAdapter>)> {
        AgentId::ALL
            .iter()
            .filter_map(|id| self.adapters.get(id).map(|a| (*id, a.clone())))
            .collect()
    }
}
