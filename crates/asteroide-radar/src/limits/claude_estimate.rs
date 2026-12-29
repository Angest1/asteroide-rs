//! Estimated use of a Claude window when there is no official figure (`D-053`).
//!
//! Anthropic does not publish the size of a window in tokens. Each official reading says that some
//! local tokens were some percentage, and the last ones say how large a window is now. It cannot
//! see what is used in claude.ai or in another computer, so it is always shown as an estimate.

use asteroide_domain::limits::{LimitReading, LimitSource, FIVE_HOURS_MIN, WEEK_MIN};
use asteroide_domain::radar::{ProviderKind, TokenCounts};
use asteroide_store::{RadarDb, StoreResult};
use std::collections::BTreeMap;

const MIN_SAMPLES: usize = 3;
/// Claude changes the size of its windows: only the last ones say how large they are now.
const RECENT: usize = 3;
/// How many of the last windows are used to tell how wrong an estimate is.
const CHECKED: usize = 5;
/// Below this, one point of rounding changes the size too much.
const MIN_PCT: f64 = 20.0;
/// A few windows that happen to agree do not make an estimate exact.
const MIN_SPREAD: f64 = 0.15;
/// An estimate never says that a window is full: only Claude knows that.
const MAX_PCT: f64 = 99.0;

/// Weight of one model against Opus, from the published prices (checked 2026-12-28).
fn model_weight(model: &str) -> f64 {
    let model = model.to_ascii_lowercase();
    if model.contains("haiku-5") {
        0.025
    } else if model.contains("haiku") {
        0.25
    } else if model.contains("sonnet") {
        0.5
    } else if model.contains("fable") {
        2.0
    } else {
        1.0
    }
}

/// Relative weight of each kind of token. Writes and answers follow the published prices. A cache
/// read weighs less than its price: of the weights tried, it is what kept the size of past windows
/// steady (`docs/features/estado-en-vivo.md`).
fn weigh(models: &[(String, TokenCounts)]) -> f64 {
    models
        .iter()
        .map(|(model, t)| {
            model_weight(model)
                * (t.input_tokens as f64
                    + t.cache_write_tokens as f64 * 1.25
                    + t.cache_read_tokens as f64 * 0.025
                    + t.output_tokens as f64 * 5.0)
        })
        .sum()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Capacity {
    /// Weighted tokens of a full window.
    size: f64,
    /// Relative error that four of every five recent estimates would have stayed within.
    spread: f64,
}

/// One past window with an official reading.
#[derive(Debug, Clone, Copy)]
struct Past {
    start: i64,
    observed: i64,
    size: f64,
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    match values.len() {
        0 => None,
        n if n % 2 == 1 => Some(values[mid]),
        _ => Some((values[mid - 1] + values[mid]) / 2.0),
    }
}

fn four_of_five(mut errors: Vec<f64>) -> Option<f64> {
    errors.sort_by(f64::total_cmp);
    errors
        .get((errors.len() * 4).div_ceil(5).checked_sub(1)?)
        .copied()
}

/// Windows of one length with their size, oldest first.
fn past_windows(db: &RadarDb, history: &[LimitReading], minutes: u32) -> StoreResult<Vec<Past>> {
    let mut last: BTreeMap<i64, &LimitReading> = BTreeMap::new();
    for r in history.iter().filter(|r| {
        r.provider == ProviderKind::Claude
            && !r.is_estimate()
            && r.window_minutes == Some(minutes)
            && r.used_pct >= MIN_PCT
    }) {
        if let Some(reset) = r.resets_at_ms {
            // Resets of one window differ by seconds between readings.
            last.insert(reset / 600_000, r);
        }
    }
    let mut past = Vec::new();
    for r in last.into_values() {
        let start = r.resets_at_ms.unwrap_or(0) - i64::from(minutes) * 60_000;
        let models = db.tokens_by_model(ProviderKind::Claude, start, r.observed_at_ms)?;
        let size = weigh(&models) * 100.0 / r.used_pct;
        if size > 0.0 {
            past.push(Past {
                start,
                observed: r.observed_at_ms,
                size,
            });
        }
    }
    Ok(past)
}

fn recent_size(sizes: &[f64]) -> Option<f64> {
    median(sizes[sizes.len().saturating_sub(RECENT)..].to_vec())
}

/// Size of a window now, and how wrong the same rule was with the windows before.
fn capacity(sizes: &[f64]) -> Option<Capacity> {
    if sizes.len() < MIN_SAMPLES {
        return None;
    }
    let size = recent_size(sizes)?;
    let mut errors: Vec<f64> = (MIN_SAMPLES..sizes.len())
        .rev()
        .take(CHECKED)
        .filter_map(|i| Some((sizes[i] / recent_size(&sizes[..i])? - 1.0).abs()))
        .collect();
    if errors.is_empty() {
        errors = sizes.iter().map(|s| (s / size - 1.0).abs()).collect();
    }
    Some(Capacity {
        size,
        spread: four_of_five(errors)?.max(MIN_SPREAD),
    })
}

/// Size of a week. There are few past weeks, but each held about the same number of five-hour
/// windows, so the size of those windows now gives the size of the week now.
fn week_capacity(five: Capacity, five_past: &[Past], weeks: &[Past]) -> Option<Capacity> {
    let ratios: Vec<f64> = weeks
        .iter()
        .filter_map(|week| {
            let inside = five_past
                .iter()
                .filter(|p| p.start >= week.start && p.observed <= week.observed)
                .map(|p| p.size)
                .collect();
            Some(week.size / median(inside)?)
        })
        .collect();
    if ratios.len() < 2 {
        return None;
    }
    let ratio = median(ratios.clone())?;
    let errors = ratios.iter().map(|r| (r / ratio - 1.0).abs()).collect();
    Some(Capacity {
        size: five.size * ratio,
        spread: four_of_five(errors)?.max(five.spread),
    })
}

/// Sizes of the five-hour window and of the week.
pub(super) fn calibrate(
    db: &RadarDb,
    history: &[LimitReading],
) -> StoreResult<(Option<Capacity>, Option<Capacity>)> {
    let sizes = |past: &[Past]| past.iter().map(|p| p.size).collect::<Vec<_>>();
    let five_past = past_windows(db, history, FIVE_HOURS_MIN)?;
    let weeks = past_windows(db, history, WEEK_MIN)?;
    let five = capacity(&sizes(&five_past));
    let week = five
        .and_then(|five| week_capacity(five, &five_past, &weeks))
        .or_else(|| capacity(&sizes(&weeks)));
    Ok((five, week))
}

/// Start of the five-hour window that is open now: it begins with the first request after the
/// previous one ended.
fn open_window(last_reset: Option<i64>, requests: &[i64], now: i64) -> Option<i64> {
    let length = i64::from(FIVE_HOURS_MIN) * 60_000;
    let mut end = last_reset.unwrap_or(i64::MIN);
    if end > now {
        return Some(end - length);
    }
    let mut start = None;
    for &at in requests.iter().filter(|at| **at <= now) {
        if at >= end {
            start = Some(at);
            end = at + length;
        }
    }
    start.filter(|_| end > now)
}

pub(super) fn estimate(
    db: &RadarDb,
    capacity: Capacity,
    last_reset: Option<i64>,
    minutes: u32,
    now: i64,
) -> StoreResult<Option<LimitReading>> {
    let length = i64::from(minutes) * 60_000;
    let start = if minutes == WEEK_MIN {
        // The week has a fixed start: the last known reset gives all the others.
        last_reset.map(|reset| reset + (now - reset).div_euclid(length) * length)
    } else {
        let since = last_reset.unwrap_or(0).max(now - 3 * 86_400_000);
        let requests = db.request_times(ProviderKind::Claude, since)?;
        open_window(last_reset, &requests, now)
    };
    let used = match start {
        Some(start) => weigh(&db.tokens_by_model(ProviderKind::Claude, start, now)?),
        None if minutes == FIVE_HOURS_MIN => 0.0,
        None => return Ok(None),
    };
    let pct = (used * 100.0 / capacity.size).min(MAX_PCT);
    Ok(Some(LimitReading {
        provider: ProviderKind::Claude,
        window_key: if minutes == WEEK_MIN {
            "seven_day".into()
        } else {
            "five_hour".into()
        },
        group: None,
        window_minutes: Some(minutes),
        used_pct: pct,
        margin_pct: Some(pct * capacity.spread),
        resets_at_ms: start.map(|s| s + length),
        observed_at_ms: now,
        source: LimitSource::Estimate,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use asteroide_domain::radar::UsageRecord;
    use tempfile::{tempdir, TempDir};

    const H: i64 = 3_600_000;
    const DAY: i64 = 24 * H;

    fn db_with(requests: &[(i64, u64)]) -> (RadarDb, TempDir) {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let records: Vec<UsageRecord> = requests
            .iter()
            .enumerate()
            .map(|(i, (at, input))| UsageRecord {
                id: format!("claude:{i}"),
                provider: ProviderKind::Claude,
                session_id: "claude:s".into(),
                model: None,
                timestamp_ms: *at,
                tokens: TokenCounts {
                    input_tokens: *input,
                    ..Default::default()
                },
                context_window: None,
                cost_usd: 0.0,
                unsplit_tokens: 0,
            })
            .collect();
        db.upsert_usage(&records).unwrap();
        (db, dir)
    }

    fn official(used_pct: f64, reset: i64, observed: i64) -> LimitReading {
        LimitReading {
            provider: ProviderKind::Claude,
            window_key: "five_hour".into(),
            group: None,
            window_minutes: Some(FIVE_HOURS_MIN),
            used_pct,
            margin_pct: None,
            resets_at_ms: Some(reset),
            observed_at_ms: observed,
            source: LimitSource::Trace,
        }
    }

    #[test]
    fn learns_the_size_of_a_window_and_applies_it_to_the_open_one() {
        // Three days that filled with 900, 1000 and 1200 tokens (the last one seen at half).
        let (db, _dir) = db_with(&[
            (DAY, 900),
            (2 * DAY, 1000),
            (3 * DAY, 600),
            (4 * DAY, 100),
            (4 * DAY + H, 150),
        ]);
        let history = [
            official(100.0, DAY + 5 * H, DAY + H),
            official(100.0, 2 * DAY + 5 * H, 2 * DAY + H),
            official(50.0, 3 * DAY + 5 * H, 3 * DAY + H),
        ];
        let size = calibrate(&db, &history).unwrap().0.unwrap();
        assert_eq!(size.size, 1000.0);
        assert!((size.spread - 0.2).abs() < 1e-9);

        let now = 4 * DAY + 2 * H;
        let r = estimate(&db, size, Some(3 * DAY + 5 * H), FIVE_HOURS_MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!((r.used_pct, r.resets_at_ms), (25.0, Some(4 * DAY + 5 * H)));
        assert!((r.margin_pct.unwrap() - 5.0).abs() < 1e-9);
        assert!(r.is_estimate());
        // Windows that agree by chance still leave a margin.
        assert_eq!(capacity(&[1000.0; 3]).unwrap().spread, MIN_SPREAD);
    }

    #[test]
    fn two_windows_are_not_enough_to_estimate() {
        let (db, _dir) = db_with(&[(DAY, 900), (2 * DAY, 1000)]);
        let history = [
            official(100.0, DAY + 5 * H, DAY + H),
            official(100.0, 2 * DAY + 5 * H, 2 * DAY + H),
            // Too low to learn from.
            official(5.0, 3 * DAY + 5 * H, 3 * DAY + H),
        ];
        assert_eq!(calibrate(&db, &history).unwrap(), (None, None));
    }

    #[test]
    fn follows_a_window_that_grew_and_admits_the_error_until_it_settles() {
        let grown = |n: usize| [vec![1000.0; 6], vec![2000.0; n]].concat();
        // Just after the change the old size still wins, with its real error next to it.
        let early = capacity(&grown(1)).unwrap();
        assert_eq!(early.size, 1000.0);
        let settling = capacity(&grown(2)).unwrap();
        assert_eq!((settling.size, settling.spread), (2000.0, 1.0));
        let settled = capacity(&grown(8)).unwrap();
        assert_eq!((settled.size, settled.spread), (2000.0, MIN_SPREAD));
    }

    #[test]
    fn a_week_grows_with_its_five_hour_windows() {
        let at = |day: i64, size: f64, days: i64| Past {
            start: day * DAY,
            observed: (day + days) * DAY,
            size,
        };
        let five_past = [at(1, 100.0, 0), at(8, 110.0, 0), at(16, 200.0, 0)];
        let weeks = [at(0, 900.0, 7), at(7, 990.0, 7)];
        let five = Capacity {
            size: 200.0,
            spread: MIN_SPREAD,
        };
        let week = week_capacity(five, &five_past, &weeks).unwrap();
        assert_eq!((week.size.round(), week.spread), (1800.0, MIN_SPREAD));
        assert_eq!(week_capacity(five, &five_past, &weeks[..1]), None);
    }

    #[test]
    fn cheaper_models_and_cache_reads_weigh_less() {
        let of = |model: &str, t: TokenCounts| weigh(&[(model.to_string(), t)]);
        let input = TokenCounts {
            input_tokens: 1000,
            ..Default::default()
        };
        let read = TokenCounts {
            cache_read_tokens: 1000,
            ..Default::default()
        };
        assert_eq!(of("claude-opus-5-6", input), 1000.0);
        assert_eq!(of("claude-sonnet-5-6", input), 500.0);
        assert_eq!(of("claude-haiku-5-5", input), 25.0);
        assert_eq!(of("claude-opus-5-6", read), 25.0);
    }

    #[test]
    fn an_estimate_never_says_full() {
        let (db, _dir) = db_with(&[(DAY, 5000)]);
        let size = Capacity {
            size: 1000.0,
            spread: 0.1,
        };
        let r = estimate(&db, size, None, FIVE_HOURS_MIN, DAY + H)
            .unwrap()
            .unwrap();
        assert_eq!(r.used_pct, MAX_PCT);
    }

    #[test]
    fn five_hour_windows_follow_each_other_from_the_first_request() {
        let requests = [0, H, 6 * H, 12 * H];
        assert_eq!(open_window(None, &requests, 7 * H), Some(6 * H));
        // The window of 6 h ended at 11 h and nobody asked again until 12 h.
        assert_eq!(open_window(None, &requests[..3], 11 * H + 1), None);
        assert_eq!(open_window(None, &requests, 13 * H), Some(12 * H));
        assert_eq!(open_window(Some(14 * H), &requests, 13 * H), Some(9 * H));
    }

    #[test]
    fn the_week_keeps_its_day() {
        let week = 7 * DAY;
        let (db, _dir) = db_with(&[(DAY, 100), (week + 2 * DAY, 300)]);
        let size = Capacity {
            size: 1000.0,
            spread: 0.0,
        };
        let now = week + 3 * DAY;
        let r = estimate(&db, size, Some(DAY), WEEK_MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!((r.used_pct, r.resets_at_ms), (30.0, Some(2 * week + DAY)));
        assert_eq!(estimate(&db, size, None, WEEK_MIN, now).unwrap(), None);
    }
}
