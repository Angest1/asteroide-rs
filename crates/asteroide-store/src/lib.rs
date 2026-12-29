//! Persistence layer for AsteroIDE: per-user desktop preferences (`prefs.json`) and
//! the SQLite WAL Radar telemetry & usage ledger (`radar.db`).

pub mod error;
pub mod fs_atomic;
pub mod limits_db;
pub mod prefs;
pub mod radar_db;
pub mod status_db;
pub mod usage_db;

pub use error::{StoreError, StoreResult};
pub use prefs::{
    is_valid_locale_code, sanitize_locale_pref, AppPrefs, LimitsPrefs, PipGeometry, PipPrefs,
    PipTriggerMode, PrefsStore, TelemetryHubPrefs, DEFAULT_TELEMETRY_FALLBACK_PORT,
    DEFAULT_TELEMETRY_PORT,
};
pub use radar_db::{RadarDb, RadarHistoryQuery, SessionDetail};
