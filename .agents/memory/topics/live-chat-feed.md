---
id: live-chat-feed
type: gotcha
description: Traps of the live chat sources, its launch token and how to test it.
last_verified: 2026-12-25
anchors:
  - crates/asteroide-radar/src/feed/mod.rs
  - crates/asteroide-server/src/feed_routes.rs
  - frontend/js/radar/radar-feed.js
  - docs/decisions/ADR-0006-live-chat-feed.md
---

- **User decisions**: DeepSeek and OpenRouter only through OpenCode (`D-017`), no tool output in the feed (`D-011` kept, `D-018`), token on the whole API also in browser mode (`D-019`), last 24 h in memory (`D-020`).
- **OpenCode's database takes 6 GB**: never sort or filter a whole table; a global sort filled the disk. Its adapter is polled last.
- **Cursor's `ItemTable` holds sign-in tokens**: only `composerHeaders` and `cursorDiskKV` may be queried.
- **Copilot in VS Code is a log of changes**, not messages: each line edits the previous state.
- **The history folder cannot be moved with `USERPROFILE`**: Windows returns the real one. To test the screen with synthetic chats, replace `fetch` in the page; to test the server, pass `FeedRoots`.
- **Debug builds serve `frontend/` from disk**: a reload shows a change without a build.
