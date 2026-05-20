# Budget Discipline & Model Picker — Locked Decisions (v2 Step 1.2)

> Drives Phase 2 (Steps 2.1 + 2.2). Intent: turn the synthesis-quality-is-sacred
> rule into structure, not convention, and make per-role model choice a
> first-class UI primitive.

## Context — the failure mode being designed out

The previous design-dialect hunt blew the bottom of the budget pool on scout
work, hit the SDK's single `--max-budget-usd 10` cap with $0.34 remaining, and
the synthesis pass silently degraded to Haiku to stay under the cap. The
output looked OK on the surface (a synthesis.md got written) but the
cross-finding meta-pattern intelligence Opus would have surfaced was gone, and
no event in the live log or in `run_usage` flagged the downgrade. The user
discovered it post-hoc by inspecting `manifest.json`.

Root cause: **one pool, no reservation, silent fallback**. v2 fixes all three.

---

## Budget shape

Two separately enforced budgets. Server-side accounting, not SDK-driven.

| Pool             | Default | Purpose                                                  |
|------------------|---------|----------------------------------------------------------|
| `scout_budget_usd` | $11   | Plan + dispatch + scout work + compile-assignments       |
| `synth_budget_usd` | $4    | Reserved up front for the synthesis pass                 |
| **Soft total**   | **$15** | Aim — matches Phase 1 locked target                      |
| **Hard cap**     | **$17** | Soft total + $2 finish-in-flight buffer (Phase 1 locked) |

**Why fixed dollars per role, not %:** percentages are tied to a total that
the user doesn't really care about — what they care about is "the synthesis
pass actually got to run on the model I picked." A dollar reservation makes
that contract literal. The numbers are user-configurable per hunt (advanced
override; default trio sits behind a "Customize budget" disclosure in the
new-run modal, hidden behind the picker by default).

**Per-preset defaults** (the existing light/balanced/heavy radio remains as a
preset shortcut; advanced sliders override):

| Preset    | scout_budget | synth_budget | total | rationale                |
|-----------|--------------|--------------|-------|--------------------------|
| light     | $4           | $2           | $6    | Pipeline smoke / cheap   |
| balanced  | $11          | $4           | $15   | Daily default            |
| heavy     | $18          | $6           | $24   | Deep hunts, Opus orch    |

---

## Wind-down protocol

The trigger fires off **server-side cost accounting**, not SDK behaviour. The
server sums `total_cost_usd` / `turn.completed` usage as it streams in (the
same numbers `appendRunUsageEvent` already writes to `usage.ndjson`).

| Phase           | Condition                                | Effect                                                                                          |
|-----------------|------------------------------------------|--------------------------------------------------------------------------------------------------|
| 0–80% scout     | normal                                   | scouts dispatched as usual                                                                       |
| 80% scout       | `winddown` event emitted                 | server writes `state/run-budget.json` flag; orchestrator stops spawning new scouts, drains queue |
| 100% scout      | `scout_cap` event emitted                | server stops accepting new scout tool-calls; orchestrator must pivot to synthesis prep            |
| Synthesis start | server invokes synthesis pass            | new `claude --print --model <synth_model> --max-budget-usd <synth_budget>` invocation            |
| 100% synth      | synthesis approaching its own cap        | SDK-level abort if it overruns — finishes its best partial synthesis (see "Overrun" below)        |
| Hard cap ($17)  | total spend ≥ $17                        | SIGTERM the active child process; finish-in-flight protections handled by SDK / Codex timeout    |

**Synthesis runs in a separate child process.** This is the key architectural
change: today everything happens in one `claude --print` invocation, so the
SDK's single budget covers planning + scouting + synth and any spillover
silently downgrades the synth model. In v2, the orchestrator process exits
after writing scout findings, and the server fires a *second* `claude --print`
invocation with the chosen synthesis model and the reserved `synth_budget`.
**Never-degrade-synthesis becomes structural, not behavioural.**

How the orchestrator learns it should wind down: a tiny `read_budget` tool
the server exposes (or, for Codex, a polled file at `state/run-budget.json`)
returns `{scout_used, scout_total, scout_remaining, winddown, hard_remaining}`.
The hunt template includes a step that polls this between waves. Cheap, no
new RPC primitives.

---

## Overrun behaviour

| Pool           | Behaviour on overrun                                                                                                 |
|----------------|----------------------------------------------------------------------------------------------------------------------|
| scout_budget   | Finish in-flight scout (do **not** SIGTERM mid-tool — corrupts gem records). Server stops accepting new tool-calls.   |
| synth_budget   | Ship the partial synthesis with a loud `notice` event (`severity: warn`, `text: "synthesis exceeded reserved pool"`). Never silently swap to a cheaper model. |
| hard_cap ($17) | SIGTERM the orchestrator/synth child. Marker file + manifest record what was written so the run page surfaces "aborted at hard cap". |

**No "force ship synthesis on degraded model" override.** The whole point of
the reservation is to forbid the silent downgrade. If a user genuinely wants
Haiku synthesis, they can pick Haiku in the synthesis role (Step 2.2 picker)
— that's an *opt-in*, not a fallback. Strict by design.

---

## Model picker UX

### Shape: per-role, three pickers

Three role pickers replace today's single "preset" radio:

```
┌── Orchestrator ──┐  ┌── Scouts ──┐  ┌── Synthesis ──┐
│ Sonnet 4.6     ▾│  │ Sonnet 4.6▾│  │ Opus 4.7     ▾│
└──────────────────┘  └────────────┘  └───────────────┘
        ↑ presets: light · balanced · heavy ↑
```

The light/balanced/heavy chips remain as **preset shortcuts** above the three
pickers. Clicking a chip writes its model trio into the three pickers
(visibly), so a user who just wants "balanced" still gets one click; advanced
users override any role afterwards.

### Options per role

| Role         | Allowed models                                                                              | Default      |
|--------------|---------------------------------------------------------------------------------------------|--------------|
| Orchestrator | Sonnet 4.6 · Opus 4.7 · Opus 4.7 (1M) · gpt-5.5/high · gpt-5.5/xhigh                        | Sonnet 4.6   |
| Scouts       | Sonnet 4.6 · Haiku 4.5 · gpt-5.4/medium · gpt-5.4/high                                       | Sonnet 4.6   |
| Synthesis    | Opus 4.7 · Opus 4.7 (1M) · Sonnet 4.6 · gpt-5.5/xhigh                                        | Opus 4.7     |

**Why each list is restricted:**
- Orchestrator must reason about taste and dispatch — Haiku/gpt-5.4 too weak.
- Scouts run hot in parallel — Opus is wasted ($50× Haiku per scout per
  SKILL.md principle #2). Sonnet is the taste-heavy default, Haiku is the
  cost-sensitive opt-in.
- Synthesis is the highest-stakes single call — Sonnet allowed for cost-
  conscious hunts but never default. Codex synthesis (gpt-5.5/xhigh) sits
  next to Opus as the cross-provider parallel.

Mixing Claude/Codex across roles is **not** allowed in Phase 2 (the
orchestrator harness differs — one runtime per hunt). The picker greys out
incompatible options based on the top-level backend choice. The cross-
provider option lives at the backend toggle, not inside the role pickers.

### Placement

Inline in the new-run modal, replacing the current single "Models" preset row.
Layout:

```
Topic       [textarea]
Backend     [Codex] [Claude]
Depth       [quick] [standard] [deep]
Preset      [light] [balanced] [heavy]    ← preset shortcuts
Models      Orchestrator ▾  Scouts ▾  Synthesis ▾   ← role pickers
            ► Customize budget                       ← disclosure: shows
                                                       scout/synth $ sliders
[ start hunt ]
```

Not a modal-within-modal, not a sidebar — same density as the rest of the
form, three small selects on one row. Mobile/narrow viewport: selects stack.

### Persistence

**Both per-session and per-hunt.**

- **Per-session (`localStorage`):** last-used trio is the picker's initial
  state on next reload. Ergonomics — most people run the same hunts back-to-back.
- **Per-hunt (manifest.json + `runs` table):** the chosen models are stamped
  into the run record on launch. The run detail panel reads from there, so
  every historical run carries a faithful record of which model ran which
  role — critical for cost telemetry and "wait, why was that synthesis bad"
  forensics.

### Live progress surfacing

The role chip in the live panel header gains a third line: `synthesis: Opus 4.7`.
While scouts are running, the chip shows `scouts: Sonnet 4.6`. When the run
hands off to the synthesis pass, the chip swaps. This is the diagnostic
value the campaign brief expected — at a glance the user can confirm
"yes, synthesis is on Opus."

---

## Server-side wiring (mechanical, for Step 2.1)

1. **Constants** in `viewer/server.mjs`:
   ```js
   const BUDGET_DEFAULTS = {
     light:    { scout: 4,  synth: 2, hard_cap_buffer: 1 },
     balanced: { scout: 11, synth: 4, hard_cap_buffer: 2 },
     heavy:    { scout: 18, synth: 6, hard_cap_buffer: 3 },
   };
   const WINDDOWN_THRESHOLD = 0.80;
   ```
2. **`startRun()`** accepts `models: { orchestrator, scouts, synthesis }` and
   `budget: { scout_usd, synth_usd }` in the POST body (with preset defaults).
   `buildClaudeLaunch` / `buildCodexLaunch` consume the orchestrator+scouts
   values; the launcher records `synth_model` and `synth_budget_usd` on the
   `runState` for the synthesis pass that fires later.
3. **Per-event accounting:** the existing `captureUsageFromResult` /
   `captureUsageFromCodexEvent` paths already produce per-turn cost numbers.
   Sum them on a `runState.scoutSpend` field. When `scoutSpend ≥ 0.8 × scout_budget`,
   write `state/run-budget.json` with `{winddown: true, …}` and emit a
   `NOTICE` event (`severity: 'warn'`, `text: 'wind-down: stop spawning new
   scouts'`).
4. **Synthesis trigger:** when the orchestrator child exits cleanly OR
   `scoutSpend ≥ scout_budget`, the server spawns a fresh `claude --print`
   invocation with `--model <synth_model> --max-budget-usd <synth_budget>` and
   a small prompt that points the synthesizer at `digest/runs/<TS>/gems/`.
   Today's hunt.md template already has a synthesis section — move it into
   a separate `orchestrator/synth.md` template that the second invocation
   consumes.
5. **Per-backend in-progress marker** gains four fields:
   `scout_budget_usd, synth_budget_usd, scout_spent_usd, synth_spent_usd`.
   wrapper.swift's Cmd+Q dialog already shows arbitrary marker JSON keys; no
   wrapper changes needed.

For Codex, `total_cost_usd` isn't in the stream — derive it from token counts
× a small rate table maintained in `server.mjs`. Acceptable approximation
since Codex runs are bounded by `CODEX_RUN_TIMEOUT_MS` (50 min) anyway, and
the rate table is one place to update.

---

## Answers to open questions

> **Is per-turn cost tracking accurate enough for reserve logic, or does the
> pool need a rework?**

Accurate enough for Claude — `total_cost_usd` arrives on every `result`
event with the SDK's authoritative number. For Codex it's a token-rate
approximation, but the wall-clock timeout is the real safety net. No rework
needed; the existing `usage.ndjson` stream is the source of truth.

> **Should there be a "force ship synthesis on degraded model" override for
> emergencies?**

No. The whole point of the reservation is to forbid silent downgrade. If a
user wants Haiku/Sonnet synthesis, they pick it in the synthesis role at
launch — opt-in, not fallback. If synth_budget is exhausted at run time,
ship the partial synthesis with a warning event; do **not** swap models.

---

## What this unlocks for Phase 2

- Step 2.1 becomes mechanical: split the budget constant, add the accounting
  fields to `runState`, write `state/run-budget.json`, spawn the synthesis
  child. No new architectural questions.
- Step 2.2 becomes mechanical: replace the preset radio with three selects
  in `index.html`, wire `models.{orchestrator,scouts,synthesis}` through
  `app.js → /api/runs/new → startRun`, persist to localStorage and manifest.
- Phase 3 (web backend) is unaffected — backend choice is orthogonal to
  budget/picker shape.
- Phase 4 validation needs to assert: synthesis ran on the picked model
  (verify via cost ÷ tokens), budget landed within $12–$17, no silent
  fallback events in the log.
