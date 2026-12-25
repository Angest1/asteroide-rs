use asteroide_domain::security::contain_path;
use ignore::WalkBuilder;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use crate::error::{WorkspaceError, WorkspaceResult};

#[derive(Debug, Clone, Default)]
pub struct SearchOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
    pub include: String,
    pub exclude: String,
    pub max_results: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub line: usize,
    pub column: usize,
    pub end_column: usize,
    pub preview: String,
    pub match_column: usize,
    pub match_length: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileResult {
    pub path: String,
    pub match_count: usize,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub query: String,
    pub files: Vec<SearchFileResult>,
    pub total_matches: usize,
    pub total_files: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceFileResult {
    pub path: String,
    pub replacements: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResult {
    pub files: Vec<ReplaceFileResult>,
    pub files_changed: usize,
    pub replacements: usize,
}

pub struct WorkspaceSearch;

impl WorkspaceSearch {
    fn compile(query: &str, opts: &SearchOptions) -> WorkspaceResult<Regex> {
        if query.is_empty() || query.len() > 2000 {
            return Err(WorkspaceError::InvalidQuery(
                "empty or oversized query".into(),
            ));
        }
        let pattern = if opts.regex {
            query.to_string()
        } else {
            regex::escape(query)
        };
        let pattern = if opts.whole_word {
            format!(r"\b{}\b", pattern)
        } else {
            pattern
        };
        RegexBuilder::new(&pattern)
            .case_insensitive(!opts.case_sensitive)
            .size_limit(4 * 1024 * 1024)
            .build()
            .map_err(|e| WorkspaceError::InvalidQuery(e.to_string()))
    }

    pub fn search(root: &Path, query: &str, opts: &SearchOptions) -> WorkspaceResult<SearchResult> {
        let re = Self::compile(query, opts)?;
        let max_results = if opts.max_results == 0 {
            2000
        } else {
            opts.max_results.min(20_000)
        };
        let canonical_root = fs::canonicalize(root)?;
        let include = opts.include.trim().to_ascii_lowercase();
        let exclude = opts.exclude.trim().to_ascii_lowercase();

        let mut by_file: BTreeMap<String, Vec<SearchMatch>> = BTreeMap::new();
        let mut total_matches = 0usize;
        let mut truncated = false;

        for entry in WalkBuilder::new(&canonical_root)
            .hidden(false)
            .git_ignore(true)
            .build()
            .flatten()
        {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let path = entry.path();
            if path.components().any(|c| c.as_os_str() == ".git") {
                continue;
            }
            let rel = path
                .strip_prefix(&canonical_root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            let rel_lower = rel.to_ascii_lowercase();
            if !include.is_empty() && !rel_lower.contains(&include) {
                continue;
            }
            if !exclude.is_empty() && rel_lower.contains(&exclude) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
            let Ok(bytes) = fs::read(path) else { continue };
            if bytes.iter().take(4096).any(|&b| b == 0) {
                continue;
            }
            let content = String::from_utf8_lossy(&bytes);
            for (idx, line) in content.lines().enumerate() {
                if let Some(m) = re.find(line) {
                    let preview: String = line.chars().take(300).collect();
                    let match_len = m.as_str().chars().count();
                    by_file.entry(rel.clone()).or_default().push(SearchMatch {
                        line: idx + 1,
                        column: m.start() + 1,
                        end_column: m.end() + 1,
                        preview,
                        match_column: m.start(),
                        match_length: match_len,
                    });
                    total_matches += 1;
                    if total_matches >= max_results {
                        truncated = true;
                        break;
                    }
                }
            }
            if truncated {
                break;
            }
        }

        let files: Vec<SearchFileResult> = by_file
            .into_iter()
            .map(|(path, matches)| SearchFileResult {
                path,
                match_count: matches.len(),
                matches,
            })
            .collect();
        let total_files = files.len();

        Ok(SearchResult {
            query: query.to_string(),
            files,
            total_matches,
            total_files,
            truncated,
        })
    }

    pub fn replace(
        root: &Path,
        query: &str,
        replacement: &str,
        opts: &SearchOptions,
        target_paths: Option<&[String]>,
    ) -> WorkspaceResult<ReplaceResult> {
        let re = Self::compile(query, opts)?;
        let search_res = Self::search(root, query, opts)?;
        let mut unique_paths: Vec<String> = search_res.files.into_iter().map(|f| f.path).collect();
        if let Some(allowed) = target_paths {
            unique_paths.retain(|p| allowed.iter().any(|a| a == p));
        }

        let mut files = Vec::new();
        let mut replacements = 0usize;

        for rel in unique_paths {
            let full = contain_path(root, Path::new(&rel))?;
            let content = fs::read_to_string(&full)?;
            let count = re.find_iter(&content).count();
            if count == 0 {
                continue;
            }
            let replaced = re.replace_all(&content, replacement);
            fs::write(&full, replaced.as_bytes())?;
            replacements += count;
            files.push(ReplaceFileResult {
                path: rel,
                replacements: count,
            });
        }

        let files_changed = files.len();
        Ok(ReplaceResult {
            files,
            files_changed,
            replacements,
        })
    }
}
