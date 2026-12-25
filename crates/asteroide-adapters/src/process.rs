use asteroide_domain::security::{
    bounded_chars, is_allowlisted_check_tool, is_allowlisted_harness_basename, redact_secrets,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::traits::{AdapterError, AdapterResult, ProgressEvent};

pub const MAX_PROMPT_CHARS: usize = 120_000;

#[derive(Debug, Clone)]
pub struct ResolvedInvocation {
    pub executable: PathBuf,
    pub prefix_args: Vec<String>,
    pub command_label: String,
}

#[derive(Debug, Clone)]
pub struct CliRunOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

/// Resolve an allowlisted executable by name across PATH and known Windows/POSIX install locations.
pub fn resolve_executable(name: &str) -> Option<PathBuf> {
    let allowlist: &[&str] = match name {
        "claude" => &["claude.exe", "claude"],
        "codex" => &["codex.exe", "codex"],
        "gemini" => &["gemini.exe", "gemini", "gemini.cmd"],
        "agy" => &["agy.exe", "agy"],
        "opencode" => &["opencode.exe", "opencode", "opencode.cmd"],
        "cursor" => &["agent.exe", "agent", "cursor-agent.exe", "cursor-agent"],
        "copilot" => &["copilot.exe", "copilot", "copilot.cmd", "copilot.ps1"],
        "git" => &["git.exe", "git"],
        _ => return None,
    };

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for base in allowlist {
                let candidate = dir.join(base);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let local_app = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);

    let mut known = Vec::new();
    match name {
        "claude" => {
            if let Some(h) = &home {
                known.push(h.join(".local").join("bin").join("claude.exe"));
                known.push(h.join(".local").join("bin").join("claude"));
            }
        }
        "codex" => {
            if let Some(l) = &local_app {
                known.push(
                    l.join("Programs")
                        .join("OpenAI")
                        .join("Codex")
                        .join("bin")
                        .join("codex.exe"),
                );
            }
        }
        "gemini" => {
            if let Some(a) = &app_data {
                known.push(a.join("npm").join("gemini.exe"));
                known.push(a.join("npm").join("gemini.cmd"));
            }
            if let Some(l) = &local_app {
                known.push(l.join("Programs").join("Gemini CLI").join("gemini.exe"));
            }
        }
        "agy" => {
            if let Some(l) = &local_app {
                known.push(l.join("agy").join("bin").join("agy.exe"));
            }
            if let Some(h) = &home {
                known.push(h.join(".local").join("bin").join("agy"));
            }
        }
        "opencode" => {
            if let Some(l) = &local_app {
                known.push(l.join("Programs").join("opencode").join("opencode.exe"));
                known.push(l.join("opencode").join("bin").join("opencode.exe"));
            }
            if let Some(h) = &home {
                known.push(h.join(".opencode").join("bin").join("opencode.exe"));
                known.push(h.join(".local").join("bin").join("opencode.exe"));
                known.push(h.join(".local").join("bin").join("opencode"));
            }
        }
        "cursor" => {
            if let Some(l) = &local_app {
                known.push(l.join("Programs").join("cursor-agent").join("agent.exe"));
                known.push(l.join("cursor-agent").join("agent.cmd"));
            }
            if let Some(h) = &home {
                known.push(h.join(".local").join("bin").join("agent"));
                known.push(h.join(".local").join("bin").join("cursor-agent"));
            }
        }
        "copilot" => {
            if let Some(l) = &local_app {
                known.push(l.join("Programs").join("copilot").join("copilot.exe"));
                known.push(
                    l.join("Programs")
                        .join("GitHub Copilot CLI")
                        .join("copilot.exe"),
                );
            }
            if let Some(a) = &app_data {
                known.push(
                    a.join("npm")
                        .join("node_modules")
                        .join("@github")
                        .join("copilot")
                        .join("node_modules")
                        .join("@github")
                        .join("copilot-win32-x64")
                        .join("copilot.exe"),
                );
                known.push(a.join("npm").join("copilot.cmd"));
                known.push(a.join("npm").join("copilot.ps1"));
            }
        }
        _ => {}
    }

    known.into_iter().find(|p| p.is_file())
}

/// Resolve a harness binary honoring an optional configured path ONLY if its basename stays allowlisted.
pub fn resolve_harness_executable(harness: &str, configured: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_allowlisted_harness_basename(harness, raw) {
            return None;
        }
        let path = PathBuf::from(raw);
        if path.is_absolute() {
            return path.is_file().then_some(path);
        }
    }
    resolve_executable(harness)
}

/// Resolve a deterministic check tool (`cargo`, `pnpm`, `pytest`, etc.) with `shell: false`.
pub fn resolve_check_command(argv: &[String]) -> AdapterResult<(PathBuf, Vec<String>)> {
    let Some(tool) = argv.first() else {
        return Err(AdapterError::Security("empty check command".into()));
    };
    if !is_allowlisted_check_tool(tool) {
        return Err(AdapterError::Security(format!(
            "check tool '{}' is not allowlisted",
            tool
        )));
    }
    if argv.iter().any(|a| a.contains('\0')) {
        return Err(AdapterError::Security("check args contain NUL byte".into()));
    }
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        #[cfg(windows)]
        let candidates = [
            dir.join(format!("{}.exe", tool)),
            dir.join(format!("{}.cmd", tool)),
        ];
        #[cfg(not(windows))]
        let candidates = [dir.join(tool)];

        for candidate in candidates {
            if candidate.is_file() {
                return Ok((candidate, argv[1..].to_vec()));
            }
        }
    }
    Err(AdapterError::Unavailable(format!(
        "check tool '{}' not found on PATH",
        tool
    )))
}

/// Spawn an allowlisted CLI binary directly (`shell: false`, hidden console on Windows),
/// stream JSONL stdout lines through `on_line`, enforce output byte limits, timeout, and cancellation.
#[allow(clippy::too_many_arguments)]
pub async fn run_cli_process<F>(
    executable: &Path,
    args: &[String],
    cwd: &Path,
    timeout_ms: u64,
    max_output_bytes: usize,
    extra_env: &HashMap<String, String>,
    cancel: CancellationToken,
    mut on_line: F,
) -> AdapterResult<CliRunOutput>
where
    F: FnMut(&str) -> Vec<ProgressEvent>,
{
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if std::env::var_os("HOME").is_none() {
        if let Some(up) = std::env::var_os("USERPROFILE") {
            cmd.env("HOME", up);
        }
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        AdapterError::Process(format!("failed to spawn '{}': {}", executable.display(), e))
    })?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AdapterError::Process("missing stdout pipe".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| AdapterError::Process("missing stderr pipe".into()))?;

    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        bounded_chars(&redact_secrets(&String::from_utf8_lossy(&buf)), 32_000)
    });

    let mut reader = BufReader::new(stdout).lines();
    let mut collected = String::new();
    let deadline = if timeout_ms > 0 {
        Some(tokio::time::Instant::now() + Duration::from_millis(timeout_ms))
    } else {
        None
    };

    loop {
        let next_line = async {
            if let Some(dl) = deadline {
                tokio::time::timeout_at(dl, reader.next_line())
                    .await
                    .map_err(|_| AdapterError::Timeout(timeout_ms))?
                    .map_err(|e| AdapterError::Process(e.to_string()))
            } else {
                reader
                    .next_line()
                    .await
                    .map_err(|e| AdapterError::Process(e.to_string()))
            }
        };

        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                return Err(AdapterError::Interrupted);
            }
            line_res = next_line => {
                match line_res? {
                    Some(line) => {
                        let _ = on_line(&line);
                        if collected.len() + line.len() < max_output_bytes {
                            collected.push_str(&line);
                            collected.push('\n');
                        }
                    }
                    None => break,
                }
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| AdapterError::Process(e.to_string()))?;
    let stderr_text = stderr_task.await.unwrap_or_default();
    let exit_code = status.code().unwrap_or(-1);

    Ok(CliRunOutput {
        stdout: collected,
        stderr: stderr_text,
        exit_code,
    })
}

pub async fn run_catalog_command(
    executable: &Path,
    prefix_args: &[String],
    extra_args: &[&str],
) -> AdapterResult<String> {
    let mut all_args = prefix_args.to_vec();
    all_args.extend(extra_args.iter().map(|s| (*s).to_string()));
    let output = run_cli_process(
        executable,
        &all_args,
        &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        15_000,
        512 * 1024,
        &HashMap::new(),
        CancellationToken::new(),
        |_| Vec::new(),
    )
    .await?;
    Ok(output.stdout)
}
