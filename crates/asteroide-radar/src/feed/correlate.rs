//! Which node of the Radar a conversation belongs to.

use asteroide_domain::radar::RadarSession;

use super::store::FeedSession;

const ACTIVITY_WINDOW_MS: i64 = 120_000;

/// The same session id, or else the only session of that provider that worked in the same project
/// at the same time. With two candidates there is no link: a wrong one is worse than none.
pub fn radar_session_for(feed: &FeedSession, radar: &[RadarSession]) -> Option<String> {
    if radar.iter().any(|r| r.id == feed.id) {
        return Some(feed.id.clone());
    }
    let project = workspace_key(&feed.workspace);
    if project.is_empty() {
        return None;
    }
    let mut near = radar.iter().filter(|r| {
        r.provider == feed.provider
            && workspace_key(&r.workspace_path) == project
            && (r.last_activity_ms - feed.last_activity_ms).abs() <= ACTIVITY_WINDOW_MS
    });
    match (near.next(), near.next()) {
        (Some(only), None) => Some(only.id.clone()),
        _ => None,
    }
}

/// Whether `path` is a folder within `project`.
pub fn is_inside(path: &str, project: &str) -> bool {
    let project = workspace_key(project);
    !project.is_empty()
        && workspace_key(path)
            .strip_prefix(&project)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// One spelling for each folder: `E:\Demo\`, `e:/demo` and `file:///e%3A/demo` are the same.
/// The same project seen from WSL (`/mnt/e/demo`) also matches.
pub fn workspace_key(raw: &str) -> String {
    let path = raw
        .trim()
        .strip_prefix("file:///")
        .unwrap_or(raw.trim())
        .replace("%3A", ":")
        .replace("%3a", ":")
        .replace("%20", " ")
        .replace('\\', "/");
    let path = path.trim_start_matches("//?/").trim_end_matches('/');
    let mounted = path.strip_prefix("/mnt/").and_then(|rest| {
        let (drive, tail) = rest.split_once('/').unwrap_or((rest, ""));
        (drive.len() == 1).then(|| format!("{drive}:/{tail}"))
    });
    mounted
        .unwrap_or_else(|| path.to_string())
        .trim_end_matches('/')
        .to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::store::FeedStore;
    use crate::feed::{FeedUpdate, SessionPatch};
    use asteroide_domain::feed::{ChatRole, FeedDraft, FeedMetadata};
    use asteroide_domain::radar::{AgentPhase, ProviderKind};

    fn radar(id: &str, ws: &str, at: i64) -> RadarSession {
        RadarSession {
            id: id.into(),
            provider: ProviderKind::Cursor,
            workspace_path: ws.into(),
            title: String::new(),
            model: None,
            current_phase: AgentPhase::Idle,
            active: true,
            active_tool: None,
            started_at_ms: 0,
            last_activity_ms: at,
            total_events: 0,
            parent_session_id: None,
            origin: None,
            pid: None,
            process_alive: None,
            current_action: None,
            usage: None,
            hub: Default::default(),
        }
    }

    fn feed(id: &str, ws: &str, at: i64) -> FeedSession {
        let mut store = FeedStore::default();
        store.apply(vec![
            FeedUpdate::Session(
                ProviderKind::Cursor,
                SessionPatch {
                    id: id.into(),
                    workspace: Some(ws.into()),
                    ..Default::default()
                },
            ),
            FeedUpdate::Event(FeedDraft {
                provider: ProviderKind::Cursor,
                session_id: id.into(),
                key: "k".into(),
                timestamp: at,
                role: ChatRole::User,
                content: "x".into(),
                metadata: FeedMetadata::default(),
            }),
        ]);
        store.session(id).unwrap().clone()
    }

    #[test]
    fn links_by_id_or_by_the_only_neighbour() {
        let chat = feed("cursor:x", "E:\\Demo", 1_000_000);
        let near = radar("cursor:a", "e:/demo/", 1_100_000);
        let far = radar("cursor:b", "e:/demo", 5_000_000);
        let find = |all: &[RadarSession]| radar_session_for(&chat, all);
        assert_eq!(find(&[near.clone(), far]).as_deref(), Some("cursor:a"));
        let twin = radar("cursor:c", "e:/demo", 1_000_000);
        assert_eq!(find(&[near.clone(), twin]), None);
        let same = radar("cursor:x", "Z:/other", 0);
        assert_eq!(find(&[near, same]).as_deref(), Some("cursor:x"));
    }

    #[test]
    fn one_folder_has_one_key() {
        for raw in [
            "E:\\Demo App\\",
            "e:/demo app",
            "file:///e%3A/Demo%20App",
            "/mnt/e/demo app",
        ] {
            assert_eq!(workspace_key(raw), "e:/demo app", "{raw}");
        }
        assert_eq!(workspace_key("/home/u/x"), "/home/u/x");
    }
}
