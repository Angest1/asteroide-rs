# AsteroIDE Rust — System Architecture

## Layer Topology (`Presentation -> Application -> Domain <- Infrastructure`)

- **Domain (`asteroide-domain`)**: Pure structs, serde schemas, DAG validator, consensus contracts, Radar telemetry/graph models, secret redaction, path containment, executable allowlist, and hash-linked audit verification. Zero dependency on Axum, Tauri, SQLite, or process spawning.
- **Infrastructure**:
  - `asteroide-store`: Atomic FS persistence for `.orchestrator/` tasks + SQLite WAL repository (`radar.db`) + atomic user prefs (`prefs.json`).
  - `asteroide-adapters`: `AgentAdapter` trait + 6 native harness adapters (Claude, Codex app-server, Gemini, OpenCode, Cursor, Copilot) + `MockAdapter` + safe `shell: false` subprocess runner.
  - `asteroide-workspace`: Workspace tree/file CRUD, parallel search/replace, unified diff engine, `notify` watcher, and non-destructive Git/worktree operations.
- **Application**:
  - `asteroide-orchestrator`: Control plane coordinator (pipeline runner, consensus engine, human/consensus/harness gates, correction loop, deterministic checks, checkpoints/rewind, chat commands, EventBus, metrics, recovery).
  - `asteroide-radar`: Passive multi-provider live trace collectors (allowlist + credential denylist), phase inference state machine, live graph builder, multi-agent collision detector, and historical replay query service.
- **Presentation**:
  - `asteroide-server`: Loopback-only (`127.0.0.1`) Axum HTTP + SSE server with unified security header middleware and embedded static assets (`rust-embed`).
  - `asteroide-mcp`: Strict stdio JSON-RPC 2.0 MCP server (modern + legacy) and Claude permission-bridge.
  - `asteroide-cli`: Console executable (`asteroide-cli.exe`) exposing `ui`, `radar`, `mcp`, `permission-bridge`, and `status`/`detect`.
  - `asteroide-desktop`: Tauri v2 GUI executable (`asteroide.exe`) embedding the frontend + loopback server + 4 narrow IPC commands.

## Structural Invariants & Known Traps

1. **No Shell Interpolation**: Every external binary (harnesses, `git`, check commands) is resolved via the allowlist and executed with `Command::new(abs_path).args(&argv)` (`shell: false`).
2. **Never Read Credential Stores**: Both orchestrator adapters and Radar collectors strictly exclude credential/auth/token/cookie files (`auth.json`, `.sandbox-secrets`, `api-request-route`, etc.).
3. **Separate Approval Domains**: Human/consensus gates never grant native harness tool approvals. `autoApprove` is strictly opt-in per harness.
4. **Loopback Only & Narrow IPC**: HTTP binds only to `127.0.0.1`; Tauri IPC never exposes generic shell, file, or SQL primitives (`DSK-01.4`).
5. **No `unsafe` Code**: Workspace sets `unsafe_code = "forbid"` across all crates.

## Architecture Decision Records

- [ADR-0001](decisions/ADR-0001-workspace-and-dual-binary.md): Layered Cargo Workspace & Dual-Binary Windows Packaging
- [ADR-0002](decisions/ADR-0002-tauri-security-boundary.md): Tauri v2 Shell Hardening & Loopback Token Bridge
- [ADR-0003](decisions/ADR-0003-passive-radar-collectors.md): Passive Multi-Provider Radar Collectors & Redacted SQLite History
- [ADR-0004](decisions/ADR-0004-orchestrator-compatibility.md): `.orchestrator/` & `config/*.json` Schema Compatibility
- [ADR-0005](decisions/ADR-0005-live-lifecycle-and-usage-ledger.md): Live Lifecycle, Delegated CLIs & Token Usage Ledger
- [ADR-0006](decisions/ADR-0006-live-chat-feed.md): Live Chat Feed (read-only, in memory)
