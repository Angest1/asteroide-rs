# AsteroIDE Rust (`asteroide-rs`) — Requirements & Decision Log

## Scope

Refactor `E:\Proyectos\swe-orchestrator` (AsteroIDE) into a complete, standalone Rust + Tauri v2 desktop and CLI application at `E:\Proyectos\asteroide-rs`, keeping `E:\Proyectos\swe-orchestrator` untouched as read-only reference, and adding a passive multi-provider **Live Telemetry Radar** mode that visualizes live agent activity across providers without running the orchestrator.

## Decision Log

| ID | Topic | Decision | Discarded Alternative | Reason | Decided By | Date |
|---|---|---|---|---|---|---|
| D-001 | Target Repo & `pingelo-skills` | Create `E:\Proyectos\asteroide-rs`, `git init`, install `pingelo-skills` only in the new repo; keep `swe-orchestrator` untouched | `swe-orchestrator-rs`; installing in both repos | Clean greenfield workspace, zero risk to working TS repo | User | 2026-12-25 |
| D-002 | Executable & Shell | Native desktop app with Tauri v2 (WebView2 window) + CLI subcommands (`mcp`, `radar`, `status`, `permission-bridge`, `ui`) | Browser-only Axum binary; pure `egui`/`iced` GUI | Native desktop UX + full CLI/MCP automation | User | 2026-12-25 |
| D-003 | Functional Parity | Full parity with `swe-orchestrator` (6 native adapters, DAG pipeline, consensus, gates, correction loop, MCP, permission-bridge, observer/diffs, Git/worktrees, `.orchestrator/` compatibility, hash-linked audit, full UI) + Live Radar | Partial core refactor; Radar-only | Complete drop-in Rust replacement | User | 2026-12-25 |
| D-004 | Frontend Strategy | Port and evolve existing vanilla HTML/CSS/JS AsteroIDE frontend embedded in Tauri v2 (zero bundler), integrating Orchestrator <-> Radar switcher + `asteroide radar` direct launch | Rewrite in React/Svelte+Vite; separate second window | Zero bundler friction and full parity of existing ~17.3k LOC UI | User | 2026-12-25 |
| D-005 | Radar Data Sources | Observe all 6 local providers (Claude Code, Codex, Antigravity/Gemini, Copilot, Cursor, OpenCode) + orchestrator sessions + optional workspace FS watcher; strictly read-only, excluding credentials | Top 3 providers only; generic FS/process watcher | Full visibility of phases, tools, files, and commands across all tools | User | 2026-12-25 |
| D-006 | Radar Visual Graph | Interactive high-tech telemetry graph (Canvas 2D with zoom/pan, organic layered layout, animated packets, phase badges, multi-agent file collision alerts) + lateral inspector drawer & filters | Rigid Dagre top-down DAG; table-first dashboard | High-clarity real-time view of parallel agent work | User | 2026-12-25 |
| D-007 | Radar Persistence | Persist redacted structured telemetry metadata to local SQLite for multi-day history and replay | Memory-only window; path-only metadata | Multi-day auditability and replay without leaking secrets | User | 2026-12-25 |
| D-008 | Radar DB Location & Retention | Global per-user DB at `%LOCALAPPDATA%\AsteroIDE\radar.db` with 30-day default retention auto-prune + manual clear; keep `.orchestrator/` per-project compatible | Unlimited retention; portable DB beside exe | Covers all projects cleanly with bounded storage | User | 2026-12-25 |
| D-009 | Startup & Shutdown | Remember last used mode (default first run: Orchestrator with prominent Radar button; CLI flags override) and clean shutdown on window close (no hidden system tray daemon) | Always start in Radar; minimize to system tray | Predictable lifecycle and zero orphan processes | User | 2026-12-25 |
| D-010 | Token Headline | Headline total = fresh input + cache write + output; cache reads are shown separately | Everything summed, including cache reads | Cache reads dominate the figure (OpenCode: ~10.7B vs ~338M input) and hide real work | User | 2026-12-25 |
| D-011 | Command Visibility | Show the executed command (redacted) and its state; never read, show or store command output | Read output on demand; store output for 30 days | User preference; output may hold sensitive data | User | 2026-12-25 |
| D-012 | Live Cleanup | In live mode, finished commands, untouched files and ended sessions leave every visualizer automatically | Fixed 3-minute window for everything | The neural graph filled up with commands that had already finished | User | 2026-12-25 |
| D-013 | Radar UI Scope | Fix audit findings, keep the most useful views in front and move redundant ones to a secondary menu; delete none | Fix only; redesign and remove views | Less clutter without losing views | User | 2026-12-25 |
| D-014 | Delegated CLIs | Detect provider CLIs (such as `agy.exe`) started by another agent and link them to the session that launched them | Trace directories only | Delegated work was invisible in the Radar | User | 2026-12-25 |
| D-015 | Token History | Count every provider's full local history, then keep counting live; the ledger is not pruned after 30 days | Only tokens spent through AsteroIDE | Metrics must reflect real usage, past and future | User | 2026-12-25 |
| D-016 | Graph framing | Graph, mind map and 3D views frame every item by themselves as items come and go; moving or zooming pauses it until the frame button | Manual framing only | Everything stays in view whatever the amount | User | 2026-12-25 |
| D-017 | Feed: OpenRouter & DeepSeek | Read them from the OpenCode history and label the session with the API provider; no API client | Own HTTP client with key management; show them as unavailable | The app has no client or logger for them, and they only appear as models inside OpenCode | User | 2026-12-25 |
| D-018 | Feed: tool output | `D-011` also applies to the live chat feed: tool, command or file, state and duration, never the output | Output on demand; output always included | Output may hold data that redaction misses | User | 2026-12-25 |
| D-019 | Browser mode access | `asteroide-cli ui` and `radar` require a per-launch token on the whole API, delivered in the URL fragment | Token only on the feed; feed only on desktop | Any local program could read the chats | User | 2026-12-25 |
| D-020 | Feed: initial load | Load the end of the sessions of the last 24 hours, in memory only, up to 500 events per session | Only active sessions; only new messages | Gives context when the feed opens | User | 2026-12-25 |
| D-021 | PiP Win32 FFI vs `unsafe_code` | Allow narrowly scoped `#[allow(unsafe_code)]` ONLY inside `crates/asteroide-desktop/src/pip_manager/win32.rs` (`unsafe_code = "deny"` in `asteroide-desktop`; keep `unsafe_code = "forbid"` in all other 9 crates, documented in `ADR-0007`) for `WS_EX_TOOLWINDOW`, `SW_SHOWNOACTIVATE`, and `WS_EX_LAYERED` idle opacity | Strict `forbid` in all 10 crates using Tauri-only APIs (shows in Alt+Tab, no native window translucency) | Native non-focus-stealing PiP outside Alt+Tab with genuine idle translucency | User | 2026-12-25 |
| D-022 | PiP Auto-Trigger Scope | Automatic PiP triggers (`OnMinimize`, `OnBlur`) open PiP regardless of active view (Orchestrator or Radar) or whether agents are currently running, showing a clean «Sin agentes activos» state when idle | Radar-only trigger; active-agents-only trigger | Predictable desktop monitoring without surprises | User | 2026-12-25 |
| D-023 | Manual PiP Interaction | Manual PiP toggle (header button in Orchestrator & Radar, or `Ctrl+Shift+P`) shows/hides PiP in `PipManual` without minimizing `main`; trigger mode and idle opacity are configurable in Settings | Auto-minimize `main` on manual PiP open | Allows keeping both windows or toggling overlay freely | User | 2026-12-25 |
| D-024 | Radar Unified Left Panel | Replace dual left/right panels with one floating card-style panel always on the left (transparent backdrop, zero solid strip) holding all 4 tabs (`Chat`, `Actividad`, `Lista`, `Fuentes`), controlled by 3 modes (`Fijo`, `Auto`, `Oculto`) and scrollbars visible only while actively scrolling | Keep right-side solid inspector + separate left chat; 2-mode toggle without Auto | Consistent spatial anchor, zero background clutter, clean canvas | User | 2026-12-25 |
| D-025 | Radar Left Panel Anchor & Default Tab | Anchor the floating left panel inside the Radar stage below KPI/filter bars with `Chat` active by default; graph auto-frames cards to its right | Full-height sidebar beside KPIs; `Actividad` default | Keeps top telemetry full-width while framing graph cleanly | User | 2026-12-25 |
| D-026 | PiP Physical Sizing | Size PiP in exact physical pixels (`360×210` default, `280×150` min, `640×440` max) via atomic Win32 `SetWindowPos` and discard pre-v2 DPI-inflated geometries | Logical-pixel sizing inflated by Windows DPI scale; `320×190` | Compact ~19%×20% footprint on 1080p regardless of DPI scaling | User | 2026-12-25 |

## Technical Defaults (Declared, Not Asked)

- **Dual-binary Cargo workspace**: `asteroide.exe` (Tauri v2 GUI subsystem, zero console flash) + `asteroide-cli.exe` (console subsystem for clean stdio on `mcp`, `permission-bridge`, `status`, `--headless`).
- **Tauri security boundary**: Packaged frontend (`http://tauri.localhost`) under strict CSP (`DSK-01.1`), loopback-only Axum (`127.0.0.1:<ephemeral>`) protected by a per-launch 256-bit bearer token, and 4 narrow IPC commands (`get_runtime_bootstrap`, `pick_workspace_folder`, `set_last_mode`, `open_external_url`).
- **SQLite configuration**: `rusqlite` (`bundled`), WAL mode, `busy_timeout = 5000`, `foreign_keys = ON`, dedicated writer mutex/channel, covering indexes (`OPS-05.4`, `OPS-05.18`).
- **No `arbitrary_precision`**: Keep `serde_json/arbitrary_precision` disabled across the workspace (`OPS-05.2`).
- **Simulated tests only**: Unit and E2E tests run exclusively against `MockAdapter` and synthetic trace fixtures; zero live LLM API calls.

## Pending Third-Party Inputs

- None required for local build and execution. Code signing certificate (optional) is only needed if distributing signed Windows installers publicly (`desktop-release`).

## Acceptance Criteria

1. `pingelo-skills` installed and passing `--check` inside `E:\Proyectos\asteroide-rs`.
2. `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace` all pass with zero warnings/failures.
3. Both release executables (`asteroide.exe` and `asteroide-cli.exe`) build cleanly and pass live smoke tests (`status`, `mcp`, `radar --headless`, and Tauri desktop startup/shutdown).
4. Orchestrator maintains full feature and `.orchestrator/` + `config/*.json` compatibility with `swe-orchestrator`.
5. Live Radar operates completely independently without starting any orchestrator task, detects live sessions across the 6 providers (strictly read-only, never touching credential files), persists redacted events in `%LOCALAPPDATA%\AsteroIDE\radar.db`, detects multi-agent file collisions, and renders the interactive graph + inspector + historical replay.
