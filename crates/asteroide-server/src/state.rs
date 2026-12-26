//! Read-only server runtime state: inspected workspace pointer + bounded observability log buffer.

use asteroide_domain::security::redact_secrets;
use asteroide_store::PrefsStore;
use chrono::Utc;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

const MAX_LOG_ENTRIES: usize = 400;

/// Tracks the currently inspected local workspace directory (strictly read-only; never modifies files).
#[derive(Clone)]
pub struct WorkspaceState {
    current: Arc<RwLock<PathBuf>>,
    prefs: Option<Arc<PrefsStore>>,
}

impl WorkspaceState {
    pub fn new(initial: PathBuf, prefs: Option<PrefsStore>) -> Self {
        Self {
            current: Arc::new(RwLock::new(initial)),
            prefs: prefs.map(Arc::new),
        }
    }

    pub fn get(&self) -> PathBuf {
        self.current
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| PathBuf::from("."))
    }

    pub fn select(&self, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || trimmed.len() > 1024 {
            return Err("Invalid workspace path".into());
        }
        let candidate = Path::new(trimmed);
        let canonical = std::fs::canonicalize(candidate)
            .map_err(|_| format!("Folder does not exist: {}", redact_secrets(trimmed)))?;
        if !canonical.is_dir() {
            return Err("Selected path is not a directory".into());
        }
        if let Ok(mut guard) = self.current.write() {
            *guard = canonical.clone();
        }
        if let Some(store) = &self.prefs {
            let mut prefs = store.load_or_default();
            prefs.last_workspace_path = Some(canonical.to_string_lossy().into_owned());
            let _ = store.save(&prefs);
        }
        Ok(canonical)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub timestamp: String,
    pub level: String,
    pub source: String,
    pub message: String,
}

/// Bounded in-memory ring buffer for internal observability logs shown in the Logs drawer tab.
#[derive(Clone, Default)]
pub struct LogBuffer {
    entries: Arc<RwLock<VecDeque<LogEntry>>>,
}

impl LogBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&self, level: &str, source: &str, message: impl AsRef<str>) {
        let entry = LogEntry {
            timestamp: Utc::now().to_rfc3339(),
            level: level.to_string(),
            source: source.to_string(),
            message: redact_secrets(message.as_ref()),
        };
        if let Ok(mut guard) = self.entries.write() {
            if guard.len() >= MAX_LOG_ENTRIES {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }

    pub fn info(&self, source: &str, message: impl AsRef<str>) {
        self.push("info", source, message);
    }

    pub fn warn(&self, source: &str, message: impl AsRef<str>) {
        self.push("warn", source, message);
    }

    pub fn list(&self) -> Vec<LogEntry> {
        self.entries
            .read()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.entries.write() {
            guard.clear();
        }
    }
}
