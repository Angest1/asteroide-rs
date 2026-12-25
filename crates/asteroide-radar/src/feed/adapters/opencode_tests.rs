use super::super::testing::{poll, shown};
use super::*;
use crate::feed::store::FeedStore;

fn database(home: &Path) -> Connection {
    let dir = home.join(".local/share/opencode");
    std::fs::create_dir_all(&dir).unwrap();
    let conn = Connection::open(dir.join("opencode.db")).unwrap();
    let session = "id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER";
    conn.execute_batch(&format!(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE session ({session});
         CREATE TABLE session_v2 ({session}, time_busy INTEGER, time_idle INTEGER);
         CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
            time_updated INTEGER, data TEXT);
         CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
            time_created INTEGER, time_updated INTEGER, data TEXT);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
            time_created INTEGER, time_updated INTEGER, data TEXT);
         CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT,
            call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
    ))
    .unwrap();
    conn
}

#[test]
fn reads_messages_with_all_their_content_and_labels_the_api() {
    let home = tempfile::tempdir().unwrap();
    let conn = database(home.path());
    conn.execute_batch(
        r#"INSERT INTO session_v2 VALUES ('s', NULL, 'E:\demo', 'Mi chat', '{"id":"deepseek-chat","providerID":"deepseek"}', 1, 100, 0, 0);
        INSERT INTO session VALUES ('s', NULL, 'E:\demo', 'Mi chat', NULL, 1, 100);
        INSERT INTO message VALUES ('old', 's', 1, 100, '{"role":"user"}');
        INSERT INTO part VALUES ('oldp', 'old', 's', 1, 100, '{"type":"text","text":"copia antigua"}');
        INSERT INTO session_message VALUES
          ('m1', 's', 'user', 1, 10, 10, '{"text":"Hola"}'),
          ('m2', 's', 'synthetic', 2, 11, 11, '{"text":"interno"}'),
          ('m3', 's', 'assistant', 3, 12, 20, '{"model":{"id":"deepseek-chat","providerID":"deepseek"},"content":[{"type":"reasoning","text":"Pienso"},{"type":"text","text":"Miro"},{"type":"tool","id":"c1","name":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"SALIDA","metadata":{"exit":1,"output":"SALIDA"}},"time":{"created":13,"ran":14,"completed":15}}]}');"#,
    )
    .unwrap();
    let (mut adapter, mut store) = (OpencodeAdapter::new(home.path()), FeedStore::default());
    let events = poll(&mut adapter, &mut store);
    assert_eq!(
        shown(&events),
        [
            (ChatRole::User, "Hola".to_string()),
            (ChatRole::ThinkingSummary, "Pienso".into()),
            (ChatRole::Assistant, "Miro".into()),
            (ChatRole::ToolEvent, "bash ls [error]".into()),
        ]
    );
    assert!(!format!("{events:?}").contains("SALIDA"));
    let session = store.session("opencode:s").unwrap();
    assert_eq!(session.api_provider.as_deref(), Some("deepseek"));
    assert_eq!(session.workspace, "E:\\demo");

    conn.execute_batch(
        r#"INSERT INTO session_message VALUES ('m4', 's', 'user', 4, 30, 30, '{"text":"Sigue"}');
           UPDATE session_v2 SET time_updated = 200;"#,
    )
    .unwrap();
    let fresh = poll(&mut adapter, &mut store);
    assert_eq!(shown(&fresh), [(ChatRole::User, "Sigue".to_string())]);
}

#[test]
fn reads_messages_split_in_parts() {
    let home = tempfile::tempdir().unwrap();
    let conn = database(home.path());
    conn.execute_batch(
        r#"DROP TABLE session_message; DROP TABLE session_part; DROP TABLE session_v2;
        INSERT INTO session VALUES ('s', 'boss', 'E:\demo', 'Viejo', '{"providerID":"openrouter"}', 1, 100);
        INSERT INTO message VALUES ('u', 's', 1, 1, '{"role":"user"}'), ('a', 's', 2, 9, '{"role":"assistant","modelID":"m"}');
        INSERT INTO part VALUES
          ('p1', 'u', 's', 1, 1, '{"type":"text","text":"Hola"}'),
          ('p2', 'u', 's', 1, 1, '{"type":"text","text":"interno","synthetic":true}'),
          ('p3', 'a', 's', 2, 3, '{"type":"text","text":"Voy"}'),
          ('p4', 'a', 's', 3, 9, '{"type":"tool","tool":"read","callID":"c","state":{"status":"running","input":{"filePath":"a.rs"},"time":{"start":4}}}');"#,
    )
    .unwrap();
    let (mut adapter, mut store) = (OpencodeAdapter::new(home.path()), FeedStore::default());
    let events = poll(&mut adapter, &mut store);
    assert_eq!(
        shown(&events),
        [
            (ChatRole::User, "Hola".to_string()),
            (ChatRole::Assistant, "Voy".into()),
            (ChatRole::ToolEvent, "read a.rs [running]".into()),
        ]
    );
    let session = store.session("opencode:s").unwrap();
    assert_eq!(session.parent_session_id.as_deref(), Some("opencode:boss"));

    conn.execute_batch(
        r#"UPDATE part SET time_updated = 20, data = '{"type":"tool","tool":"read","callID":"c","state":{"status":"completed","input":{"filePath":"a.rs"},"output":"SALIDA","time":{"start":4,"end":19}}}' WHERE id = 'p4';"#,
    )
    .unwrap();
    let done = poll(&mut adapter, &mut store);
    assert_eq!(
        shown(&done),
        [(ChatRole::ToolEvent, "read a.rs [ok]".to_string())]
    );
}

#[test]
fn the_database_is_never_changed_and_another_one_is_unavailable() {
    let home = tempfile::tempdir().unwrap();
    drop(database(home.path()));
    let db = home.path().join(".local/share/opencode/opencode.db");
    let conn = open_read_only(&db).unwrap();
    assert!(conn.execute("DELETE FROM session", []).is_err());

    std::fs::write(&db, "not a database").unwrap();
    let mut out = Vec::new();
    let state = OpencodeAdapter::new(home.path()).poll(0, &mut out);
    assert_eq!(state, SourceState::Unavailable);
}
