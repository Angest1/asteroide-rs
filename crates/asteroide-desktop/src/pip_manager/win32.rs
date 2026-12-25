//! Platform-specific PiP window styling and non-activating presentation (`ADR-0007`, `D-026`).
//!
//! On Windows, applies `WS_EX_TOOLWINDOW` (omits the PiP from Alt+Tab and taskbar),
//! `WS_EX_LAYERED` (true native alpha translucency without WebView2 transparency flicker),
//! atomic `SetWindowPos(..., SWP_NOACTIVATE | SWP_SHOWWINDOW)` for exact physical sizing
//! without DPI inflation or focus stealing, and direct `ShowWindow(SW_HIDE)` so hiding
//! always succeeds even when `tao`'s internal `WindowFlags::VISIBLE` is out of sync.
//!
//! Non-Windows targets fall back cleanly to standard Tauri window APIs with zero `unsafe`.

use asteroide_store::PipGeometry;
use tauri::WebviewWindow;

/// Configure the PiP window's native tool-window and layered-alpha styles once after creation.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn configure_pip_window_styles(window: &WebviewWindow, initial_opacity_pct: u8) {
    use windows::Win32::Foundation::COLORREF;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
        GWL_EXSTYLE, HWND_TOPMOST, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
        SWP_NOSIZE, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_TOOLWINDOW,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };

    // SAFETY: `hwnd` is a valid live Win32 window handle owned by Tauri on this process.
    // We only toggle documented extended style bits (WS_EX_TOOLWINDOW, WS_EX_LAYERED,
    // clearing WS_EX_APPWINDOW) and commit the frame change without activating the window.
    unsafe {
        let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let updated = (current & !(WS_EX_APPWINDOW.0 as isize))
            | (WS_EX_TOOLWINDOW.0 as isize)
            | (WS_EX_LAYERED.0 as isize);
        if updated != current {
            let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, updated);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
        let alpha = opacity_pct_to_alpha(initial_opacity_pct);
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA);
    }
}

/// Show and position the PiP window at exact physical coordinates without stealing focus.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn show_pip_without_focus(window: &WebviewWindow, rect: PipGeometry) {
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_SHOWWINDOW,
        SW_SHOWNOACTIVATE,
    };

    let Ok(hwnd) = window.hwnd() else {
        let _ = window.show();
        return;
    };

    // SAFETY: `hwnd` is a valid live Win32 window handle owned by Tauri on this process.
    // `SetWindowPos` applies exact physical coordinates and size atomically with `HWND_TOPMOST`
    // and `SWP_NOACTIVATE`, followed by `SW_SHOWNOACTIVATE` so foreground focus never changes.
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            rect.x,
            rect.y,
            rect.width as i32,
            rect.height as i32,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}

/// Hide the PiP window immediately via Win32 `SW_HIDE`, bypassing `tao`'s cached visibility bit.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn hide_pip_window(window: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

    if let Ok(hwnd) = window.hwnd() {
        // SAFETY: `hwnd` is a valid live Win32 window handle owned by Tauri on this process.
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
    let _ = window.hide();
}

/// Update the native window opacity (`50..=100` percent) smoothly via `WS_EX_LAYERED`.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn set_pip_window_opacity(window: &WebviewWindow, opacity_pct: u8) {
    use windows::Win32::Foundation::COLORREF;
    use windows::Win32::UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA};

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let alpha = opacity_pct_to_alpha(opacity_pct);
    // SAFETY: `hwnd` is a valid layered Win32 window handle configured by `configure_pip_window_styles`.
    unsafe {
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA);
    }
}

#[cfg(not(windows))]
pub fn configure_pip_window_styles(window: &WebviewWindow, _initial_opacity_pct: u8) {
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_always_on_top(true);
}

#[cfg(not(windows))]
pub fn show_pip_without_focus(window: &WebviewWindow, rect: PipGeometry) {
    use tauri::{PhysicalPosition, PhysicalSize, Position, Size};
    let _ = window.set_size(Size::Physical(PhysicalSize::new(rect.width, rect.height)));
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(rect.x, rect.y)));
    let _ = window.set_always_on_top(true);
    let _ = window.show();
}

#[cfg(not(windows))]
pub fn hide_pip_window(window: &WebviewWindow) {
    let _ = window.hide();
}

#[cfg(not(windows))]
pub fn set_pip_window_opacity(_window: &WebviewWindow, _opacity_pct: u8) {}

/// Convert a safe percentage (`50..=100`) to a Win32 `LWA_ALPHA` byte (`128..=255`).
pub fn opacity_pct_to_alpha(pct: u8) -> u8 {
    let clamped = pct.clamp(50, 100) as u32;
    ((clamped * 255 + 50) / 100).min(255) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opacity_percent_maps_and_clamps_to_alpha_byte() {
        assert_eq!(opacity_pct_to_alpha(100), 255);
        assert_eq!(opacity_pct_to_alpha(85), 217);
        assert_eq!(opacity_pct_to_alpha(50), 128);
        assert_eq!(opacity_pct_to_alpha(0), 128);
        assert_eq!(opacity_pct_to_alpha(180), 255);
    }
}
