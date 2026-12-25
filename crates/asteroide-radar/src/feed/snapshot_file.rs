//! JSON files that are rewritten or replaced whole: no offsets, only "did it change?".

use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Default)]
pub struct JsonFiles {
    seen: HashMap<PathBuf, (u64, Option<SystemTime>)>,
}

impl JsonFiles {
    /// The parsed file, only when it changed since the last good read. A file caught in the
    /// middle of a rewrite does not parse, so it is tried again on the next visit.
    pub fn read_changed(&mut self, path: &Path) -> Option<Value> {
        let meta = fs::metadata(path).ok()?;
        let stamp = (meta.len(), meta.modified().ok());
        if self.seen.get(path) == Some(&stamp) || meta.len() > MAX_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        File::open(path)
            .ok()?
            .take(MAX_BYTES)
            .read_to_end(&mut bytes)
            .ok()?;
        let body = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
        let value = serde_json::from_slice(body).ok()?;
        self.seen.insert(path.to_path_buf(), stamp);
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_again_only_after_a_change_and_retries_a_half_written_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut files = JsonFiles::default();
        assert!(files.read_changed(&path).is_none());

        fs::write(&path, "{\"messages\":[1").unwrap();
        assert!(files.read_changed(&path).is_none());
        fs::write(&path, "{\"messages\":[1]}").unwrap();
        assert_eq!(files.read_changed(&path).unwrap()["messages"][0], 1);
        assert!(files.read_changed(&path).is_none());

        // Atomic replacement by a shorter file.
        let next = dir.path().join("next");
        fs::write(&next, "{\"messages\":[]}").unwrap();
        fs::rename(&next, &path).unwrap();
        assert!(files.read_changed(&path).unwrap()["messages"]
            .as_array()
            .unwrap()
            .is_empty());
    }
}
