//! Folder of a project from the name that Claude Code and Cursor give to its history.
//!
//! Both write every character that is not a letter or a digit as `-`, so `E:\Mis webs\mi-app` is
//! `E--Mis-webs-mi-app`. Only the folders on disk tell which `-` was a separator.

use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static KNOWN: Lazy<Mutex<HashMap<String, String>>> = Lazy::new(Mutex::default);

/// `E--Proyectos-mi-app` gives `E:\Proyectos\mi-app`. A name without a drive is returned as it is.
pub fn decode_project_dir_hint(name: &str) -> String {
    if let Some(path) = KNOWN.lock().ok().and_then(|k| k.get(name).cloned()) {
        return path;
    }
    let Some((drive, rest)) = split_drive(name) else {
        return name.to_string();
    };
    let root = PathBuf::from(format!("{}:\\", drive.to_ascii_uppercase()));
    let path = closest(&root, rest).0.to_string_lossy().into_owned();
    if let Ok(mut known) = KNOWN.lock() {
        known.insert(name.to_string(), path.clone());
    }
    path
}

/// Right folder of a path that an older version split at every `-`. `None` when there is none.
pub fn repair_split_path(path: &str) -> Option<String> {
    if path.get(1..3) != Some(":\\") || Path::new(path).is_dir() {
        return None;
    }
    let root = PathBuf::from(&path[..3]);
    let (found, whole) = closest(&root, &path[3..]);
    whole.then(|| found.to_string_lossy().into_owned())
}

fn split_drive(name: &str) -> Option<(char, &str)> {
    let drive = name.chars().next().filter(char::is_ascii_alphabetic)?;
    let rest = name[1..].strip_prefix('-')?;
    (!slug(rest).is_empty()).then_some((drive, rest))
}

/// The name as the tools write it, with one `-` for each run.
fn slug(name: &str) -> String {
    name.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase()
}

/// Folder under `root` whose path is written as `name`, and whether all of it exists. What does
/// not exist any more stays as one folder: a `-` alone never separates.
fn closest(root: &Path, name: &str) -> (PathBuf, bool) {
    let mut best = (root.to_path_buf(), slug(name));
    if let Some(found) = walk(root, &slug(name), &mut best) {
        return (found, true);
    }
    let (dir, rest) = best;
    // The end of the name as it came, with its capitals.
    let tail = name.len().checked_sub(rest.len());
    let tail = tail.and_then(|at| name.get(at..));
    let shown = tail.filter(|t| slug(t) == rest).unwrap_or(&rest);
    (dir.join(shown), false)
}

fn walk(dir: &Path, rest: &str, best: &mut (PathBuf, String)) -> Option<PathBuf> {
    if rest.is_empty() {
        return Some(dir.to_path_buf());
    }
    if rest.len() < best.1.len() {
        *best = (dir.to_path_buf(), rest.to_string());
    }
    let mut next: Vec<(usize, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let part = slug(entry.file_name().to_str()?);
            let after = rest.strip_prefix(part.as_str())?;
            let fits = !part.is_empty() && (after.is_empty() || after.starts_with('-'));
            (fits && entry.path().is_dir()).then(|| (part.len(), entry.path()))
        })
        .collect();
    // The longest name first: `mi-app` before `mi`.
    next.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    next.into_iter()
        .find_map(|(len, path)| walk(&path, rest[len..].trim_start_matches('-'), best))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dash_only_separates_where_a_folder_exists() {
        let root = tempfile::tempdir().unwrap();
        let make = |p: &str| {
            let path = root.path().join(p);
            std::fs::create_dir_all(&path).unwrap();
            path
        };
        let app = make("Proyectos/asteroide-rs");
        let client = make("Proyectos Clients/ley21719-auditor");
        let tree = make("Proyectos/asteroide-rs/.claude/worktrees/x-1");
        // A shorter folder that leads nowhere does not win.
        make("Proyectos/asteroide");
        let at = |name: &str| closest(root.path(), name);
        assert_eq!(at("Proyectos-asteroide-rs"), (app, true));
        assert_eq!(at("Proyectos-Clients-ley21719-auditor"), (client, true));
        assert_eq!(
            at("Proyectos-asteroide-rs--claude-worktrees-x-1"),
            (tree, true)
        );
        assert_eq!(
            at("Proyectos-Borrado-rs"),
            (root.path().join("Proyectos").join("Borrado-rs"), false)
        );
    }

    #[test]
    fn a_name_without_a_drive_is_kept() {
        for name in ["empty-window", "1788339656914", "-home-u-app", "e-", "ñ-a"] {
            assert_eq!(decode_project_dir_hint(name), name);
        }
    }

    #[test]
    fn a_path_split_by_an_older_version_is_repaired() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("mi-app");
        std::fs::create_dir(&app).unwrap();
        let split = root.path().join("mi").join("app");
        assert_eq!(
            repair_split_path(&split.to_string_lossy()).map(|p| p.to_lowercase()),
            Some(app.to_string_lossy().to_lowercase())
        );
        assert_eq!(repair_split_path(&app.to_string_lossy()), None);
        assert_eq!(repair_split_path("Codex Workspace"), None);
    }
}
