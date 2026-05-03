#!/usr/bin/env bash
# Repo Hunter — kick off a hunting run.
#
# Caffeinates the Mac (so the laptop doesn't sleep mid-hunt) and opens a fresh
# Claude Code session preloaded with the master prompt. The session itself
# becomes the orchestrator and spawns Haiku hunters in parallel.
#
# Run as: ./orchestrator/start-nightly.sh
# Or:     bash orchestrator/start-nightly.sh
#
# You can close the laptop lid — caffeinate -dims keeps display, idle, system,
# and disk awake. To stop early, Ctrl-C the terminal.

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: gh CLI not found. Install with: brew install gh" >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "Error: gh CLI not authenticated. Run: gh auth login" >&2
  exit 1
fi

if ! command -v claude >/dev/null 2>&1; then
  echo "Error: claude CLI not found." >&2
  exit 1
fi

PROMPT_FILE="$PROJECT_DIR/orchestrator/hunt.md"
if [[ ! -f "$PROMPT_FILE" ]]; then
  echo "Error: master prompt missing at $PROMPT_FILE" >&2
  exit 1
fi

echo "Repo Hunter — kicking off run from $PROJECT_DIR"
echo "Caffeinated. Loading master prompt into Claude Code…"
echo

caffeinate -dims claude "$(cat "$PROMPT_FILE")"
