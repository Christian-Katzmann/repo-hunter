# Step 3.1 Validation Receipt

- Step: `3.1 — Re-run the Domain Name Hunt against upgraded app`
- Time: `2026-05-21T09:12:00Z`
- Baseline failed run: `digest/runs/2026-05-21-093556`
- Baseline failure: routed as `codex` + `library`, produced `0` gems.

## What Was Run

The campaign step is explicitly labeled `Manual — no agent` and says Christian
runs the hunt in the viewer. The repo safety metadata also marks
`POST /api/runs/new` as `human_approval_required` because real hunts spend
money and usually run 15-45 minutes.

So this automation did not launch the paid live hunt. It ran the safe
validation layer that proves the upgraded app is ready for Christian's manual
viewer run.

## Safe Validation Results

Exact baseline prompt classification:

- Backend: `web`
- Profile: `domain-availability`
- Confidence: `0.98`
- Signals included: `web.named-domain`, `web.availability-intent`,
  `domain-availability: domain-name-hunt`, `domain-availability: tld-clearance`

Viewer rehearsal against the exact baseline prompt:

- `config.searchBackend`: `web`
- `config.route.mode`: `auto`
- `config.route.profile`: `domain-availability`
- `canLaunch`: `true`
- Only surfaced risk: `gh-rate-limit-low` warning

Exact baseline prompt assignment/preflight:

- Profiles used: `domain-availability`
- Assignment count: `5`
- Lenses: `literal-word`, `place-name`, `older-word`, `function-verb`,
  `adjacent-concept`
- Primary TLD: `.dk`
- Secondary TLDs: `.com`, `.eu`, `.org`
- MCP server declared: `mcp-domain-availability`
- Expected tool: `check_domain`
- MCP command/config health: `uvx` available, MCP configured
- Preflight status: `ok`, `5/5` assignments passed

Smoke checks:

- `node scripts/classify-topic-test.mjs` passed.
- `node scripts/domain-availability-smoke.mjs` passed.
- Viewer `/api/runs` smoke passed.
- `.adx/probes/marker-not-orphaned.sh` passed.
- SQLite schema check passed.

## Acceptance Status

- Unprefixed route: ready. The classifier now picks `web + domain-availability`
  for the failed prompt.
- Live hunt: not run by this automation because the step is manual and the
  real hunt path is human-approval-required.
- Candidate gems: not observed in a live run yet.
- Per-TLD availability maps: proven by smoke fixture, not observed in the live
  canonical run yet.
- Synthesis shape: not observed in the live canonical run yet.

## Final Review Note

Final review should treat Step 3.1 as blocked on Christian's manual viewer run,
not as fully accepted. The next human action is to launch the same Domain Name
Hunt prompt in the viewer without a `BACKEND=` prefix and confirm the live
results meet the campaign acceptance criteria.
