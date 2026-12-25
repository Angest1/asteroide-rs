# AsteroIDE Rust Architecture & Release Notes

- **Anchors**: `Cargo.toml`, `docs/architecture.md`, `docs/decisions/ADR-0001-workspace-and-dual-binary.md`, `crates/asteroide-radar/src/scanner.rs`, `crates/asteroide-desktop/src/main.rs`
- **Dual Binaries**: `asteroide.exe` (Tauri v2 WebView2 GUI, ephemeral loopback Axum + 256-bit Bearer token + 4 narrow IPC commands) and `asteroide-cli.exe` (console stdio for `mcp`, `permission-bridge`, `status`, `ui`, `radar`, `radar-snapshot`).
- **Windows Gotcha Fixed**: `read_json_bounded` strips leading UTF-8 BOM (`0xEF 0xBB 0xBF`) so PowerShell 5.1 edited configs never fail JSON deserialization.
- **Radar Privacy**: Allowlisted trace files only, credential denylist (`auth.json`, `.sandbox-secrets`, `api-request-route`), secret redaction before SQLite WAL persistence at `%LOCALAPPDATA%\AsteroIDE\radar.db` (30-day retention).
