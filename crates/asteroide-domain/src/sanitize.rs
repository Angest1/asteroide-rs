//! Redaction for free text shown in the live chat feed. Chats quote `.env` files, JSON configs and
//! terminal sessions, so it covers more shapes than `redact_secrets`, which it runs first.

use once_cell::sync::Lazy;
use regex::Regex;

use crate::security::redact_secrets;

/// A key block whose end is missing: everything after the header is secret.
static OPEN_PEM: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*").expect("open pem regex")
});

static JWT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?")
        .expect("jwt regex")
});

static VENDOR_TOKEN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9_-]{16,}|GOCSPX-[A-Za-z0-9_-]{16,}|ASIA[0-9A-Z]{16})",
    )
    .expect("vendor token regex")
});

/// `scheme://user:password@host`: only the password is hidden.
static URL_PASSWORD: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b([a-z][a-z0-9+.-]*://[^\s:/@]*:)[^\s/@]+@").expect("url password regex")
});

static AUTH_HEADER: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?i)\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:basic|token|bearer)\s+)[^\s"',;]+"#)
        .expect("auth header regex")
});

/// `NAME=value`, `"name": "value"` or `$env:NAME = "value"` whose name says it is a secret.
static NAMED_SECRET: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r#"(?i)\b([a-z0-9_.-]*(?:api[_-]?key|secret|passw(?:or)?d|private[_-]?key|access[_-]?key|encryption[_-]?key|credentials?|_pwd|(?:access|refresh|auth|session|id|bot|client|api|csrf|_)[_-]?token)(?:_?key)?(?:_[a-z0-9_]*)?["']?\s*[:=]\s*)("(?:[^"\\\n]|\\.){4,}"|'(?:[^'\\\n]|\\.){4,}'|[^\s"',;)}\]]{4,})"#,
    )
    .expect("named secret regex")
});

pub fn sanitize_chat_text(input: &str) -> String {
    let text = redact_secrets(input);
    let text = OPEN_PEM.replace_all(&text, "[REDACTED_PRIVATE_KEY]");
    let text = JWT.replace_all(&text, "[REDACTED_TOKEN]");
    let text = VENDOR_TOKEN.replace_all(&text, "[REDACTED_TOKEN]");
    let text = URL_PASSWORD.replace_all(&text, "${1}[REDACTED]@");
    let text = AUTH_HEADER.replace_all(&text, "${1}[REDACTED]");
    NAMED_SECRET
        .replace_all(&text, |c: &regex::Captures| {
            if c[2].contains("[REDACTED") {
                c[0].to_string()
            } else {
                format!("{}[REDACTED]", &c[1])
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every fake secret holds this mark, so a leak is visible whatever its shape.
    const MARK: &str = "FAKEfake1234567890FAKE";

    #[test]
    fn masks_provider_tokens_and_keeps_the_words_around() {
        for secret in [
            format!("sk-{MARK}"),
            format!("sk-ant-api03-{MARK}"),
            format!("sk-or-v1-{MARK}"),
            format!("ghp_{MARK}"),
            format!("github_pat_{MARK}"),
            format!("AIza{MARK}"),
            format!("glpat-{MARK}"),
            format!("hf_{MARK}"),
            format!("sk_live_{MARK}"),
            format!("ya29.{MARK}"),
            format!("eyJhbGciOiJI.{MARK}.{MARK}"),
        ] {
            let out = sanitize_chat_text(&format!("usa {secret} ahora"));
            assert!(!out.contains(MARK), "leaked: {out}");
            assert!(out.starts_with("usa ") && out.ends_with(" ahora"), "{out}");
        }
    }

    #[test]
    fn masks_sensitive_variables_in_env_json_and_powershell() {
        for line in [
            format!("OPENAI_API_KEY={MARK}"),
            format!("export DB_PASSWORD='{MARK}'"),
            format!("STRIPE_SECRET={MARK}"),
            format!("$env:GITHUB_TOKEN = \"{MARK}\""),
            format!(r#"{{"apiKey": "{MARK}"}}"#),
            format!(r#"{{"client_secret":"{MARK}"}}"#),
            format!("password: con espacios {MARK}").replace("con espacios ", ""),
            format!("AWS_SECRET_ACCESS_KEY={MARK}"),
        ] {
            let out = sanitize_chat_text(&line);
            assert!(!out.contains(MARK), "leaked: {out}");
            assert!(out.contains("[REDACTED"), "{out}");
        }
    }

    #[test]
    fn masks_a_quoted_secret_with_spaces_completely() {
        let out = sanitize_chat_text(r#"{"password": "uno dos tres"}"#);
        assert!(!out.contains("uno") && !out.contains("tres"), "{out}");
    }

    #[test]
    fn masks_headers_urls_and_key_blocks() {
        let out = sanitize_chat_text(&format!("Authorization: Bearer {MARK}"));
        assert!(!out.contains(MARK));
        let out = sanitize_chat_text(&format!("Authorization: Basic {MARK}"));
        assert!(!out.contains(MARK));
        let address = |secret: &str| format!("{}://app:{secret}@db/main", "postgres");
        assert_eq!(sanitize_chat_text(&address(MARK)), address("[REDACTED]"));
        // The end of the block was cut by the tool that saved it.
        let out = sanitize_chat_text(&format!("-----BEGIN RSA {} KEY-----\n{MARK}", "PRIVATE"));
        assert_eq!(out, "[REDACTED_PRIVATE_KEY]");
    }

    #[test]
    fn leaves_ordinary_chat_unchanged() {
        for text in [
            "Usé 1200 tokens: el token count subió.",
            "Edita `src/auth/session.rs` y ejecuta `cargo test`.",
            "input_tokens: 123456, output_tokens: 9876",
            "La clave está en separar las capas.",
            "https://example.com/a?b=c",
            "fn token(&self) -> usize { self.tokens }",
        ] {
            assert_eq!(sanitize_chat_text(text), text);
        }
    }
}
