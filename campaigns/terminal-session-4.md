# Session 4 — Terminal that tells the truth, teaches, and rehearses

> The terminal is the panel at the bottom of Repo Hunter that streams everything happening during a hunt. Right now it sometimes lies (calling crashes "complete"), shows yesterday's logs the moment you open the app, and doesn't really help when things go wrong. This work makes it honest, gives it the dials a captain needs, and lets it learn from past runs so each new hunt is a little smarter than the last.

## Scope

The repo-hunter terminal is the bottom run-panel in the viewer — one panel per backend (Claude, Codex). It already has a **Session 2** log reshape (time gutter, severity stripe, sans + mono register) and **Session 3** surfaces (chip strip, error tray, copy buttons, scout handles, first-class find row). Session 4 extends that work in three movements: (1) **Truth** — fix the places where the terminal misreports its own state or fails silently; (2) **Command Center** — turn it from a passive log viewer into something a captain can operate from while a hunt runs; (3) **Learning Surface** — make it a place that teaches from finished runs and rehearses before new ones. "Done" means a terminal that an experienced operator feels at home in — honest, instrumented, and quietly self-improving.

## Context (locked decisions)

- Naming convention follows the existing dev pattern: Session 2 (log body reshape) → Session 3 (chips/errors/scouts/find) → **Session 4** (this campaign).
- Scope is the bottom run-panel only. Notepad, gem list, ideas pipeline, and the rest of the viewer are explicitly out of scope.
- The error explanation catalog at `viewer/app.js:4459+` already encodes the recovery vocabulary (ENOSPC, GH rate-limit, GH auth, budget cap, SIGTERM, network, JSON parse). New surfaces reuse it; they don't duplicate it.
- The scout state at `runPanelState[backend].scouts` (a `Map` at `viewer/app.js:2188`) is already populated server-side. New scout surfaces are render layers, not data layers.
- Phase history `[{phase, status, ts}]` is already captured (`viewer/app.js:2213`). Per-phase analytics build on existing state.
- Cost-cap is per-run and soft (warns, then auto-stops with explanation in the closer). It is not a hard wallet across runs.
- Mobile breakpoint pattern (bottom-sheet vs collapsed-default) is a design decision locked inside Step 1.3, not pre-committed here.

### Phase 3 locks (from Step 3.1)

These are the cross-cutting design decisions for the Learning Surface. Steps 3.2 – 3.5 reference them by name rather than re-grilling.

**Closer card learning insights — three, in priority order.** Each computes from a small server endpoint on the `runs` + `gems` tables, cached per-run.

1. **Duplicate-of-prior-approved** — "5 of 8 finds are already in your shortlist (3 new)". The first question Christian asks post-run is "did this hunt teach me anything new?" If most finds are already approved, the hunt was efficient at *re-confirming*, not at *discovering*. Highest cognitive value at a glance.
2. **Cost-vs-comparable** — "$2.40 vs $1.10 median across 7 similar runs (backend + depth + topic-family)". The only signal that improves *future* prompts. A 2× anomaly suggests the prompt or depth wants tightening before the next hunt.
3. **Scout missed-coverage** — "Scout `pkg-rust` returned zero finds — broaden the topic or drop the scout next time." Directly actionable for re-hunts: surfaces the scout whose seat was wasted.

*Dropped: phase-budget anomaly.* It's diagnostic noise on a `completed` run — slow phases are interesting only when something broke. It lives instead in the diagnostic-recovery branch of the closer for `errored` runs, where slow-phase context hints at the root cause.

**Scrubber placement — horizontal track fused into the phase ribbon area.** A thin time track sits directly below the phase ribbon, so the ribbon and the scrubber share one temporal axis: the ribbon is the *phase view* of time; the scrubber is the *moment view*. The above-the-log territory is already saturated (status, ribbon, roster, rail, chips, errors, recent, filter bar) — a side rail conflicts with vertical compactness, and a button-invoked overlay adds friction for a feature that should feel continuous. The scrubber stays hidden until the run is mature (≥ 60s elapsed) so short hunts don't carry empty chrome.

**Pin placement — single floating pin per session, set by clicking a row's time-gutter timestamp.** Christian's actual workflow is "I stepped away, what's new since?" — that's one pin, not many. Per-row gutter buttons add visual noise on every row; right-click is undiscoverable on Mac. Reusing the existing timestamp as the click target gives a per-row affordance with zero new chrome. Once pinned, the row sprouts a small pin glyph in its gutter; the toolbar gains a "since pin" filter toggle. Clicking the pinned row's timestamp again clears the pin. A second affordance — a "pin here" button in the panel toolbar — pins the top-most visible row, for users scrolled mid-log who want to pin without finding a timestamp.

**Confidence-recolor threshold — N = 5 historical landings per scout.** Below 5 the binary approval/reject rate is too noisy (a single anomalous decision moves the rate by 20%+); above 10 most scouts wouldn't qualify cold. N = 5 is the standard product-analytics floor for a binary rate signal and matches the typical 5–15 candidates a scout emits per hunt — most established scouts cross the threshold within 1–2 runs. Cold-start (< 5) shows raw scout-emitted confidence with a small `?` badge. **Ship recolor on `(scout, all-confidences)` first**; add the `(scout, confidence-bucket)` subdivision in a follow-up only if data density supports it (the campaign explicitly accepts this as a known sparsity risk in Step 3.4's open questions).

**Rehearsal flow — inline expansion of the existing new-run modal.** Clicking "rehearse" unfolds a *Rehearsal preview* section below the form, above the footer. Form fields stay visible and editable so the user can amend and re-rehearse without losing state. Modal-replacement breaks form state; a separate step adds navigation friction; inline expansion keeps the mental model "I am about to launch — show me the projection of *this* launch."

*Hard-block boundary:* only block launch on conditions the user cannot fix from inside the modal — `gh auth missing`, no model API key, orchestrator binary not found. Everything else (rate-limit close to cap, prompt references a retired model, scout count looks wrong for query breadth) is a soft-warn with a "launch anyway" button. A hard block must come with a *path-out link* (e.g., "run `gh auth login` in your terminal") rather than dead-ending the rehearsal.

**Preference vs technical — the slice line.** These three are Christian-taste calls; future steps should respect them without re-grilling:
- Insight priority order (duplicate-first vs cost-first vs missed-coverage-first).
- Single-pin vs many-pins behavior.
- Rehearsal-as-soft-warn vs hard-gate posture.

These three are technically determined and should not be revisited as taste:
- Scrubber sits with the phase ribbon (only unsaturated slot).
- N = 5 (statistical floor for a binary rate).
- Hard-block boundary = "cannot be amended in the modal" (logical necessity).

## How prompts work in this campaign

Each step activates a skill or runs a command and pastes a short prompt. The prompt provides only what the agent cannot know on its own:

- **Scope** — the specific thing this run is about.
- **Required reading** — file paths the agent must read first.
- **Output target** — where the result goes.
- **Open questions** — what to surface, not assume.

`<UPPERCASE_TOKENS>` are user-fillable placeholders. The Campaigns app shows an editable bar in the prompt card for them; copies use the substituted text.

## Progress checklist

### Phase 1 — Truth: stop the terminal from lying

- [x] Step 1.1 — Server-side truth: closer status, pause sentinel, candidate count
- [x] Step 1.2 — Client-side truth: SSE reconcile, source_key matching, headline formatter
- [x] Step 1.3 — First-impression: don't auto-open historical, mobile collapse, in-panel confirm, real API errors

### Phase 2 — Command Center: dials a captain wants

- [x] Step 2.1 — Status surfaces: spend velocity, GH rate-limit, ETA range, per-phase elapsed, density toggle
- [x] Step 2.2 — Above-the-log: scout roster, filter-by-scout, top-finds rail
- [x] Step 2.3 — During-run guardrails: cost-cap auto-stop, quiet detector, noteworthy-when-collapsed

### Phase 3 — Learning Surface: the terminal teaches and rehearses

- [x] Step 3.1 — Grill: lock learning-surface design before building
- [x] Step 3.2 — Closer card upgrade: diagnostic recovery + learning artifact
- [x] Step 3.3 — Log time-travel: timeline scrubber + since-this-point pin
- [ ] Step 3.4 — Confidence-recolor: live chips reflect historical approval rate
- [ ] Step 3.5 — Pre-flight rehearsal mode
- [ ] Final review

Each step heading is followed by a `Model:` line (recommended agent + thinking effort) and a `Parallel:` line (which sibling steps can run alongside it).

## Step 1.1 — Server-side truth: closer status, pause sentinel, candidate count

Model: Sonnet 4.6 · High / GPT-5.5 · High
Parallel: YES — with Step 1.2 and 1.3

Fix three server-side terminal bugs in `viewer/server.mjs`. Each is small and surgical — the cluster lives in one step because they all live in the run-lifecycle region of the same file.

1. The `done` SSE payload at `viewer/server.mjs:2300` reports `status: 'completed'` for every non-paused exit, including crashes, OOMs, and non-zero exit codes. Only `child.on('error', ...)` emits `errored`, which fires solely for spawn-time failures. The exit handler needs to map `code !== 0` to `errored` while preserving the existing `pausedExit` branch.
2. The pause sentinel write at `viewer/server.mjs:2600` is fire-and-forget (`.catch(() => {})`). The pause UI succeeds in the panel even if the file write fails. Either await the write before signalling pause-success to the client, or surface a deferred failure event the panel can react to.
3. The stop dialog can show stale `0 found` even though `st.candidates.push(...)` at `viewer/app.js:5477` does fire on every candidate event. The counter the dialog reads is somewhere else. Find that surface and reconcile to a single source of truth.

```text
SCOPE: Three surgical fixes in viewer/server.mjs and one likely-real claim to investigate in viewer/app.js. The goal: the terminal never lies about run state. Closer card on a crash should say "errored", not "completed"; pause should not succeed in UI when the sentinel write failed; stop dialog should never show "0 found" when candidates have landed.

REQUIRED READING:
1. viewer/server.mjs:2240-2316 (the child.on('exit', ...) handler — the lie lives at line 2300)
2. viewer/server.mjs:2589-2605 (pauseRun and the silent .catch)
3. viewer/app.js:5460-5510 (client-side candidate event handling — the push that confirms the counter increments)
4. viewer/app.js:5263-5310 (renderCloserCard — what statuses it accepts)
5. .adx/risks.json (existing failure-mode catalog — update if a new mode is closed off)

OUTPUT: Modified viewer/server.mjs covering all three fixes. If the stop-dialog investigation reveals a different file, note it in the PR description but fix at the source. If a probe in .adx/probes/ should now verify the new invariants, add or update it.

OPEN QUESTIONS:
- Should the pause sentinel be awaited (latency cost: tens of ms) or kept async with a deferred error event? Lean awaited — pause is rare enough that latency does not matter.
- For the "0 found" repro: is the bug specifically the case where a candidate arrived after stop-click but before dialog-render, or is it broader? Identify the actual race before patching.
- Are there other status strings the closer card receives that map similarly badly (e.g., 'cancelled' vs SIGTERM exits)? Audit the full mapping once you're here.
```

## Step 1.2 — Client-side truth: SSE reconcile, source_key matching, headline formatter

Model: Sonnet 4.6 · High / GPT-5.5 · High
Parallel: YES — with Step 1.1

Three mechanical client bugs in `viewer/app.js`. All live in the run-panel render area.

1. **SSE/poll reconcile** at `viewer/app.js:5633` — the condition `renderedLines < serverEvents.length` triggers a full rebuild every time the rendered DOM has fewer rows than the server has events. Because rows fold and group (tool clusters, prose merges, transient warnings), this is the *normal* state on every poll. Replace with an authoritative comparison: either a `lastEventId` token, or a per-panel `renderedEventCount` that increments on every accepted event and decrements when a row is folded away.
2. **Chip deep-link source_key mismatch** — `pickSourceKey` at `viewer/server.mjs:2780` falls back to `owner/repo` when `path` is unknown. The corresponding chip-click handler at `viewer/app.js:5037` queries `[data-source-key="${sk}"]` against final gem cards keyed on `owner/repo:path`. Mismatch is built in. Fix at emission: only emit chips with a canonical key, or hold the chip's source_key empty until the path arrives.
3. **Headline formatter** at `viewer/app.js:131` — the regex only matches `YYYY-MM-DD-HHMM`. New run IDs use ISO with second granularity (`2026-05-07T172153Z` shape, visible in `.adx/audit/` and `.adx/implementation/`). The panel headline falls through to raw timestamps. Extend the formatter to cover both shapes.

```text
SCOPE: Three terminal-display bugs in viewer/app.js. The goal: client-side renderings reflect server-side truth, and the panel headline reads as a human date for every run shape we produce.

REQUIRED READING:
1. viewer/app.js:5620-5660 (reconcileRunPanelFromServer — the rebuild condition)
2. viewer/app.js:5020-5050 (chip click handler + source_key lookup)
3. viewer/server.mjs:2775-2790 (pickSourceKey and how chips get their key)
4. viewer/app.js:128-140 (formatRunDate and the run-name pipeline at runStatusIcon / buildRunOptionHTML — same file)
5. .adx/implementation/ directory listing — note the run ID shape currently used by new runs

OUTPUT: Modified viewer/app.js. If the source_key fix requires a server-side change (preferred), modify viewer/server.mjs too and update the chip emission path.

OPEN QUESTIONS:
- For SSE reconcile: is there a server-side last-event-id we can adopt, or must we invent one? Look for existing event ordering signals in viewer/server.mjs's broadcast() first.
- For source_key: better to fix emission (server-side canonical key only) or lookup (client-side fuzzy match)? Lean toward server-side canonical — fuzzy match treats the symptom.
- The new run-ID shape: are old runs (with the YYYY-MM-DD-HHMM format) still in digest/? If so the formatter must handle both shapes, not just the new one.
```

## Step 1.3 — First-impression: don't auto-open historical, mobile collapse, in-panel confirm, real API errors

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: YES — with Step 1.1

Four fixes to how the terminal first appears and how it talks to the user. Bundled because they share the same review boundary — "the panel's behavior on page load and at moments of stress."

1. **Don't auto-open historical terminal on page load.** Today `loadRuns()` at `viewer/app.js:88` picks the newest complete run and `loadRun(...)` cascades into `loadHistoricalPanelIfApplicable(...)` at `viewer/app.js:349`, which hydrates the bottom panel. First paint is yesterday's log wall. Change so page load hydrates the gem list and run picker only — the panel comes up live for a running hunt or on explicit user-driven navigation.
2. **Mobile/small-window panel.** `.run-panels` at `viewer/style.css:1096` uses `flex: 0 0 var(--run-panels-h, 360px)` with no `@media (max-width: 800px)` override. On phone widths the panel eats most of the screen. Decide a mobile pattern (bottom sheet with handle, fly-out from a tab, or collapsed-by-default with thumb-sized expand) and implement.
3. **In-panel confirm.** Replace browser `confirm(...)` for stop/cancel with an in-panel UI primitive. Should include a 5-second undo for non-destructive stops.
4. **Real API errors in the panel.** Start/pause/stop failures at `viewer/app.js:49` surface as generic `400 /api/runs/start`. The server's `e.message` (already passed in the JSON response) should render in the panel as a real notice with title, body, and a "next step" hint where possible.

```text
SCOPE: Make the terminal calm on page load, usable on mobile, conversational at moments of stress, and honest about API failures. All four fixes share the same review boundary: the panel's behavior in its weakest moments.

REQUIRED READING:
1. viewer/app.js:74-89 (loadRuns and the firstComplete cascade)
2. viewer/app.js:327-356 (loadRun and the loadHistoricalPanelIfApplicable call)
3. viewer/app.js:362-422 (loadHistoricalPanelIfApplicable itself)
4. viewer/app.js:45-65 (api() — the source of generic 400 errors)
5. viewer/style.css:230-247 (existing main-grid breakpoints — model for the new panel breakpoint)
6. viewer/style.css:1089-1156 (.run-panels and .run-panel CSS — where the mobile override lives)
7. Any confirm() invocations related to the terminal (grep viewer/app.js for confirm()).

OUTPUT: Modified viewer/app.js (load behavior, API error surfacing, in-panel confirm primitive) + viewer/style.css (mobile breakpoint + confirm styling). Decide and document the mobile pattern in a CSS comment.

OPEN QUESTIONS:
- Auto-open behavior: setting-driven, or one sensible default? Lean toward sensible default — settings inflate without earning attention.
- Mobile pattern: bottom sheet, tab fly-out, or collapsed-default? Bottom sheet pairs cleanly with the existing resize handle; fly-out is more novel; collapsed-default is the smallest change.
- In-panel confirm: modal-blocking, or non-modal toast with 5-sec window? Toast keeps the panel responsive but risks the user missing the confirmation entirely.
- Are there other API endpoints whose error messages we should surface (pause, stop, resume, prompt-save)? Audit and fix uniformly.
```

## Step 2.1 — Status surfaces: spend velocity, GH rate-limit, ETA range, per-phase elapsed, density toggle

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Upgrade the status row and phase ribbon with the dials a captain wants while a hunt is in flight. All additions are localized to the existing renderStatusRow / phase-ribbon region of `viewer/app.js`.

1. **Vitals upgrade.** Cost is already shown at `viewer/app.js:5113`. Add three new vitals: spend velocity in $/min (running average across the last 60s of cost events), cap progress (visual bar toward the configured `MAX_BUDGET`), and GitHub rate-limit remaining. The rate-limit regex at `viewer/app.js:4470` detects exhaustion reactively after the fact; this surface should be proactive — check whether the orchestrator already emits rate-limit headers in the event stream; if not, inject a lightweight server-side polling signal.
2. **ETA with confidence range** in the status text. Compute from the `runs` table — group historical runs by backend × depth × topic-family, take the 25th–75th percentile of `duration_ms`, render as "4–11 min based on N similar runs."
3. **Per-phase elapsed.** `phaseHistory` is already captured at `viewer/app.js:2213` as `[{phase, status, ts}]`. Render elapsed time inside each phase chip in the ribbon. On hover, expand to the full per-phase summary (events count, errors count, duration).
4. **Compact / spacious density toggle** in the panel bar. Distinct from the focus/balance/full layer toggle — that's *content density*. This is *typographic density*: comfortable (current 12px/1.5) or compact (10px/1.3). Persist per-backend in localStorage.

```text
SCOPE: Add five new readouts to the terminal status surfaces — three vitals (spend velocity, cap progress, GH rate-limit), one ETA range, one per-phase elapsed timer — plus a typographic density toggle. All additive; existing surfaces stay where they are.

REQUIRED READING:
1. viewer/app.js:5095-5135 (renderStatusRow — vitals strip lives here)
2. viewer/app.js:2200-2240 (runPanelState shape — extend with new fields)
3. viewer/app.js:5046-5095 (renderPhaseRibbon — where per-phase elapsed lands)
4. viewer/app.js:4459-4480 (existing GH rate-limit error detection — reuse the regex for the proactive signal)
5. viewer/style.css:1219-1255 (run-log typography — the density toggle's two states live here)
6. viewer/style.css:1552+ (layer toggle CSS — model for the new density toggle styling)
7. viewer/server.mjs db helpers (for ETA percentile query against runs table)

OUTPUT: Modified viewer/app.js + viewer/style.css. If a server endpoint is needed for ETA or rate-limit, add it to viewer/server.mjs.

OPEN QUESTIONS:
- ETA: how is "similar runs" defined? Same backend + depth seems minimum; topic-family adds nuance but needs a similarity function. Start with backend + depth and show sample size as a small badge.
- GH rate-limit: does the orchestrator emit a rate-limit-remaining signal today, or must we inject it? Grep the event types first; if not, a server-side fetch to /rate_limit every 30s is acceptable.
- Density toggle placement: in the same row as the layer toggle, or separate? Lean separate — they answer different questions.
- Should density persist across all backends or per-backend? Per-backend matches the layer-toggle convention.
```

## Step 2.2 — Above-the-log: scout roster, filter-by-scout, top-finds rail

Model: Opus 4.7 1M · Extra High / GPT-5.5 · Extra High
Parallel: NO

Three new surfaces between the panel header and the log body. All three read from existing per-panel state — the data layer is already built. This is render work.

1. **Scout roster.** `runPanelState[backend].scouts` (defined at `viewer/app.js:2188`) is a Map with `{ summaryRow, labelEl, members[], candidateCount, ... }` per scout. Render it as a live grid: scout name, state (waiting / searching / landed / done / errored), finds count, time since last event. Collapsible strip just below `run-panel-status`. Clicking a scout activates filter mode (see #2).
2. **Filter log by scout.** The find plumbing already hides rows that don't match. Hook into that to add a "filter by scout" mode — clicking a scout in the roster narrows the log to that scout's events. Pin a "filtering: <scout>" indicator above the log; click to clear.
3. **Top-finds rail.** Distinct from the existing `run-panel-recent` (recency) and `run-panel-chips` (chronological). Promote the top-N (3–5) highest-confidence candidates landed so far to a small visible rail near the top. Updates as new candidates beat the current set.

```text
SCOPE: Three additive surfaces above the log — scout roster, filter-by-scout, top-finds rail. The data already exists in runPanelState[backend].scouts and the candidates array; this is a render layer.

REQUIRED READING:
1. viewer/app.js:2180-2240 (runPanelState shape — scouts Map, candidates array)
2. viewer/app.js:3381-3500 (scout handle helpers — Session 3 feature 5)
3. viewer/app.js:4045-4075 (bumpScoutCandidateCount — when scout finds count changes)
4. viewer/app.js:5465-5495 (candidate event handling — what each chip pushes)
5. viewer/index.html:170-200 (existing chips / errors / recent / log structure — the new surfaces slot in here)
6. viewer/app.js find-plumbing (grep for run-log-find-input handlers — the filter mode hooks here)
7. viewer/style.css around chip-strip and error-tray CSS (model for new surface styling)

OUTPUT: New DOM in viewer/index.html, new render functions + state in viewer/app.js, new styles in viewer/style.css. Roster + rail are both collapsible — preserve compactness when collapsed.

OPEN QUESTIONS:
- Codex emits a non-ready "pending" spawn (viewer/app.js:5465) — the roster must not count it twice. Confirm the existing handling extends to your render.
- Top-finds rail tie-breaking: confidence + recency, or pure confidence with stable ordering? Document the choice in a comment.
- Filter-by-scout: clicking the same scout again clears the filter (preferred), or no-op? Convention here matters — match what the layer toggle does.
- How does the roster behave when 12+ scouts run? Wrap into rows, scroll horizontally, or virtualize? Start with wrap; revisit if it gets ugly.
```

## Step 2.3 — During-run guardrails: cost-cap auto-stop, quiet detector, noteworthy-when-collapsed

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Three protective and diagnostic surfaces that watch a running hunt.

1. **Cost-cap auto-stop.** A soft per-run cap settable at run start (or by clicking the cost vital during a run). When `st.cost` crosses the cap, the orchestrator gets SIGTERM via the existing pause/stop infrastructure. The closer card explains the auto-stop. Vitals show progress toward cap (a small bar inside the cost vital).
2. **Quiet detector inline notice.** Heartbeat states at `viewer/app.js:5119-5123` already codify alive < 30s, quiet < 120s, silent ≥ 120s. When the panel transitions quiet→silent AND no candidates have landed yet, inject a soft log row: "Scouts searching for `<TOPIC>`, nothing matching — try broadening or lowering confidence threshold?" One-time per run; clears automatically if a candidate arrives later.
3. **Noteworthy-when-collapsed.** When the panel is collapsed (`.run-panel.collapsed`), watch for noteworthy events — first candidate, first error, status change to errored or paused. Surface a small persistent chip on the collapsed panel bar with a count and a brief label ("3 new"). Click expands.

```text
SCOPE: Three live surfaces — a soft cost cap with auto-stop, a quiet-detector inline notice when scouts are silent and empty, and a collapsed-panel indicator for noteworthy events. All three are during-run; none post-run.

REQUIRED READING:
1. viewer/app.js:5119-5125 (heartbeat thresholds — quiet detector hooks the quiet→silent transition)
2. viewer/server.mjs:2589-2620 (pauseRun + SIGTERM infrastructure — cost-cap kill rides this)
3. viewer/app.js:5260-5310 (renderCloserCard — closer must explain the cost-cap auto-stop)
4. viewer/app.js:5325-5375 (panel resize / collapse — collapsed-state hooks live here)
5. viewer/app.js:4583+ (pushErrorIntoTray — model for the inline notice insertion pattern)
6. viewer/index.html new-run modal:260+ (cost-cap input lands here)

OUTPUT: Cost-cap input in the new-run modal + per-run state in viewer/app.js + server-side enforcement (likely small change in viewer/server.mjs). Quiet-detector listener + log-row insertion. Collapsed-state chip + click handler.

OPEN QUESTIONS:
- Cost-cap default: MAX_BUDGET env, or a per-user persisted preference? Lean MAX_BUDGET env as the default, with per-run override.
- Quiet detector: dismissible or auto-clear on first candidate? Lean auto-clear — the notice's job is to explain silence; signal arriving solves the problem.
- Noteworthy chip: bundled count ("3 new") or one chip per event? Lean bundled — surface area on a collapsed bar is tiny.
- Should the cost-cap stop pass through Step 1.1's new 'errored' status, or a new 'cap-stopped' status? Lean new status so the closer card can speak specifically.
```

## Step 3.1 — Grill: lock learning-surface design before building

Model: Manual — no agent
Parallel: NO

Pure thinking step. Phase 3's remaining work — closer-as-learning-artifact, log time-travel, confidence-recolor, pre-flight rehearsal — is the most speculative cluster in the campaign. Several decisions cross multiple steps and should be locked before any of them start.

Use `/grill-me` to walk through, in order:

- **Closer card learning artifact.** Which post-run analyses earn space (phase-budget anomaly, scout missed-coverage, duplicate-of-prior-approved, cost-vs-comparable)? Cap at 3 — what are the 3?
- **Log time-travel.** Is the scrubber a horizontal track at the top of the log, or an overlay invoked by a button? Where does the "since-this-point" pin live visually — gutter, inline marker, or floating?
- **Confidence-recolor.** Cold-start: when a scout has zero historical approvals, show raw confidence or hide the recolor? What's the threshold N below which we fall back to raw confidence?
- **Pre-flight rehearsal.** Separate modal or inline expansion of the existing new-run dialog? Hard-block launch on flagged risks, or always soft-warn with override?

```text
/grill-me

SCOPE: Lock the four cross-cutting design decisions for Phase 3 of the Session 4 terminal campaign. These decisions affect Steps 3.2, 3.3, 3.4, and 3.5 — building before they're settled creates rework.

REQUIRED READING:
1. campaigns/terminal-session-4.md (this campaign's full phase 3)
2. viewer/app.js:5260-5310 (current closer card — what learning artifact extends)
3. viewer/app.js:4060-4090 (appendEvent — what log time-travel scrubs through)
4. viewer/app.js:5470-5500 (candidate handling — what confidence-recolor touches)
5. viewer/index.html:260+ (new-run modal — what rehearsal may expand)

GRILL UNTIL DECIDED:
- Which 3 post-run insights does the closer card surface? Name them, in priority order, with a one-sentence justification.
- Scrubber placement: top track, side rail, or button-invoked overlay? Decide and justify against existing log ergonomics.
- Pin placement: gutter button per row, single floating pin per session, or marker-based with right-click? Decide.
- Confidence-recolor threshold N: pick a number with a reason.
- Rehearsal flow: modal-replacement, inline expansion, or separate step? Decide.

OUTPUT: Decisions appended as a "Phase 3 locks" section to context in campaigns/terminal-session-4.md so subsequent steps reference them.

OPEN QUESTIONS:
- Are any of these decisions strongly preference-dependent (Christian's taste) vs technically determined? Separate the two — the campaign should respect taste decisions without re-grilling them mid-build.
```

## Step 3.2 — Closer card upgrade: diagnostic recovery + learning artifact

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Extend the run-panel closer card (`viewer/app.js:5263`) with two new modes.

1. **Diagnostic recovery card** when status is `errored` (or after Step 1.1, when `code !== 0`). Match the run's stderr/stdout tail against the existing catalog at `viewer/app.js:4459+` (ENOSPC, GH rate limit, GH auth, budget cap, SIGTERM, network, JSON parse). The catalog already feeds the error tray via `pushErrorIntoTray`; here we surface it post-run with the matching entry's `title`, `what`, `cause`, `impact`, and `next` — `next` becomes a primary action button.
2. **Learning artifact** when status is `completed`. Add up to 3 inline insights — chosen and ordered per the locks from Step 3.1. Each computed from `runs` / `gems` table queries (small server endpoints, cached per-run). Examples (locked in 3.1): phase-budget anomaly, duplicate-of-prior-approved, cost-vs-comparable runs.

```text
SCOPE: Two new modes on the existing closer card. Diagnostic mode wires the existing error catalog (already in code) into the closer for errored runs. Learning mode adds up to 3 post-run insights for completed runs, drawn from historical data.

REQUIRED READING:
1. viewer/app.js:5260-5310 (current renderCloserCard)
2. viewer/app.js:4459-4530+ (full error catalog — title/what/cause/impact/next/actions per entry)
3. viewer/app.js:4583+ (pushErrorIntoTray — reuse the matching logic)
4. viewer/app.js:843-870 (existing closer-stats path on the run page — model for the learning insight rendering)
5. viewer/server.mjs db helpers (dbQuery — for runs / gems aggregations)
6. campaigns/terminal-session-4.md Phase 3 locks (from Step 3.1)

OUTPUT: Extended renderCloserCard in viewer/app.js + small server endpoints in viewer/server.mjs for the historical aggregations. Cap learning insights at 3; truncate gracefully if data is missing.

OPEN QUESTIONS:
(locked in 3.1)
```

## Step 3.3 — Log time-travel: timeline scrubber + since-this-point pin

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Two log-navigation surfaces. The shape (track vs overlay; gutter vs floating pin) is locked in Step 3.1.

1. **Timeline scrubber.** A horizontal track showing the run's wall-clock duration. Drag a thumb across to jump the log view to that moment. Phase markers (setup, wave1, wave2, ...) overlay as small ticks. Particularly useful for revisiting "what happened just before the error?"
2. **Since-this-point pin.** A small pin affordance in the log. Once pinned, a toolbar option "show only events since pin" filters the log to events newer than the pin. Lets the user step away mid-run and return to a clean "what's new since I left" view.

```text
SCOPE: Two new log-navigation surfaces — a timeline scrubber for jumping through wall-clock moments, and a "since-this-point" pin + filter for step-away ergonomics. Placement decisions locked in Step 3.1.

REQUIRED READING:
1. viewer/app.js:4060-4090 (appendEvent — where events get their .log-row and timestamp)
2. viewer/app.js:3107-3198 (scroll-rejoin chip + layer toggle — model for new interactive log surfaces)
3. viewer/style.css:1246-1275 (log-row grid — where pin gutter ornaments live, if pin is gutter-based)
4. viewer/app.js:2213 (phaseHistory — feeds scrubber phase ticks)
5. campaigns/terminal-session-4.md Phase 3 locks (placements decided in Step 3.1)

OUTPUT: New scrubber DOM in viewer/index.html, drag-to-jump logic + phase-tick rendering in viewer/app.js, scrubber styling in viewer/style.css. Pin affordance and filter mode following the locked placement.

OPEN QUESTIONS:
(locked in 3.1)
```

## Step 3.4 — Confidence-recolor: live chips reflect historical approval rate

Model: Opus 4.7 1M · Extra High / GPT-5.5 · Extra High
Parallel: NO

Recolor found-gem chips in the live chip strip based on historical approval rate, not raw scout-emitted confidence.

For each landing candidate:
- Compute historical approval rate by `(scout, confidence-bucket)` from the `gems` table.
- If the scout has ≥ N historical landings (N locked in Step 3.1), recolor the chip on a green → amber → red scale by approval rate.
- If cold-start (< N), show raw confidence with a small `?` badge.

This closes the loop between curation and live signal. A scout that keeps landing high-confidence finds Christian then rejects should glow dimmer than a scout whose lower-confidence finds approve at 60%.

```text
SCOPE: Recolor live found-gem chips by historical approval rate, with a graceful cold-start fallback. The signal is "how often have I approved finds at this confidence, from this scout, in past runs?"

REQUIRED READING:
1. viewer/app.js:5472-5495 (candidate event handling + chip push)
2. viewer/app.js around chip render code (grep run-panel-chips for the render path)
3. viewer/server.mjs db helpers around 282+ (dbQuery — for the gems table aggregation)
4. state/findings.db schema for gems table (sqlite3 state/findings.db ".schema gems")
5. campaigns/terminal-session-4.md Phase 3 locks (cold-start threshold N from Step 3.1)

OUTPUT: New server endpoint (or computed-on-startup cache) for scout × confidence-bucket → approval rate. Chip render uses historical color when threshold met; cold-start badge otherwise. Server cache invalidated on gem-status change.

OPEN QUESTIONS:
(locked in 3.1; if data sparsity is worse than 3.1 assumed, surface that as a follow-up — don't ship a recolor that's mostly cold-start)
```

## Step 3.5 — Pre-flight rehearsal mode

Model: Opus 4.7 1M · Extra High / GPT-5.5 · Extra High
Parallel: NO

A pre-launch rehearsal flow. Before clicking "start" in the new-run modal, the user can click "rehearse" — a 10-second simulated version that:

- Parses the topic.
- Paints the projected phase ribbon (no real scouts, just the shape).
- Projects cost / ETA / scout count from historical similar runs.
- Surfaces known risks: GH rate-limit close to cap, prompt template references a retired model, scout count seems wrong for query breadth.
- Soft-warns on flagged risks; user confirms or amends *before* spending money. Hard-blocks only on launch-blockers (e.g., gh auth missing) — that boundary is locked in Step 3.1.

```text
SCOPE: Add a "rehearse" mode to the new-run modal. Goal: catch the bad call before spending money. Implementation shape (separate modal vs inline expansion) locked in Step 3.1.

REQUIRED READING:
1. viewer/index.html:260+ (new-run modal markup)
2. viewer/app.js:2241-2280 (modal open/close handlers — rehearsal hooks here)
3. viewer/app.js start-run handler (grep for /api/runs/start invocation)
4. viewer/server.mjs run-start endpoint (grep for /api/runs/start handler — projections may need a small endpoint here)
5. viewer/app.js:4459+ (existing risk catalog — rehearsal reuses it for warning copy)
6. campaigns/terminal-session-4.md Phase 3 locks (placement + hard-block boundary from Step 3.1)

OUTPUT: New rehearse button + preview rendering in the modal. Server endpoint for projections if needed. Risk-flag rendering that reuses the existing error catalog vocabulary.

OPEN QUESTIONS:
(locked in 3.1; if a flagged risk has no clear "amend" affordance — e.g., "gh auth missing" can't be fixed inside the modal — surface a path-out link rather than dead-ending the rehearsal)
```

## Final review

A campaign-level final review catches **cross-phase shortcuts** — a primitive set up in one phase silently bypassed by another, intent claimed in one step but not delivered when read across the whole campaign. Run it once every phase is complete. The user copies the prompt below, opens a fresh Codex or Claude Code session in the repo, and pastes:

```text
Run a final review on the Session 4 — Terminal that tells the truth, teaches, and rehearses campaign.

Plan: /Users/christiankatzmann/Dev/Playground/repo-hunter/campaigns/terminal-session-4.md
Campaign: campaigns/terminal-session-4.md

Read every `## Step N.M — name` heading in the campaign markdown. For each, locate the acceptance criteria in its prompt body, and verify against the cumulative git diff that the criteria actually landed. Don't trust step receipts — read the diff.

Catch cross-step shortcuts: a primitive set up in one step silently bypassed by another, intent claimed in early steps but undermined by later ones, dead code left behind, regressions in unrelated areas.

Be honest. Lean. APPROVED if every step's acceptance criteria landed and there are no cross-step regressions. NEEDS WORK if any step cut corners or a primitive was bypassed.

Don't pad with future improvements. Just verdict the work.

Run with either:
- Codex: GPT-5.5 with Extra High reasoning effort
- Claude Code: Opus 4.7 with Extra High thinking
(Your call — both are acceptable for this kind of cross-file review.)
```

**Verdict-to-action mapping:**

- **APPROVED** → tick the `Final review` checkbox at the end of the progress checklist (or click "Close campaign"). Campaign is done.
- **NEEDS WORK** → reopen the named steps, close the gaps, re-run the final review. Don't tick the checkbox until APPROVED.
