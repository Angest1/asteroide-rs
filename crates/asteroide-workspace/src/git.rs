use asteroide_domain::security::{contain_path, redact_secrets};
use asteroide_domain::DomainError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

use crate::error::{WorkspaceError, WorkspaceResult};

const ALLOWED_READ_ONLY_GIT: [&str; 6] = ["rev-parse", "status", "diff", "branch", "log", "show"];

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFile {
    pub status: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

/// Strictly read-only Git inspector (`shell: false`, `--` path guards, read-only subcommand allowlist).
pub struct GitService;

impl GitService {
    pub fn validate_commit_hash(hash: &str) -> WorkspaceResult<()> {
        let trimmed = hash.trim();
        if trimmed.len() < 4
            || trimmed.len() > 64
            || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(DomainError::Validation(format!("invalid commit hash '{}'", hash)).into());
        }
        Ok(())
    }

    async fn run_git_ro(cwd: &Path, args: &[&str]) -> WorkspaceResult<String> {
        let Some(subcmd) = args.first().copied() else {
            return Err(DomainError::Security("empty git invocation".into()).into());
        };
        if !ALLOWED_READ_ONLY_GIT.contains(&subcmd) {
            return Err(DomainError::Security(format!(
                "git subcommand '{}' is forbidden in read-only mode",
                subcmd
            ))
            .into());
        }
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
        Self::run_git_ro(cwd, &["rev-parse", "--is-inside-work-tree"])
            .await
            .map(|s| s.trim() == "true")
            .unwrap_or(false)
    }

    async fn numstat_map(cwd: &Path, staged: bool) -> HashMap<String, (usize, usize)> {
        let args: &[&str] = if staged {
            &["diff", "--cached", "--numstat"]
        } else {
            &["diff", "--numstat"]
        };
        let raw = Self::run_git_ro(cwd, args).await.unwrap_or_default();
        let mut out = HashMap::new();
        for line in raw.lines() {
            let mut cols = line.split('\t');
            let add = cols
                .next()
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            let del = cols
                .next()
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(path) = cols.next() {
                out.insert(path.trim().trim_matches('"').replace('\\', "/"), (add, del));
            }
        }
        out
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
        let (raw, staged_stats, wt_stats) = tokio::join!(
            Self::run_git_ro(cwd, &["status", "--porcelain=v1", "-b"]),
            Self::numstat_map(cwd, true),
            Self::numstat_map(cwd, false),
        );
        let raw = raw?;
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
            let raw_path = line[3..].trim();
            let path = raw_path
                .rsplit(" -> ")
                .next()
                .unwrap_or(raw_path)
                .trim_matches('"')
                .replace('\\', "/");
            let untracked = x == "?" && y == "?";
            let conflicted =
                x == "U" || y == "U" || (x == "A" && y == "A") || (x == "D" && y == "D");
            let staged = !untracked && x != " ";
            let (s_add, s_del) = staged_stats.get(&path).copied().unwrap_or((0, 0));
            let (w_add, w_del) = wt_stats.get(&path).copied().unwrap_or((0, 0));
            files.push(GitFileStatus {
                path,
                index: x.to_string(),
                worktree: y.to_string(),
                untracked,
                staged,
                conflicted,
                additions: s_add + w_add,
                deletions: s_del + w_del,
                staged_additions: s_add,
                staged_deletions: s_del,
                worktree_additions: w_add,
                worktree_deletions: w_del,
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
        Self::run_git_ro(cwd, &args).await
    }

    pub async fn branches(cwd: &Path) -> WorkspaceResult<GitBranches> {
        let current = Self::run_git_ro(cwd, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .unwrap_or_default()
            .trim()
            .to_string();
        let local_raw = Self::run_git_ro(cwd, &["branch", "--format=%(refname:short)"])
            .await
            .unwrap_or_default();
        let remote_raw = Self::run_git_ro(cwd, &["branch", "-r", "--format=%(refname:short)"])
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

    pub async fn log(cwd: &Path, limit: usize) -> WorkspaceResult<Vec<GitCommit>> {
        let lim = format!("-n{}", limit.clamp(1, 500));
        let raw = Self::run_git_ro(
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

    pub async fn commit_files(cwd: &Path, hash: &str) -> WorkspaceResult<Vec<GitCommitFile>> {
        Self::validate_commit_hash(hash)?;
        let raw = Self::run_git_ro(cwd, &["show", "--name-status", "--format=", hash]).await?;
        let mut out = Vec::new();
        for line in raw.lines() {
            let cols: Vec<&str> = line.split('\t').collect();
            if cols.len() < 2 {
                continue;
            }
            let status_code = cols[0].chars().next().unwrap_or('M').to_string();
            if cols.len() >= 3 && (status_code == "R" || status_code == "C") {
                out.push(GitCommitFile {
                    status: status_code,
                    old_path: Some(cols[1].replace('\\', "/")),
                    path: cols[2].replace('\\', "/"),
                });
            } else {
                out.push(GitCommitFile {
                    status: status_code,
                    old_path: None,
                    path: cols[1].replace('\\', "/"),
                });
            }
        }
        Ok(out)
    }

    pub async fn show_commit(cwd: &Path, hash: &str) -> WorkspaceResult<String> {
        Self::validate_commit_hash(hash)?;
        let raw = Self::run_git_ro(cwd, &["show", "--stat", "--patch", hash]).await?;
        Ok(redact_secrets(&raw))
    }
}
