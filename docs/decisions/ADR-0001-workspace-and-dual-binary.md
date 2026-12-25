# ADR-0001: Layered Cargo Workspace & Dual-Binary Windows Packaging

- **Status**: Accepted
- **Date**: 2026-12-25

## Context
AsteroIDE must deliver both a native Windows desktop experience (Tauri v2 WebView2, `D-002`) and clean stdio JSON-RPC servers (`mcp`, `permission-bridge`) invoked directly by external harnesses like Claude Code and Codex. On Windows, GUI executables compiled with `#![windows_subsystem = "windows"]` detach from standard console streams, breaking stdio MCP pipes, while console executables flash a terminal window when double-clicked.

## Decision
Organize the repository as a layered Cargo workspace (`Domain`, `Infrastructure`, `Application`, `Presentation`) producing two thin release binaries sharing 100% of core library crates:
- `asteroide.exe` (`asteroide-desktop`): Tauri v2 GUI app (`windows_subsystem = "windows"` in release) with `--mode radar|orchestrator` support.
- `asteroide-cli.exe` (`asteroide-cli`): Console binary for `mcp`, `permission-bridge`, `status`, `detect`, `ui --headless`, and `radar --headless`.

## Consequences
- Zero console flash on desktop launch; 100% deterministic stdio pipes for MCP and permission-bridge.
- Fast incremental compilation because domain, store, adapters, and radar crates compile independently of Tauri.
