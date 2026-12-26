use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::telemetry_hub::{SemanticState, WaterfallSpan, WorktreeInfo};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Claude,
    Codex,
    Antigravity,
    GeminiCli,
    Copilot,
    Cursor,
    Opencode,
    Orchestrator,
}

impl ProviderKind {
    pub const ALL: [ProviderKind; 8] = [
        ProviderKind::Claude,
        ProviderKind::Codex,
        ProviderKind::Antigravity,
        ProviderKind::GeminiCli,
        ProviderKind::Copilot,
        ProviderKind::Cursor,
        ProviderKind::Opencode,
        ProviderKind::Orchestrator,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::GeminiCli => "gemini_cli",
            Self::Copilot => "copilot",
            Self::Cursor => "cursor",
            Self::Opencode => "opencode",
            Self::Orchestrator => "orchestrator",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
            Self::GeminiCli => "Gemini CLI",
            Self::Copilot => "GitHub Copilot",
            Self::Cursor => "Cursor",
            Self::Opencode => "OpenCode",
            Self::Orchestrator => "AsteroIDE",
        }
    }

    pub fn from_str_id(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            "gemini_cli" | "gemini" => Some(Self::GeminiCli),
            "copilot" => Some(Self::Copilot),
            "cursor" => Some(Self::Cursor),
            "opencode" => Some(Self::Opencode),
            "orchestrator" => Some(Self::Orchestrator),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentPhase {
    Thinking,
    Exploring,
    Planning,
    Editing,
    RunningCommand,
    Reviewing,
    WaitingInput,
    WaitingHuman,
    Idle,
    Error,
}

impl AgentPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Thinking => "thinking",
            Self::Exploring => "exploring",
            Self::Planning => "planning",
            Self::Editing => "editing",
            Self::RunningCommand => "running_command",
            Self::Reviewing => "reviewing",
            Self::WaitingInput => "waiting_input",
            Self::WaitingHuman => "waiting_human",
            Self::Idle => "idle",
            Self::Error => "error",
        }
    }

    pub fn from_str_id(raw: &str) -> Self {
        match raw {
            "thinking" => Self::Thinking,
            "exploring" => Self::Exploring,
            "planning" => Self::Planning,
            "editing" => Self::Editing,
            "running_command" => Self::RunningCommand,
            "reviewing" => Self::Reviewing,
            "waiting_input" => Self::WaitingInput,
            "waiting_human" => Self::WaitingHuman,
            "error" => Self::Error,
            _ => Self::Idle,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileAction {
    Read,
    Edit,
    Write,
    Delete,
    Search,
}

impl FileAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Edit => "edit",
            Self::Write => "write",
            Self::Delete => "delete",
            Self::Search => "search",
        }
    }

    pub fn is_mutating(self) -> bool {
        matches!(self, Self::Edit | Self::Write | Self::Delete)
    }

    pub fn from_str_id(raw: &str) -> Self {
        match raw {
            "edit" => Self::Edit,
            "write" => Self::Write,
            "delete" => Self::Delete,
            "search" => Self::Search,
            _ => Self::Read,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TelemetryEventKind {
    SessionStarted,
    PhaseChanged,
    ToolCall,
    FileTouch,
    CommandExec,
    SubagentSpawn,
    /// The result of an earlier call (`call_id`). It closes that call and is never stored as a row.
    ToolCompleted,
    TurnCompleted,
    Error,
}

impl TelemetryEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SessionStarted => "session_started",
            Self::PhaseChanged => "phase_changed",
            Self::ToolCall => "tool_call",
            Self::FileTouch => "file_touch",
            Self::CommandExec => "command_exec",
            Self::SubagentSpawn => "subagent_spawn",
            Self::ToolCompleted => "tool_completed",
            Self::TurnCompleted => "turn_completed",
            Self::Error => "error",
        }
    }
}

/// Normalized, secret-redacted telemetry event emitted by any provider collector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryEvent {
    pub session_id: String,
    pub provider: ProviderKind,
    pub workspace_path: String,
    pub timestamp_ms: i64,
    pub phase: AgentPhase,
    pub kind: TelemetryEventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_action: Option<FileAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_redacted: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Provider id that links a running call with its result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    /// Session that launched this one (subagent or delegated CLI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<SessionOrigin>,
}

pub const STATUS_RUNNING: &str = "running";
/// A command that keeps running after its turn, until the provider reports its end.
pub const STATUS_BACKGROUND: &str = "background";

impl TelemetryEvent {
    pub fn new(
        session_id: impl Into<String>,
        provider: ProviderKind,
        workspace_path: impl Into<String>,
        timestamp_ms: i64,
        phase: AgentPhase,
        kind: TelemetryEventKind,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            provider,
            workspace_path: workspace_path.into(),
            timestamp_ms,
            phase,
            kind,
            title: None,
            model: None,
            tool_name: None,
            target_path: None,
            file_action: None,
            command_summary: None,
            detail_redacted: None,
            status: None,
            call_id: None,
            ended_at_ms: None,
            parent_session_id: None,
            origin: None,
        }
    }

    pub fn is_running(&self) -> bool {
        self.ended_at_ms.is_none()
            && matches!(
                self.status.as_deref(),
                Some(STATUS_RUNNING | STATUS_BACKGROUND)
            )
    }

    pub fn is_background(&self) -> bool {
        self.is_running() && self.status.as_deref() == Some(STATUS_BACKGROUND)
    }
}

/// How a session was started, when it is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionOrigin {
    App,
    Cli,
    Subagent,
}

impl SessionOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Cli => "cli",
            Self::Subagent => "subagent",
        }
    }

    pub fn from_str_id(raw: &str) -> Option<Self> {
        match raw {
            "app" => Some(Self::App),
            "cli" => Some(Self::Cli),
            "subagent" => Some(Self::Subagent),
            _ => None,
        }
    }
}

/// Live Telemetry Hub enrichments flattened onto `RadarSession` (`ADR-0009`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHubMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default)]
    pub waiting_human: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_human_since_ms: Option<i64>,
    #[serde(default)]
    pub waiting_human_total_ms: u64,
    #[serde(default)]
    pub model_switches: u32,
    #[serde(default)]
    pub compactions: u32,
    #[serde(default)]
    pub permission_denials: u32,
    #[serde(default)]
    pub tool_failures: u32,
    #[serde(default)]
    pub tool_calls: u32,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_state: Option<SemanticState>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarSession {
    pub id: String,
    pub provider: ProviderKind,
    pub workspace_path: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub current_phase: AgentPhase,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_tool: Option<String>,
    pub started_at_ms: i64,
    pub last_activity_ms: i64,
    pub total_events: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<SessionOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// `None` when the provider gives no way to know its process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_alive: Option<bool>,
    /// Command, file or tool that is running right now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<SessionUsage>,
    #[serde(flatten, default)]
    pub hub: SessionHubMeta,
}

/// Token counters exactly as reported by the provider, normalized so that `input` never includes cache.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenCounts {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// Part of `output_tokens`, never added on top of it.
    pub reasoning_tokens: u64,
}

impl TokenCounts {
    /// Headline total (`D-010`): cache reads are excluded and shown apart.
    pub fn total(&self) -> u64 {
        self.input_tokens + self.cache_write_tokens + self.output_tokens
    }

    /// Size of the prompt sent in one request.
    pub fn context(&self) -> u64 {
        self.input_tokens + self.cache_write_tokens + self.cache_read_tokens
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    #[serde(flatten)]
    pub tokens: TokenCounts,
    pub total_tokens: u64,
    pub requests: u64,
    pub context_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

/// One model request read from a provider's local history.
#[derive(Debug, Clone, PartialEq)]
pub struct UsageRecord {
    /// Provider-unique id: storing the same record twice never counts twice.
    pub id: String,
    pub provider: ProviderKind,
    pub session_id: String,
    pub model: Option<String>,
    pub timestamp_ms: i64,
    pub tokens: TokenCounts,
    pub context_window: Option<u64>,
    pub cost_usd: f64,
    /// Historical total without breakdown (it includes cache reads). Never part of the headline.
    pub unsplit_tokens: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub key: String,
    pub label: String,
    #[serde(flatten)]
    pub tokens: TokenCounts,
    pub total_tokens: u64,
    pub requests: u64,
    pub sessions: u64,
    pub cost_usd: f64,
    pub unsplit_tokens: u64,
    pub first_ms: Option<i64>,
    pub last_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageProgress {
    /// False until every source has been read once.
    pub complete: bool,
    pub sources_done: u64,
    pub sources_total: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub total: UsageBucket,
    pub by_provider: Vec<UsageBucket>,
    pub by_model: Vec<UsageBucket>,
    pub top_sessions: Vec<UsageBucket>,
    /// Local calendar day (`YYYY-MM-DD`) to headline tokens.
    pub by_day: BTreeMap<String, u64>,
    /// Provider id to the reason why its counter is missing or partial.
    pub notes: BTreeMap<String, String>,
    pub progress: UsageProgress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphNodeKind {
    Workspace,
    Worktree,
    Session,
    Subagent,
    TaskBatch,
    File,
    Command,
    McpServer,
    ContextRule,
    Browser,
}

/// Optional causal-graph metadata flattened onto `GraphNode`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNodeMeta {
    #[serde(default)]
    pub level: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_state: Option<SemanticState>,
    #[serde(default)]
    pub waiting_human: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    pub kind: GraphNodeKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<AgentPhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_path: Option<String>,
    /// What the agent says the command is for, when its log has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub active: bool,
    /// The call behind this node has not finished yet.
    #[serde(default)]
    pub running: bool,
    /// Recency/activity heat in `0.0..=1.0`.
    pub heat: f32,
    pub collision: bool,
    pub last_activity_ms: i64,
    pub event_count: u64,
    #[serde(flatten, default)]
    pub meta: GraphNodeMeta,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphEdgeKind {
    BelongsTo,
    WorktreeOf,
    /// A session launched another one (subagent or delegated CLI).
    Delegates,
    BatchOf,
    Read,
    Write,
    Edit,
    Delete,
    Search,
    Exec,
    McpCall,
    ContextLoad,
    ToolError,
    WaitingHuman,
    Collision,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub kind: GraphEdgeKind,
    pub weight: u32,
    pub active: bool,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCollision {
    pub file_path: String,
    pub session_ids: Vec<String>,
    pub providers: Vec<ProviderKind>,
    pub last_touch_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSourceStatus {
    pub provider: ProviderKind,
    pub display_name: String,
    pub detected: bool,
    pub enabled: bool,
    pub watch_paths: Vec<String>,
    pub active_sessions: usize,
    pub total_sessions: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarStats {
    pub active_sessions: usize,
    pub total_sessions: usize,
    pub events_per_minute: f32,
    pub files_read: u64,
    pub files_edited: u64,
    pub files_written: u64,
    pub files_deleted: u64,
    pub commands_run: u64,
    pub collision_count: usize,
    pub phase_counts: BTreeMap<String, u64>,
    pub provider_counts: BTreeMap<String, u64>,
    /// 24 chronological buckets across the window for live sparkline rendering.
    pub activity_buckets: Vec<u32>,
    /// Telemetry Hub KPIs (`ADR-0009`).
    #[serde(default)]
    pub waiting_human_sessions: usize,
    #[serde(default)]
    pub waiting_human_total_ms: u64,
    #[serde(default)]
    pub cache_hit_rate_pct: Option<f64>,
    #[serde(default)]
    pub cache_read_tokens_window: u64,
    #[serde(default)]
    pub prompt_input_tokens_window: u64,
    #[serde(default)]
    pub total_cost_usd: f64,
    #[serde(default)]
    pub root_cost_usd: f64,
    #[serde(default)]
    pub subagent_cost_usd: f64,
    #[serde(default)]
    pub tool_calls_total: u64,
    #[serde(default)]
    pub tool_failures_total: u64,
    #[serde(default)]
    pub tool_failure_rate_pct: f64,
    #[serde(default)]
    pub permission_denials: u64,
    #[serde(default)]
    pub compactions: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarSnapshot {
    pub generated_at_ms: i64,
    pub window_label: String,
    pub live_only: bool,
    pub stats: RadarStats,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub sessions: Vec<RadarSession>,
    pub collisions: Vec<FileCollision>,
    pub sources: Vec<ProviderSourceStatus>,
    pub recent_events: Vec<TelemetryEvent>,
    pub total_events_in_window: u64,
    pub truncated_nodes: usize,
    #[serde(default)]
    pub spans: Vec<WaterfallSpan>,
    #[serde(default)]
    pub worktrees: Vec<WorktreeInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarConfig {
    pub enabled_providers: BTreeMap<ProviderKind, bool>,
    pub watched_workspaces: Vec<String>,
    pub retention_days: u32,
    pub collision_window_secs: u64,
    pub max_graph_nodes: usize,
}

impl Default for RadarConfig {
    fn default() -> Self {
        let mut enabled_providers = BTreeMap::new();
        for p in ProviderKind::ALL {
            enabled_providers.insert(p, true);
        }
        Self {
            enabled_providers,
            watched_workspaces: Vec::new(),
            retention_days: 30,
            collision_window_secs: 600,
            max_graph_nodes: 250,
        }
    }
}

/// Split a tool name in lowercase words: `mcp__x__readFile` -> `mcp`, `x`, `read`, `file`.
fn tool_words(tool_name: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for c in tool_name.chars() {
        if (!c.is_alphanumeric() || (c.is_uppercase() && prev_lower)) && !cur.is_empty() {
            words.push(std::mem::take(&mut cur));
        }
        if c.is_alphanumeric() {
            cur.extend(c.to_lowercase());
        }
        prev_lower = c.is_lowercase() || c.is_ascii_digit();
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    words
}

/// Infer agent phase from a normalized tool name across providers.
/// Whole words are compared, so `NotificationSend` is not a `cat` and `thread` is not a `read`.
pub fn infer_phase_from_tool(tool_name: &str) -> (AgentPhase, Option<FileAction>) {
    let words = tool_words(tool_name);
    let has = |list: &[&str]| words.iter().any(|w| list.contains(&w.as_str()));

    if has(&[
        "todo", "todos", "plan", "task", "tasks", "steps", "agent", "subagent",
    ]) {
        return (AgentPhase::Planning, None);
    }
    if has(&["ask", "question", "approval", "elicitation"]) {
        return (AgentPhase::WaitingInput, None);
    }
    if has(&["edit", "multiedit", "replace", "patch", "str"]) {
        return (AgentPhase::Editing, Some(FileAction::Edit));
    }
    if has(&["write", "create", "save"]) {
        return (AgentPhase::Editing, Some(FileAction::Write));
    }
    if has(&["delete", "remove"]) {
        return (AgentPhase::Editing, Some(FileAction::Delete));
    }
    if has(&["grep", "glob", "find", "search", "rg"]) {
        return (AgentPhase::Exploring, Some(FileAction::Search));
    }
    if has(&["read", "view", "cat", "list", "ls", "dir", "open"]) {
        return (AgentPhase::Exploring, Some(FileAction::Read));
    }
    if has(&[
        "bash",
        "shell",
        "powershell",
        "exec",
        "execute",
        "command",
        "terminal",
        "run",
    ]) {
        return (AgentPhase::RunningCommand, None);
    }
    if has(&["review", "diff", "audit"]) {
        return (AgentPhase::Reviewing, None);
    }
    (AgentPhase::Thinking, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_phase_and_file_action_from_cross_provider_tool_names() {
        assert_eq!(
            infer_phase_from_tool("Edit"),
            (AgentPhase::Editing, Some(FileAction::Edit))
        );
        assert_eq!(
            infer_phase_from_tool("read_file"),
            (AgentPhase::Exploring, Some(FileAction::Read))
        );
        assert_eq!(
            infer_phase_from_tool("run_command"),
            (AgentPhase::RunningCommand, None)
        );
        assert_eq!(
            infer_phase_from_tool("Grep"),
            (AgentPhase::Exploring, Some(FileAction::Search))
        );
    }

    #[test]
    fn compares_whole_words_of_the_tool_name() {
        for name in [
            "PushNotification",
            "send_thread_reply",
            "redirect",
            "applicationInfo",
        ] {
            assert_eq!(
                infer_phase_from_tool(name),
                (AgentPhase::Thinking, None),
                "{name}"
            );
        }
        assert_eq!(
            infer_phase_from_tool("TodoWrite"),
            (AgentPhase::Planning, None)
        );
        assert_eq!(
            infer_phase_from_tool("AskUserQuestion"),
            (AgentPhase::WaitingInput, None)
        );
        assert_eq!(
            infer_phase_from_tool("str_replace_editor"),
            (AgentPhase::Editing, Some(FileAction::Edit))
        );
    }

    #[test]
    fn headline_total_leaves_cache_reads_out() {
        let t = TokenCounts {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 1000,
            cache_write_tokens: 20,
            reasoning_tokens: 3,
        };
        assert_eq!(t.total(), 35);
        assert_eq!(t.context(), 1030);
    }
}
