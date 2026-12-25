use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::error::{DomainError, DomainResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentId {
    Claude,
    Codex,
    Gemini,
    Opencode,
    Cursor,
    Copilot,
}

impl AgentId {
    pub const ALL: [AgentId; 6] = [
        AgentId::Claude,
        AgentId::Codex,
        AgentId::Gemini,
        AgentId::Opencode,
        AgentId::Cursor,
        AgentId::Copilot,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AgentId::Claude => "claude",
            AgentId::Codex => "codex",
            AgentId::Gemini => "gemini",
            AgentId::Opencode => "opencode",
            AgentId::Cursor => "cursor",
            AgentId::Copilot => "copilot",
        }
    }

    pub fn parse_loose(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude-code" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "gemini" | "antigravity" | "agy" => Some(Self::Gemini),
            "opencode" | "open-code" => Some(Self::Opencode),
            "cursor" | "cursor-agent" => Some(Self::Cursor),
            "copilot" | "github-copilot" => Some(Self::Copilot),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntegrationKind {
    Cli,
    AppServer,
    CliUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentConfig {
    pub enabled: bool,
    pub executable: AgentId,
    pub integration: IntegrationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approve: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProfileConfig {
    pub agent: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub enabled: bool,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Planner,
    Critic,
    Reconciler,
    Implementer,
    Reviewer,
    Security,
    Auditor,
    UnitTests,
    Debugger,
}

impl Role {
    pub const ALL: [Role; 9] = [
        Role::Planner,
        Role::Critic,
        Role::Reconciler,
        Role::Implementer,
        Role::Reviewer,
        Role::Security,
        Role::Auditor,
        Role::UnitTests,
        Role::Debugger,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Planner => "planner",
            Role::Critic => "critic",
            Role::Reconciler => "reconciler",
            Role::Implementer => "implementer",
            Role::Reviewer => "reviewer",
            Role::Security => "security",
            Role::Auditor => "auditor",
            Role::UnitTests => "unit_tests",
            Role::Debugger => "debugger",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateMode {
    Required,
    Optional,
    Bypass,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateConfig {
    pub human: GateMode,
    pub consensus: GateMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<GateMode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageCondition {
    Always,
    OnRisk,
    OnRedChecks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageConfig {
    pub id: String,
    pub profile: String,
    pub role: Role,
    pub enabled: bool,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub gate: GateConfig,
    #[serde(default)]
    pub parallel_safe: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<StageCondition>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoleConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_customized: Option<bool>,
    #[serde(default = "default_true")]
    pub generate_artifact: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_path: Option<String>,
    #[serde(default)]
    pub emits_verdict: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckCommand {
    pub id: String,
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChecksConfig {
    pub enabled: bool,
    pub commands: Vec<CheckCommand>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutingConfig {
    pub auto: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanHandoffConfig {
    pub share_session: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_changed_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsensusConfig {
    pub max_rounds: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitsConfig {
    pub agent_timeout_ms: u64,
    pub max_output_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxConfig {
    pub network_access: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewChatDefaultsConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate: Option<GateConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_gates: Option<BTreeMap<Role, GateConfig>>,
    pub auto_approve_all: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CorrectionLoopConfig {
    pub max_iterations: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixer_context_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_keeps_session: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RiskGatesConfig {
    pub sensitive_patterns: Vec<String>,
    pub max_files: usize,
}

impl Default for RiskGatesConfig {
    fn default() -> Self {
        Self {
            sensitive_patterns: [
                ".env",
                "secret",
                "credential",
                "password",
                "auth",
                "token",
                "package.json",
                "lock",
                "migration",
                "dockerfile",
                ".github/",
                "security",
            ]
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
            max_files: 25,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_digest_chars")]
    pub digest_max_chars: usize,
    #[serde(default = "default_file_kb")]
    pub file_max_kb: usize,
}

fn default_digest_chars() -> usize {
    1400
}
fn default_file_kb() -> usize {
    64
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            digest_max_chars: 1400,
            file_max_kb: 64,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchestratorConfig {
    pub version: u32,
    pub workspace_root: String,
    pub consensus: ConsensusConfig,
    pub limits: LimitsConfig,
    pub sandbox: SandboxConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_resume: Option<bool>,
    pub agents: BTreeMap<AgentId, AgentConfig>,
    pub profiles: BTreeMap<String, ProfileConfig>,
    pub role_profiles: BTreeMap<Role, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_models: Option<BTreeMap<Role, Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_efforts: Option<BTreeMap<Role, Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_configs: Option<BTreeMap<Role, RoleConfig>>,
    pub pipeline: Vec<StageConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_chat_defaults: Option<NewChatDefaultsConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correction_loop: Option<CorrectionLoopConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<ChecksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing: Option<RoutingConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_handoff: Option<PlanHandoffConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_gates: Option<RiskGatesConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryConfig>,
}

impl OrchestratorConfig {
    pub fn validate(&self) -> DomainResult<()> {
        if self.version != 1 {
            return Err(DomainError::Validation(format!(
                "unsupported config version: {}",
                self.version
            )));
        }
        if self.workspace_root.trim().is_empty() || self.workspace_root.len() > 1000 {
            return Err(DomainError::Validation("invalid workspaceRoot".into()));
        }
        if self.consensus.max_rounds < 1 || self.consensus.max_rounds > 5 {
            return Err(DomainError::Validation(
                "consensus.maxRounds must be between 1 and 5".into(),
            ));
        }
        if self.limits.max_output_bytes < 1024 || self.limits.max_output_bytes > 10_000_000 {
            return Err(DomainError::Validation(
                "limits.maxOutputBytes out of bounds".into(),
            ));
        }
        if self.pipeline.is_empty() || self.pipeline.len() > 64 {
            return Err(DomainError::Validation(
                "pipeline must have 1..=64 stages".into(),
            ));
        }
        for (role, profile_id) in &self.role_profiles {
            if !self.profiles.contains_key(profile_id) {
                return Err(DomainError::Validation(format!(
                    "role {:?} references unknown profile '{}'",
                    role, profile_id
                )));
            }
        }
        crate::pipeline::validate_pipeline(&self.pipeline, &self.profiles)?;
        Ok(())
    }
}
