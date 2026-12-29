# ADR-0005: Live Lifecycle, Delegated CLI Detection and Usage Ledger

- **Status**: Accepted
- **Date**: 2026-12-25
- **Decisions**: `D-010` to `D-015`

## Context
The Radar watched `~/.gemini/antigravity` but the `agy` CLI writes to `~/.gemini/antigravity-cli`, so delegated work was invisible. Tool calls had no end, so finished commands stayed in the live graph. Token metrics only covered tasks run by AsteroIDE.

## Decision
1. **Lifecycle**: a tool call is stored as `running` with the provider's call id and closed by its result. Live snapshots keep running work plus a short linger. A session whose process is known to have ended is closed.
2. **Processes**: `sysinfo` lists processes read-only. Known CLIs are bound to their trace session, and to the nearest ancestor process that belongs to an agent session. A CLI without a trace still appears. Prompts taken from arguments are redacted and bounded.
3. **Usage ledger**: `usage_requests` in `radar.db` holds one row per model request, keyed by the provider's own id. Re-reading a file cannot count twice. It stores counters only, never content, and is not subject to the 30-day prune.
4. **Single collector**: a lease row lets one AsteroIDE process collect at a time; the others only read.
5. **No command output** is parsed, shown or stored (`D-011`).
- **Background commands**: a Claude command marked with `backgroundTaskId` stays open after its turn (`status = 'background'`) while the shell of that Claude process runs. It ends with its `<task-notification>`, or when the shell is gone.
- **Processes left behind** (`background.rs`, `D-073`): a finished command that contains `nohup`, `setsid`, `disown`, `Start-Process` or a trailing `&` returns to `background` while a process it left is alive. The link is the shell of the agent when it was seen; otherwise, an orphan process that started during that command. Only names, parents and start times of processes are used.

## Known limits
- Codex threads whose rollout was deleted only keep a total that includes cache reads. It is reported apart, never added to the headline.
- Cursor and Antigravity IDE do not record readable token counters locally. They are reported as unavailable, not as zero.
- Tasks run by AsteroIDE use the provider CLIs, so their tokens are already in the ledger and are not added again.

## Rollback
Schema version 2 only adds nullable columns and new tables, so earlier binaries keep working with the same database.
