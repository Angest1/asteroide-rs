# ADR-0007: Native Picture-in-Picture (PiP) Lifecycle & Isolated Win32 Helper

- **Status**: Accepted
- **Date**: 2026-12-25
- **Decisions**: `D-021`, `D-022`, `D-023`

## Context

AsteroIDE needs an enterprise-grade desktop Picture-in-Picture (PiP) Mini-HUD window (`label = "pip"`) in Tauri v2 (`2.13.1`) that floats above other applications when the main window is minimized, unfocused, or manually toggled, without stealing keyboard focus or cluttering the Windows taskbar / `Alt+Tab` switcher.

Tauri/tao on Windows (`tao 0.38.0`) removes taskbar entries via `ITaskbarList::DeleteTab` (`skip_taskbar(true)`), which still leaves the window in `Alt+Tab`, and its `show()` path activates the window (`SW_SHOW`). Setting `WS_EX_TOOLWINDOW`, showing without activation (`SW_SHOWNOACTIVATE` + `SetWindowPos(..., SWP_NOACTIVATE)`), and setting true native window translucency (`WS_EX_LAYERED` + `SetLayeredWindowAttributes`) require narrow Win32 calls via `HWND`.

## Decision

1. **Workspace Lint Boundary (`D-021`)**:
   - Keep `unsafe_code = "forbid"` in the workspace lint table for all 9 core/library/server/CLI crates (`asteroide-domain`, `asteroide-store`, `asteroide-adapters`, `asteroide-workspace`, `asteroide-orchestrator`, `asteroide-radar`, `asteroide-server`, `asteroide-mcp`, `asteroide-cli`).
   - Override `asteroide-desktop` alone to `unsafe_code = "deny"` and isolate every `#[allow(unsafe_code)]` call inside a single audited module `crates/asteroide-desktop/src/pip_manager/win32.rs` with explicit `SAFETY` comments per Win32 call (`GetWindowLongPtrW`, `SetWindowLongPtrW`, `ShowWindow`, `SetWindowPos`, `SetLayeredWindowAttributes`).
   - Provide standard safe Tauri fallbacks on non-Windows platforms.
2. **Reusable Hidden Instance & Explicit State Machine**:
   - Maintain a single reusable `pip` WebviewWindow (`decorations = false`, `always_on_top = true`, `skip_taskbar = true`, min `300x160`, default `360x210`) toggled via `show`/`hide` to prevent cold WebView2 flicker.
   - Intercept `CloseRequested` on `pip` to hide and transition to `PipDismissed` (unless the app is shutting down); close `pip` cleanly when `main` closes so no orphan process remains.
   - Manage transitions (`MainActive`, `PipAuto`, `PipManual`, `PipDismissed`) in a pure, deterministic state machine with 200 ms debounce and explicit main↔pip focus-pair filtering to prevent focus loops.
3. **Persistence & Multi-Monitor Safety**:
   - Extend `AppPrefs` (`%LOCALAPPDATA%\AsteroIDE\prefs.json`, atomic writes) with `pip: PipPrefs` (`#[serde(default)]`, backward compatible with v1).
   - Validate saved `(x, y, width, height)` against live monitor `work_area()` rectangles before showing; fall back to bottom-right of primary monitor work area with a 16 px margin if off-screen or disconnected.
4. **Separate Tauri v2 Capability & Shared Read-Only Streams**:
   - Grant the `pip` window its own minimal capability file (`capabilities/pip.json`) scoped strictly to `windows: ["pip"]` (`core:window:allow-start-dragging`, `core:window:allow-outer-position`, `core:window:allow-outer-size`, `core:window:allow-inner-size`, `core:window:allow-hide`, `core:event:default`, `core:default`).
   - Serve a dedicated lightweight `pip.html?view=pip` view that reads an initial compact snapshot via narrow IPC (`get_pip_snapshot`) backed directly by `Arc<RadarService>` and `Arc<FeedService>`, and subscribes to the existing authenticated SSE streams only while visible.

## Consequences

- Zero focus stealing and zero `Alt+Tab` clutter on Windows, with smooth native idle opacity (85% idle → 100% on hover) and zero WebView2 transparent-resize glitches.
- All 9 non-desktop crates remain strictly `unsafe_code = "forbid"`.
- Zero duplicated file watchers, zero duplicated event buffers, and zero orphan processes.
