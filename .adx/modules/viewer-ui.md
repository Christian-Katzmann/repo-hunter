# Module: Viewer UI

## Purpose

`viewer/` contains the browser UI: run picker, gem cards, bucket tabs, ideas
mode, live progress panels, terminal-log controls, and the per-gem notepad.

## Path

`viewer/index.html`, `viewer/app.js`, `viewer/style.css`

## Common Changes

- Change how runs, gems, live events, buckets, or ideas render.
- Adjust terminal-log filtering, copying, diagnostics, or recent-event behavior.
- Tune responsive layout or interaction states.

## Relevant Commands

- `viewer-start`
- `viewer-smoke`
- `terminal-log-ux-smoke`

## Boundaries

The UI should consume server APIs and persisted run files. It should not start
hunts except through `/api/runs/new`, and it should keep the three bucket names
aligned with `state/init.sh` and `viewer/server.mjs`.

## Risks

The bucket vocabulary is workflow vocabulary, not generic status text:
`shortlist`, `approved`, and `rejected` must move together across UI, server,
and schema.
