//! What the recent agents looked at and where they work, for the agents tab (`D-050`).

use rusqlite::params;
use std::path::{Path, PathBuf};

use crate::error::StoreResult;
use crate::radar_db::RadarDb;

/// An image that an agent opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeenImage {
    pub session_id: String,
    pub path: PathBuf,
    pub seen_ms: i64,
}

impl RadarDb {
    /// Images read by the sessions with activity since `since_ms`, latest first, each one once per session.
    pub fn images_seen(&self, since_ms: i64, max: usize) -> StoreResult<Vec<SeenImage>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            "SELECT session_id, workspace_path, target_path, MAX(timestamp_ms) AS seen
             FROM radar_events
             WHERE session_id IN (SELECT id FROM radar_sessions WHERE last_activity_ms >= ?1)
               AND kind = 'file_touch' AND file_action = 'read'
               AND (target_path LIKE '%.png' OR target_path LIKE '%.jpg'
                    OR target_path LIKE '%.jpeg' OR target_path LIKE '%.webp'
                    OR target_path LIKE '%.gif' OR target_path LIKE '%.bmp')
             GROUP BY session_id, LOWER(REPLACE(target_path, '\\', '/'))
             ORDER BY seen DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![since_ms, max as i64], |row| {
            let (project, target): (String, String) = (row.get(1)?, row.get(2)?);
            Ok(SeenImage {
                session_id: row.get(0)?,
                // An absolute target replaces the project.
                path: Path::new(&project).join(target),
                seen_ms: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Projects of the sessions with activity since `since_ms`, latest first.
    pub fn projects_since(&self, since_ms: i64) -> StoreResult<Vec<String>> {
        let conn = self.writer.lock().expect("radar db lock poisoned");
        let mut stmt = conn.prepare_cached(
            "SELECT workspace_path FROM radar_sessions
             WHERE last_activity_ms >= ?1 AND workspace_path <> ''
             GROUP BY LOWER(REPLACE(workspace_path, '\\', '/'))
             ORDER BY MAX(last_activity_ms) DESC LIMIT 12",
        )?;
        let rows = stmt.query_map(params![since_ms], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use asteroide_domain::radar::{
        AgentPhase, FileAction, ProviderKind, TelemetryEvent, TelemetryEventKind,
    };

    #[test]
    fn only_images_that_a_recent_agent_opened() {
        let dir = tempfile::tempdir().unwrap();
        let db = RadarDb::open(dir.path().join("radar.db")).unwrap();
        let touch = |session: &str, project: &str, ts: i64, file: &str, action: FileAction| {
            let mut ev = TelemetryEvent::new(
                session,
                ProviderKind::Claude,
                project,
                ts,
                AgentPhase::Exploring,
                TelemetryEventKind::FileTouch,
            );
            ev.target_path = Some(file.into());
            ev.file_action = Some(action);
            ev
        };
        let now = chrono::Utc::now().timestamp_millis();
        let old = now - 7_200_000;
        db.record_events(&[
            touch("old", "/old", old, "/old/a.png", FileAction::Read),
            touch("new", "/cats", old, "/cats/early.png", FileAction::Read),
            touch("new", "/cats", now - 50, "shots/B.PNG", FileAction::Read),
            touch(
                "new",
                "/cats",
                now - 40,
                "/cats/early.png",
                FileAction::Read,
            ),
            touch(
                "new",
                "/cats",
                now - 30,
                "/cats/made.png",
                FileAction::Write,
            ),
            touch("new", "/cats", now - 20, "/cats/main.rs", FileAction::Read),
        ])
        .unwrap();
        let since = now - 1_800_000;
        let seen: Vec<_> = db
            .images_seen(since, 10)
            .unwrap()
            .into_iter()
            .map(|i| (i.session_id, i.path, i.seen_ms))
            .collect();
        assert_eq!(
            seen,
            [
                ("new".into(), PathBuf::from("/cats/early.png"), now - 40),
                (
                    "new".into(),
                    Path::new("/cats").join("shots/B.PNG"),
                    now - 50
                ),
            ]
        );
        assert_eq!(db.images_seen(since, 1).unwrap().len(), 1);
        assert_eq!(db.projects_since(since).unwrap(), ["/cats"]);
    }
}
