//! Usage limits of every provider (`ADR-0011`): what is already on disk, plus the provider's own
//! CLI while the limits are on screen.

mod claude_estimate;
pub mod claude_plugin;
mod cli_probe;
mod disk;

use asteroide_domain::limits::{
    LimitReading, LimitSource, LimitWindow, ProbeStatus, ProviderLimits, FIVE_HOURS_MIN, WEEK_MIN,
};
use asteroide_domain::radar::ProviderKind;
use asteroide_store::{RadarDb, StoreResult};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;

use crate::parsers::now_ms;
use crate::scanner::ProviderRoots;
use claude_estimate::Capacity;
use claude_plugin::PluginState;
use cli_probe::ProbeError;
pub use cli_probe::PROBED;

const MIN: i64 = 60_000;
const DISK_EVERY_MS: i64 = 30_000;
/// Limits count as on screen for this long after they were asked for.
const VIEWED_FOR_MS: i64 = 90_000;
const PROBE_EVERY_MS: i64 = 5 * MIN;
const PROBE_MAX_WAIT_MS: i64 = 60 * MIN;
const MANUAL_EVERY_MS: i64 = 30_000;
/// Codex is only asked when its traces say nothing recent.
const DISK_FRESH_MS: i64 = 10 * MIN;
const CALIBRATE_EVERY_MS: i64 = 30 * MIN;
const TOKENS_EVERY_MS: i64 = 20_000;
/// A window that restarted and was not seen again for this long is no longer shown.
const FORGET_MS: i64 = 8 * 24 * 60 * MIN;

const PROVIDERS: [ProviderKind; 6] = [
    ProviderKind::Claude,
    ProviderKind::Codex,
    ProviderKind::Antigravity,
    ProviderKind::Copilot,
    ProviderKind::Cursor,
    ProviderKind::Opencode,
];

#[derive(Debug, Clone, Default)]
struct Probe {
    last_try_ms: i64,
    last_ok_ms: Option<i64>,
    next_ms: i64,
    failures: u32,
    error: Option<&'static str>,
}

impl Probe {
    fn settle(&mut self, result: Result<(), ProbeError>, now: i64) {
        match result {
            Ok(()) => {
                *self = Self {
                    last_try_ms: self.last_try_ms,
                    last_ok_ms: Some(now),
                    next_ms: now + PROBE_EVERY_MS,
                    ..Self::default()
                }
            }
            Err(e) => {
                self.error = Some(e.code());
                let wait = PROBE_EVERY_MS << self.failures.min(4);
                self.failures += 1;
                self.next_ms = now
                    + if e == ProbeError::NotInstalled {
                        PROBE_MAX_WAIT_MS
                    } else {
                        wait.min(PROBE_MAX_WAIT_MS)
                    };
            }
        }
    }
}

/// Whether a provider's CLI should be asked now. `latest` holds the last reading of each window.
fn is_due(
    provider: ProviderKind,
    probe: &Probe,
    latest: &[LimitReading],
    viewed_ms: i64,
    forced: bool,
    now: i64,
) -> bool {
    if now - viewed_ms > VIEWED_FOR_MS {
        return false;
    }
    if forced {
        return true;
    }
    if probe.next_ms > now {
        return false;
    }
    let mine = || latest.iter().filter(|r| r.provider == provider);
    // Another AsteroIDE window may have asked already.
    if mine().any(|r| r.source == LimitSource::Cli && now - r.observed_at_ms < PROBE_EVERY_MS) {
        return false;
    }
    let newest = mine().map(|r| r.observed_at_ms).max();
    !(provider == ProviderKind::Codex
        && newest.is_some_and(|seen| {
            now - seen < DISK_FRESH_MS
                && mine().all(|r| r.observed_at_ms < seen || !r.is_expired(now))
        }))
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginReport {
    pub state: PluginState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reading_ms: Option<i64>,
    /// The local receiver asks for a token that the plugin does not have.
    pub blocked_by_token: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitsReport {
    pub generated_at_ms: i64,
    pub providers: Vec<ProviderLimits>,
    pub claude_plugin: PluginReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginAction {
    Install,
    Remove,
}

#[derive(Default)]
struct Calibration {
    at_ms: i64,
    five_hour: Option<Capacity>,
    week: Option<Capacity>,
}

type TokenTotals = BTreeMap<ProviderKind, (u64, u64)>;

pub struct LimitsEngine {
    roots: ProviderRoots,
    data_dir: PathBuf,
    disk: Mutex<disk::DiskLimits>,
    probes: Mutex<BTreeMap<ProviderKind, Probe>>,
    disabled: RwLock<BTreeSet<ProviderKind>>,
    viewed_ms: AtomicI64,
    disk_ms: AtomicI64,
    manual_ms: AtomicI64,
    forced: AtomicBool,
    calibration: Mutex<Calibration>,
    tokens: Mutex<(i64, TokenTotals)>,
    plugin: Mutex<PluginState>,
    plugin_checked: AtomicBool,
    plugin_busy: Mutex<()>,
    ports: RwLock<[u16; 2]>,
}

impl LimitsEngine {
    pub fn new(roots: ProviderRoots, data_dir: PathBuf) -> Self {
        Self {
            roots,
            data_dir,
            disk: Mutex::default(),
            probes: Mutex::default(),
            disabled: RwLock::default(),
            viewed_ms: AtomicI64::new(0),
            disk_ms: AtomicI64::new(0),
            manual_ms: AtomicI64::new(0),
            forced: AtomicBool::new(false),
            calibration: Mutex::default(),
            tokens: Mutex::default(),
            plugin: Mutex::default(),
            plugin_checked: AtomicBool::new(false),
            plugin_busy: Mutex::default(),
            ports: RwLock::new([
                asteroide_store::DEFAULT_TELEMETRY_PORT,
                asteroide_store::DEFAULT_TELEMETRY_FALLBACK_PORT,
            ]),
        }
    }

    /// Providers whose CLI must not be asked, and the ports of the local receiver.
    pub fn configure(&self, disabled: &[String], ports: [u16; 2]) {
        *self.disabled.write().expect("limits config lock") = disabled
            .iter()
            .filter_map(|id| ProviderKind::from_str_id(id))
            .collect();
        *self.ports.write().expect("limits ports lock") = ports;
        self.plugin_checked.store(false, Ordering::Relaxed);
    }

    pub fn set_probe_enabled(&self, provider: ProviderKind, enabled: bool) {
        let mut disabled = self.disabled.write().expect("limits config lock");
        if enabled {
            disabled.remove(&provider);
        } else {
            disabled.insert(provider);
        }
    }

    /// Ask again now. `false` when the last time was a moment ago.
    pub fn refresh(&self) -> bool {
        let now = now_ms();
        if now - self.manual_ms.load(Ordering::Relaxed) < MANUAL_EVERY_MS {
            return false;
        }
        self.manual_ms.store(now, Ordering::Relaxed);
        self.viewed_ms.store(now, Ordering::Relaxed);
        self.disk_ms.store(0, Ordering::Relaxed);
        self.forced.store(true, Ordering::Relaxed);
        true
    }

    fn on_screen(&self, now: i64) -> bool {
        now - self.viewed_ms.load(Ordering::Relaxed) <= VIEWED_FOR_MS
    }

    /// One step of the background thread.
    pub(crate) fn tick(&self, db: &RadarDb, collector: bool, cancel: &CancellationToken) {
        let now = now_ms();
        if collector && now - self.disk_ms.load(Ordering::Relaxed) >= DISK_EVERY_MS {
            self.disk
                .lock()
                .expect("limits disk lock")
                .collect(&self.roots, db, cancel);
            self.disk_ms.store(now, Ordering::Relaxed);
        }
        // Synthetic roots describe no real computer: nothing is started for them.
        if self.roots.watch_processes {
            self.ask_clis(db, cancel);
            if self.on_screen(now) && !self.plugin_checked.swap(true, Ordering::Relaxed) {
                self.check_plugin(cancel);
            }
        }
    }

    fn ask_clis(&self, db: &RadarDb, cancel: &CancellationToken) {
        let forced = self.forced.swap(false, Ordering::Relaxed);
        if !self.on_screen(now_ms()) {
            return;
        }
        let Ok(latest) = db.latest_limits() else {
            return;
        };
        for provider in PROBED {
            let now = now_ms();
            if cancel.is_cancelled() || !self.is_enabled(provider) || !self.is_present(provider) {
                continue;
            }
            {
                let mut probes = self.probes.lock().expect("limits probes lock");
                let probe = probes.entry(provider).or_default();
                let viewed = self.viewed_ms.load(Ordering::Relaxed);
                if !is_due(provider, probe, &latest, viewed, forced, now) {
                    continue;
                }
                probe.last_try_ms = now;
            }
            let result = cli_probe::ask(provider, now, cancel).map(|found| {
                for reading in found {
                    let _ = db.record_limit(&reading);
                }
            });
            self.probes
                .lock()
                .expect("limits probes lock")
                .entry(provider)
                .or_default()
                .settle(result, now_ms());
        }
    }

    fn is_enabled(&self, provider: ProviderKind) -> bool {
        !self
            .disabled
            .read()
            .expect("limits config lock")
            .contains(&provider)
    }

    fn is_present(&self, provider: ProviderKind) -> bool {
        let r = &self.roots;
        let paths: Vec<&Path> = match provider {
            ProviderKind::Claude => vec![&r.claude_projects],
            ProviderKind::Codex => vec![&r.codex_sessions],
            ProviderKind::Antigravity => r.antigravity().map(|(path, _)| path).to_vec(),
            ProviderKind::Copilot => vec![&r.copilot_sessions],
            ProviderKind::Cursor => vec![&r.cursor_projects],
            ProviderKind::Opencode => vec![&r.opencode_data],
            _ => vec![],
        };
        paths.into_iter().any(Path::is_dir)
    }

    fn check_plugin(&self, cancel: &CancellationToken) {
        let ports = *self.ports.read().expect("limits ports lock");
        let state = claude_plugin::status(&claude_plugin::folder(&self.data_dir), ports, cancel);
        *self.plugin.lock().expect("limits plugin lock") = state;
    }

    /// Install or remove the plugin. The caller has the user's confirmation.
    pub fn change_plugin(
        &self,
        action: PluginAction,
        cancel: &CancellationToken,
    ) -> Result<PluginState, &'static str> {
        let Ok(_one_at_a_time) = self.plugin_busy.try_lock() else {
            return Err("busy");
        };
        let dir = claude_plugin::folder(&self.data_dir);
        let ports = *self.ports.read().expect("limits ports lock");
        let result = match action {
            PluginAction::Install => claude_plugin::install(&dir, ports, cancel),
            PluginAction::Remove => claude_plugin::remove(&dir, cancel),
        };
        self.check_plugin(cancel);
        result.map_err(ProbeError::code)?;
        Ok(*self.plugin.lock().expect("limits plugin lock"))
    }

    /// Save what the plugin sent.
    pub fn ingest_claude(&self, db: &RadarDb, body: &[u8]) -> Result<(), &'static str> {
        for reading in claude_plugin::parse_message(body, now_ms())? {
            db.record_limit(&reading).map_err(|_| "not saved")?;
        }
        Ok(())
    }

    /// Everything the panel shows. Reading it is what marks the limits as on screen.
    /// `ledger_ready` says that the whole token history has been read: an estimate made with a
    /// part of it would be wrong.
    pub fn report(
        &self,
        db: &RadarDb,
        token_required: bool,
        ledger_ready: bool,
    ) -> StoreResult<LimitsReport> {
        let now = now_ms();
        self.viewed_ms.store(now, Ordering::Relaxed);
        let latest: Vec<LimitReading> = db
            .latest_limits()?
            .into_iter()
            .filter(|r| !r.is_expired(now) || now - r.observed_at_ms < FORGET_MS)
            .collect();
        let tokens = self.token_totals(db, now)?;
        let mut providers = Vec::new();
        for provider in PROVIDERS.into_iter().filter(|p| self.is_present(*p)) {
            let mut readings: Vec<LimitReading> = latest
                .iter()
                .filter(|r| r.provider == provider)
                .cloned()
                .collect();
            if provider == ProviderKind::Claude && ledger_ready {
                self.add_estimates(db, &mut readings, now)?;
            }
            let note = readings.is_empty().then(|| {
                match provider {
                    ProviderKind::Cursor | ProviderKind::Opencode => "not_published",
                    _ => "no_data",
                }
                .to_string()
            });
            let (tokens_5h, tokens_7d) = tokens.get(&provider).copied().unwrap_or_default();
            providers.push(ProviderLimits {
                provider,
                windows: readings
                    .into_iter()
                    .map(|r| LimitWindow::at(r, now))
                    .collect(),
                note,
                probe: PROBED
                    .contains(&provider)
                    .then(|| self.probe_status(provider)),
                tokens_5h,
                tokens_7d,
            });
        }
        let last_reading_ms = latest
            .iter()
            .filter(|r| r.source == LimitSource::Plugin)
            .map(|r| r.observed_at_ms)
            .max();
        Ok(LimitsReport {
            generated_at_ms: now,
            providers,
            claude_plugin: PluginReport {
                state: *self.plugin.lock().expect("limits plugin lock"),
                last_reading_ms,
                blocked_by_token: token_required,
            },
        })
    }

    fn probe_status(&self, provider: ProviderKind) -> ProbeStatus {
        let probes = self.probes.lock().expect("limits probes lock");
        let probe = probes.get(&provider).cloned().unwrap_or_default();
        ProbeStatus {
            enabled: self.is_enabled(provider),
            last_ok_ms: probe.last_ok_ms,
            error: probe.error.map(ToString::to_string),
            next_ms: Some(probe.next_ms).filter(|t| *t > 0),
        }
    }

    fn token_totals(&self, db: &RadarDb, now: i64) -> StoreResult<TokenTotals> {
        let mut cache = self.tokens.lock().expect("limits tokens lock");
        if now - cache.0 >= TOKENS_EVERY_MS {
            let mut totals = TokenTotals::new();
            for provider in PROVIDERS {
                let since = |minutes: u32| {
                    db.tokens_between(provider, now - i64::from(minutes) * MIN, now)
                        .map(|t| t.total())
                };
                totals.insert(provider, (since(FIVE_HOURS_MIN)?, since(WEEK_MIN)?));
            }
            *cache = (now, totals);
        }
        Ok(cache.1.clone())
    }

    /// An estimate only fills the place of a window without a valid official figure (`D-053`).
    fn add_estimates(
        &self,
        db: &RadarDb,
        readings: &mut Vec<LimitReading>,
        now: i64,
    ) -> StoreResult<()> {
        let mut calibration = self.calibration.lock().expect("limits calibration lock");
        if now - calibration.at_ms >= CALIBRATE_EVERY_MS {
            let history = db.limit_history(now - 30 * 24 * 60 * MIN, Some(ProviderKind::Claude))?;
            let (five_hour, week) = claude_estimate::calibrate(db, &history)?;
            *calibration = Calibration {
                at_ms: now,
                five_hour,
                week,
            };
        }
        for (minutes, capacity) in [
            (FIVE_HOURS_MIN, calibration.five_hour),
            (WEEK_MIN, calibration.week),
        ] {
            let official = readings
                .iter()
                .position(|r| r.window_minutes == Some(minutes));
            if official.is_some_and(|i| !readings[i].is_expired(now)) {
                continue;
            }
            let Some(capacity) = capacity else { continue };
            let last_reset = official.and_then(|i| readings[i].resets_at_ms);
            if let Some(r) = claude_estimate::estimate(db, capacity, last_reset, minutes, now)? {
                match official {
                    Some(i) => readings[i] = r,
                    None => readings.push(r),
                }
            }
        }
        readings.sort_by_key(|r| r.window_minutes);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use asteroide_domain::radar::{TokenCounts, UsageRecord};
    use tempfile::{tempdir, TempDir};

    const NOW: i64 = 1_000 * MIN;

    fn reading(provider: ProviderKind, source: LimitSource, observed: i64) -> LimitReading {
        LimitReading {
            provider,
            window_key: "w:300".into(),
            group: None,
            window_minutes: Some(300),
            used_pct: 10.0,
            margin_pct: None,
            resets_at_ms: Some(NOW + 60 * MIN),
            observed_at_ms: observed,
            source,
        }
    }

    fn due(provider: ProviderKind, probe: &Probe, latest: &[LimitReading]) -> bool {
        is_due(provider, probe, latest, NOW - MIN, false, NOW)
    }

    #[test]
    fn a_cli_only_runs_while_limits_are_on_screen() {
        let p = Probe::default();
        let agy = ProviderKind::Antigravity;
        assert!(is_due(agy, &p, &[], NOW - 90_000, false, NOW));
        assert!(!is_due(agy, &p, &[], NOW - 90_001, false, NOW));
        assert!(!is_due(agy, &p, &[], NOW - 90_001, true, NOW));
    }

    #[test]
    fn codex_is_only_asked_when_its_traces_are_old_or_restarted() {
        let codex = ProviderKind::Codex;
        let p = Probe::default();
        let fresh = reading(codex, LimitSource::Trace, NOW - 9 * MIN);
        assert!(!due(codex, &p, std::slice::from_ref(&fresh)));
        assert!(due(
            codex,
            &p,
            &[reading(codex, LimitSource::Trace, NOW - 11 * MIN)]
        ));
        let restarted = LimitReading {
            resets_at_ms: Some(NOW - 1),
            ..fresh.clone()
        };
        assert!(due(codex, &p, &[restarted]));
        assert!(is_due(codex, &p, &[fresh], NOW, true, NOW));
    }

    #[test]
    fn an_answer_of_another_window_of_asteroide_counts() {
        let agy = ProviderKind::Antigravity;
        let p = Probe::default();
        assert!(!due(
            agy,
            &p,
            &[reading(agy, LimitSource::Cli, NOW - 4 * MIN)]
        ));
        assert!(due(
            agy,
            &p,
            &[reading(agy, LimitSource::Cli, NOW - 5 * MIN)]
        ));
    }

    #[test]
    fn failures_wait_longer_each_time_and_success_goes_back() {
        let mut p = Probe::default();
        let mut waits = Vec::new();
        for _ in 0..6 {
            p.settle(Err(ProbeError::Timeout), NOW);
            waits.push((p.next_ms - NOW) / MIN);
        }
        assert_eq!(waits, [5, 10, 20, 40, 60, 60]);
        assert_eq!(p.error, Some("timeout"));
        p.settle(Ok(()), NOW);
        assert_eq!((p.next_ms - NOW, p.error, p.failures), (5 * MIN, None, 0));
        p.settle(Err(ProbeError::NotInstalled), NOW);
        assert_eq!(p.next_ms - NOW, 60 * MIN);
    }

    fn engine() -> (LimitsEngine, RadarDb, TempDir) {
        let dir = tempdir().unwrap();
        let roots = ProviderRoots {
            claude_projects: dir.path().join("claude"),
            cursor_projects: dir.path().join("cursor"),
            ..Default::default()
        };
        std::fs::create_dir_all(&roots.claude_projects).unwrap();
        std::fs::create_dir_all(&roots.cursor_projects).unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        (LimitsEngine::new(roots, dir.path().join("data")), db, dir)
    }

    #[test]
    fn reports_present_providers_and_says_why_there_is_no_figure() {
        let (engine, db, _dir) = engine();
        let report = engine.report(&db, false, true).unwrap();
        let seen: Vec<_> = report
            .providers
            .iter()
            .map(|p| (p.provider, p.note.as_deref()))
            .collect();
        assert_eq!(
            seen,
            [
                (ProviderKind::Claude, Some("no_data")),
                (ProviderKind::Cursor, Some("not_published"))
            ]
        );
    }

    #[test]
    fn an_official_reading_of_the_plugin_reaches_the_report() {
        let (engine, db, _dir) = engine();
        let body = br#"{"version":1,"windows":[{"kind":"five_hour","percentUsed":61}]}"#;
        engine.ingest_claude(&db, body).unwrap();
        assert!(engine.ingest_claude(&db, b"{}").is_err());
        let report = engine.report(&db, true, true).unwrap();
        let window = &report.providers[0].windows[0];
        assert_eq!((window.reading.used_pct, window.estimated), (61.0, false));
        assert!(report.claude_plugin.last_reading_ms.is_some());
        assert!(report.claude_plugin.blocked_by_token);
    }

    #[test]
    fn a_window_that_restarted_long_ago_is_forgotten() {
        let (engine, db, _dir) = engine();
        let old = |days: i64| LimitReading {
            window_key: format!("w{days}"),
            resets_at_ms: Some(now_ms() - days * 24 * 60 * MIN + 1),
            observed_at_ms: now_ms() - days * 24 * 60 * MIN,
            ..reading(ProviderKind::Claude, LimitSource::Trace, 0)
        };
        for days in [1, 9] {
            db.record_limit(&old(days)).unwrap();
        }
        let report = engine.report(&db, false, true).unwrap();
        let windows = &report.providers[0].windows;
        assert_eq!(windows.len(), 1);
        assert!(windows[0].expired);
        assert_eq!(windows[0].reading.window_key, "w1");
    }

    #[test]
    fn claude_is_estimated_only_with_the_whole_ledger_and_without_an_official_figure() {
        let (engine, db, _dir) = engine();
        let now = now_ms();
        let day = 24 * 60 * MIN;
        let used = |id: &str, at: i64, input_tokens: u64| UsageRecord {
            id: id.into(),
            provider: ProviderKind::Claude,
            session_id: "claude:s".into(),
            model: None,
            timestamp_ms: at,
            tokens: TokenCounts {
                input_tokens,
                ..Default::default()
            },
            context_window: None,
            cost_usd: 0.0,
            unsplit_tokens: 0,
        };
        for days in [4, 3, 2] {
            let start = now - days * day;
            db.upsert_usage(&[used(&days.to_string(), start, 1000)])
                .unwrap();
            db.backfill_limits(&[LimitReading {
                window_key: "five_hour".into(),
                used_pct: 100.0,
                resets_at_ms: Some(start + 300 * MIN),
                observed_at_ms: start + MIN,
                ..reading(ProviderKind::Claude, LimitSource::Trace, 0)
            }])
            .unwrap();
        }
        db.upsert_usage(&[used("now", now - MIN, 300)]).unwrap();

        let window = |ready: bool| {
            let report = engine.report(&db, false, ready).unwrap();
            let w = report.providers[0].windows[0].clone();
            (w.estimated, w.expired, w.reading.used_pct.round())
        };
        assert_eq!(window(false), (false, true, 100.0));
        assert_eq!(window(true), (true, false, 30.0));
        let body = br#"{"version":1,"windows":[{"kind":"five_hour","percentUsed":61}]}"#;
        engine.ingest_claude(&db, body).unwrap();
        assert_eq!(window(true), (false, false, 61.0));
    }

    #[test]
    fn a_second_manual_refresh_has_to_wait() {
        let (engine, _db, _dir) = engine();
        assert!(engine.refresh());
        assert!(!engine.refresh());
    }
}
