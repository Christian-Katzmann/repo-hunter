# Domain Availability + MCPs — Locked Decisions (Repo Hunter v3 / Step 2.1)

Status: **LOCKED** for Step 2.2 implementation.

This step settles two decisions together: what a `domain-availability`
profile emits, and how specialized profiles declare MCP tools without turning
the orchestrator into a hardcoded tool switchboard.

## TL;DR

| Question | Decision |
|---|---|
| Profile name | `domain-availability` stays the stable label from the auto-classifier. |
| WHOIS / availability tool | Use the read-only `mcp-domain-availability` MCP via `uvx` as the default. It checks DNS + WHOIS, supports `.dk`, and needs no API key. |
| Fallback | If the MCP is missing or rate-limited, scouts may WebFetch public WHOIS / registry / registrar pages, but must mark availability as low confidence. |
| Registrar pricing | Out of v3 default. WHOIS answers registered/free; registrar APIs and prices are opt-in v3.x adapters. |
| Trademark checks | Use WebSearch/WebFetch against official trademark search surfaces. For the Danish prompt, check DKPTO + EUIPO + USPTO for finalist candidates only. |
| MCP declaration | Keep the declaration inline on the web profile entry. `compile-assignments-web` copies it into each matching assignment. |
| Scout injection | The orchestrator does not invent tools at runtime. It verifies/profile-prints required MCPs, writes a per-scout MCP manifest for audit, and the scout uses the MCP only if it is present in the parent session. |
| Assignment shape | Five wave-1 scouts map to the five naming lenses in the Domain Name Hunt prompt, not five duplicate web-search queries. |
| Source key | `domain:<ascii-fqdn>` where the FQDN includes the primary TLD. Keep `display_domain` in meta for Unicode names. |
| Preflight | No generic WebSearch plausibility gate. The gate is route/profile match + MCP/config health; candidate quality is judged by scouts. |

## Decision 1 — The profile is a specialized web profile, not generic web search

`domain-availability` remains a web-backed profile because the evidence is
public web/domain data, not source code. It does not behave like
`gov-pattern`, `competitor`, or `regulatory-source`: the scout's first job is
to generate and clear candidate names, not to search for pages matching a query.

Step 2.2 should keep the current `PROFILE_DEFS['domain-availability']` entry
but expand it with domain-specific fields:

```js
'domain-availability': {
  gem_def: 'Gem shape: ...',
  mode: 'web',
  backend: 'web',
  mcp_servers: [
    {
      id: 'mcp-domain-availability',
      required: true,
      command: 'uvx',
      args: [
        '--python=3.10',
        '--from',
        'git+https://github.com/imprvhub/mcp-domain-availability',
        'mcp-domain-availability'
      ],
      expected_tools: ['check_domain']
    }
  ],
  assignment_strategy: 'domain-lenses'
}
```

Future specialized profiles use the same shape: add `mcp_servers` to their
profile entry, and the compiler/orchestrator carries it forward. Do not add a
separate global map like `PROFILE_TO_MCPS`; that creates two places to update.

## Decision 2 — WHOIS strategy: MCP first, WebFetch fallback

Default MCP:

```json
{
  "mcpServers": {
    "mcp-domain-availability": {
      "command": "uvx",
      "args": [
        "--python=3.10",
        "--from",
        "git+https://github.com/imprvhub/mcp-domain-availability",
        "mcp-domain-availability"
      ]
    }
  }
}
```

For Codex, the equivalent config is:

```toml
[mcp_servers.mcp-domain-availability]
command = "uvx"
args = [
  "--python=3.10",
  "--from",
  "git+https://github.com/imprvhub/mcp-domain-availability",
  "mcp-domain-availability",
]
```

Local Step 2.2 install/configuration applied:

```bash
claude mcp add -s user mcp-domain-availability -- \
  uvx --python=3.10 \
  --from git+https://github.com/imprvhub/mcp-domain-availability \
  mcp-domain-availability
```

Codex uses the matching `[mcp_servers.mcp-domain-availability]` entry in
`~/.codex/config.toml`. Restart future Codex/Claude sessions after changing MCP
config; tools are loaded at session start.

Why this one:

- It is read-only and requires no API key.
- It explicitly supports domain availability across many TLDs, including `.dk`.
- It combines DNS and WHOIS checks, which is stronger than a page scrape.
- Christian already has `uvx` installed locally.

What it is not:

- It is not a registrar checkout API.
- It does not guarantee price or premium-domain status.
- It may be rate-limited by DNS/WHOIS infrastructure, so results need source
  and confidence fields.

Fallback path:

- Use WebFetch against public WHOIS/registry/registrar pages only when the MCP
  is unavailable, times out, or returns an unclear result.
- Set `available: null`, `status: "unknown"` or `"rate_limited"`, and
  `availability_confidence: "low"` when the fallback cannot prove registered
  vs. free.
- Do not let fallback pages silently masquerade as high-confidence WHOIS data.

## Decision 3 — Registrar pricing is an opt-in adapter, not v3 core

Raw WHOIS answers the question Repo Hunter needs for v3: "does this domain
appear registered?" It does not answer "can Christian buy it for price X right
now?"

Therefore:

- `registrar_price_usd` exists in the gem shape, but defaults to `null`.
- Namecheap, Cloudflare, Vercel, or other registrar availability APIs are
  documented as future opt-in MCP adapters because they require account state,
  API keys, or registrar-specific assumptions.
- Scouts may include a registrar page URL as evidence if they found one during
  fallback, but price is advisory unless it came from an explicit registrar
  adapter.

## Decision 4 — Trademark checks use official web surfaces

No trademark MCP for v3. Trademark search is important, but not heavy enough to
justify another required tool.

For finalist candidates, scouts use WebSearch/WebFetch against official search
surfaces:

- DKPTO for `.dk` / Danish national checks.
- EUIPO for EU-wide checks.
- USPTO for `.com` / international defensive checks in the current prompt.

Scope is exact-name and near-name flagging, not legal clearance. The gem should
say "possible collision" rather than pretending to give legal advice.

## Decision 5 — MCP declaration and scout context

The reusable pattern is:

1. The profile entry declares required MCP servers inline.
2. `compile-assignments-web` copies that declaration into each assignment as
   `mcp_servers_required`.
3. The orchestrator writes an audit file per scout:

   `digest/runs/<TS>/mcp/<SCOUT_ID>.json`

   containing the declared server config, expected tools, profile, and scout id.
4. The web scout prompt gets a compact `MCP TOOLS` block when
   `mcp_servers_required` is non-empty.
5. Preflight verifies that the configured MCP command exists and that the
   parent Codex/Claude MCP config contains the server name. If not, the run
   may proceed only with a visible low-confidence fallback warning.

Important limit: MCP tools are session-scoped in Claude Code and Codex. A Task
subagent cannot reliably load a brand-new MCP server after the parent session
has already started. That means Step 2.2 should not build a fake "dynamic
per-scout install" mechanism. The honest contract is: profile declarations make
tool needs explicit, and the launcher/environment must register those tools
before the scout can call them.

## Decision 6 — Assignment generation follows naming lenses

For `domain-availability`, `compile-assignments-web` should fork from the
generic query-pad path and emit five lens-shaped assignments:

1. `literal-word`
2. `place-name`
3. `older-word`
4. `function-verb`
5. `adjacent-concept`

Each assignment carries:

```json
{
  "search_kind": "web",
  "profile": "domain-availability",
  "candidate_lens": "literal-word",
  "primary_tld": ".dk",
  "secondary_tlds": [".com", ".eu", ".org"],
  "language": "da",
  "audience": "Danish public-sector compliance professionals",
  "candidate_target": 10,
  "mcp_servers_required": [...]
}
```

The scout should generate roughly 10-15 raw names for its lens, reject obvious
anti-patterns, check the primary TLD first, then check secondary TLDs only for
survivors. Primary TLD availability is the gate; secondary TLDs are tie-breakers.

The existing generic broad query like
`domain name hunt domain availability whois trademark` is not enough. It can
remain as a log/search hint, but it is not the strategy.

## Decision 7 — Gem meta shape

Every promoted domain gem writes this shape in `meta.json`:

```json
{
  "title": "forvaltning.dk",
  "summary": "Short plain-English reason this name fits the brief.",
  "confidence": 0.0,
  "tier": "T1",
  "language": "da",
  "flavor": "literal-word",
  "profile": "domain-availability",
  "search_kind": "web",
  "domain": "forvaltning.dk",
  "display_domain": "forvaltning.dk",
  "ascii_domain": "forvaltning.dk",
  "primary_tld": ".dk",
  "secondary_tlds": [".com", ".eu", ".org"],
  "lens": "literal-word",
  "tlds": {
    ".dk": {
      "domain": "forvaltning.dk",
      "available": true,
      "status": "available",
      "availability_confidence": "high",
      "registrar_price_usd": null,
      "source_url": "mcp://mcp-domain-availability/check_domain",
      "checked_at": "2026-05-21T00:00:00.000Z"
    }
  },
  "trademark_flags": [
    {
      "jurisdiction": "EUIPO",
      "mark": "Example",
      "status": "active",
      "severity": "watch",
      "source_url": "https://..."
    }
  ],
  "brand_collision_flags": [],
  "audience_fit_note": "Reads like a public-sector place, not a SaaS vendor.",
  "source": {
    "backend": "web",
    "url": "mcp://mcp-domain-availability/check_domain/forvaltning.dk",
    "title": "Domain availability check",
    "fetched_at": "2026-05-21T00:00:00.000Z"
  },
  "raw_content": "Availability/trademark evidence excerpt."
}
```

`available` may be `true`, `false`, or `null`. `null` means the scout could not
prove availability and must set a non-high `availability_confidence`.

Primary TLD unavailable means "do not promote as a gem." The scout can mention
strong-but-taken names in its notes, but Repo Hunter gems should be viable
candidates.

## Decision 8 — `source_key` canonicalization

Domain gems use:

```text
domain:<ascii-fqdn>
```

Rules:

1. Strip protocol, path, query, wildcard prefix, and whitespace.
2. Lowercase the domain.
3. Normalize Unicode to NFC for `display_domain`.
4. Convert to IDNA ASCII / punycode for `ascii_domain` and `source_key`.
5. Preserve hyphens inside labels.
6. Include the primary TLD: `domain:forvaltning.dk`, not `domain:forvaltning`.

`deriveSourceKey` should check `meta.profile === "domain-availability"` or
`meta.domain` before falling back to `web:<canonical-url>`. This prevents every
MCP result from deduping under a fake `mcp://...` URL.

## Decision 9 — Preflight is tool health, not search plausibility

Generic web preflight asks "do the top search results look plausible?" That is
the wrong test for a domain hunt: the good work happens after candidate
generation and WHOIS checks.

For `domain-availability`, preflight should:

- Confirm the classifier/route picked `web + domain-availability`.
- Confirm the assignment compiler extracted primary and secondary TLDs.
- Confirm `uvx` is present.
- Confirm the chosen MCP server appears in either Codex or Claude MCP config.
- Record a warning if the MCP is missing, and tell scouts to use WebFetch
  fallback with low-confidence fields.

Do not block solely because WebSearch for "domain naming X" is weak.

## Decision 10 — Synthesis stays generic with a domain hint

Do not rewrite the synthesis system in v3. Add a short profile-specific
synthesis hint if the current generic synthesis needs help:

> For `domain-availability`, group final candidates by `lens`; show the full
> `tlds` map per candidate; surface trademark/brand flags; do not describe the
> result like a GitHub repository shortlist.

If the final Domain Name Hunt produces good gems but the synthesis is still too
generic, record that as a v3.x follow-up rather than reopening this v3 phase.

## Open questions resolved

> Should future profiles be able to declare MCPs without core orchestrator
> rewrites?

Yes. Inline `mcp_servers` on the profile entry is the reusable mechanism.
Compiler/orchestrator code only transports declarations and prompts scouts.

> Are there installed MCPs to reuse?

Current local config has Codex MCPs for chrome-devtools, domain-contracts,
github, playwright, sequential-thinking, SocratiCode, shadcn, Supabase, Ghost,
and Pencil. Claude user config has `vibe_kanban`. No WHOIS/domain-availability
MCP is already registered. Vercel-like domain availability tools may exist via
app connectors in some sessions, but v3 should not depend on a registrar/account
connector for the default path.

> Does the profile need its own synthesis prompt?

Not a full rewrite. Add a small profile hint only if needed; treat deeper
domain-shortlist synthesis polish as v3.x.

## Sources checked

- MCP overview: https://modelcontextprotocol.io/docs/getting-started/intro
- `imprvhub/mcp-domain-availability`: https://github.com/imprvhub/mcp-domain-availability
- WHOIS/API-key alternative rejected for v3 default: https://whoisjson.com/mcp
- USPTO trademark search surface: https://www.uspto.gov/trademarks/search
- EUIPO search surface: https://www.euipo.europa.eu/en/search
- DKPTO site: https://www.dkpto.org/
