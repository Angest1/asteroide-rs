# ADR-0006: Live Chat Feed

- **Status**: Accepted
- **Date**: 2026-12-25
- **Decisions**: `D-017` to `D-020`; keeps `D-011`

## Context
The Radar shows what each agent does, not what it says. Following several agents means switching between their windows. ADR-0003 forbids storing external transcripts.

## Decision
1. **Read-only and in memory**: `asteroide-radar::feed` reads what each tool already saves on disk. Nothing is written to `radar.db`, to disk or to a provider folder. No network, no proxy, no credential store.
2. **One model**: `ChatFeedEvent` can only be built through one function, which redacts secrets and then truncates at 8 KB. The full redacted text (up to 200 KB) stays in a 16 MB cache for "ver más".
3. **Limits**: 500 events per session, 80 sessions, 48 MB in total. The least recently active session loses events first.
4. **One adapter per storage format** behind `ChatLogAdapter`. An adapter that finds nothing or an unknown format reports `unavailable` and never stops the others.
5. **Hybrid observation**: `notify` for local folders, plus a check of file sizes every 3 s, because Windows delays notifications of files kept open. WSL2 and network paths are only polled, from 1 s to 10 s depending on activity. Only running WSL distributions are read, so the feed never starts one.
6. **Tool calls**: they come from the parsers of the Radar, so session and call ids match the graph. The same call from the Radar and from the log is one event, and the Radar's data wins:
   - Same session and same call id: the same call. Two different ids: two calls.
   - When one side has no id: same session, same tool, compatible target and at most 3 s apart. Each log call absorbs one Radar call.
7. **On demand**: the reader starts when the feed is first opened and pauses 60 s after the last reader leaves. The MCP server never starts it.
8. **Access**: every route needs the launch token, in desktop and in browser mode. The console prints it after `#`, which a browser never sends to a server; the page removes it from the address bar and keeps it in `localStorage`.
9. **Cursor**: a conversation can be in both the IDE database and the CLI transcripts. The IDE one is kept, because it has times, and the other is skipped.

## Sources verified on disk (2026-12-25)

| Source | Location | Format | Notes |
|---|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` | JSONL | Thinking is often saved empty: then nothing is shown |
| Codex | `~/.codex/sessions/**/*.jsonl` | JSONL | Only `reasoning.summary`; `encrypted_content` is ignored |
| Antigravity, `agy`, Antigravity IDE | `~/.gemini/antigravity{,-cli,-ide}/brain/*/.system_generated/logs/transcript.jsonl` | JSONL | |
| Copilot CLI | `~/.copilot/session-state/*/events.jsonl` | JSONL | `reasoningText`; opaque blocks are ignored |
| Copilot in VS Code | `Code/User/workspaceStorage/*/chatSessions/*.jsonl` and `globalStorage/emptyWindowChatSessions` | JSONL of changes | Not SQLite: each line edits the previous state |
| Cursor CLI | `~/.cursor/projects/*/agent-transcripts/**/*.jsonl` | JSONL | No time per message: the time of the file is used and marked as approximate |
| Cursor IDE | `Cursor/User/globalStorage/state.vscdb` | SQLite WAL | Only `composerHeaders` and `cursorDiskKV`. `ItemTable` holds sign-in tokens and is never queried |
| OpenCode (and DeepSeek, OpenRouter) | `~/.local/share/opencode/opencode.db` | SQLite WAL | Tool output is removed inside SQLite |
| AsteroIDE | `.orchestrator/tasks/*/state.json` | JSON, replaced atomically | |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*.json` | JSON | **Assumed**, not present on this computer |

## Known limits
- WSL2 was tested only with synthetic folders: this computer has no distribution with agents. The list of running distributions is refreshed every 30 s, so a check can reach one that stopped in between.
- Copilot in VS Code saves the time of the request, not of each part: the rest is marked as approximate.
- The screen keeps at most 1,000 events; older ones of a conversation are seen by selecting it.
- A WAL database inside WSL may not open through its network path. The source is then reported as unavailable.
- A task run by AsteroIDE appears both as AsteroIDE and in the log of the CLI that did the work.
- An evicted full text can no longer be expanded; the first 8 KB stay.

## Rollback
Remove the feed routes and the "Chat" tab. There is no stored data to migrate.

## On the graph

The graph shows the same feed as an overlay (`radar-live-chat.js`). Both share `radar-feed-source.js`, and only the one on screen is connected. The purpose of a command comes from the log of the agent (`description`, `toolSummary`, `justification`); Codex rarely saves one, and then the command is shown. No text is generated and no tokens are spent.
