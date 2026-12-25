use asteroide_domain::security::{verify_audit_chain, AuditEntry};
use chrono::Utc;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::error::StoreResult;

/// Append-only SHA-256 hash-linked audit log (`audit.jsonl`).
pub struct AuditStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl AuditStore {
    pub fn new(task_dir: &Path) -> Self {
        Self {
            path: task_dir.join("audit.jsonl"),
            lock: Mutex::new(()),
        }
    }

    pub fn append(
        &self,
        task_id: &str,
        event: &str,
        detail: serde_json::Value,
    ) -> StoreResult<AuditEntry> {
        let _guard = self.lock.lock().expect("audit lock poisoned");
        let prev_hash = self.last_hash_locked()?;
        let entry = AuditEntry::new(
            Utc::now().to_rfc3339(),
            task_id.to_string(),
            event.to_string(),
            detail,
            prev_hash,
        );
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut line = serde_json::to_string(&entry)?;
        line.push('\n');
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        file.write_all(line.as_bytes())?;
        file.sync_all()?;
        Ok(entry)
    }

    pub fn read_all(&self) -> StoreResult<Vec<AuditEntry>> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&self.path)?;
        let mut entries = Vec::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            entries.push(serde_json::from_str(trimmed)?);
        }
        Ok(entries)
    }

    pub fn verify(&self) -> StoreResult<bool> {
        let entries = self.read_all()?;
        Ok(verify_audit_chain(&entries))
    }

    fn last_hash_locked(&self) -> StoreResult<String> {
        let entries = self.read_all()?;
        Ok(entries
            .last()
            .map(|e| e.hash.clone())
            .unwrap_or_else(|| AuditEntry::GENESIS_HASH.to_string()))
    }
}
