use asteroide_domain::security::contain_path;
use asteroide_domain::DomainError;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::WorkspaceResult;

const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub path: String,
    pub entries: Vec<TreeEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub size: u64,
    pub binary: bool,
}

pub struct WorkspaceFiles;

impl WorkspaceFiles {
    pub fn list_directory(root: &Path, relative: &str) -> WorkspaceResult<DirectoryListing> {
        let target = if relative.trim().is_empty() {
            contain_path(root, Path::new("."))?
        } else {
            contain_path(root, Path::new(relative))?
        };
        let canonical_root = fs::canonicalize(root)?;
        let mut entries = Vec::new();
        for item in fs::read_dir(&target)? {
            let item = item?;
            let name = item.file_name().to_string_lossy().to_string();
            if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                continue;
            }
            let meta = item.metadata()?;
            let rel = item
                .path()
                .strip_prefix(&canonical_root)
                .unwrap_or(&item.path())
                .to_string_lossy()
                .replace('\\', "/");
            entries.push(TreeEntry {
                name,
                path: rel,
                kind: if meta.is_dir() { "dir" } else { "file" }.into(),
                size: if meta.is_file() {
                    Some(meta.len())
                } else {
                    None
                },
            });
        }
        entries.sort_by(|a, b| {
            let ord = (b.kind == "dir").cmp(&(a.kind == "dir"));
            ord.then_with(|| {
                a.name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase())
            })
        });
        Ok(DirectoryListing {
            path: relative.replace('\\', "/"),
            entries,
            truncated: false,
        })
    }

    pub fn count_files(root: &Path) -> WorkspaceResult<usize> {
        let mut count = 0usize;
        for entry in WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .build()
            .flatten()
        {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                count += 1;
                if count >= 50_000 {
                    break;
                }
            }
        }
        Ok(count)
    }

    pub fn read_file(root: &Path, relative: &str) -> WorkspaceResult<FileContent> {
        let target = contain_path(root, Path::new(relative))?;
        let meta = fs::metadata(&target)?;
        if meta.len() > MAX_READ_BYTES {
            return Err(DomainError::Validation("file exceeds 5MB limit".into()).into());
        }
        let bytes = fs::read(&target)?;
        let binary = bytes.iter().take(8000).any(|&b| b == 0);
        let content = if binary {
            String::new()
        } else {
            String::from_utf8_lossy(&bytes).into_owned()
        };
        Ok(FileContent {
            path: relative.replace('\\', "/"),
            content,
            size: meta.len(),
            binary,
        })
    }

    pub fn write_file(root: &Path, relative: &str, content: &str) -> WorkspaceResult<PathBuf> {
        if content.len() > MAX_READ_BYTES as usize {
            return Err(DomainError::Validation("content exceeds 5MB limit".into()).into());
        }
        let target = contain_path(root, Path::new(relative))?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&target, content.as_bytes())?;
        Ok(target)
    }

    pub fn create_entry(root: &Path, relative: &str, kind: &str) -> WorkspaceResult<PathBuf> {
        let target = contain_path(root, Path::new(relative))?;
        if kind == "dir" {
            fs::create_dir_all(&target)?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            if !target.exists() {
                fs::write(&target, b"")?;
            }
        }
        Ok(target)
    }

    pub fn rename_entry(root: &Path, from: &str, to: &str) -> WorkspaceResult<PathBuf> {
        let src = contain_path(root, Path::new(from))?;
        let dst = contain_path(root, Path::new(to))?;
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(src, &dst)?;
        Ok(dst)
    }

    pub fn delete_entry(root: &Path, relative: &str) -> WorkspaceResult<()> {
        let target = contain_path(root, Path::new(relative))?;
        let canonical_root = fs::canonicalize(root)?;
        if target == canonical_root {
            return Err(DomainError::Security("cannot delete workspace root".into()).into());
        }
        if target.is_dir() {
            fs::remove_dir_all(target)?;
        } else if target.exists() {
            fs::remove_file(target)?;
        }
        Ok(())
    }
}
