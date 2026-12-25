//! Passive multi-provider Live Telemetry Radar engine.
//! Observes local non-credential agent traces across Claude Code, Codex, Antigravity/Gemini,
//! GitHub Copilot CLI, Cursor, OpenCode, and AsteroIDE Orchestrator without starting any pipeline.

pub mod feed;
pub mod graph;
pub mod parsers;
pub mod processes;
pub mod project_dir;
pub mod scanner;
pub mod service;
pub mod usage;

pub use graph::build_radar_snapshot;
pub use scanner::{ProviderRoots, TraceScanner};
pub use service::{RadarDelta, RadarService};
