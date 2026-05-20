// Budget discipline for Repo Hunter v2.
//
// Two separate pools — scout and synthesis — never share. The scout pool
// covers the orchestrator's plan/dispatch/scout phase; the synth pool is
// reserved up front and only spent once the orchestrator process exits.
// This is what makes "never silently downgrade synthesis" structural
// instead of behavioural: the synth model literally runs in its own
// child process with its own budget cap, so an over-spending scout
// phase cannot eat into it.
//
// Defaults match docs/v2-decisions/budget-and-picker.md:
//
//   | Preset    | scout | synth | hard_cap_buffer | hard_cap total |
//   |-----------|-------|-------|-----------------|----------------|
//   | light     | $4    | $2    | $1              | $7             |
//   | balanced  | $11   | $4    | $2              | $17            |
//   | heavy     | $18   | $6    | $3              | $27            |
//
// `hard_cap_buffer` is the finish-in-flight grace zone above the soft
// total. When total spend hits hard_cap, the server SIGTERMs the active
// child regardless of which phase it's in.

export const BUDGET_DEFAULTS = Object.freeze({
  light:    { scout: 4,  synth: 2, hard_cap_buffer: 1 },
  balanced: { scout: 11, synth: 4, hard_cap_buffer: 2 },
  heavy:    { scout: 18, synth: 6, hard_cap_buffer: 3 },
});

export const WINDDOWN_THRESHOLD = 0.80;

function positiveNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// resolveBudget(preset, override?) — returns the four-number budget shape
// used everywhere downstream. `override` lets the caller (eventually the
// /api/runs/new request body, once Step 2.2 ships the picker UI) override
// either pool independently while keeping the preset's hard-cap buffer.
// Unknown presets fall back to balanced so the launcher never crashes on
// a typo'd preset.
export function resolveBudget(preset, override = {}) {
  const defaults = BUDGET_DEFAULTS[preset] || BUDGET_DEFAULTS.balanced;
  const scout = positiveNumber(override.scout_usd, defaults.scout);
  const synth = positiveNumber(override.synth_usd, defaults.synth);
  const buffer = nonNegNumber(override.hard_cap_buffer_usd, defaults.hard_cap_buffer);
  return {
    scout_usd: scout,
    synth_usd: synth,
    hard_cap_buffer_usd: buffer,
    hard_cap_usd: scout + synth + buffer,
  };
}

const round = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

// BudgetTracker — accumulates cost across the orchestrator and synth
// phases, fires one-shot transition events when thresholds are crossed,
// and produces a JSON snapshot for the marker / wind-down file.
//
// Used in two places:
//   1. viewer/server.mjs wires real `total_cost_usd` numbers from
//      the SDK's `result` event stream.
//   2. scripts/budget-tracker-smoke.mjs drives synthetic costs through
//      the same instance and asserts the same transitions fire.
export class BudgetTracker {
  constructor(budget) {
    this.budget = budget;
    this.scoutSpend = 0;
    this.synthSpend = 0;
    // Which pool the next cost applies to. The server flips this to
    // 'synthesis' right before spawning the second child. Costs that
    // arrive while phase === 'orchestrator' charge scoutSpend; after
    // the flip, they charge synthSpend. There is no overlap by design.
    this.phase = 'orchestrator';
    this.winddownFired = false;
    this.scoutCapFired = false;
    this.hardCapFired = false;
  }

  // applyCost(usd) — returns the array of transitions that just fired
  // ([] when nothing crossed). The server emits a NOTICE event per
  // transition and writes the wind-down file on 'winddown' / 'scout_cap'.
  applyCost(usd) {
    const c = Number(usd);
    if (!Number.isFinite(c) || c <= 0) return [];
    const transitions = [];
    if (this.phase === 'orchestrator') {
      this.scoutSpend += c;
      if (!this.winddownFired && this.scoutSpend >= this.budget.scout_usd * WINDDOWN_THRESHOLD) {
        this.winddownFired = true;
        transitions.push({ type: 'winddown' });
      }
      if (!this.scoutCapFired && this.scoutSpend >= this.budget.scout_usd) {
        this.scoutCapFired = true;
        transitions.push({ type: 'scout_cap' });
      }
    } else {
      this.synthSpend += c;
    }
    const total = this.scoutSpend + this.synthSpend;
    if (!this.hardCapFired && total >= this.budget.hard_cap_usd) {
      this.hardCapFired = true;
      transitions.push({ type: 'hard_cap' });
    }
    return transitions;
  }

  enterSynthesis() { this.phase = 'synthesis'; }

  // Synthesis-quality-is-sacred check. The reserved synth pool only buys
  // anything if synthesis literally runs on the reserved budget. Phase
  // 4 validation reads this — for now the server uses it to decide
  // whether to abort or proceed when budget math says synth has no room.
  //
  // The check is intentionally strict: scout must finish inside its own
  // pool (plus a small epsilon for the in-flight-tool overrun that
  // unavoidably crosses the cap line). Once scout has eaten meaningfully
  // into the synth reservation, the pool is degraded and the server
  // surfaces a loud notice instead of silently launching synth on what's
  // left.
  synthReservationIntact() {
    return this.scoutSpend <= this.budget.scout_usd * 1.05;
  }

  snapshot() {
    return {
      scout_budget_usd: this.budget.scout_usd,
      synth_budget_usd: this.budget.synth_usd,
      hard_cap_usd: this.budget.hard_cap_usd,
      hard_cap_buffer_usd: this.budget.hard_cap_buffer_usd,
      scout_spent_usd: round(this.scoutSpend),
      synth_spent_usd: round(this.synthSpend),
      total_spent_usd: round(this.scoutSpend + this.synthSpend),
      scout_remaining_usd: round(Math.max(0, this.budget.scout_usd - this.scoutSpend)),
      hard_remaining_usd: round(Math.max(0, this.budget.hard_cap_usd - this.scoutSpend - this.synthSpend)),
      phase: this.phase,
      winddown: this.winddownFired,
      scout_cap: this.scoutCapFired,
      hard_cap: this.hardCapFired,
    };
  }
}
