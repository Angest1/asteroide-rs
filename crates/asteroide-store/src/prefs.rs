use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::error::StoreResult;
use crate::fs_atomic::{read_json_bounded, write_json_atomic};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LaunchMode {
    #[default]
    Orchestrator,
    Radar,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPrefs {
    pub version: u32,
    pub last_mode: LaunchMode,
    #[serde(default = "default_retention")]
    pub radar_retention_days: u32,
    #[serde(default)]
    pub watched_workspaces: Vec<String>,
    #[serde(default)]
    pub disabled_providers: Vec<String>,
}

fn default_retention() -> u32 {
    30
}

impl Default for AppPrefs {
    fn default() -> Self {
        Self {
            version: 1,
            last_mode: LaunchMode::Orchestrator,
            radar_retention_days: 30,
            watched_workspaces: Vec::new(),
            disabled_providers: Vec::new(),
        }
    }
}

/// Per-user local preferences stored atomically in `%LOCALAPPDATA%\AsteroIDE\prefs.json` (`DSK-01.10`).
pub struct PrefsStore {
    path: PathBuf,
}

impl PrefsStore {
    /// `ASTEROIDE_DATA_DIR` moves every per-user file, for tests and portable installs.
    pub fn default_app_data_dir() -> PathBuf {
        if let Some(dir) = std::env::var_os("ASTEROIDE_DATA_DIR").filter(|d| !d.is_empty()) {
            return PathBuf::from(dir);
        }
        dirs::data_local_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("AsteroIDE")
    }

    pub fn new_default() -> Self {
        Self::new(Self::default_app_data_dir().join("prefs.json"))
    }

    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Load preferences; corrupt or mismatched files are safely discarded and rebuilt (`DSK-01.10`).
    pub fn load_or_default(&self) -> AppPrefs {
        match read_json_bounded::<AppPrefs>(&self.path, 256 * 1024) {
            Ok(prefs) if prefs.version == 1 => prefs,
            _ => AppPrefs::default(),
        }
    }

    pub fn save(&self, prefs: &AppPrefs) -> StoreResult<()> {
        write_json_atomic(&self.path, prefs)
    }
}
