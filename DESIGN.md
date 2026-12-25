# AsteroIDE — Design System & Visual Specification (`DESIGN.md`)

Authoritative design source of truth per `pingelo-skills` (`DSN-00.1`). Conflict order:
`DSN-00.5` (WCAG 2.2 AA accessibility) > explicit task brief > `DESIGN.md` > `ui-ux-core` / `ui-motion-ergonomics` / `ui-anti-slop-audit`.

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
  - `Collision` (>=2 sessions editing same file within conflict window): `--radar-collision` (`#f87171` + `#fbbf24` dual pulsing halo + warning glyph)
  - `Delegates` (an agent launched another): `--accent` arc on the left of the agent column
- **Live chat (`frontend/styles/radar-feed.css`)**: list of conversations on the left, messages on the right. User text in a bubble, answers as plain markdown, thoughts and actions as one-line disclosures; consecutive actions share one line. It follows the end until the reader scrolls up, and never shows a control that writes to a project.
- **Live chat on the graph (`frontend/styles/radar-live-chat.css`)**: on by default, the whole height of the left side, newest at the bottom. Logo, agent, project and time share one line in every row, and every message is shown whole. The graph frames its cards beside it (above it below 760 px). The buttons of a canvas sit at its top right. Choosing an agent leaves only its conversation. Its button goes through four modes: fixed, auto (fades out after 12 s without news and comes back with the next message; never while someone reads it), side panel, and off. The graph frames itself again in each one. Nothing in the chat changes at once: rows slide to their new place, new ones fade in with them and a list of actions grows line by line.
- **Beat of the cards**: a project, agent or file card beats twice only for a new action, a call that starts or a new collision. No card beats on a clock; a live agent is told by its border and its phase.
- **Side panel (`frontend/styles/radar-inspector.css`)**: one card for each type of item on the background, never a solid strip. Long lists show the first items and a «Ver todo» button. With the chat inside, it is one more tab and the panel moves to the left with the whole height below the top bar.
- **Top of the radar (`frontend/styles/radar-summary.css`)**: the view comes first. The summary is one bar of 52 px split by thin lines, and what does not fit opens under each figure (pointer or focus). The filters are one line; a provider without agents is only its logo.
- **Commands**: show first what the agent says the command is for, when its log has it, and then the command itself.
- **Scrollbars**: only the one in `base.css` (thumb, no track). Never set `scrollbar-width: thin` or `scrollbar-color`: Chromium then drops that style and draws the system one.
- **Views**: six tabs (Grafo, Estaciones, Cronología, Colisiones, Registro, Chat) and a "Más vistas" menu for the rest. Interface text is Spanish.
- **Provider colors** identify by logo or dot, never as text color: the text keeps the contrast of the theme.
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

- Every mode, view, and theme supports visible `:focus-visible` outlines, full keyboard operation (mode switcher `Ctrl+Shift+R`, zoom `+`/`-`/`0`, accessible node list for keyboard selection of graph nodes), and explicit **empty**, **loading**, **error**, and **long-content** states.
