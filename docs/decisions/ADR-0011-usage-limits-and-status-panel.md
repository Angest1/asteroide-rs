# ADR-0011: Usage Limits & Status Panel

- **Date**: 2026-12-28
- **Status**: Accepted (amends `ADR-0010` and `D-047` in the two points below)
- **Decisions**: `D-049` to `D-055`

## Context
The Radar shows what each agent does, but not how much of each plan is left. The user asked for a native panel inspired by Claude-Live-Status (MIT), for every provider, automatic, without spending tokens and within each provider's terms. No code, art or sound of that project is used.

## Decision
1. **One reading, many sources**: every source yields the same `LimitReading`, with its origin, its time and whether it is an estimate. A source that fails never stops the others.
2. **Sources**, best first:

| Provider | Source | Kind |
|---|---|---|
| Codex | `rate_limits` in its session traces; when older than 10 min, `codex app-server` with `account/rateLimits/read` | Official |
| Antigravity | `agy usage --json` | Official |
| Claude | AsteroIDE's plugin: `session.measure` → `POST 127.0.0.1:4318/limits/claude` | Official |
| Claude, without the plugin | Limits already hit in its traces + local tokens | Estimate |
| Copilot | `quotaSnapshots` in its session events | Official, as old as its last use |
| OpenCode, Cursor | None: the panel says so | — |

3. **Amends `ADR-0010`**: the Radar may run the provider's own CLI from a closed list with fixed arguments, no shell, a time limit and an output limit, only while limits are on screen. The CLI uses its own session; AsteroIDE never sees it. No model request is made.
4. **Exception to `D-047`**: `claude plugin` installs or removes AsteroIDE's plugin after a confirmation. AsteroIDE does not edit Claude's settings itself.
5. **Forbidden**: reading credentials, calling a provider's private API, scraping its website, showing an estimate as an official figure.

## Terms reviewed on 2026-12-28 (engineering reading, not legal advice)

| Provider | What matters | Source |
|---|---|---|
| Anthropic | Third parties may not collect or intermediate Claude.ai credentials. The plugin receives percentages from the documented mod API | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) |
| Google | Its OAuth tokens may not be used in other software; the unmodified CLI in headless mode is allowed | [Antigravity terms](https://antigravity.google/terms), [usage command](https://antigravity.google/docs/cli/commands/usage) |
| OpenAI | App-server is accepted for local or open source applications, **not for commercial or hosted services** | [Codex app-server](https://learn.chatgpt.com/docs/app-server) |
| Cursor | Its terms forbid extracting data from the service; no official source was found | [Terms](https://cursor.com/terms-of-service) |

Review this table before distributing AsteroIDE commercially, and when a provider changes its terms.

## Consequences
- `limit_readings` is a new table: older versions ignore it.
- The estimate does not see claude.ai or other computers. It is labelled and never joined with official readings in a chart.
- An installed plugin loads in new Claude sessions only.

## Rollback
Turn off the switches: the Radar is passive again. Remove the plugin with its button. The table can stay.
