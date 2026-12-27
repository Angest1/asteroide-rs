//! Token ledger (`D-010`, `D-015`): one row per model request, counters only, never content.

use asteroide_domain::radar::{
    ProviderKind, SessionUsage, TokenCounts, UsageBucket, UsageRecord, UsageReport,
};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;

use crate::error::StoreResult;
use crate::radar_db::RadarDb;

const SUMS: &str = "COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
    COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(cache_write_tokens),0),
    COALESCE(SUM(reasoning_tokens),0), COUNT(*), COUNT(DISTINCT session_id),
    COALESCE(SUM(cost_usd),0), COALESCE(SUM(unsplit_tokens),0), MIN(timestamp_ms), MAX(timestamp_ms)";

fn bucket(
    row: &Row<'_>,
    first: usize,
    key: String,
    label: String,
) -> rusqlite::Result<UsageBucket> {
    let n = |i: usize| row.get::<_, i64>(first + i).map(|v| v.max(0) as u64);
    let tokens = TokenCounts {
        input_tokens: n(0)?,
        output_tokens: n(1)?,
        cache_read_tokens: n(2)?,
        cache_write_tokens: n(3)?,
        reasoning_tokens: n(4)?,
    };
    Ok(UsageBucket {
        key,
        label,
        total_tokens: tokens.total(),
        tokens,
        requests: n(5)?,
        sessions: n(6)?,
        cost_usd: row.get(first + 7)?,
        unsplit_tokens: n(8)?,
        first_ms: row.get(first + 9)?,
        last_ms: row.get(first + 10)?,
    })
}

impl RadarDb {
    /// Store requests by id. A request seen again (streamed lines, forked sessions, a second read)
    /// keeps the highest counters and is never added twice.
    pub fn upsert_usage(&self, records: &[UsageRecord]) -> StoreResult<()> {
        if records.is_empty() {
            return Ok(());
        }
        let mut conn = self.writer.lock().expect("radar db lock poisoned");
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                r#"
                INSERT INTO usage_requests (
                    id, provider, session_id, model, timestamp_ms, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, reasoning_tokens, context_window,
                    cost_usd, unsplit_tokens
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                ON CONFLICT(id) DO UPDATE SET
                    input_tokens = MAX(input_tokens, excluded.input_tokens),
                    output_tokens = MAX(output_tokens, excluded.output_tokens),
                    cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens),
                    cache_write_tokens = MAX(cache_write_tokens, excluded.cache_write_tokens),
                    reasoning_tokens = MAX(reasoning_tokens, excluded.reasoning_tokens),
                    context_window = COALESCE(excluded.context_window, context_window),
                    cost_usd = MAX(cost_usd, excluded.cost_usd),
                    unsplit_tokens = excluded.unsplit_tokens
                "#,
            )?;
            for r in records {
                stmt.execute(params![
                    r.id,
                    r.provider.as_str(),
                    r.session_id,
                    r.model.as_deref().unwrap_or("desconocido"),
                    r.timestamp_ms,
                    r.tokens.input_tokens as i64,
                    r.tokens.output_tokens as i64,
                    r.tokens.cache_read_tokens as i64,
                    r.tokens.cache_write_tokens as i64,
                    r.tokens.reasoning_tokens as i64,
                    r.context_window.map(|w| w as i64),
                    r.cost_usd,
                    r.unsplit_tokens as i64,
                ])?;
            }
        }
        tx.commit()?;
        self.usage_version.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    /// Totals of the whole history. Notes and progress are filled by the collector.
    pub fn usage_report(&self) -> StoreResult<UsageReport> {
        // Own read connection: adding up the whole ledger must not block the collector.
        let conn = Connection::open_with_flags(
            self.path(),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        let total = conn.query_row(&format!("SELECT {SUMS} FROM usage_requests"), [], |r| {
            bucket(r, 0, "total".into(), "Todos los proveedores".into())
        })?;

        let order = "SUM(input_tokens + cache_write_tokens + output_tokens) DESC";
        let group = |column: &str, limit: usize| -> StoreResult<Vec<UsageBucket>> {
            let mut stmt = conn.prepare(&format!(
                "SELECT {column}, {SUMS} FROM usage_requests GROUP BY {column} ORDER BY {order} LIMIT {limit}"
            ))?;
            let rows = stmt.query_map([], |r| {
                let key: String = r.get(0)?;
                bucket(r, 1, key.clone(), key)
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        };

        let mut by_provider = group("provider", 20)?;
        for b in &mut by_provider {
            if let Some(p) = ProviderKind::from_str_id(&b.key) {
                b.label = p.display_name().to_string();
            }
        }
        let by_model = group("model", 20)?;
        let mut top_sessions = group("session_id", 10)?;
        for b in &mut top_sessions {
            let title: Option<String> = conn
                .query_row(
                    "SELECT title FROM radar_sessions WHERE id = ?1",
                    [&b.key],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(title) = title {
                b.label = title;
            }
        }

        let mut stmt = conn.prepare(
            "SELECT date(timestamp_ms / 1000, 'unixepoch', 'localtime') AS day,
                    SUM(input_tokens + cache_write_tokens + output_tokens)
             FROM usage_requests WHERE unsplit_tokens = 0 GROUP BY day",
        )?;
        let by_day = stmt
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?.max(0) as u64))
            })?
            .collect::<Result<BTreeMap<_, _>, _>>()?;

        Ok(UsageReport {
            total,
            by_provider,
            by_model,
            top_sessions,
            by_day,
            ..Default::default()
        })
    }

    pub fn session_usage(&self, session_id: &str) -> StoreResult<Option<SessionUsage>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let sums = conn
            .prepare_cached(&format!(
                "SELECT {SUMS} FROM usage_requests WHERE session_id = ?1"
            ))?
            .query_row([session_id], |r| bucket(r, 0, String::new(), String::new()))?;
        if sums.requests == 0 {
            return Ok(None);
        }
        let (context, window) = conn
            .prepare_cached(
                "SELECT input_tokens + cache_write_tokens + cache_read_tokens, context_window
                 FROM usage_requests WHERE session_id = ?1 ORDER BY timestamp_ms DESC LIMIT 1",
            )?
            .query_row([session_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))
            })?;
        Ok(Some(SessionUsage {
            tokens: sums.tokens,
            total_tokens: sums.total_tokens,
            requests: sums.requests,
            context_tokens: context.max(0) as u64,
            context_window: window.map(|w| w.max(0) as u64),
        }))
    }

    /// Batched replacement for calling `session_usage` in a loop (1 lock + 2 queries instead of N*2).
    pub fn session_usage_batch(
        &self,
        session_ids: &[&str],
    ) -> StoreResult<HashMap<String, SessionUsage>> {
        if session_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut unique: Vec<&str> = Vec::with_capacity(session_ids.len());
        for &id in session_ids {
            if !unique.contains(&id) {
                unique.push(id);
            }
        }
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut out = HashMap::with_capacity(unique.len());

        for chunk in unique.chunks(100) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sums_sql = format!(
                "SELECT session_id, {SUMS} FROM usage_requests WHERE session_id IN ({placeholders}) GROUP BY session_id"
            );
            let mut sums_stmt = conn.prepare(&sums_sql)?;
            let sums_rows = sums_stmt.query_map(params_from_iter(chunk.iter().copied()), |r| {
                let sid: String = r.get(0)?;
                let b = bucket(r, 1, String::new(), String::new())?;
                Ok((sid, b))
            })?;
            let mut by_sid: HashMap<String, UsageBucket> = HashMap::new();
            for row in sums_rows {
                let (sid, b) = row?;
                if b.requests > 0 {
                    by_sid.insert(sid, b);
                }
            }
            if by_sid.is_empty() {
                continue;
            }

            let ctx_sql = format!(
                "SELECT session_id, input_tokens + cache_write_tokens + cache_read_tokens, context_window
                 FROM (
                     SELECT session_id, input_tokens, cache_write_tokens, cache_read_tokens, context_window,
                            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY timestamp_ms DESC) AS rn
                     FROM usage_requests
                     WHERE session_id IN ({placeholders})
                 )
                 WHERE rn = 1"
            );
            let mut ctx_stmt = conn.prepare(&ctx_sql)?;
            let ctx_rows = ctx_stmt.query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                ))
            })?;
            for row in ctx_rows {
                let (sid, context, window) = row?;
                if let Some(sums) = by_sid.remove(&sid) {
                    out.insert(
                        sid,
                        SessionUsage {
                            tokens: sums.tokens,
                            total_tokens: sums.total_tokens,
                            requests: sums.requests,
                            context_tokens: context.max(0) as u64,
                            context_window: window.map(|w| w.max(0) as u64),
                        },
                    );
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn record(id: &str, session: &str, ts: i64, output: u64) -> UsageRecord {
        UsageRecord {
            id: id.into(),
            provider: ProviderKind::Claude,
            session_id: session.into(),
            model: Some("m".into()),
            timestamp_ms: ts,
            tokens: TokenCounts {
                input_tokens: 100,
                output_tokens: output,
                cache_read_tokens: 5000,
                cache_write_tokens: 10,
                reasoning_tokens: 1,
            },
            context_window: Some(200_000),
            cost_usd: 0.0,
            unsplit_tokens: 0,
        }
    }

    #[test]
    fn a_request_read_twice_counts_once_with_its_final_output() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        db.upsert_usage(&[record("a", "s1", 1_000, 1), record("a", "s1", 1_000, 40)])
            .unwrap();
        db.upsert_usage(&[record("a", "copy", 1_000, 40), record("b", "s1", 2_000, 5)])
            .unwrap();
        let report = db.usage_report().unwrap();
        assert_eq!(report.total.requests, 2);
        assert_eq!(report.total.total_tokens, 100 + 10 + 40 + 100 + 10 + 5);
        assert_eq!(report.total.tokens.cache_read_tokens, 10_000);
        assert_eq!(report.by_provider[0].label, "Claude Code");
        assert_eq!(report.by_day.values().sum::<u64>(), 265);

        let s = db.session_usage("s1").unwrap().unwrap();
        assert_eq!(s.context_tokens, 5110);
        assert_eq!(s.context_window, Some(200_000));
        assert!(db.session_usage("copy").unwrap().is_none());
    }

    #[test]
    fn totals_without_breakdown_stay_out_of_the_headline() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let mut old = record("old", "t", 1_000, 0);
        old.tokens = TokenCounts::default();
        old.unsplit_tokens = 900;
        db.upsert_usage(&[old]).unwrap();
        let report = db.usage_report().unwrap();
        assert_eq!(report.total.total_tokens, 0);
        assert_eq!(report.total.unsplit_tokens, 900);
    }

    #[test]
    fn clearing_or_pruning_the_radar_keeps_the_ledger() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        db.upsert_usage(&[record("a", "s1", 1_000, 1)]).unwrap();
        db.prune_older_than_days(1).unwrap();
        db.clear_all().unwrap();
        assert_eq!(db.usage_report().unwrap().total.requests, 1);
    }

    #[test]
    fn batched_session_usage_matches_single_queries_and_bumps_version() {
        let dir = tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("r.db")).unwrap();
        let v0 = db.usage_version();
        let mut r2 = record("b", "s1", 2_000, 15);
        r2.tokens.cache_read_tokens = 8_000;
        let r3 = record("c", "s2", 3_000, 25);
        db.upsert_usage(&[record("a", "s1", 1_000, 5), r2, r3])
            .unwrap();
        assert!(db.usage_version() > v0);

        let batch = db
            .session_usage_batch(&["s1", "s2", "missing", "s1"])
            .unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch.get("s1"), db.session_usage("s1").unwrap().as_ref());
        assert_eq!(batch.get("s2"), db.session_usage("s2").unwrap().as_ref());
        assert!(!batch.contains_key("missing"));
        assert!(db.session_usage_batch(&[]).unwrap().is_empty());
    }
}
