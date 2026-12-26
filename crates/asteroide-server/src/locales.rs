//! Extensible locale catalog loader and HTTP endpoints.
//!
//! Serves built-in embedded locales (`en`, `es`) plus optional community JSON catalogs
//! placed in `<appDataDir>/locales/<code>.json`, deep-merging missing keys from canonical
//! English (`en.json`) so the UI never displays empty strings or raw keys.

use asteroide_store::{is_valid_locale_code, PrefsStore};
use axum::extract::Path as AxumPath;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::static_assets::get_embedded_asset;

const MAX_LOCALE_BYTES: u64 = 256 * 1024;
const BUILTIN_LOCALES: &[&str] = &["en", "es"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleMeta {
    pub code: String,
    pub name: String,
    pub native_name: String,
    pub direction: String,
    pub builtin: bool,
}

/// Directory for user/community-contributed locale files (`<appDataDir>/locales`).
pub fn external_locales_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("locales")
}

/// Deep-merge `overlay` onto `base`. Missing keys or non-string/empty string values
/// in `overlay` inherit the canonical `base` value.
pub fn deep_merge_catalog(base: &Value, overlay: &Value) -> Value {
    match (base, overlay) {
        (Value::Object(base_map), Value::Object(overlay_map)) => {
            let mut merged = Map::with_capacity(base_map.len());
            for (k, base_val) in base_map {
                let next_val = match overlay_map.get(k) {
                    Some(over_val) => deep_merge_catalog(base_val, over_val),
                    None => base_val.clone(),
                };
                merged.insert(k.clone(), next_val);
            }
            for (k, over_val) in overlay_map {
                if !merged.contains_key(k) {
                    merged.insert(k.clone(), over_val.clone());
                }
            }
            Value::Object(merged)
        }
        (Value::String(base_str), Value::String(over_str)) => {
            if over_str.trim().is_empty() {
                Value::String(base_str.clone())
            } else {
                Value::String(over_str.clone())
            }
        }
        (base_val, Value::Null) => base_val.clone(),
        (_, over_val) => over_val.clone(),
    }
}

fn parse_meta(code: &str, catalog: &Value, builtin: bool) -> LocaleMeta {
    let meta = catalog.get("_meta").or_else(|| catalog.get("meta"));
    let name = meta
        .and_then(|m| m.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(code)
        .to_string();
    let native_name = meta
        .and_then(|m| m.get("nativeName"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&name)
        .to_string();
    let direction = match meta
        .and_then(|m| m.get("direction"))
        .and_then(Value::as_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("rtl") => "rtl".to_string(),
        _ => "ltr".to_string(),
    };
    LocaleMeta {
        code: code.to_string(),
        name,
        native_name,
        direction,
        builtin,
    }
}

fn load_embedded_json(code: &str) -> Option<Value> {
    if !BUILTIN_LOCALES.contains(&code) {
        return None;
    }
    let bytes = get_embedded_asset(&format!("locales/{code}.json"))?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

fn read_external_locale_json(locales_dir: &Path, code: &str) -> Option<Value> {
    if !is_valid_locale_code(code) {
        return None;
    }
    let canonical_dir = std::fs::canonicalize(locales_dir).ok()?;
    let candidate = locales_dir.join(format!("{code}.json"));
    let canonical_file = std::fs::canonicalize(&candidate).ok()?;
    if !canonical_file.starts_with(&canonical_dir) {
        return None;
    }
    let meta = std::fs::metadata(&canonical_file).ok()?;
    if !meta.is_file() || meta.len() > MAX_LOCALE_BYTES {
        return None;
    }
    let bytes = std::fs::read(&canonical_file).ok()?;
    let val = serde_json::from_slice::<Value>(&bytes).ok()?;
    val.is_object().then_some(val)
}

/// List all built-in and valid external locales from `<appDataDir>/locales/*.json`.
pub fn list_available_locales(app_data_dir: &Path) -> Vec<LocaleMeta> {
    let mut map: BTreeMap<String, LocaleMeta> = BTreeMap::new();
    for &code in BUILTIN_LOCALES {
        if let Some(cat) = load_embedded_json(code) {
            map.insert(code.to_string(), parse_meta(code, &cat, true));
        }
    }
    let dir = external_locales_dir(app_data_dir);
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let code = stem.to_ascii_lowercase();
            if !is_valid_locale_code(&code) {
                continue;
            }
            if let Some(cat) = read_external_locale_json(&dir, &code) {
                let builtin = BUILTIN_LOCALES.contains(&code.as_str());
                map.insert(code.clone(), parse_meta(&code, &cat, builtin));
            }
        }
    }
    map.into_values().collect()
}

/// Load a locale catalog (external override preferred, then embedded) merged over canonical `en.json`.
pub fn load_merged_locale(app_data_dir: &Path, raw_code: &str) -> Option<Value> {
    let code = raw_code.trim().to_ascii_lowercase();
    if !is_valid_locale_code(&code) {
        return None;
    }
    let canonical_en = load_embedded_json("en")?;
    let dir = external_locales_dir(app_data_dir);

    let overlay = read_external_locale_json(&dir, &code).or_else(|| load_embedded_json(&code))?;
    if code == "en" {
        return Some(deep_merge_catalog(&canonical_en, &overlay));
    }
    Some(deep_merge_catalog(&canonical_en, &overlay))
}

pub async fn get_locales_list() -> impl IntoResponse {
    let app_data = PrefsStore::default_app_data_dir();
    let locales = list_available_locales(&app_data);
    let locales_dir = external_locales_dir(&app_data)
        .to_string_lossy()
        .into_owned();
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))],
        Json(json!({
            "locales": locales,
            "localesDir": locales_dir,
        })),
    )
}

pub async fn get_locale_catalog(AxumPath(code): AxumPath<String>) -> Response {
    let app_data = PrefsStore::default_app_data_dir();
    match load_merged_locale(&app_data, &code) {
        Some(catalog) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))],
            Json(catalog),
        )
            .into_response(),
        None => (
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(json!({ "error": "locale_not_found" })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn deep_merge_preserves_canonical_english_for_missing_or_empty_keys() {
        let base = json!({
            "_meta": { "code": "en", "name": "English" },
            "common": { "save": "Save", "cancel": "Cancel" },
            "nested": { "a": "Alpha", "b": "Beta" }
        });
        let partial = json!({
            "_meta": { "code": "fr", "name": "French", "nativeName": "Français" },
            "common": { "save": "Enregistrer", "cancel": "   " },
            "nested": { "a": "Alpha FR" }
        });
        let merged = deep_merge_catalog(&base, &partial);
        assert_eq!(merged["common"]["save"], "Enregistrer");
        assert_eq!(merged["common"]["cancel"], "Cancel");
        assert_eq!(merged["nested"]["a"], "Alpha FR");
        assert_eq!(merged["nested"]["b"], "Beta");
    }

    #[test]
    fn external_locale_is_discovered_and_merged_over_english() {
        let dir = TempDir::new().unwrap();
        let loc_dir = external_locales_dir(dir.path());
        std::fs::create_dir_all(&loc_dir).unwrap();
        std::fs::write(
            loc_dir.join("fr.json"),
            r#"{"_meta":{"code":"fr","name":"French","nativeName":"Français","direction":"ltr"},"common":{"save":"Enregistrer"}}"#,
        )
        .unwrap();

        let list = list_available_locales(dir.path());
        assert!(list.iter().any(|l| l.code == "en" && l.builtin));
        assert!(list.iter().any(|l| l.code == "es" && l.builtin));
        let fr = list.iter().find(|l| l.code == "fr").expect("fr discovered");
        assert_eq!(fr.native_name, "Français");
        assert!(!fr.builtin);

        let merged = load_merged_locale(dir.path(), "fr").expect("merged fr");
        assert_eq!(merged["common"]["save"], "Enregistrer");
        assert_eq!(merged["common"]["cancel"], "Cancel");
    }

    #[test]
    fn invalid_and_traversal_locale_codes_are_rejected() {
        let dir = TempDir::new().unwrap();
        assert!(load_merged_locale(dir.path(), "../en").is_none());
        assert!(load_merged_locale(dir.path(), "..\\es").is_none());
        assert!(load_merged_locale(dir.path(), "zz-unknown").is_none());
        assert!(load_merged_locale(dir.path(), "a").is_none());
    }
}
