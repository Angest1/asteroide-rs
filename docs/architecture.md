# AsteroIDE Rust — System Architecture

AsteroIDE is a **100% local, strictly read-only** desktop **Local Agent Radar & Inspector** (`ADR-0010`).

## Layer Topology (`Presentation -> Application -> Domain <- Infrastructure`)

- **Domain (`asteroide-domain`)**: Pure structs, serde schemas, Radar telemetry/graph/feed models, file change DTOs, secret redaction, path containment, executable allowlist, and credential denylist. Zero dependency on Axum, Tauri, SQLite, or process spawning.
- **Infrastructure**:
  - `asteroide-store`: SQLite WAL repository (`%LOCALAPPDATA%\AsteroIDE\radar.db`) for 30-day redacted telemetry & token ledger + atomic user preferences (`prefs.json`). Zero writes to user workspaces.
  - `asteroide-workspace`: Strictly read-only workspace explorer (file tree, file reader, parallel regex/text search, unified diff viewer) and read-only Git inspector (`rev-parse`, `status`, `diff`, `branch`, `log`, `show` via allowlist with `shell: false`).
- **Application**:
  - `asteroide-radar`: Passive multi-provider live trace collectors (Claude Code, Codex, Gemini/Antigravity, Copilot, Cursor, OpenCode) + OTLP/Hook/JSONL ingest + phase inference state machine + live graph builder + multi-agent collision detector + read-only in-memory Live Chat Feed (`FeedService`).
- **Presentation**:
  - `asteroide-server`: Loopback-only (`127.0.0.1`) Axum HTTP + SSE server (ephemeral API + Telemetry Hub on `127.0.0.1:4318`) with strict security headers and embedded static assets (`rust-embed`). Zero remote/PWA/WebSocket/QR/Tailscale surfaces.
  - `asteroide-mcp`: Strict stdio JSON-RPC 2.0 read-only MCP server exposing 3 Radar tools (`radar_live`, `radar_session`, `radar_usage`).
  - `asteroide-cli`: Console executable (`asteroide-cli.exe`) exposing `radar`, `hook-bridge`, `radar-snapshot`, `status`/`detect`, and `mcp`.
  - `asteroide-desktop`: Tauri v2 GUI executable (`asteroide.exe`) embedding the unified 3-panel Radar Inspector frontend, local desktop PiP window (`pip.html`), loopback servers, and 16 narrow read-only/desktop IPC commands (`DSK-01.4`).

## Structural Invariants

1. **Strictly Read-Only on User Projects**: No IPC command, HTTP route, or Rust function creates, modifies, or deletes user files, runs Git mutating commands, or spawns AI agent harnesses.
2. **No Shell Interpolation**: Read-only Git inspection resolves the `git` binary via the allowlist and runs with argument arrays and `shell: false` (`DSK-01.9`).
3. **Never Read Credential Stores or Command Output**: Collectors exclude credential/auth/token/cookie files (`auth.json`, `*cred*`, `*token*`, `*oauth*`, `*secret*`, `.sandbox-secrets`) and never read/store/display raw shell stdout (`D-011`, `D-034`).
4. **100% Loopback & Narrow IPC**: HTTP binds exclusively to `127.0.0.1`; never binds `0.0.0.0`, never serves remote views or QR codes.
5. **Memory Safety**: `unsafe_code = "forbid"` across all 7 non-desktop crates; `unsafe_code = "deny"` on `asteroide-desktop` with `#[allow(unsafe_code)]` restricted strictly to `pip_manager/win32.rs` (`ADR-0007`).

## Architecture Decision Records

- [ADR-0001](decisions/ADR-0001-workspace-and-dual-binary.md): Layered Cargo Workspace & Dual-Binary Windows Packaging
- [ADR-0002](decisions/ADR-0002-tauri-security-boundary.md): Tauri v2 Shell Hardening & Loopback Token Bridge
- [ADR-0003](decisions/ADR-0003-passive-radar-collectors.md): Passive Multi-Provider Radar Collectors & Redacted SQLite History
- [ADR-0005](decisions/ADR-0005-live-lifecycle-and-usage-ledger.md): Live Lifecycle, Delegated CLIs & Token Usage Ledger
- [ADR-0006](decisions/ADR-0006-live-chat-feed.md): Live Chat Feed (read-only, in memory)
- [ADR-0007](decisions/ADR-0007-native-pip-mini-hud.md): Native Desktop PiP Mini-HUD
- [ADR-0009](decisions/ADR-0009-telemetry-hub-and-i18n.md): Local Telemetry Hub (OTLP/Hooks) & Bilingual i18n
- [ADR-0010](decisions/ADR-0010-readonly-local-radar-inspector.md): Strictly Read-Only 100% Local Agent Radar & Inspector
- [ADR-0011](decisions/ADR-0011-usage-limits-and-status-panel.md): Usage Limits & Status Panel
