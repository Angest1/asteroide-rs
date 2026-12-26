//! Canonical Windows + WSL2 path normalization for project, worktree, and file collision identity.
//!
//! Unifies equivalent representations:
//! - `E:\Proyectos\App\src\main.rs` -> `e:/proyectos/app/src/main.rs`
//! - `\\?\E:\Proyectos\App\src\main.rs` -> `e:/proyectos/app/src/main.rs`
//! - `file:///e%3A/Proyectos/App/src/main.rs` -> `e:/proyectos/app/src/main.rs`
//! - `/mnt/e/Proyectos/App/src/main.rs` -> `e:/proyectos/app/src/main.rs`
//! - `\\wsl$\Ubuntu\home\u\app` / `\\wsl.localhost\Ubuntu\home\u\app` -> `wsl://ubuntu/home/u/app`

/// Produce a stable canonical key for comparing paths across Windows and WSL2.
pub fn canonical_path_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let decoded = decode_file_uri(trimmed);
    let slashes = decoded.replace('\\', "/");

    // Strip Windows extended-length prefixes (`//?/UNC/...` or `//?/`).
    let stripped = if let Some(unc) = slashes
        .strip_prefix("//?/UNC/")
        .or_else(|| slashes.strip_prefix("//?/unc/"))
    {
        format!("//{unc}")
    } else {
        slashes.strip_prefix("//?/").unwrap_or(&slashes).to_string()
    };

    // Normalize WSL UNC roots (`//wsl$/Distro/...` or `//wsl.localhost/Distro/...`).
    let lower_head = stripped.to_ascii_lowercase();
    if let Some(rest) = lower_head
        .strip_prefix("//wsl$/")
        .or_else(|| lower_head.strip_prefix("//wsl.localhost/"))
    {
        let tail = &stripped[stripped.len() - rest.len()..];
        return normalize_wsl_unc(tail);
    }

    // Normalize WSL2 mounted Windows drives (`/mnt/c/...` -> `c:/...`).
    if let Some(mounted) = normalize_wsl_mnt(&stripped) {
        return collapse_segments(&mounted).to_ascii_lowercase();
    }

    // Normalize `/e:/...` (from `file:///e:/...`) to `e:/...`.
    let cleaned = strip_leading_slash_before_drive(&stripped);
    collapse_segments(cleaned).to_ascii_lowercase()
}

/// Normalize a path relative to a project or worktree root when possible, returning canonical key.
pub fn canonical_file_in_root(raw_path: &str, root: &str) -> String {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let norm = canonical_path_key(trimmed);
    let is_abs = is_canonical_absolute(&norm);
    if is_abs || root.trim().is_empty() {
        norm
    } else {
        let base = canonical_path_key(root);
        if base.is_empty() {
            norm
        } else {
            collapse_segments(&format!("{base}/{norm}")).to_ascii_lowercase()
        }
    }
}

/// Whether `candidate` refers to the same directory or a subdirectory inside `root`.
pub fn is_same_or_inside(candidate: &str, root: &str) -> bool {
    let c = canonical_path_key(candidate);
    let r = canonical_path_key(root);
    if c.is_empty() || r.is_empty() {
        return false;
    }
    c == r || c.strip_prefix(&r).is_some_and(|rest| rest.starts_with('/'))
}

/// Extract a concise human-readable basename from any Windows/WSL2 path.
pub fn display_basename(raw: &str) -> String {
    let clean = raw.trim().trim_end_matches(['/', '\\']);
    if clean.is_empty() {
        return String::new();
    }
    clean
        .rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or(clean)
        .to_string()
}

fn decode_file_uri(raw: &str) -> String {
    let without_scheme = if let Some(rest) = raw
        .strip_prefix("file:///")
        .or_else(|| raw.strip_prefix("FILE:///"))
    {
        rest
    } else if let Some(rest) = raw
        .strip_prefix("file://localhost/")
        .or_else(|| raw.strip_prefix("FILE://localhost/"))
    {
        rest
    } else {
        raw
    };
    percent_decode_basic(without_scheme)
}

fn percent_decode_basic(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn normalize_wsl_mnt(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/mnt/")?;
    let (drive, tail) = match rest.split_once('/') {
        Some((d, t)) => (d, t),
        None => (rest, ""),
    };
    if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() {
        if tail.is_empty() {
            Some(format!("{drive}:"))
        } else {
            Some(format!("{drive}:/{tail}"))
        }
    } else {
        None
    }
}

fn normalize_wsl_unc(tail: &str) -> String {
    let trimmed = tail.trim_start_matches('/');
    let (distro, rest) = match trimmed.split_once('/') {
        Some((d, r)) => (d, r),
        None => (trimmed, ""),
    };
    // If the WSL UNC path points back into `/mnt/<drive>/...`, unify with Windows drive path!
    let unix_part = if rest.is_empty() {
        String::new()
    } else {
        format!("/{rest}")
    };
    if let Some(win) = normalize_wsl_mnt(&unix_part) {
        return collapse_segments(&win).to_ascii_lowercase();
    }
    let norm_rest = collapse_segments(rest);
    if norm_rest.is_empty() {
        format!("wsl://{}", distro.to_ascii_lowercase())
    } else {
        format!(
            "wsl://{}/{}",
            distro.to_ascii_lowercase(),
            norm_rest.to_ascii_lowercase()
        )
    }
}

fn strip_leading_slash_before_drive(path: &str) -> &str {
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        &path[1..]
    } else {
        path
    }
}

fn is_canonical_absolute(norm: &str) -> bool {
    let b = norm.as_bytes();
    norm.starts_with('/')
        || norm.starts_with("wsl://")
        || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
}

fn collapse_segments(path: &str) -> String {
    let leading_slash = path.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(last) = stack.last() {
                    let is_drive = last.len() == 2 && last.as_bytes()[1] == b':';
                    if !is_drive && *last != ".." {
                        stack.pop();
                        continue;
                    }
                }
                if !leading_slash {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }
    let joined = stack.join("/");
    if leading_slash {
        format!("/{joined}")
    } else {
        joined
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unifies_windows_wsl2_file_uri_and_extended_paths() {
        let variants = [
            r"E:\Proyectos\asteroide-rs\src\main.rs",
            "e:/proyectos/asteroide-rs/src/main.rs",
            r"\\?\E:\Proyectos\asteroide-rs\src\main.rs",
            "file:///e%3A/Proyectos/asteroide-rs/src/main.rs",
            "/mnt/e/Proyectos/asteroide-rs/src/main.rs",
            r"\\wsl$\Ubuntu\mnt\e\Proyectos\asteroide-rs\src\main.rs",
            r"E:\Proyectos\asteroide-rs\crates\..\src\.\main.rs",
        ];
        for raw in variants {
            assert_eq!(
                canonical_path_key(raw),
                "e:/proyectos/asteroide-rs/src/main.rs",
                "failed for {raw}"
            );
        }
    }

    #[test]
    fn unifies_wsl_unc_distributions() {
        assert_eq!(
            canonical_path_key(r"\\wsl$\Ubuntu-24.04\home\dev\repo\a.rs"),
            canonical_path_key(r"\\wsl.localhost\Ubuntu-24.04\home\dev\repo\a.rs")
        );
        assert_eq!(
            canonical_path_key(r"\\wsl$\Ubuntu\home\dev\repo\"),
            "wsl://ubuntu/home/dev/repo"
        );
    }

    #[test]
    fn resolves_relative_file_inside_windows_and_wsl_roots_identically() {
        let win = canonical_file_in_root(r"src\lib.rs", r"E:\Proyectos\App");
        let wsl = canonical_file_in_root("src/lib.rs", "/mnt/e/Proyectos/App");
        assert_eq!(win, "e:/proyectos/app/src/lib.rs");
        assert_eq!(win, wsl);
    }
}
