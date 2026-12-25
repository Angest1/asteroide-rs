//! Picture-in-Picture (PiP) lifecycle manager for AsteroIDE Desktop (`ADR-0007`).
//!
//! Coordinates the reusable `"pip"` window, explicit state machine (`MainActive`, `PipAuto`,
//! `PipManual`, `PipDismissed`), debounced triggers, debounced geometry persistence, and
//! Win32 non-activating presentation with native layered idle opacity.

pub mod geometry;
pub mod snapshot;
pub mod state_machine;
pub mod win32;
mod window_ops;

use asteroide_store::{PipGeometry, PipPrefs, PipTriggerMode, PrefsStore};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use self::geometry::sanitize_geometry_for_save;
use self::state_machine::{PipAction, PipEvent, PipState, PipStateMachine};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const PIP_WINDOW_LABEL: &str = "pip";
pub const PIP_STATE_EVENT: &str = "pip://state";
pub const PIP_THEME_EVENT: &str = "pip://theme";
const GEOMETRY_SAVE_DEBOUNCE_MS: u64 = 350;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipStatusPayload {
    pub visible: bool,
    pub state: PipState,
    pub trigger_mode: PipTriggerMode,
    pub idle_opacity_pct: u8,
    pub idle_dim_enabled: bool,
}

struct PipInner {
    machine: PipStateMachine,
    prefs: PipPrefs,
    was_minimized: bool,
    hovered: bool,
    pending_geometry: Option<PipGeometry>,
}

pub struct PipManager {
    inner: Mutex<PipInner>,
    prefs_store: PrefsStore,
    debounce_gen: AtomicU64,
    save_gen: AtomicU64,
    shutting_down: AtomicBool,
}

impl PipManager {
    pub fn new(prefs_store: PrefsStore) -> Arc<Self> {
        let prefs = prefs_store.load_or_default().pip.sanitized();
        let trigger_mode = prefs.trigger_mode;
        Arc::new(Self {
            inner: Mutex::new(PipInner {
                machine: PipStateMachine::new(trigger_mode),
                prefs,
                was_minimized: false,
                hovered: false,
                pending_geometry: None,
            }),
            prefs_store,
            debounce_gen: AtomicU64::new(0),
            save_gen: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
        })
    }

    /// Pre-create the hidden reusable PiP window once during startup to avoid cold flicker.
    pub fn prewarm(&self, app: &AppHandle) {
        let opacity = {
            let guard = self.inner.lock().expect("pip lock");
            Self::effective_opacity(&guard)
        };
        let _ = window_ops::ensure_pip_window(app, opacity);
    }

    pub fn status(&self) -> PipStatusPayload {
        let guard = self.inner.lock().expect("pip lock");
        PipStatusPayload {
            visible: guard.machine.is_pip_visible(),
            state: guard.machine.state(),
            trigger_mode: guard.prefs.trigger_mode,
            idle_opacity_pct: guard.prefs.idle_opacity_pct,
            idle_dim_enabled: guard.prefs.idle_dim_enabled,
        }
    }

    fn effective_opacity(inner: &PipInner) -> u8 {
        if inner.hovered || !inner.prefs.idle_dim_enabled {
            100
        } else {
            inner.prefs.idle_opacity_pct.clamp(50, 100)
        }
    }

    /// Update persisted PiP trigger mode / idle opacity settings atomically.
    pub fn update_prefs(
        self: &Arc<Self>,
        app: &AppHandle,
        trigger_mode: Option<PipTriggerMode>,
        idle_opacity_pct: Option<u8>,
        idle_dim_enabled: Option<bool>,
    ) -> Result<PipStatusPayload, String> {
        let (mode_changed, opacity_to_apply) = {
            let mut guard = self.inner.lock().expect("pip lock");
            let mut changed_mode = None;
            if let Some(mode) = trigger_mode {
                if guard.prefs.trigger_mode != mode {
                    guard.prefs.trigger_mode = mode;
                    changed_mode = Some(mode);
                }
            }
            if let Some(pct) = idle_opacity_pct {
                guard.prefs.idle_opacity_pct = pct.clamp(50, 100);
            }
            if let Some(enabled) = idle_dim_enabled {
                guard.prefs.idle_dim_enabled = enabled;
            }
            let updated_pip = guard.prefs.clone().sanitized();
            guard.prefs = updated_pip.clone();
            let mut app_prefs = self.prefs_store.load_or_default();
            app_prefs.pip = updated_pip;
            self.prefs_store
                .save(&app_prefs)
                .map_err(|e| format!("No se pudo guardar la configuración PiP: {e}"))?;
            (changed_mode, Self::effective_opacity(&guard))
        };

        if let Some(pip) = app.get_webview_window(PIP_WINDOW_LABEL) {
            win32::set_pip_window_opacity(&pip, opacity_to_apply);
        }

        if let Some(mode) = mode_changed {
            self.dispatch(app, PipEvent::TriggerModeChanged(mode));
        } else {
            self.emit_status(app);
        }

        Ok(self.status())
    }

    /// Update hover state from the Mini-HUD so idle opacity smoothly returns to 100% on hover.
    pub fn set_hovered(&self, app: &AppHandle, hovered: bool) {
        let opacity = {
            let mut guard = self.inner.lock().expect("pip lock");
            if guard.hovered == hovered {
                return;
            }
            guard.hovered = hovered;
            Self::effective_opacity(&guard)
        };
        if let Some(pip) = app.get_webview_window(PIP_WINDOW_LABEL) {
            win32::set_pip_window_opacity(&pip, opacity);
        }
    }

    /// Forward theme changes from `main` to `pip` after validating against the known theme set.
    pub fn sync_theme(&self, app: &AppHandle, theme: &str) -> Result<(), String> {
        let clean = match theme.trim() {
            "cosmic" | "gray" | "light" => theme.trim(),
            _ => return Err("Tema no válido".into()),
        };
        let _ = app.emit_to(PIP_WINDOW_LABEL, PIP_THEME_EVENT, clean);
        Ok(())
    }

    /// Route Tauri window events for both `main` and `pip`.
    pub fn handle_window_event(self: &Arc<Self>, window: &tauri::Window, event: &WindowEvent) {
        let label = window.label();
        let app = window.app_handle();

        if label == MAIN_WINDOW_LABEL {
            self.handle_main_event(window, app, event);
        } else if label == PIP_WINDOW_LABEL {
            self.handle_pip_event(app, event);
        }
    }

    fn handle_main_event(
        self: &Arc<Self>,
        window: &tauri::Window,
        app: &AppHandle,
        event: &WindowEvent,
    ) {
        match event {
            WindowEvent::Resized(_) => {
                let minimized = window.is_minimized().unwrap_or(false);
                let edge = {
                    let mut guard = self.inner.lock().expect("pip lock");
                    if minimized != guard.was_minimized {
                        guard.was_minimized = minimized;
                        Some(minimized)
                    } else {
                        None
                    }
                };
                if let Some(is_min) = edge {
                    self.dispatch(
                        app,
                        if is_min {
                            PipEvent::MainMinimized
                        } else {
                            PipEvent::MainRestored
                        },
                    );
                }
            }
            WindowEvent::Focused(focused) => {
                if *focused {
                    self.inner.lock().expect("pip lock").was_minimized = false;
                    self.dispatch(app, PipEvent::MainFocused);
                } else if window.is_minimized().unwrap_or(false) {
                    let became_min = {
                        let mut guard = self.inner.lock().expect("pip lock");
                        let prev = guard.was_minimized;
                        guard.was_minimized = true;
                        !prev
                    };
                    if became_min {
                        self.dispatch(app, PipEvent::MainMinimized);
                    }
                } else {
                    self.dispatch(app, PipEvent::MainBlurred);
                }
            }
            WindowEvent::CloseRequested { .. } => self.shutdown(app),
            _ => {}
        }
    }

    fn handle_pip_event(self: &Arc<Self>, app: &AppHandle, event: &WindowEvent) {
        match event {
            WindowEvent::CloseRequested { api, .. } => {
                if !self.shutting_down.load(Ordering::SeqCst) {
                    api.prevent_close();
                    self.dispatch(app, PipEvent::PipDismissedByUser);
                }
            }
            WindowEvent::Focused(focused) => {
                self.dispatch(
                    app,
                    if *focused {
                        PipEvent::PipFocused
                    } else {
                        PipEvent::PipBlurred
                    },
                );
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                self.record_pip_geometry_debounced(app);
            }
            _ => {}
        }
    }

    pub fn dispatch(self: &Arc<Self>, app: &AppHandle, event: PipEvent) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let action = self.inner.lock().expect("pip lock").machine.handle(event);
        match action {
            PipAction::None => {}
            PipAction::CancelDebounce => {
                self.debounce_gen.fetch_add(1, Ordering::SeqCst);
                self.emit_status(app);
            }
            PipAction::ScheduleDebounce(delay_ms) => {
                let token = self.debounce_gen.fetch_add(1, Ordering::SeqCst) + 1;
                let manager = Arc::clone(self);
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    if manager.shutting_down.load(Ordering::SeqCst)
                        || manager.debounce_gen.load(Ordering::SeqCst) != token
                    {
                        return;
                    }
                    manager.dispatch(&app_handle, PipEvent::DebounceElapsed);
                });
            }
            PipAction::ShowPipNoActivate => {
                self.debounce_gen.fetch_add(1, Ordering::SeqCst);
                let (saved, opacity) = {
                    let mut guard = self.inner.lock().expect("pip lock");
                    guard.hovered = false;
                    (guard.prefs.geometry, Self::effective_opacity(&guard))
                };
                window_ops::show_pip_window(app, saved, opacity);
                self.emit_status(app);
            }
            PipAction::HidePip => {
                self.debounce_gen.fetch_add(1, Ordering::SeqCst);
                self.inner.lock().expect("pip lock").hovered = false;
                window_ops::hide_pip_window(app);
                self.emit_status(app);
            }
            PipAction::HidePipAndFocusMain => {
                self.debounce_gen.fetch_add(1, Ordering::SeqCst);
                self.inner.lock().expect("pip lock").hovered = false;
                window_ops::hide_pip_window(app);
                window_ops::restore_and_focus_main(app);
                self.emit_status(app);
            }
        }
    }

    /// Cleanly tear down PiP when `main` closes so no orphan process remains (`D-009`).
    pub fn shutdown(&self, app: &AppHandle) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.debounce_gen.fetch_add(1, Ordering::SeqCst);
        self.save_gen.fetch_add(1, Ordering::SeqCst);
        window_ops::destroy_pip_window(app);
    }

    fn emit_status(&self, app: &AppHandle) {
        let payload = self.status();
        let _ = app.emit_to(MAIN_WINDOW_LABEL, PIP_STATE_EVENT, &payload);
        let _ = app.emit_to(PIP_WINDOW_LABEL, PIP_STATE_EVENT, &payload);
    }

    fn record_pip_geometry_debounced(self: &Arc<Self>, app: &AppHandle) {
        let Some(pip) = app.get_webview_window(PIP_WINDOW_LABEL) else {
            return;
        };
        if !self
            .inner
            .lock()
            .expect("pip lock")
            .machine
            .is_pip_visible()
        {
            return;
        }
        let (Ok(pos), Ok(size)) = (pip.outer_position(), pip.outer_size()) else {
            return;
        };
        let Some(clean) = sanitize_geometry_for_save(PipGeometry {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        }) else {
            return;
        };

        {
            let mut guard = self.inner.lock().expect("pip lock");
            guard.prefs.geometry = Some(clean);
            guard.pending_geometry = Some(clean);
        }

        let token = self.save_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let manager = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(GEOMETRY_SAVE_DEBOUNCE_MS)).await;
            if manager.shutting_down.load(Ordering::SeqCst)
                || manager.save_gen.load(Ordering::SeqCst) != token
            {
                return;
            }
            let geometry = manager
                .inner
                .lock()
                .expect("pip lock")
                .pending_geometry
                .take();
            if let Some(geo) = geometry {
                let mut app_prefs = manager.prefs_store.load_or_default();
                app_prefs.pip.geometry = Some(geo);
                app_prefs.pip.geometry_v2 = true;
                let _ = manager.prefs_store.save(&app_prefs);
            }
        });
    }
}
