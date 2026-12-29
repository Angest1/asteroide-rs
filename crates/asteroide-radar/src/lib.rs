//! Passive multi-provider Live Telemetry Radar engine.
//! Observes local non-credential agent traces across Claude Code, Codex, Antigravity/Gemini,
//! GitHub Copilot CLI, Cursor, OpenCode, and AsteroIDE Orchestrator without starting any pipeline.

pub mod agent_plan;
mod background;
pub mod causal_graph;
pub mod feed;
pub mod graph;
pub mod limits;
pub mod parsers;
pub mod processes;
pub mod project_dir;
pub mod scanner;
pub mod service;
pub mod telemetry_hub;
pub mod usage;

pub use causal_graph::build_causal_snapshot;
pub use graph::build_radar_snapshot;
pub use scanner::{ProviderRoots, TraceScanner};
pub use service::{RadarDelta, RadarService};
pub use telemetry_hub::{HubListenerState, TelemetryHub};
