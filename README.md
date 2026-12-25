# AsteroIDE Rust (`asteroide-rs`)

> **Local Multi-Agent SWE Orchestrator + Passive Live Multi-Provider Agent Telemetry Radar**, refactored in Rust + Tauri v2 with `pingelo-skills` compliance built in.

## Executables (Ready to Use)

After `cargo build --release --workspace` and `.\scripts\stage-release.ps1` (staged inside `dist-release/`):

| Artifact | Role | Usage |
|---|---|---|
| **`asteroide.exe`** (+ `WebView2Loader.dll`) | Native Windows Desktop App (Tauri v2 / WebView2, no console window) | Keep `WebView2Loader.dll` next to `asteroide.exe`; double-click to open (remembers last mode), or `asteroide.exe --mode radar` / `asteroide.exe --mode orchestrator` |
| **`asteroide-cli.exe`** | Console CLI & clean stdio MCP / headless server | `asteroide-cli.exe mcp`, `asteroide-cli.exe radar`, `asteroide-cli.exe ui`, `asteroide-cli.exe status`, `asteroide-cli.exe radar-snapshot`, `asteroide-cli.exe permission-bridge` |

## Live Multi-Provider Radar Mode (Zero-Orchestrator)

Open **Radar en Vivo** from the top bar (`Ctrl+Shift+G`) or launch directly with `asteroide.exe --mode radar` (or `asteroide-cli.exe radar`).

`F11` fills the screen with the whole app. In the radar, `F` (or the button on the canvas) keeps only the canvas and the side panel; `Esc` leaves.

- **Observes all 6 local AI agent providers passively (strictly read-only, zero credential reads)**:
  - **Claude Code** (`~/.claude/projects/*/*.jsonl`)
  - **Codex** (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`)
  - **Antigravity / Gemini** (`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/brain/*/.system_generated/logs/transcript.jsonl`)
  - **GitHub Copilot CLI** (`~/.copilot/session-state/*/events.jsonl` + `workspace.yaml`)
  - **Cursor** (`~/.cursor/projects/*/agent-transcripts/*/*.jsonl`)
  - **OpenCode** (`~/.local/share/opencode/opencode.db` opened `SQLITE_OPEN_READ_ONLY` + `storage/session_diff/*.json`)
  - Plus live **AsteroIDE Orchestrator** runs.
- **Interactive Telemetry Graph**: Workspaces → Agent Sessions (provider color/emblem, active pulse, inferred phase: `THINKING`, `EXPLORING`, `PLANNING`, `EDITING`, `RUNNING`, `REVIEWING`, `IDLE`) → Touched Files & Executed Commands, with animated action edges (`Read`, `Edit`/`Write`, `Command`, `Collision`).
- **Delegated CLIs and subagents**: `agy -p`, `codex exec`, `claude -p` and similar processes appear under the session that launched them (`ADR-0005`).
- **Live cleanup**: finished commands leave the live view after 15 s, files after 45 s and idle sessions after 60 s. The history keeps them.
- **Real token counters**: every provider's saved history plus live growth, in the Metrics panel, `GET /api/usage` and the MCP tools `radar_live`, `radar_session` and `radar_usage`. The headline leaves cache reads out. Cursor and Antigravity IDE save no counters.
- **Live chat (tab `Chat`, key `C`)**: what every agent and its user say, thoughts the provider already shows, and tool calls, in one read-only feed of the last 24 hours. It reads the local history of each tool, removes secrets and stays in memory. DeepSeek and OpenRouter appear through OpenCode. See [ADR-0006](docs/decisions/ADR-0006-live-chat-feed.md).
- **No command output**: the radar shows the command, file and duration, never the output.
- **Multi-Agent File Collision Detection**: Alerts immediately when 2+ sessions mutate the same file within the conflict window.
- **Redacted SQLite History (`%LOCALAPPDATA%\AsteroIDE\radar.db`)**: WAL mode, `foreign_keys = ON`, secret redaction before insert, 30-day automatic retention pruning, and manual clear with explicit confirmation.

## Architecture & Security Invariants

- Layered Cargo workspace: `asteroide-domain` ← `asteroide-store`, `asteroide-adapters`, `asteroide-workspace` ← `asteroide-orchestrator`, `asteroide-radar` ← `asteroide-server`, `asteroide-mcp`, `asteroide-cli`, `asteroide-desktop`.
- `unsafe_code = "forbid"` workspace-wide; `serde_json/arbitrary_precision` disabled.
- Loopback-only HTTP (`127.0.0.1`) with a per-launch 256-bit Bearer token (`asteroide-cli ui` and `radar` print an address that carries it; scripts send `Authorization: Bearer <token>`), strict CSP, and 4 narrow typed IPC commands (`get_runtime_bootstrap`, `pick_workspace_folder`, `set_last_mode`, `open_external_url`).
- Executable allowlist + `shell: false` for every native harness, Git operation, and check command; strict path containment; append-only SHA-256 hash-linked `audit.jsonl`.

## Verification Commands

```powershell
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
node .agents/hooks/audit-rules.mjs --all
node E:\Proyectos\pingelo-skills\.agents\install.mjs E:\Proyectos\asteroide-rs --check
```
