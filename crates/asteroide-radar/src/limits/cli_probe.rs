//! The only programs AsteroIDE may start for usage limits (`D-051`, `ADR-0011`): the provider's own
//! CLI, unmodified, with the fixed arguments below. AsteroIDE never sees its credentials, and
//! neither question starts a model turn.

use asteroide_domain::limits::{LimitReading, LimitSource};
use asteroide_domain::radar::ProviderKind;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

use super::disk::{codex_windows, short_name, window_minutes};
use crate::parsers::parse_ts_ms;

pub const PROBED: [ProviderKind; 2] = [ProviderKind::Codex, ProviderKind::Antigravity];

const TIMEOUT: Duration = Duration::from_secs(20);
const MAX_OUTPUT: u64 = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeError {
    NotInstalled,
    Timeout,
    Failed,
    BadOutput,
}

impl ProbeError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotInstalled => "not_installed",
            Self::Timeout => "timeout",
            Self::Failed => "failed",
            Self::BadOutput => "bad_output",
        }
    }
}

/// Program and arguments of each question. Nothing here comes from the user or from a file.
fn command_of(provider: ProviderKind) -> Option<(&'static str, &'static [&'static str])> {
    match provider {
        ProviderKind::Codex => Some(("codex", &["app-server"])),
        ProviderKind::Antigravity => Some(("agy", &["usage", "--json"])),
        _ => None,
    }
}

/// Full path of a program in `PATH`. Relative entries would let a project folder choose it, and
/// scripts would need a shell: both are ignored.
pub(super) fn find_program(name: &str) -> Option<PathBuf> {
    find_in(name, &std::env::var_os("PATH")?)
}

fn find_in(name: &str, path: &std::ffi::OsStr) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
        .find(|exe| exe.is_file())
}

/// A program that is always stopped when this value is dropped.
pub(super) struct Running {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    deadline: Instant,
    cancel: CancellationToken,
}

impl Running {
    pub fn start(
        mut command: Command,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Self, ProbeError> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            // Not the folder of any project.
            .current_dir(std::env::temp_dir())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ProbeError::Failed)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (tx, lines) = sync_channel::<String>(64);
        std::thread::spawn(move || {
            let Some(stdout) = stdout else { return };
            let mut reader = BufReader::new(stdout.take(MAX_OUTPUT));
            let mut buf = Vec::new();
            while matches!(reader.read_until(b'\n', &mut buf), Ok(read) if read > 0) {
                if tx.send(String::from_utf8_lossy(&buf).into_owned()).is_err() {
                    return;
                }
                buf.clear();
            }
        });
        Ok(Self {
            child,
            stdin,
            lines,
            deadline: Instant::now() + timeout,
            cancel: cancel.clone(),
        })
    }

    fn send(&mut self, message: &Value) -> Result<(), ProbeError> {
        let stdin = self.stdin.as_mut().ok_or(ProbeError::Failed)?;
        writeln!(stdin, "{message}").map_err(|_| ProbeError::Failed)
    }

    /// Next line of its output, or `None` when it closed it.
    fn next_line(&self) -> Result<Option<String>, ProbeError> {
        loop {
            if self.cancel.is_cancelled() || Instant::now() >= self.deadline {
                return Err(ProbeError::Timeout);
            }
            match self.lines.recv_timeout(Duration::from_millis(100)) {
                Ok(line) => return Ok(Some(line)),
                Err(RecvTimeoutError::Disconnected) => return Ok(None),
                Err(RecvTimeoutError::Timeout) => {}
            }
        }
    }

    /// Everything it writes, for a program that needs no input.
    pub fn output(mut self) -> Result<String, ProbeError> {
        self.stdin = None;
        let mut out = String::new();
        while let Some(line) = self.next_line()? {
            out.push_str(&line);
        }
        self.wait(Duration::from_secs(3));
        Ok(out)
    }

    fn wait(&mut self, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        while Instant::now() < end {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => return false,
            }
        }
        false
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub(super) fn command(exe: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(exe);
    command.args(args);
    command
}

/// Ask one provider's CLI for its limits.
pub(super) fn ask(
    provider: ProviderKind,
    now_ms: i64,
    cancel: &CancellationToken,
) -> Result<Vec<LimitReading>, ProbeError> {
    let (program, args) = command_of(provider).ok_or(ProbeError::NotInstalled)?;
    let exe = find_program(program).ok_or(ProbeError::NotInstalled)?;
    let running = Running::start(command(&exe, args), TIMEOUT, cancel)?;
    match provider {
        ProviderKind::Codex => ask_codex(running, now_ms),
        _ => parse_agy(&running.output()?, now_ms),
    }
}

/// JSON-RPC over stdio: say hello, then read the limits. No thread and no turn is started.
fn ask_codex(mut server: Running, now_ms: i64) -> Result<Vec<LimitReading>, ProbeError> {
    server.send(&json!({
        "id": 1,
        "method": "initialize",
        "params": { "clientInfo": {
            "name": "asteroide", "title": "AsteroIDE", "version": env!("CARGO_PKG_VERSION")
        } }
    }))?;
    answer(&server, 1)?;
    server.send(&json!({ "method": "initialized" }))?;
    server.send(&json!({ "id": 2, "method": "account/rateLimits/read" }))?;
    let result = answer(&server, 2)?;
    // Closing its input ends the server.
    server.stdin = None;
    server.wait(Duration::from_secs(3));
    let found = parse_codex_answer(&result, now_ms);
    if found.is_empty() {
        return Err(ProbeError::BadOutput);
    }
    Ok(found)
}

fn answer(server: &Running, id: i64) -> Result<Value, ProbeError> {
    while let Some(line) = server.next_line()? {
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message.get("id").and_then(Value::as_i64) == Some(id) {
            return match message.get_mut("result") {
                Some(result) => Ok(result.take()),
                None => Err(ProbeError::Failed),
            };
        }
    }
    Err(ProbeError::Failed)
}

fn parse_codex_answer(result: &Value, now_ms: i64) -> Vec<LimitReading> {
    let limits: Vec<&Value> = match result.get("rateLimitsByLimitId").and_then(Value::as_object) {
        Some(all) if !all.is_empty() => all.values().collect(),
        _ => result.get("rateLimits").into_iter().collect(),
    };
    limits
        .into_iter()
        .take(12)
        .flat_map(|rate| codex_windows(rate, now_ms, LimitSource::Cli))
        .collect()
}

fn parse_agy(output: &str, now_ms: i64) -> Result<Vec<LimitReading>, ProbeError> {
    let (Some(start), Some(end)) = (output.find('{'), output.rfind('}')) else {
        return Err(ProbeError::BadOutput);
    };
    let val: Value = serde_json::from_str(output.get(start..=end).ok_or(ProbeError::BadOutput)?)
        .map_err(|_| ProbeError::BadOutput)?;
    if val.get("status").and_then(Value::as_str) != Some("SUCCESS") {
        return Err(ProbeError::Failed);
    }
    let groups = val
        .pointer("/command/data/groups")
        .and_then(Value::as_array)
        .ok_or(ProbeError::BadOutput)?;
    let mut found = Vec::new();
    for group in groups.iter().take(12) {
        let name = short_name(group.get("name").and_then(Value::as_str));
        let buckets = group.get("buckets").and_then(Value::as_array);
        for bucket in buckets.into_iter().flatten().take(12) {
            let (Some(id), Some(left)) = (
                bucket.get("id").and_then(Value::as_str),
                bucket.get("remaining_fraction").and_then(Value::as_f64),
            ) else {
                continue;
            };
            found.push(LimitReading {
                provider: ProviderKind::Antigravity,
                window_key: id.to_string(),
                group: name.clone(),
                window_minutes: bucket
                    .get("window")
                    .and_then(Value::as_str)
                    .and_then(window_minutes),
                used_pct: (1.0 - left) * 100.0,
                margin_pct: None,
                resets_at_ms: Some(parse_ts_ms(bucket.get("reset_time"), 0)).filter(|t| *t > 0),
                observed_at_ms: now_ms,
                source: LimitSource::Cli,
            });
        }
    }
    found.retain(LimitReading::is_valid);
    if found.is_empty() {
        return Err(ProbeError::BadOutput);
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGY: &str = r#"notice
{"status":"SUCCESS","command":{"data":{"groups":[
  {"name":"Gemini  models","buckets":[
    {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.75,"reset_time":"2026-12-30T10:00:00Z"},
    {"id":"gemini-5h","window":"5h","remaining_fraction":1}]},
  {"name":"Other","buckets":[{"id":"3p-5h","window":"5h","remaining_fraction":7}]}]}}}
"#;

    /// This test binary, run again as if it were a provider's CLI.
    fn fake(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "limits::cli_probe::tests::fake_cli",
                "--nocapture",
            ])
            .env("ASTEROIDE_FAKE_CLI", mode);
        command
    }

    #[test]
    fn fake_cli() {
        let Ok(mode) = std::env::var("ASTEROIDE_FAKE_CLI") else {
            return;
        };
        match mode.as_str() {
            "agy" => println!("\n{AGY}"),
            "hang" => std::thread::sleep(Duration::from_secs(30)),
            "flood" => {
                let line = "x".repeat(1024);
                for _ in 0..4096 {
                    if writeln!(std::io::stdout(), "{line}").is_err() {
                        break;
                    }
                }
            }
            "codex" => {
                println!();
                for line in std::io::stdin().lines().map_while(Result::ok) {
                    let asked: Value = serde_json::from_str(&line).unwrap();
                    match asked["method"].as_str() {
                        Some("initialize") => {
                            println!("{}", json!({ "method": "some/notification" }));
                            println!("{}", json!({ "id": 1, "result": {} }));
                        }
                        Some("account/rateLimits/read") => println!(
                            "{}",
                            json!({ "id": 2, "result": { "rateLimits": {
                                "limitId": "codex",
                                "primary": { "usedPercent": 33, "windowDurationMins": 300, "resetsAt": 10 },
                                "secondary": null
                            } } })
                        ),
                        Some("initialized") => {}
                        // Anything else could cost tokens: it is not in the contract.
                        other => panic!("unexpected method {other:?}"),
                    }
                }
            }
            _ => {}
        }
        // Skip the summary line of the test runner.
        std::process::exit(0);
    }

    fn start(mode: &str, timeout_ms: u64) -> Running {
        let cancel = CancellationToken::new();
        Running::start(fake(mode), Duration::from_millis(timeout_ms), &cancel).unwrap()
    }

    #[test]
    fn asks_codex_without_starting_a_turn() {
        let found = ask_codex(start("codex", 20_000), 7).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].window_key, "codex:300");
        assert_eq!(
            (found[0].used_pct, found[0].resets_at_ms),
            (33.0, Some(10_000))
        );
        assert_eq!(
            (found[0].observed_at_ms, found[0].source),
            (7, LimitSource::Cli)
        );
    }

    #[test]
    fn reads_antigravity_as_used_and_skips_impossible_buckets() {
        let found = parse_agy(&start("agy", 20_000).output().unwrap(), 7).unwrap();
        let seen: Vec<_> = found
            .iter()
            .map(|r| (r.window_key.as_str(), r.used_pct, r.window_minutes))
            .collect();
        assert_eq!(
            seen,
            [
                ("gemini-weekly", 25.0, Some(10_080)),
                ("gemini-5h", 0.0, Some(300))
            ]
        );
        assert_eq!(found[0].group.as_deref(), Some("Gemini models"));
        assert_eq!(found[1].resets_at_ms, None);
    }

    #[test]
    fn a_program_that_hangs_is_stopped() {
        let before = Instant::now();
        assert_eq!(start("hang", 500).output(), Err(ProbeError::Timeout));
        assert!(before.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_flood_is_cut_and_is_not_an_answer() {
        let out = start("flood", 20_000).output().unwrap();
        assert!(out.len() as u64 <= MAX_OUTPUT);
        assert_eq!(parse_agy(&out, 7), Err(ProbeError::BadOutput));
    }

    #[test]
    fn a_program_that_fails_or_says_no_is_an_error() {
        let silent = ask_codex(start("silent", 20_000), 7);
        assert_eq!(silent, Err(ProbeError::Failed));
        let denied = AGY.replace("SUCCESS", "ERROR");
        assert_eq!(parse_agy(&denied, 7), Err(ProbeError::Failed));
    }

    #[test]
    fn only_the_closed_list_can_run() {
        for provider in ProviderKind::ALL {
            assert_eq!(command_of(provider).is_some(), PROBED.contains(&provider));
        }
        assert_eq!(
            command_of(ProviderKind::Antigravity),
            Some(("agy", ["usage", "--json"].as_slice()))
        );
        assert_eq!(
            command_of(ProviderKind::Codex),
            Some(("codex", ["app-server"].as_slice()))
        );
    }

    #[test]
    fn a_program_is_only_taken_from_absolute_folders() {
        let dir = tempfile::tempdir().unwrap();
        let exe = format!("tool{}", std::env::consts::EXE_SUFFIX);
        std::fs::write(dir.path().join(&exe), "").unwrap();
        let path = std::env::join_paths([Path::new("."), Path::new("bin"), dir.path()]).unwrap();
        assert_eq!(find_in("tool", &path), Some(dir.path().join(&exe)));
        assert_eq!(find_in("tool", std::ffi::OsStr::new(".")), None);
        assert_eq!(find_in("other", &path), None);
    }
}
