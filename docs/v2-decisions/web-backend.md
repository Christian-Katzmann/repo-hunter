# Web Backend — Locked Decisions (Phase 1.1 / Repo Hunter v2)

Status: **LOCKED** for Phase 3 implementation. Anything below is a real
commitment — not a "we'll see how it goes." Phase 3 reads this and
mechanically builds.

The campaign already locked the higher-level shape (hybrid backend,
folder-is-API preserved, hunts declare backend). This doc settles the
seven open questions that Phase 3 needs answered.

---

## TL;DR

| Question | Decision |
|---|---|
| Search API | **Anthropic `WebSearch` + `WebFetch` (subscription-included)** as the v2 web backend. Tavily kept as a documented swap, not built. |
| Abstraction location | **Hunt-config declares `backend`; scout templates are per-backend; the orchestrator dispatches the right template.** No runtime "scout chooses tool" layer. |
| Evidence shape | **URL + extracted markdown excerpt + page title + favicon URL.** Screenshots are an opt-in per-hunt flag (`capture: "screenshot"`) using `mcp__chrome-devtools__take_screenshot`. |
| `source_key` shape | **`web:<canonical-url>`** — namespaced prefix so SQL can tell types apart without a new column. |
| compile-assignments | **Fork cleanly.** New `compile-assignments-web` command in `hunt-tools.mjs`. Shares low-level helpers (`keywords`, `cleanTopic`, file IO), forks the profile catalog + preflight logic. |
| Hybrid hunts | **Supported as a first-class config.** Hunt declares `backends: { github: [...], web: [...] }`. GitHub stays sequential; web runs in parallel. |
| Viewer touch | **One small server.mjs change** to make `source_key` derivation handle web gems. No `index.html`/`app.js`/`style.css` rewrites required. |

---

## Decision 1 — Search API: subscription-first

**Decision.** The v2 web backend uses Anthropic's built-in `WebSearch`
+ `WebFetch` tools, invoked from within the scout subagent. No new
external API key, no new line item, no new dependency. For Codex
parity, scouts use Codex's `browser`/`web` tools.

**Why this over Tavily / Brave / Exa.**

- **Subscription already covers it.** Christian's Claude Pro covers
  `WebSearch` + `WebFetch` token usage. Tavily's "free" tier is 1k
  searches/month; their paid plan is $30/mo flat. Brave is $5/1k
  queries. Exa is per-query. All real money; none of them buy us
  evidence we can't get for free.
- **Two tools = full evidence.** `WebSearch` returns URLs + snippets.
  `WebFetch` returns extracted markdown of the page. That's exactly the
  "URL + quoted excerpt" the hunt brief calls for, with no glue.
- **No new failure surface.** API key rotation, vendor downtime,
  per-call billing reconciliation, Danish-language coverage — all of
  it is moot when the tool is inside the same Claude session that
  already runs the hunt.
- **Rate-limit profile is generous.** WebSearch in the Claude Code
  harness is parallel-safe (no documented per-minute cap that we'd hit
  at the wave-1 scale of 5 scouts). This is the key architectural
  difference from GitHub code search: wave-1 web scouts can spawn in
  **parallel** (one tool message, all 5 at once), not sequential.
- **Multilingual / Danish coverage.** Anthropic's web index is reportedly
  Brave-backed, which has solid Danish coverage. Tavily's own backend
  is a Google/Bing composite; not categorically better for `borger.dk`-
  shaped queries.

**What we give up by not picking Tavily.**

- No "find similar pages to URL X" semantic search (Exa's superpower).
  We compensate via topic-driven WebSearch queries plus per-domain
  WebFetch walking — same effect, slightly less elegant.
- No screenshot-included-in-search-result (none of them have this
  anyway — screenshots are a separate Chrome DevTools call regardless).
- Reproducibility: the same WebSearch query today vs. next month may
  return different rankings as Anthropic's index updates. Accepted —
  GitHub search has the same drift.

**Escape hatch.** The `search-tool` interface in Phase 3.1 is
deliberately small enough that swapping in Tavily later is a single
new module behind the same interface. Documented in Phase 3.1 code
comments. Not built now.

---

## Decision 2 — Abstraction location: hunt-config declares backend

**Decision.** A hunt config declares `backend: "github" | "web" |
"hybrid"`. The orchestrator routes that to the matching scout template
(GitHub today, web new in Phase 3.2). There is **no runtime "scout
picks its own tool" layer.**

**Why.** Scout templates are the natural seam — they already differ
per profile, per search-kind, per language. Adding a "backend" axis
fits the existing shape. Pushing the choice to scout-runtime would
mean every scout's prompt has to teach it the entire decision tree,
which is exactly the kind of generic dispatcher prose that bloats the
prompt and makes it harder to tune per-backend.

**Concrete shape.**

- `hunt-config.yaml` (or the analogous block in `hunt.md`) gains a
  top-level `backend:` field. Default = `github` so existing hunts are
  unchanged.
- Orchestrator reads `backend` once in setup and picks the scout
  template. There's no per-scout choice.
- For `hybrid`, the orchestrator runs both wave-1 lists side-by-side
  — GitHub scouts sequentially (existing 10/min limit), web scouts
  in parallel (no rate limit).

---

## Decision 3 — Evidence capture for web hits

**Decision.** Three fields captured by default on every web gem:

```json
{
  "source": {
    "url": "https://borger.dk/forms/foo",
    "canonical_url": "https://borger.dk/forms/foo",
    "title": "Page title as fetched",
    "favicon": "https://borger.dk/favicon.ico"
  },
  "evidence": {
    "excerpt": "<the 500-2000 char markdown passage that proves the gem-shape>",
    "fetched_at": "2026-05-20T10:30:00Z"
  }
}
```

Plus the existing `content.md` (full extracted markdown, capped 8000
chars same as GitHub `raw_content`) and `notes.md` (scout's evaluation
prose, same shape as today).

**Screenshots: opt-in per hunt.** A hunt declares
`capture: "screenshot"` in its config and the scout template gains a
post-WebFetch step:

```
mcp__chrome-devtools__navigate_page  → url
mcp__chrome-devtools__take_screenshot → digest/runs/<TS>/screenshots/<NNN>.png
```

The screenshot path is recorded as `meta.source.screenshot_path`
(relative to repo root). The viewer can surface it as an image preview
in the gem detail panel — Phase 3.2 work, low-risk.

**Why opt-in.** Screenshots add real fragility (Chrome dependency,
slow capture, large files in `digest/`). The design-dialect hunt wants
them; the DPO domain hunt almost certainly doesn't. Hunt-level opt-in
matches the cost.

**No third-party screenshot service.** Chrome DevTools MCP is already
in the user's environment. No new dependency.

---

## Decision 4 — `source_key` for web hits

**Decision.** `web:<canonical-url>`.

The `web:` prefix is mandatory and gives SQL type-discrimination
without a new column:

```sql
SELECT * FROM gems WHERE source_key LIKE 'web:%';
SELECT * FROM gems WHERE source_key NOT LIKE 'web:%';  -- GitHub gems
```

GitHub gems keep their existing `owner/repo:path` shape — no
migration, no breaking change to the cross-run memory.

**Canonicalization rules.** A new `canonicalizeUrl(url)` helper in
`scripts/hunt-tools.mjs`:

1. Lowercase scheme + host.
2. Drop default ports (`:80` for http, `:443` for https).
3. Drop URL fragment (`#section`).
4. Drop common tracking params: `utm_*`, `fbclid`, `gclid`, `mc_*`,
   `ref`, `source`.
5. Sort remaining query params alphabetically by key.
6. Collapse trailing slash for non-root paths
   (`/foo/` → `/foo`; root `/` stays `/`).
7. Percent-decode safe characters; leave reserved chars escaped.

These rules are conservative — they catch the same-page-different-URL
case (which is what dedup is for) without merging genuinely-different
pages.

**Edge case.** Single-page apps where state lives in the URL path
(`/app#/forms/123`) lose state when the fragment is dropped. Accepted —
the gem evidence is the rendered content, not the route. If a hunt
genuinely needs fragment-distinct dedup, the canonicalizer can be made
hunt-aware later.

---

## Decision 5 — compile-assignments: fork cleanly

**Decision.** A new sibling command `compile-assignments-web` lives in
`scripts/hunt-tools.mjs` alongside the existing `compile-assignments`.
The orchestrator picks the right one based on `backend`. Shared
helpers (low-level: `keywords`, `cleanTopic`, `summarizeTopic`,
`writeJsonFile`) stay shared. Profile catalog, query shapes, and
preflight logic fork cleanly.

**Why fork over share.** The two diverge in three ways that don't
collapse cleanly:

- **Query syntax.** GitHub takes phrase queries with operators
  (`"foo" extension:md`); web takes natural-language queries with
  optional `site:` restrictors.
- **Profile catalog.** The existing four (`skills`, `buried-treasure`,
  `library`, `pattern`) are GitHub-shaped. Web wants its own catalog:
  `gov-pattern`, `competitor`, `domain-content`, `design-system-page`,
  `regulatory-source`. These don't map onto the GitHub profiles —
  forcing a shared model produces leaky abstractions.
- **Preflight strategy.** GitHub preflight calls `gh search` with
  `--limit 10` and checks `textMatches`. Web preflight calls
  `WebSearch` and checks the snippets. Same *concept* (`≥2 plausible
  hits in top 10`), different implementation. Sharing would mean a
  `searchKind: "github" | "web"` branch that overshadows the actual
  logic.

A shared codepath becomes `if (backend === "web") { ... } else { ... }`
twigs everywhere within ~50 lines. Cleaner to fork at the entry
point and share the leaf helpers.

**Wave-2 walkers.** Web equivalent of graph-walkers = "walk this
domain." Given a seed URL on `borger.dk`, the walker uses `WebSearch
site:borger.dk` to find sibling pages, then `WebFetch`es promising
ones. Same shape as GitHub graph-walkers; different mechanism.

---

## Decision 6 — Hybrid hunts: first-class config

**Decision.** A hunt with `backend: "hybrid"` declares two query lists,
one per backend:

```yaml
backend: hybrid
backends:
  github:
    queries: [...]   # 5 entries, current shape
  web:
    queries: [...]   # 5 entries, web shape
    capture: text    # or "screenshot"
```

The orchestrator dispatches both lists. GitHub wave-1 stays sequential.
Web wave-1 runs in parallel. They share nothing at the rate-limit
layer (GitHub's 10/min vs WebSearch's unconstrained-for-our-scale
profile), so there's no contention.

**Why first-class.** The campaign explicitly names hunts that need
both (design-dialect, competitor reverse-engineering). Letting a hunt
declare "I'm hybrid; here are my two query lists" is much cleaner
than ad-hoc mixing in the orchestrator prompt. It also keeps the
profile catalogs forked cleanly — each list uses its own backend's
profiles.

**Manifest.** A hybrid run records both `backends_used: ["github",
"web"]` and per-query backend in the queries array, so the viewer
can tag each gem with its source-of-truth.

---

## Decision 7 — Viewer touch: one small server.mjs change

**Decision.** One change in `viewer/server.mjs`: the `source_key`
derivation logic in `getRun()` (line ~200) and `getGem()` (line ~254)
needs to handle web gems. New helper:

```js
function deriveSourceKey(meta) {
  if (meta.source?.url) return `web:${meta.source.url}`;
  if (meta.source?.repo && meta.source?.path)
    return `${meta.source.repo}:${meta.source.path}`;
  return null;
}
```

Replace both inline expressions with calls to this helper.

**Everything else in the viewer keeps working unchanged.**

- `viewer/app.js` renders cards from manifest + meta — they have the
  same fields (`title`, `summary`, `confidence`, `url`). The `url`
  field already exists and works for both GitHub and web URLs.
- `viewer/style.css` doesn't care about the backend.
- `viewer/index.html` doesn't care.

**Optional v2.x affordance (not v2 scope).** A small globe/GitHub icon
in the gem card's header to signal type-at-a-glance. Useful, not
load-bearing — defer to a "polish" pass after Phase 4.

**The folder-is-API contract holds.** New web gem folders look
identical to existing GitHub gem folders: `meta.json`, `content.md`,
`notes.md`, optional `screenshot.png`. The viewer reads them the same
way.

---

## Open questions — resolved

These were explicitly listed in the prompt as "surface, not assume":

> **Is the existing compile-assignments tool salvageable for web
> queries or does it need a separate implementation?**

Separate. See Decision 5. They share leaf helpers, not the
top-level routine.

> **Does the chosen API's rate-limit profile let us run wave-1
> scouts in parallel, or must they be sequential like GitHub code
> search?**

Parallel. WebSearch + WebFetch have no documented per-minute cap that
5 simultaneous scouts would hit. This is a meaningful win over
GitHub's mandatory sequential wave-1: a web hunt's wave-1 wall time
drops from ~4 minutes to ~60 seconds.

> **Are there subscription-included options that beat the standalone
> APIs?**

Yes — Anthropic's `WebSearch` + `WebFetch` (and Codex's `web`/`browser`
equivalents). This is the chosen path. See Decision 1.

---

## What Phase 3 inherits from this doc

Phase 3.1 (search-tool abstraction + web backend) implements:

- `web` backend module that wraps `WebSearch` + `WebFetch` behind a
  `search(query, opts) → results[]` interface.
- `canonicalizeUrl(url)` helper.
- `deriveSourceKey(meta)` helper in `viewer/server.mjs`.
- `meta.source` schema extension to accept `{url, title, favicon,
  screenshot_path?}`.
- Optional: screenshot capture via `mcp__chrome-devtools__*`.

Phase 3.2 (web scout template + compile-assignments-web + hunt-config)
implements:

- `templates/orchestrator/web-scout.md` (new template using `WebSearch`
  + `WebFetch`).
- `compile-assignments-web` command in `scripts/hunt-tools.mjs` with
  its own profile catalog: `gov-pattern`, `competitor`,
  `domain-content`, `design-system-page`, `regulatory-source`.
- `backend` + `backends` config fields in `hunt.md` / `hunt.codex.md`.
- Orchestrator routing: read `backend`, pick the right scout template
  and compile-assignments command.
- `SKILL.md` update at `~/Dev/skills/repo-hunter/SKILL.md` documenting
  the new web option and when to scaffold web vs GitHub.

Phase 4 (end-to-end design-dialect run) validates the whole stack.

---

## Anti-patterns this doc deliberately avoids

- **Don't make `backend` a runtime scout choice.** It belongs at hunt-
  config time. Scouts already have enough to think about.
- **Don't merge `compile-assignments` codepaths "to share logic."**
  See Decision 5. Sharing leaf helpers, not the routine itself.
- **Don't ship screenshots as default.** Per-hunt opt-in. Fragility +
  disk + dependency cost is real and the DPO hunt doesn't need them.
- **Don't add a `web_findings` SQL table.** The gems table accepts web
  rows already as long as `source_key` is namespaced. No migration.
- **Don't generalize `source.repo`/`source.path` into a generic
  `source.identifier` field.** That breaks every existing GitHub gem
  and the manifest format. Add fields; don't rename.
- **Don't pick Tavily because "it's purpose-built for AI agents."**
  That marketing is true and irrelevant — the same evidence (URL +
  excerpt) costs $0 via subscription-included tools.
