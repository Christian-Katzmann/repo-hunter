#!/usr/bin/env bash
# Compatibility wrapper for the shared Repo Hunter tool runner.
#
# Usage:
#   scripts/append-candidate.sh <TS> <SCOUT_ID> <WAVE> <SEARCH_KIND> <QUERY>

set -euo pipefail

if [ $# -ne 5 ]; then
  echo "usage: $0 <TS> <SCOUT_ID> <WAVE> <SEARCH_KIND> <QUERY>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

node scripts/hunt-tools.mjs record-scout-return \
  --run-id "$1" \
  --scout-id "$2" \
  --wave "$3" \
  --search-kind "$4" \
  --query "$5" >/dev/null
