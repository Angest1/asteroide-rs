use super::*;
use asteroide_domain::feed::{ChatRole, FeedMetadata, ToolInfo};

fn text(session: &str, key: &str, ts: i64, content: &str) -> FeedUpdate {
    FeedUpdate::Event(FeedDraft {
        provider: ProviderKind::Claude,
        session_id: session.into(),
        key: key.into(),
        timestamp: ts,
        role: ChatRole::Assistant,
        content: content.into(),
        metadata: FeedMetadata::default(),
    })
}

fn tool(call: Option<&str>, key: &str, ts: i64, source: ToolSource) -> FeedUpdate {
    let mut update = text("s", key, ts, "");
    if let FeedUpdate::Event(draft) = &mut update {
        draft.role = ChatRole::ToolEvent;
        draft.metadata.tool = Some(ToolInfo {
            name: "Bash".into(),
            call_id: call.map(Into::into),
            command: Some("cargo test".into()),
            target: None,
            action: None,
            status: if call.is_some() { "running" } else { "ok" }.into(),
            ended_at_ms: None,
            source,
        });
    }
    update
}

fn all(store: &FeedStore) -> Vec<ChatFeedEvent> {
    store.newest(10_000, |_| true, |_| true)
}

#[test]
fn a_session_keeps_its_newest_500_events() {
    let mut store = FeedStore::default();
    store.apply(
        (0..520)
            .map(|i| text("s", &i.to_string(), i, "x"))
            .collect(),
    );
    let events = all(&store);
    assert_eq!(events.len(), 500);
    assert_eq!((events[0].timestamp, events[499].timestamp), (20, 519));
    // Something older than all of them cannot push out a newer one.
    assert!(store
        .apply(vec![text("s", "old", 1, "x")])
        .events
        .is_empty());
    assert_eq!(all(&store).len(), 500);
}

#[test]
fn sessions_mix_by_time_and_reading_again_changes_nothing() {
    let mut store = FeedStore::default();
    let batch = || {
        vec![
            text("a", "1", 10, "uno"),
            text("b", "1", 5, "cero"),
            text("a", "2", 20, "dos"),
            text("b", "2", 15, "medio"),
        ]
    };
    assert_eq!(store.apply(batch()).events.len(), 4);
    let again = store.apply(batch());
    assert!(again.events.is_empty() && again.sessions.is_empty());
    let order: Vec<_> = all(&store).into_iter().map(|e| e.content).collect();
    assert_eq!(order, ["cero", "uno", "medio", "dos"]);

    // A message that grows while it is written replaces itself.
    let grown = store.apply(vec![text("a", "2", 99, "dos y más")]);
    assert_eq!(grown.events[0].content, "dos y más");
    assert_eq!(all(&store).len(), 4);
}

#[test]
fn a_call_seen_by_the_radar_and_the_log_is_shown_once() {
    let mut store = FeedStore::default();
    store.apply(vec![
        tool(Some("t1"), "log", 1_000, ToolSource::Log),
        tool(Some("t1"), "radar", 90_000, ToolSource::Radar),
    ]);
    let events = all(&store);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].tool().unwrap().source, ToolSource::Both);

    // Two real calls to the same tool stay apart.
    store.apply(vec![tool(Some("t2"), "log2", 1_500, ToolSource::Log)]);
    assert_eq!(all(&store).len(), 2);
}

#[test]
fn without_an_id_each_log_call_absorbs_only_one_radar_call() {
    let mut store = FeedStore::default();
    store.apply(vec![
        tool(None, "l1", 1_000, ToolSource::Log),
        tool(None, "r1", 1_200, ToolSource::Radar),
        tool(None, "r2", 1_300, ToolSource::Radar),
    ]);
    assert_eq!(all(&store).len(), 2);
}

#[test]
fn a_result_closes_its_call() {
    let mut store = FeedStore::default();
    store.apply(vec![tool(Some("t1"), "k", 1, ToolSource::Log)]);
    assert_eq!(store.open_calls(), 1);
    let changes = store.apply(vec![FeedUpdate::ToolDone {
        session_id: "s".into(),
        call_id: "t1".into(),
        status: "error".into(),
        ended_at_ms: Some(9),
        source: ToolSource::Log,
    }]);
    assert_eq!(changes.events[0].tool().unwrap().ended_at_ms, Some(9));
    assert_eq!(store.open_calls(), 0);
}

#[test]
fn the_whole_text_is_kept_apart_until_its_cache_is_full() {
    let mut store = FeedStore::default();
    let big = "a".repeat(190 * 1024);
    let first = store.apply(vec![text("s", "0", 0, &big)]).events.remove(0);
    assert_eq!(first.content.len(), 8 * 1024);
    assert_eq!(store.full_text(&first.id).unwrap().len(), big.len());
    store.apply(
        (1..100)
            .map(|i| text("s", &i.to_string(), i, &big))
            .collect(),
    );
    assert!(store.full_text(&first.id).is_none());
    assert!(store.full.bytes <= MAX_FULL_TOTAL);
}

#[test]
fn quiet_sessions_leave_first_and_the_budget_adds_up() {
    let mut store = FeedStore::default();
    for s in 0..90 {
        store.apply(vec![text(&format!("s{s}"), "k", s, "x")]);
    }
    assert_eq!(store.sessions().len(), 80);
    assert!(store.session("s9").is_none() && store.session("s10").is_some());

    let line = "a".repeat(8_000);
    for s in 0..20 {
        let name = format!("big{s}");
        store.apply(
            (0..500)
                .map(|i| text(&name, &i.to_string(), 1_000 + s, &line))
                .collect(),
        );
    }
    let real: usize = store.rings.values().map(|r| weight_of(&r.events)).sum();
    assert_eq!(real, store.bytes);
    assert!(real <= MAX_BYTES);
    assert!(store.session("big19").is_some());
}

#[test]
fn a_folder_of_the_project_does_not_replace_it() {
    let mut store = FeedStore::default();
    let mut enter = |folder: &str| {
        store.apply(vec![FeedUpdate::Session(
            ProviderKind::Claude,
            SessionPatch {
                id: "s".into(),
                workspace: Some(folder.into()),
                ..Default::default()
            },
        )]);
        store.session("s").unwrap().workspace.clone()
    };
    assert_eq!(enter("E:\\mi-app\\src"), "E:\\mi-app\\src");
    assert_eq!(enter("E:\\mi-app"), "E:\\mi-app");
    assert_eq!(enter("e:/mi-app/src"), "E:\\mi-app");
    assert_eq!(enter("E:\\mi-app-2"), "E:\\mi-app-2");
}

#[test]
fn a_workspace_known_later_reaches_the_events_already_shown() {
    let mut store = FeedStore::default();
    store.apply(vec![text("s", "1", 1, "hola")]);
    let patch = |title: &str, title_final| {
        FeedUpdate::Session(
            ProviderKind::Claude,
            SessionPatch {
                id: "s".into(),
                workspace: Some("E:\\demo".into()),
                title: Some(title.into()),
                title_final,
                ..Default::default()
            },
        )
    };
    let changes = store.apply(vec![patch("Primera petición", false)]);
    assert!(changes.sessions.contains("s"));
    assert_eq!(all(&store)[0].workspace, "E:\\demo");
    store.apply(vec![patch("Otra petición", false)]);
    assert_eq!(
        store.session("s").unwrap().title.as_deref(),
        Some("Primera petición")
    );
    store.apply(vec![patch("Nombre elegido", true)]);
    assert_eq!(
        store.session("s").unwrap().title.as_deref(),
        Some("Nombre elegido")
    );
}
