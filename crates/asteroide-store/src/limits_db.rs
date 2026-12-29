//! History of usage limits (`D-054`): percentages and reset times, never content.

use asteroide_domain::limits::{LimitReading, LimitSource};
use asteroide_domain::radar::{ProviderKind, TokenCounts};
use rusqlite::{params, OptionalExtension, Row};

use crate::error::StoreResult;
use crate::radar_db::RadarDb;

pub(crate) const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS limit_readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        window_key TEXT NOT NULL,
        group_name TEXT,
        window_minutes INTEGER,
        used_pct REAL NOT NULL,
        resets_at_ms INTEGER,
        first_seen_ms INTEGER NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_limit_readings_window
        ON limit_readings(provider, window_key, observed_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_provider_time
        ON usage_requests(provider, timestamp_ms);
"#;

/// A reading this close to the previous one only moves its time forward.
const SAME_PCT: f64 = 0.5;
const SAME_RESET_MS: i64 = 120_000;
const MAX_ROW_SPAN_MS: i64 = 15 * 60_000;

const COLUMNS: &str = "provider, window_key, group_name, window_minutes, used_pct, resets_at_ms,
    observed_at_ms, source";

fn reading(row: &Row<'_>) -> rusqlite::Result<Option<LimitReading>> {
    let (provider, source): (String, String) = (row.get(0)?, row.get(7)?);
    let (Some(provider), Some(source)) = (
        ProviderKind::from_str_id(&provider),
        LimitSource::from_str_id(&source),
    ) else {
        return Ok(None);
    };
    Ok(Some(LimitReading {
        provider,
        window_key: row.get(1)?,
        group: row.get(2)?,
        window_minutes: row.get(3)?,
        used_pct: row.get(4)?,
        margin_pct: None,
        resets_at_ms: row.get(5)?,
        observed_at_ms: row.get(6)?,
        source,
    }))
}

fn insert(conn: &rusqlite::Connection, r: &LimitReading) -> rusqlite::Result<usize> {
    conn.prepare_cached(
        "INSERT INTO limit_readings (provider, window_key, group_name, window_minutes, used_pct,
            resets_at_ms, first_seen_ms, observed_at_ms, source)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
    )?
    .execute(params![
        r.provider.as_str(),
        r.window_key,
        r.group,
        r.window_minutes,
        r.used_pct,
        r.resets_at_ms,
        r.observed_at_ms,
        r.source.as_str(),
    ])
}

impl RadarDb {
    /// Save a reading unless a newer one of the same window is known. Returns whether it was used.
    pub fn record_limit(&self, r: &LimitReading) -> StoreResult<bool> {
        if !r.is_valid() || r.is_estimate() {
            return Ok(false);
        }
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        let last = tx
            .query_row(
                "SELECT id, used_pct, resets_at_ms, first_seen_ms, observed_at_ms
                 FROM limit_readings WHERE provider = ?1 AND window_key = ?2
                 ORDER BY observed_at_ms DESC, id DESC LIMIT 1",
                params![r.provider.as_str(), r.window_key],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, f64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()?;
        if let Some((id, pct, reset, first, seen)) = last {
            if r.observed_at_ms <= seen {
                return Ok(false);
            }
            let same_reset = match (reset, r.resets_at_ms) {
                (Some(a), Some(b)) => (a - b).abs() <= SAME_RESET_MS,
                (None, None) => true,
                _ => false,
            };
            if same_reset
                && (pct - r.used_pct).abs() < SAME_PCT
                && r.observed_at_ms - first < MAX_ROW_SPAN_MS
            {
                tx.execute(
                    "UPDATE limit_readings SET observed_at_ms = ?2, source = ?3 WHERE id = ?1",
                    params![id, r.observed_at_ms, r.source.as_str()],
                )?;
                tx.commit()?;
                return Ok(true);
            }
        }
        insert(&tx, r)?;
        tx.commit()?;
        Ok(true)
    }

    /// Add old readings found in a trace. Their order does not matter and none is stored twice.
    pub fn backfill_limits(&self, readings: &[LimitReading]) -> StoreResult<usize> {
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        let mut added = 0;
        for r in readings.iter().filter(|r| r.is_valid() && !r.is_estimate()) {
            let known: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM limit_readings WHERE provider = ?1
                    AND window_key = ?2 AND used_pct = ?3 AND resets_at_ms IS ?4)",
                params![
                    r.provider.as_str(),
                    r.window_key,
                    r.used_pct,
                    r.resets_at_ms
                ],
                |row| row.get(0),
            )?;
            if !known {
                insert(&tx, r)?;
                added += 1;
            }
        }
        tx.commit()?;
        Ok(added)
    }

    /// Last reading of every window.
    pub fn latest_limits(&self) -> StoreResult<Vec<LimitReading>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY provider, window_key ORDER BY observed_at_ms DESC, id DESC
                ) AS rn FROM limit_readings
             ) WHERE rn = 1 ORDER BY provider, group_name, window_minutes"
        ))?;
        let rows = stmt
            .query_map([], reading)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows.into_iter().flatten().collect())
    }

    /// Readings since `since_ms`, oldest first.
    pub fn limit_history(
        &self,
        since_ms: i64,
        provider: Option<ProviderKind>,
    ) -> StoreResult<Vec<LimitReading>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM limit_readings
             WHERE observed_at_ms >= ?1 AND (?2 IS NULL OR provider = ?2)
             ORDER BY observed_at_ms, id LIMIT 20000"
        ))?;
        let rows = stmt
            .query_map(params![since_ms, provider.map(|p| p.as_str())], reading)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows.into_iter().flatten().collect())
    }

    /// Tokens of one provider in `[from_ms, to_ms]`.
    pub fn tokens_between(
        &self,
        provider: ProviderKind,
        from_ms: i64,
        to_ms: i64,
    ) -> StoreResult<TokenCounts> {
        let mut all = TokenCounts::default();
        for (_, t) in self.tokens_by_model(provider, from_ms, to_ms)? {
            all.input_tokens += t.input_tokens;
            all.output_tokens += t.output_tokens;
            all.cache_read_tokens += t.cache_read_tokens;
            all.cache_write_tokens += t.cache_write_tokens;
            all.reasoning_tokens += t.reasoning_tokens;
        }
        Ok(all)
    }

    /// Tokens of one provider in `[from_ms, to_ms]`, for each model.
    pub fn tokens_by_model(
        &self,
        provider: ProviderKind,
        from_ms: i64,
        to_ms: i64,
    ) -> StoreResult<Vec<(String, TokenCounts)>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let n = |row: &Row<'_>, i: usize| row.get::<_, i64>(i).map(|v| v.max(0) as u64);
        let mut stmt = conn.prepare_cached(
            "SELECT model, SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens),
                    SUM(cache_write_tokens), SUM(reasoning_tokens)
             FROM usage_requests WHERE provider = ?1 AND timestamp_ms BETWEEN ?2 AND ?3
             GROUP BY model",
        )?;
        let rows = stmt.query_map(params![provider.as_str(), from_ms, to_ms], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                TokenCounts {
                    input_tokens: n(row, 1)?,
                    output_tokens: n(row, 2)?,
                    cache_read_tokens: n(row, 3)?,
                    cache_write_tokens: n(row, 4)?,
                    reasoning_tokens: n(row, 5)?,
                },
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Times of the requests of one provider since `since_ms`, oldest first.
    pub fn request_times(&self, provider: ProviderKind, since_ms: i64) -> StoreResult<Vec<i64>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            "SELECT timestamp_ms FROM usage_requests
             WHERE provider = ?1 AND timestamp_ms >= ?2 ORDER BY timestamp_ms",
        )?;
        let rows = stmt
            .query_map(params![provider.as_str(), since_ms], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use tempfile::{tempdir, TempDir};

    const MIN: i64 = 60_000;

    fn db() -> (RadarDb, TempDir) {
        let dir = tempdir().unwrap();
        (RadarDb::open(dir.path().join("radar.db")).unwrap(), dir)
    }

    fn at(used_pct: f64, observed_at_ms: i64) -> LimitReading {
        LimitReading {
            provider: ProviderKind::Codex,
            window_key: "codex:300".into(),
            group: None,
            window_minutes: Some(300),
            used_pct,
            margin_pct: None,
            resets_at_ms: Some(300 * MIN),
            observed_at_ms,
            source: LimitSource::Trace,
        }
    }

    #[test]
    fn an_unchanged_reading_moves_its_time_and_a_change_adds_a_row() {
        let (db, _dir) = db();
        assert!(db.record_limit(&at(10.0, MIN)).unwrap());
        assert!(db.record_limit(&at(10.2, 2 * MIN)).unwrap());
        assert_eq!(db.limit_history(0, None).unwrap().len(), 1);
        assert_eq!(db.latest_limits().unwrap()[0].observed_at_ms, 2 * MIN);

        assert!(db.record_limit(&at(11.0, 3 * MIN)).unwrap());
        let history = db.limit_history(0, None).unwrap();
        assert_eq!(
            history.iter().map(|r| r.used_pct).collect::<Vec<_>>(),
            [10.0, 11.0]
        );
    }

    #[test]
    fn a_flat_line_still_gets_a_point_every_quarter_of_an_hour() {
        let (db, _dir) = db();
        for minute in [1, 10, 17] {
            db.record_limit(&at(10.0, minute * MIN)).unwrap();
        }
        assert_eq!(db.limit_history(0, None).unwrap().len(), 2);
    }

    #[test]
    fn older_invalid_and_estimated_readings_never_replace_the_last_one() {
        let (db, _dir) = db();
        db.record_limit(&at(50.0, 10 * MIN)).unwrap();
        assert!(!db.record_limit(&at(20.0, 5 * MIN)).unwrap());
        assert!(!db.record_limit(&at(140.0, 11 * MIN)).unwrap());
        let estimate = LimitReading {
            source: LimitSource::Estimate,
            ..at(70.0, 12 * MIN)
        };
        assert!(!db.record_limit(&estimate).unwrap());
        assert_eq!(db.latest_limits().unwrap(), [at(50.0, 10 * MIN)]);
    }

    #[test]
    fn backfill_adds_each_old_reading_once() {
        let (db, _dir) = db();
        db.record_limit(&at(50.0, 10 * MIN)).unwrap();
        let old = [at(100.0, 5 * MIN), at(100.0, 6 * MIN)];
        assert_eq!(db.backfill_limits(&old).unwrap(), 1);
        assert_eq!(db.backfill_limits(&old).unwrap(), 0);
        assert_eq!(db.latest_limits().unwrap()[0].used_pct, 50.0);
    }

    #[test]
    fn clearing_and_pruning_remove_readings() {
        let (db, _dir) = db();
        // 1970: far older than any retention.
        db.record_limit(&at(50.0, MIN)).unwrap();
        db.prune_older_than_days(30).unwrap();
        assert!(db.latest_limits().unwrap().is_empty());
        db.record_limit(&at(50.0, MIN)).unwrap();
        db.clear_all().unwrap();
        assert!(db.latest_limits().unwrap().is_empty());
    }

    #[test]
    fn a_version_2_database_gains_the_table_and_keeps_its_ledger() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("radar.db");
        // The ledger exactly as version 2 created it.
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE schema_migrations (
                    version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL);
                 INSERT INTO schema_migrations VALUES (1, 1), (2, 1);
                 CREATE TABLE usage_requests (
                    id TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
                    model TEXT NOT NULL, timestamp_ms INTEGER NOT NULL,
                    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
                    cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
                    reasoning_tokens INTEGER NOT NULL, context_window INTEGER,
                    cost_usd REAL NOT NULL DEFAULT 0, unsplit_tokens INTEGER NOT NULL DEFAULT 0
                 ) WITHOUT ROWID;
                 INSERT INTO usage_requests VALUES
                    ('a', 'claude', 's', 'm', 5, 1, 2, 3, 4, 0, NULL, 0, 0);",
            )
            .unwrap();
        let db = RadarDb::open(&path).unwrap();
        assert!(db.record_limit(&at(10.0, MIN)).unwrap());
        let tokens = db.tokens_between(ProviderKind::Claude, 0, 10).unwrap();
        assert_eq!((tokens.total(), tokens.cache_read_tokens), (7, 3));
    }
}
