//! Pure domain layer for AsteroIDE Local Agent Radar & Inspector (zero I/O framework coupling).

pub mod changes;
pub mod error;
pub mod feed;
pub mod limits;
pub mod radar;
pub mod sanitize;
pub mod security;
pub mod telemetry_hub;

pub use error::{DomainError, DomainResult};
