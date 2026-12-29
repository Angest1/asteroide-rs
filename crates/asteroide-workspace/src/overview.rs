//! What a project says about itself at a glance: its roadmap file.

use asteroide_domain::security::{contain_path, redact_secrets};
use serde::{Deserialize, Serialize};
use std::path::Path;

const ROADMAP: &str = "docs/roadmap.json";
const MAX_ROADMAP_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Roadmap {
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub phases: Vec<Phase>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Phase {
    pub name: String,
    /// `done`, `review`, `running` or `open`.
    #[serde(default)]
    pub state: String,
    /// Expected hours, `[least, most]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hours: Option<(f64, f64)>,
    #[serde(default)]
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Step {
    pub name: String,
    #[serde(default)]
    pub done: bool,
}

fn line(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    redact_secrets(&flat).chars().take(200).collect()
}

/// `docs/roadmap.json` of a project. `Ok(None)` when it has none; `Err` when it cannot be read.
pub fn read_roadmap(root: &Path) -> Result<Option<Roadmap>, &'static str> {
    if !root.join(ROADMAP).is_file() {
        return Ok(None);
    }
    let path = contain_path(root, Path::new(ROADMAP)).map_err(|_| "outside")?;
    if std::fs::metadata(&path).map_err(|_| "unreadable")?.len() > MAX_ROADMAP_BYTES {
        return Err("too_large");
    }
    let raw = std::fs::read(&path).map_err(|_| "unreadable")?;
    let raw = raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw);
    let mut map: Roadmap = serde_json::from_slice(raw).map_err(|_| "invalid")?;
    map.goal = line(&map.goal);
    map.phases.truncate(40);
    for phase in &mut map.phases {
        phase.name = line(&phase.name);
        if !matches!(phase.state.as_str(), "done" | "review" | "running") {
            phase.state = "open".into();
        }
        phase.hours = phase
            .hours
            .filter(|(a, b)| a.is_finite() && b.is_finite() && *a >= 0.0 && a <= b);
        phase.steps.truncate(60);
        for step in &mut phase.steps {
            step.name = line(&step.name);
        }
    }
    Ok(Some(map))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn reads_a_roadmap_and_cleans_it() {
        let dir = tempdir().unwrap();
        assert_eq!(read_roadmap(dir.path()), Ok(None));
        fs::create_dir_all(dir.path().join("docs")).unwrap();
        let write = |text: &str| fs::write(dir.path().join(ROADMAP), text).unwrap();
        write("\u{feff}{\"goal\":\"Ship\\nit\",\"extra\":1,\"phases\":[
            {\"name\":\"One\",\"state\":\"done\",\"hours\":[1,2],\"steps\":[{\"name\":\"a\",\"done\":true}]},
            {\"name\":\"Two\",\"state\":\"whatever\",\"hours\":[5,2]}]}");
        let map = read_roadmap(dir.path()).unwrap().unwrap();
        assert_eq!(map.goal, "Ship it");
        assert_eq!(
            (map.phases[0].state.as_str(), map.phases[0].hours),
            ("done", Some((1.0, 2.0)))
        );
        assert_eq!(
            (map.phases[1].state.as_str(), map.phases[1].hours),
            ("open", None)
        );
        write("{\"phases\":3}");
        assert_eq!(read_roadmap(dir.path()), Err("invalid"));
        write(&" ".repeat(MAX_ROADMAP_BYTES as usize + 1));
        assert_eq!(read_roadmap(dir.path()), Err("too_large"));
    }
}
