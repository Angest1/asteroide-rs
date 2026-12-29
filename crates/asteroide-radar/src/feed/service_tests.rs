use super::*;
use crate::feed::roots::Home;
use crate::parsers::now_ms;
use crate::scanner::ProviderRoots;
use asteroide_domain::feed::ToolSource;
use asteroide_domain::radar::{
    AgentPhase, RadarConfig, TelemetryEvent, TelemetryEventKind, STATUS_RUNNING,
};
use asteroide_store::RadarDb;
use std::io::Write;

fn service(home: &std::path::Path) -> (Arc<FeedService>, Arc<RadarService>) {
    let db = RadarDb::open(home.join("radar.db")).unwrap();
    let radar = RadarService::start(db, ProviderRoots::default(), RadarConfig::default());
    let roots = FeedRoots {
        homes: vec![Home {
            path: home.to_path_buf(),
            app_config: None,
            wsl: None,
        }],
        app_root: None,
        look_for_wsl: false,
    };
    (FeedService::new(Arc::clone(&radar), roots), radar)
}

fn all() -> FeedQuery {
    FeedQuery {
        limit: 100,
        ..Default::default()
    }
}

fn wait_for(feed: &Arc<FeedService>, done: impl Fn(&FeedSnapshot) -> bool) -> FeedSnapshot {
    let limit = Instant::now() + Duration::from_secs(20);
    loop {
        let snap = feed.snapshot(&all());
        if done(&snap) {
            return snap;
        }
        assert!(Instant::now() < limit, "timed out: {snap:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn line(uuid: &str, block: &str) -> String {
    let now = chrono::Utc::now().to_rfc3339();
    format!("{{\"type\":\"assistant\",\"uuid\":\"{uuid}\",\"sessionId\":\"s\",\"cwd\":\"E:\\\\demo\",\"timestamp\":\"{now}\",\"message\":{{\"content\":[{block}]}}}}\n")
}

#[test]
fn follows_a_file_joins_the_radar_and_filters() {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join(".claude/projects/p/s.jsonl");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let call = r#"{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}"#;
    std::fs::write(
        &file,
        line("a", r#"{"type":"text","text":"Hola"}"#) + &line("b", call),
    )
    .unwrap();

    let (feed, radar) = service(home.path());
    assert!(
        !feed.started.load(Ordering::Relaxed),
        "it waits for a reader"
    );
    let snap = wait_for(&feed, |s| s.ready);
    assert_eq!(snap.events.len(), 2);
    let state = |p| {
        snap.sources
            .iter()
            .find(|s| s.provider == p)
            .map(|s| s.state)
    };
    assert_eq!(state(ProviderKind::Claude), Some(SourceState::Ready));
    assert_eq!(state(ProviderKind::Codex), Some(SourceState::Unavailable));

    // The same call, now reported by the Radar, is not a third event.
    let mut ev = TelemetryEvent::new(
        "claude:s",
        ProviderKind::Claude,
        "E:\\demo",
        now_ms(),
        AgentPhase::RunningCommand,
        TelemetryEventKind::CommandExec,
    );
    ev.tool_name = Some("Bash".into());
    ev.command_summary = Some("ls".into());
    ev.call_id = Some("t1".into());
    ev.status = Some(STATUS_RUNNING.into());
    radar.ingest_events(vec![ev]);
    let snap = wait_for(&feed, |s| {
        let linked = s.sessions[0].radar_session_id.is_some();
        linked
            && s.events
                .iter()
                .any(|e| e.tool().is_some_and(|t| t.source == ToolSource::Both))
    });
    assert_eq!(snap.events.len(), 2);
    assert_eq!(
        snap.sessions[0].radar_session_id.as_deref(),
        Some("claude:s")
    );

    let mut rx = feed.subscribe();
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    f.write_all(line("c", r#"{"type":"text","text":"Nuevo"}"#).as_bytes())
        .unwrap();
    wait_for(&feed, |s| s.events.len() == 3);
    let sent = std::iter::from_fn(|| rx.try_recv().ok())
        .flat_map(|d| d.events)
        .any(|e| e.content == "Nuevo");
    assert!(sent, "the change reaches the subscribers");

    let count = |q: FeedQuery| feed.snapshot(&q).events.len();
    let only = |f: fn(&mut FeedQuery)| {
        let mut q = all();
        f(&mut q);
        q
    };
    assert_eq!(count(only(|q| q.roles = vec![ChatRole::Assistant])), 2);
    assert_eq!(count(only(|q| q.workspace = Some("e:/demo/".into()))), 3);
    assert_eq!(count(only(|q| q.workspace = Some("e:/other".into()))), 0);
    assert_eq!(count(only(|q| q.provider = Some("codex".into()))), 0);
    assert_eq!(count(only(|q| q.session_id = Some("claude:s".into()))), 3);
    assert_eq!(count(only(|q| q.limit = 1)), 1);

    let mut config = RadarConfig::default();
    config.enabled_providers.insert(ProviderKind::Claude, false);
    radar.update_config(config);
    let hidden = feed.snapshot(&all());
    assert!(hidden.events.is_empty() && hidden.sessions.is_empty());
    feed.shutdown();
    radar.shutdown();
}

#[test]
fn what_the_radar_knows_of_background_commands_reaches_the_chat() {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join(".claude/projects/p/s.jsonl");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let call = |id: &str| {
        format!(
            r#"{{"type":"tool_use","id":"{id}","name":"Bash","input":{{"command":"nohup a &"}}}}"#
        )
    };
    let answer = |id: &str, text: &str| {
        line(
            &format!("r{id}"),
            &format!(r#"{{"type":"tool_result","tool_use_id":"{id}","content":"{text}"}}"#),
        )
        .replace("assistant", "user")
    };
    std::fs::write(
        &file,
        line("a", &call("left"))
            + &answer("left", "ok")
            + &line("b", &call("stopped"))
            + &answer("stopped", "x").replace(
                r#""message""#,
                r#""toolUseResult":{"backgroundTaskId":"b"},"message""#,
            ),
    )
    .unwrap();
    let (feed, radar) = service(home.path());
    // The Radar looked at the processes before anybody opened the chat.
    let text = std::fs::read_to_string(&file).unwrap();
    for l in text.lines() {
        let events = crate::parsers::parse_claude_line(l, "s", "", 0);
        radar.db().record_events(&events).unwrap();
    }
    let at = now_ms();
    let state = |call: &str, status: &str| {
        crate::background::call_state("claude:s", call.into(), status, at)
    };
    radar
        .db()
        .record_events(&[state("left", "background"), state("stopped", "ended")])
        .unwrap();
    let status = |s: &FeedSnapshot, call: &str| {
        s.events.iter().find_map(|e| {
            let tool = e.metadata.as_ref()?.tool.as_ref()?;
            (tool.call_id.as_deref() == Some(call)).then(|| tool.status.clone())
        })
    };
    wait_for(&feed, |s| {
        status(s, "left").as_deref() == Some("background")
            && status(s, "stopped").as_deref() == Some("ended")
    });
}
