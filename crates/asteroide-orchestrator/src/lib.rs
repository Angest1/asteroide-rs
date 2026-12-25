//! Control-plane orchestrator service: dynamic DAG pipeline, consensus, separate human/harness
//! gates, correction loop, checkpoints/rewind, chat commands, metrics, and live event bus.

pub mod chat_commands;
pub mod config_manager;
pub mod error;
pub mod events;
pub mod prompts;
pub mod service;

pub use config_manager::ConfigManager;
pub use error::{OrchestratorError, OrchestratorResult};
pub use events::{EventBus, OrchestratorEvent};
pub use service::{ChatRequestOptions, CreateTaskOptions, Orchestrator, SystemStatus};
