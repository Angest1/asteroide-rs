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
| Claude Code | `--claude` | `#fb923c` | Hex ring + `CL` emblem |
| Codex | `--codex` | `#34d399` | Diamond badge + `CX` emblem |
| Antigravity / Gemini | `--gemini` | `#38bdf8` | Starburst ring + `AG` / `GM` emblem |
| GitHub Copilot | `--copilot` | `#60a5fa` | Wing badge + `CP` emblem |
| Cursor | `--cursor` | `#f472b6` | Cursor triangle + `CR` emblem |
| OpenCode | `--opencode` | `#c084fc` | Terminal brackets + `OC` emblem |
| AsteroIDE Orchestrator | `--orchestrator` | `#a855f7` | Orbit ring + `OR` emblem |

## Live Telemetry Radar Tokens (`frontend/styles/radar.css`)

- **Edge Semantics**:
  - `Read` / `Search`: `--radar-edge-read` (`--info`, dashed line)
  - `Edit` / `Write`: `--radar-edge-write` (`--diff-add`, solid line + active packet)
  - `Delete`: `--radar-edge-delete` (`--diff-del`, dotted line)
  - `Exec` / `Command`: `--radar-edge-exec` (`--warning`, solid pulse)
  - `Collision` (>=2 sessions editing same file within conflict window): `--radar-collision` (`#f87171` + `#fbbf24` dual pulsing halo + warning glyph)
- **Phase Badges**:
  - `Thinking`, `Exploring`, `Planning`, `Editing`, `Running`, `Reviewing`, `Waiting`, `Idle`, `Error` — each combines icon + text label + token color (never color alone).

## Typography & Motion (`DSN-00.5`, `DSN-00.6`)

- **UI Font**: System geometric sans (`Inter`, `Segoe UI`, `system-ui`, sans-serif) — bundled/system only, zero CDN requests (`DSN-00.10`).
- **Mono Font**: `JetBrains Mono`, `Cascadia Code`, `Consolas`, monospace (used for file paths, phase badges, timestamps, and command capsules).
- **Motion**:
  - Transitions animate compositor properties (`transform`, `opacity`) only; durations `--dur-1: 120ms`, `--dur-2: 200ms`, `--dur-3: 320ms`.
  - `@media (prefers-reduced-motion: reduce)` disables pulse rings, edge packet travel, and spring inertia while keeping all status badges, edge colors/styles, and collision indicators fully visible.
  - Canvas animation loop automatically suspends when the Radar tab is hidden or idle.

## Accessibility & States (`DSN-00.5`, `DSN-00.9`)

- Every mode, view, and theme supports visible `:focus-visible` outlines, full keyboard operation (mode switcher `Ctrl+Shift+R`, zoom `+`/`-`/`0`, accessible node list for keyboard selection of graph nodes), and explicit **empty**, **loading**, **error**, and **long-content** states.
