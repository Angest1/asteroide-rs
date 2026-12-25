//! Passive multi-provider Live Telemetry Radar engine.
//! Observes local non-credential agent traces across Claude Code, Codex, Antigravity/Gemini,
//! GitHub Copilot CLI, Cursor, OpenCode, and AsteroIDE Orchestrator without starting any pipeline.

pub mod graph;
pub mod parsers;
pub mod scanner;
pub mod service;

pub use graph::build_radar_snapshot;
pub use scanner::{ProviderRoots, TraceScanner};
pub use service::{RadarDelta, RadarService};
