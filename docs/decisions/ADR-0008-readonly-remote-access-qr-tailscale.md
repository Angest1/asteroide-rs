# ADR-0008: Opt-In Read-Only Remote Access (Loopback HTTP/WS + Local QR + Tailscale Serve)

- **Status**: Accepted
- **Date**: 2026-12-25
- **Related Decisions**: `D-027`, `D-028`, `D-029`, `D-030`, `D-031`

## Context

Users want to monitor live agent activity (Live Telemetry Radar + Live Chat Feed) from a personal phone across any network without exposing desktop control surfaces, opening router ports (UPnP/port-forwarding), installing remote desktop agents, or sending secrets to third-party services.

## Decision

1. **Separate Opt-In Loopback Server (`asteroide-server::remote_server`)**:
   - Strictly binds `127.0.0.1:<port>` (`43110` default, validated `1024..=65535`). Never binds `0.0.0.0` and never attempts UPnP.
   - Starts **OFF** on every desktop launch (`D-027`); only `port` and optional `customBaseUrl` persist in `prefs.json`.
   - Exposes a dedicated minimal read-only `Router` physically isolated from the internal desktop Orchestrator server (`127.0.0.1:0`), so write endpoints (`/api/chat`, `/api/workspace/*`, `/api/config/*`) do not exist on the remote port.
2. **Local QR Pairing & In-Memory Sessions (`asteroide-server::remote_auth`)**:
   - Single-use 256-bit CSPRNG pairing tokens (120 s TTL, stored by SHA-256 hash, atomically consumed on first use) rendered 100% locally as SVG via pure-Rust `qrcode` (`unsafe_code = "forbid"`).
   - Pairing endpoint (`/remote/pair?t=<token>`) is rate-limited to 5 failures per 15 minutes (peer + global backstop ignoring spoofed `X-Forwarded-For`, returning `429` + `Retry-After`), exchanges for `HttpOnly; SameSite=Strict` cookie (`Secure` auto-enabled on HTTPS / `X-Forwarded-Proto: https`), and returns `303 See Other` → `/?view=mobile` with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
   - Sessions live strictly in memory with 24 h idle TTL, 7 d absolute TTL, and a 5-device cap (`D-028`), supporting instant individual and revoke-all invalidation that notifies and closes active WebSockets.
3. **Mandatory In-Memory Sanitization & Shared Event Channels (`asteroide-server::remote_sanitize`)**:
   - Reuses the desktop runtime's existing `Arc<RadarService>` and `Arc<FeedService>` broadcast channels without duplicating watchers or buffers.
   - Passes every outgoing HTTP snapshot, expanded truncated entry (`D-029`), and WebSocket delta through `sanitize_chat_text` + `redact_json_value` and projects absolute file paths to project-relative paths (`<project>/<rel>`, stripping OS user home prefixes).
   - Handles slow mobile clients cleanly: `RecvError::Lagged` emits `{ "type": "resync" }` with bounded per-frame send timeouts, never blocking desktop producers.
4. **Web & Transport Defenses (`D-030`, `tailscale_bridge`)**:
   - WebSocket `/remote/ws` and `POST /remote/logout` require exact-match `Origin` validation against active configured origins to prevent CSWSH and CSRF.
   - `tailscale_bridge` probes `tailscale status --json` and `tailscale serve status --json` strictly read-only on demand with `shell: false` and a 2-second timeout (`DSK-01.9`). It never elevates privileges or mutates network configuration, instead presenting the exact copyable `tailscale serve --bg http://127.0.0.1:<port>` command.
5. **Allowlisted Mobile PWA**:
   - Serves only an explicit allowlist (`mobile.html`, `mobile.webmanifest`, `remote-sw.js`, `styles/mobile.css`, `js/mobile/*`, provider logos, and local icons). `remote-sw.js` enables standalone Android installation while bypassing `/remote/*` and never caching private API responses or credentials.

## Consequences

- Zero router/NAT configuration required when paired with user-managed Tailscale Serve.
- Restarting AsteroIDE automatically stops the remote server and clears all remote sessions in memory.
- All new modules in `asteroide-server` keep `unsafe_code = "forbid"` and are tested hermetically without live LLMs or network access.
