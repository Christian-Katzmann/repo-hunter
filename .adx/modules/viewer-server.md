# Module: Viewer Server

## Purpose

`viewer/server.mjs` is the local Node server. It serves the viewer, exposes the
JSON/SSE APIs, launches Claude/Codex hunts, writes per-backend in-progress
markers, and talks to `state/findings.db` through the sqlite CLI.

## Path

`viewer/server.mjs`

## Common Changes

- Add or adjust HTTP endpoints under `/api/*`.
- Change hunt launch behavior, backend selection, model presets, or stream parsing.
- Add persisted run/gem/usage fields that must stay aligned with `state/init.sh`.

## Relevant Commands

- `viewer-start`
- `viewer-smoke`
- `marker-not-orphaned`
- `db-schema-check`

## Boundaries

Keep viewer/orchestrator coupling through `digest/runs/<TS>/` and SQLite. Do not
make the orchestrator depend on browser state or the viewer depend on live agent
internals beyond the persisted files and streamed events.

## Risks

- Same-backend concurrency guard is load-bearing.
- Claude `--verbose` must stay paired with `--output-format stream-json`.
- Use `sq()` for SQL string literals; do not add ad hoc escaping.
- Per-backend in-progress marker writes are the wrapper quit-dialog contract.
