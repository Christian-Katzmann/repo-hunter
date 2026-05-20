#!/bin/bash
# terminal-truth — static checks for the three Session 4 / Step 1.1 invariants.
#
# 1. The orchestrator exit handler must NOT collapse every non-paused
#    exit to status: 'completed'. It must reference code !== 0 (or the
#    `code !== 0` ternary) when computing the broadcast('done') status.
# 2. pauseRun must AWAIT the paused.json write before flipping status —
#    the function signature must be `async` and the writeFile must be
#    awaited (not a bare .catch(() => {}) fire-and-forget).
# 3. The candidate-event branch in handleStreamEvent must increment
#    st.candidatesCount in lockstep with st.candidates.push.
#
# Static checks only — no server boot. Fast enough to run in pre-commit.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SERVER="$ROOT/viewer/server.mjs"
APP="$ROOT/viewer/app.js"

fail() {
  echo "terminal-truth: $1" >&2
  exit 1
}

[ -f "$SERVER" ] || fail "viewer/server.mjs not found"
[ -f "$APP" ] || fail "viewer/app.js not found"

# Invariant 1: exit handler distinguishes errored vs completed.
# The fix introduced a `code !== 0        ? 'errored'` ternary inside the
# orchestrator exit handler. If someone reverts it to the old single
# `status: pausedExit ? 'paused' : 'completed'` shape, this fails.
if ! grep -q "code !== 0" "$SERVER" || ! grep -q "'errored'" "$SERVER"; then
  fail "viewer/server.mjs no longer maps code !== 0 to 'errored' — the closer-status lie may be back"
fi

if grep -q "status: pausedExit ? 'paused' : 'completed'" "$SERVER"; then
  fail "viewer/server.mjs still has the old pausedExit?paused:completed broadcast — crashes will render as 'Hunt complete'"
fi

# Invariant 2: pauseRun is async and awaits the sentinel write.
if ! grep -q "async function pauseRun" "$SERVER"; then
  fail "pauseRun is no longer async — the sentinel write may have been reverted to fire-and-forget"
fi

if grep -nE "fs\.writeFile\([^)]*paused\.json" "$SERVER" | grep -v "await" >/dev/null; then
  fail "viewer/server.mjs has a non-awaited fs.writeFile for paused.json — pause may succeed in UI even if disk write fails"
fi

# Invariant 3: candidatesCount bumps on candidate event.
if ! grep -q "st.candidatesCount = st.candidates.length" "$APP"; then
  fail "viewer/app.js no longer updates st.candidatesCount in the candidate-event branch — stop dialog may show '0 found' after a candidate lands"
fi

echo "terminal-truth: all invariants present"
