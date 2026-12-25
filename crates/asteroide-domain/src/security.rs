use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

use crate::error::{DomainError, DomainResult};

static TOKEN_PATTERN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b",
    )
    .expect("valid token regex")
});

static BEARER_PATTERN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}").expect("valid bearer regex")
});

static KV_SECRET_PATTERN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r#"(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|cookie|private[_-]?key)\s*[:=]\s*(["']?)[^\s,;"']{6,}"#,
    )
    .expect("valid kv secret regex")
});

static PEM_PATTERN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
        .expect("valid pem regex")
});

static ARTIFACT_ID_PATTERN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"^(consensus\.json|implementation-plan\.md|audit\.json|summary\.md|task\.json|state\.json|memory\.json|context\.md|(proposals|reviews|stage-results)/[a-z0-9][a-z0-9.-]{0,119}\.(md|json))$",
    )
    .expect("valid artifact regex")
});

/// Redact tokens, keys, passwords, cookies, and private key blocks from arbitrary untrusted text.
pub fn redact_secrets(input: &str) -> String {
    let s1 = PEM_PATTERN.replace_all(input, "[REDACTED_PRIVATE_KEY]");
    let s2 = TOKEN_PATTERN.replace_all(&s1, "[REDACTED_TOKEN]");
    let s3 = BEARER_PATTERN.replace_all(&s2, "${1}[REDACTED]");
    let s4 = KV_SECRET_PATTERN.replace_all(&s3, "${1}=[REDACTED]");
    bounded_chars(&s4, 250_000)
}

/// Redact sensitive string values inside an arbitrary JSON structure while preserving numeric counters.
pub fn redact_json_value(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::String(s) => serde_json::Value::String(redact_secrets(&s)),
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.into_iter().map(redact_json_value).collect())
        }
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                let is_sensitive_key = lower.contains("token")
                    || lower.contains("api_key")
                    || lower.contains("apikey")
                    || lower.contains("api-key")
                    || lower.contains("password")
                    || lower.contains("secret")
                    || lower.contains("cookie")
                    || lower.contains("credential");
                let cleaned =
                    if is_sensitive_key && !v.is_number() && !v.is_boolean() && !v.is_null() {
                        serde_json::Value::String("[REDACTED]".into())
                    } else {
                        redact_json_value(v)
                    };
                out.insert(k, cleaned);
            }
            serde_json::Value::Object(out)
        }
        other => other,
    }
}

/// Bound a string cleanly to `max_chars` (UTF-8 safe) including truncation marker.
pub fn bounded_chars(text: &str, max_chars: usize) -> String {
    const NOTE: &str = "\n[output truncated]";
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let note_len = NOTE.chars().count();
    if max_chars <= note_len {
        return text.chars().take(max_chars).collect();
    }
    let mut out: String = text.chars().take(max_chars - note_len).collect();
    out.push_str(NOTE);
    out
}

/// Validate an artifact identifier against the strict allowlist.
pub fn validate_artifact_id(artifact_id: &str) -> DomainResult<()> {
    if artifact_id.len() <= 140 && ARTIFACT_ID_PATTERN.is_match(artifact_id) {
        Ok(())
    } else {
        Err(DomainError::Security(format!(
            "artifact id '{}' is not in allowlist",
            artifact_id
        )))
    }
}

/// Reject NUL bytes, path traversal (`..`), and symlink escapes outside `root`.
pub fn contain_path(root: &Path, relative_or_abs: &Path) -> DomainResult<PathBuf> {
    let raw = relative_or_abs.to_string_lossy();
    if raw.contains('\0') {
        return Err(DomainError::Security("path contains NUL byte".into()));
    }

    let canonical_root = std::fs::canonicalize(root).map_err(|e| {
        DomainError::Security(format!(
            "failed to canonicalize root '{}': {}",
            root.display(),
            e
        ))
    })?;

    let candidate = if relative_or_abs.is_absolute() {
        relative_or_abs.to_path_buf()
    } else {
        for comp in relative_or_abs.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(DomainError::Security(
                    "path traversal ('..') is forbidden".into(),
                ));
            }
        }
        canonical_root.join(relative_or_abs)
    };

    // Walk up until an existing ancestor can be canonicalized (supports not-yet-created target files).
    let mut probe = candidate.as_path();
    let mut suffix = Vec::new();
    while !probe.exists() {
        let name = probe.file_name().ok_or_else(|| {
            DomainError::Security("path has no existing ancestor within root".into())
        })?;
        suffix.push(name.to_os_string());
        probe = probe
            .parent()
            .ok_or_else(|| DomainError::Security("path escaped filesystem root".into()))?;
    }

    let mut resolved = std::fs::canonicalize(probe).map_err(|e| {
        DomainError::Security(format!("failed to canonicalize path ancestor: {}", e))
    })?;
    for part in suffix.into_iter().rev() {
        resolved.push(part);
    }

    if !resolved.starts_with(&canonical_root) {
        return Err(DomainError::Security(format!(
            "path '{}' escapes root '{}'",
            resolved.display(),
            canonical_root.display()
        )));
    }
    Ok(resolved)
}

/// Allowlisted harness executable basenames (case-insensitive, stripped of Windows extensions).
pub fn is_allowlisted_harness_basename(harness: &str, candidate: &str) -> bool {
    if candidate.contains('\0') {
        return false;
    }
    let file_name = Path::new(candidate)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stem = file_name
        .trim_end_matches(".exe")
        .trim_end_matches(".cmd")
        .trim_end_matches(".bat")
        .trim_end_matches(".ps1");

    match harness {
        "claude" => stem == "claude",
        "codex" => stem == "codex",
        "gemini" => stem == "gemini" || stem == "agy",
        "agy" => stem == "agy",
        "opencode" => stem == "opencode",
        "cursor" => stem == "agent" || stem == "cursor-agent",
        "copilot" => stem == "copilot",
        "git" => stem == "git",
        _ => false,
    }
}

pub const CHECK_EXECUTABLES: [&str; 17] = [
    "node", "npm", "pnpm", "yarn", "bun", "deno", "python", "python3", "py", "pytest", "uv",
    "cargo", "go", "dotnet", "make", "mvn", "gradle",
];

pub fn is_allowlisted_check_tool(name: &str) -> bool {
    CHECK_EXECUTABLES.contains(&name)
}

/// Check whether a path looks like a credential or secret file that Radar collectors MUST NEVER open.
pub fn is_denied_credential_path(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let denied_names = [
        "auth.json",
        "credentials.json",
        ".credentials.json",
        "oauth_creds.json",
        "cookies",
        "cookies.sqlite",
        "keychain",
        ".netrc",
        ".env",
    ];
    if denied_names.contains(&file_name.as_str()) {
        return true;
    }

    let denied_fragments = [
        ".sandbox-secrets",
        "oauth",
        "credential",
        "secret",
        "token.json",
        "tokens.json",
        "keychain",
        "private_key",
        "id_rsa",
        "id_ed25519",
    ];
    denied_fragments.iter().any(|frag| lower.contains(frag))
}

/// Append-only SHA-256 hash-linked audit record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub timestamp: String,
    pub task_id: String,
    pub event: String,
    pub detail: serde_json::Value,
    pub prev_hash: String,
    pub hash: String,
}

impl AuditEntry {
    pub const GENESIS_HASH: &'static str =
        "0000000000000000000000000000000000000000000000000000000000000000";

    pub fn new(
        timestamp: String,
        task_id: String,
        event: String,
        detail: serde_json::Value,
        prev_hash: String,
    ) -> Self {
        let clean_detail = redact_json_value(detail);
        let hash = compute_audit_hash(&timestamp, &task_id, &event, &clean_detail, &prev_hash);
        Self {
            timestamp,
            task_id,
            event,
            detail: clean_detail,
            prev_hash,
            hash,
        }
    }

    pub fn verify_link(&self, expected_prev_hash: &str) -> bool {
        if self.prev_hash != expected_prev_hash {
            return false;
        }
        let recomputed = compute_audit_hash(
            &self.timestamp,
            &self.task_id,
            &self.event,
            &self.detail,
            &self.prev_hash,
        );
        self.hash == recomputed
    }
}

pub fn compute_audit_hash(
    timestamp: &str,
    task_id: &str,
    event: &str,
    detail: &serde_json::Value,
    prev_hash: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prev_hash.as_bytes());
    hasher.update(b"|");
    hasher.update(timestamp.as_bytes());
    hasher.update(b"|");
    hasher.update(task_id.as_bytes());
    hasher.update(b"|");
    hasher.update(event.as_bytes());
    hasher.update(b"|");
    let detail_json = serde_json::to_string(detail).unwrap_or_default();
    hasher.update(detail_json.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn verify_audit_chain(entries: &[AuditEntry]) -> bool {
    let mut prev = AuditEntry::GENESIS_HASH;
    for entry in entries {
        if !entry.verify_link(prev) {
            return false;
        }
        prev = &entry.hash;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_bearer_kv_and_pem() {
        let raw = "Authorization: Bearer supersecretvalue123456 api_key=sk-proj-abcdef1234567890 password=myStrongPassword9";
        let redacted = redact_secrets(raw);
        assert!(!redacted.contains("supersecretvalue123456"));
        assert!(!redacted.contains("sk-proj-abcdef1234567890"));
        assert!(!redacted.contains("myStrongPassword9"));
        assert!(redacted.contains("[REDACTED]"));
    }

    #[test]
    fn blocks_credential_paths_and_allows_jsonl_traces() {
        assert!(is_denied_credential_path(Path::new(
            r"C:\Users\Angelo\.local\share\opencode\auth.json"
        )));
        assert!(is_denied_credential_path(Path::new(
            r"C:\Users\Angelo\.codex\.sandbox-secrets\key"
        )));
        assert!(is_denied_credential_path(Path::new(
            r"C:\Users\Angelo\.gemini\oauth_creds.json"
        )));
        assert!(!is_denied_credential_path(Path::new(
            r"C:\Users\Angelo\.claude\projects\demo\session.jsonl"
        )));
    }

    #[test]
    fn audit_chain_detects_tampering() {
        let e1 = AuditEntry::new(
            "2026-12-25T00:00:00Z".into(),
            "t1".into(),
            "task.created".into(),
            serde_json::json!({"ok": true}),
            AuditEntry::GENESIS_HASH.into(),
        );
        let e2 = AuditEntry::new(
            "2026-12-25T00:01:00Z".into(),
            "t1".into(),
            "stage.started".into(),
            serde_json::json!({"stage": "planning"}),
            e1.hash.clone(),
        );
        assert!(verify_audit_chain(&[e1.clone(), e2.clone()]));
        let mut tampered = e2;
        tampered.event = "stage.tampered".into();
        assert!(!verify_audit_chain(&[e1, tampered]));
    }

    #[test]
    fn contain_path_rejects_traversal() {
        let dir = std::env::temp_dir();
        let err = contain_path(&dir, Path::new("../outside.txt")).unwrap_err();
        assert!(err.to_string().contains("traversal"));
    }

    #[test]
    fn harness_allowlist_blocks_arbitrary_binaries() {
        assert!(is_allowlisted_harness_basename(
            "claude",
            r"C:\bin\claude.exe"
        ));
        assert!(is_allowlisted_harness_basename(
            "cursor",
            "cursor-agent.cmd"
        ));
        assert!(!is_allowlisted_harness_basename("claude", "powershell.exe"));
        assert!(!is_allowlisted_harness_basename("codex", "cmd.exe"));
    }
}
