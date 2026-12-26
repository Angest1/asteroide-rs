# AsteroIDE — Design System & Visual Specification (`DESIGN.md`)

Authoritative design source of truth. Conflict order:
WCAG 2.2 AA accessibility > explicit task brief > `DESIGN.md`.

## Themes & Surface Tokens

AsteroIDE ships three full themes defined in `frontend/styles/tokens.css`:

1. **Cosmic Void (Default, dark)**:
   - Canvas: `--bg-deep: #07080d`, `--bg: #0D0E15`, `--sidebar: #11131f`, `--surface: #16192b`, `--surface-raised: #1d2138`
   - Primary Accent: Electric Blue `--accent: #60a5fa`, `--accent-strong: #93c5fd`, `--accent-soft: rgba(96, 165, 250, 0.16)`
   - Text: `--text: #f5f7fc` (contrast > 14:1 on `--bg`), `--text-soft: #d2d8eb`, `--muted: #929cb8` (>= 5.2:1 on `--surface`)
2. **Dark Gray (Classic Charcoal, dark)**:
   - Canvas `#161616`, surfaces `#1c1c1c`, Electric Violet accent `#a855f7`
3. **Light (Luminous, light)**:
   - Canvas `#f4f6f8`, surfaces `#ffffff`, Electric Blue accent `#2563eb`

## Provider Semantic Tokens (Orchestrator & Live Radar)

| Provider | Token | Hex (Dark) | Shape Cue (Non-Color Accessibility `DSN-00.5`) |
|---|---|---|---|
| Claude Code | `--claude` | `#fb923c` | Official logo (`vendor/lobe/`) |
| Codex | `--codex` | `#34d399` | Official logo (`vendor/lobe/`) |
| Antigravity / Gemini | `--gemini` | `#38bdf8` | Official logo (`vendor/lobe/`) |
| GitHub Copilot | `--copilot` | `#60a5fa` | Official logo (`vendor/lobe/`) |
| Cursor | `--cursor` | `#f472b6` | Official logo (`vendor/lobe/`) |
| OpenCode | `--opencode` | `#c084fc` | Official logo (`vendor/lobe/`) |
| AsteroIDE Orchestrator | `--orchestrator` | `#a855f7` | AsteroIDE mark (`/icon.svg`) |

## Live Telemetry Radar Tokens (`frontend/styles/radar.css`)

- **Edge Semantics**:
  - `Read` / `Search`: `--radar-edge-read` (`--info`, dashed line)
  - `Edit` / `Write`: `--radar-edge-write` (`--diff-add`, solid line + active packet)
  - `Delete`: `--radar-edge-delete` (`--diff-del`, dotted line)
  - `Exec` / `Command`: `--radar-edge-exec` (`--warning`, solid pulse)
  - `McpCall`: `--gemini` (cyan dash-dot line)
  - `ContextLoad`: `--muted` (subtle dotted line)
  - `ToolError`: `--diff-del` (dashed red error line)
  - `Collision` (>=2 sessions editing same canonical file in the same worktree within conflict window): `--radar-collision` (`#f87171` + `#fbbf24` dual pulsing halo + warning glyph)
  - `Delegates` (an agent launched another): `--accent` arc connecting parent session/span to subagent
  - `WaitingHuman` (`PermissionRequest`, `Elicitation`, `ask_question`): high-contrast amber border + icon + localized label (zero blinking dots), propagated consistently to Desktop Graph/KPIs, Native PiP, and Mobile PWA
- **6-Level Causal Graph & Waterfall Timeline**: intelligent column collapsing across Project -> Worktree -> Root Session (live active model pill) -> Subagents -> Tasks/Batches -> Resources & MCP Servers. Cronología renders a true parallel Waterfall timeline differentiating model time, tool execution, subagents, and `waiting_human` pauses.
- **Internationalization (`frontend/locales/en.json`, `frontend/locales/es.json`, `frontend/js/i18n.js`)**: `auto` default (OS/browser detection with `en.json` canonical fallback), instant live switcher in Settings (both Orchestrator and Radar), PiP, and Mobile PWA, plus extensible community locales loaded from `<appDataDir>/locales/*.json`; Rust emits only stable semantic codes (`running`, `thinking`, `waiting_human`, `background`, `completed`, `failed`, `compacted`, `model_switched`, `permission_denied`, `truncated`, `turn_failed`, `idle`).
- **Live chat (`frontend/styles/radar-feed.css`)**: list of conversations on the left, messages on the right. User text in a bubble, answers as plain markdown, thoughts and actions as one-line disclosures; consecutive actions share one line. It follows the end until the reader scrolls up, and never shows a control that writes to a project.
- **Unified floating left panel (`frontend/styles/radar-inspector.css`, `frontend/styles/radar-live-chat.css`)**: single card-only panel anchored on the left over the canvas (transparent backdrop, zero solid strip, never a right-side column) with tabs `Chat`, `Actividad`, `Lista`, `Fuentes` (`Chat` active by default). The graph frames its cards beside it (`inset.left`), and its toggle cycles 3 modes: `Fijo` (always visible), `Auto` (fades after 12 s idle and wakes on new activity or left-edge hover), and `Oculto`. Scrollbars stay hidden at rest and appear temporarily only while actively scrolling.
- **Beat of the cards**: a project, agent or file card beats twice only for a new action, a call that starts or a new collision. No card beats on a clock; a live agent is told by its border and its phase.
- **Top of the radar (`frontend/styles/radar-summary.css`)**: the view comes first. The summary is one bar of 52 px split by thin lines, and what does not fit opens under each figure (pointer or focus). The filters are one line; a provider without agents is only its logo.
- **Commands**: show first what the agent says the command is for, when its log has it, and then the command itself.
- **Scrollbars**: only the one in `base.css` (thumb, no track). Never set `scrollbar-width: thin` or `scrollbar-color`: Chromium then drops that style and draws the system one.
- **Views**: six tabs (Grafo, Estaciones, Cronología, Colisiones, Registro, Chat) and a "Más vistas" menu for the rest. Interface text is Spanish.
- **Provider colors** identify by logo or dot, never as text color: the text keeps the contrast of the theme.
- **Native Picture-in-Picture Mini-HUD (`frontend/pip.html`, `frontend/styles/pip.css`)**: compact floating desktop overlay (`360x210` physical px, min `280x150`, max `640x440`) with a single draggable topbar (`data-tauri-drag-region` scoped strictly to `.pip-summary`, never wrapping action buttons) showing active agent count and global status (`Trabajando`, `En espera`, `Error`) using icon + text (never color alone, no blinking dots). Main body renders the live `RadarGraphCanvas` with auto-framing plus a 2-line Live Chat Feed strip (`Grafo + Chat` default), with a hover-revealed switcher for `Solo Grafo` and `Solo Chat` (featured active agent + 4 feed lines). Controls (`Vista`, `Reencuadrar`, `Fijar opacidad`, `Expandir`, `Cerrar`) reveal smoothly on hover/focus-within (`opacity` + `transform` only, compositor-friendly, `prefers-reduced-motion` safe). Idle window translucency (85% default → 100% on hover/focus) uses native Win32 layered alpha on Windows with CSS fallback elsewhere.
- **Read-Only Mobile PWA (`frontend/mobile.html`, `frontend/styles/mobile.css`, `frontend/mobile.webmanifest`)**: vertical-first standalone PWA inheriting all three themes (`Cosmic Void`, `Dark Gray`, `Light`) with blocking `/theme.js` (zero theme flash). Features a sober topbar with icon + text connection state (`Conectado`, `Reconectando…`, `Sesión revocada`, zero blinking dots), fixed safe-area bottom navigation (`Radar`, `Chat en vivo`) with `>= 44×44px` touch targets, compact project/agent cards showing project-relative paths (`D-029`), collapsible `<details>` disclosures for `ThinkingSummary` and `ToolEvent`, provider/project filter chips, smart auto-scroll, and compositor-only shimmer skeletons (`prefers-reduced-motion` safe).
- **Desktop Remote Access Modal (`frontend/js/remote-controls.js`, `frontend/styles/remote-panel.css`)**: accessible via `#app-menu-btn` («Acceso remoto (móvil)…») and the subtle Radar topbar chip (`D-031`). Enters from `scale(0.95)` (`200ms ease-out`), groups loopback switch/port (`127.0.0.1:43110`), read-only Tailscale Serve status + copyable command, locally rendered SVG QR code with 120 s countdown, and paired sessions revocation controls without nested decorative borders.
- **Phase Badges**:
  - `Thinking`, `Exploring`, `Planning`, `Editing`, `Running`, `Reviewing`, `Waiting`, `Idle`, `Error` — each combines icon + text label + token color (never color alone).

## Typography & Motion (`DSN-00.5`, `DSN-00.6`)

- **UI Font**: System geometric sans (`Inter`, `Segoe UI`, `system-ui`, sans-serif) — bundled/system only, zero CDN requests (`DSN-00.10`).
- **Mono Font**: `JetBrains Mono`, `Cascadia Code`, `Consolas`, monospace (used for file paths, phase badges, timestamps, and command capsules).
- **Motion**:
  - Transitions animate compositor properties (`transform`, `opacity`) only; durations `--dur-1: 120ms`, `--dur-2: 200ms`, `--dur-3: 320ms`.
  - `@media (prefers-reduced-motion: reduce)` disables pulse rings, edge packet travel, and spring inertia while keeping all status badges, edge colors/styles, and collision indicators fully visible.
  - Frame budget: whatever moves on screen runs at 60 fps, focused or not; a still view draws nothing and hidden surfaces are paused. Save work by painting static layers once and caching measured text, never by lowering the frame rate.
  - Canvas animation loop automatically suspends when the Radar tab is hidden or idle.

## Accessibility & States (`DSN-00.5`, `DSN-00.9`)

- Every mode, view, and theme supports visible `:focus-visible` outlines, full keyboard operation (mode switcher `Ctrl+Shift+G`, zoom `+`/`-`/`0`, accessible node list for keyboard selection of graph nodes), and explicit **empty**, **loading**, **error**, and **long-content** states.
