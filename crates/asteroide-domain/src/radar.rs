use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GraphNodeKind {
    Workspace,
    Session,
    File,
    Command,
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
    pub active: bool,
    /// Recency/activity heat in `0.0..=1.0`.
    pub heat: f32,
    pub collision: bool,
    pub last_activity_ms: i64,
    pub event_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GraphEdgeKind {
    BelongsTo,
    Read,
    Write,
    Edit,
    Delete,
    Search,
    Exec,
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

/// Infer agent phase from a normalized tool name across providers.
pub fn infer_phase_from_tool(tool_name: &str) -> (AgentPhase, Option<FileAction>) {
    let lower = tool_name.to_ascii_lowercase();
    if lower.contains("write") || lower.contains("create") || lower.contains("save") {
        return (AgentPhase::Editing, Some(FileAction::Write));
    }
    if lower.contains("edit")
        || lower.contains("replace")
        || lower.contains("patch")
        || lower.contains("str_replace")
        || lower.contains("multiedit")
    {
        return (AgentPhase::Editing, Some(FileAction::Edit));
    }
    if lower.contains("delete") || lower.contains("remove") {
        return (AgentPhase::Editing, Some(FileAction::Delete));
    }
    if lower.contains("read")
        || lower.contains("view")
        || lower.contains("cat")
        || lower.contains("list")
        || lower.contains("dir")
    {
        return (AgentPhase::Exploring, Some(FileAction::Read));
    }
    if lower.contains("grep")
        || lower.contains("glob")
        || lower.contains("find")
        || lower.contains("search")
    {
        return (AgentPhase::Exploring, Some(FileAction::Search));
    }
    if lower.contains("bash")
        || lower.contains("shell")
        || lower.contains("exec")
        || lower.contains("command")
        || lower.contains("terminal")
    {
        return (AgentPhase::RunningCommand, None);
    }
    if lower.contains("plan") || lower.contains("todo") || lower.contains("task") {
        return (AgentPhase::Planning, None);
    }
    if lower.contains("ask") || lower.contains("question") || lower.contains("approval") {
        return (AgentPhase::WaitingInput, None);
    }
    if lower.contains("review") || lower.contains("diff") || lower.contains("audit") {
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
}
