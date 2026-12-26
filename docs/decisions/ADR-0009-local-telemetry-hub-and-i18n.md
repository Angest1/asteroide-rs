# ADR-0009: Read-Only Local Telemetry Hub (OTLP + Hooks + `hook-bridge`) & Full ES/EN i18n

- **Status**: Accepted
- **Date**: 2026-12-25
- **Decisions**: `D-032`..`D-038`

## Context

AsteroIDE's Live Telemetry Radar previously inferred agent activity only from passive local trace files and OS process inspection. Modern agent harnesses (Claude Code, Codex CLI, Gemini CLI, Antigravity, VS Code / GitHub Copilot, Cursor) increasingly expose official, public, read-only observability via OpenTelemetry GenAI (OTLP/HTTP), lifecycle hooks, and MCP progress notifications. Additionally, all UI copy was hardcoded in Spanish.

## Decision

1. **Dedicated Read-Only Loopback Telemetry Server (`127.0.0.1:4318`, fallback `4319`)**:
   - Completely isolated from the Bearer-protected main API (`asteroide-server`) so write/orchestrator routes are never exposed on the telemetry port (`D-032`).
   - Serves OTLP/HTTP (`/v1/traces`, `/v1/metrics`, `/v1/logs`) in both `application/json` and `application/x-protobuf` (pure-Rust wire decoder, zero `prost`, bounded `flate2` gzip decompression capped at 4 MB) (`D-036`), plus non-blocking lifecycle hooks (`/hooks/{provider}`, `/hooks/mcp/progress`) responding `200 OK` immediately via bounded `tokio::sync::mpsc` enqueueing.
   - Optional local shared token (`X-Asteroide-Hook-Token` / `Authorization: Bearer`) disabled by default and toggleable in Settings (`D-033`).
2. **Silent Non-Blocking `asteroide-cli hook-bridge`**:
   - Reads bounded stdin JSON and posts directly over `TcpStream` to `127.0.0.1:<port>/hooks/<provider>` with a strict 500 ms deadline, always exiting `0` silently when AsteroIDE is closed or unreachable.
3. **Canonical Bus, 3-Tier Correlator & Windows/WSL2 Path Normalizer (`telemetry_hub`)**:
   - Unifies OTLP, hooks, optional local OTel JSONL files (`D-038`), and transcripts with deterministic priority correlation (`trace_id+span_id` -> `provider+session_id+tool_call_id` -> `provider+session_id+tool+window`), mandatory in-memory secret redaction, 8 KB content truncation, zero raw tool stdout persistence (`D-034`), and hybrid persistence (`D-037`).
4. **6-Level Causal Graph & `waiting_human` Propagation**:
   - Collapses optional levels (Worktree, Subagent, TaskBatch) when unused; detects real same-worktree collisions across Windows & WSL2 paths; propagates `waiting_human` across Desktop, PiP, and Mobile PWA.
5. **100% ES/EN i18n (`D-035`)**:
   - Rust emits only stable semantic codes (`running`, `thinking`, `waiting_human`, `background`, `completed`, `failed`, `compacted`, `model_switched`, `permission_denied`, `truncated`, `turn_failed`, `idle`).
   - `frontend/locales/es.json`, `frontend/locales/en.json`, and `frontend/js/i18n.js` localize Orchestrator, Radar, PiP, and Mobile PWA with automated parity tests.

## Consequences

- Zero new heavy crates (`flate2` was already transitive in `Cargo.lock`), `unsafe_code = "forbid"` preserved across all 9 non-desktop crates.
- Third-party configs are never modified silently; Settings offers copy-only snippets for every supported provider.
