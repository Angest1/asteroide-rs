//! Pure domain layer for AsteroIDE (zero I/O framework coupling).

pub mod changes;
pub mod config;
pub mod consensus;
pub mod error;
pub mod feed;
pub mod pipeline;
pub mod radar;
pub mod sanitize;
pub mod security;
pub mod task;
pub mod telemetry_hub;
pub mod terminals;

pub use config::{
    AgentConfig, AgentId, GateConfig, GateMode, OrchestratorConfig, ProfileConfig, Role,
    RoleConfig, StageCondition, StageConfig,
};
pub use error::{DomainError, DomainResult};
