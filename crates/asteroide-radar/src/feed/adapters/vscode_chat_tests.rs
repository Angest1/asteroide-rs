use super::super::testing::{poll, shown, write};
use super::*;
use crate::feed::store::FeedStore;
use std::io::Write;

#[test]
fn rebuilds_the_chat_from_its_changes() {
    let config = tempfile::tempdir().unwrap();
    let storage = config.path().join("Code/User/workspaceStorage/w1");
    write(
        &storage.join("workspace.json"),
        r#"{"folder":"file:///e%3A/mi%20app"}"#,
    );
    let file = storage.join("chatSessions/c1.jsonl");
    write(
        &file,
        r#"{"kind":0,"v":{"requests":[],"inputState":{"text":"borrador privado"}}}
{"kind":2,"k":["requests"],"v":[{"requestId":"r1","timestamp":1766656800000,"message":{"text":"Explica esto"},"response":[],"result":{"x":1}}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"thinking","value":"Lo miro"},{"value":"Mira "},{"kind":"inlineReference","name":"a.rs"}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"toolInvocationSerialized","toolId":"runInTerminal","toolCallId":"t1","isComplete":false,"invocationMessage":{"value":"Ejecuta"},"toolSpecificData":{"kind":"terminal","commandLine":{"original":"npm test"},"terminalCommandOutput":{"text":"SALIDA"}},"resultDetails":"SALIDA"}]}
"#,
    );
    let (mut adapter, mut store) = (adapter(config.path()), FeedStore::default());
    let events = poll(&mut adapter, &mut store);
    assert_eq!(
        shown(&events),
        [
            (ChatRole::User, "Explica esto".to_string()),
            (ChatRole::ThinkingSummary, "Lo miro".into()),
            (ChatRole::Assistant, "Mira `a.rs`".into()),
            (
                ChatRole::ToolEvent,
                "runInTerminal npm test [running]".into()
            ),
        ]
    );
    assert_eq!(events[0].workspace, "e:\\mi app");

    // `i` cuts the list before adding, and a deep change edits one value.
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    f.write_all(
        br#"{"kind":1,"k":["requests",0,"response",3,"isComplete"],"v":true}
{"kind":1,"k":["requests",0,"response",3,"resultDetails"],"v":"SALIDA"}
{"kind":2,"k":["requests",0,"response"],"i":4,"v":[{"value":"Fin"}]}
{"kind":2,"k":["requests",0,"response"],"i":4,"v":[{"value":"Fin de verdad"}]}
{"kind":1,"k":["customTitle"],"v":"Mi chat"}
{"kind":3,"k":["requests",9,"response",1]}
"#,
    )
    .unwrap();
    let events = poll(&mut adapter, &mut store);
    assert_eq!(
        shown(&events),
        [
            (
                ChatRole::ToolEvent,
                "runInTerminal npm test [ok]".to_string()
            ),
            (ChatRole::Assistant, "Fin de verdad".into()),
        ]
    );
    let all = format!("{:?}", store.newest(99, |_| true, |_| true));
    assert!(!all.contains("SALIDA") && !all.contains("borrador"));
    let title = &store.session("copilot:c1").unwrap().title;
    assert_eq!(title.as_deref(), Some("Mi chat"));
}
