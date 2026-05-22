# Repo Hunter v3 — Auto-routing & many use cases

> Right now Repo Hunter only knows one trick: searching code on GitHub. v3 teaches it to read your question and pick the right approach by itself — and gives it new skills, like figuring out whether the domain name you want is actually free to buy.

## Scope

v2 added a real web search backend but using it still requires the user to manually prefix `BACKEND=web:` or set an environment variable. The web profile catalog only knows content-discovery shapes (gov-pattern, design-system-page, competitor, domain-content, regulatory-source) — there's no domain-availability profile, no WHOIS, no registrar tools. The recent Domain Name Hunt for `dataforvaltning.dk`-class topics defaulted to GitHub code search and returned zero gems because of these two gaps. v3 closes them in three layers: (1) a topic classifier that auto-picks the backend + profile bundle from the topic text, with the existing `BACKEND=` prefix kept as a manual override; (2) a domain-availability profile end-to-end as the first concrete new use case — WHOIS lookups, registrar checks, trademark flags; (3) the MCP integration shape locked in so every future specialized profile can declare its own tools cleanly. Done = the Domain Name Hunt re-runs unprefixed, auto-routes to web + domain-availability, scouts have real availability tools, and the synthesis produces a ranked shortlist with per-TLD availability — and the pattern is repeatable for the next non-GitHub use case Christian wants.

## Context (locked decisions)

- **The classifier is heuristic, not LLM-based.** Keyword + URL + verb signals in the topic text. The complexity doesn't justify a model call on every hunt start.
- **`BACKEND=` prefix and `REPO_HUNTER_SEARCH_BACKEND` env var stay as the manual override.** The classifier only runs when neither is set.
- **Domain-availability is the first new use case.** It's the one that already failed, and it proves the pattern repeats outside GitHub-shaped hunts. The next profile (library-eval, market-research, whatever Christian picks) is out of scope for v3.
- **MCPs are how profiles get specialized tools.** Each profile declares which MCPs its scouts need. Generic profiles (gov-pattern, design-system-page) keep using only WebSearch + WebFetch; specialized profiles (domain-availability) layer MCPs on top.
- **No new external API keys for v3.** Use open-source / free WHOIS MCPs. Registrar APIs that need keys (Namecheap, Cloudflare) are documented as opt-in, not built.
- **v2 architecture stays untouched.** `compile-assignments` + `compile-assignments-web` fork, `source_key` namespacing, viewer contract — all preserved.
- **The viewer needs no rewrite.** Same gem shape, same `source_key` contract, same folder-is-API. New `domain:<name>.<tld>` keys flow through the existing `deriveSourceKey` helper.
- **Project lives at** `~/Dev/Playground/repo-hunter/`.
- **Validation target:** the same Domain Name Hunt prompt that returned zero gems. When re-run unprefixed against the upgraded app, it should produce a ranked shortlist with per-TLD availability for at least five candidates.

## How prompts work in this campaign

Each step activates a skill or runs a command and pastes a short prompt. The prompt provides only what the agent cannot know on its own:

- **Scope** — the specific thing this run is about.
- **Required reading** — file paths the agent must read first.
- **Output target** — where the result goes.
- **Open questions** — what to surface, not assume.

`<UPPERCASE_TOKENS>` are user-fillable placeholders. The Campaigns app shows an editable bar in the prompt card for them; copies use the substituted text.

## Progress checklist

### Phase 1 — Auto-routing: the classifier brain

- [x] Step 1.1 — Grill: classifier signals & routing rules
- [x] Step 1.2 — Implement: topic classifier pre-flight

### Phase 2 — Domain-availability profile end-to-end

- [x] Step 2.1 — Grill: domain-availability profile & MCP integration shape
- [x] Step 2.2 — Implement: domain-availability profile + MCP wiring

### Phase 3 — Validation

- [x] Step 3.1 — Re-run the Domain Name Hunt against upgraded app
- [x] Final review

Each step heading is followed by a `Model:` line (recommended agent + thinking effort) and a `Parallel:` line (which sibling steps can run alongside it).

## Step 1.1 — Grill: classifier signals & routing rules

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Pure thinking step. The classifier decides backend AND profile bundle from topic text alone. Several decisions need locking before any code: what signals exist, how to combine them, how to surface ambiguity, what the visible "auto-routed" affordance looks like, and where the classifier sits in the orchestrator pipeline. Phase 1.2 reads the decision doc and builds mechanically.

```text
/grill-me

SCOPE: Lock the topic classifier's design before code. The classifier reads the user's topic text and picks one of: backend (github / web / hybrid), profile bundle (gov-pattern / design-system-page / competitor / domain-content / regulatory-source / domain-availability / library / pattern / etc.). It should be smart enough to handle Christian's real hunts without a manual prefix in the common case.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/scripts/hunt-tools.mjs (compile-assignments and compile-assignments-web; the existing WEB_PROFILES heuristic at ~line 592 — note where it falls short)
2. ~/Dev/Playground/repo-hunter/orchestrator/hunt.codex.md:1528+ (current BACKEND= prefix logic)
3. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md:1574+ (Claude side of the same switch)
4. ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md (v2 architecture, profile catalog rationale)
5. ~/Dev/Playground/repo-hunter/campaigns/repo-hunter-v2.md (parent campaign — the four intended use cases)
6. The last Domain Name Hunt that returned zero gems (digest/runs/2026-05-21-093556/) — the canonical failure case the classifier needs to handle

QUESTIONS TO RESOLVE:
- What signals classify backend (github / web / hybrid)? URL/domain mentions, verb cues ("find a repo" vs "research X site" vs "check if X is available"), explicit topic markers, non-English topic text, mention of specific brands/projects?
- What signals classify profile? The existing WEB_PROFILES heuristic already does some of this for gov-pattern, design-system-page, competitor — extend that function, or fork into a richer classifier?
- How does the classifier handle ambiguity? Pick the highest-confidence single classification, propose hybrid, fall back to a user-driven default? What confidence threshold separates "auto-pick" from "ask"?
- How does the classifier surface its decision? Silent (log only) or visible in the run start ("Auto-routed: web + domain-availability")? Lean visible — it's the trust signal that justifies removing the manual prefix.
- Where does the classifier run? As a `classify-topic` pre-flight command in hunt-tools.mjs that emits JSON the orchestrator reads, OR inside compile-assignments itself? Lean pre-flight so both orchestrators (Claude + Codex) share one classifier with no duplication.
- Override behavior: BACKEND= prefix and REPO_HUNTER_SEARCH_BACKEND env stay. Should the start-run UI surface an "auto-routed" badge when no override was set, and a "manually routed" badge when one was?
- Test set: which existing topics (Christian's four v2 use cases + the failed domain hunt + a generic GitHub library hunt) become the canonical regression suite the classifier must classify correctly?

OUTPUT: A short decision doc at ~/Dev/Playground/repo-hunter/docs/v2-decisions/auto-classifier.md. This becomes the locked-decisions input for Step 1.2.

OPEN QUESTIONS to surface, not assume:
- Should the confidence threshold for auto-pick be tunable per-run, or hardcoded? Hardcoded keeps the surface small; tunable is a knob nobody twists in practice.
- When the classifier picks something Christian didn't intend, what's the recovery? Cancel + re-run with prefix is the obvious one — but is a one-click "re-classify as X" in the panel worth building, or is that scope creep?
- Does hybrid auto-detection make sense, or should hybrid stay user-driven (because mixed-backend hunts are usually a deliberate choice)?
```

## Step 1.2 — Implement: topic classifier pre-flight

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Take the locked design from 1.1 and implement the classifier as a pre-flight command in `hunt-tools.mjs`. Wire both orchestrators (Claude + Codex) to invoke it when no manual override is set. Surface the classification visibly in the live log so Christian can see what the system decided and why.

```text
SCOPE: Build the topic classifier per the locked decisions in 1.1. Pre-flight runs once at hunt start; both orchestrators (Claude + Codex) read its output and dispatch to the right compile-assignments + profile bundle. Manual overrides (BACKEND= prefix, REPO_HUNTER_SEARCH_BACKEND env) skip the classifier — they remain the escape hatch.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/auto-classifier.md (Step 1.1 decision doc — the source of truth)
2. ~/Dev/Playground/repo-hunter/scripts/hunt-tools.mjs (existing compile-assignments + compile-assignments-web; the WEB_PROFILES heuristic at ~line 592 — the classifier extends or replaces this per 1.1)
3. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md:1574+ (Claude BACKEND= switching logic — needs to call the classifier when no prefix/env)
4. ~/Dev/Playground/repo-hunter/orchestrator/hunt.codex.md:1528+ (Codex side of same switch)
5. ~/Dev/Playground/repo-hunter/viewer/server.mjs (run-start event emission — the classifier output may need to flow into the start banner via a new event field)

WHAT TO DO:
- Add `classify-topic` command to scripts/hunt-tools.mjs. Inputs: --topic <text>, optional --hint <github|web|hybrid> for biasing. Output JSON: { backend, profile, confidence, signals_matched: [...], fallback_reason }.
- Build the signal catalog per 1.1's locked decisions. Keep it as plain functions over the topic string — no regex DSL, no JSON config file, just code that's easy to read and extend.
- Wire both orchestrators to invoke classify-topic when neither BACKEND= prefix nor REPO_HUNTER_SEARCH_BACKEND env is set. The classifier output replaces the default-to-github fallback.
- The classifier's output flows into the run log as a structured event so the live panel can show "Auto-routed: web + domain-availability" (or whatever 1.1's banner format settled on).
- Test harness: a small script at scripts/classify-topic-test.mjs that runs the canonical topic set through the classifier and asserts expected backend/profile per topic. Run it as a smoke test.

ACCEPTANCE:
- `node scripts/hunt-tools.mjs classify-topic --topic "find a fast JSON parser in Rust"` → backend: github, profile: library.
- `node scripts/hunt-tools.mjs classify-topic --topic "Public Sector Design Dialect — borger.dk virk.dk sundhed.dk"` → backend: web, profile: gov-pattern (or hybrid per 1.1).
- `node scripts/hunt-tools.mjs classify-topic --topic "# Domain Name Hunt — Master Prompt … dataforvaltning.dk-class brief"` → backend: web, profile: domain-availability. (The profile itself doesn't exist until Phase 2; the classifier emits the label anyway. Phase 2.2 closes the loop.)
- When neither BACKEND= prefix nor env is set, both orchestrators consult the classifier and dispatch correctly. Verified by a tiny smoke run on each backend.
- Override paths (BACKEND= prefix, env var) still work and skip the classifier — verified by setting one and confirming the start log shows "Manually routed".
- The smoke test at scripts/classify-topic-test.mjs runs green.

OPEN QUESTIONS:
- If the classifier returns low confidence, should the orchestrator stop and ask, or proceed with the best guess? Lean best-guess + visible badge — stopping mid-run is worse UX than letting Christian re-run with an explicit override if the auto-pick was wrong.
- The signal catalog will need expansion over time. Where do new signals get added — code, or eventually a config file scouts can extend? Code is fine for v3; consider externalizing only if the catalog grows past ~30 rules.
```

## Step 2.1 — Grill: domain-availability profile & MCP integration shape

Model: Opus 4.7 · Extra High / GPT-5.5 · Extra High
Parallel: NO

Pure thinking step. The domain-availability profile is the first one that needs specialized tools — WHOIS, registrar APIs, trademark databases. The MCP integration shape gets locked here because every future specialized profile (library-eval, market-research, whatever comes next) will reuse the same mechanism. Settling both decisions together prevents Phase 2.2 from re-grilling mid-build.

```text
/grill-me

SCOPE: Lock the domain-availability profile shape AND the MCP integration mechanism. These compose — the profile is the first concrete consumer of profile-specific MCPs, so both decisions get made together. The MCP shape becomes the reusable pattern for every future specialized profile.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/scripts/hunt-tools.mjs (compile-assignments-web — profile catalog at ~line 543, query shapes, preflight strategy)
2. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md (web scout template — what tools scouts have access to today, where MCP injection would land)
3. ~/Dev/Playground/repo-hunter/orchestrator/hunt.codex.md (Codex side of same)
4. ~/Dev/Playground/repo-hunter/docs/v2-decisions/web-backend.md (existing profile catalog rationale; the "fork cleanly" decision; Decision 7's deriveSourceKey helper at viewer/server.mjs ~line 277)
5. ~/Dev/Playground/repo-hunter/docs/v2-decisions/auto-classifier.md (Phase 1.1 — the classifier needs to know about the domain-availability label, so the profile's name is locked here)
6. The Domain Name Hunt prompt saved in state/topic-prompts.json (or wherever Christian's recurring prompts live) — describes the gem shape the hunt should produce
7. https://modelcontextprotocol.io/ (general MCP concept refresher — the brief intro page is enough)

QUESTIONS TO RESOLVE:
- WHOIS strategy: open-source MCP server (which one — there are several published), or WebFetch against whois.org-style pages, or both? Trade-off: a dedicated MCP is more reliable and structured; WebFetch is universal but rate-limited, brittle, and produces messy gem evidence.
- Registrar availability: which registrar(s) to check, and via what mechanism? Namecheap's public API needs a key; Cloudflare's domain availability API similar; raw WHOIS answers "is registered" but not "is buyable at price Y via registrar X". Lean toward "WHOIS for is-registered, document registrar APIs as opt-in for v3.x".
- Trademark: USPTO / EUIPO have public search interfaces — WebFetch-able. Is a trademark-search MCP worth installing, or is WebFetch good enough? Lean WebFetch — trademark checks aren't per-scout-heavy.
- MCP declaration mechanism: how does a profile say "scouts of profile X get MCPs Y and Z in context"? Options: (a) static catalog mapping profile → MCP list in hunt-tools.mjs; (b) inline declaration in the profile's compile-assignments entry; (c) JSON config file scouts read at spawn. Lean (b) — keeps each profile self-contained, no separate catalog to keep in sync.
- Scout context: how does the orchestrator know to inject the profile's MCPs into a scout subagent's context? Claude Code's MCP config is per-session; Codex's is similar. The orchestrator may need to write a per-scout MCP fragment before spawning, or set an env var the spawned subagent reads.
- Gem shape for domain-availability: what does gem.meta look like? Owner/repo doesn't apply. Proposed shape: { domain: "x.dk", tlds: { ".dk": { available: bool, registrar_price_usd: number|null, source_url: "..." }, ".com": {...}, ".eu": {...} }, trademark_flags: [{ jurisdiction, mark, status, source_url }], audience_fit_note: "..." }. Grill the field list and confirm.
- source_key shape: "domain:<canonical-name>" follows the v2 namespace pattern. Confirm canonicalization rules (lowercase? TLD included or stripped? hyphens preserved?).
- Wave-1 scout queries: what does compile-assignments-web emit for a domain-availability hunt? Probably: { profile: "domain-availability", topic-derived candidate-name brainstorm queries (5 lenses from the Master Prompt), plus a per-candidate WHOIS-check assignment list }. Diverges meaningfully from the gov-pattern shape — confirm fork or extension.
- Preflight gate: WebSearch results for "domain naming X" aren't a useful preflight. What IS the preflight gate for this profile? Lean toward: "topic looks like a domain hunt" already gated by the classifier; preflight here just verifies the WHOIS MCP is reachable.

OUTPUT: A decision doc at ~/Dev/Playground/repo-hunter/docs/v2-decisions/domain-availability-and-mcps.md. Phase 2.2 reads this.

OPEN QUESTIONS to surface, not assume:
- Should the MCP integration shape be generic enough that future profiles (library-eval, market-research) can declare their own MCPs without touching core orchestrator code? Lean yes — that's the whole point of the pattern; if 2.1 settles on something profile-specific, 2.2 should note the refactor needed later.
- Are there MCP servers Christian already has installed (visible via `claude mcp list` or his `~/.codex/mcp/` config) that domain-availability should reuse instead of installing new ones?
- Should the domain-availability profile have its own synthesis prompt (TLD comparison table format), or does the generic synth template handle it? If the generic doesn't, surface this as a v3.x follow-up — don't bloat v3 with a synth rewrite.
```

## Step 2.2 — Implement: domain-availability profile + MCP wiring

Model: Opus 4.7 1M · Extra High / GPT-5.5 · Extra High
Parallel: NO

Implement the locked decisions from 2.1 end-to-end. The domain-availability profile becomes a working hunt type. The MCP integration mechanism becomes the reusable pattern for every future specialized profile. The viewer renders new `domain:<name>` source keys without rewrites.

```text
SCOPE: Build domain-availability as a working profile end-to-end, plus the MCP integration shape that future specialized profiles will reuse. Scouts can actually run, gems get emitted with availability data, the viewer renders them.

REQUIRED READING:
1. ~/Dev/Playground/repo-hunter/docs/v2-decisions/domain-availability-and-mcps.md (Step 2.1 decision doc — source of truth)
2. ~/Dev/Playground/repo-hunter/docs/v2-decisions/auto-classifier.md (Step 1.1 — confirms the profile label the classifier emits matches what we build here)
3. ~/Dev/Playground/repo-hunter/scripts/hunt-tools.mjs (compile-assignments-web — the WEB_PROFILES catalog gets a new entry; the MCP declaration mechanism lands here)
4. ~/Dev/Playground/repo-hunter/orchestrator/hunt.md (web scout template — needs the MCP injection logic per scout)
5. ~/Dev/Playground/repo-hunter/orchestrator/hunt.codex.md (Codex side of same)
6. ~/Dev/Playground/repo-hunter/viewer/server.mjs (deriveSourceKey helper at ~line 277 — extends to "domain:<name>" namespace)
7. ~/Dev/Playground/repo-hunter/state/findings.db schema (gem_status, gems tables — new source_key shape must work with existing queries)

WHAT TO DO:
- Add `domain-availability` to the WEB_PROFILES catalog in compile-assignments-web. Profile-specific query generation: candidate brainstorm (5 lenses from the Master Prompt — literal-word, place-name, older-word, function/verb, adjacent-concept) plus per-candidate WHOIS-check assignments.
- Implement the MCP declaration mechanism per 2.1's locked design. A profile's entry declares which MCPs scouts need; the orchestrator writes per-scout MCP config before spawning the subagent.
- Install / configure the chosen WHOIS MCP server. Document the install path in the decision doc (so re-running this campaign on another machine is a copy-paste).
- Scout template for the domain-availability profile: WebSearch + WebFetch + WHOIS MCP + trademark-search guidance. Gem emission shape matches 2.1's locked spec ({ domain, tlds: {...}, trademark_flags, audience_fit_note }).
- source_key derivation in viewer/server.mjs's deriveSourceKey helper: extend to handle "domain:<name>" — the helper already namespaces "web:" and "<repo>:<path>" from v2.
- Test fixture: a tiny smoke hunt with one candidate name. Asserts WHOIS MCP reachable, asserts gem emitted with the new shape, asserts source_key matches the namespace pattern.

ACCEPTANCE:
- The auto-classifier (from Phase 1) routes the Domain Name Hunt prompt to backend=web, profile=domain-availability — without any prefix.
- A scout in the domain-availability profile has WHOIS + WebSearch + WebFetch tools in its context at spawn time (verifiable in the scout's log or by the MCP being invoked).
- A smoke hunt with a single candidate name produces one gem with the locked shape. JSON fields match 2.1's spec exactly.
- source_key for that gem is "domain:<candidate>.<tld>" and `state/findings.db` accepts it via the existing setGemStatus path.
- The MCP declaration mechanism is generic — a code comment in compile-assignments-web shows how to add a hypothetical future profile (e.g., `library-eval`) with its own MCP list. The pattern is clearly reusable, not domain-availability-specific.
- The viewer renders the new gem (gem card visible, source_key resolves, deep-link from chip works).

OPEN QUESTIONS:
- If the WHOIS MCP times out or rate-limits mid-scout, what's the fallback? WebFetch against whois.org? Skip the candidate? Surface a soft warning in the scout's gem? Lean WebFetch fallback with a "low-confidence availability" flag on the gem.
- Trademark check depth: each candidate against USPTO + EUIPO + DKPTO (Danish), or just the primary jurisdiction implied by the topic's language/audience? Lean primary-only for v3; multi-jurisdictional is a v3.x polish.
- Synthesis prompt: does domain-availability need its own synth template (TLD comparison table format), or does the generic synth template handle it? If the generic doesn't, surface as a v3.x follow-up — don't bloat this step with a synth rewrite.
```

## Step 3.1 — Re-run the Domain Name Hunt against upgraded app

Model: Manual — no agent
Parallel: NO

End-to-end validation. Christian re-runs the same Domain Name Hunt prompt that returned zero gems in `digest/runs/2026-05-21-093556/`. Verifies the classifier fires, the new profile runs, scouts have real tools, and the synthesis produces an actionable shortlist. This is observation work — no agent edits code.

```text
SCOPE: End-to-end validation of the v3 stack. Re-run the canonical failure case (the Domain Name Hunt that returned zero gems) against the upgraded app, without any manual prefix. Verify each layer of v3 fires correctly.

WHAT TO DO (manual — Christian runs this in the viewer):
1. Open the new-run modal in Repo Hunter.
2. Paste the full Domain Name Hunt master prompt (the same one used in the failed run). No BACKEND= prefix.
3. Start the hunt.
4. Verify the start banner / log line shows the classifier's decision: "Auto-routed: web + domain-availability" (or whatever banner format Step 1.1 settled on).
5. Watch the live panel:
   - Scouts spawn under the domain-availability profile.
   - Scout logs show WHOIS MCP being invoked (or WebFetch fallback per Step 2.2's open-question resolution).
   - Gems land with the locked shape: { domain, tlds: {...}, trademark_flags, audience_fit_note }.
6. After exit, verify:
   - At least 5 gem candidates were produced (not zero).
   - Each gem has a per-TLD availability map.
   - The synthesis output is a ranked / categorized shortlist with availability per TLD per candidate — not a generic "kept/borderline" GitHub-shaped dump.
7. If anything misses, capture the gap in a note for the final review.

ACCEPTANCE:
- The hunt runs unprefixed (the auto-classifier did its job).
- At least 5 candidate gems produced (vs. zero in the failed baseline).
- Each gem's per-TLD availability map is populated for at least the primary TLD (.dk for the dataforvaltning-class brief).
- The synthesis is recognizably "domain shortlist" shaped, not generic.

OPEN QUESTIONS:
- If the hunt produces gems but the synthesis still uses the generic GitHub-shaped template, that's a known v3.x follow-up (flagged in Step 2.2). Note it for the v3.x backlog, don't reopen v3 over it.
- If the WHOIS MCP is unreliable in practice (rate-limit, intermittent failures), evaluate whether the WebFetch fallback is good enough or whether a different WHOIS MCP needs swapping in — that's a v3.x evaluation, not a v3 blocker.
```

## Final review

A campaign-level final review catches **cross-phase shortcuts** — a primitive set up in one phase silently bypassed by another, intent claimed in one step but not delivered when read across the whole campaign. Run it once every phase is complete. The user copies the prompt below, opens a fresh Codex or Claude Code session in the repo, and pastes:

```text
Run a final review on the Repo Hunter v3 — Auto-routing & many use cases campaign.

Plan: /Users/christiankatzmann/Dev/Playground/repo-hunter/campaigns/repo-hunter-v3.md
Campaign: campaigns/repo-hunter-v3.md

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
