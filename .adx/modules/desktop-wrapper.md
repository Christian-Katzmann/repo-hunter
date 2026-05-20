# Module: Desktop Wrapper

## Purpose

`scripts/` and `desktop/` hold the appified macOS wrapper, build/install
scripts, icon generation, and the quit-dialog behavior that protects running
hunts.

## Path

`scripts/wrapper.swift`, `scripts/desktop-build.sh`, `scripts/desktop-install.sh`, `scripts/run-template.sh`, `desktop/`

## Common Changes

- Rebuild or reinstall the app bundle.
- Change wrapper quit behavior.
- Regenerate app icons after replacing the source image.

## Relevant Commands

- `desktop-build`
- `desktop-install`
- `desktop-quit`
- `desktop-icons`
- `appify-bake-check`

## Boundaries

The base desktop bundling architecture belongs to the `appify` skill. This repo
only owns the Repo Hunter-specific quit-dialog integration on top.

## Risks

- `desktop-install` writes outside the repo and refreshes the Dock.
- `PROJECT_ROOT` is baked into the app bundle at build time.
- The wrapper scans `state/in-progress.<backend>.json`; keep that aligned with
  the server's marker writer.
