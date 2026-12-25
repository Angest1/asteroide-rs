use asteroide_adapters::AdapterError;
use asteroide_domain::DomainError;
use asteroide_store::StoreError;
use asteroide_workspace::WorkspaceError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum OrchestratorError {
    #[error("domain error: {0}")]
    Domain(#[from] DomainError),

    #[error("store error: {0}")]
    Store(#[from] StoreError),

    #[error("adapter error: {0}")]
    Adapter(#[from] AdapterError),

    #[error("workspace error: {0}")]
    Workspace(#[from] WorkspaceError),

    #[error("invalid state: {0}")]
    InvalidState(String),

    #[error("not found: {0}")]
    NotFound(String),
}

pub type OrchestratorResult<T> = Result<T, OrchestratorError>;
