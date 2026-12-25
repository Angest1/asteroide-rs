//! Native harness integrations behind `AgentAdapter` plus deterministic `MockAdapter`.

pub mod capabilities;
pub mod claude;
pub mod codex;
pub mod copilot;
pub mod cursor;
pub mod gemini;
pub mod mock;
pub mod opencode;
pub mod process;
pub mod traits;

pub use capabilities::{effort_capability, normalize_effort};
pub use claude::ClaudeAdapter;
pub use codex::CodexAdapter;
pub use copilot::CopilotAdapter;
pub use cursor::CursorAdapter;
pub use gemini::GeminiAdapter;
pub use mock::{MockAdapter, MockReply};
pub use opencode::OpenCodeAdapter;
pub use process::{resolve_check_command, resolve_executable, resolve_harness_executable};
pub use traits::{
    AdapterError, AdapterRegistry, AdapterResult, AgentAdapter, AgentResponse, AgentSession,
    AgentStatus, AvailableEffort, AvailableModel, HarnessApproval, ModelCatalog, ProgressEvent,
    SendOptions, ToolResult,
};
