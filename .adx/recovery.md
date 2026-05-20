# Recovery Notes

Failure modes and how to get back to a clean state. Each section names
the symptom, the safe diagnostic, and the recovery — pointing at the
existing handler in code or docs rather than duplicating it.

## Incomplete digest folder (no manifest.json)

**Symptom**: `digest/runs/<TS>/` exists but has no `manifest.json`. The
viewer surfaces it with `incomplete: true` and a "log_present"
indicator if `run.log` is also there.

**Cause**: hunt crashed or was force-killed before the orchestrator
wrote the manifest.

**Recovery**:
1. `cat digest/runs/<TS>/run.log` to see where it died.
2. The DB rows for that run may or may not have been written; check
   with `sqlite3 state/findings.db "SELECT * FROM runs WHERE id='<TS>';"`.
3. Safe to delete the folder: `rm -rf digest/runs/<TS>/`.
4. Also clean up the `runs` row if it has no `finished_at`:
   `sqlite3 state/findings.db "DELETE FROM runs WHERE id='<TS>' AND finished_at IS NULL;"`

## Stale `state/in-progress.<backend>.json` (orphan marker)

**Symptom**: `state/in-progress.claude.json`,
`state/in-progress.codex.json`, or legacy `state/in-progress.json` exists,
the viewer's `/api/runs/current` reports that backend as idle, and no matching
orchestrator process is running. Verification probe `marker-not-orphaned`
flags this.

**Cause**: viewer process died mid-hunt without running its cleanup
path.

**Recovery**:
- The viewer self-clears stale markers when it boots fresh (see the
  startup `clearAllInProgressMarkers()` call in `viewer/server.mjs`). Just
  restart `node viewer/server.mjs` — the orphan disappears.
- If the viewer is already running and the marker is still there,
  something is wrong with the cleanup logic — remove only the stale marker file
  for the idle backend and investigate the lifecycle code.
- **Do not delete the marker while a hunt is genuinely running.** That
  defeats the wrapper.swift Cmd+Q dialog.

## DB locked / WAL contention

**Symptom**: `sqlite3` calls return `database is locked`, or the viewer
shows DB errors.

**Cause**: a writer crashed mid-transaction, or two writers are racing
(e.g. CLI hunt running while viewer is also writing).

**Recovery**:
1. Stop everything writing: `npm run desktop:quit`, kill any stray
   `claude` processes, close other sqlite3 sessions.
2. Run a checkpoint: `sqlite3 state/findings.db "PRAGMA wal_checkpoint(TRUNCATE);"`.
3. The `-wal` and `-shm` files should shrink to zero. If not, delete
   them: `rm state/findings.db-wal state/findings.db-shm`. **Never**
   delete `state/findings.db` itself — it is the cross-run memory.
4. Restart the viewer.

Avoid this in the first place: don't run `hunt-cli` while the viewer
is running a hunt (see `.adx/risks.json` → `concurrent-writers-corrupt-wal`).

## Baked PROJECT_ROOT drift after repo move

**Symptom**: clicking the Dock icon fires an alert "Project repo not
found at: /old/path". Verification probe `appify-bake-check` flags
this.

**Cause**: PROJECT_ROOT is baked into `desktop/Repo Hunter.app/Contents/MacOS/run`
at build time. Moving the repo silently breaks the bundle.

**Recovery**:
```bash
npm run desktop:build && npm run desktop:install
```
The bake-check probe re-passes once the path is current.

## First launch blocked by Gatekeeper

**Symptom**: macOS refuses to open the .app the first time, citing
unidentified developer.

**Cause**: bundles are unsigned. Documented in
`docs/desktop-launcher.md`.

**Recovery**: right-click the app icon → **Open** → click **Open** in
the dialog. macOS remembers and skips this on subsequent launches.

## Port collision

**Symptom**: viewer fails to bind to 5050, or appified launcher picks
a different port.

**Cause**: another process holds the port. `scripts/run-template.sh`
auto-falls-back upward to PORT+50.

**Recovery**:
- The runtime port is recorded at `~/Library/Logs/Repo Hunter/server.port`.
- To free 5050: `lsof -i :5050` to find the holder, then either kill
  it or use `npm run desktop:quit` to clean up a stuck appified
  instance.

## Required CLI tool missing

**Symptom**: `start-nightly.sh` or the viewer's hunt spawn aborts with
"command not found" or "claude CLI not found".

**Required tools**: `gh` (authed), `claude`, `sqlite3`, `node`,
`caffeinate` (built-in to macOS), Swift toolchain (for desktop:build).

**Recovery**:
- `gh`: `brew install gh && gh auth login`
- `claude`: install per Anthropic's claude-code docs
- `sqlite3`: `brew install sqlite`
- `node`: any LTS version

## Stray stderr files at repo root

**Symptom**: files like `50`, `100`, `400`, `2024-01-01` appear at the
repo root with `gh` error text inside. Verification probe
`paths-no-junk` flags these.

**Cause**: shell-redirection typo while running `gh search code` (e.g.
`2>50` instead of redirecting to a real path). Has happened before;
will happen again.

**Recovery**: just delete them: `rm 50 100 200 400 500 2024-01-01`
(or whatever pattern matches). The `.gitignore` now ignores the
pattern so future occurrences won't reach git.

## The `--verbose` / `--output-format=stream-json` pairing

**Symptom**: the viewer's live progress panel shows nothing during a
hunt, even though the orchestrator is clearly running.

**Cause**: someone removed `--verbose` from the claude spawn args.
`stream-json` requires `--verbose` to actually emit events.

**Recovery**: restore the flag in `buildClaudeLaunch` in `viewer/server.mjs`.
The skill's anti-patterns list this explicitly.
