# Agent Guide - Repo Hunter

Repo Hunter is a local-first AI research runner. The viewer starts long-running
agent CLI processes, streams their logs, writes outputs to `digest/runs/`, and
stores cross-run memory in SQLite.

## Safest First Command

```bash
npm start
```

This starts the read-only viewer at `http://localhost:5050` by default. It does
not start a hunt. Do not run a real hunt just to test a code change; hunts can
spend provider quota or money and take 15-45 minutes.

## What To Read

1. `README.md` for the public install and operating model.
2. `orchestrator/hunt.md` before changing the Claude backend prompt.
3. `orchestrator/hunt.codex.md` before changing the Codex backend prompt.
4. `viewer/server.mjs` before touching run launch, budget, SSE, SQLite, or
   in-progress marker behavior.
5. `docs/failure-modes.md` before changing how partial runs, stale sources, or
   model overconfidence are described.
6. `.github/workflows/check.yml` before changing `npm run check`.

## Invariants

- Keep the folder-as-API contract: run outputs belong under
  `digest/runs/<timestamp>/`.
- Keep generated user data out of git: `digest/runs/`, `digest/ideas/`,
  `digest/notepads/`, `state/findings.db`, and `state/topic-prompts.json`.
- Keep the same-backend concurrency guard in `viewer/server.mjs`; two runs of
  the same backend should not run at once.
- Keep `state/in-progress.<backend>.json` marker writes. The desktop wrapper
  uses these markers to warn before quitting during a live hunt.
- Do not string-concat SQL. Use the local `sq()` helper in `viewer/server.mjs`.
- Keep `.github/workflows/check.yml` aligned with `npm run check`; CI should be
  the same proof a local contributor runs.
- Prefer cheap verification: syntax checks and smoke tests first, real hunts
  only with explicit human approval.

## Verification

```bash
npm run check
```

For viewer behavior, start the server and smoke the API:

```bash
npm start
curl -fsS http://localhost:5050/api/runs | head -c 1
```

Expected first byte: `[`.

## Overnight Hunts (headless runner)

`scripts/overnight-hunt-runner.mjs` drives a queue of hunts one at a time
through the viewer HTTP API, with a hard local-clock cutoff (`HUNT_STOP_HHMM`,
default `0645`). **Launch it from a normal login Terminal, never from inside an
AI/agent session** — a nested launch breaks the spawned `claude`/`codex` auth and
can wedge setup.

```bash
HUNT_BACKEND=claude HUNT_STOP_ON_PARTIAL=1 \
  HUNT_QUEUE=state/overnight-queue-<date>.json \
  node scripts/overnight-hunt-runner.mjs
```

- **Smooth default:** claude defaults to `standard` depth + `balanced` preset
  (full wave1 + wave2 + Opus synthesis, ~15-20 min/hunt) so a night covers the
  whole queue; codex keeps `deep`/`heavy`. Override with `HUNT_DEPTH` /
  `HUNT_PRESET`.
- **Ports:** the runner picks a free port automatically and rolls past one the
  desktop app already holds (`HUNT_PORT`, `HUNT_PORT_AUTO`).
- **Never a silent 0-gem night:** it starts its owned viewer with
  `REPO_HUNTER_STREAM_PARTIALS=0` (drops the per-token stream that can wedge
  setup) and a setup watchdog (`REPO_HUNTER_SETUP_WATCHDOG_MS`, 8 min). If a run
  completes with scout candidates but 0 recorded gems, the runner auto-runs
  `node scripts/hunt-tools.mjs promote-candidates --run-id <TS>`, which
  deterministically records every find into `manifest.gems` + the review inbox.
  The orchestrator should call `promote-candidates` itself rather than hand-roll
  an inline script (a malformed inline writer once left a run with 0 gems despite
  45 finds).
- **Health = files, not spend.** Judge a live run by `state.json` phase,
  `progress.log` / `candidates.ndjson` growth, and `scouts/` — not `$`-spend or
  `run.log` presence (both can be empty on a healthy claude run). `/api/runs/current`
  exposes this as a `health` block.

## Product Conventions

- Public screenshots should use realistic but impersonal topic names. Avoid
  screenshots that show personal names, private paths, or financial data in the
  synthesis body.
- Visual assets live in `design/`. The social preview source is
  `design/social/social-preview.png`. Screenshot captions live in
  `design/screenshots/README.md`.
- The viewer palette is defined in `viewer/style.css` `:root` variables. Social
  preview and publication assets should use the same palette.

## Desktop Wrapper

The macOS wrapper is optional. It bakes the repo path at build time, so rebuild
after moving the repo:

```bash
npm run desktop:build
npm run desktop:install
```

Use `npm run desktop:quit` to stop wrapper and server processes when cleaning
up a local session.
