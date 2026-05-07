#!/usr/bin/env bash
# Repo Hunter — initialize state DB. Idempotent: safe to run before every hunt.
#
# Creates state/findings.db with seven tables:
#   gems        — every gem ever found, keyed by source (owner/repo:path)
#   feedback    — your thumbs up/down per gem (used to bias future runs)
#   runs        — history of hunting runs
#   gem_status  — bucket assignments (shortlist | approved | rejected) per (gem, run)
#   run_usage   — per-run token/cost usage
#   ideas       — curated insights derived from gems (or free-form), with fit mode + lifecycle status
#   idea_tags   — many-to-many tags linking an idea to projects and/or skills

set -euo pipefail

STATE_DIR="$(cd "$(dirname "$0")" && pwd)"
DB="$STATE_DIR/findings.db"

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "Error: sqlite3 not found. Install with: brew install sqlite" >&2
  exit 1
fi

# Step 1: base tables (everything except gem_status). Idempotent.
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
  backend             TEXT,
  finished_at         TEXT,
  hunters_spawned     INTEGER DEFAULT 0,
  candidates_promoted INTEGER DEFAULT 0,
  gems_kept           INTEGER DEFAULT 0,
  gems_borderline     INTEGER DEFAULT 0,
  gems_duplicate      INTEGER DEFAULT 0,
  notes               TEXT
);

-- Per-run token/cost usage. Captured by the viewer from the orchestrator's
-- final usage event when the child process exits. Separate from `runs` so
-- the orchestrator doesn't need to know about this column set.
CREATE TABLE IF NOT EXISTS run_usage (
  run_id                 TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  total_cost_usd         REAL,
  num_turns              INTEGER,
  duration_ms            INTEGER,
  input_tokens           INTEGER,
  output_tokens          INTEGER,
  cache_read_tokens      INTEGER,
  cache_creation_tokens  INTEGER,
  reasoning_output_tokens INTEGER,
  recorded_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_usage_recorded_at ON run_usage(recorded_at);

-- Curated insights derived from gems (or free-form). One gem can spawn
-- multiple ideas — different fit modes targeting different projects.
-- Body content lives at digest/ideas/<id>.md; this table is the index.
CREATE TABLE IF NOT EXISTS ideas (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  title        TEXT NOT NULL,
  essence      TEXT,                              -- one-sentence core insight (nullable; may be drafted later)
  source_gem   INTEGER REFERENCES gems(id) ON DELETE SET NULL,  -- nullable: free-form ideas without a gem are allowed
  mode         TEXT CHECK (mode IN ('adopt','extract','distill','resurrect')),  -- nullable until classified
  status       TEXT NOT NULL DEFAULT 'incubating' CHECK (status IN ('incubating','active','parked','killed')),
  body_path    TEXT,                              -- relative path to markdown body, e.g. digest/ideas/42.md
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ideas_source_gem ON ideas(source_gem);
CREATE INDEX IF NOT EXISTS idx_ideas_status     ON ideas(status);
CREATE INDEX IF NOT EXISTS idx_ideas_mode       ON ideas(mode);
CREATE INDEX IF NOT EXISTS idx_ideas_updated_at ON ideas(updated_at);

-- Many-to-many tags linking an idea to projects and/or skills.
-- value is free-form text (project name from PROJECT_MAP.md or skill folder name);
-- existence is not enforced so the user can pre-tag an unmapped project.
CREATE TABLE IF NOT EXISTS idea_tags (
  idea_id    INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('project','skill')),
  value      TEXT NOT NULL,
  PRIMARY KEY (idea_id, kind, value)
);
CREATE INDEX IF NOT EXISTS idx_idea_tags_kind_value ON idea_tags(kind, value);
SQL

# Add columns introduced after the first production DBs. Nullable keeps older
# rows valid: the viewer displays NULL backend as 'claude'.
HAS_RUN_BACKEND=$(sqlite3 "$DB" "SELECT 1 FROM pragma_table_info('runs') WHERE name='backend' LIMIT 1;")
if [ -z "$HAS_RUN_BACKEND" ]; then
  echo "Adding runs.backend column…"
  sqlite3 "$DB" "ALTER TABLE runs ADD COLUMN backend TEXT;"
fi

HAS_REASONING_TOKENS=$(sqlite3 "$DB" "SELECT 1 FROM pragma_table_info('run_usage') WHERE name='reasoning_output_tokens' LIMIT 1;")
if [ -z "$HAS_REASONING_TOKENS" ]; then
  echo "Adding run_usage.reasoning_output_tokens column…"
  sqlite3 "$DB" "ALTER TABLE run_usage ADD COLUMN reasoning_output_tokens INTEGER;"
fi

# Run nickname — short evocative tag the synthesizer assigns at end of a
# successful run (e.g. "git-treasure-trove"). Used in the run dropdown
# instead of the raw timestamp so a glance at the list reads as memorable
# names, not date strings. Nullable: older runs and runs that skipped
# synthesis (DEPTH=quick) fall back to displaying the date in the UI.
HAS_RUN_NICKNAME=$(sqlite3 "$DB" "SELECT 1 FROM pragma_table_info('runs') WHERE name='nickname' LIMIT 1;")
if [ -z "$HAS_RUN_NICKNAME" ]; then
  echo "Adding runs.nickname column…"
  sqlite3 "$DB" "ALTER TABLE runs ADD COLUMN nickname TEXT;"
fi

# Run topic — the user-typed prompt that drove the hunt. Persisted at run
# end (alongside backend) so the viewer can surface it on the run page.
# Nullable: runs that crashed before exit, runs predating this column, and
# the default 'skills-hunt' fallback all stay NULL — the UI hides the row
# in those cases. Existing runs are backfilled from run.log on first read.
HAS_RUN_TOPIC=$(sqlite3 "$DB" "SELECT 1 FROM pragma_table_info('runs') WHERE name='topic' LIMIT 1;")
if [ -z "$HAS_RUN_TOPIC" ]; then
  echo "Adding runs.topic column…"
  sqlite3 "$DB" "ALTER TABLE runs ADD COLUMN topic TEXT;"
fi

# Step 2: migrate older DBs that have gem_status without run_id (the
# original single-status-per-gem shape). Existing rows get attached to the
# gem's first_seen run — that's where the gem actually appears in findings,
# so the user's earlier curation stays clickable. Rows whose first_seen
# has no matching runs row are dropped (data was already orphaned).
TABLE_EXISTS=$(sqlite3 "$DB" "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gem_status' LIMIT 1;")
HAS_RUN_ID=$(sqlite3 "$DB" "SELECT 1 FROM pragma_table_info('gem_status') WHERE name='run_id' LIMIT 1;")
if [ -n "$TABLE_EXISTS" ] && [ -z "$HAS_RUN_ID" ]; then
  echo "Migrating gem_status to per-run schema…"
  sqlite3 "$DB" <<'SQL'
PRAGMA foreign_keys = OFF;
BEGIN;

CREATE TABLE gem_status_new (
  gem_id     INTEGER NOT NULL REFERENCES gems(id) ON DELETE CASCADE,
  run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('shortlist', 'approved')),
  changed_at TEXT NOT NULL,
  note       TEXT,
  PRIMARY KEY (gem_id, run_id)
);

INSERT INTO gem_status_new (gem_id, run_id, status, changed_at, note)
SELECT gs.gem_id, g.first_seen, gs.status, gs.changed_at, gs.note
FROM gem_status gs
JOIN gems g ON g.id = gs.gem_id
JOIN runs r ON r.id = g.first_seen;

DROP TABLE gem_status;
ALTER TABLE gem_status_new RENAME TO gem_status;

COMMIT;
PRAGMA foreign_keys = ON;
SQL
  echo "Migration complete."
fi

# Step 3: widen the gem_status CHECK constraint to allow 'rejected'.
# SQLite can't ALTER a CHECK — rebuild via INSERT/DROP/RENAME. Idempotent.
NEEDS_REJECT_MIGRATION=$(sqlite3 "$DB" "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gem_status' AND sql NOT LIKE '%rejected%' LIMIT 1;")
if [ -n "$NEEDS_REJECT_MIGRATION" ]; then
  echo "Migrating gem_status CHECK constraint to allow 'rejected'…"
  sqlite3 "$DB" <<'SQL'
PRAGMA foreign_keys = OFF;
BEGIN;

CREATE TABLE gem_status_new (
  gem_id     INTEGER NOT NULL REFERENCES gems(id) ON DELETE CASCADE,
  run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('shortlist', 'approved', 'rejected')),
  changed_at TEXT NOT NULL,
  note       TEXT,
  PRIMARY KEY (gem_id, run_id)
);

INSERT INTO gem_status_new (gem_id, run_id, status, changed_at, note)
SELECT gem_id, run_id, status, changed_at, note FROM gem_status;

DROP TABLE gem_status;
ALTER TABLE gem_status_new RENAME TO gem_status;

COMMIT;
PRAGMA foreign_keys = ON;
SQL
  echo "CHECK migration complete."
fi

# Step 4: ensure gem_status + indexes exist on a fresh DB. No-op if a
# migration above just ran or the table is already in shape.
sqlite3 "$DB" <<'SQL'
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS gem_status (
  gem_id     INTEGER NOT NULL REFERENCES gems(id) ON DELETE CASCADE,
  run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('shortlist', 'approved', 'rejected')),
  changed_at TEXT NOT NULL,
  note       TEXT,
  PRIMARY KEY (gem_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_gem_status_status ON gem_status(status);
CREATE INDEX IF NOT EXISTS idx_gem_status_run ON gem_status(run_id);
SQL

# Step 5: ensure the directory for idea body files exists. Bodies live at
# digest/ideas/<id>.md and the viewer writes them when ideas are created.
mkdir -p "$(dirname "$STATE_DIR")/digest/ideas"

echo "State DB ready: $DB"
