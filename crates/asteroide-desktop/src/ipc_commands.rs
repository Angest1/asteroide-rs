use crate::pip_manager::snapshot::{build_pip_snapshot, PipSnapshot};
use crate::pip_manager::state_machine::PipEvent;
use crate::pip_manager::{PipStatusPayload, MAIN_WINDOW_LABEL};
use crate::DesktopRuntime;
use asteroide_store::{sanitize_locale_pref, PipTriggerMode, PrefsStore};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeBootstrap {
    pub api_base_url: String,
    pub session_token: String,
    pub read_only: bool,
    pub locale: String,
    pub app_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PipPrefsPatch {
    pub trigger_mode: Option<PipTriggerMode>,
    pub idle_opacity_pct: Option<u8>,
    pub idle_dim_enabled: Option<bool>,
}

/// What the window buttons of our own title bar can ask for (`D-061`). Closed list.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WindowAction {
    /// Changes nothing: only reads whether the window is maximized.
    State,
    Minimize,
    ToggleMaximize,
    Close,
}

/// Narrow IPC Command 1 (`DSK-01.4`): return ephemeral loopback URL, session token, and locale.
#[tauri::command]
pub(crate) fn get_runtime_bootstrap(state: State<'_, DesktopRuntime>) -> RuntimeBootstrap {
    state.bootstrap.clone()
}

/// Narrow IPC Command 2 (`DSK-01.4`): native OS folder picker for selecting a folder to inspect (read-only).
#[tauri::command]
pub(crate) async fn pick_workspace_folder(
    initial_path: Option<String>,
    title: Option<String>,
) -> Option<String> {
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(|c| c.is_control()))
        .unwrap_or("Select project folder");
    let mut dialog = rfd::AsyncFileDialog::new().set_title(dialog_title);
    if let Some(dir) = initial_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
    {
        dialog = dialog.set_directory(dir);
    }
    dialog
        .pick_folder()
        .await
        .map(|handle| handle.path().to_string_lossy().into_owned())
}

/// Narrow IPC Command 3 (`DSK-01.2`): open external HTTP(S) URLs only after strict scheme validation.
#[tauri::command]
pub(crate) fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        || trimmed.contains('\0')
        || trimmed.len() > 2048
    {
        return Err("Blocked URL: only http:// and https:// schemes are permitted.".into());
    }
    #[cfg(windows)]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
    }
    Ok(())
}

/// Narrow IPC Command 4 (`DSK-01.4`): read (`value: null`) or change full screen of calling window.
#[tauri::command]
pub(crate) fn window_fullscreen(
    window: tauri::WebviewWindow,
    value: Option<bool>,
) -> Result<bool, String> {
    let failed = |_| "fullscreen_toggle_failed".to_string();
    if let Some(value) = value {
        window.set_fullscreen(value).map_err(failed)?;
        return Ok(value);
    }
    window.is_fullscreen().map_err(failed)
}

/// Narrow IPC Command 5 (`DSK-01.4`): update the native window title dynamically when locale changes.
#[tauri::command]
pub(crate) fn set_window_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
    let clean: String = title
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return Err("invalid_window_title".into());
    }
    window
        .set_title(trimmed)
        .map_err(|_| "set_window_title_failed".to_string())
}

/// Narrow IPC Command 6 (`DSK-01.4`): persist locale preference (`auto` | BCP-47 code) and broadcast to all windows.
#[tauri::command]
pub(crate) fn sync_locale(
    app: AppHandle,
    locale: String,
    state: State<'_, DesktopRuntime>,
) -> Result<String, String> {
    let clean = sanitize_locale_pref(&locale);
    let mut prefs = state.prefs_store.load_or_default();
    prefs.locale = clean.clone();
    state
        .prefs_store
        .save(&prefs)
        .map_err(|_| "locale_persist_failed".to_string())?;
    let _ = app.emit("app://locale", clean.clone());
    Ok(clean)
}

/// Narrow IPC Command 7 (`DSK-01.4`): ensure `<appDataDir>/locales` exists and reveal it in OS file manager.
#[tauri::command]
pub(crate) fn open_locales_folder() -> Result<String, String> {
    let dir = PrefsStore::default_app_data_dir().join("locales");
    std::fs::create_dir_all(&dir).map_err(|_| "locales_dir_create_failed".to_string())?;
    let path_str = dir.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|_| "locales_dir_open_failed".to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|_| "locales_dir_open_failed".to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|_| "locales_dir_open_failed".to_string())?;
    }
    Ok(path_str)
}

/// Narrow IPC Command 8 (`DSK-01.4`, `ADR-0007`): compact PiP snapshot from shared `RadarService` + `FeedService`.
#[tauri::command]
pub(crate) fn get_pip_snapshot(state: State<'_, DesktopRuntime>) -> PipSnapshot {
    build_pip_snapshot(&state.radar, &state.feed)
}

/// Narrow IPC Command 9 (`DSK-01.4`, `ADR-0007`): return current PiP visibility, state and prefs.
#[tauri::command]
pub(crate) fn get_pip_status(state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.status()
}

/// Narrow IPC Command 10 (`DSK-01.4`, `ADR-0007`): toggle PiP manually from header button or shortcut.
#[tauri::command]
pub(crate) fn pip_toggle(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::ManualToggle);
    state.pip.status()
}

/// Narrow IPC Command 11 (`DSK-01.4`, `ADR-0007`): restore and focus main window while hiding PiP.
#[tauri::command]
pub(crate) fn pip_expand(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::ExpandMain);
    state.pip.status()
}

/// Narrow IPC Command 12 (`DSK-01.4`, `ADR-0007`): hide PiP and transition to `PipDismissed` if main is inactive.
#[tauri::command]
pub(crate) fn pip_dismiss(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::PipDismissedByUser);
    state.pip.status()
}

/// Narrow IPC Command 13 (`DSK-01.4`, `ADR-0007`): update hover state for native idle translucency.
#[tauri::command]
pub(crate) fn pip_set_hovered(app: AppHandle, hovered: bool, state: State<'_, DesktopRuntime>) {
    state.pip.set_hovered(&app, hovered);
}

/// Narrow IPC Command 14 (`DSK-01.4`, `ADR-0007`): persist PiP trigger mode and idle opacity preferences.
#[tauri::command]
pub(crate) fn pip_update_prefs(
    app: AppHandle,
    patch: PipPrefsPatch,
    state: State<'_, DesktopRuntime>,
) -> Result<PipStatusPayload, String> {
    state.pip.update_prefs(
        &app,
        patch.trigger_mode,
        patch.idle_opacity_pct,
        patch.idle_dim_enabled,
    )
}

/// Narrow IPC Command 15 (`DSK-01.4`, `ADR-0007`): sync active UI theme from `main` to `pip`.
#[tauri::command]
pub(crate) fn pip_sync_theme(
    app: AppHandle,
    theme: String,
    state: State<'_, DesktopRuntime>,
) -> Result<(), String> {
    state.pip.sync_theme(&app, &theme)
}

/// Narrow IPC Command 16 (`DSK-01.4`, `D-061`): the buttons of the title bar. Only the main window has them.
/// Returns whether the window is maximized afterwards.
#[tauri::command]
pub(crate) fn window_control(
    window: tauri::WebviewWindow,
    action: WindowAction,
) -> Result<bool, String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("window_control_forbidden".into());
    }
    let failed = |_| "window_control_failed".to_string();
    let maximized = window.is_maximized().map_err(failed)?;
    match action {
        WindowAction::State => Ok(maximized),
        WindowAction::Minimize => window.minimize().map(|()| maximized).map_err(failed),
        WindowAction::ToggleMaximize if maximized => {
            window.unmaximize().map(|()| false).map_err(failed)
        }
        WindowAction::ToggleMaximize => window.maximize().map(|()| true).map_err(failed),
        // Same path as the system button: `CloseRequested` stops the services first.
        WindowAction::Close => window.close().map(|()| maximized).map_err(failed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_title_bar_accepts_only_its_four_actions() {
        let parse = |raw: &str| serde_json::from_str::<WindowAction>(raw).ok();
        assert_eq!(parse("\"state\""), Some(WindowAction::State));
        assert_eq!(parse("\"minimize\""), Some(WindowAction::Minimize));
        assert_eq!(
            parse("\"toggle_maximize\""),
            Some(WindowAction::ToggleMaximize)
        );
        assert_eq!(parse("\"close\""), Some(WindowAction::Close));
        for hostile in [
            "\"destroy\"",
            "\"Close\"",
            "\"\"",
            "3",
            "null",
            "[\"close\"]",
        ] {
            assert_eq!(parse(hostile), None, "{hostile}");
        }
    }
}
