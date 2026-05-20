# Repo Hunter v2 — web search, budget discipline, smarter model picker

> Repo Hunter is the overnight research tool. Right now it only searches GitHub, gets stingy and lowers its own quality when it runs low on money, and doesn't let you pick the best AI model for the most important step. This campaign teaches it to also search the open web, makes it spend money more carefully so the final answer is always good, and lets you pick the right model for each part of the work.

## Scope

Today Repo Hunter is GitHub-only — every scout in the existing app searches GitHub code, even when the hunt brief asks for `borger.dk`, `virk.dk`, or the GOV.UK Design System's rendered pattern pages. That broke the recent design-dialect hunt, which returned government-design-system source repos instead of the actual design dialect from gov websites. At the same time the app silently degrades synthesis quality when budget runs out (Haiku synthesis instead of Opus) and offers only Sonnet/Codex in the picker — no Opus. This campaign upgrades all three together so the next hunt (design-dialect, then competitor reverse-engineering and Danish DPO domain) gets the full intended value. Done = a re-run of the design-dialect hunt against the upgraded app produces the patterns the hunt brief actually asked for, lands within the $15 budget target, and synthesizes on Opus.

## Context (locked decisions)

- **Hybrid search, not replacement.** GitHub backend stays. Web backend is added as a sibling. Hunts declare which backend(s) they use in the hunt config.
- **Budget targets:** $15 aim, $17 hard cap (allows ~$2 over for graceful finish). Cost isn't the constraint — subscription covers it — quality and predictability are.
- **Synthesis budget is sacred.** A slice of the budget is reserved up front so the final pass always runs on the chosen synthesis model (Opus by default). Scouts can be cut short; synthesis quality is never silently degraded.
- **Model picker adds Opus 4.7 and the 1M-context variant.** Per-role selection (orchestrator / scout / synthesis) is the target shape; Phase 1 grilling settles whether it lands as one combined dropdown or three separate ones.
- **Web search API choice (Tavily vs Brave vs Exa)** is deferred to Step 1.1 — settled there before code work begins.
- **Folder-is-API and SQLite cross-run memory contracts stay unchanged.** The viewer shouldn't need rewrites unless new metadata gets surfaced.
- **In-progress marker contract preserved** so `wrapper.swift`'s Cmd+Q dialog keeps working.
- **Project lives at** `~/Dev/Playground/repo-hunter/`.
- **Validation target:** the design-dialect hunt brief from the parent session (also useful for `beskæftigelse.dk` and every future public-sector product).

## How prompts work in this campaign

Each step activates a skill or runs a command and pastes a short prompt. The prompt provides only what the agent cannot know on its own:

- **Scope** — the specific thing this run is about.
- **Required reading** — file paths the agent must read first.
- **Output target** — where the result goes.
- **Open questions** — what to surface, not assume.

`<UPPERCASE_TOKENS>` are user-fillable placeholders. The Campaigns app shows an editable bar in the prompt card for them; copies use the substituted text.

## Progress checklist

### Phase 1 — Settle the architecture

- [x] Step 1.1 — Grill: web backend architecture & search API choice
- [x] Step 1.2 — Grill: budget discipline & model picker UX

### Phase 2 — Budget & model picker (surgical changes)

- [x] Step 2.1 — Budget discipline (pool split, soft/hard cap, never-degrade rule)
- [x] Step 2.2 — Model picker upgrade (Opus + per-role selection)

### Phase 3 — Web search backend

- [x] Step 3.1 — Search-tool abstraction & web backend implementation
- [x] Step 3.2 — Web scout template, compile-assignments for web, and hunt-config

### Phase 4 — End-to-end validation

- [x] Step 4.1 — Re-run design-dialect hunt against upgraded app
- [x] Final review

Each step heading is followed by a `Model:` line (recommended agent + thinking effort) and a `Parallel:` line (which sibling steps can run alongside it).

## Step 1.1 — Grill: web backend architecture & search API choice

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: YES — with Step 1.2

Before writing any code, settle the hard architectural questions about adding web search. Which API? How do scouts capture evidence (screenshots, quotes, URLs)? What does `source_key` look like for a web hit vs a GitHub hit? Where does the abstraction sit — at scout dispatch, at query generation, or at search-tool level? Grilling forces the trade-offs out before code locks them in. Save the decision doc — Phase 3 depends on it.

```text
/grill-me

SCOPE: Settle the architecture for adding a web search backend to Repo Hunter so the design-dialect, DPO domain, and competitor hunts can actually mine the websites their hunt briefs name.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/viewer/server.mjs (current search-tool wiring, scout dispatch, compile-assignments)
2. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md (current orchestrator brief for the canonical GitHub hunt — shows the assumptions)
3. ~/Dev/Playground/repo-hunter/orchestrator/ (find compile-assignments tool implementation)
4. ~/Dev/skills/repo-hunter/SKILL.md (the pattern's stated principles)
5. The conversation about the design-dialect hunt failure mode (this campaign's parent session)

QUESTIONS TO RESOLVE:
- Which web search API: Tavily, Brave, Exa, something else? Trade-offs: rate limits, depth of result content, screenshot support, cost-on-subscription, Danish-language hit quality.
- Where does the search-tool abstraction sit? Scout-level (each scout picks its tool) vs hunt-config-level (hunt declares "I'm web" or "I'm GitHub")?
- How is evidence captured for web hits — URL + quoted excerpt only, or also a screenshot path? If screenshots, where do they live and how are they captured?
- What's the source_key shape for web hits? URL canonicalization rules?
- compile-assignments for web queries: how does it differ from the GitHub case? Does it share logic or fork cleanly?
- Should a single hunt mix GitHub and web scouts (hybrid mode), or must each hunt declare one backend?
- What of the current viewer (`viewer/{index.html,app.js,style.css}`) needs touching? Ideally nothing — the folder-is-API contract should mean the viewer reads new findings without changes.

OUTPUT: A short decision doc saved to ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md. This becomes the locked-decisions input for Phase 3.

OPEN QUESTIONS to surface, not assume:
- Is the existing compile-assignments tool salvageable for web queries or does it need a separate implementation?
- Does the chosen API's rate-limit profile let us run wave-1 scouts in parallel, or must they be sequential like GitHub code search?
- Are there subscription-included options that beat the standalone APIs?
```

## Step 1.2 — Grill: budget discipline & model picker UX

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: YES — with Step 1.1

Settle the second set of architectural questions before writing code. How exactly does the budget pool split work? When does wind-down trigger? What's the model picker UX — single combined dropdown, or per-role (orchestrator / scout / synthesis)? Defaults for new hunts? Save the decision doc — Phase 2 implementation reads it.

```text
/grill-me

SCOPE: Settle the implementation shape for budget discipline and model picker UX so Phase 2 work is mechanical, not architectural.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/viewer/server.mjs (current --max-budget-usd handling, `result` event usage capture)
2. ~/Dev/Playground/repo-hunter/viewer/app.js (current model picker UI)
3. ~/Dev/Playground/repo-hunter/viewer/index.html (picker markup)
4. The conversation about the previous run's $0.34-remaining-fallback-to-Haiku failure mode (this campaign's parent session — search "synthesis budget reservation")
5. ~/Dev/skills/repo-hunter/SKILL.md (the pattern's models-by-job principle: Sonnet plan, scouts parallel, Opus synthesis)

QUESTIONS TO RESOLVE:
- Budget pool split: fixed % reserved for synthesis (e.g., 25%)? Fixed $ reserved (e.g., $4)? User-configurable per hunt?
- When does wind-down trigger? At 80% of scout_budget? At soft total budget? How does the orchestrator know to stop spawning scouts vs to run synthesis?
- Hard cap behavior: kill immediately, or finish in-flight scout and then stop?
- What happens if synthesis itself overruns its reserved pool? Refuse to ship, or ship with a clear warning?
- Model picker: one combined dropdown (Opus/Sonnet/Codex), or three pickers (orchestrator / scout / synthesis)?
- If per-role, defaults? Suggested baseline: Sonnet orchestrator + Sonnet scouts + Opus synthesis.
- Picker placement in the UI — modal, sidebar, inline before "start hunt" button?
- Should picker state persist per-hunt, per-session, or both?
- Should the live progress panel surface which model is running where? (Probably yes — diagnostic value.)

OUTPUT: A short decision doc saved to ~/Dev/Playground/repo-hunter/docs/v2-decisions/budget-and-picker.md. This drives Phase 2 implementation.

OPEN QUESTIONS to surface, not assume:
- Is the current per-turn cost-tracking accurate enough to base reserve logic on, or does the pool need a rework?
- Should there be a "force ship synthesis on degraded model" override for emergencies, or do we keep it strict?
```

## Step 2.1 — Budget discipline

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Implement the budget pool split, soft/hard cap, wind-down protocol, and never-degrade-synthesis rule decided in Step 1.2. Touch `viewer/server.mjs` and any related config. Verify with a tiny smoke run.

```text
SCOPE: Implement the budget discipline changes locked in Step 1.2: budget pool split (scout vs synthesis), soft/hard cap, wind-down protocol, synthesis-quality-is-sacred rule.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/budget-and-picker.md (Step 1.2 decision doc)
2. ~/Dev/Playground/repo-hunter/viewer/server.mjs (current --max-budget-usd handling, `result` event usage tracking, in-progress marker writer)
3. ~/Dev/Playground/repo-hunter/orchestrator/start-nightly.sh (current budget flag passing)
4. ~/Dev/skills/repo-hunter/SKILL.md (the in-progress marker contract — must not break)

WHAT TO DO:
- Split the single --max-budget-usd into scout_budget + synth_budget (or whatever shape 1.2 settled on).
- Implement wind-down: at the trigger point, orchestrator stops spawning new scouts and routes any remaining work toward synthesis prep.
- Hard cap: when total spent ≥ hard_cap, kill the run cleanly (finish in-flight scout per 1.2 decision, then stop).
- Never-degrade-synthesis: if synth_budget is reserved, synthesis must run on the picked synthesis model. If somehow it can't, surface a clear error event — do not silently downgrade.
- The in-progress marker in state/in-progress.json should reflect budget state (current spend, scout_budget remaining, synth_budget reserved). wrapper.swift's Cmd+Q dialog already reads this — preserve compatibility.

ACCEPTANCE:
- Run a tiny smoke hunt (1 wave, 1 scout, $2 scout_budget + $1 synth_budget). Verify the scout terminates at $2 spend, synthesis still runs from the reserved $1, and total spend stays under $3 + $0.50 hard-cap buffer.
- in-progress.json shape includes the budget fields.
- wrapper.swift Cmd+Q dialog still works (don't break existing contract).

OPEN QUESTIONS:
- How does the orchestrator know it's allowed to start synthesis? Via a budget-state event from the server, or by checking the reserved pool directly?
- Should the wind-down warning be surfaced as a UI event in the live progress panel?
```

## Step 2.2 — Model picker upgrade

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Add Opus 4.7 (and 1M variant) to the model picker. If Step 1.2 settled on per-role selection, build three pickers (orchestrator / scout / synthesis) with sensible defaults. Keep the existing Sonnet/Codex options.

```text
SCOPE: Implement the model picker changes locked in Step 1.2: add Opus to options, restructure picker per the chosen UX (single dropdown vs per-role).

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/budget-and-picker.md (Step 1.2 decision doc)
2. ~/Dev/Playground/repo-hunter/viewer/index.html (current picker markup)
3. ~/Dev/Playground/repo-hunter/viewer/app.js (picker JS, model param passing to server)
4. ~/Dev/Playground/repo-hunter/viewer/server.mjs (model param plumbing to `claude --print --model <name>`)
5. ~/Dev/Playground/repo-hunter/viewer/style.css (picker styling)

WHAT TO DO:
- Add Opus 4.7 and Opus 4.7 1M as new picker options alongside existing Sonnet/Codex.
- Implement per-role selection if 1.2 chose that shape (orchestrator / scout / synthesis pickers).
- Apply 1.2's defaults on first load (likely Sonnet orchestrator + Sonnet scouts + Opus synthesis).
- Wire each role's chosen model through to the right `claude --print --model <name>` invocations in server.mjs.
- Surface the chosen models in the live progress panel — diagnostic value, lets the user see "synthesis is running on Opus."
- Persist picker state per hunt (or per session — whatever 1.2 settled on).

ACCEPTANCE:
- The picker shows the new options and applies them correctly.
- A small smoke hunt with Opus selected for synthesis actually invokes Opus on the synthesis pass (verify via cost telemetry — Opus is ~5x Sonnet).
- The live progress panel shows which model is running where.

OPEN QUESTIONS:
- Should Haiku be added as a scout-only option for cost-sensitive runs? (Default recommendation: no — Sonnet is the right scout default for taste-heavy hunts.)
- Does the wrapper.swift menu need updating? (Probably no — UI is in the web viewer.)
```

## Step 3.1 — Search-tool abstraction & web backend implementation

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Factor the current GitHub code search calls into a search-tool interface. Add a web search backend implementing the same interface using the API chosen in Step 1.1. Keep both backends available. This is the architectural change that enables Phase 3.2.

```text
SCOPE: Introduce a search-tool abstraction in Repo Hunter so the existing GitHub code search and a new web search backend live behind a common interface. Implement the web backend using the API chosen in Step 1.1.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md (Step 1.1 decision doc — locked: which API, source_key shape, evidence capture, abstraction location)
2. ~/Dev/Playground/repo-hunter/viewer/server.mjs (current GitHub search calls, scout dispatch)
3. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md (current orchestrator's expectations about search-tool calls)
4. ~/Dev/Playground/repo-hunter/orchestrator/ (current compile-assignments tool — find and read it)
5. ~/Dev/Playground/repo-hunter/state/init.sh (SQLite schema — verify no migration needed)

WHAT TO DO:
- Factor out GitHub search into a clear interface (search(query, opts) → results[]). Move existing GitHub calls behind it.
- Implement the web search backend using the chosen API (per 1.1). Same interface.
- For web hits, capture the evidence shape decided in 1.1 — URL, quoted excerpt, optional screenshot path.
- source_key for web hits per 1.1's decision (probably canonicalized URL).
- Keep the SQLite gems table unchanged if possible — it should accept findings from either backend without migration.
- The orchestrator should be backend-agnostic from this point: it asks the search-tool for results; doesn't care whether it's GitHub or web.

ACCEPTANCE:
- The existing GitHub-shaped hunt still works end-to-end (regression check — run the canonical hunt from ~/Dev/Playground/repo-hunter/orchestrator/hunt.md).
- A standalone test calling search('borger.dk forms', {backend: 'web'}) returns real results with the new evidence shape.
- No SQLite schema changes; existing gems table accepts web-backend rows.

OPEN QUESTIONS:
- Does the web backend need a rate-limit profile injected into compile-assignments? (Probably yes — sequential vs parallel scout dispatch depends on it.)
- Screenshot capture: which tool/library? Headless Chrome via Playwright? Or just URL-based, with the synthesis agent fetching manually if needed?
```

## Step 3.2 — Web scout template, compile-assignments for web, and hunt-config

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

With the abstraction in place, build the surface-level pieces that let a hunt declare itself web-shaped. New scout template optimized for web fetches. compile-assignments logic that generates web queries. Hunt-config schema extension so a hunt declares `backend: "web" | "github" | "hybrid"`. Once these land, scaffolding a new web hunt should be as straightforward as scaffolding a GitHub hunt.

```text
SCOPE: Build the user-facing levers that let a hunt declare and run as web-shaped. New scout template, web-aware compile-assignments, hunt-config schema extension.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md (Step 1.1 decision doc — search API, source_key, evidence shape)
2. Step 3.1 changes (the new search-tool abstraction)
3. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md (current orchestrator brief)
4. ~/Dev/skills/repo-hunter/templates/orchestrator/hunt.md.template (the template scaffolded for new hunts)
5. ~/Dev/skills/repo-hunter/SKILL.md (may need updates to reflect new web-shape option)
6. The four hunt briefs designed in this campaign's parent session — design-dialect, competitor reverse-engineering, Danish DPO domain, domain naming — these are the live use cases.

WHAT TO DO:
- New scout template for web hunts: fetches a URL, extracts the relevant pattern/quote/screenshot, writes a gem record matching the evidence shape from 1.1.
- compile-assignments updated to generate web queries given a hunt brief. The current GitHub-shaped tool returned `no_viable_assignments` for the design-dialect run — fix the root cause.
- Hunt-config schema: a hunt declares `backend: "web" | "github" | "hybrid"`. Orchestrator dispatches scouts accordingly. For hybrid, the hunt can have separate lists of web scouts and GitHub scouts.
- Update the orchestrator template (templates/orchestrator/hunt.md.template) so new web hunts can be scaffolded from it.
- Update ~/Dev/skills/repo-hunter/SKILL.md if the template's contract changed — future agents must know the web option exists.
- Sanity check: scaffold the design-dialect hunt using the new template to make sure the shape works end-to-end. Don't run it yet — Step 4.1 does that as the real end-to-end test.

ACCEPTANCE:
- A new web-shaped hunt can be scaffolded by copying templates/ and filling in placeholders, same workflow as a GitHub hunt.
- compile-assignments for a web hunt returns viable assignments (no more `no_viable_assignments` failure mode).
- The scaffolded design-dialect hunt is ready to run.

OPEN QUESTIONS:
- Does compile-assignments share logic across backends, or are they cleanly separate paths? (Recommendation: separate — heuristics differ since GitHub uses code-search syntax and web uses natural-language phrase queries.)
- Should the SKILL.md update include a "when to scaffold web vs GitHub" decision guide for future agents?
```

## Step 4.1 — Re-run design-dialect hunt against upgraded app

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

The acceptance test for the whole campaign. Re-run the design-dialect hunt brief against the upgraded app. Verify it hits Danish gov properties, lands within the $15 budget target, synthesizes on Opus, and produces the deliverable the brief asked for — not gov design-system code repos.

```text
SCOPE: End-to-end validation. Scaffold and run the design-dialect hunt brief (drafted in this campaign's parent session) against the upgraded Repo Hunter. Verify it does what the previous GitHub-only run couldn't.

REQUIRED READING:
1. The design-dialect hunt brief — search the parent session for "Public Sector Design Dialect — Overnight Hunt", or check if it was saved to ~/Dev/Playground/design-dialect-hunter/orchestrator/hunt.md
2. ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md (Step 1.1 decisions)
3. ~/Dev/Playground/repo-hunter/docs/v2-decisions/budget-and-picker.md (Step 1.2 decisions)
4. The output of the previous GitHub-only run (orchestrator logs in this campaign's parent session — the baseline we're improving on)
5. ~/Dev/Playground/repo-hunter/ (the upgraded app)

WHAT TO DO:
- Scaffold the design-dialect hunt using the new web-shaped template from Step 3.2.
- Configure: web backend, $15 budget target ($17 hard cap), synthesis on Opus, scouts on Sonnet.
- Run the hunt end-to-end.
- Observe: did it hit borger.dk, virk.dk, sundhed.dk, the rendered GOV.UK pattern pages? Did the budget land near $15 without degrading synthesis? Did Opus actually run synthesis?
- Inspect the deliverable. Per the brief, it should be a README.md in ~/Dev/reuse-kit/public-sector-design-dialect/ with: Do/Don't table at top, color palettes with hex codes, typography ranges, form patterns, status communication, trust signals, micro-copy examples, anti-patterns.
- If the run reveals bugs or gaps, fix them and re-run. Document each fix as it's made.

ACCEPTANCE:
- The deliverable matches the design-dialect brief's intent — not just gov-code repos.
- Budget landed between $12 and $17.
- Synthesis ran on Opus (verify via cost telemetry).
- The hunt is repeatable: re-running next month for an updated dialect pass would just work.
- The reuse-kit output is discoverable via /reuse-kit afterward.

OPEN QUESTIONS:
- If the run produces a partial result (some gov properties hit, others missed), is that a 4.1 bug or a hunt-brief bug? Triage on the spot.
- Are there improvements to the hunt brief itself (Phase 1 design-dialect template tuning) that should land before the next public-sector hunt?
```

## Final review

A campaign-level final review catches **cross-phase shortcuts** — a primitive set up in one phase silently bypassed by another, intent claimed in one step but not delivered when read across the whole campaign. Run it once every phase is complete. Copy the prompt below, open a fresh Codex or Claude Code session in the repo, and paste:

```text
Run a final review on the Repo Hunter v2 campaign.

Plan: ~/Dev/Playground/repo-hunter/campaigns/repo-hunter-v2.md
Campaign: campaigns/repo-hunter-v2.md

Read every `## Step N.M — name` heading in the campaign markdown. For each, locate the acceptance criteria in its prompt body, and verify against the cumulative git diff that the criteria actually landed. Don't trust step receipts — read the diff.

Catch cross-step shortcuts: a primitive set up in one step silently bypassed by another (e.g., synthesis-budget reservation introduced in 2.1 but unused in 3.x), intent claimed in early steps but undermined by later ones (e.g., never-degrade-synthesis violated by a fallback path added later), dead code left behind, regressions in unrelated areas (e.g., the existing GitHub-shaped hunt no longer works because the abstraction in 3.1 broke it).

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
