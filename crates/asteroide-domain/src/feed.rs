//! Normalized model of the live chat feed. Read-only: nothing here is stored.

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::radar::{FileAction, ProviderKind};
use crate::sanitize::sanitize_chat_text;
use crate::telemetry_hub::McpProgressInfo;

/// Longest text sent to the interface; the rest is asked for on demand.
pub const MAX_CONTENT_BYTES: usize = 8 * 1024;
/// Longest text kept in memory to expand a truncated event.
pub const MAX_FULL_BYTES: usize = 200 * 1024;
const MAX_LABEL_BYTES: usize = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatRole {
    User,
    Assistant,
    /// Only what the provider already shows or saves as readable text.
    ThinkingSummary,
    ToolEvent,
    System,
}

impl ChatRole {
    pub fn from_str_id(raw: &str) -> Option<Self> {
        Some(match raw {
            "user" => Self::User,
            "assistant" => Self::Assistant,
            "thinking_summary" => Self::ThinkingSummary,
            "tool_event" => Self::ToolEvent,
            "system" => Self::System,
            _ => return None,
        })
    }
}

/// Where a tool call was seen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolSource {
    Log,
    Radar,
    Both,
}

/// A tool call without its output (`D-011`, `D-018`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<FileAction>,
    /// `running`, `background`, `ok` or `error`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    pub source: ToolSource,
}

/// Optional Telemetry Hub metadata boxed to keep `FeedDraft` and `FeedUpdate` compact.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedHubMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub milestone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_progress: Option<McpProgressInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// API behind the tool, such as `deepseek` or `openrouter` inside OpenCode (`D-017`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_provider: Option<String>,
    /// The provider does not save the time of each message.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub approximate_time: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<ToolInfo>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub hub: Option<Box<FeedHubMeta>>,
}

/// One entry of the feed. `ChatFeedEvent::build` is the only way to make one, so no text reaches
/// the interface without passing through the sanitizer.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ChatFeedEvent {
    pub id: String,
    pub provider: ProviderKind,
    pub session_id: String,
    pub workspace: String,
    pub timestamp: i64,
    /// Order of arrival, for events with the same time.
    pub seq: u64,
    pub role: ChatRole,
    pub content: String,
    pub is_truncated: bool,
    /// Size of the whole text.
    pub full_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<FeedMetadata>,
}

/// Raw data read by an adapter. `key` identifies the entry inside its session.
#[derive(Debug, Clone)]
pub struct FeedDraft {
    pub provider: ProviderKind,
    pub session_id: String,
    pub key: String,
    pub timestamp: i64,
    pub role: ChatRole,
    pub content: String,
    pub metadata: FeedMetadata,
}

impl ChatFeedEvent {
    /// Redact first and truncate later: a secret cut in half would not be recognized.
    /// Returns the full redacted text only when the event does not hold all of it.
    pub fn build(draft: FeedDraft, workspace: &str, seq: u64) -> (Self, Option<String>) {
        let mut full = sanitize_chat_text(clip(draft.content.trim(), MAX_FULL_BYTES));
        full.truncate(clip(&full, MAX_FULL_BYTES).len());
        let is_truncated = full.len() > MAX_CONTENT_BYTES;
        let mut metadata = draft.metadata;
        for label in [&mut metadata.model, &mut metadata.api_provider] {
            clean_label(label);
        }
        if let Some(hub) = &mut metadata.hub {
            for label in [&mut hub.milestone, &mut hub.subagent_name] {
                clean_label(label);
            }
            if let Some(progress) = &mut hub.mcp_progress {
                progress.progress_token = clip(
                    &sanitize_chat_text(&progress.progress_token),
                    MAX_LABEL_BYTES,
                )
                .to_string();
                clean_label(&mut progress.message);
            }
        }
        if let Some(tool) = &mut metadata.tool {
            tool.name = clip(&sanitize_chat_text(&tool.name), MAX_LABEL_BYTES).to_string();
            clean_label(&mut tool.target);
            if let Some(command) = &mut tool.command {
                *command = clip(&sanitize_chat_text(command), MAX_CONTENT_BYTES).to_string();
            }
        }
        let event = Self {
            id: feed_event_id(&draft.session_id, &draft.key),
            provider: draft.provider,
            session_id: draft.session_id,
            workspace: workspace.to_string(),
            timestamp: draft.timestamp,
            seq,
            role: draft.role,
            content: clip(&full, MAX_CONTENT_BYTES).to_string(),
            is_truncated,
            full_bytes: full.len(),
            metadata: (metadata != FeedMetadata::default()).then_some(metadata),
        };
        (event, is_truncated.then_some(full))
    }

    pub fn tool(&self) -> Option<&ToolInfo> {
        self.metadata.as_ref()?.tool.as_ref()
    }

    pub fn tool_mut(&mut self) -> Option<&mut ToolInfo> {
        self.metadata.as_mut()?.tool.as_mut()
    }

    /// Memory it takes, near enough to keep the feed inside its budget.
    pub fn weight(&self) -> usize {
        let tool = self.tool().map_or(0, |t| {
            t.command.as_ref().map_or(0, String::len) + t.target.as_ref().map_or(0, String::len)
        });
        320 + self.content.len() + self.workspace.len() + self.session_id.len() + tool
    }
}

fn clean_label(label: &mut Option<String>) {
    if let Some(text) = label {
        *text = clip(&sanitize_chat_text(text), MAX_LABEL_BYTES).to_string();
    }
}

/// Opaque, stable id: reading the same entry again gives the same one.
pub fn feed_event_id(session_id: &str, key: &str) -> String {
    let hash = Sha256::digest(format!("{session_id}\u{0}{key}").as_bytes());
    hash.iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// At most `max` bytes, without splitting a character.
pub fn clip(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(content: String) -> (ChatFeedEvent, Option<String>) {
        let draft = FeedDraft {
            provider: ProviderKind::Claude,
            session_id: "claude:s".into(),
            key: "k".into(),
            timestamp: 1,
            role: ChatRole::Assistant,
            content,
            metadata: FeedMetadata::default(),
        };
        ChatFeedEvent::build(draft, "E:\\demo", 1)
    }

    #[test]
    fn text_of_exactly_8_kb_is_sent_whole_and_one_byte_more_is_truncated() {
        let (whole, full) = build("a".repeat(8192));
        assert!(!whole.is_truncated && full.is_none());
        assert_eq!(whole.content.len(), 8192);

        let (cut, full) = build("a".repeat(8193));
        assert!(cut.is_truncated);
        assert_eq!((cut.content.len(), cut.full_bytes), (8192, 8193));
        assert_eq!(full.unwrap().len(), 8193);
    }

    #[test]
    fn truncation_never_splits_a_character() {
        // Three bytes each: 8192 is not a multiple of 3.
        let (ev, _) = build("€".repeat(4000));
        assert_eq!(ev.content.len(), 8190);
        assert!(ev.content.chars().all(|c| c == '€'));
    }

    #[test]
    fn a_secret_across_the_cut_is_hidden_in_both_texts() {
        let secret = "sk-ABCDEFGHIJKLMNOPQRSTUVWX";
        let (ev, full) = build(format!("{} {secret} {}", "a".repeat(8180), "b".repeat(100)));
        assert!(!ev.content.contains("sk-A"), "{}", &ev.content[8170..]);
        assert!(!full.unwrap().contains("sk-A"));
    }

    #[test]
    fn the_full_text_is_bounded_too() {
        let (ev, full) = build("a".repeat(MAX_FULL_BYTES + 5000));
        assert!(ev.is_truncated);
        assert_eq!(full.unwrap().len(), 200 * 1024);
    }

    #[test]
    fn tool_data_is_redacted_like_the_text() {
        let draft = FeedDraft {
            provider: ProviderKind::Codex,
            session_id: "codex:s".into(),
            key: "k".into(),
            timestamp: 1,
            role: ChatRole::ToolEvent,
            content: String::new(),
            metadata: FeedMetadata {
                tool: Some(ToolInfo {
                    name: "exec".into(),
                    call_id: None,
                    command: Some("curl -u x https://u:hunter22@host".into()),
                    target: Some("C:\\x?token=ghp_abcdefghijklmnopqrstuv".into()),
                    action: None,
                    status: "ok".into(),
                    ended_at_ms: None,
                    source: ToolSource::Log,
                }),
                ..Default::default()
            },
        };
        let (ev, _) = ChatFeedEvent::build(draft, "", 1);
        let json = serde_json::to_string(&ev).unwrap();
        assert!(
            !json.contains("hunter22") && !json.contains("ghp_"),
            "{json}"
        );
    }
}
