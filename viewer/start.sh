#!/usr/bin/env bash
# Repo Hunter viewer launcher.
# Starts the local Node server and opens the viewer in your browser.

set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found. Install with: brew install node" >&2
  exit 1
fi

PORT="${PORT:-5050}"
URL="http://localhost:$PORT"

# open the browser shortly after the server starts
( sleep 1.2 && open "$URL" 2>/dev/null || true ) &

echo "Viewer:  $URL"
echo "Stop:    Ctrl-C"
echo
PORT="$PORT" node server.mjs
