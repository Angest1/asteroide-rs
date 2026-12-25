use asteroide_domain::security::{contain_path, redact_secrets};
use asteroide_domain::DomainError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;

use crate::error::{WorkspaceError, WorkspaceResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    pub path: String,
    pub index: String,
    pub worktree: String,
    pub untracked: bool,
    pub staged: bool,
    pub conflicted: bool,
    pub additions: usize,
    pub deletions: usize,
    pub staged_additions: usize,
    pub staged_deletions: usize,
    pub worktree_additions: usize,
    pub worktree_deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub detached: bool,
    pub operation: Option<String>,
    pub files: Vec<GitFileStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
    pub current: String,
    pub local: Vec<String>,
    pub remote: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub date: String,
    pub subject: String,
    pub refs: Vec<String>,
}

/// Safe non-destructive Git wrapper (`shell: false`, `--` path guards, validated refs, never removes worktrees automatically).
pub struct GitService;

impl GitService {
    pub fn validate_ref_name(name: &str) -> WorkspaceResult<()> {
        let trimmed = name.trim();
        if trimmed.is_empty()
            || trimmed.len() > 160
            || trimmed.starts_with('-')
            || trimmed.contains("..")
            || trimmed.contains('\0')
            || trimmed.contains(' ')
        {
            return Err(DomainError::Validation(format!("invalid git ref '{}'", name)).into());
        }
        Ok(())
    }

    pub async fn run_git(cwd: &Path, args: &[&str]) -> WorkspaceResult<String> {
        let mut cmd = Command::new("git");
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd
            .output()
            .await
            .map_err(|e| WorkspaceError::Git(format!("failed to launch git: {e}")))?;
        if !out.status.success() {
            let err = redact_secrets(&String::from_utf8_lossy(&out.stderr));
            return Err(WorkspaceError::Git(err.trim().to_string()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    pub async fn is_repo(cwd: &Path) -> bool {
        Self::run_git(cwd, &["rev-parse", "--is-inside-work-tree"])
            .await
            .map(|s| s.trim() == "true")
            .unwrap_or(false)
    }

    pub async fn init(cwd: &Path) -> WorkspaceResult<()> {
        Self::run_git(cwd, &["init"]).await?;
        Ok(())
    }

    pub async fn status(cwd: &Path) -> WorkspaceResult<GitStatus> {
        if !Self::is_repo(cwd).await {
            return Ok(GitStatus {
                is_repo: false,
                branch: None,
                upstream: None,
                ahead: 0,
                behind: 0,
                detached: false,
                operation: None,
                files: vec![],
            });
        }
        let raw = Self::run_git(cwd, &["status", "--porcelain=v1", "-b"]).await?;
        let mut branch = Some(String::from("HEAD"));
        let mut upstream = None;
        let mut ahead = 0u32;
        let mut behind = 0u32;
        let mut detached = false;
        let mut files = Vec::new();

        for line in raw.lines() {
            if let Some(rest) = line.strip_prefix("## ") {
                if rest.starts_with("HEAD (no branch)") {
                    detached = true;
                    branch = None;
                    continue;
                }
                let header = rest.split("...").collect::<Vec<_>>();
                let bname = header[0]
                    .trim_start_matches("No commits yet on ")
                    .split_whitespace()
                    .next()
                    .unwrap_or("HEAD")
                    .to_string();
                branch = Some(bname);
                if header.len() > 1 {
                    let up_part = header[1];
                    upstream = up_part.split_whitespace().next().map(ToString::to_string);
                    if let Some(bracket) = up_part.split('[').nth(1) {
                        for tok in bracket.trim_end_matches(']').split(',') {
                            let t = tok.trim();
                            if let Some(n) = t.strip_prefix("ahead ") {
                                ahead = n.parse().unwrap_or(0);
                            } else if let Some(n) = t.strip_prefix("behind ") {
                                behind = n.parse().unwrap_or(0);
                            }
                        }
                    }
                }
                continue;
            }
            if line.len() < 4 {
                continue;
            }
            let x = &line[0..1];
            let y = &line[1..2];
            let path = line[3..].trim().trim_matches('"').to_string();
            let untracked = x == "?" && y == "?";
            let conflicted =
                x == "U" || y == "U" || (x == "A" && y == "A") || (x == "D" && y == "D");
            let staged = !untracked && x != " ";
            files.push(GitFileStatus {
                path,
                index: x.to_string(),
                worktree: y.to_string(),
                untracked,
                staged,
                conflicted,
                additions: 0,
                deletions: 0,
                staged_additions: 0,
                staged_deletions: 0,
                worktree_additions: 0,
                worktree_deletions: 0,
            });
        }

        Ok(GitStatus {
            is_repo: true,
            branch,
            upstream,
            ahead,
            behind,
            detached,
            operation: None,
            files,
        })
    }

    pub async fn diff(cwd: &Path, relative: &str, mode: &str) -> WorkspaceResult<String> {
        let mut args = vec!["diff"];
        match mode {
            "staged" => args.push("--cached"),
            "head" => args.push("HEAD"),
            _ => {}
        }
        if !relative.trim().is_empty() {
            let _ = contain_path(cwd, Path::new(relative))?;
            args.push("--");
            args.push(relative);
        }
        Self::run_git(cwd, &args).await
    }

    pub async fn branches(cwd: &Path) -> WorkspaceResult<GitBranches> {
        let current = Self::run_git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        let local_raw = Self::run_git(cwd, &["branch", "--format=%(refname:short)"])
            .await
            .unwrap_or_default();
        let remote_raw = Self::run_git(cwd, &["branch", "-r", "--format=%(refname:short)"])
            .await
            .unwrap_or_default();
        Ok(GitBranches {
            current,
            local: local_raw
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect(),
            remote: remote_raw
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect(),
        })
    }

    pub async fn stage(cwd: &Path, paths: &[String]) -> WorkspaceResult<()> {
        for p in paths {
            let _ = contain_path(cwd, Path::new(p))?;
        }
        let mut args: Vec<&str> = vec!["add", "--"];
        args.extend(paths.iter().map(String::as_str));
        Self::run_git(cwd, &args).await?;
        Ok(())
    }

    pub async fn unstage(cwd: &Path, paths: &[String]) -> WorkspaceResult<()> {
        for p in paths {
            let _ = contain_path(cwd, Path::new(p))?;
        }
        let mut args: Vec<&str> = vec!["reset", "HEAD", "--"];
        args.extend(paths.iter().map(String::as_str));
        Self::run_git(cwd, &args).await?;
        Ok(())
    }

    pub async fn commit(
        cwd: &Path,
        message: &str,
        all: bool,
        amend: bool,
    ) -> WorkspaceResult<String> {
        if message.trim().is_empty() {
            return Err(DomainError::Validation("commit message cannot be empty".into()).into());
        }
        let mut args = vec!["commit"];
        if all {
            args.push("-a");
        }
        if amend {
            args.push("--amend");
        }
        args.push("-m");
        args.push(message);
        Self::run_git(cwd, &args).await
    }

    pub async fn log(cwd: &Path, limit: usize) -> WorkspaceResult<Vec<GitCommit>> {
        let lim = format!("-n{}", limit.clamp(1, 500));
        let raw = Self::run_git(
            cwd,
            &[
                "log",
                &lim,
                "--pretty=format:%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%D",
            ],
        )
        .await
        .unwrap_or_default();

        let mut commits = Vec::new();
        for line in raw.lines() {
            let cols: Vec<&str> = line.split('\x1f').collect();
            if cols.len() < 7 {
                continue;
            }
            commits.push(GitCommit {
                hash: cols[0].into(),
                short_hash: cols[1].into(),
                parents: cols[2]
                    .split_whitespace()
                    .map(ToString::to_string)
                    .collect(),
                author: cols[3].into(),
                date: cols[4].into(),
                subject: cols[5].into(),
                refs: cols[6]
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect(),
            });
        }
        Ok(commits)
    }

    pub async fn checkout(cwd: &Path, branch: &str) -> WorkspaceResult<()> {
        Self::validate_ref_name(branch)?;
        Self::run_git(cwd, &["checkout", branch]).await?;
        Ok(())
    }

    pub async fn create_branch(cwd: &Path, name: &str, from: Option<&str>) -> WorkspaceResult<()> {
        Self::validate_ref_name(name)?;
        if let Some(base) = from {
            Self::validate_ref_name(base)?;
            Self::run_git(cwd, &["checkout", "-b", name, base]).await?;
        } else {
            Self::run_git(cwd, &["checkout", "-b", name]).await?;
        }
        Ok(())
    }

    /// Create an isolated Git worktree for a task; never auto-deletes worktrees.
    pub async fn create_worktree(
        repo_root: &Path,
        worktree_dir: &Path,
        branch_name: &str,
    ) -> WorkspaceResult<PathBuf> {
        Self::validate_ref_name(branch_name)?;
        let dir_str = worktree_dir.to_string_lossy().into_owned();
        Self::run_git(repo_root, &["worktree", "add", "-b", branch_name, &dir_str]).await?;
        Ok(worktree_dir.to_path_buf())
    }

    /// Capture a lightweight Git tree snapshot hash (`write-tree`) for safe rewind checkpoints.
    pub async fn write_tree_checkpoint(cwd: &Path) -> WorkspaceResult<Option<(String, String)>> {
        if !Self::is_repo(cwd).await {
            return Ok(None);
        }
        let commit = Self::run_git(cwd, &["rev-parse", "HEAD"])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        let tree = Self::run_git(cwd, &["write-tree"])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        if commit.len() >= 40 && tree.len() >= 40 {
            Ok(Some((tree, commit)))
        } else {
            Ok(None)
        }
    }
}
