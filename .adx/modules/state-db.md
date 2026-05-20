# Module: State DB

## Purpose

`state/` owns the local SQLite database that persists cross-run memory: runs,
gems, usage, feedback, and per-run bucket assignments.

## Path

`state/init.sh`, `state/findings.db`

## Common Changes

- Add or migrate schema fields.
- Repair local state after a crash.
- Change bucket constraints or indexes.

## Relevant Commands

- `state-init`
- `db-schema-check`
- `marker-not-orphaned`

## Boundaries

Never delete `state/findings.db` as a reset shortcut. Keep schema changes in
lockstep with `viewer/server.mjs` consumers and orchestrator output helpers.

## Risks

SQLite WAL is intentional. Viewer-spawned Claude and Codex hunts may run
side-by-side, but direct CLI writes during a viewer hunt can still create
contention or confusing state.
