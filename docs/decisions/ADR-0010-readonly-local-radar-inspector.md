# ADR-0010: Strictly Read-Only 100% Local Agent Radar & Inspector

- **Date**: 2026-12-25
- **Status**: Accepted (supersedes Orchestrator & Remote Access portions of `ADR-0004`, `ADR-0008`, `D-003`, `D-009`, `D-027`..`D-031`, `D-042`)

## Context

AsteroIDE evolved into a dual-mode application mixing an active agent orchestrator, a mobile PWA remote-access server (QR pairing + Tailscale bridge), and a passive multi-provider Live Agent Radar. Operating an active write/execution control plane and remote network endpoints widened the attack surface, created UI duplication (two modes, two chat views, floating inspector overlays), and introduced UX friction.

## Decision

Refactor AsteroIDE into a **100% local, strictly read-only** desktop application (**AsteroIDE — Local Agent Radar & Inspector** / **AsteroIDE — Radar e Inspector Local de Agentes**):

1. **Remove Orchestrator Execution & Write Surfaces (`D-043`, `D-046`, `D-047`)**:
   - Delete `crates/asteroide-orchestrator`, `crates/asteroide-adapters`, `config/*.json`, `.orchestrator/` task persistence, prompt composer, pipelines, roles, auto-approval, and all file/Git mutation commands.
   - Workspace crate topology narrows from 10 crates to 8 crates (`asteroide-domain`, `asteroide-store`, `asteroide-workspace`, `asteroide-radar`, `asteroide-server`, `asteroide-mcp`, `asteroide-cli`, `asteroide-desktop`).
   - Restrict `asteroide-workspace` Git commands to a strict read-only allowlist (`rev-parse`, `status`, `diff`, `branch`, `log`, `show`) executed with `shell: false`.
   - Trim `asteroide-mcp` strictly to 3 read-only Radar tools (`radar_live`, `radar_session`, `radar_usage`) and `asteroide-cli` to `radar`, `hook-bridge`, `radar-snapshot`, `status`/`detect`, and `mcp`.
2. **Remove Remote Access Infrastructure (`100% Loopback`)**:
   - Delete `mobile.html`, `mobile.webmanifest`, `remote-sw.js`, `sw.js`, `remote_server`, `remote_ws`, `remote_auth`, `tailscale_bridge`, `remote_manager`, `remote_commands`, and `qrcode`/`axum::ws` dependencies.
   - Bind HTTP listeners exclusively to `127.0.0.1` (ephemeral loopback API + local Telemetry Hub `127.0.0.1:4318`).
3. **Canvas-First Radar Interface with On-Demand Inspection (`D-024`, `D-039`..`D-041`, `D-044`, `D-045`)**:
   - **Full-Viewport Radar Main Screen**: Preserves the original full-screen Radar canvas experience with zero fixed sidebars compressing the center.
   - **Floating Translucent Left Panel (`#radar-inspector`)**: Restored card-only translucent overlay (`backdrop-filter: blur(8px)`, zero solid strip, `Fijo / Auto / Oculto` modes, auto-framing `inset.left`) with **Live Chat** active by default right beside the live graph, plus `Actividad` (with one-click «Abrir en Código» on file nodes), `Lista`, and `Fuentes`.
   - **Floating Translucent KPI HUD (`#radar-kpi-strip`)**: Compact metrics pills + un-squished `Tokens/día` heatmap + `Eventos/min` sparkline respecting `--radar-kpi-inset`, toggleable via `KPIs`.
   - **Unified Radar Topbar**: `AsteroIDE` brand, `Local • Solo lectura`, connection badge, natural view tabs (`Grafo`, `Estaciones`, `Cronología`, `Colisiones`, `Registro`, `Chat`, **`Código`**, `Más vistas ▾`), and global actions (Refresh, Export Markdown, Theme, local PiP, Fullscreen, Settings, Observability Overlay toggle).
   - **Integrated Read-Only `Código` Tab**: Dedicated project exploration view (`Explorador`, `Git` solo lectura with real commit history, `Buscador` without replace/overlap, `Proyecto activo` switcher) + tabbed `readonly` Code & Diff viewer.
   - **Floating Right Observability Drawer Overlay**: Closed by default (`backdrop-filter: blur(14px)` overlay, zero canvas squeeze) housing all 7 read-only tabs (`Métricas` with unified `k`/`M`/`B` formatter, `Agentes detectados`, `Actividad y eventos`, `Logs en vivo`, `Cambios de archivos`, `Procesos de terminal` obeying `D-011`/`D-034`, `Cambios y terminales`).
   - **Local Desktop PiP**: Retained via `pip.html` connected to the read-only Radar/Feed bus.

## Consequences

- **Zero mutation surface on user workspaces or external agent configs**: Only AsteroIDE's own `%LOCALAPPDATA%\AsteroIDE\prefs.json` and `radar.db` are written locally.
- **Negative route tests**: Automated server integration tests assert that all 15 removed write/remote endpoints return `404`/`405`.
- **Lean binary & clean codebase**: Fewer dependencies, zero dead orchestrator/remote code, modular files (<400 lines across refactored modules).
