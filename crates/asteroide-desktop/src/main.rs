#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc_commands;
mod pip_manager;

use asteroide_domain::radar::RadarConfig;
use asteroide_radar::feed::{FeedRoots, FeedService};
use asteroide_radar::{ProviderRoots, RadarService};
use asteroide_server::limits_routes::configure_limits;
use asteroide_server::routes::configure_sources;
use asteroide_server::telemetry_server::start_telemetry_server;
use asteroide_server::{
    generate_session_token, start_loopback_server, AppState, LogBuffer, WorkspaceState,
};
use asteroide_store::{PrefsStore, RadarDb};
use clap::Parser;
use ipc_commands::{
    get_pip_snapshot, get_pip_status, get_runtime_bootstrap, open_external_url,
    open_locales_folder, pick_workspace_folder, pip_dismiss, pip_expand, pip_set_hovered,
    pip_sync_theme, pip_toggle, pip_update_prefs, set_window_title, sync_locale, window_control,
    window_fullscreen, RuntimeBootstrap,
};
use pip_manager::{PipManager, MAIN_WINDOW_LABEL};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};
use tokio_util::sync::CancellationToken;

#[derive(Parser, Debug)]
#[command(
    name = "asteroide",
    version,
    about = "AsteroIDE Desktop — Local Agent Radar & Inspector (Read-Only)"
)]
struct DesktopArgs {
    /// Optional initial folder to inspect (read-only)
    #[arg(long)]
    app_root: Option<PathBuf>,
}

pub(crate) struct DesktopRuntime {
    pub bootstrap: RuntimeBootstrap,
    pub prefs_store: PrefsStore,
    pub cancel: CancellationToken,
    pub radar: Arc<RadarService>,
    pub feed: Arc<FeedService>,
    pub pip: Arc<PipManager>,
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

fn resolve_initial_workspace(cli_root: Option<PathBuf>, saved: Option<&str>) -> PathBuf {
    if let Some(root) = cli_root.filter(|p| p.is_dir()) {
        return root;
    }
    if let Some(prev) = saved.map(PathBuf::from).filter(|p| p.is_dir()) {
        return prev;
    }
    if let Ok(cwd) = std::env::current_dir() {
        return cwd;
    }
    PrefsStore::default_app_data_dir()
}

fn main() {
    let args = DesktopArgs::parse();
    let prefs_store = PrefsStore::new_default();
    let prefs = prefs_store.load_or_default();
    let initial_workspace =
        resolve_initial_workspace(args.app_root, prefs.last_workspace_path.as_deref());

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(8)
        .enable_all()
        .build()
        .expect("tokio runtime");

    let session_token = generate_session_token();
    let cancel = CancellationToken::new();

    let (bound_addr, radar, feed, server_handle, telemetry_handle) = rt
        .block_on(async {
            let radar_cfg = RadarConfig {
                retention_days: prefs.radar_retention_days,
                ..Default::default()
            };
            let db = RadarDb::open_default().map_err(|e| format!("radar db init: {e}"))?;
            let radar = RadarService::start(db, ProviderRoots::detect_user_home(), radar_cfg);
            configure_limits(&radar, &prefs);
            configure_sources(&radar, &prefs);
            let feed = FeedService::new(radar.clone(), FeedRoots::detect(&initial_workspace));
            let logs = LogBuffer::new();
            logs.info(
                "desktop",
                format!(
                    "AsteroIDE started (local read-only) inspecting {}",
                    initial_workspace.display()
                ),
            );

            let telemetry_handle = if prefs.telemetry.auto_start {
                let opt_token = prefs.telemetry.require_token.then(generate_session_token);
                match start_telemetry_server(
                    radar.clone(),
                    feed.clone(),
                    &prefs.telemetry,
                    &prefs.locale,
                    opt_token,
                    cancel.clone(),
                )
                .await
                {
                    Ok(h) => {
                        logs.info(
                            "telemetry",
                            format!("Telemetry Hub listening on http://{}", h.bound_addr),
                        );
                        Some(h)
                    }
                    Err(e) => {
                        logs.warn("telemetry", format!("Telemetry Hub unavailable: {e}"));
                        None
                    }
                }
            } else {
                None
            };

            let state = AppState {
                workspace: WorkspaceState::new(
                    initial_workspace,
                    Some(PrefsStore::new(prefs_store.path().to_path_buf())),
                ),
                radar: radar.clone(),
                feed: feed.clone(),
                logs,
                session_token: Some(session_token.clone()),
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

    let runtime_state = DesktopRuntime {
        bootstrap: RuntimeBootstrap {
            api_base_url: format!("http://{}", bound_addr),
            session_token,
            read_only: true,
            locale: prefs.locale.clone(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        },
        prefs_store,
        cancel: cancel.clone(),
        radar: radar.clone(),
        feed: feed.clone(),
        pip: pip.clone(),
    };

    purge_stale_webview_caches();

    let builder = tauri::Builder::default()
        .manage(runtime_state)
        .invoke_handler(tauri::generate_handler![
            get_runtime_bootstrap,
            pick_workspace_folder,
            open_external_url,
            window_fullscreen,
            window_control,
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
            pip_sync_theme
        ])
        .on_window_event(|window, event| {
            let state = window.state::<DesktopRuntime>();
            state.pip.handle_window_event(window, event);
            if window.label() == MAIN_WINDOW_LABEL {
                if let WindowEvent::CloseRequested { .. } = event {
                    state.cancel.cancel();
                    state.feed.shutdown();
                    state.radar.shutdown();
                }
            }
        });

    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("AsteroIDE desktop runtime error: {err}");
    }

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
