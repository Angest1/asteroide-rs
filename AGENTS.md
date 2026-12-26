<!-- BEGIN AGENT-SKILLS -->
## Deterministic Agent Skills Compliance (`.agents/hooks/`)

Blocking `Read-Before-Write` and static rule enforcement is active via `.agents/hooks/`.
Read the `requiredReads` for `global` + the target domain before editing any file:

- **global**: `AGENTS.md`, `.agents/skills/adaptive-workflow/SKILL.md`
- **ui-ux**: `.agents/skills/design-baseline/SKILL.md`, `.agents/skills/ui-ux-core/SKILL.md`
- **security**: `.agents/skills/hardening-baseline/SKILL.md`
- **legal-privacy**: `.agents/skills/compliance-scoping/SKILL.md`
- **ops-devops**: `.agents/skills/container-vps-hardening/SKILL.md`, `.agents/skills/destructive-operations/SKILL.md`
- **testing**: `.agents/skills/test-integrity/SKILL.md`
- **growth**: `.agents/skills/growth-baseline/SKILL.md`, `.agents/skills/google-analytics/SKILL.md`, `.agents/skills/seo-search-console/SKILL.md`
- **integrations**: `.agents/skills/ai-providers/SKILL.md`
- **mobile-desktop**: `.agents/skills/android-hardening/SKILL.md`, `.agents/skills/desktop-app-hardening/SKILL.md`, `.agents/skills/local-privilege-ipc/SKILL.md`
- **games-web**: `.agents/skills/web-game-dev/SKILL.md`
- **games-desktop**: `.agents/skills/desktop-game-dev/SKILL.md`
- **games-pipeline**: `.agents/skills/procedural-game-pipeline/SKILL.md`
- **memory**: `.agents/skills/memory-protocol/SKILL.md`

### Persistent Agent Memory (`.agents/memory/`)
- Index: `.agents/memory/MEMORY.md` (`<= 150` lines) -> links to `.agents/memory/topics/*.md` | Handoff: `.agents/local/HANDOFF.md`.
- Protocol (required before editing memory): `.agents/skills/memory-protocol/SKILL.md`.

### Code Exploration
- Before exploring an unfamiliar area, searching the whole repository or refactoring exported symbols: `.agents/skills/pingelo-mcp/SKILL.md`.

### Low-Noise Builds & Docker Dev-Loop
- Wrap noisy build/test commands with `node .agents/scripts/pingelo-exec.mjs -- <cmd>` (strips ANSI/progress noise, redacts secrets, saves `.pingelo-cache/logs/*.raw.log`).
- Prefer low-noise native flags (`vitest run --reporter=dot`, `pytest -q --tb=short`, `cargo test -q`, `docker compose logs --tail=60 --since=2m --no-log-prefix`) and `compose.override.yml` (`develop.watch`) over full container rebuilds; see `.agents/skills/reframe-app/references/docker-dev-loop.md`.

Verify manually: `node .agents/hooks/audit-rules.mjs --changed`
<!-- END AGENT-SKILLS -->


# AsteroIDE Rust (`asteroide-rs`) Project Rules

## Architecture
- Keep layers strictly separated (`Presentation -> Application -> Domain <- Infrastructure`). The orchestrator is a local control plane; never recreate native agent harness behavior.
- Keep profile, agent, model, role, stage, pipeline, and gate configuration independent and editable through validated JSON config (`config/orchestrator.json`).
- Add each native integration behind `AgentAdapter`. Never guess undocumented flags or protocols; document unavailable integrations explicitly.
- Keep the passive Live Telemetry Radar (`asteroide-radar`) decoupled from orchestrator execution so it works zero-orchestrator on startup.
- Treat all task prompts, agent outputs, external provider traces, CLI arguments, artifacts, and configs as untrusted input.

## Security & Operations
- Bind HTTP strictly to loopback (`127.0.0.1`). Keep MCP on stdio and validate every JSON-RPC message with strict schemas.
- Use `unsafe_code = "forbid"` across the 9 non-desktop Cargo crates and `unsafe_code = "deny"` on `asteroide-desktop` with `#[allow(unsafe_code)]` restricted strictly to `pip_manager/win32.rs` (`ADR-0007`); keep `serde_json/arbitrary_precision` disabled (`OPS-05.2`).
- Use the executable allowlist and argument arrays with `shell: false`; never interpolate prompts or paths into shell strings (`DSK-01.9`).
- Keep all workspace/task paths contained within configured roots; reject traversal and symlink escapes.
- Never read or copy harness credential stores (`auth.json`, `*cred*`, `*token*`, `*oauth*`, `*secret*`, `.sandbox-secrets`). Redact secrets before persistence (`radar.db`, `.orchestrator/`) and SSE/logs.
- Native harness approval stays separate from human and consensus gates (`agents.<id>.autoApprove` is explicit opt-in).
- Never run destructive Git commands or automatically remove worktrees.
- Persist an append-only, SHA-256 hash-linked task audit (`audit.jsonl`) and atomic writes (`temp -> sync_all -> rename`).
- Tauri v2 shell enforces strict CSP (`DSK-01.1`), packaged-only navigation (`DSK-01.2`), and minimal typed IPC commands (`DSK-01.4`).
- UI follows `DESIGN.md` > `ui-ux-core` / `ui-motion-ergonomics` / `ui-anti-slop-audit` with WCAG 2.2 AA (`DSN-00.5`) and `prefers-reduced-motion` (`DSN-00.6`).

## Validation
- Native Rust pipeline: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `cargo build --release --workspace`.
- **Mandatory release rebuild before ending a turn**: Because `frontend/` is embedded via `rust-embed`, always recompile the release executable (`cargo build --release -p asteroide-desktop`, or `cargo build --release --workspace` when CLI/shared crates change) before concluding any turn that modifies Rust or `frontend/` files.
- Static rules audit: `node .agents/hooks/audit-rules.mjs --all`.
- Unit and E2E tests use `MockAdapter` and synthetic trace fixtures; never call live LLMs in tests.
