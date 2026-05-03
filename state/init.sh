#!/usr/bin/env bash
# Repo Hunter — initialize state DB. Idempotent: safe to run before every hunt.
#
# Creates state/findings.db with four tables:
#   gems        — every gem ever found, keyed by source (owner/repo:path)
#   feedback    — your thumbs up/down per gem (used to bias future runs)
#   runs        — history of hunting runs
#   gem_status  — bucket assignments (shortlist | adopting) for triage

set -euo pipefail

STATE_DIR="$(cd "$(dirname "$0")" && pwd)"
DB="$STATE_DIR/findings.db"

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "Error: sqlite3 not found. Install with: brew install sqlite" >&2
  exit 1
fi

sqlite3 "$DB" <<'SQL'
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS gems (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key      TEXT UNIQUE NOT NULL,    -- "owner/repo:path/in/repo"
  title           TEXT,
  url             TEXT NOT NULL,
  tier            TEXT,
  language        TEXT,
  flavor          TEXT,
  ecosystem       TEXT,
  domain          TEXT,
  best_confidence REAL,
  best_run        TEXT,                    -- run timestamp where this got the highest confidence
  first_seen      TEXT NOT NULL,           -- run timestamp of first surface
  last_seen       TEXT NOT NULL,           -- run timestamp of latest surface
  seen_count      INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_gems_source ON gems(source_key);
CREATE INDEX IF NOT EXISTS idx_gems_last_seen ON gems(last_seen);

CREATE TABLE IF NOT EXISTS feedback (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  gem_id    INTEGER NOT NULL REFERENCES gems(id) ON DELETE CASCADE,
  vote      INTEGER NOT NULL,              -- -1 (down), 0 (meh), 1 (up)
  note      TEXT,
  voted_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_gem ON feedback(gem_id);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,    -- the timestamp string YYYY-MM-DD-HHMM
  started_at          TEXT NOT NULL,
  finished_at         TEXT,
  hunters_spawned     INTEGER DEFAULT 0,
  candidates_promoted INTEGER DEFAULT 0,
  gems_kept           INTEGER DEFAULT 0,
  gems_borderline     INTEGER DEFAULT 0,
  gems_duplicate      INTEGER DEFAULT 0,
  notes               TEXT
);

-- Bucket assignments for triage/review across runs.
-- One status per gem: 'shortlist' (saved for review) | 'approved' (committed to integrate).
-- Removing a gem from buckets = DELETE the row (not in any bucket).
CREATE TABLE IF NOT EXISTS gem_status (
  gem_id     INTEGER PRIMARY KEY REFERENCES gems(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('shortlist', 'approved')),
  changed_at TEXT NOT NULL,
  note       TEXT
);
CREATE INDEX IF NOT EXISTS idx_gem_status_status ON gem_status(status);

-- Per-run token/cost usage. Captured by the viewer from the orchestrator's
-- stream-json `result` event when the child process exits. Separate from
-- `runs` so the orchestrator doesn't need to know about this column set.
CREATE TABLE IF NOT EXISTS run_usage (
  run_id                 TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  total_cost_usd         REAL,
  num_turns              INTEGER,
  duration_ms            INTEGER,
  input_tokens           INTEGER,
  output_tokens          INTEGER,
  cache_read_tokens      INTEGER,
  cache_creation_tokens  INTEGER,
  recorded_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_usage_recorded_at ON run_usage(recorded_at);
SQL

echo "State DB ready: $DB"
