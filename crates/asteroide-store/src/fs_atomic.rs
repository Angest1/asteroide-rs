use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use uuid::Uuid;

use crate::error::StoreResult;

/// Atomically write bytes to `path` via a sibling temporary file, flush + sync, then rename.
/// On Windows, replaces an existing target cleanly even when rename semantics differ from POSIX.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> StoreResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp_path = path.with_file_name(format!(".{}.{}.tmp", file_name, Uuid::new_v4()));

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);

    // On Windows `fs::rename` fails if destination exists; handle replace atomically with fallback.
    if let Err(err) = fs::rename(&tmp_path, path) {
        if path.exists() {
            let backup = path.with_file_name(format!(".{}.{}.bak", file_name, Uuid::new_v4()));
            let _ = fs::rename(path, &backup);
            match fs::rename(&tmp_path, path) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                }
                Err(rename_err) => {
                    let _ = fs::rename(&backup, path);
                    let _ = fs::remove_file(&tmp_path);
                    return Err(rename_err.into());
                }
            }
        } else {
            let _ = fs::remove_file(&tmp_path);
            return Err(err.into());
        }
    }
    Ok(())
}

pub fn write_json_atomic<T: serde::Serialize>(path: &Path, value: &T) -> StoreResult<()> {
    let bytes = serde_json::to_vec_pretty(value)?;
    write_atomic(path, &bytes)
}

pub fn read_json_bounded<T: serde::de::DeserializeOwned>(
    path: &Path,
    max_bytes: u64,
) -> StoreResult<T> {
    let meta = fs::metadata(path)?;
    if meta.len() > max_bytes {
        return Err(StoreError::Corrupt(format!(
            "file '{}' exceeds {} bytes",
            path.display(),
            max_bytes
        )));
    }
    let bytes = fs::read(path)?;
    let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    Ok(serde_json::from_slice(slice)?)
}

use crate::error::StoreError;
