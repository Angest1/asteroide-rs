//! Tauri WebviewWindow operations for the reusable PiP window (`ADR-0007`, `D-026`).

use asteroide_store::PipGeometry;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use super::geometry::{
    resolve_pip_geometry, MonitorWorkArea, PIP_DEFAULT_HEIGHT, PIP_DEFAULT_WIDTH,
};
use super::{win32, MAIN_WINDOW_LABEL, PIP_WINDOW_LABEL};

/// Create or return the single reusable hidden `"pip"` WebviewWindow.
/// Uses modest logical builder bounds so Windows DPI scaling never forces an oversized floor;
/// exact physical coordinates and size are applied atomically via `win32::show_pip_without_focus`.
pub fn ensure_pip_window(app: &AppHandle, initial_opacity: u8) -> Option<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(PIP_WINDOW_LABEL) {
        return Some(existing);
    }
    let created = WebviewWindowBuilder::new(
        app,
        PIP_WINDOW_LABEL,
        WebviewUrl::App("pip.html?view=pip".into()),
    )
    .title("AsteroIDE — Mini-HUD")
    .inner_size(f64::from(PIP_DEFAULT_WIDTH), f64::from(PIP_DEFAULT_HEIGHT))
    .min_inner_size(200.0, 110.0)
    .max_inner_size(640.0, 440.0)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(true)
    .shadow(true)
    .visible(false)
    .focused(false)
    .build()
    .ok()?;

    win32::configure_pip_window_styles(&created, initial_opacity);
    Some(created)
}

/// Position the PiP safely inside a valid monitor work area and show it without stealing focus.
pub fn show_pip_window(app: &AppHandle, saved_geometry: Option<PipGeometry>, opacity: u8) {
    let Some(pip) = ensure_pip_window(app, opacity) else {
        return;
    };
    let monitors = collect_monitor_work_areas(app, &pip);
    let resolved = resolve_pip_geometry(saved_geometry, &monitors);

    let _ = pip.set_skip_taskbar(true);
    let _ = pip.set_always_on_top(true);
    win32::configure_pip_window_styles(&pip, opacity);
    win32::show_pip_without_focus(&pip, resolved);
}

pub fn hide_pip_window(app: &AppHandle) {
    if let Some(pip) = app.get_webview_window(PIP_WINDOW_LABEL) {
        win32::hide_pip_window(&pip);
    }
}

pub fn destroy_pip_window(app: &AppHandle) {
    if let Some(pip) = app.get_webview_window(PIP_WINDOW_LABEL) {
        let _ = pip.destroy();
    }
}

pub fn restore_and_focus_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if main.is_minimized().unwrap_or(false) {
            let _ = main.unminimize();
        }
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn collect_monitor_work_areas(app: &AppHandle, fallback: &WebviewWindow) -> Vec<MonitorWorkArea> {
    let probe = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .unwrap_or_else(|| fallback.clone());
    let primary_area = probe
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| *m.work_area());

    let monitors = probe.available_monitors().unwrap_or_default();
    monitors
        .into_iter()
        .map(|m| {
            let area = *m.work_area();
            let is_primary = primary_area.is_some_and(|p| {
                p.position.x == area.position.x
                    && p.position.y == area.position.y
                    && p.size.width == area.size.width
                    && p.size.height == area.size.height
            });
            MonitorWorkArea {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
                is_primary,
            }
        })
        .collect()
}
