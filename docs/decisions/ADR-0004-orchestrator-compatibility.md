# ADR-0004: `.orchestrator/` & `config/*.json` Schema Compatibility

- **Status**: Accepted
- **Date**: 2026-12-25

## Context
Existing users of `swe-orchestrator` already have `config/orchestrator.json`, `config/models.json`, `config/role-prompts.json`, and per-project `.orchestrator/tasks/<uuid>/` directories (`D-003`, `D-008`).

## Decision
Model all domain config, task, stage, approval, checkpoint, artifact, and hash-linked audit structs in `asteroide-domain` with exact camelCase serde compatibility with `swe-orchestrator` v1 JSON schemas, using atomic writes (`temp -> sync_all -> rename`) and strict validation on load.

## Consequences
- Existing projects and tasks created by the Node/TS orchestrator load cleanly in `asteroide-rs` without migration scripts.
