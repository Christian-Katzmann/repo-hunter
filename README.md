# Repo Hunter

Repo Hunter is a local-first research runner for long, judgment-heavy searches.
It starts AI scouts, writes their findings into a local digest folder, dedupes
gems in SQLite, and gives you a small browser UI for triage.

Status: usable public alpha. The Node viewer is portable. The optional desktop
wrapper is macOS-only.

![Repo Hunter showing a selected hunt run with synthesis and curated gems](design/screenshots/02-run-synthesis.png)

*The viewer renders AI scout findings as a browseable synthesis with numbered gems, so you read the curated first pass instead of raw search results.*

## What This Is Not

- Not a hosted search product or shared team workspace.
- Not a generic keyword scraper.
- Not a zero-cost operation: real hunts run AI CLI sessions and may spend quota
  or money depending on your provider.
- Not a replacement for reading the source material. It creates a curated first
  pass so you can decide what deserves attention.

## Quick Start

Requirements:

- Node.js 20 or newer
- SQLite 3
- GitHub CLI (`gh`) authenticated with `gh auth login`
- At least one supported agent CLI:
  - Claude Code (`claude`) for the Claude backend
  - Codex CLI (`codex`) for the Codex backend

```bash
git clone https://github.com/Christian-Katzmann/repo-hunter.git
cd repo-hunter
./install.sh
npm start
```

Open the URL printed by the server. By default it is
`http://localhost:5050`.

Start with the viewer. Use the `+ new run` button so Repo Hunter can apply the
budget cap, write in-progress markers, stream logs, and keep the SQLite state
consistent.

## Useful Commands

```bash
npm start                # start the local viewer
npm run check            # syntax checks + smoke tests that do not start a hunt
npm run state:init       # initialize or upgrade state/findings.db
npm run desktop:build    # optional macOS app wrapper
npm run desktop:install  # copy the wrapper to the install folder
npm run desktop:quit     # stop the wrapper/server processes
```

You can change the viewer port with:

```bash
PORT=5051 npm start
```

You can set the default soft budget for new runs with:

```bash
REPO_HUNTER_MAX_BUDGET=10 npm start
```

## How It Works

![Repo Hunter local research loop](design/diagrams/repo-hunter-loop.svg)

*Repo Hunter keeps expensive AI work at the edge: scouts write local run folders, the viewer turns them into triage, and SQLite memory shapes the next hunt.*

```text
viewer
  -> prepares run settings and starts an agent CLI process
  -> streams logs over Server-Sent Events
  -> writes run folders under digest/runs/<timestamp>/
  -> persists cross-run memory in state/findings.db
  -> exposes shortlist / approved / rejected buckets in the UI
```

The folder is the API. Each run writes:

- `digest/runs/<timestamp>/manifest.json`
- `digest/runs/<timestamp>/synthesis.md`
- `digest/runs/<timestamp>/gems/<rank>/meta.json`
- `digest/runs/<timestamp>/gems/<rank>/content.md`
- `digest/runs/<timestamp>/gems/<rank>/notes.md`

Cross-run memory lives in `state/findings.db`. User-created prompt shortcuts
live in `state/topic-prompts.json`; the file is created when the app needs it
and is intentionally ignored by git.

## Running Hunts

Repo Hunter supports three search shapes:

- **GitHub**: code, repos, READMEs, prompts, packages, and dotfiles.
- **Web**: rendered pages and public docs.
- **Hybrid**: both GitHub and web when the topic genuinely needs both.

The viewer path is the safe path. It enforces the same-backend concurrency
guard and writes `state/in-progress.<backend>.json`, which the desktop wrapper
uses to warn before quitting during a live hunt.

The terminal fallback exists for recovery only:

```bash
bash orchestrator/start-nightly.sh
```

That path bypasses some viewer protections. Prefer the viewer unless you are
debugging.

## Desktop Wrapper

The optional `.app` wrapper is for macOS. It builds a small Swift WebKit shell
around the local Node server:

```bash
npm run desktop:build
npm run desktop:install
```

The plain Node server is the portable path. A Dockerfile is intentionally not
included because Repo Hunter has no service dependencies. The shortest reliable
install path is clone, `./install.sh`, then `npm start`.

## Local State

Repo Hunter keeps user data out of the public repo:

- `digest/runs/` - generated hunt outputs
- `digest/ideas/` - saved idea bodies
- `digest/notepads/` - per-gem notes
- `state/findings.db` - SQLite memory
- `state/topic-prompts.json` - local prompt shortcuts
- `desktop/` - generated desktop app bundle

These paths are ignored by git. Back them up if the data matters.

## Public Assets

Publication assets live in `design/`:

- `design/screenshots/` contains the README hero and supporting screenshots.
- `design/diagrams/repo-hunter-loop.svg` is the remembered system map.
- `design/social/social-preview.png` is the GitHub social preview source.
- `design/trailer/` contains the trailer brief and local render source.
- `design/visual-principles.md` records the screenshot and social preview rules.

## Trust Surface

- [Provocation](PROVOCATION.md): why Repo Hunter optimizes for the research
  trail, not one more answer.
- [Failure modes](docs/failure-modes.md): how runs can mislead, stall, or spend
  quota unexpectedly.
- [Security policy](SECURITY.md): what counts as a security issue for a
  local-first runner.

## Development

```bash
npm run check
npm start
```

`npm run check` performs syntax checks and local smoke tests. It does not start
a real hunt.

## Decisions

- [0001 - Folder as API](docs/decisions/0001-folder-as-api.md)
- [0002 - No hosted live demo](docs/decisions/0002-no-hosted-demo.md)

## License

MIT.
