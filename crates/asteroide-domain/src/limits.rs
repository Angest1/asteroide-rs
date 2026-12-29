//! Usage limits of each provider's plan (`ADR-0011`). Pure rules: no files, no processes, no clock.

use serde::{Deserialize, Serialize};

use crate::radar::ProviderKind;

pub const FIVE_HOURS_MIN: u32 = 300;
pub const WEEK_MIN: u32 = 10_080;
/// No forecast before this share of the window has passed: a few minutes say nothing about hours.
const FORECAST_MIN_SHARE: f64 = 0.10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitSource {
    /// Saved by the provider in its own session trace.
    Trace,
    /// Answered by the provider's own CLI.
    Cli,
    /// Sent by AsteroIDE's plugin from inside a session.
    Plugin,
    /// Worked out by AsteroIDE from local tokens (`D-053`).
    Estimate,
}

impl LimitSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Cli => "cli",
            Self::Plugin => "plugin",
            Self::Estimate => "estimate",
        }
    }

    pub fn from_str_id(raw: &str) -> Option<Self> {
        match raw {
            "trace" => Some(Self::Trace),
            "cli" => Some(Self::Cli),
            "plugin" => Some(Self::Plugin),
            "estimate" => Some(Self::Estimate),
            _ => None,
        }
    }
}

/// How full one window of one plan was at one moment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitReading {
    pub provider: ProviderKind,
    /// Stable id of the window inside its provider (`five_hour`, `gemini-weekly`).
    pub window_key: String,
    /// Name the provider gives to a family of models, when a plan has several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_minutes: Option<u32>,
    pub used_pct: f64,
    /// Typical error of an estimate, in points. `None` for an official figure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at_ms: Option<i64>,
    pub observed_at_ms: i64,
    pub source: LimitSource,
}

impl LimitReading {
    pub fn is_estimate(&self) -> bool {
        self.source == LimitSource::Estimate
    }

    /// The window of this reading already restarted: its percentage says nothing about now.
    /// Without a reset time, a reading lasts as long as its window.
    pub fn is_expired(&self, now_ms: i64) -> bool {
        match (self.resets_at_ms, self.window_minutes) {
            (Some(reset), _) => reset <= now_ms,
            (None, Some(minutes)) => now_ms - self.observed_at_ms > i64::from(minutes) * 60_000,
            (None, None) => false,
        }
    }

    /// Share of the window that has passed, `0.0..=1.0`.
    pub fn elapsed_share(&self, now_ms: i64) -> Option<f64> {
        let window_ms = f64::from(self.window_minutes.filter(|m| *m > 0)?) * 60_000.0;
        let left = (self.resets_at_ms? - now_ms) as f64;
        (left > 0.0).then(|| (1.0 - left / window_ms).clamp(0.0, 1.0))
    }

    /// A percentage outside 0..=100 or that is not a number is not a reading.
    pub fn is_valid(&self) -> bool {
        self.used_pct.is_finite()
            && (0.0..=100.0).contains(&self.used_pct)
            && !self.window_key.is_empty()
            && self.window_key.len() <= 80
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum LimitForecast {
    /// Nothing left until the reset.
    Full,
    /// At the average pace since the window began, it fills before its reset.
    FillsIn {
        ms: i64,
    },
    LastsUntilReset,
}

/// Straight line from the start of the window to its last reading, projected to the reset.
pub fn forecast(reading: &LimitReading, now_ms: i64) -> Option<LimitForecast> {
    if reading.is_expired(now_ms) {
        return None;
    }
    if reading.used_pct >= 100.0 {
        return Some(LimitForecast::Full);
    }
    if reading.elapsed_share(now_ms)? < FORECAST_MIN_SHARE {
        return None;
    }
    if reading.used_pct <= 0.0 {
        return Some(LimitForecast::LastsUntilReset);
    }
    // The pace is measured when the percentage was read, not when it is looked at.
    let share_read = reading.elapsed_share(reading.observed_at_ms.min(now_ms))?;
    if share_read <= 0.0 {
        return None;
    }
    let reset = reading.resets_at_ms? as f64;
    let window_ms = f64::from(reading.window_minutes?) * 60_000.0;
    let full_at = reset - window_ms + window_ms * share_read * 100.0 / reading.used_pct;
    if full_at >= reset {
        Some(LimitForecast::LastsUntilReset)
    } else {
        Some(LimitForecast::FillsIn {
            ms: (full_at - now_ms as f64).max(0.0).round() as i64,
        })
    }
}

/// One window as the panel shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitWindow {
    #[serde(flatten)]
    pub reading: LimitReading,
    pub estimated: bool,
    pub expired: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_share: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forecast: Option<LimitForecast>,
}

impl LimitWindow {
    pub fn at(reading: LimitReading, now_ms: i64) -> Self {
        Self {
            estimated: reading.is_estimate(),
            expired: reading.is_expired(now_ms),
            elapsed_share: reading.elapsed_share(now_ms),
            forecast: forecast(&reading, now_ms),
            reading,
        }
    }
}

/// Last automatic question to a provider's CLI. Codes only: the screen writes the words.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeStatus {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ok_ms: Option<i64>,
    /// `not_installed`, `timeout`, `failed` or `bad_output`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLimits {
    pub provider: ProviderKind,
    pub windows: Vec<LimitWindow>,
    /// Why there is no figure: `no_data` or `not_published`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeStatus>,
    /// Headline tokens (`D-010`) of the last 5 hours and 7 days in this computer.
    pub tokens_5h: u64,
    pub tokens_7d: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: i64 = 3_600_000;

    /// A 5-hour window that ends at hour 5.
    fn reading(used_pct: f64, observed_h: i64) -> LimitReading {
        LimitReading {
            provider: ProviderKind::Codex,
            window_key: "codex:300".into(),
            group: None,
            window_minutes: Some(FIVE_HOURS_MIN),
            used_pct,
            margin_pct: None,
            resets_at_ms: Some(5 * H),
            observed_at_ms: observed_h * H,
            source: LimitSource::Trace,
        }
    }

    #[test]
    fn a_fast_pace_fills_before_the_reset() {
        // 80 % in 2 h: it is full at 2.5 h, half an hour from now.
        assert_eq!(
            forecast(&reading(80.0, 2), 2 * H),
            Some(LimitForecast::FillsIn { ms: H / 2 })
        );
    }

    #[test]
    fn a_slow_pace_lasts_until_the_reset() {
        for used in [0.0, 24.0] {
            assert_eq!(
                forecast(&reading(used, 2), 2 * H),
                Some(LimitForecast::LastsUntilReset)
            );
        }
    }

    #[test]
    fn an_old_reading_keeps_the_pace_it_was_read_at() {
        // Read at 1 h with 40 %: full at 2.5 h, also when it is looked at one hour later.
        assert_eq!(
            forecast(&reading(40.0, 1), 2 * H),
            Some(LimitForecast::FillsIn { ms: H / 2 })
        );
    }

    #[test]
    fn there_is_no_forecast_in_the_first_tenth_of_the_window() {
        let mut early = reading(10.0, 0);
        early.observed_at_ms = H / 4;
        assert_eq!(forecast(&early, H / 4), None);
        early.observed_at_ms = H;
        assert!(forecast(&early, H).is_some());
    }

    #[test]
    fn a_full_window_says_so_until_its_reset_and_nothing_after() {
        assert_eq!(
            forecast(&reading(100.0, 2), 3 * H),
            Some(LimitForecast::Full)
        );
        let after = LimitWindow::at(reading(100.0, 2), 5 * H);
        assert!(after.expired);
        assert_eq!(after.forecast, None);
        assert_eq!(after.elapsed_share, None);
    }

    #[test]
    fn a_reading_without_reset_lasts_as_long_as_its_window() {
        let mut unused = reading(0.0, 0);
        unused.resets_at_ms = None;
        assert!(!unused.is_expired(5 * H));
        assert!(unused.is_expired(5 * H + 1));
        assert_eq!(forecast(&unused, H), None);
    }

    #[test]
    fn rejects_percentages_that_are_not_one() {
        assert!(reading(100.0, 1).is_valid());
        for bad in [-1.0, 100.1, f64::NAN, f64::INFINITY] {
            assert!(!reading(bad, 1).is_valid(), "{bad}");
        }
    }
}
