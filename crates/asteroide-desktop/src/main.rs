#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod pip_manager;
mod remote_commands;
mod remote_manager;

use asteroide_domain::radar::RadarConfig;
use asteroide_orchestrator::Orchestrator;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::telemetry_server::start_telemetry_server;
use asteroide_server::{generate_session_token, start_loopback_server, AppState};
use asteroide_store::{sanitize_locale_pref, LaunchMode, PipTriggerMode, PrefsStore, RadarDb};
use clap::Parser;
use pip_manager::snapshot::{build_pip_snapshot, PipSnapshot};
use pip_manager::state_machine::PipEvent;
use pip_manager::{PipManager, PipStatusPayload, MAIN_WINDOW_LABEL};
use remote_manager::RemoteManager;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio_util::sync::CancellationToken;

#[derive(Parser, Debug)]
#[command(
    name = "asteroide",
    version,
    about = "AsteroIDE Desktop — Multi-Agent Orchestrator & Live Radar"
)]
struct DesktopArgs {
    /// Override initial launch mode (`orchestrator` or `radar`)
    #[arg(long)]
    mode: Option<String>,

    /// Optional app root directory containing config/
    #[arg(long)]
    app_root: Option<PathBuf>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeBootstrap {
    api_base_url: String,
    session_token: String,
    launch_mode: String,
    locale: String,
    app_version: String,
}

pub(crate) struct DesktopRuntime {
    bootstrap: RuntimeBootstrap,
    prefs_store: PrefsStore,
    cancel: CancellationToken,
    radar: Arc<RadarService>,
    feed: Arc<FeedService>,
    pip: Arc<PipManager>,
    pub(crate) remote: Arc<RemoteManager>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PipPrefsPatch {
    trigger_mode: Option<PipTriggerMode>,
    idle_opacity_pct: Option<u8>,
    idle_dim_enabled: Option<bool>,
}

/// Narrow IPC Command 1 (`DSK-01.4`): return ephemeral loopback URL, session token, and initial mode.
#[tauri::command]
fn get_runtime_bootstrap(state: State<'_, DesktopRuntime>) -> RuntimeBootstrap {
    state.bootstrap.clone()
}

/// Narrow IPC Command 2 (`DSK-01.4`): native OS folder picker for selecting a workspace root.
#[tauri::command]
async fn pick_workspace_folder(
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

/// Narrow IPC Command 3 (`DSK-01.4`, `D-009`): persist last used UI mode atomically (`orchestrator` | `radar`).
#[tauri::command]
fn set_last_mode(mode: String, state: State<'_, DesktopRuntime>) -> Result<String, String> {
    let parsed = match mode.trim().to_ascii_lowercase().as_str() {
        "radar" => LaunchMode::Radar,
        "orchestrator" => LaunchMode::Orchestrator,
        _ => return Err("Invalid mode: expected 'orchestrator' or 'radar'".into()),
    };
    let mut prefs = state.prefs_store.load_or_default();
    prefs.last_mode = parsed;
    state
        .prefs_store
        .save(&prefs)
        .map_err(|e| format!("Failed to persist mode: {e}"))?;
    Ok(match parsed {
        LaunchMode::Radar => "radar".into(),
        LaunchMode::Orchestrator => "orchestrator".into(),
    })
}

/// Narrow IPC Command 4 (`DSK-01.2`): open external HTTP(S) URLs only after strict scheme validation.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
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

/// Narrow IPC Command 5 (`DSK-01.4`): read (`value: null`) or change the full screen of the calling window.
#[tauri::command]
fn window_fullscreen(window: tauri::WebviewWindow, value: Option<bool>) -> Result<bool, String> {
    let failed = |_| "fullscreen_toggle_failed".to_string();
    if let Some(value) = value {
        window.set_fullscreen(value).map_err(failed)?;
        return Ok(value);
    }
    window.is_fullscreen().map_err(failed)
}

/// Narrow IPC Command 14 (`DSK-01.4`): update the native window title dynamically when locale changes.
#[tauri::command]
fn set_window_title(window: tauri::WebviewWindow, title: String) -> Result<(), String> {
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

/// Narrow IPC Command 15 (`DSK-01.4`): persist locale preference (`auto` | BCP-47 code) and broadcast to all windows.
#[tauri::command]
fn sync_locale(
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

/// Narrow IPC Command 16 (`DSK-01.4`): ensure `<appDataDir>/locales` exists and reveal it in OS file manager.
#[tauri::command]
fn open_locales_folder() -> Result<String, String> {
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

/// Narrow IPC Command 6 (`DSK-01.4`, `ADR-0007`): lightweight compact PiP snapshot reading directly
/// from the shared `RadarService` and `FeedService` without spawning new watchers.
#[tauri::command]
fn get_pip_snapshot(state: State<'_, DesktopRuntime>) -> PipSnapshot {
    build_pip_snapshot(&state.radar, &state.feed)
}

/// Narrow IPC Command 7 (`DSK-01.4`, `ADR-0007`): return current PiP visibility, state and prefs.
#[tauri::command]
fn get_pip_status(state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.status()
}

/// Narrow IPC Command 8 (`DSK-01.4`, `ADR-0007`): toggle PiP manually from header button or shortcut.
#[tauri::command]
fn pip_toggle(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::ManualToggle);
    state.pip.status()
}

/// Narrow IPC Command 9 (`DSK-01.4`, `ADR-0007`): restore and focus main window while hiding PiP.
#[tauri::command]
fn pip_expand(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::ExpandMain);
    state.pip.status()
}

/// Narrow IPC Command 10 (`DSK-01.4`, `ADR-0007`): hide PiP and transition to `PipDismissed` if main is inactive.
#[tauri::command]
fn pip_dismiss(app: AppHandle, state: State<'_, DesktopRuntime>) -> PipStatusPayload {
    state.pip.dispatch(&app, PipEvent::PipDismissedByUser);
    state.pip.status()
}

/// Narrow IPC Command 11 (`DSK-01.4`, `ADR-0007`): update hover state for native idle translucency.
#[tauri::command]
fn pip_set_hovered(app: AppHandle, hovered: bool, state: State<'_, DesktopRuntime>) {
    state.pip.set_hovered(&app, hovered);
}

/// Narrow IPC Command 12 (`DSK-01.4`, `ADR-0007`): persist PiP trigger mode and idle opacity preferences.
#[tauri::command]
fn pip_update_prefs(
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

/// Narrow IPC Command 13 (`DSK-01.4`, `ADR-0007`): sync active UI theme from `main` to `pip`.
#[tauri::command]
fn pip_sync_theme(
    app: AppHandle,
    theme: String,
    state: State<'_, DesktopRuntime>,
) -> Result<(), String> {
    state.pip.sync_theme(&app, &theme)
}

fn purge_stale_webview_caches() {
    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let profile = PathBuf::from(local_app_data)
            .join("dev.asteroide.desktop")
            .join("EBWebView")
            .join("Default");
        for sub in ["Service Worker", "Cache", "Code Cache"] {
            let target = profile.join(sub);
            if target.exists() {
                let _ = std::fs::remove_dir_all(&target);
            }
        }
    }
}

fn resolve_app_root(cli_root: Option<PathBuf>) -> PathBuf {
    if let Some(root) = cli_root.filter(|p| p.is_dir()) {
        return root;
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("config").is_dir() {
            return cwd;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("config").is_dir() {
                return dir.to_path_buf();
            }
        }
    }
    PrefsStore::default_app_data_dir()
}

fn main() {
    let args = DesktopArgs::parse();
    let app_root = resolve_app_root(args.app_root);
    let prefs_store = PrefsStore::new_default();
    let prefs = prefs_store.load_or_default();

    let launch_mode = match args.mode.as_deref().map(str::to_ascii_lowercase).as_deref() {
        Some("radar") => "radar".to_string(),
        Some("orchestrator") => "orchestrator".to_string(),
        _ => match prefs.last_mode {
            LaunchMode::Radar => "radar".to_string(),
            LaunchMode::Orchestrator => "orchestrator".to_string(),
        },
    };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let session_token = generate_session_token();
    let cancel = CancellationToken::new();

    let (bound_addr, radar, feed, server_handle, telemetry_handle) = rt
        .block_on(async {
            let orchestrator = Orchestrator::native_default(&app_root)
                .map_err(|e| format!("orchestrator init: {e}"))?;
            let radar_cfg = RadarConfig {
                retention_days: prefs.radar_retention_days,
                ..Default::default()
            };
            let db = RadarDb::open_default().map_err(|e| format!("radar db init: {e}"))?;
            let radar = RadarService::start(db, ProviderRoots::detect_user_home(), radar_cfg);

            let feed = FeedService::new(radar.clone(), FeedRoots::detect(&app_root));

            let telemetry_handle = if prefs.telemetry.auto_start {
                let opt_token = prefs.telemetry.require_token.then(generate_session_token);
                start_telemetry_server(
                    radar.clone(),
                    feed.clone(),
                    &prefs.telemetry,
                    &prefs.locale,
                    opt_token,
                    cancel.clone(),
                )
                .await
                .ok()
            } else {
                None
            };

            let state = AppState {
                orchestrator,
                radar: radar.clone(),
                feed: feed.clone(),
                session_token: Some(session_token.clone()),
                default_mode: launch_mode.clone(),
            };
            let (addr, handle) = start_loopback_server(state, 0, cancel.clone())
                .await
                .map_err(|e| format!("loopback server bind: {e}"))?;
            Ok::<_, String>((addr, radar, feed, handle, telemetry_handle))
        })
        .unwrap_or_else(|e| {
            eprintln!("AsteroIDE startup failed: {e}");
            std::process::exit(1);
        });

    let pip = PipManager::new(PrefsStore::new(prefs_store.path().to_path_buf()));
    let remote = RemoteManager::new(
        PrefsStore::new(prefs_store.path().to_path_buf()),
        radar.clone(),
        feed.clone(),
        rt.handle().clone(),
    );

    let runtime_state = DesktopRuntime {
        bootstrap: RuntimeBootstrap {
            api_base_url: format!("http://{}", bound_addr),
            session_token,
            launch_mode,
            locale: prefs.locale.clone(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        },
        prefs_store,
        cancel: cancel.clone(),
        radar: radar.clone(),
        feed: feed.clone(),
        pip: pip.clone(),
        remote: remote.clone(),
    };

    // Purge any stale WebView2 HTTP/ServiceWorker cache from earlier builds while preserving
    // localStorage preferences so bundled frontend updates always render immediately.
    purge_stale_webview_caches();

    let builder = tauri::Builder::default()
        .manage(runtime_state)
        .setup(|app| {
            let state = app.state::<DesktopRuntime>();
            state.pip.prewarm(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_bootstrap,
            pick_workspace_folder,
            set_last_mode,
            open_external_url,
            window_fullscreen,
            set_window_title,
            sync_locale,
            open_locales_folder,
            get_pip_snapshot,
            get_pip_status,
            pip_toggle,
            pip_expand,
            pip_dismiss,
            pip_set_hovered,
            pip_update_prefs,
            pip_sync_theme,
            remote_commands::remote_get_status,
            remote_commands::remote_set_enabled,
            remote_commands::remote_update_config,
            remote_commands::remote_detect_tailscale,
            remote_commands::remote_generate_pairing_qr,
            remote_commands::remote_revoke_session,
            remote_commands::remote_revoke_all_sessions
        ])
        .on_window_event(|window, event| {
            let state = window.state::<DesktopRuntime>();
            state.pip.handle_window_event(window, event);
            if window.label() == MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { .. } = event {
                    state.remote.shutdown();
                    state.cancel.cancel();
                    state.feed.shutdown();
                    state.radar.shutdown();
                }
            }
        });

    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("AsteroIDE desktop runtime error: {err}");
    }

    // Clean shutdown (`D-009`): stop remote server, telemetry hub, background server, and Radar watchers before exiting.
    remote.shutdown();
    cancel.cancel();
    if let Some(th) = telemetry_handle {
        th.shutdown();
    }
    feed.shutdown();
    radar.shutdown();
    rt.block_on(async {
        let _ = server_handle.await;
    });
}
