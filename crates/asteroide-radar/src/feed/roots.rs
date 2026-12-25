//! Where to look: the home of this computer and the homes of the running WSL distributions.

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Home {
    pub path: PathBuf,
    /// `%APPDATA%` or `~/.config`: only the editors installed here use it.
    pub app_config: Option<PathBuf>,
    /// Name of the WSL distribution. Its folders are only polled.
    pub wsl: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct FeedRoots {
    pub homes: Vec<Home>,
    /// Folder that holds `.orchestrator`.
    pub app_root: Option<PathBuf>,
    pub look_for_wsl: bool,
}

impl FeedRoots {
    pub fn detect(app_root: &Path) -> Self {
        let home = dirs::home_dir().map(|path| Home {
            wsl: None,
            app_config: dirs::config_dir(),
            path,
        });
        // A home that is already a network path is treated like WSL: no notifications.
        let homes = home
            .map(|mut h| {
                if is_remote(&h.path) {
                    h.wsl = Some("red".into());
                }
                h
            })
            .into_iter()
            .collect();
        Self {
            homes,
            app_root: Some(app_root.to_path_buf()),
            look_for_wsl: cfg!(windows),
        }
    }
}

/// UNC paths (`\\wsl.localhost\…`, `\\server\…`) give no reliable change notifications.
pub fn is_remote(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    raw.starts_with("\\\\") && !raw.starts_with("\\\\?\\") && !raw.starts_with("\\\\.\\")
}

/// Homes of the distributions that are running. Reading the folder of a stopped one would start
/// it, so they are not touched.
pub fn wsl_homes() -> Vec<Home> {
    running_distros()
        .into_iter()
        .flat_map(|distro| {
            let root = PathBuf::from(format!("\\\\wsl.localhost\\{distro}"));
            let users = std::fs::read_dir(root.join("home"))
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path());
            let mut homes: Vec<PathBuf> = users.collect();
            homes.push(root.join("root"));
            homes
                .into_iter()
                .filter(|p| p.is_dir())
                .map(move |path| Home {
                    path,
                    app_config: None,
                    wsl: Some(distro.clone()),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(windows)]
fn running_distros() -> Vec<String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Some(system) = std::env::var_os("SystemRoot") else {
        return Vec::new();
    };
    let exe = PathBuf::from(system).join("System32").join("wsl.exe");
    if !exe.is_file() {
        return Vec::new();
    }
    let child = Command::new(exe)
        .args(["--list", "--running", "--quiet"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    let Ok(mut child) = child else {
        return Vec::new();
    };
    let limit = Instant::now() + Duration::from_secs(5);
    while Instant::now() < limit {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut raw = Vec::new();
                if let Some(mut out) = child.stdout.take().filter(|_| status.success()) {
                    let _ = out.read_to_end(&mut raw);
                }
                return parse_distros(&raw);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Vec::new()
}

#[cfg(not(windows))]
fn running_distros() -> Vec<String> {
    Vec::new()
}

/// `wsl.exe` writes UTF-16, or UTF-8 when `WSL_UTF8` is set. Docker's own ones hold no projects.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_distros(raw: &[u8]) -> Vec<String> {
    let text = if raw.contains(&0) {
        let units: Vec<u16> = raw
            .as_chunks()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(raw).into_owned()
    };
    text.lines()
        .map(|l| l.trim().trim_start_matches('\u{feff}'))
        .filter(|l| !l.is_empty() && !l.starts_with("docker-desktop"))
        // The name becomes part of a path.
        .filter(|l| !l.contains(['\\', '/', ' ']) && *l != "..")
        .map(ToString::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_distribution_names_in_both_encodings() {
        let text = "Ubuntu-24.04\r\ndocker-desktop\r\nDebian\r\n";
        let wide: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(parse_distros(&wide), ["Ubuntu-24.04", "Debian"]);
        assert_eq!(parse_distros(text.as_bytes()), ["Ubuntu-24.04", "Debian"]);
        // The message shown when none is running is not a name.
        assert!(parse_distros("There are no running distributions.".as_bytes()).is_empty());
        assert!(parse_distros(b"..\\x\n..\n").is_empty());
    }

    #[test]
    fn network_paths_are_remote() {
        assert!(is_remote(Path::new("\\\\wsl.localhost\\Ubuntu\\home\\u")));
        assert!(!is_remote(Path::new("C:\\Users\\u")));
        assert!(!is_remote(Path::new("\\\\?\\C:\\Users\\u")));
    }
}
