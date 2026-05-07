# Terminal Log UX Plan

## Summary

Build the run panel into a calm "what is happening?" surface, not a bigger terminal. Keep the first batch simple: clearer live status, human phase text, recent meaningful events, and better failure cards. Do not add dashboard side cards, fake progress bars, resource meters, or permanent shortcut/legend UI.

## Implementation Tickets

### 1. Alive / Stuck Status

Add human activity language to the existing run status row.

- Show `Last update 4s ago` while active.
- Show `Quiet for 1m 12s` after the existing quiet threshold.
- Show `No activity for 3m - still running` after the silent threshold.
- Hide this language for historical completed runs.

### 2. Now / Next Phase Text

Add one plain-English phase sentence near the current status.

- `Now: Wave 2 walkers are exploring repos.`
- `Next: Evaluate candidates.`
- `Done: Hunt complete.`

### 3. Recent Meaningful Events

Add a compact recent-events row/list above the log.

Include only phase changes, scout sent/returned, findings, warnings/errors, paused/resumed/completed.

### 4. Better Failure Cards

Upgrade pinned error cards to answer four questions.

- What happened
- Likely cause
- Impact
- Next

## Follow-Up Tickets

- Copy diagnostic snapshot for completed or errored runs.
- Minimal provenance labels only when event data supports them.
- Expandable scout detail after the first batch lands.
- Keyboard basics when the log panel has focus.

## Permanent Smoke Probe

Run this after terminal log UI changes, with the read-only viewer already running:

```bash
node .adx/probes/terminal-log-ux.cjs
```

The probe checks:

- copy diagnostic renders clean Markdown
- provenance labels appear only from explicit/known data
- scout summaries collapse internals while findings stay visible
- keyboard shortcuts work only from log focus
- the panel bar does not overlap at 1024px

## Next Normal Hunt UX Pass

Do not start a hunt just for this. During the next user-initiated normal hunt, watch the live panel and answer:

- Does `Last update` / `Quiet for` reduce "is this stuck?" anxiety?
- Does `Now` / `Next` explain the phase without needing the ribbon?
- Are recent events meaningful, or are they still noisy?
- Do scout summaries make the log calmer while keeping findings easy to reach?
- If an error appears, does the card clearly explain what happened, likely cause, impact, and next?
- After completion, is `copy diagnostic` readable enough to paste into an issue or chat?

## Defaults

- Historical logs default to `Focus`.
- Live logs default to `Balance`.
- Success compresses.
- Failure expands.
- Recent history is meaningful, not exhaustive.
- Raw technical details remain available, never default.
- No progress percentages unless backed by real progress data.

## Test Plan

- Start viewer read-only with `node viewer/server.mjs`.
- Verify historical run opens in Focus and shows no live heartbeat wording.
- Simulate/search existing historical log; recent events and search should not fight each other.
- Trigger or inject known error events and verify card sections render.
- Check 1440px and 1024px widths for toolbar wrapping/overlap.
- Run `node --check viewer/app.js` and `node --check viewer/server.mjs`.
- Run `.adx` viewer smoke probes: `paths-no-junk`, `viewer-smoke`, `terminal-log-ux-smoke`, `marker-not-orphaned`.
- Stop the viewer server when done.
