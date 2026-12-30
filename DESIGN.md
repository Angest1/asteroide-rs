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
- **Internationalization (`frontend/locales/en.json`, `frontend/locales/es.json`, `frontend/js/i18n.js`)**: `auto` default (OS/browser detection with `en.json` canonical fallback), instant live switcher in Settings (both Orchestrator and Radar), PiP, and Mobile PWA, plus extensible community locales loaded from `<appDataDir>/locales/*.json`; Rust emits only stable semantic codes (`running`, `thinking`, `waiting_human`, `background`, `completed`, `failed`, `compacted`, `model_switched`, `permission_denied`, `truncated`, `turn_failed`, `idle`, `waiting_subagent`). No text is written outside the catalogs: labels are read when they are painted, never kept in a constant, and `tests/i18n-hardcoded.test.mjs` checks it.
- **Live chat (`frontend/styles/radar-feed.css`, `frontend/styles/radar-chat.css`, steps in `components.css`)**: conversations on the left, turns on the right. User text in a bubble; an agent turn is one message with its steps in order (text, thoughts, groups of actions). A finished turn folds everything before its final answer; a running one keeps its current group open, with a spinner, what it does and the time. What the user opens or closes wins over that. One conversation adds its header with the token total, the pinned request and the rail of requests. Commands left in the background have their own box at the end of the turn. It follows the end until the reader scrolls up.
- **Threads of the left chat (`chat-threads.js`, `D-080`, `D-087`..`D-090`)**: a rail in the color of the provider beside each bubble. The header has the agent, its model and «Subagente · project» (`D-091`). Only when the card right above is of the same task (after a pause, or after one of its subagents) a second line says «↳ continúa: …». A subagent is indented only under a card of its own task (`D-092`). A tooltip says what the click does, and one that repeats what is in sight is not shown (`D-093`). Bubbles in a row are one piece only within the same minute, so a card never holds more than the time it shows (`D-094`), and the pointer or the focus lights up the whole task. An action takes 2 lines at most and a command opens the right drawer (`D-078`); a run shows its last 3 and folds the rest, never one still working (`D-079`). The full chat has none of this: a turn is already one card.
- **Colour of an agent icon in the list of conversations**: colour only while the agent is active, grey otherwise; the text also says «en vivo» and how many commands it left in the background. Active ones always go first. Order and filters live in the funnel button beside «Todas (N)», with a dot when they are not the default ones.
- **Log table (`frontend/styles/radar-log.css`)**: never scrolls sideways. It follows the width of its panel (container query): 7 columns, 6 without the phase under 1040 px, one card per event under 800 px.
- **Canvas views**: a tooltip is placed 14 px from the pointer, on its other side at an edge (`tooltipPlace`). The collisions matrix sits in the middle and grows with its rows and columns (`couplingLayout`). The graph, the mind map and the 3D net frame themselves in the room that the side panels leave (`freeArea`, `setInset`). Over them, the usage card (`usage-strip.js`, `D-075`..`D-077`) shows a logo and two bars for each provider, as tall as the tabs of the panel; each provider shows more or less by its own width (container query) and the views start below it (`inset.top`). The buttons at the bottom are 30 px high and hug their icon and text; their click area reaches 44 px in height without being drawn.
- **Unified floating left panel (`frontend/styles/radar-inspector.css`, `frontend/styles/radar-live-chat.css`)**: single card-only panel anchored on the left over the canvas (transparent backdrop, zero solid strip) with tabs `Chat`, `Agentes`, `Uso`, `Actividad`, `Lista` (`Chat` active by default). The graph frames its cards beside it (`inset.left`), and its toggle cycles 3 modes: `Fijo` (always visible), `Auto` (fades after 12 s idle and wakes on new activity or left-edge hover), and `Oculto`. Scrollbars stay hidden at rest and appear temporarily only while actively scrolling.
- **Floating right contextual drawer (`frontend/styles/radar-right-drawer.css`, `frontend/js/radar/radar-right-drawer.js`)**: non-blocking translucent panel anchored on the right over the canvas (`480px` default, resizable `340px–780px` via left drag handle, persisted in `localStorage`) that opens when clicking any graph node, file, or item in Live Chat, Full Chat, Activity, List, or Collision Banner—without switching the left panel away from Chat. Provides an inline syntax-highlighted Code & Diff viewer with in-file search, navigation back stack (`Volver`), clickable touched files / Git changes, and «Abrir en Código» handoff. Automatically adjusts `inset.right` on the graph canvas, and swaps cleanly with the Observability drawer so two right panels never overlap. It belongs to the view it was opened from: changing the view closes it. Agents, projects and commands are built once and then updated in place (`radar-live-pane.js`): news of the radar never replay the entrance, show «loading» again or lose the scroll.
- **Beat of the cards**: a project, agent or file card beats twice only for a new action, a call that starts or a new collision. No card beats on a clock; a live agent is told by its border and its phase.
- **Top of the radar (`frontend/styles/radar-summary.css`, `frontend/js/radar/radar-header.js`)**: two bars of 40 px and nothing over the graph (`D-061`..`D-066`). The first is the title bar of the window: brand with the connection dot, views, actions and window buttons; its empty space moves the window. The second has the filters on the left and the 12 figures on the right, each with its own icon. What does not fit opens under each figure (pointer or focus). `data-fit` says how much room there is and is measured, never a breakpoint: provider names go first, then the icons beside the names, then the names, then the filters fold into one button. No figure is hidden. A view that does not use the filters hides them with `visibility`, never `display`: their room is part of the measure, and without it the names would come and go with each view. There is no footer: each key is in the hint of its button.
- **Commands**: show first what the agent says the command is for, when its log has it, and then the command itself.
- **Scrollbars**: only the one in `base.css` (thumb, no track). Never set `scrollbar-width: thin` or `scrollbar-color`: Chromium then drops that style and draws the system one.
- **Views**: seven tabs (Grafo, Estaciones, Cronología, Colisiones, Registro, Chat, Código) and a "Más vistas" menu for the rest. Interface text is Spanish.
- **Provider colors** identify by logo or dot, never as text color: the text keeps the contrast of the theme.
- **Native Picture-in-Picture Mini-HUD (`frontend/pip.html`, `frontend/styles/pip.css`)**: compact floating desktop overlay (`360x210` physical px, min `280x150`, max `640x440`) with a single draggable topbar (`data-tauri-drag-region` scoped strictly to `.pip-summary`, never wrapping action buttons) showing active agent count and global status (`Trabajando`, `En espera`, `Error`) using icon + text (never color alone, no blinking dots). Main body renders the live `RadarGraphCanvas` with auto-framing plus a 2-line Live Chat Feed strip (`Grafo + Chat` default), with a hover-revealed switcher for `Solo Grafo` and `Solo Chat` (featured active agent + 4 feed lines). Controls (`Vista`, `Reencuadrar`, `Fijar opacidad`, `Expandir`, `Cerrar`) reveal smoothly on hover/focus-within (`opacity` + `transform` only, compositor-friendly, `prefers-reduced-motion` safe). Idle window translucency (85% default → 100% on hover/focus) uses native Win32 layered alpha on Windows with CSS fallback elsewhere.
- **Read-Only Mobile PWA (`frontend/mobile.html`, `frontend/styles/mobile.css`, `frontend/mobile.webmanifest`)**: vertical-first standalone PWA inheriting all three themes (`Cosmic Void`, `Dark Gray`, `Light`) with blocking `/theme.js` (zero theme flash). Features a sober topbar with icon + text connection state (`Conectado`, `Reconectando…`, `Sesión revocada`, zero blinking dots), fixed safe-area bottom navigation (`Radar`, `Chat en vivo`) with `>= 44×44px` touch targets, compact project/agent cards showing project-relative paths (`D-029`), collapsible `<details>` disclosures for `ThinkingSummary` and `ToolEvent`, provider/project filter chips, smart auto-scroll, and compositor-only shimmer skeletons (`prefers-reduced-motion` safe).
- **Desktop Remote Access Modal (`frontend/js/remote-controls.js`, `frontend/styles/remote-panel.css`)**: accessible via `#app-menu-btn` («Acceso remoto (móvil)…») and the subtle Radar topbar chip (`D-031`). Enters from `scale(0.95)` (`200ms ease-out`), groups loopback switch/port (`127.0.0.1:43110`), read-only Tailscale Serve status + copyable command, locally rendered SVG QR code with 120 s countdown, and paired sessions revocation controls without nested decorative borders.
- **Phase Badges**:
  - `Thinking`, `Exploring`, `Planning`, `Editing`, `Running`, `Reviewing`, `Waiting`, `Idle`, `Error` — each combines icon + text label + token color (never color alone).

## Agents and Usage Tabs (`D-049`..`D-058`, `frontend/styles/radar-status.css`)

- **Left panel order**: Chat, Agents, Usage, Activity, List. Sources and their switches are in Settings, «Fuentes y límites».
- **Agents**: whoever waits for a person goes first, with a `--warning` outline, an icon and words, and a count on the tab seen from any other. The character sits beside the name; action, phases and facts use the full width. A spinner goes before the step in progress of a working agent. Its images are one line of thumbnails with previous/next buttons (only when they do not fit), the latest on the right and in view, the same order as the image viewer. The roadmap folds and remembers it.
- **Tree** (`agent-tree.js`, `D-083`..`D-086`): under the card of an orchestrator, one row per agent it launched, joined by a line, with its character in miniature, its phase and time; it unfolds into the rest of its card. The finished ones share the last row. A group goes by its orchestrator and goes up when any of its agents waits for a person.
- **Phase bar** (`segments.js`): one piece per step or phase, never one solid bar. Done `--diff-add`, running the provider colour, review `--warning`, left neutral; always with `done/total`. The graph draws the same bar in the card of an agent with a plan, under its current step; that card is 36px taller and the others keep their size.
- **Usage cards** (`usage-tiles.js`): one card per provider, most urgent first, with two gauges side by side: short window (`--accent`) and long window (violet; blue in the gray theme), each with its name and time to its reset. Bars by default or rings (`asteroide.usageView` keeps the choice). A warning names its window. All providers fit without scrolling from 1366×720; a card opens the detail of its provider in place of the list.

- **Bars**: 8px track, only `transform` moves. They show what is **left**, from 100 to 0 (`D-059`), and the figure always says it: «queda 63 %», «63 % left». Tone `ok` (`--accent`) above 25 % left, `warn` (`--warning`) from 25 %, `full` (`--danger`) from 10 %; nothing left tints the empty track. The last two always carry an alert icon and words. A 2px `--text` mark shows how much time of the window is left: a bar shorter than it is being spent too fast. A line with a sample of the mark says so under the bars, and the hint of each bar gives both figures.
- **Estimate**: striped fill, dashed «Estimado» badge, `≈` and its margin (a range when the margin is over 25 points). It never looks like an official figure.
- **Restarted window**: empty bar and `—`, never `0 %` nor the old percentage.
- **Charts**: one series per plot, 2px `--accent` line, the line breaks when the window restarts, value under the pointer, and a summary in `aria-label`.
- **Characters** (`mascot.js`, `agent-traits.js`): the official logo of the provider, never redrawn, recoloured or distorted at rest, on a stage. Around it, in pixels and ours: an accessory per session (a hard hat for subagents) and an object for the phase. The movement depends on the phase. `aria-hidden`; the card says provider and phase in words.
- **Motion**: what arrives slides or pops in, what is pushed aside slides, what runs turns or shines. Only `transform` and `opacity` loop, and reduced motion stops all of it.

## Settings Window (`D-057`, `frontend/js/settings-dialog.js`, `frontend/styles/settings.css`)

- One window opened by the gear: sections on the left, one at a time on the right, title and explanation on top. No menu and no second dialog for settings.
- A setting is a row: name and hint on the left, control on the right. Cards use the width in columns; a section should not need scrolling at 1366×768.
- A section that does not apply (PiP in a browser) is hidden, not disabled. What deletes something is in «Datos y privacidad» and asks first.

## Typography & Motion (`DSN-00.5`, `DSN-00.6`)

- **UI Font**: System geometric sans (`Inter`, `Segoe UI`, `system-ui`, sans-serif) — bundled/system only, zero CDN requests (`DSN-00.10`).
- **Mono Font**: `JetBrains Mono`, `Cascadia Code`, `Consolas`, monospace (used for file paths, phase badges, timestamps, and command capsules).
- **Motion**:
  - Transitions animate compositor properties (`transform`, `opacity`) only; durations `--dur-1: 120ms`, `--dur-2: 200ms`, `--dur-3: 320ms`.
  - `@media (prefers-reduced-motion: reduce)` disables pulse rings, edge packet travel, and spring inertia while keeping all status badges, edge colors/styles, and collision indicators fully visible.
  - Bars ↔ rings (`usage-motion.js`): the plate of the switch slides, each gauge fades in and fills again from 0, and the cards slide to their new place.
  - The character of an agent (`mascot.js`, `mascot-canvas.js`, `agent-mark.js`) stands for it in every view, with the same accessory in all. It moves where it says what the agent does now (graph, mind map, 3D, stations, lists, right panel); in rows that are history or drawn on demand (messages, timeline, collisions) it stays still. What names a provider and not an agent (filters, limits, totals) keeps the plain logo.
  - Agents tab (`agents-motion.js`): an agent at work keeps its place, only a change of state moves a card; cards that change place travel to it, what a line pushes slides, a card that leaves fades out; opening the tab staggers the cards by 45 ms and what is under a fold slides to make room for it.
  - Beats and rings around a card take its size from `cardBox()`, in the same transform as the card.
  - Frame budget: whatever moves on screen runs at 60 fps, focused or not; a still view draws nothing and hidden surfaces are paused. Save work by painting static layers once and caching measured text, never by lowering the frame rate.
  - Canvas animation loop automatically suspends when the Radar tab is hidden or idle.

## Accessibility & States (`DSN-00.5`, `DSN-00.9`)

- Every mode, view, and theme supports visible `:focus-visible` outlines, full keyboard operation (mode switcher `Ctrl+Shift+G`, zoom `+`/`-`/`0`, accessible node list for keyboard selection of graph nodes), and explicit **empty**, **loading**, **error**, and **long-content** states.
