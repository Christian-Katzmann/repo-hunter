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
