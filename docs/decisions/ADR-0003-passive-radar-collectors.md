# ADR-0003: Passive Multi-Provider Radar Collectors & Redacted SQLite History

- **Status**: Accepted
- **Date**: 2026-12-25

## Context
Users want real-time visual insight into what AI agents across 6 local providers are doing (phases, touched files, commands, multi-agent collisions) without running the orchestrator (`D-005`, `D-006`), plus multi-day queryable history (`D-007`, `D-008`).

## Decision
1. Implement read-only, allowlist-bounded collectors for Claude Code, Codex, Antigravity/Gemini, GitHub Copilot CLI, Cursor, OpenCode (`SQLITE_OPEN_READ_ONLY`), AsteroIDE EventBus, and optional workspace FS watchers.
2. Enforce a hard credential denylist (`auth.json`, `*cred*`, `*token*`, `*oauth*`, `*secret*`, `api-request-route`, `.sandbox-secrets`) at path and JSON-key level.
3. Redact secrets in memory (`redact_secrets`) before emitting SSE deltas or persisting structured metadata to `%LOCALAPPDATA%\AsteroIDE\radar.db` (SQLite WAL, `foreign_keys = ON`, `busy_timeout = 5000`, single writer actor, 30-day default auto-prune).
4. Never copy or store raw full external transcripts; store only bounded, redacted structured telemetry records.

## Consequences
- Zero interference with active external agent harnesses (no file locks, no writes to provider directories).
- Safe historical replay and collision detection across workspaces and days with bounded disk usage.
