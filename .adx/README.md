# ADX Layer

This directory is the repo's agent operating layer. Use it when arriving cold,
planning a change, choosing verification, or recovering from a failed run.

Read in this order:

1. `.adx/adx.json` — top-level repo contract and installed bundles.
2. `.adx/commands.json` — command registry; prefer this over guessing.
3. `.adx/verification.json` — cheap checks by change type.
4. `.adx/risks.json` — load-bearing areas and required behavior.
5. `.adx/recovery.md` — known failure modes and first recovery moves.
6. `.adx/modules/` — module map for the large viewer, orchestrator, state, and desktop surfaces.
7. `.adx/computed-layer.json` — SocratiCode index state for semantic search and impact checks.

Memory is intentionally not represented by `.adx/journal.jsonl` in this repo.
Repo Hunter's durable cross-run memory is `state/findings.db`; duplicating that
as a second ADX memory store would rot.
