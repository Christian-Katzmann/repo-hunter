# 0001 - Folder as API

## Status

Accepted.

## Context

Repo Hunter writes structured output from AI scout runs. The output needs to be inspectable by humans, readable by the viewer, and stable enough that downstream tools can rely on the paths.

## Decision

Each run writes to `digest/runs/<timestamp>/` with a fixed structure: `manifest.json`, `synthesis.md`, and `gems/<rank>/` folders containing `meta.json`, `content.md`, and `notes.md`. The folder layout is the API contract.

## Consequences

- No separate database is needed for run output; the filesystem is the store.
- Tools can read run output with `cat` and `jq` without starting the viewer.
- Cross-run memory still needs SQLite (`state/findings.db`) because deduplication requires indexed lookups across all runs.
- Changing the folder layout is a breaking change for any tool that reads the digest directly.
