# Module: Orchestrator

## Purpose

`orchestrator/` contains the long-running hunt prompts and the direct CLI
fallback script. The viewer normally injects topic/depth/preset/backend details
and launches the prompt.

## Path

`orchestrator/hunt.md`, `orchestrator/hunt.codex.md`, `orchestrator/start-nightly.sh`

## Common Changes

- Tune the gem profile, search strategy, or output instructions.
- Adjust Codex/Claude backend-specific prompt sections.
- Repair the output contract for `digest/runs/<TS>/`.

## Relevant Commands

- `paths-no-junk`

## Boundaries

Do not run a real hunt just to test prompt changes. It costs money and time.
The cheap proof layer catches repository hygiene, but full orchestrator behavior
is only proven by a user-approved hunt.

## Risks

- Do not add a third hunt wave; tune queries and selection criteria instead.
- The direct CLI fallback bypasses the viewer's budget cap and marker contract.
