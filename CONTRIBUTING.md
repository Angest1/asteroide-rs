# Contributing

Translations: see [CONTRIBUTING_I18N.md](CONTRIBUTING_I18N.md). Design rules: see [DESIGN.md](DESIGN.md).

## Architecture

- Keep layers separated (`Presentation -> Application -> Domain <- Infrastructure`). The orchestrator is a local control plane; never recreate native agent harness behavior.
- Keep profile, agent, model, role, stage, pipeline and gate configuration independent and editable through validated JSON (`config/orchestrator.json`, generated on first run and not versioned).
- Add each native integration behind `AgentAdapter`. Never guess undocumented flags or protocols; document unavailable integrations explicitly.
- Keep the passive Radar (`asteroide-radar`) decoupled from orchestrator execution.
- Treat task prompts, agent outputs, provider traces, CLI arguments, artifacts and configs as untrusted input.

## Security

- Bind HTTP to loopback only (`127.0.0.1`). Keep MCP on stdio and validate every JSON-RPC message.
- `unsafe_code` is forbidden in all crates except `asteroide-desktop`, where it is restricted to `pip_manager/win32.rs` (`ADR-0007`). Keep `serde_json/arbitrary_precision` disabled.
- Use the executable allowlist and argument arrays; never interpolate prompts or paths into shell strings.
- Keep workspace and task paths inside configured roots; reject traversal and symlink escapes.
- Never read or copy provider credential files. Redact secrets before persistence, streaming and logs.
- `agents.<id>.autoApprove` is explicit opt-in.
- Never run destructive Git commands or remove worktrees automatically.
- Keep the task audit append-only and hash-linked, and write files atomically.

## Validation

```powershell
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
```

Tests use `MockAdapter` and synthetic trace fixtures; never call live LLMs. `frontend/` is embedded in the binaries, so rebuild after changing it.
