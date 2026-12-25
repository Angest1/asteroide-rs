---
id: radar-live-and-usage
type: gotcha
description: Traps of the radar data - provider field names, delegated CLIs, token totals and the snapshot contract of the views.
last_verified: 2026-12-25
anchors:
  - crates/asteroide-radar/src/parsers.rs
  - crates/asteroide-radar/src/processes.rs
  - crates/asteroide-radar/src/usage.rs
  - frontend/js/radar/radar-model.js
  - docs/decisions/ADR-0005-live-lifecycle-and-usage-ledger.md
---

- **Antigravity has three trace folders** (`antigravity`, `antigravity-cli`, `antigravity-ide`). The `agy` CLI writes only in the second. Calls use `args`, and long arguments are cut with `<truncated N bytes>`.
- **Tokens**: Codex and Copilot include cache reads in the input; Claude, OpenCode and Antigravity do not. The headline is input + cache write + output, without cache reads (user decision `D-010`).
- **Command output is never read** (user decision `D-011`): only the command, target, state and duration.
- **A paused Claude session can still be working**: a background command outlives the turn. The trace marks it with `toolUseResult.backgroundTaskId` and ends it with a `<task-notification>`; the shell started by the Claude process confirms it. Its arguments do not hold the command (it arrives by stdin). **Subagent traces have no `toolUseResult`**: only the text of the answer says it (`Command running in background with ID:`, `moved to the background (ID:`), the notice comes inside a longer `isMeta` note, and `SubagentHandback` is their end.
- **Graph views frame themselves** (user request) through `AutoFrame` in `radar-anim.js`: moving or zooming pauses it, the frame button resumes it.
- **Views read sessions through `normalizeSnapshot`**: the API says `id`/`currentPhase`, the events say `sessionId`/`phase`. File node ids are lowercase with `/` (`fileNodeId`).
- **Only one process collects** (`radar_lease`). To test next to an open app, set `ASTEROIDE_DATA_DIR` to another folder.
