# Agent Guide — Repo Hunter

You are working inside the **canonical implementation** of the
`repo-hunter` pattern. Read the right authority for the change you're
making — three pointers, in order:

1. **Architectural contract.** `~/Dev/skills/repo-hunter/SKILL.md` —
   the pattern, principles, and anti-patterns. Read this first for any
   change that touches the orchestrator architecture, the
   viewer↔orchestrator coupling, the SQLite schema, or the
   wrapper-quit-dialog behavior. The skill is the contract; this repo
   is one implementation of it. When the two diverge, the skill wins.
2. **Orchestrator role.** `orchestrator/hunt.md` — the master prompt.
   Only relevant when an agent IS the orchestrator (i.e. when launched
   via the `+ new run` button or `start-nightly.sh`). Don't load it for
   regular edits.
3. **Everything else.** This file, plus `.adx/` for machine-readable
   contracts.

## What this repo is

Overnight Claude Code agent swarm that hunts GitHub for "gem" workflows
and curates them in a local viewer. Single-user macOS app. Writes
findings to `digest/runs/<TS>/`; persists cross-run memory in
`state/findings.db`. Spawns real `claude` CLI runs with a $10 USD
budget cap.

## Safest first command

```bash
node viewer/server.mjs   # → http://localhost:5050
```

Read-only viewer. Does not start a hunt. Do not run a real hunt to
"test" — they cost money and take 15–45 minutes.

## Operating rules

- **Use `.adx/commands.json` instead of guessing.** Two hunt entry
  points exist; only one is budget-capped.
- **Check `.adx/risks.json` before touching:** `viewer/server.mjs`
  (budget cap + in-progress marker live here), `state/init.sh` (DB
  schema), `state/findings.db` (cross-run memory — never `rm`),
  `desktop-build.sh` / `wrapper.swift` (owned by the `appify` skill +
  the wrapper-quit-dialog patch from `repo-hunter` skill).
- **Verify cheaply.** `.adx/verification.json` has six smoke probes,
  none of which spend money. Run those instead of a real hunt.
- **If something failed mid-hunt or post-crash,** read
  `.adx/recovery.md`.

## Invariants you must not violate

The full list lives in `~/Dev/skills/repo-hunter/SKILL.md` under
"Anti-patterns." The most code-touching ones, named so an agent doesn't
miss them:

- **Don't lift the per-backend 409 guard** in `viewer/server.mjs`
  (the `activeRuns.has(safeBackend)` check inside `startRun`). One
  Claude + one Codex hunt running side-by-side IS allowed — they share
  GitHub rate budgets but not provider rate budgets, and the server
  keys everything by backend (in-progress marker file, run timestamp,
  SSE events, `runs.backend` column). Two hunts of the *same* backend
  are still rejected; concurrent same-backend hunts would hammer GitHub
  burst-shaping and corrupt the marker contract.
- **Don't drop `--verbose`** from the `claude` args in
  `buildClaudeLaunch` (`viewer/server.mjs`). Required by
  `--output-format stream-json` — without it the output is silently useless.
- **Don't string-concat SQL.** Use the `sq()` helper in
  `viewer/server.mjs`.
- **Don't remove the `state/in-progress.<backend>.json` marker writes.**
  Those files are the wrapper.swift contract — without them, Cmd+Q during a hunt
  silently kills the orchestrator.
- **Don't add a wave 3** to the orchestrator. Tune queries, not depth.
- **Don't generalize the bucket vocabulary.** The three buckets
  (`shortlist` → `approved`, plus `rejected` for already-considered
  dismissals) encode a triage workflow. Don't rename to generic
  states like `open`/`closed`, and don't add a fourth bucket without
  a real curation reason.

## Skill-writable stores in this repo

Two flat files act as on-ramps for skills to drop content into the
viewer without going through the HTTP API:

- **`digest/notepads/<gem_id>.md`** — Christian's per-gem notepad.
  Sticky across runs and bucket transitions. To find a gem's id:
  `SELECT id FROM gems WHERE source_key = '<owner/repo:path>'` against
  `state/findings.db`. Appears in the right-side drawer of the viewer
  when the user is looking at the gem. Plain Markdown.
- **`state/topic-prompts.json`** — curated topic prompts. The viewer's
  `+ new run` modal exposes these via a slash-command picker on the
  Topic textarea (type `/` to browse + filter). Skills that want to
  seed hunt ideas should append entries here. Schema:

  ```json
  {
    "version": 1,
    "prompts": [
      {
        "id": "p_xxxxxxx",
        "label": "Short readable handle (≤80 chars).",
        "prompt": "The full prompt the orchestrator will run.",
        "created_at": "2026-05-04T00:00:00.000Z",
        "source": "skill"
      }
    ]
  }
  ```

  `id` must be unique — use a short random suffix (`p_` + 7 chars
  is fine). `label` is optional; the viewer falls back to the first
  line of `prompt`. `source: "skill"` makes a faint "skill" badge
  appear next to the row so the user can tell which entries they
  wrote vs. which a skill added.

## What this repo does NOT own

- **Desktop bundling architecture.** `appify` skill owns
  `scripts/desktop-build.sh`, `scripts/wrapper.swift` baseline,
  `scripts/run-template.sh`, port management, Gatekeeper handling.
  This repo's only extension is the wrapper-quit-dialog patch from
  the `repo-hunter` skill — applied on top of appify's output.
- **The pattern itself.** Lives in `~/Dev/skills/repo-hunter/SKILL.md`.
  Improvements to the *pattern* go there; improvements to *this
  implementation* go here.
