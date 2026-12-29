use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::error::StoreResult;
use crate::fs_atomic::{read_json_bounded, write_json_atomic};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PipTriggerMode {
    #[default]
    OnMinimize,
    OnBlur,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipPrefs {
    #[serde(default)]
    pub trigger_mode: PipTriggerMode,
    /// Idle window opacity percentage (50..=100). Defaults to 85%.
    #[serde(default = "default_pip_idle_opacity")]
    pub idle_opacity_pct: u8,
    /// When false, the PiP window stays 100% opaque even when idle (pinned opacity).
    #[serde(default = "default_true")]
    pub idle_dim_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub geometry: Option<PipGeometry>,
    /// Distinguishes exact physical-pixel geometry (`D-026`) from earlier DPI-inflated values.
    #[serde(default)]
    pub geometry_v2: bool,
}

fn default_pip_idle_opacity() -> u8 {
    85
}

fn default_true() -> bool {
    true
}

impl Default for PipPrefs {
    fn default() -> Self {
        Self {
            trigger_mode: PipTriggerMode::OnMinimize,
            idle_opacity_pct: default_pip_idle_opacity(),
            idle_dim_enabled: true,
            geometry: None,
            geometry_v2: true,
        }
    }
}

impl PipPrefs {
    /// Clamp persisted values to safe, visible bounds (`DSK-01.10`, `D-026`).
    pub fn sanitized(mut self) -> Self {
        self.idle_opacity_pct = self.idle_opacity_pct.clamp(50, 100);
        if !self.geometry_v2 {
            self.geometry = None;
            self.geometry_v2 = true;
        }
        self
    }
}

pub const DEFAULT_TELEMETRY_PORT: u16 = 4318;
pub const DEFAULT_TELEMETRY_FALLBACK_PORT: u16 = 4319;

/// Persistent Local Telemetry Hub preferences (`D-032`, `D-033`, `D-038`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryHubPrefs {
    #[serde(default = "default_true")]
    pub auto_start: bool,
    #[serde(default = "default_telemetry_port")]
    pub port: u16,
    #[serde(default = "default_telemetry_fallback_port")]
    pub fallback_port: u16,
    #[serde(default)]
    pub require_token: bool,
    #[serde(default)]
    pub local_otel_files: Vec<String>,
}

fn default_telemetry_port() -> u16 {
    DEFAULT_TELEMETRY_PORT
}

fn default_telemetry_fallback_port() -> u16 {
    DEFAULT_TELEMETRY_FALLBACK_PORT
}

fn default_locale() -> String {
    "auto".to_string()
}

impl Default for TelemetryHubPrefs {
    fn default() -> Self {
        Self {
            auto_start: true,
            port: DEFAULT_TELEMETRY_PORT,
            fallback_port: DEFAULT_TELEMETRY_FALLBACK_PORT,
            require_token: false,
            local_otel_files: Vec::new(),
        }
    }
}

impl TelemetryHubPrefs {
    pub fn sanitized(mut self) -> Self {
        if self.port < 1024 {
            self.port = DEFAULT_TELEMETRY_PORT;
        }
        if self.fallback_port < 1024 || self.fallback_port == self.port {
            self.fallback_port = if self.port == 65535 {
                DEFAULT_TELEMETRY_FALLBACK_PORT
            } else {
                self.port.saturating_add(1)
            };
        }
        self.local_otel_files = self
            .local_otel_files
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty() && !p.contains('\0') && p.len() <= 1024)
            .take(16)
            .collect();
        self
    }
}

/// Validate a strict BCP-47 short locale code (`en`, `es`, `pt-br`, `zh-hans`, etc.).
/// Rejects path traversal, whitespace, NULs, and oversized values.
pub fn is_valid_locale_code(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 2 || trimmed.len() > 16 {
        return false;
    }
    let mut parts = trimmed.split('-');
    let Some(lang) = parts.next() else {
        return false;
    };
    if !(2..=3).contains(&lang.len()) || !lang.bytes().all(|b| b.is_ascii_alphabetic()) {
        return false;
    }
    for sub in parts {
        if !(2..=4).contains(&sub.len()) || !sub.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return false;
        }
    }
    true
}

/// Sanitize a persisted locale preference (`auto` or a validated lowercase locale code).
pub fn sanitize_locale_pref(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "auto" {
        return "auto".to_string();
    }
    if is_valid_locale_code(&lower) {
        return lower;
    }
    "auto".to_string()
}

fn sanitize_workspace_path(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.contains('\0') && s.len() <= 1024)
}

/// Usage limits (`D-051`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LimitsPrefs {
    /// Providers whose CLI must not be asked.
    pub disabled_probes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPrefs {
    pub version: u32,
    #[serde(default = "default_retention")]
    pub radar_retention_days: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_workspace_path: Option<String>,
    #[serde(default)]
    pub watched_workspaces: Vec<String>,
    #[serde(default)]
    pub disabled_providers: Vec<String>,
    #[serde(default)]
    pub pip: PipPrefs,
    #[serde(default)]
    pub telemetry: TelemetryHubPrefs,
    #[serde(default)]
    pub limits: LimitsPrefs,
    #[serde(default = "default_locale")]
    pub locale: String,
}

fn default_retention() -> u32 {
    30
}

impl Default for AppPrefs {
    fn default() -> Self {
        Self {
            version: 1,
            radar_retention_days: 30,
            last_workspace_path: None,
            watched_workspaces: Vec::new(),
            disabled_providers: Vec::new(),
            pip: PipPrefs::default(),
            telemetry: TelemetryHubPrefs::default(),
            limits: LimitsPrefs::default(),
            locale: default_locale(),
        }
    }
}

/// Per-user local preferences stored atomically in `%LOCALAPPDATA%\AsteroIDE\prefs.json` (`DSK-01.10`, `D-047`).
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
            Ok(mut prefs) if prefs.version == 1 => {
                prefs.pip = prefs.pip.sanitized();
                prefs.telemetry = prefs.telemetry.sanitized();
                prefs.locale = sanitize_locale_pref(&prefs.locale);
                prefs.last_workspace_path = sanitize_workspace_path(prefs.last_workspace_path);
                prefs
            }
            _ => AppPrefs::default(),
        }
    }

    pub fn save(&self, prefs: &AppPrefs) -> StoreResult<()> {
        let mut clean = prefs.clone();
        clean.pip = clean.pip.sanitized();
        clean.telemetry = clean.telemetry.sanitized();
        clean.locale = sanitize_locale_pref(&clean.locale);
        clean.last_workspace_path = sanitize_workspace_path(clean.last_workspace_path);
        write_json_atomic(&self.path, &clean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn legacy_v1_prefs_with_removed_fields_loads_cleanly() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"version":1,"lastMode":"radar","radarRetentionDays":14,"remote":{"port":43110}}"#,
        )
        .unwrap();
        let loaded = PrefsStore::new(path).load_or_default();
        assert_eq!(loaded.radar_retention_days, 14);
        assert_eq!(loaded.pip, PipPrefs::default());
        assert_eq!(loaded.pip.trigger_mode, PipTriggerMode::OnMinimize);
        assert_eq!(loaded.pip.idle_opacity_pct, 85);
        assert!(loaded.pip.idle_dim_enabled);
        assert!(loaded.pip.geometry.is_none());
    }

    #[test]
    fn pip_prefs_roundtrip_and_opacity_clamping() {
        let dir = TempDir::new().unwrap();
        let store = PrefsStore::new(dir.path().join("prefs.json"));
        let prefs = AppPrefs {
            pip: PipPrefs {
                trigger_mode: PipTriggerMode::OnBlur,
                idle_opacity_pct: 10,
                idle_dim_enabled: false,
                geometry: Some(PipGeometry {
                    x: 1520,
                    y: 810,
                    width: 380,
                    height: 220,
                }),
                geometry_v2: true,
            },
            ..Default::default()
        };
        store.save(&prefs).unwrap();
        let loaded = store.load_or_default();
        assert_eq!(loaded.pip.trigger_mode, PipTriggerMode::OnBlur);
        assert_eq!(loaded.pip.idle_opacity_pct, 50);
        assert!(!loaded.pip.idle_dim_enabled);
        assert_eq!(loaded.pip.geometry, prefs.pip.geometry);
    }

    #[test]
    fn legacy_pre_v2_pip_geometry_is_discarded_for_exact_physical_sizing() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("prefs.json");
        std::fs::write(
            &path,
            r#"{"version":1,"pip":{"triggerMode":"on_minimize","idleOpacityPct":85,"idleDimEnabled":true,"geometry":{"x":1353,"y":833,"width":583,"height":207}}}"#,
        )
        .unwrap();
        let loaded = PrefsStore::new(path).load_or_default();
        assert!(loaded.pip.geometry.is_none());
        assert!(loaded.pip.geometry_v2);
    }

    #[test]
    fn locale_defaults_to_auto_and_sanitizes_codes_safely() {
        assert_eq!(AppPrefs::default().locale, "auto");
        assert_eq!(sanitize_locale_pref(""), "auto");
        assert_eq!(sanitize_locale_pref("AUTO"), "auto");
        assert_eq!(sanitize_locale_pref("en"), "en");
        assert_eq!(sanitize_locale_pref("es-CL"), "es-cl");
        assert_eq!(sanitize_locale_pref("../etc/passwd"), "auto");
        assert_eq!(sanitize_locale_pref("a"), "auto");
    }
}
