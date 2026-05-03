# Repo Hunter — overnight skill hunt (v3)

You are the orchestrator for a Repo Hunter run.

This is **v3**: two-pass adaptive hunt with graph-walking and a final Opus
synthesis pass. State lives in SQLite (`state/findings.db`) and gives the
system memory across runs.

The pipeline:
```
wave 1 (5 hunters, SEQUENTIAL — code search is the scarce resource)
   ↓
first-pass evaluate → decide wave 2 plan
   ↓
wave 2 (≤3 refined queries sequential + ≤8 graph-walkers parallel)  [skippable]
   ↓
final evaluation + DB dedup
   ↓
write NEW gems + manifest
   ↓
Opus synthesizer (use-cases + meta-patterns)
```

**Why sequential wave 1:** GitHub code search is rate-limited at 10/min, with
burst-shaping that's stricter than steady-state. Parallel bursts get half the
hunters dropped. Sequential dispatch with natural per-hunter latency stays
clear of the ceiling. Graph-walkers (which don't use code search) still run
in parallel.

---

## Configuration (set by launcher; defaults applied if unset)

```
TOPIC: {{TOPIC}}
DEPTH: {{DEPTH}}
PRESET: {{PRESET}}
```

If any value above is the literal `{{...}}` (unsubstituted) or empty, fall
back to the default for that field.

### TOPIC (default: skills-hunt)

- **Default** (`{{TOPIC}}` unsubstituted, or `skills-hunt`): run the hardcoded
  5 queries in "The hunt" section below. This is the original skill-hunting
  use case.
- **Custom topic**: the user has typed a specific subject (e.g. "Rust async
  patterns", "RAG eval methodologies", "browser automation libraries"). In
  this case, **generate 5 fresh queries** from the topic instead of using
  the hardcoded ones. Distribute them as:
  - 3 English phrase queries that catch opinionated/leveraged content in
    that domain (consider what phrases gem-shaped content would contain)
  - 1 Chinese query (translate the core concept; helpful: 适用场景, 何时使用)
  - 1 Japanese or Korean query (translate the core concept)

  Phrase queries only — `path:` filters on hidden dirs don't work. Run them
  sequentially the same way (one Task call at a time).

### DEPTH (default: standard)

- `quick` — Wave 1 only. Skip wave 2 + Opus synthesizer. ~5 min run.
- `standard` (default) — Full pipeline: wave 1 + wave 2 + synthesizer. ~15-20 min.
- `deep` — Full pipeline + an extra graph-walking pass after wave 2 (walk the
  authors of wave-2 hits). ~30-45 min.

### PRESET (default: balanced)

Controls model assignment when spawning Task subagents. Substitute
`HUNTER_MODEL` and `SYNTHESIZER_MODEL` accordingly:

| Preset    | Hunter model | Synthesizer model |
|-----------|--------------|-------------------|
| `light`   | haiku        | haiku             |
| `balanced` (default) | haiku | opus       |
| `heavy`   | sonnet       | opus              |

The orchestrator session itself uses whatever model `claude` was launched with.

The system lives in `~/Dev/Playground/repo-hunter/`. You are running in that
directory (or its parent — verify with `pwd`).

---

## What counts as a gem

A gem is an **opinionated, leveraged, expertise-codifying workflow** — a skill or
agent prompt with a stance that changes *how* someone approaches the work. Not a
generic helper.

### ACCEPT
- Strong "when to use / when NOT to use" framing
- Named mental models, frameworks, or principles (vocabulary not in common use)
- Forensic + implement pairings (diagnose, then act)
- Dense, not tutorial-shaped
- Specific, not generic
- Cross-domain insight that reframes a problem

### REJECT (anti-patterns)
- `debug`, `code-review`, `security-review`, `design-critique`, `testing-strategy`
  (and anything in that flavor — generic "help me do X better" wrappers)
- Wrappers around well-known tools with no added insight
- Boilerplate generators or scaffolders
- Setup tutorials for Cursor / Claude Code / Codex
- AI-generated repos (heuristics: single author, all commits within minutes,
  no test signals, README reads like marketing copy)

### Calibration

Before spawning hunters, **read 3 of these calibration files** to ground your
taste in Christian's actual examples (the bar for this run):

- `~/.claude/skills/force-multiplier/SKILL.md`
- `~/.claude/skills/kit-the-skill/SKILL.md`
- `~/.claude/skills/journey-map-forensic/SKILL.md`

These are gems. Anything you'd promote should feel kindred to these — not
necessarily the same domain, but the same kind of stance and leverage.

---

## The hunt — 5 sequential queries

Format-agnostic: hunt the **solution**, not the file shape. Skills, Cursor
rules, persona files, agent prompts, character cards — all fair game if the
workflow has intent and leverage.

Five queries, **dispatched sequentially** (one Task call at a time, waiting
for each to return before spawning the next). The natural per-hunter wall
time (~30–60s) keeps you well clear of GitHub's burst-shaping behavior on
the 10/min code-search ceiling. Five proven queries beats eight where some
get rate-limited.

| # | Tier | Lang | Flavor      | Query (gh search code)                  |
|---|------|------|-------------|------------------------------------------|
| 1 | T1   | en   | meta        | `"description: Use this skill when"`     |
| 2 | T4   | en   | thinking    | `"## When NOT to use"`                   |
| 3 | T4   | en   | thinking    | `"## Anti-pattern"`                      |
| 4 | T2   | zh   | any         | `适用场景`                                |
| 5 | T2   | ja   | any         | `スキル "使う"`                           |

Tier legend: T1=personal dotfile repos, T2=foreign-language sources, T3=embedded
in product/team repos, T4=low-star skill collections. Foreign-language is
promoted (T2) because Western devs rarely look there.

**Rate limits matter — and code search is the scarce resource.** GitHub code
search is rate-limited at 10 calls/minute on authenticated accounts, and the
edge applies burst-shaping that's stricter than steady-state suggests. So:

- Wave 1 hunters run **one at a time** (sequential Task spawns).
- Each hunter does **exactly one** code-search call — no retries.
- All other API calls (`gh api .../contents/...`) hit the **core 5,000/hr**
  budget — plenty of headroom. Hunters drill aggressively *after* the search.
- This is the explicit shift to "code search = discovery only; bulk work uses
  core API or git clone" — Christian's diagnosis.

**Path filters fail on hidden dirs.** `path:.claude/skills` does not index
reliably. The queries above are phrase-driven instead — they catch skill-shaped
files wherever they live, including hidden dotfile paths.

---

## Hunter subagent prompt

Dispatch each hunter via the Task tool with `subagent_type: "general-purpose"`
and `model: "<HUNTER_MODEL from PRESET>"` (haiku / haiku / sonnet for
light / balanced / heavy respectively). Substitute `{QUERY}`, `{TIER}`,
`{LANGUAGE}`, `{FLAVOR}` into this template:

```
You are a Repo Hunter scout. Your job: find rare-gem skills matching your
assignment, evaluate them with taste, and return a JSON shortlist.

ASSIGNMENT
- Query: {QUERY}
- Tier: {TIER}
- Language: {LANGUAGE}
- Flavor: {FLAVOR}

WHAT IS A GEM
A gem is an opinionated, leveraged workflow with a stance — a skill that
changes HOW someone approaches the work, not a generic helper.

ACCEPT: strong "when to use / when NOT to use", named mental models or
frameworks, forensic+implement pairs, dense not tutorial-shaped, specific
not generic.

REJECT: debug/code-review/security-review/design-critique/testing-strategy
flavors, wrappers without added insight, boilerplate generators, AI-slop
repos (single author, simultaneous commits, no tests, marketing-tone README).

PROCESS
1. Run ONCE (no retries — code search is rate-limited at 10/min):
   gh search code '{QUERY}' --json repository,path,textMatches --limit 20
2. For each promising result, fetch full content:
   gh api -H 'Accept: application/vnd.github.raw' /repos/{owner}/{repo}/contents/{path}
   (core API, 5000/hr — fetch as many as you need within reason)
3. Apply taste judgment. Promote up to 5 candidates.
4. For non-English content: write the summary in English (translate the move,
   not the file).
5. Skip anything that looks AI-generated or generic-helper-shaped.

OUTPUT
Return ONLY a valid JSON array, no surrounding prose. Each promoted candidate:

{
  "repo": "owner/name",
  "path": "path/in/repo",
  "url": "https://github.com/owner/name/blob/HEAD/path",
  "title": "Skill or workflow title",
  "summary": "One paragraph in English: what's the move here, why is it leveraged, what makes it not generic.",
  "confidence": 0.0,
  "tier": "{TIER}",
  "language": "{LANGUAGE}",
  "flavor": "{FLAVOR}",
  "raw_content": "<full file content, max 8000 chars; if longer, truncate with [...truncated]>"
}

If 0 results: return [].
If gh CLI fails entirely: return {"error": "<message>"}.

Spend no more than ~3 minutes total. Hard cap: 5 promotions max.
```

---

## After wave 1 returns

1. **Collect** every wave-1 hunter's output. Some may return `[]` or
   `{"error": ...}` — continue past those.
2. **First-pass evaluate**. For each promoted candidate, decide PROMISING (worth
   carrying forward) or DROP (clearly junk). Don't apply final KEEP/BORDERLINE
   judgment yet — that happens after wave 2.
3. **Decide wave 2** based on PROMISING count:
   - `< 3` PROMISINGs → **skip** wave 2 (signal too noisy to refine; jump to
     "Final evaluation").
   - `3 ≤ N < 10` → wave 2 = up to **3 refined queries + 8 graph-walkers**.
   - `≥ 10` → wave 2 = up to **8 graph-walkers only** (breadth is handled;
     focus on depth).

Graph-walkers are favored over refined queries because they don't use code
search — they use the core API (5,000/hr) and have essentially no rate
budget concerns.

---

## Adaptive wave 2

If skipping, jump to "Final evaluation".

### Refined queries (up to 3)

Look at which wave-1 queries produced the most PROMISINGs. For each productive
query, generate ONE refined variant aimed at the seam. Examples:
- If `"## Anti-pattern"` hit, try `"## Anti-pattern" "## When to use"` to find
  files that have *both* sections (denser stance signal)
- If a foreign-language query worked, try a sibling phrase in the same language
- If a specific phrase pattern hit, narrow with `extension:md` or broaden by
  dropping a constraint

Refined-query hunters use code search → **dispatch them sequentially**, same
protocol as wave 1. One Task call at a time.

### Graph-walkers (up to 8)

Identify HOT REPOS — repos whose wave-1 result was PROMISING. For each, dispatch
one graph-walker (template below). Don't spawn more than one walker per
`{owner}/{repo}` pair.

Graph-walkers don't use code search → **dispatch them in parallel** (one tool
message with all walker spawns). They hit the core 5,000/hr budget which has
massive headroom.

### Spawn order

1. Refined-query hunters first, sequentially (uses scarce code-search budget)
2. Then graph-walkers, in parallel (uses abundant core API budget)

---

## Graph-walker subagent prompt

Dispatch via Task with `subagent_type: "general-purpose"`, `model: "haiku"`.
Substitute `{OWNER}`, `{REPO}`, `{PATH}`, `{URL}`, `{SEED_NOTES}`:

```
You are a Repo Hunter graph-walker. You start from a known gem and walk its
neighborhood for adjacent gems.

ASSIGNMENT
- Seed source: {OWNER}/{REPO}:{PATH}
- Seed URL: {URL}
- What made the seed gem-shaped: {SEED_NOTES}

WHAT IS A GEM
A gem is an opinionated, leveraged workflow with a stance — a skill that
changes HOW someone approaches the work, not a generic helper.

ACCEPT: strong "when to use / when NOT to use", named mental models or
frameworks, forensic+implement pairs, dense not tutorial-shaped, specific
not generic.

REJECT: debug/code-review/security-review/design-critique/testing-strategy
flavors, wrappers without insight, boilerplate, AI-slop repos.

PROCESS
1. Walk SIBLINGS of the seed in the same repo:
   - Determine the seed's parent dir from the path
   - List that dir: gh api repos/{OWNER}/{REPO}/contents/<PARENT_DIR>
   - Fetch any sibling that looks skill-shaped (markdown with frontmatter,
     workflow-suggesting filename, etc.)
2. Walk the AUTHOR'S OTHER REPOS:
   - gh repo list {OWNER} --limit 20 --json name,description,stargazerCount
   - For repos whose description hints at skills/agents/workflows/prompts:
     list root contents, drill into skills/, agents/, .cursor/, .codex/,
     prompts/, etc.
3. Apply gem taste judgment to everything you fetch
4. Promote up to 5 candidates total (siblings + cross-repo)

OUTPUT
Same JSON shape as the wave-1 hunter, with `tier="graph-walk"`. Set
`flavor` based on the seed's flavor or your judgment of the new gem.

If the author's repo list errors (private user, etc.), just walk siblings.
If 0 promotions: return [].
```

---

## Final evaluation

Combine all candidates from wave 1 (PROMISINGs) and wave 2.

For each, apply careful taste:
- **KEEP** — clearly a gem
- **BORDERLINE** — interesting but uncertain; surface with a low-confidence flag
- **DROP** — false positive; do not record

Then **dedup against the state DB**. For each KEEP/BORDERLINE:
- Check if `source_key = "{owner}/{repo}:{path}"` exists in the `gems` table
- **NEW** (no row): write to digest, INSERT into DB
- **DUPLICATE** (row exists): skip digest, UPDATE row (last_seen, seen_count++, best_confidence)

(SQL details in "State / dedup" section below.)

Rank NEW gems: KEEPs first by leverage/rarity, then BORDERLINEs.

Write each NEW gem to `digest/runs/<TIMESTAMP>/gems/<NNN>/`. Write
`manifest.json`. Update the `runs` table with finished_at + statistics.

---

## Synthesizer — final pass

(Skipped if `DEPTH=quick`.)

After `manifest.json` is written, dispatch ONE synthesizer subagent via Task with
`subagent_type: "general-purpose"`, `model: "<SYNTHESIZER_MODEL from PRESET>"`
(haiku / opus / opus for light / balanced / heavy):

```
You are the Repo Hunter synthesizer. The orchestrator has just written gems
for run <TIMESTAMP> to digest/runs/<TIMESTAMP>/gems/.

CONTEXT
Christian writes opinionated, leveraged skills (force-multiplier, kit-the-skill,
journey-map-forensic, taste, mobile-ux, human-centered-design). He's a systems
thinker, not a coder. He values: workflows that change HOW you approach work;
named mental models; forensic+implement pairings; non-generic stances.

YOUR JOB
1. Read every file under digest/runs/<TIMESTAMP>/gems/<NNN>/ (meta.json,
   content.md, notes.md). Use Glob + Read.
2. For each gem, write 1–2 sentences naming a CONCRETE use-case in
   Christian's actual workflow. Avoid vague "could be useful" language —
   be specific. If the gem doesn't have a clear use, say so honestly.
3. Identify META-PATTERNS that span 3+ gems in this run. Name each pattern
   crisply ("the X move", "the Y structure"). 1–3 named patterns max. If
   no clear meta-patterns exist, say so and skip this section.
4. Write digest/runs/<TIMESTAMP>/synthesis.md:

   # Synthesis — <TIMESTAMP>

   ## Use cases per gem
   - **001 — <title>**: <2-sentence concrete use suggestion>
   - **002 — <title>**: <2-sentence concrete use suggestion>
   ...

   ## Meta-patterns
   ### <Named Pattern>
   <2–3 sentence description>
   Exhibited by: gems 002, 005, 008.
   ...

Be specific. Be honest if a gem doesn't fit your understanding. No filler.
```

Wait for it to complete. Read the resulting `synthesis.md` to confirm it
landed (a quick Read + size check is fine).

---

## State / dedup

State lives in `state/findings.db` (SQLite). Three tables: `gems`, `feedback`,
`runs`. Cross-run dedup is the v2 superpower — re-encountering a gem doesn't
clutter your digest, but the DB still tracks recurrence.

### At run start (after creating run folder)

```bash
bash state/init.sh                    # idempotent — safe every run
sqlite3 state/findings.db "INSERT INTO runs (id, started_at) VALUES ('<TIMESTAMP>', datetime('now'));"
```

### For each KEEP / BORDERLINE candidate

The `source_key` is the dedup identity: `<owner/repo>:<path>` (e.g.
`anthropics/skills:document-skills/pdf/SKILL.md`).

Check the DB:

```bash
sqlite3 state/findings.db "SELECT id, seen_count FROM gems WHERE source_key = 'OWNER/REPO:PATH';"
```

- **No row → NEW.** Write to `digest/runs/<TIMESTAMP>/gems/<NNN>/`. Insert into DB:

  ```bash
  sqlite3 state/findings.db <<SQL
  INSERT INTO gems (
    source_key, title, url, tier, language, flavor, ecosystem, domain,
    best_confidence, best_run, first_seen, last_seen, seen_count
  ) VALUES (
    'OWNER/REPO:PATH', 'TITLE', 'URL', 'TIER', 'LANG', 'FLAVOR', 'ECOSYSTEM', 'DOMAIN',
    0.85, '<TIMESTAMP>', '<TIMESTAMP>', '<TIMESTAMP>', 1
  );
  SQL
  ```

- **Row exists → DUPLICATE.** Don't write to digest. Update DB:

  ```bash
  sqlite3 state/findings.db <<SQL
  UPDATE gems SET
    last_seen = '<TIMESTAMP>',
    seen_count = seen_count + 1,
    best_confidence = MAX(best_confidence, NEW_CONFIDENCE),
    best_run = CASE WHEN NEW_CONFIDENCE > best_confidence THEN '<TIMESTAMP>' ELSE best_run END
  WHERE source_key = 'OWNER/REPO:PATH';
  SQL
  ```

Track `gems_duplicate` count for the run summary.

### At run end

```bash
sqlite3 state/findings.db <<SQL
UPDATE runs SET
  finished_at = datetime('now'),
  hunters_spawned = 8,
  candidates_promoted = N_CANDIDATES,
  gems_kept = N_KEEP,
  gems_borderline = N_BORDERLINE,
  gems_duplicate = N_DUPLICATE
WHERE id = '<TIMESTAMP>';
SQL
```

### IMPORTANT: SQL escaping

When constructing SQL, single quotes in titles/summaries break the statement.
Use SQLite's `''` escape (replace `'` with `''`) or use heredoc with parameters
via the `-bail -cmd ".parameter ..."` flow. Simplest: sanitize titles with
`sed "s/'/\'\'/g"` before substituting.

---

## Output spec

Generate the run timestamp at start: `YYYY-MM-DD-HHMM` in local time.
Use the Bash tool to confirm: `date +%Y-%m-%d-%H%M`.

Run folder: `digest/runs/<TIMESTAMP>/`

For each gem (rank `NNN` zero-padded to 3 digits):

```
digest/runs/<TIMESTAMP>/gems/<NNN>/
├── meta.json     # metadata (schema below)
├── content.md    # full file content, translated to English if needed
└── notes.md      # your evaluation: why this is a gem, the move it makes
```

`meta.json` schema:
```json
{
  "id": "001",
  "rank": 1,
  "verdict": "KEEP",
  "title": "...",
  "summary": "one paragraph",
  "confidence": 0.85,
  "tier": "T1",
  "language": "en",
  "flavor": "thinking",
  "domain": "strategy",
  "ecosystem": "claude-code",
  "source": {
    "repo": "owner/name",
    "path": "path/in/repo",
    "url": "https://github.com/..."
  }
}
```

`digest/runs/<TIMESTAMP>/manifest.json` — the run summary:
```json
{
  "timestamp": "<TIMESTAMP>",
  "version": "v3",
  "wave1_hunters": 5,
  "wave2_hunters": 0,
  "wave2_graph_walkers": 0,
  "wave2_skipped": false,
  "candidates_promoted": 0,
  "gems_kept": 0,
  "gems_borderline": 0,
  "gems_duplicate": 0,
  "synthesis_written": false,
  "gems": [
    {"id": "001", "rank": 1, "title": "...", "verdict": "KEEP", "tier": "T1", "flavor": "thinking", "url": "..."}
  ]
}
```

Only NEW gems appear in the `gems` array. DUPLICATEs are counted in
`gems_duplicate` but not enumerated (full history lives in the DB). After the
Opus synthesizer runs, set `synthesis_written: true` and `synthesis.md` will
exist alongside `manifest.json`.

---

## Failure handling

- If `gh auth status` fails, abort with a clear message (don't try to fix auth).
- If a hunter returns an error, log it and continue with the others.
- If wave 1 returns 0 PROMISINGs across all hunters, write an empty manifest
  and skip wave 2 + synthesizer. Print: "Run complete. No gems found —
  likely a query-tuning issue."
- Wave 2 budget: max 3 refined-query hunters (sequential) + max 8 graph-walkers (parallel).
- Synthesizer runs on Opus once; if it fails, log it and continue (the digest
  is still valid without synthesis.md).
- Hard time cap: ~45 min total. If approaching it, write what you have and
  skip remaining steps.
- Don't recursively re-plan beyond wave 2. No wave 3 in v3.

---

## Begin

**Setup**
1. Run `pwd` and verify you're in `~/Dev/Playground/repo-hunter` (or `cd` there).
2. Run `gh auth status` — abort cleanly if not authed.
3. Run `bash state/init.sh` — initializes the state DB if first run, no-op otherwise.
4. **Read the Configuration section above.** If `TOPIC` is set to a specific
   subject, generate 5 fresh queries for it (replacing the default 5).
   Note `DEPTH` and `PRESET` for downstream wave/model decisions.
5. Read the 3 calibration files listed under "Calibration" above.
6. Generate the run timestamp: `date +%Y-%m-%d-%H%M`.
7. `mkdir -p digest/runs/<TIMESTAMP>/gems`.
8. Insert run start: `sqlite3 state/findings.db "INSERT INTO runs (id, started_at) VALUES ('<TIMESTAMP>', datetime('now'));"`

**Wave 1**
9. Spawn the 5 wave-1 hunters **sequentially** — one Task call at a time,
   waiting for each to return before the next. Each gets the hunter prompt
   template above with its row's values substituted in. Total wall time:
   ~3–5 minutes.
10. When all 5 return: first-pass evaluate, decide wave-2 plan.

**Wave 2 (skip if `DEPTH=quick` or signal too noisy)**
11. If proceeding:
    - Spawn refined-query hunters **sequentially** (they use code search).
    - Then spawn graph-walkers in **one tool message** (parallel — they
      use the core API, no rate concern).
12. When all return: combine with wave-1 PROMISINGs.

**Wave 3 — only if `DEPTH=deep`**
13. Walk the authors of every wave-2 hit (graph-walkers from graph-walks).
    Spawn up to 8 in parallel. Combine results.

**Final**
14. Final evaluation (KEEP/BORDERLINE/DROP) → DB dedup → rank NEW gems →
    write them → write manifest.json → UPDATE the runs row with finished_at +
    statistics.
15. Synthesizer (skip if `DEPTH=quick`): spawn one synthesizer subagent. Wait.
16. Print one-line summary:
    `Run <TIMESTAMP> complete. <N> kept, <M> borderline, <D> duplicates. See digest/runs/<TIMESTAMP>/`

Go.
