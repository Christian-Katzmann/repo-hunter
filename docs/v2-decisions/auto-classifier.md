# Auto Classifier — Locked Decisions (Repo Hunter v3 / Phase 1.1)

Status: **LOCKED** for Step 1.2 implementation.

Repo Hunter v2 can run GitHub, web, or hybrid hunts, but the user still has to
choose with `BACKEND=web:` or `REPO_HUNTER_SEARCH_BACKEND`. The
`2026-05-21-093556` Domain Name Hunt proves that is too brittle: an unprefixed
domain-availability brief fell through to GitHub `library`, produced code
queries like `domain name`, and finished with zero gems.

v3 adds a deterministic topic classifier. It is a plain heuristic pre-flight:
no model call, no external config, no new database table.

## TL;DR

| Question | Decision |
|---|---|
| Classifier shape | Add `node scripts/hunt-tools.mjs classify-topic --topic <text> [--hint github\|web\|hybrid]`. |
| Output contract | JSON with `{ backend, profile, confidence, signals_matched, fallback_reason }`. Extra diagnostic fields are allowed, but these five are stable. |
| Routing owner | Viewer launcher runs it before assignment precompile. `hunt.md` and `hunt.codex.md` run it as the terminal/manual fallback. |
| Overrides | `BACKEND=...:` prefix and `REPO_HUNTER_SEARCH_BACKEND` skip auto-classification. Existing `PROFILE=...:` remains a profile override for advanced/manual use. |
| Ambiguity | Proceed with the best guess. Do not stop and ask. Surface low confidence visibly so Christian can cancel and re-run with a prefix. |
| Hybrid | Auto-pick hybrid only when the topic explicitly asks for both rendered web evidence and source/repo evidence. Otherwise choose the dominant backend. |
| Visibility | The live panel shows `Auto-routed: <backend> + <profile>` or `Manually routed: <backend>`. |
| Tests | Add `scripts/classify-topic-test.mjs` with the canonical topics below. |

## Decision 1 — The classifier is a shared hunt-tools command

Add a new `classify-topic` command in `scripts/hunt-tools.mjs`.

Inputs:

```bash
node scripts/hunt-tools.mjs classify-topic \
  --topic "find a fast JSON parser in Rust" \
  --hint github
```

Output:

```json
{
  "backend": "github",
  "profile": "library",
  "confidence": 0.86,
  "signals_matched": [
    "github.library: parser",
    "github.library: rust",
    "github.code-artifact: library"
  ],
  "fallback_reason": null
}
```

`profile` is the primary profile. Step 1.2 may also emit a `profiles` array for
future bundles, but `profile` is the stable field the orchestrators read first.
The implementation stays in ordinary JavaScript functions: named checks,
weighted scores, and a final normalizer. No regex DSL and no JSON rule file.
When this grows past roughly 30 signal checks, consider externalizing; v3 should
not.

## Decision 2 — Run before precompile, then inside orchestrators as fallback

The viewer currently precompiles web/hybrid assignments in `viewer/server.mjs`
when it sees a manual backend override. That is the right place to make the
common path deterministic.

Implementation order for viewer-launched runs:

1. Strip `BACKEND=web|github|hybrid:` if present. If present, mark routing as
   manual and skip the classifier.
2. If `REPO_HUNTER_SEARCH_BACKEND` is set, mark routing as manual and skip the
   classifier.
3. Otherwise call `classify-topic` with the cleaned topic.
4. Set `searchBackend` from the classifier result.
5. Pass the classifier-selected profile into assignment compilation.
6. Precompile web/hybrid assignments exactly as v2 already does.
7. Export `REPO_HUNTER_SEARCH_BACKEND`, `REPO_HUNTER_ROUTE_PROFILE`,
   `REPO_HUNTER_ROUTE_MODE`, and `REPO_HUNTER_ROUTE_CONFIDENCE` to the child
   process.

`orchestrator/hunt.md` and `orchestrator/hunt.codex.md` still need the same
classifier fallback because terminal/manual launches can bypass the viewer. If
`REPO_HUNTER_ASSIGNMENTS_PRECOMPILED=1`, they should trust the precompiled
files and only print the route banner. If no precompile and no manual override,
they call `classify-topic` before choosing `compile-assignments` vs
`compile-assignments-web`.

This gives one source of truth without trusting the model to remember the
branch on the main viewer path.

## Decision 3 — Backend signals

Backend scoring uses positive signals, not a single mega-regex. Strong signals
win over weak generic words.

Pick **web** when the topic asks for rendered or public web evidence:

- Specific public domains or URLs: `borger.dk`, `virk.dk`, `gov.uk`,
  `notion.com/pricing`, `design-system.service.gov.uk`.
- Page-shaped nouns: website, page, pricing, landing page, docs page,
  knowledge base, regulator page, policy page, public content, screenshot,
  microcopy, rendered, fetch.
- Availability/clearance terms: domain name, available domain, TLD, WHOIS,
  registrar, trademark, clearance, primary TLD, secondary TLD.
- Institution/public-sector language where the gem is likely a site or page:
  government, public sector, kommune, borger, virk, sundhed, retsinformation,
  Digitaliseringsstyrelsen.

Pick **github** when the topic asks for source-shaped artifacts:

- Direct source terms: GitHub, repo, repositories, open-source, code, source,
  implementation, examples, package, manifest.
- Library/tooling terms: library, framework, SDK, runtime, CLI, engine, parser,
  scanner, linter, plugin, MCP server.
- Agent/skill/prompt/workflow hunting where the evidence is likely files in a
  repo.

Pick **hybrid** only when both sides are explicit and substantial:

- "Find repos and posts/docs/pages about..."
- "Compare the rendered docs and the source implementation..."
- "Competitor site plus their open-source SDK/API repo..."

Do not infer hybrid just because a web topic mentions GitHub once or a GitHub
topic names a product website. Hybrid is a deliberate mixed-evidence mode.

## Decision 4 — Profile signals

Profile classification happens after backend scoring, with a few cross-backend
overrides.

**domain-availability** (web): strongest override. Trigger on combinations of:

- `Domain Name Hunt`, `domain naming`, `available domain`, `availability map`.
- `PRIMARY TLD`, `SECONDARY TLDS`, `.dk`, `.com`, `.eu`, `.org`.
- WHOIS, registrar, trademark, clearance, brand collision.
- Working-name phrasing such as `dataforvaltning.dk-class`.

This profile beats `gov-pattern` and `regulatory-source` even when the brief
contains public-sector/GDPR language. The failed run contained both; the
availability/TLD signals are the deciding evidence.

**gov-pattern** (web): public-sector UX/content pattern hunts. Trigger on
government domains, public-sector design language, form/status/microcopy/trust
terms, and names like `borger.dk`, `virk.dk`, `sundhed.dk`, `gov.uk`, `USWDS`,
`nldesignsystem`.

**design-system-page** (web): rendered design-system documentation. Trigger on
design system, component library, pattern page, style guide, do/don't examples,
component docs.

**competitor** (web): competitor/product research. Trigger on competitor,
alternative, versus, teardown, reverse-engineer, pricing, positioning, launch,
onboarding, feature page.

**regulatory-source** (web): official rules and compliance sources. Trigger on
regulation, law, legal, compliance, GDPR, NIS2, AI Act, ISO, directive,
standard, article/paragraph, official policy.

**domain-content** (web): fallback web profile when web wins but no specialized
profile wins.

**library** (github): reusable technical artifacts. Trigger on library,
framework, SDK, runtime, parser, package, CLI, engine, performance, API.

**pattern** (github): source-embedded UI/UX/product/implementation moves.
Trigger on UI, UX, interaction, animation, layout, component, design pattern,
implementation pattern, production trick.

**buried-treasure** (github): old/abandoned/revivable repos. Trigger on old,
abandoned, forgotten, stale, dormant, unmaintained, revive, resurrect, buried.

**skills** (github): default for agent skills, workflows, prompts, playbooks,
and methodology hunts.

If multiple profiles tie, use the more specific one:

1. `domain-availability`
2. `regulatory-source`, `gov-pattern`, `design-system-page`, `competitor`
3. `library`, `pattern`, `buried-treasure`
4. `domain-content` / `skills`

The compiler can still cap actual assignment profiles to two, as v2 does.

## Decision 5 — Confidence and ambiguity

Confidence is a normalized score in `[0, 1]`.

- `>= 0.75`: confident. Print normal auto-route banner.
- `0.55–0.74`: usable. Proceed and print "low confidence" in the banner.
- `< 0.55`: default to `github + skills`, set `fallback_reason` to
  `low_confidence_default`, and print the fallback visibly.

Do not pause the run to ask. A mid-run question is worse UX than a visible
route plus the existing recovery path: cancel and re-run with `BACKEND=...:`.
The threshold is hardcoded for v3. A per-run knob would add surface area that
almost nobody will tune.

## Decision 6 — Manual routing remains the escape hatch

Manual override behavior:

- `BACKEND=web: <topic>` forces `web`.
- `BACKEND=github: <topic>` forces `github`.
- `BACKEND=hybrid: <topic>` forces `hybrid`.
- `REPO_HUNTER_SEARCH_BACKEND=web|github|hybrid` forces the backend for
  terminal or advanced launches.
- `PROFILE=<profile>:` remains an expert profile override understood by
  assignment compilation.

Manual backend routing should still surface in the live panel:

```text
Manually routed: web (BACKEND=web prefix)
```

Auto routing should surface:

```text
Auto-routed: web + domain-availability (confidence 0.96)
Signals: domain-name-hunt, primary-tld, secondary-tlds, availability-map
```

If the route was auto but low confidence:

```text
Auto-routed: github + skills (low confidence; fallback)
```

## Decision 7 — Test set

`scripts/classify-topic-test.mjs` should exercise these canonical topics:

| Topic shape | Expected route |
|---|---|
| `find a fast JSON parser in Rust` | `github + library` |
| `Public Sector Design Dialect — borger.dk virk.dk sundhed.dk` | `web + gov-pattern` |
| `# Domain Name Hunt — Master Prompt … dataforvaltning.dk-class brief` | `web + domain-availability` |
| `Reverse-engineer competitor pricing pages for Linear, Notion, Vercel` | `web + competitor` |
| `Find official GDPR / NIS2 compliance guidance for Danish public agencies` | `web + regulatory-source` |
| `Find old abandoned self-improving AI agent repositories` | `github + buried-treasure` |
| `React UI implementation patterns for dense admin dashboards` | `github + pattern` |
| `Compare rendered docs and source repos for GOV.UK Design System components` | `hybrid + gov-pattern` |
| `Hunt for repos and posts about RAG evaluation methodologies` | `hybrid + library` |

The failed Domain Name Hunt is the regression anchor. Its previous
`assignments.json` used `profiles_used: ["library"]`; after Step 1.2 the same
unprefixed prompt must classify as `web + domain-availability`.

## Open questions — resolved

> Should the confidence threshold for auto-pick be tunable per-run?

No. Hardcode for v3. The visible banner plus manual prefix is enough recovery.

> When the classifier picks something Christian did not intend, is a one-click
> re-classify control worth building?

Not in v3. Recovery is: cancel, edit the topic with `BACKEND=...:`, re-run. A
one-click reclassify UI is useful only after we see repeated wrong guesses.

> Does hybrid auto-detection make sense?

Yes, but only for explicit mixed-evidence briefs. If the topic merely contains
weak signals from both worlds, choose the dominant backend. This avoids turning
ordinary web hunts into diluted hybrid runs.

## Step 1.2 implementation notes

- Add the command to the `handlers` map and help output in
  `scripts/hunt-tools.mjs`.
- Add a small `classifyTopic(topic, { hint })` function and keep all signal
  helpers close to `classifyProfiles` / `classifyWebProfiles`.
- Let compile commands accept an explicit profile from
  `--profile <name>` or `--profiles <comma,list>`, while preserving
  `PROFILE=...:` topic overrides.
- Update `viewer/server.mjs` so auto-routed web/hybrid runs are precompiled
  before spawning the orchestrator.
- Update both orchestrator prompts for terminal fallback and for visible
  route banners.
- Add the smoke test script and run it with `node scripts/classify-topic-test.mjs`.
