use asteroide_domain::DomainError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("domain error: {0}")]
    Domain(#[from] DomainError),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("git error: {0}")]
    Git(String),

    #[error("invalid query: {0}")]
    InvalidQuery(String),
}

pub type WorkspaceResult<T> = Result<T, WorkspaceError>;
