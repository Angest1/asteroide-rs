//! Strictly read-only workspace explorer, search, diff engine, and Git inspection tools.

pub mod diff;
pub mod error;
pub mod files;
pub mod git;
pub mod overview;
pub mod search;

pub use diff::{compute_file_diff, DiffSummary};
pub use error::{WorkspaceError, WorkspaceResult};
pub use files::{
    is_sensitive_path, media_mime_for_path, DirectoryListing, FileContent, TreeEntry,
    WorkspaceFiles,
};
pub use git::{GitBranches, GitCommit, GitCommitFile, GitFileStatus, GitService, GitStatus};
pub use search::{SearchMatch, SearchOptions, SearchResult, WorkspaceSearch};
