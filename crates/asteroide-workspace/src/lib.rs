//! Safe workspace file explorer, search/replace, diff engine, and non-destructive Git/worktree tools.

pub mod diff;
pub mod error;
pub mod files;
pub mod git;
pub mod search;

pub use diff::{compute_file_diff, DiffSummary};
pub use error::{WorkspaceError, WorkspaceResult};
pub use files::{DirectoryListing, FileContent, TreeEntry, WorkspaceFiles};
pub use git::{GitBranches, GitCommit, GitService, GitStatus};
pub use search::{ReplaceResult, SearchMatch, SearchOptions, SearchResult, WorkspaceSearch};
