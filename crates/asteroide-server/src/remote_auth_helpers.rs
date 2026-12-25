//! Helper functions for `remote_auth`: rate-limiting buckets, cookie parsing,
//! privacy-safe User-Agent summarization, and 100% local SVG QR rendering.

use qrcode::render::svg;
use qrcode::QrCode;
use std::collections::{HashMap, VecDeque};

use crate::remote_auth::{
    PAIR_RATE_LIMIT_MAX_FAILURES, PAIR_RATE_LIMIT_WINDOW_SECS, REMOTE_SESSION_COOKIE,
};

const GLOBAL_RATE_KEY: &str = "__global__";

pub(crate) fn check_rate_limit(
    buckets: &mut HashMap<String, VecDeque<i64>>,
    client_key: &str,
    now_ms: i64,
) -> Option<u64> {
    let window_ms = PAIR_RATE_LIMIT_WINDOW_SECS * 1000;
    let mut max_retry: Option<u64> = None;
    for key in [client_key, GLOBAL_RATE_KEY] {
        let q = buckets.entry(key.to_string()).or_default();
        while q.front().is_some_and(|&ts| now_ms - ts >= window_ms) {
            q.pop_front();
        }
        if q.len() >= PAIR_RATE_LIMIT_MAX_FAILURES {
            if let Some(&oldest) = q.front() {
                let remaining_ms = (oldest + window_ms - now_ms).max(1000);
                let retry = ((remaining_ms + 999) / 1000) as u64;
                max_retry = Some(max_retry.map_or(retry, |prev| prev.max(retry)));
            }
        }
    }
    max_retry
}

pub(crate) fn record_pair_failure(
    buckets: &mut HashMap<String, VecDeque<i64>>,
    client_key: &str,
    now_ms: i64,
) {
    let window_ms = PAIR_RATE_LIMIT_WINDOW_SECS * 1000;
    for key in [client_key, GLOBAL_RATE_KEY] {
        let q = buckets.entry(key.to_string()).or_default();
        while q.front().is_some_and(|&ts| now_ms - ts >= window_ms) {
            q.pop_front();
        }
        q.push_back(now_ms);
    }
    if buckets.len() > 256 {
        buckets.retain(|k, q| k == GLOBAL_RATE_KEY || !q.is_empty());
    }
}

/// Extract `asteroide_remote_sid` cookie value from an HTTP `Cookie` header.
pub fn extract_session_cookie(cookie_header: Option<&str>) -> Option<String> {
    let raw = cookie_header?;
    let prefix = format!("{REMOTE_SESSION_COOKIE}=");
    for part in raw.split(';') {
        if let Some(val) = part.trim().strip_prefix(&prefix) {
            let clean = val.trim();
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// Produce a clean, compact, privacy-safe summary of a client User-Agent.
pub fn summarize_user_agent(raw: Option<&str>) -> String {
    let ua = raw.unwrap_or("").trim();
    if ua.is_empty() {
        return "Dispositivo móvil".to_string();
    }
    let lower = ua.to_ascii_lowercase();
    let browser = if lower.contains("edg/") || lower.contains("edga/") || lower.contains("edgios/")
    {
        "Edge"
    } else if lower.contains("firefox/") || lower.contains("fxios/") {
        "Firefox"
    } else if lower.contains("opr/") || lower.contains("opera") {
        "Opera"
    } else if lower.contains("chrome/") || lower.contains("crios/") {
        "Chrome"
    } else if lower.contains("safari/") {
        "Safari"
    } else {
        "Navegador"
    };
    let os = if lower.contains("android") {
        "Android"
    } else if lower.contains("iphone") || lower.contains("ipad") || lower.contains("ios") {
        "iOS"
    } else if lower.contains("windows") {
        "Windows"
    } else if lower.contains("mac os x") || lower.contains("macintosh") {
        "macOS"
    } else if lower.contains("linux") {
        "Linux"
    } else {
        "Móvil"
    };
    format!("{browser} · {os}")
}

/// Render a self-contained SVG QR code locally in Rust (zero external network calls).
pub fn render_qr_svg(content: &str) -> Result<String, String> {
    if content.is_empty() || content.len() > 2048 {
        return Err("Contenido QR fuera de rango".to_string());
    }
    let code = QrCode::new(content.as_bytes()).map_err(|e| format!("Error generando QR: {e}"))?;
    let svg_str = code
        .render::<svg::Color<'_>>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#0D0E15"))
        .light_color(svg::Color("#FFFFFF"))
        .build();
    Ok(svg_str)
}
