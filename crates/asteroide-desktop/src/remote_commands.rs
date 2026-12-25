//! Narrow typed Tauri v2 IPC commands for opt-in Remote Access (`DSK-01.4`, `ADR-0008`).

use asteroide_server::tailscale_bridge::TailscaleStatus;
use tauri::State;

use crate::remote_manager::{PairingQrPayload, RemoteConfigPatch, RemoteStatusPayload};
use crate::DesktopRuntime;

#[tauri::command]
pub fn remote_get_status(state: State<'_, DesktopRuntime>) -> RemoteStatusPayload {
    state.remote.status()
}

#[tauri::command]
pub fn remote_set_enabled(
    enabled: bool,
    port: Option<u16>,
    state: State<'_, DesktopRuntime>,
) -> Result<RemoteStatusPayload, String> {
    state.remote.set_enabled(enabled, port)
}

#[tauri::command]
pub fn remote_update_config(
    patch: RemoteConfigPatch,
    state: State<'_, DesktopRuntime>,
) -> Result<RemoteStatusPayload, String> {
    state.remote.update_config(patch)
}

#[tauri::command]
pub async fn remote_detect_tailscale(
    state: State<'_, DesktopRuntime>,
) -> Result<TailscaleStatus, String> {
    Ok(state.remote.detect_tailscale_status().await)
}

#[tauri::command]
pub fn remote_generate_pairing_qr(
    allow_loopback_fallback: Option<bool>,
    state: State<'_, DesktopRuntime>,
) -> Result<PairingQrPayload, String> {
    state
        .remote
        .generate_pairing_qr(allow_loopback_fallback.unwrap_or(false))
}

#[tauri::command]
pub fn remote_revoke_session(
    session_id: String,
    state: State<'_, DesktopRuntime>,
) -> Result<RemoteStatusPayload, String> {
    state.remote.revoke_session(&session_id)
}

#[tauri::command]
pub fn remote_revoke_all_sessions(state: State<'_, DesktopRuntime>) -> RemoteStatusPayload {
    state.remote.revoke_all_sessions()
}
