//! Persistence layer for AsteroIDE: atomic `.orchestrator/` storage, hash-linked audit logs,
//! per-user desktop preferences, and the SQLite WAL Radar history index.

pub mod audit;
pub mod error;
pub mod fs_atomic;
pub mod orchestrator_store;
pub mod prefs;
pub mod radar_db;
pub mod usage_db;

pub use audit::AuditStore;
pub use error::{StoreError, StoreResult};
pub use orchestrator_store::OrchestratorStore;
pub use prefs::{
    is_valid_locale_code, sanitize_locale_pref, AppPrefs, LaunchMode, PipGeometry, PipPrefs,
    PipTriggerMode, PrefsStore, RemotePrefs, TelemetryHubPrefs, DEFAULT_REMOTE_PORT,
    DEFAULT_TELEMETRY_FALLBACK_PORT, DEFAULT_TELEMETRY_PORT,
};
pub use radar_db::{RadarDb, RadarHistoryQuery, SessionDetail};
