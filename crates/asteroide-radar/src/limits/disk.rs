//! Limits that a provider already saved in its own session traces. Percentages and times only.

use asteroide_domain::limits::{LimitReading, LimitSource, FIVE_HOURS_MIN, WEEK_MIN};
use asteroide_domain::radar::ProviderKind;
use asteroide_domain::security::is_denied_credential_path;
use asteroide_store::RadarDb;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

use crate::parsers::{now_ms, parse_ts_ms};
use crate::scanner::{file_meta_len_mtime, find_recent_files, ProviderRoots};

const DAY_MS: i64 = 86_400_000;
/// The last limits of a session are near the end of its trace.
const TAIL_BYTES: u64 = 512 * 1024;
const FIRST_FILES: usize = 200;
const LIVE_FILES: usize = 30;
const LIVE_LOOKBACK_MS: i64 = DAY_MS;
const CLAUDE_LOOKBACK_MS: i64 = 14 * DAY_MS;

pub(super) fn window_minutes(kind: &str) -> Option<u32> {
    match kind {
        "five_hour" | "5h" => Some(FIVE_HOURS_MIN),
        "seven_day" | "weekly" => Some(WEEK_MIN),
        _ => None,
    }
}

/// Name written by a provider: one short line.
pub(super) fn short_name(raw: Option<&str>) -> Option<String> {
    let flat = raw?.split_whitespace().collect::<Vec<_>>().join(" ");
    (!flat.is_empty()).then(|| flat.chars().take(60).collect())
}

fn field<'a>(v: &'a Value, snake: &str, camel: &str) -> Option<&'a Value> {
    v.get(snake).or_else(|| v.get(camel))
}

/// Windows of one Codex limit: snake case in traces, camel case in its app-server.
pub(super) fn codex_windows(rate: &Value, observed: i64, source: LimitSource) -> Vec<LimitReading> {
    let id = field(rate, "limit_id", "limitId")
        .and_then(Value::as_str)
        .unwrap_or("codex");
    let group = short_name(field(rate, "limit_name", "limitName").and_then(Value::as_str));
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|key| {
            let window = rate.get(key)?;
            let minutes = field(window, "window_minutes", "windowDurationMins")
                .and_then(Value::as_u64)
                .and_then(|m| u32::try_from(m).ok());
            Some(LimitReading {
                provider: ProviderKind::Codex,
                window_key: match minutes {
                    Some(m) => format!("{id}:{m}"),
                    None => format!("{id}:{key}"),
                },
                group: group.clone(),
                window_minutes: minutes,
                used_pct: field(window, "used_percent", "usedPercent")?.as_f64()?,
                margin_pct: None,
                resets_at_ms: field(window, "resets_at", "resetsAt")
                    .and_then(Value::as_i64)
                    .map(|s| s * 1000),
                observed_at_ms: observed,
                source,
            })
        })
        .filter(LimitReading::is_valid)
        .collect()
}

pub(super) fn codex_line(line: &str) -> Vec<LimitReading> {
    if !line.contains("\"rate_limits\"") {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let observed = parse_ts_ms(val.get("timestamp"), 0);
    match val.pointer("/payload/rate_limits") {
        Some(rate) if observed > 0 => codex_windows(rate, observed, LimitSource::Trace),
        _ => Vec::new(),
    }
}

/// Monthly allowances of Copilot, as it saves them after each model call.
pub(super) fn copilot_line(line: &str) -> Vec<LimitReading> {
    if !line.contains("\"quotaSnapshots\"") {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let observed = parse_ts_ms(val.get("timestamp"), 0);
    let Some(quotas) = val
        .pointer("/data/quotaSnapshots")
        .and_then(Value::as_object)
        .filter(|_| observed > 0)
    else {
        return Vec::new();
    };
    ["premium_interactions", "chat", "completions"]
        .into_iter()
        .filter_map(|key| {
            let quota = quotas.get(key)?;
            let allowed = quota.get("entitlementRequests").and_then(Value::as_f64)?;
            if quota.get("isUnlimitedEntitlement").and_then(Value::as_bool) != Some(false)
                || allowed <= 0.0
            {
                return None;
            }
            let left = quota.get("remainingPercentage")?.as_f64()?;
            Some(LimitReading {
                provider: ProviderKind::Copilot,
                window_key: key.to_string(),
                group: None,
                window_minutes: None,
                used_pct: 100.0 - left,
                margin_pct: None,
                resets_at_ms: Some(parse_ts_ms(quota.get("resetDate"), 0)).filter(|t| *t > 0),
                observed_at_ms: observed,
                source: LimitSource::Trace,
            })
        })
        .filter(LimitReading::is_valid)
        .collect()
}

/// Claude Code only saves a limit when a request was rejected: that window was full.
pub(super) fn claude_cap_line(line: &str) -> Option<LimitReading> {
    if !line.contains("\"quotaLimits\"") {
        return None;
    }
    let val: Value = serde_json::from_str(line).ok()?;
    if val.get("isApiErrorMessage")?.as_bool() != Some(true) {
        return None;
    }
    let quota = val.get("quotaLimits")?;
    let kind = quota.get("rateLimitType")?.as_str()?;
    let minutes = window_minutes(kind)?;
    let resets = quota.get("resetsAt")?.as_i64()?.checked_mul(1000)?;
    let observed = parse_ts_ms(val.get("timestamp"), 0);
    if quota.get("status")?.as_str()? != "rejected"
        || observed <= 0
        || resets <= observed
        || resets - observed > i64::from(minutes) * 60_000
    {
        return None;
    }
    Some(LimitReading {
        provider: ProviderKind::Claude,
        window_key: kind.to_string(),
        group: None,
        window_minutes: Some(minutes),
        used_pct: 100.0,
        margin_pct: None,
        resets_at_ms: Some(resets),
        observed_at_ms: observed,
        source: LimitSource::Trace,
    })
}

/// Complete lines of a file from `from`. Returns where the next read starts.
fn read_lines(path: &Path, from: u64, mut each: impl FnMut(&str)) -> std::io::Result<u64> {
    if is_denied_credential_path(path) {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(from))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let (mut offset, mut buf) = (from, Vec::new());
    loop {
        buf.clear();
        let read = reader.read_until(b'\n', &mut buf)?;
        if read == 0 || buf.last() != Some(&b'\n') {
            return Ok(offset);
        }
        offset += read as u64;
        each(&String::from_utf8_lossy(&buf));
    }
}

#[derive(Default)]
pub(super) struct DiskLimits {
    offsets: HashMap<PathBuf, u64>,
    warm: bool,
}

impl DiskLimits {
    /// Read what the providers saved since the last pass.
    pub fn collect(&mut self, roots: &ProviderRoots, db: &RadarDb, cancel: &CancellationToken) {
        let now = now_ms();
        // Limits older than the retention are deleted anyway.
        let (cutoff, files) = if self.warm {
            (now - LIVE_LOOKBACK_MS, LIVE_FILES)
        } else {
            (now - 30 * DAY_MS, FIRST_FILES)
        };
        type Parser = fn(&str) -> Vec<LimitReading>;
        let sources: [(&Path, usize, Parser); 2] = [
            (&roots.codex_sessions, 4, codex_line),
            (&roots.copilot_sessions, 2, copilot_line),
        ];
        for (root, depth, parse) in sources {
            let mut found = Vec::new();
            for path in find_recent_files(root, ".jsonl", depth, cutoff, files) {
                if cancel.is_cancelled() {
                    return;
                }
                self.read_new(&path, parse, &mut found);
            }
            for reading in thin(found) {
                let _ = db.record_limit(&reading);
            }
        }
        let cutoff = cutoff.max(now - CLAUDE_LOOKBACK_MS);
        for path in find_recent_files(&roots.claude_projects, ".jsonl", 6, cutoff, files * 2) {
            if cancel.is_cancelled() {
                return;
            }
            let _ = claude_caps(&path, db);
        }
        self.warm = true;
    }

    fn read_new(
        &mut self,
        path: &Path,
        parse: fn(&str) -> Vec<LimitReading>,
        out: &mut Vec<LimitReading>,
    ) {
        let Some((len, _)) = file_meta_len_mtime(path) else {
            return;
        };
        let known = self.offsets.get(path).copied().filter(|o| *o <= len);
        if known == Some(len) {
            return;
        }
        let from = known.unwrap_or(0).max(len.saturating_sub(TAIL_BYTES));
        if let Ok(offset) = read_lines(path, from, |line| out.extend(parse(line))) {
            self.offsets.insert(path.to_path_buf(), offset);
        }
    }
}

/// Claude traces are read whole once; the position is saved so that a restart does not repeat it.
fn claude_caps(path: &Path, db: &RadarDb) -> std::io::Result<()> {
    let Some((len, mtime)) = file_meta_len_mtime(path) else {
        return Ok(());
    };
    let key = format!("limits:{}", path.display());
    let from = match db.get_cursor(&key) {
        Ok(cursor) => cursor.map_or(0, |(offset, _)| offset),
        Err(_) => return Ok(()),
    };
    if from == len {
        return Ok(());
    }
    let from = if from > len { 0 } else { from };
    let mut caps = Vec::new();
    let offset = read_lines(path, from, |line| caps.extend(claude_cap_line(line)))?;
    if db.backfill_limits(&caps).is_ok() && offset != from {
        let _ = db.set_cursor(&key, offset, mtime);
    }
    Ok(())
}

/// In time order, without the repeated readings between two changes.
fn thin(mut found: Vec<LimitReading>) -> Vec<LimitReading> {
    found.sort_by_key(|r| r.observed_at_ms);
    let mut last: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<LimitReading> = Vec::new();
    for r in found {
        match last.get(&r.window_key) {
            Some(&i)
                if out[i].used_pct == r.used_pct
                    && out[i].resets_at_ms == r.resets_at_ms
                    && r.observed_at_ms - out[i].observed_at_ms < 15 * 60_000 =>
            {
                out[i].observed_at_ms = r.observed_at_ms;
            }
            _ => {
                last.insert(r.window_key.clone(), out.len());
                out.push(r);
            }
        }
    }
    out.sort_by_key(|r| r.observed_at_ms);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::tempdir;

    const CODEX: &str = r#"{"timestamp":"2026-12-28T10:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex","limit_name":null,"primary":{"used_percent":12.5,"window_minutes":300,"resets_at":1798462800},"secondary":{"used_percent":40.0,"window_minutes":10080,"resets_at":1798900000},"credits":null,"plan_type":"plus"}}}"#;
    const COPILOT: &str = r#"{"type":"model.model_call_success","timestamp":"2026-12-04T10:00:00.000Z","data":{"quotaSnapshots":{"chat":{"isUnlimitedEntitlement":true,"entitlementRequests":0,"remainingPercentage":100,"resetDate":"2027-01-01T00:00:00.000Z"},"premium_interactions":{"isUnlimitedEntitlement":false,"entitlementRequests":300,"usedRequests":75,"remainingPercentage":75.0,"resetDate":"2027-01-01T00:00:00.000Z"}}}}"#;
    const CAP: &str = r#"{"type":"assistant","isApiErrorMessage":true,"timestamp":"2026-12-28T10:00:00.000Z","quotaLimits":{"status":"rejected","resetsAt":1798462800,"rateLimitType":"five_hour"},"message":{"model":"<synthetic>"}}"#;

    #[test]
    fn reads_both_codex_windows() {
        let found = codex_line(CODEX);
        let seen: Vec<_> = found
            .iter()
            .map(|r| (r.window_key.as_str(), r.used_pct, r.resets_at_ms))
            .collect();
        assert_eq!(
            seen,
            [
                ("codex:300", 12.5, Some(1_798_462_800_000)),
                ("codex:10080", 40.0, Some(1_798_900_000_000))
            ]
        );
    }

    #[test]
    fn reads_only_limited_copilot_quotas_as_used() {
        let found = copilot_line(COPILOT);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].window_key, "premium_interactions");
        assert_eq!(found[0].used_pct, 25.0);
    }

    #[test]
    fn a_rejected_claude_request_is_a_full_window() {
        let cap = claude_cap_line(CAP).unwrap();
        assert_eq!(
            (cap.window_key.as_str(), cap.used_pct),
            ("five_hour", 100.0)
        );
        // Text that only talks about a limit is not one, and neither is an impossible reset.
        assert!(claude_cap_line(&CAP.replace("\"isApiErrorMessage\":true,", "")).is_none());
        assert!(claude_cap_line(&CAP.replace("1798462800", "1999462800")).is_none());
        assert!(claude_cap_line(&CAP.replace("rejected", "allowed")).is_none());
    }

    #[test]
    fn unknown_or_broken_lines_give_nothing() {
        for line in [
            "",
            "{\"rate_limits\"",
            r#"{"timestamp":"2026-12-28T10:00:00Z","payload":{"rate_limits":null}}"#,
            r#"{"timestamp":"2026-12-28T10:00:00Z","payload":{"rate_limits":{"primary":{"used_percent":"x"}}}}"#,
            r#"{"timestamp":"2026-12-28T10:00:00Z","payload":{"rate_limits":{"primary":{"used_percent":900}}}}"#,
        ] {
            assert!(codex_line(line).is_empty(), "{line}");
        }
        assert!(copilot_line("{\"quotaSnapshots\":1}").is_empty());
    }

    #[test]
    fn collects_from_disk_waits_for_whole_lines_and_never_opens_credentials() {
        let dir = tempdir().unwrap();
        let roots = ProviderRoots {
            codex_sessions: dir.path().join("codex"),
            copilot_sessions: dir.path().join("copilot"),
            claude_projects: dir.path().join("claude"),
            ..Default::default()
        };
        let day = roots.codex_sessions.join("2026").join("12").join("28");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::create_dir_all(roots.claude_projects.join("p")).unwrap();
        let trace = day.join("rollout-1.jsonl");
        // The last line is still being written.
        std::fs::write(&trace, format!("{CODEX}\n{}", &CODEX[..80])).unwrap();
        // A trace with a denied name is never read, whatever it holds.
        std::fs::write(
            day.join("oauth_creds.jsonl"),
            format!(
                "{}\n",
                CODEX.replace("12.5", "99").replace("10:00", "11:00")
            ),
        )
        .unwrap();
        std::fs::write(
            roots.claude_projects.join("p").join("s.jsonl"),
            format!("{CAP}\n"),
        )
        .unwrap();

        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let cancel = CancellationToken::new();
        let mut disk = DiskLimits::default();
        disk.collect(&roots, &db, &cancel);
        let pct = |key: &str| {
            db.latest_limits()
                .unwrap()
                .into_iter()
                .find(|r| r.window_key == key)
                .map(|r| r.used_pct)
        };
        assert_eq!(pct("codex:300"), Some(12.5));
        assert_eq!(pct("five_hour"), Some(100.0));

        let next = CODEX.replace("12.5", "30.0").replace("10:00", "10:05");
        std::fs::OpenOptions::new()
            .append(true)
            .open(&trace)
            .unwrap()
            .write_all(format!("{}\n{next}\n", &CODEX[80..]).as_bytes())
            .unwrap();
        disk.collect(&roots, &db, &cancel);
        assert_eq!(pct("codex:300"), Some(30.0));
        // Read again from the start by a new process: nothing is stored twice.
        DiskLimits::default().collect(&roots, &db, &cancel);
        assert_eq!(db.limit_history(0, None).unwrap().len(), 4);
    }
}
