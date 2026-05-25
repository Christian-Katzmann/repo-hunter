#!/usr/bin/env bash
# install.sh - verify local requirements for Repo Hunter.
#
# Usage:
#   ./install.sh

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js 20 or newer is required." >&2
  echo "Install it from https://nodejs.org/ or your system package manager, then rerun this script." >&2
  exit 1
fi

if ! node -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(major >= 20 ? 0 : 1)' >/dev/null 2>&1; then
  echo "error: Node.js 20 or newer is required; found $(node --version)." >&2
  exit 1
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "error: sqlite3 is required." >&2
  echo "Install SQLite with your system package manager, then rerun this script." >&2
  exit 1
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "warning: gh CLI is not installed; GitHub-backed hunts will not run until it is available." >&2
else
  if ! gh auth status >/dev/null 2>&1; then
    echo "warning: gh CLI is installed but not authenticated; run 'gh auth login' before starting GitHub hunts." >&2
  fi
fi

if ! command -v claude >/dev/null 2>&1 && ! command -v codex >/dev/null 2>&1; then
  echo "warning: neither 'claude' nor 'codex' was found on PATH; install at least one supported agent CLI before starting hunts." >&2
fi

chmod +x "$ROOT_DIR"/scripts/*.sh "$ROOT_DIR"/orchestrator/*.sh "$ROOT_DIR"/viewer/*.sh 2>/dev/null || true
bash "$ROOT_DIR/state/init.sh"

echo "Repo Hunter is ready."
echo ""
echo "Start the viewer:"
echo "  npm start"
