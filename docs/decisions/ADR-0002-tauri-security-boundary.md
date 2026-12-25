# ADR-0002: Tauri v2 Shell Hardening & Loopback Token Bridge

- **Status**: Accepted
- **Date**: 2026-12-25

## Context
`desktop-app-hardening` (`DSK-01.1`..`DSK-01.16`) requires a strict CSP, packaged-only navigation, and narrow typed IPC commands with zero generic file/shell/SQL primitives. At the same time, the ported AsteroIDE vanilla frontend (`D-004`) communicates over ~80 REST/SSE endpoints.

## Decision
1. Tauri v2 serves packaged `frontend/` files with a strict CSP (`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'`).
2. `asteroide-desktop` spawns the loopback Axum server on `127.0.0.1:0` (ephemeral port) protected by a per-launch 256-bit random bearer token + strict origin validation.
3. Tauri IPC exposes exactly 4 narrow commands: `get_runtime_bootstrap`, `pick_workspace_folder`, `set_last_mode`, `open_external_url` (validating `https://`/`http://` only).
4. Navigation to external origins and popup windows are denied in the WebView handler.

## Consequences
- Preserves full REST/SSE API parity and headless browser compatibility while satisfying every `desktop-app-hardening` control.
- Local processes on the machine cannot call the Tauri loopback API without the ephemeral per-process bearer token.
