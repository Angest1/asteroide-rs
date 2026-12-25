# AsteroIDE

**Local multi-agent software engineering orchestrator and passive live agent telemetry radar, built in Rust and Tauri v2.**

AsteroIDE combines a zero-configuration observability radar for local AI coding agents, a native always-on-top Picture-in-Picture (PiP) Mini-HUD, and a configurable multi-agent SWE orchestrator with human and consensus gates — all running strictly locally with loopback authentication and zero external telemetry.

---

## Key Capabilities

### Live Multi-Provider Agent Radar
Monitor local AI coding sessions in real time without running the orchestrator. Open **Radar en vivo** from the top bar (`Ctrl+Shift+G`) or launch directly with `asteroide.exe --mode radar` / `asteroide-cli.exe radar`.

- **Passive, read-only observation across 6 local providers** (zero credential reads):
  - **Claude Code** (`~/.claude/projects/*/*.jsonl`)
  - **Codex** (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
  - **Antigravity / Gemini** (`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/*/.system_generated/logs/transcript.jsonl`)
  - **GitHub Copilot CLI** (`~/.copilot/session-state/*/events.jsonl` + `workspace.yaml`)
  - **Cursor** (`~/.cursor/projects/*/agent-transcripts/*/*.jsonl`)
  - **OpenCode** (`~/.local/share/opencode/opencode.db` opened `SQLITE_OPEN_READ_ONLY` + `storage/session_diff/*.json`, including OpenRouter and DeepSeek models)
  - Plus native **AsteroIDE Orchestrator** runs.
- **Interactive Multi-View Telemetry**: Neural dependency graph (`Workspaces → Agent Sessions → Files & Commands`), Stations, Timeline Matrix, File Collision Matrix, Telemetry Log, Live Chat Feed, plus 5 secondary views (Mind Map, Code Treemap, Sankey Flow, Cognitive Pulse, 3D Network).
- **Delegated CLIs & Subagents**: Detects child CLI processes (`agy -p`, `codex exec`, `claude -p`) and links them under the parent session that spawned them (`ADR-0005`).
- **Multi-Agent Collision Detection**: Flags files mutated concurrently by two or more active sessions within the conflict window.
- **Live Chat Feed (`Chat`, key `C`)**: Unified, read-only in-memory stream of user prompts, agent responses, provider-visible reasoning summaries, and tool calls across the last 24 hours with secret redaction (`ADR-0006`). Command output is never read or displayed (`D-011`, `D-018`).
- **Real Token Accounting**: Tracks historical and live token usage per provider, model, session, and day in the Metrics panel, `GET /api/usage`, and MCP tools (`radar_live`, `radar_session`, `radar_usage`). Headline totals exclude cache reads and display them separately.
- **Automatic Live Cleanup & Redacted SQLite History**: Finished commands leave the live canvas after 15 s, files after 45 s, and idle sessions after 60 s, while redacted history stays persisted in `%LOCALAPPDATA%\AsteroIDE\radar.db` (WAL mode, `foreign_keys = ON`, 30-day automatic retention pruning).

### Native Picture-in-Picture (PiP) Mini-HUD
Keep an unobtrusive floating monitor above your IDE, browser, or terminal while working in other applications (`ADR-0007`).

- **Configurable Triggers (with 200 ms debounce)**:
  - **Al minimizar** *(default)*: Appears automatically when the main window is minimized and hides when restored.
  - **Al cambiar de ventana**: Appears when switching focus to another application while ignoring `main ↔ pip` focus shifts to prevent focus loops.
  - **Manual**: Toggled on demand from the header PiP button or `Ctrl+Shift+P`.
- **Live Graph Canvas + Compact Feed**: Renders the interactive `RadarGraphCanvas` (Workspaces → Agent Sessions → Files & Commands, auto-framed) paired with a 2-line Live Chat Feed strip (`Grafo + Chat` default), with an instant hover switcher for **Solo Grafo** and **Solo Chat**.
- **Non-Focus-Stealing Windows Integration**: Runs as a reusable hidden borderless overlay (`360×210` physical px, min `280×150`, max `640×440`) with `WS_EX_TOOLWINDOW` (excluded from taskbar and `Alt+Tab`), `SW_SHOWNOACTIVATE` + atomic `SetWindowPos` presentation so typing in other apps is never interrupted, and native `WS_EX_LAYERED` idle translucency (default 85% idle → 100% on hover/focus, with a pin toggle for 100% solid).
- **Multi-Monitor Work-Area Safety**: Persists position and size atomically in `%LOCALAPPDATA%\AsteroIDE\prefs.json` and validates coordinates against live display work areas before showing — automatically relocating to the bottom-right corner of the primary display (16 px margin above the taskbar) if a secondary monitor is disconnected.
- **Zero Duplicated Watchers**: Hydrates from a lightweight Rust IPC snapshot (`get_pip_snapshot`) backed directly by the shared `RadarService` and `FeedService`, subscribing to the existing authenticated SSE streams only while visible.

### Multi-Agent SWE Orchestrator
Coordinate native CLI coding harnesses through an editable, schema-validated JSON pipeline (`config/orchestrator.json`).

- **Independent Configuration**: Decoupled profiles, agents, models, roles, stages, pipelines, and approval gates.
- **Human & Consensus Gates**: Separate from native harness auto-approval (`agents.<id>.autoApprove` is explicit opt-in).
- **Workspace Safety**: Isolated Git worktrees, file diff observability, rewind/undo checkpoints, and append-only SHA-256 hash-linked task audit logs (`audit.jsonl`).
- **Headless CLI & Stdio MCP Server**: Expose orchestrator and radar telemetry directly to external MCP clients via `asteroide-cli.exe mcp`.

---

## Binaries & Quick Start

Build and stage the release bundle into `dist-release/`:

```powershell
cargo build --release --workspace
.\scripts\stage-release.ps1
```

| Artifact | Subsystem | Usage |
|---|---|---|
| **`asteroide.exe`** (+ `WebView2Loader.dll`) | Native Windows desktop app (Tauri v2 / WebView2, no console window) | Keep `WebView2Loader.dll` beside `asteroide.exe`. Double-click to resume the last mode, or run `asteroide.exe --mode radar` / `asteroide.exe --mode orchestrator`. |
| **`asteroide-cli.exe`** | Console CLI, headless server & stdio MCP server | `asteroide-cli.exe mcp`, `asteroide-cli.exe radar`, `asteroide-cli.exe ui`, `asteroide-cli.exe status`, `asteroide-cli.exe radar-snapshot`, `asteroide-cli.exe permission-bridge` |

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+G` | Switch between Orchestrator and Live Radar |
| `Ctrl+Shift+P` | Toggle floating Picture-in-Picture (PiP) Mini-HUD |
| `F11` | Toggle full screen |
| `F` / `Esc` | Toggle Radar canvas focus mode / exit |
| `1`–`5`, `6`–`0` | Switch primary and secondary Radar views |
| `C` | Open Live Chat Feed in Radar |
| `L` | Toggle Live-only filter in Radar |
| `Ctrl+Shift+O` | Start a new Orchestrator chat |
| `Ctrl+Shift+F` | Search workspace files |

---

## Architecture & Security

### Workspace Layout
Strictly layered dependency flow (`Presentation → Application → Domain ← Infrastructure`):

```text
crates/
├── asteroide-domain        # Pure domain types, radar/feed models, sanitization, security invariants
├── asteroide-store         # Atomic JSON prefs, .orchestrator/ store, hash-linked audit, SQLite WAL radar DB
├── asteroide-adapters      # Native AgentAdapter integrations with allowlisted binaries (shell: false)
├── asteroide-workspace     # Path-contained workspace operations, Git diffs, worktrees, checkpoints
├── asteroide-orchestrator  # DAG stage runner, consensus/human gates, event bus
├── asteroide-radar         # Passive multi-provider trace scanners, process tracker, usage ledger, Live Chat Feed
├── asteroide-server        # Loopback-only Axum HTTP/SSE API with per-launch Bearer auth
├── asteroide-mcp           # Schema-validated stdio JSON-RPC MCP server
├── asteroide-cli           # Console entrypoint (mcp, radar, ui, status, permission-bridge)
└── asteroide-desktop       # Tauri v2 shell, narrow IPC bridge, PiP lifecycle manager
```

### Security Invariants
- **Memory & Lint Policy**: `unsafe_code = "forbid"` across all 9 core/library/server/CLI crates; `asteroide-desktop` uses `unsafe_code = "deny"` with `#[allow(unsafe_code)]` strictly isolated to `pip_manager/win32.rs` (`ADR-0007`). `serde_json/arbitrary_precision` remains disabled.
- **Loopback & Auth Boundary**: Embedded Axum binds strictly to `127.0.0.1` with a per-launch 256-bit Bearer token (delivered via IPC on desktop or URL fragment in browser CLI mode).
- **Hardened Tauri v2 Shell**: Strict CSP (`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'`), `withGlobalTauri: false`, per-window minimal capabilities (`capabilities/default.json` for `main`, `capabilities/pip.json` for `pip`), and narrow typed IPC commands.
- **Process & Data Hygiene**: Executable allowlist with argument arrays (`shell: false`), strict workspace path containment rejecting traversal and symlink escapes, zero reads of provider credential files, secret redaction prior to persistence or streaming, and atomic disk writes (`temp → sync_all → rename`).

---

## Development & Verification

```powershell
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
.\scripts\stage-release.ps1
node .agents/hooks/audit-rules.mjs --changed
```

All unit and end-to-end tests execute hermetically with `MockAdapter` and synthetic trace fixtures without calling live LLM APIs.
