//! AsteroIDE's own plugin for Claude Code (`D-052`): where its readings are checked and how it is
//! installed. Only `claude plugin` writes Claude's configuration, and only after the user confirms.

use asteroide_domain::limits::{LimitReading, LimitSource};
use asteroide_domain::radar::ProviderKind;
use asteroide_store::fs_atomic::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use super::cli_probe::{command, find_program, ProbeError, Running};
use super::disk::window_minutes;
use crate::parsers::parse_ts_ms;

pub const MAX_BODY_BYTES: usize = 8 * 1024;
const PLUGIN_ID: &str = "asteroide-limits@asteroide";
const MARKETPLACE: &str = "asteroide";
const TIMEOUT: Duration = Duration::from_secs(60);

const PORTS_FILE: &str = "asteroide-limits/hooks/ports.ts";
const FILES: [(&str, &str); 4] = [
    (
        ".claude-plugin/marketplace.json",
        include_str!("../../../../integrations/claude-plugin/.claude-plugin/marketplace.json"),
    ),
    (
        "asteroide-limits/.claude-plugin/plugin.json",
        include_str!(
            "../../../../integrations/claude-plugin/asteroide-limits/.claude-plugin/plugin.json"
        ),
    ),
    (
        "asteroide-limits/hooks/hooks.json",
        include_str!("../../../../integrations/claude-plugin/asteroide-limits/hooks/hooks.json"),
    ),
    (
        "asteroide-limits/hooks/register.ts",
        include_str!("../../../../integrations/claude-plugin/asteroide-limits/hooks/register.ts"),
    ),
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    version: u32,
    windows: Vec<Window>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Window {
    kind: String,
    percent_used: f64,
    #[serde(default)]
    resets_at: Option<Value>,
}

/// Any program of this computer can send this: only a small, exact message is accepted.
pub fn parse_message(body: &[u8], now_ms: i64) -> Result<Vec<LimitReading>, &'static str> {
    if body.len() > MAX_BODY_BYTES {
        return Err("too large");
    }
    let message: Message = serde_json::from_slice(body).map_err(|_| "invalid message")?;
    if message.version != 1 || message.windows.is_empty() || message.windows.len() > 4 {
        return Err("invalid message");
    }
    let mut found = Vec::new();
    for window in message.windows {
        let minutes = matches!(window.kind.as_str(), "five_hour" | "seven_day")
            .then(|| window_minutes(&window.kind))
            .flatten()
            .ok_or("unknown window")?;
        let resets_at_ms = Some(parse_ts_ms(window.resets_at.as_ref(), 0)).filter(|t| *t > 0);
        // A reset in the past, or further away than the window is long, is not real.
        let longest = now_ms + i64::from(minutes) * 60_000 + 600_000;
        if resets_at_ms.is_some_and(|reset| reset <= now_ms || reset > longest) {
            return Err("invalid reset");
        }
        let reading = LimitReading {
            provider: ProviderKind::Claude,
            window_key: window.kind,
            group: None,
            window_minutes: Some(minutes),
            used_pct: window.percent_used,
            margin_pct: None,
            resets_at_ms,
            observed_at_ms: now_ms,
            source: LimitSource::Plugin,
        };
        if !reading.is_valid() {
            return Err("invalid percentage");
        }
        found.push(reading);
    }
    Ok(found)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginState {
    #[default]
    Unknown,
    /// Claude Code is not in this computer.
    NoCli,
    NotInstalled,
    /// Installed, with files or ports of another version of AsteroIDE.
    Outdated,
    /// The user turned it off in Claude.
    Disabled,
    Installed,
}

/// Every file of the plugin, with the ports where this AsteroIDE listens.
fn files(ports: [u16; 2]) -> impl Iterator<Item = (&'static str, String)> {
    let ports_ts = format!(
        "// Written by AsteroIDE with the ports of its local receiver.\nexport const PORTS: readonly number[] = [{}, {}]\n",
        ports[0], ports[1]
    );
    FILES
        .into_iter()
        .map(|(name, text)| (name, text.to_string()))
        .chain([(PORTS_FILE, ports_ts)])
}

fn is_current(dir: &Path, ports: [u16; 2]) -> bool {
    files(ports)
        .all(|(name, text)| std::fs::read(dir.join(name)).is_ok_and(|f| f == text.as_bytes()))
}

fn claude(args: &[&str], cancel: &CancellationToken) -> Result<String, ProbeError> {
    let exe = find_program("claude").ok_or(ProbeError::NotInstalled)?;
    Running::start(command(&exe, args), TIMEOUT, cancel)?.output()
}

fn claude_ok(args: &[&str], cancel: &CancellationToken) -> Result<(), ProbeError> {
    let output = claude(args, cancel)?;
    let done = output.lines().any(|line| {
        serde_json::from_str::<Value>(line)
            .is_ok_and(|v| v.get("outcome").and_then(Value::as_str) == Some("ok"))
    });
    if done {
        Ok(())
    } else {
        Err(ProbeError::Failed)
    }
}

fn state_from_list(output: &str, current: bool) -> PluginState {
    let Some(list) = output
        .find('[')
        .and_then(|at| serde_json::from_str::<Value>(output[at..].trim()).ok())
    else {
        return PluginState::Unknown;
    };
    let ours = list.as_array().into_iter().flatten().find(|p| {
        p.get("id").and_then(Value::as_str) == Some(PLUGIN_ID)
            && p.get("scope").and_then(Value::as_str) == Some("user")
    });
    match ours {
        None => PluginState::NotInstalled,
        Some(p) if p.get("enabled").and_then(Value::as_bool) == Some(false) => {
            PluginState::Disabled
        }
        Some(_) if !current => PluginState::Outdated,
        Some(_) => PluginState::Installed,
    }
}

pub(super) fn status(dir: &Path, ports: [u16; 2], cancel: &CancellationToken) -> PluginState {
    match claude(&["plugin", "list", "--json"], cancel) {
        Ok(output) => state_from_list(&output, is_current(dir, ports)),
        Err(ProbeError::NotInstalled) => PluginState::NoCli,
        Err(_) => PluginState::Unknown,
    }
}

pub(super) fn install(
    dir: &Path,
    ports: [u16; 2],
    cancel: &CancellationToken,
) -> Result<(), ProbeError> {
    // Without Claude Code there is nothing to prepare.
    find_program("claude").ok_or(ProbeError::NotInstalled)?;
    for (name, text) in files(ports) {
        write_atomic(&dir.join(name), text.as_bytes()).map_err(|_| ProbeError::Failed)?;
    }
    let source = dir.to_str().ok_or(ProbeError::Failed)?;
    claude_ok(
        &[
            "plugin",
            "marketplace",
            "add",
            source,
            "--scope",
            "user",
            "--json",
        ],
        cancel,
    )?;
    claude_ok(
        &[
            "plugin", "install", PLUGIN_ID, "--scope", "user", "-y", "--json",
        ],
        cancel,
    )
}

pub(super) fn remove(dir: &Path, cancel: &CancellationToken) -> Result<(), ProbeError> {
    claude_ok(&["plugin", "uninstall", PLUGIN_ID, "-y", "--json"], cancel)?;
    claude_ok(
        &["plugin", "marketplace", "remove", MARKETPLACE, "--json"],
        cancel,
    )?;
    // Only the files that AsteroIDE wrote.
    for (name, _) in files([0, 0]) {
        let _ = std::fs::remove_file(dir.join(name));
    }
    Ok(())
}

pub(super) fn folder(data_dir: &Path) -> PathBuf {
    data_dir.join("claude-plugin")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-28T10:00:00Z.
    const NOW: i64 = 1_798_452_000_000;

    fn send(body: &str) -> Result<Vec<LimitReading>, &'static str> {
        parse_message(body.as_bytes(), NOW)
    }

    #[test]
    fn accepts_what_the_plugin_sends() {
        let found = send(
            r#"{"version":1,"windows":[
                {"kind":"five_hour","percentUsed":42,"resetsAt":"2026-12-28T13:00:00.000Z"},
                {"kind":"seven_day","percentUsed":7.5,"resetsAt":null}]}"#,
        )
        .unwrap();
        assert_eq!(found[0].used_pct, 42.0);
        assert_eq!(found[0].resets_at_ms, Some(NOW + 3 * 3_600_000));
        assert_eq!(found[1].resets_at_ms, None);
        assert!(found.iter().all(|r| r.source == LimitSource::Plugin));
    }

    #[test]
    fn rejects_everything_else() {
        let window = |w: &str| format!(r#"{{"version":1,"windows":[{w}]}}"#);
        for body in [
            "".to_string(),
            "[]".to_string(),
            r#"{"version":1,"windows":[]}"#.to_string(),
            r#"{"version":2,"windows":[{"kind":"five_hour","percentUsed":1}]}"#.to_string(),
            window(r#"{"kind":"weekly","percentUsed":1}"#),
            window(r#"{"kind":"five_hour","percentUsed":101}"#),
            window(r#"{"kind":"five_hour","percentUsed":1,"prompt":"x"}"#),
            window(r#"{"kind":"five_hour","percentUsed":1,"resetsAt":"2026-12-28T09:00:00Z"}"#),
            window(r#"{"kind":"five_hour","percentUsed":1,"resetsAt":"2026-12-29T09:00:00Z"}"#),
            " ".repeat(MAX_BODY_BYTES + 1),
        ] {
            assert!(send(&body).is_err(), "{body}");
        }
    }

    #[test]
    fn reads_the_state_of_the_plugin() {
        let list = |enabled: bool| {
            format!(r#"[{{"id":"{PLUGIN_ID}","scope":"user","enabled":{enabled}}}]"#)
        };
        assert_eq!(state_from_list("[]", true), PluginState::NotInstalled);
        assert_eq!(state_from_list(&list(true), true), PluginState::Installed);
        assert_eq!(state_from_list(&list(true), false), PluginState::Outdated);
        assert_eq!(state_from_list(&list(false), true), PluginState::Disabled);
        assert_eq!(state_from_list("error", true), PluginState::Unknown);
    }

    #[test]
    fn a_change_of_port_makes_the_files_outdated() {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files([4318, 4319]) {
            write_atomic(&dir.path().join(name), text.as_bytes()).unwrap();
        }
        assert!(is_current(dir.path(), [4318, 4319]));
        assert!(!is_current(dir.path(), [5000, 4319]));
    }

    #[test]
    fn the_plugin_only_talks_to_this_computer_and_reads_nothing_else() {
        let code = FILES[3].1;
        assert_eq!(
            code.matches("http").count(),
            code.matches("http://127.0.0.1").count() + 1
        );
        for word in [
            "prompt.",
            "$.fs",
            "$.process",
            "$.model",
            "sessionId",
            "transcript",
        ] {
            assert!(!code.contains(word), "{word}");
        }
    }
}
