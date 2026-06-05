# Failure Modes

Repo Hunter is useful because it turns long AI scout sessions into inspectable local artifacts. The same shape creates a few honest failure modes.

## Fluent but weak synthesis

The final synthesis can sound more confident than the underlying evidence deserves.

Current mitigation: the viewer keeps the gems, source links, notes, and run folder visible so the synthesis is not the only artifact. The README explicitly says Repo Hunter is not a replacement for reading source material.

Remaining risk: a user can still over-trust the first pass if they do not inspect the gems.

## Stale source status

A hunt can identify a repository, issue, package, or page whose status changes after the run completes.

Current mitigation: run folders are timestamped, and the viewer treats findings as a triage surface rather than a final decision.

Remaining risk: a useful-looking target may be closed, archived, renamed, or superseded by the time the user acts.

## Provider spend surprise

Real hunts start AI CLI sessions and can spend quota or money.

Current mitigation: the viewer path applies a soft budget cap, shows launch warnings, and keeps `npm run check` free of real hunts. The terminal fallback is documented as recovery-only.

Remaining risk: provider-side pricing, CLI behavior, or authentication state can change outside Repo Hunter's control.

## Interrupted or partial runs

Long runs can be stopped by network failures, CLI crashes, laptop sleep, or a manual quit.

Current mitigation: run outputs are folder-backed, and in-progress markers let the desktop wrapper warn before quitting during a live hunt. Salvaged syntheses can still be useful when read as partial.

Remaining risk: a partial run can look visually similar to a complete run unless the synthesis says what happened.

## Local data exposure

Repo Hunter stores run output, notes, prompt shortcuts, and SQLite memory on disk.

Current mitigation: generated user data paths are ignored by git, screenshots avoid private paths and personal data, and the project keeps the local-first boundary explicit.

Remaining risk: the user's machine, backups, shell history, or copied screenshots can still leak local research data.
