#!/bin/bash
set -euo pipefail

shopt -s nullglob
markers=(state/in-progress.*.json)
if [ -f state/in-progress.json ]; then
  markers+=(state/in-progress.json)
fi

if [ "${#markers[@]}" -eq 0 ]; then
  exit 0
fi

port="$(cat "$HOME/Library/Logs/Repo Hunter/server.port" 2>/dev/null || echo 5050)"
status="$(curl -fsS "http://localhost:$port/api/runs/current" 2>/dev/null || true)"
if [ -z "$status" ]; then
  echo "in-progress marker exists but viewer is unreachable: ${markers[*]}" >&2
  exit 1
fi

for marker in "${markers[@]}"; do
  base="$(basename "$marker")"
  backend=""
  if [[ "$base" =~ ^in-progress\.([^.]+)\.json$ ]]; then
    backend="${BASH_REMATCH[1]}"
  elif [ "$base" = "in-progress.json" ]; then
    backend="claude"
  fi

  if [ -z "$backend" ]; then
    echo "unrecognized in-progress marker: $marker" >&2
    exit 1
  fi

  if echo "$status" | grep -q "\"$backend\"[[:space:]]*:[[:space:]]*null"; then
    echo "$marker exists but viewer reports $backend idle — orphan marker" >&2
    exit 1
  fi
done
