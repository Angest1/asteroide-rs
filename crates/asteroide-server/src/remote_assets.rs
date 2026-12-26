//! Strictly allowlisted static asset handler for the read-only mobile PWA view.
//! Desktop Orchestrator HTML/JS bundles (`index.html`, `app.js`, etc.) are never served here.

use axum::http::{header, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};

use crate::static_assets::{get_embedded_asset, mime_for_asset};

const EXACT_ALLOWLIST: &[&str] = &[
    "mobile.html",
    "mobile.webmanifest",
    "remote-sw.js",
    "theme.js",
    "styles/tokens.css",
    "styles/base.css",
    "styles/mobile.css",
    "styles/mobile-chat.css",
    "js/dom.js",
    "js/format.js",
    "js/i18n.js",
    "js/markdown.js",
    "js/runtime-bridge.js",
    "locales/es.json",
    "locales/en.json",
    "icon.svg",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-192.png",
    "icon-maskable-512.png",
    "favicon.ico",
];

fn resolve_mobile_asset_path(raw_path: &str) -> Option<&str> {
    let trimmed = raw_path.trim_start_matches('/');
    if trimmed.contains("..") || trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let mapped = match trimmed {
        "" | "mobile" | "mobile.html" => "mobile.html",
        "manifest.webmanifest" => "mobile.webmanifest",
        "sw.js" => "remote-sw.js",
        other => other,
    };
    if EXACT_ALLOWLIST.contains(&mapped)
        || (mapped.starts_with("js/mobile/") && mapped.ends_with(".js"))
        || (mapped.starts_with("vendor/lobe/") && mapped.ends_with(".svg"))
    {
        Some(mapped)
    } else {
        None
    }
}

pub async fn serve_mobile_asset(uri: Uri) -> Response {
    let Some(path) = resolve_mobile_asset_path(uri.path()) else {
        return (
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            "Not found",
        )
            .into_response();
    };

    let Some(bytes) = get_embedded_asset(path) else {
        return (
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            "Not found",
        )
            .into_response();
    };

    let content_type = if path == "mobile.webmanifest" {
        "application/manifest+json; charset=utf-8"
    } else {
        mime_for_asset(path)
    };
    let cache_control = match path {
        "mobile.html" => "no-store",
        "mobile.webmanifest" | "remote-sw.js" => "no-cache",
        _ => "public, max-age=3600",
    };

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static(cache_control),
            ),
        ],
        bytes,
    )
        .into_response()
}
