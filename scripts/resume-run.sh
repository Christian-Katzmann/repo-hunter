#!/usr/bin/env bash
# Resume a Repo Hunter run that died mid-flight.
#
# Reads the partial state under digest/runs/<TS>/ and re-launches the
# orchestrator in resume mode. The orchestrator (per the RESUME section of
# hunt.md / hunt.codex.md) knows to skip already-completed phases, replay
# the saved scout outputs, and finish from wherever the crash left off.
#
# Usage:
#   scripts/resume-run.sh <TS> [claude|codex]
#
# Backend defaults to whatever was recorded in state/findings.db for that run;
# falls back to "claude" if not recorded.

set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: $0 <TS> [claude|codex]" >&2
  exit 2
fi

TS="$1"
BACKEND_OVERRIDE="${2:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RUN_DIR="digest/runs/$TS"
if [ ! -d "$RUN_DIR" ]; then
  echo "no run directory at $RUN_DIR" >&2
  exit 1
fi

STATE="$RUN_DIR/state.json"
if [ ! -f "$STATE" ]; then
  echo "no state.json in $RUN_DIR — this run predates crash safety v1; cannot auto-resume" >&2
  echo "you can still inspect digest/runs/$TS/scouts/*.json manually if any exist" >&2
  exit 1
fi

# Pick backend: explicit arg > recorded > claude
if [ -n "$BACKEND_OVERRIDE" ]; then
  BACKEND="$BACKEND_OVERRIDE"
else
  BACKEND="$(sqlite3 state/findings.db "SELECT IFNULL(backend,'claude') FROM runs WHERE id='$TS' LIMIT 1;" 2>/dev/null || echo claude)"
  [ -z "$BACKEND" ] && BACKEND="claude"
fi

PROMPT_FILE="orchestrator/hunt.md"
[ "$BACKEND" = "codex" ] && PROMPT_FILE="orchestrator/hunt.codex.md"
if [ ! -f "$PROMPT_FILE" ]; then
  echo "prompt missing: $PROMPT_FILE" >&2
  exit 1
fi

# Refuse if the viewer already has an in-flight run of this same backend.
# The viewer writes state/in-progress.<backend>.json while a hunt runs;
# if one is present, resuming would create the very same-backend collision
# the per-backend guard is supposed to prevent. Cross-backend resumes
# are still fine (e.g. resume a Claude run while a Codex hunt is in flight).
SAME_BACKEND_MARKER="state/in-progress.${BACKEND}.json"
if [ -f "$SAME_BACKEND_MARKER" ]; then
  echo "cannot resume: a $BACKEND hunt is already running (per $SAME_BACKEND_MARKER)" >&2
  echo "stop or finish that hunt first, or pass a different backend as the second arg" >&2
  exit 1
fi

# Construct the resume topic — the orchestrator's RESUME mode parses this.
TOPIC="RESUME=$TS"

echo "Resuming run $TS via $BACKEND"
echo "State so far:"
jq -r 'to_entries | map(select(.key | endswith("_complete"))) | .[] | "  \(.key): \(.value)"' "$STATE"
echo

# Substitute the same placeholders the viewer normally fills in. The orchestrator
# prompt template uses {{TOPIC}}, {{DEPTH}}, {{PRESET}}, and (for codex) the
# CODEX_* model placeholders. We default to balanced/standard since the resume
# only finishes work; the original wave-1/2 model decisions are already baked
# into the saved scout outputs.
DEPTH="standard"
PRESET="balanced"

# Codex balanced defaults (must match viewer's CODEX_MODELS.balanced)
ORCH_MODEL="gpt-5.5"
ORCH_REASONING="high"
HUNTER_MODEL="gpt-5.4"
HUNTER_REASONING="medium"
SYNTH_MODEL="gpt-5.5"
SYNTH_REASONING="xhigh"
TIMEOUT_MIN="50"

PROMPT_BODY="$(cat "$PROMPT_FILE")"
PROMPT_BODY="${PROMPT_BODY//\{\{TOPIC\}\}/$TOPIC}"
PROMPT_BODY="${PROMPT_BODY//\{\{DEPTH\}\}/$DEPTH}"
PROMPT_BODY="${PROMPT_BODY//\{\{PRESET\}\}/$PRESET}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_ORCHESTRATOR_MODEL\}\}/$ORCH_MODEL}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_ORCHESTRATOR_REASONING\}\}/$ORCH_REASONING}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_HUNTER_MODEL\}\}/$HUNTER_MODEL}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_HUNTER_REASONING\}\}/$HUNTER_REASONING}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_SYNTHESIZER_MODEL\}\}/$SYNTH_MODEL}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_SYNTHESIZER_REASONING\}\}/$SYNTH_REASONING}"
PROMPT_BODY="${PROMPT_BODY//\{\{CODEX_TIMEOUT_MINUTES\}\}/$TIMEOUT_MIN}"

if [ "$BACKEND" = "codex" ]; then
  if ! command -v codex >/dev/null 2>&1; then
    echo "codex CLI not found on PATH" >&2
    exit 1
  fi
  exec caffeinate -dims codex exec --json --skip-git-repo-check --ephemeral \
    --ignore-user-config --dangerously-bypass-approvals-and-sandbox \
    --model "$ORCH_MODEL" \
    -c "model_reasoning_effort=\"$ORCH_REASONING\"" \
    -C "$ROOT" "$PROMPT_BODY"
else
  if ! command -v claude >/dev/null 2>&1; then
    echo "claude CLI not found on PATH" >&2
    exit 1
  fi
  exec caffeinate -dims claude "$PROMPT_BODY"
fi
