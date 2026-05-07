#!/usr/bin/env bash
# Compatibility wrapper for the shared Repo Hunter tool runner.
#
# Usage:
#   scripts/mark-phase.sh <TS> <PHASE> [done|started]

set -euo pipefail

if [ $# -lt 2 ] || [ $# -gt 3 ]; then
  echo "usage: $0 <TS> <PHASE> [done|started]" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

node scripts/hunt-tools.mjs mark-phase \
  --run-id "$1" \
  --phase "$2" \
  --status "${3:-done}" >/dev/null
