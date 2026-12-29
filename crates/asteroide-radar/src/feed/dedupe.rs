//! One tool call, one event. The same call arrives from the Radar (MCP, hooks, traces) and from the
//! chat log:
//! - Both have a call id: the same call when the id, command and target match.
//! - One has no id: same session (checked by the caller), same tool, compatible target or command,
//!   at most 3 s apart, and each side is used once.
//!
//! The Radar's data has priority.

use asteroide_domain::feed::{ToolInfo, ToolSource};

const WINDOW_MS: i64 = 3_000;

pub fn is_open(status: &str) -> bool {
    matches!(status, "running" | "background")
}

pub fn same_call(old: &ToolInfo, old_ts: i64, new: &ToolInfo, new_ts: i64) -> bool {
    let compatible = || agree(&old.command, &new.command) && agree(&old.target, &new.target);
    if let (Some(a), Some(b)) = (&old.call_id, &new.call_id) {
        return a == b && compatible();
    }
    old.source != ToolSource::Both
        && old.source != new.source
        && (old_ts - new_ts).abs() <= WINDOW_MS
        && tool_key(&old.name) == tool_key(&new.name)
        && compatible()
}

/// One side may know less than the other, but they cannot contradict each other.
fn agree(a: &Option<String>, b: &Option<String>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => path_key(a) == path_key(b),
        _ => true,
    }
}

fn path_key(raw: &str) -> String {
    raw.trim().replace('\\', "/").to_lowercase()
}

/// `mcp__server__read_file`, `Read-File` and `read_file` are the same tool.
fn tool_key(name: &str) -> String {
    name.rsplit("__")
        .next()
        .unwrap_or(name)
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Join a second report of a call into the one already shown. Returns whether something changed.
pub fn merge(old: &mut ToolInfo, new: ToolInfo) -> bool {
    let before = old.clone();
    let radar_wins = new.source == ToolSource::Radar;
    let pick = |old: &mut Option<String>, new: Option<String>| {
        if new.is_some() && (radar_wins || old.is_none()) {
            *old = new;
        }
    };
    if radar_wins {
        old.name = new.name;
    }
    pick(&mut old.command, new.command);
    pick(&mut old.target, new.target);
    pick(&mut old.call_id, new.call_id);
    if new.action.is_some() && (radar_wins || old.action.is_none()) {
        old.action = new.action;
    }
    if old.source != new.source {
        old.source = ToolSource::Both;
    }
    close(old, &new.status, new.ended_at_ms, radar_wins);
    *old != before
}

/// A finished call never goes back to running; a final state only changes if the Radar says so. Only
/// the Radar sees that a command left something working after its answer.
pub fn close(tool: &mut ToolInfo, status: &str, ended_at_ms: Option<i64>, radar_wins: bool) {
    let may_change = is_open(&tool.status) || (radar_wins && status != "running");
    if may_change && !(status == "running" && tool.status == "background") {
        tool.status = status.to_string();
        tool.ended_at_ms = if is_open(status) {
            None
        } else {
            ended_at_ms.or(tool.ended_at_ms)
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, call: Option<&str>, target: Option<&str>, source: ToolSource) -> ToolInfo {
        ToolInfo {
            name: name.into(),
            call_id: call.map(Into::into),
            command: None,
            target: target.map(Into::into),
            action: None,
            status: "running".into(),
            ended_at_ms: None,
            source,
        }
    }

    #[test]
    fn an_id_decides_whatever_the_time_says() {
        let log = tool("Read", Some("t1"), Some("E:\\a.rs"), ToolSource::Log);
        let radar = tool("Read", Some("t1"), Some("e:/a.rs"), ToolSource::Radar);
        let other = tool("Read", Some("t2"), Some("E:\\a.rs"), ToolSource::Radar);
        assert!(same_call(&log, 0, &radar, 60_000));
        assert!(!same_call(&log, 0, &other, 0));
    }

    #[test]
    fn without_an_id_it_needs_the_same_tool_target_and_moment() {
        let log = tool("read_file", None, Some("a.rs"), ToolSource::Log);
        let radar = tool(
            "mcp__fs__Read-File",
            Some("t"),
            Some("a.rs"),
            ToolSource::Radar,
        );
        assert!(same_call(&log, 1_000, &radar, 4_000));
        assert!(!same_call(&log, 1_000, &radar, 4_001));
        assert!(!same_call(
            &log,
            0,
            &tool("read_file", None, Some("b.rs"), ToolSource::Radar),
            0
        ));
        assert!(!same_call(
            &log,
            0,
            &tool("edit", None, Some("a.rs"), ToolSource::Radar),
            0
        ));
        // Two reads written by the same log are two reads.
        assert!(!same_call(&log, 0, &log.clone(), 0));
    }

    #[test]
    fn the_radar_has_priority_and_a_finished_call_stays_finished() {
        let mut shown = tool("read", None, None, ToolSource::Log);
        let mut radar = tool("Read", Some("t"), Some("a.rs"), ToolSource::Radar);
        radar.status = "error".into();
        assert!(merge(&mut shown, radar));
        assert_eq!(
            (shown.name.as_str(), shown.status.as_str()),
            ("Read", "error")
        );
        assert_eq!(shown.source, ToolSource::Both);

        let late = tool("read", Some("t"), Some("other.rs"), ToolSource::Log);
        assert!(!merge(&mut shown, late));
        assert_eq!(shown.target.as_deref(), Some("a.rs"));
        close(&mut shown, "ok", None, false);
        assert_eq!(shown.status, "error");

        // Only the Radar can see that it left something working.
        close(&mut shown, "background", None, false);
        assert_eq!(shown.status, "error");
        close(&mut shown, "ok", Some(5), true);
        close(&mut shown, "background", None, true);
        assert_eq!(
            (shown.status.as_str(), shown.ended_at_ms),
            ("background", None)
        );
        close(&mut shown, "ended", Some(9), true);
        assert_eq!(
            (shown.status.as_str(), shown.ended_at_ms),
            ("ended", Some(9))
        );
    }
}
