#!/usr/bin/env node
// Smoke test for the budget tracker — verifies wind-down / scout-cap /
// hard-cap transitions fire at the right thresholds, and the snapshot
// shape matches what the in-progress marker / run-budget.json file
// consumers expect.
//
// Run: node scripts/budget-tracker-smoke.mjs
//
// We deliberately don't smoke the full hunt here — a real $2 + $1 hunt
// would cost ~$3 per run on an autonomous chain. The tracker is the
// arithmetic core; the server's role is wiring the SDK's `result` event
// cost into applyCost(). If the math is right and the wiring is one
// line, the hunt-time behaviour follows.

import assert from 'node:assert/strict';
import { BudgetTracker, resolveBudget, BUDGET_DEFAULTS, WINDDOWN_THRESHOLD } from './budget-tracker.mjs';

// ── 1. resolveBudget honours the preset defaults ─────────────────────
{
  const b = resolveBudget('balanced');
  assert.equal(b.scout_usd, 11);
  assert.equal(b.synth_usd, 4);
  assert.equal(b.hard_cap_buffer_usd, 2);
  assert.equal(b.hard_cap_usd, 17);
}
{
  const b = resolveBudget('light');
  assert.equal(b.scout_usd, 4);
  assert.equal(b.synth_usd, 2);
  assert.equal(b.hard_cap_usd, 7);
}
{
  const b = resolveBudget('heavy');
  assert.equal(b.scout_usd, 18);
  assert.equal(b.synth_usd, 6);
  assert.equal(b.hard_cap_usd, 27);
}

// ── 2. resolveBudget accepts override (Step 2.2 picker payload shape) ─
{
  const b = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  assert.equal(b.scout_usd, 2);
  assert.equal(b.synth_usd, 1);
  // Buffer falls through to preset default.
  assert.equal(b.hard_cap_buffer_usd, 2);
  assert.equal(b.hard_cap_usd, 5);
}

// ── 3. Unknown preset falls back to balanced ─────────────────────────
{
  const b = resolveBudget('does-not-exist');
  assert.equal(b.scout_usd, BUDGET_DEFAULTS.balanced.scout);
}

// ── 4. Tracker fires winddown at 80% scout ───────────────────────────
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  const t = new BudgetTracker(budget);

  // 0 → 1.0 stays under 80% (which is 1.6). No transitions.
  let evs = t.applyCost(1.0);
  assert.deepEqual(evs, []);

  // 1.0 → 1.7 crosses 1.6 (80% of $2). Wind-down fires once.
  evs = t.applyCost(0.7);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'winddown');

  // Further sub-cap costs do NOT refire winddown.
  evs = t.applyCost(0.1);
  assert.deepEqual(evs, []);
}

// ── 5. Tracker fires scout_cap at 100% scout ─────────────────────────
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  const t = new BudgetTracker(budget);
  t.applyCost(2.05);  // crosses both winddown and cap on a single big cost
  const snap = t.snapshot();
  assert.equal(snap.winddown, true);
  assert.equal(snap.scout_cap, true);
  assert.equal(snap.scout_remaining_usd, 0);
}

// ── 6. Phase flip routes cost to synth pool ──────────────────────────
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  const t = new BudgetTracker(budget);
  t.applyCost(2.0);   // scout phase
  t.enterSynthesis();
  t.applyCost(0.4);   // now charges synth
  const snap = t.snapshot();
  assert.equal(snap.scout_spent_usd, 2.0);
  assert.equal(snap.synth_spent_usd, 0.4);
  assert.equal(snap.phase, 'synthesis');
  assert.equal(snap.total_spent_usd, 2.4);
}

// ── 7. Hard-cap fires when total ≥ hard_cap_usd ──────────────────────
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  // hard_cap = 2 + 1 + 2 (default balanced buffer) = 5
  const t = new BudgetTracker(budget);
  t.applyCost(2.0);
  t.enterSynthesis();
  // Synth overrun. Hard-cap fires when total hits 5.
  const evs1 = t.applyCost(2.5);   // total 4.5, under hard_cap=5
  assert.deepEqual(evs1, []);
  const evs2 = t.applyCost(0.6);   // total 5.1 — crosses
  assert.equal(evs2.length, 1);
  assert.equal(evs2[0].type, 'hard_cap');
  // Idempotent — does not fire again.
  const evs3 = t.applyCost(0.1);
  assert.deepEqual(evs3, []);
}

// ── 8. Snapshot shape matches the marker contract ────────────────────
// wrapper.swift reads { pid, started_at, config, budget }. The keys
// inside `budget` must include the four fields the campaign step lists:
// scout_budget_usd, synth_budget_usd, scout_spent_usd, synth_spent_usd.
{
  const budget = resolveBudget('balanced');
  const t = new BudgetTracker(budget);
  t.applyCost(1.23);
  const snap = t.snapshot();
  for (const key of ['scout_budget_usd', 'synth_budget_usd', 'scout_spent_usd', 'synth_spent_usd']) {
    assert.ok(key in snap, `missing key: ${key}`);
  }
  assert.equal(snap.scout_budget_usd, 11);
  assert.equal(snap.synth_budget_usd, 4);
  assert.equal(snap.scout_spent_usd, 1.23);
  assert.equal(snap.synth_spent_usd, 0);
}

// ── 9. synthReservationIntact is true under normal scout spend ──────
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  const t = new BudgetTracker(budget);
  t.applyCost(2.0);
  assert.equal(t.synthReservationIntact(), true);
  // After massive scout overrun that eats into hard_cap + synth, it's no
  // longer intact — synth would have no room to run.
  t.applyCost(2.5);   // total scout 4.5; hard_cap=5; headroom 0.5; synth_usd=1
  assert.equal(t.synthReservationIntact(), false);
}

// ── 10. WINDDOWN_THRESHOLD constant is the documented 0.80 ───────────
assert.equal(WINDDOWN_THRESHOLD, 0.80);

// ── 11. Synth phase overrun is reported in snapshot, never silently
//        downgrades to a cheaper model. The tracker doesn't choose a
//        model — it just records what happened, the server reads the
//        snapshot and decides whether to emit a warn notice or abort.
{
  const budget = resolveBudget('balanced', { scout_usd: 2, synth_usd: 1 });
  const t = new BudgetTracker(budget);
  t.applyCost(1.5);   // under cap
  t.enterSynthesis();
  t.applyCost(1.4);   // synth overrun ($1.4 > $1.0)
  const snap = t.snapshot();
  assert.equal(snap.synth_spent_usd, 1.4);
  assert.ok(snap.synth_spent_usd > snap.synth_budget_usd, 'snapshot exposes synth overrun for the server to warn on');
}

console.log('budget-tracker-smoke passed');
