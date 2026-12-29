use asteroide_domain::security::contain_path;
use asteroide_domain::DomainError;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

use crate::error::WorkspaceResult;

const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
const MAX_MEDIA_BYTES: u64 = 50 * 1024 * 1024;

/// Blocks harness credential stores, secret files, and private keys from read-only inspection.
pub fn is_sensitive_path(path: &Path) -> bool {
    let lower = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    for segment in lower.split('/') {
        if segment.is_empty() {
            continue;
        }
        if matches!(
            segment,
            ".env"
                | ".ssh"
                | ".gnupg"
                | ".sandbox-secrets"
                | "auth.json"
                | "credentials.json"
                | "id_rsa"
                | "id_ed25519"
                | "id_ecdsa"
        ) || segment.starts_with(".env.")
            || segment.contains("cred")
            || segment.contains("token")
            || segment.contains("oauth")
            || segment.contains("secret")
            || segment.ends_with(".pem")
            || segment.ends_with(".key")
            || segment.ends_with(".p12")
            || segment.ends_with(".pfx")
        {
            return true;
        }
    }
    false
}

/// Strict MIME allowlist for safe read-only multimedia preview (images, video, audio).
pub fn media_mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        "mp4" | "m4v" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "ogv" => Some("video/ogg"),
        "mov" => Some("video/quicktime"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "opus" => Some("audio/opus"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub path: String,
    pub entries: Vec<TreeEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub size: u64,
    pub binary: bool,
}

/// Strictly read-only filesystem inspection contained within a configured workspace root.
pub struct WorkspaceFiles;

impl WorkspaceFiles {
    pub fn list_directory(root: &Path, relative: &str) -> WorkspaceResult<DirectoryListing> {
        let target = if relative.trim().is_empty() {
            contain_path(root, Path::new("."))?
        } else {
            contain_path(root, Path::new(relative))?
        };
        let canonical_root = fs::canonicalize(root)?;
        let mut entries = Vec::new();
        for item in fs::read_dir(&target)? {
            let item = item?;
            let name = item.file_name().to_string_lossy().to_string();
            if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                continue;
            }
            let meta = item.metadata()?;
            let rel = item
                .path()
                .strip_prefix(&canonical_root)
                .unwrap_or(&item.path())
                .to_string_lossy()
                .replace('\\', "/");
            entries.push(TreeEntry {
                name,
                path: rel,
                kind: if meta.is_dir() { "dir" } else { "file" }.into(),
                size: if meta.is_file() {
                    Some(meta.len())
                } else {
                    None
                },
            });
        }
        entries.sort_by(|a, b| {
            let ord = (b.kind == "dir").cmp(&(a.kind == "dir"));
            ord.then_with(|| {
                a.name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase())
            })
        });
        Ok(DirectoryListing {
            path: relative.replace('\\', "/"),
            entries,
            truncated: false,
        })
    }

    pub fn count_files(root: &Path) -> WorkspaceResult<usize> {
        let mut count = 0usize;
        for entry in WalkBuilder::new(root)
            .hidden(false)
            .git_ignore(true)
            .build()
            .flatten()
        {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                count += 1;
                if count >= 50_000 {
                    break;
                }
            }
        }
        Ok(count)
    }

    pub fn read_file(root: &Path, relative: &str) -> WorkspaceResult<FileContent> {
        let target = contain_path(root, Path::new(relative))?;
        Self::read_canonical_text(&target, &relative.replace('\\', "/"))
    }

    /// Reads an already-authorized canonical path (e.g. a Radar-observed agent file).
    pub fn read_observed_file(canonical: &Path) -> WorkspaceResult<FileContent> {
        let display = canonical
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .replace('\\', "/");
        Self::read_canonical_text(canonical, &display)
    }

    fn read_canonical_text(target: &Path, display_path: &str) -> WorkspaceResult<FileContent> {
        if is_sensitive_path(target) {
            return Err(DomainError::Validation(
                "access to credential or secret files is forbidden".into(),
            )
            .into());
        }
        let meta = fs::metadata(target)?;
        if !meta.is_file() {
            return Err(DomainError::Validation("target is not a regular file".into()).into());
        }
        if meta.len() > MAX_READ_BYTES {
            return Err(DomainError::Validation("file exceeds 5MB limit".into()).into());
        }
        let bytes = fs::read(target)?;
        let binary = bytes.iter().take(8000).any(|&b| b == 0);
        let content = if binary {
            String::new()
        } else {
            String::from_utf8_lossy(&bytes).into_owned()
        };
        Ok(FileContent {
            path: display_path.to_string(),
            content,
            size: meta.len(),
            binary,
        })
    }

    /// Reads an allowlisted media file (image/video/audio) up to 50MB for read-only preview.
    pub fn read_media_bytes(target: &Path) -> WorkspaceResult<(&'static str, Vec<u8>)> {
        if is_sensitive_path(target) {
            return Err(DomainError::Validation(
                "access to credential or secret files is forbidden".into(),
            )
            .into());
        }
        let Some(mime) = media_mime_for_path(target) else {
            return Err(DomainError::Validation("unsupported media file type".into()).into());
        };
        let meta = fs::metadata(target)?;
        if !meta.is_file() {
            return Err(DomainError::Validation("target is not a regular file".into()).into());
        }
        if meta.len() > MAX_MEDIA_BYTES {
            return Err(DomainError::Validation("media file exceeds 50MB limit".into()).into());
        }
        let bytes = fs::read(target)?;
        Ok((mime, bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn sensitive_paths_are_rejected() {
        assert!(is_sensitive_path(&PathBuf::from("C:/proj/auth.json")));
        assert!(is_sensitive_path(&PathBuf::from("C:/proj/.env")));
        assert!(is_sensitive_path(&PathBuf::from("C:/proj/.env.local")));
        assert!(is_sensitive_path(&PathBuf::from("C:/proj/oauth_token.png")));
        assert!(is_sensitive_path(&PathBuf::from(
            "C:/Users/me/.ssh/id_ed25519"
        )));
        assert!(!is_sensitive_path(&PathBuf::from(
            "C:/proj/assets/screenshot.png"
        )));
        assert!(!is_sensitive_path(&PathBuf::from("C:/proj/src/main.rs")));
    }

    #[test]
    fn media_mime_allowlist_covers_images_video_audio_and_rejects_code() {
        assert_eq!(
            media_mime_for_path(&PathBuf::from("shot.PNG")),
            Some("image/png")
        );
        assert_eq!(
            media_mime_for_path(&PathBuf::from("clip.mp4")),
            Some("video/mp4")
        );
        assert_eq!(
            media_mime_for_path(&PathBuf::from("voice.wav")),
            Some("audio/wav")
        );
        assert_eq!(
            media_mime_for_path(&PathBuf::from("icon.svg")),
            Some("image/svg+xml")
        );
        assert_eq!(media_mime_for_path(&PathBuf::from("script.rs")), None);
        assert_eq!(media_mime_for_path(&PathBuf::from("page.html")), None);
        assert_eq!(media_mime_for_path(&PathBuf::from("app.exe")), None);
    }

    #[test]
    fn read_media_bytes_reads_valid_png_and_rejects_sensitive_or_non_media() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("preview.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\nfake").unwrap();
        let (mime, bytes) = WorkspaceFiles::read_media_bytes(&png).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\nfake");

        let secret = dir.path().join("my_secret.png");
        fs::write(&secret, b"\x89PNG").unwrap();
        assert!(WorkspaceFiles::read_media_bytes(&secret).is_err());

        let rs = dir.path().join("lib.rs");
        fs::write(&rs, b"fn main() {}").unwrap();
        assert!(WorkspaceFiles::read_media_bytes(&rs).is_err());
    }
}
