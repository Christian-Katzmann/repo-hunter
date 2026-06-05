// Repo Hunter viewer server.
// Reads digest/runs/ and exposes a small JSON API. No npm deps.
//
// Endpoints:
//   GET  /api/runs                       → list of run summaries (in-progress runs first)
//   GET  /api/runs/:ts                   → full manifest with gem details merged in
//   DELETE /api/runs/:ts                 → wipe run folder + run-scoped DB rows (gems table preserved)
//   GET  /api/runs/:ts/gems/:id          → { meta, content, notes, status? } for one gem
//   GET  /api/runs/:ts/synthesis         → synthesis.md text
//   POST /api/runs/new                   → kick off a new hunt run (rejects same-backend conflict with 409)
//   POST /api/runs/rehearse              → projection + risk-flag preview for a not-yet-launched hunt (Step 3.5)
//   GET  /api/runs/current               → { runs: { claude: …|null, codex: …|null } } — per-backend run state
//   GET  /api/runs/stream                → SSE: live log lines (each event tagged with `backend`)
//   DELETE /api/runs/current?backend=…   → cancel that backend's run (omit ?backend= to cancel the first running)
//   GET  /api/buckets/:bucket?run=:ts    → gems in 'shortlist' | 'approved' | 'rejected' for that run
//   GET  /api/review-gems                → cross-run review inbox (untriaged + buckets)
//   GET  /api/approved-gems              → cross-run aggregation of every approved gem (ideas mode)
//   POST /api/gems/status                → { source_key, run_ts, status, note? } — set bucket
//   GET  /api/scouts/approval-rates      → historical approval-rate map keyed by scout query (Step 3.4)
//
// Ideas-mode endpoints (sibling library to reuse-kit, app-native curation):
//   GET    /api/ideas[?status=&mode=&project=&skill=&source_gem=]  → list ideas with their tags
//   POST   /api/ideas                                              → create idea ({title, essence?, source_gem?, mode?, status?, tags?, body?})
//   GET    /api/ideas/:id                                          → idea detail with tags + body markdown
//   PATCH  /api/ideas/:id                                          → update any subset of fields; tags replaces all
//   DELETE /api/ideas/:id                                          → delete idea, cascade tags, remove body file
//
// Per-gem notepad endpoints (sticky across runs + buckets, keyed to gems.id):
//   GET    /api/gems/notepad?source_key=...   → { source_key, body, updated_at, words }
//   PUT    /api/gems/notepad                  → { source_key, body } → { ok, updated_at, words }
//
// Curated topic prompts — slash-command picker store (state/topic-prompts.json):
//   GET    /api/prompts            → list { prompts: [...] }
//   POST   /api/prompts            → { label?, prompt, source? } → created prompt
//   DELETE /api/prompts/:id        → { deleted: true }
//
// Settings → Prompts pane (live orchestrator hunt templates):
//   GET    /api/settings/prompts/:backend         → { backend, path, content, has_snapshot, has_git }
//   PUT    /api/settings/prompts/:backend         → { content } → same shape (snapshots on first save)
//   POST   /api/settings/prompts/:backend/reset   → restore snapshot (else git HEAD)
//
// Static files (index.html, style.css, app.js) served from this directory.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync, execSync } from 'node:child_process';
import {
  resolveBudget,
  BudgetTracker,
  WINDDOWN_THRESHOLD,
} from '../scripts/budget-tracker.mjs';
import { deriveSourceKey } from '../scripts/search-tool.mjs';

const PORT = parseInt(process.env.PORT ?? '5050', 10);

// Step 2.3 — soft per-run cost cap. The env var is the default the new-run
// modal pre-fills; the user can override per-run or clear it for "no cap"
// (the SDK's --max-budget-usd and the BudgetTracker hard cap still apply).
// Cap is in USD; 0/empty/non-positive disables the soft cap.
const RAW_MAX_BUDGET = process.env.REPO_HUNTER_MAX_BUDGET;
const DEFAULT_COST_CAP_USD = (() => {
  if (RAW_MAX_BUDGET == null || RAW_MAX_BUDGET === '') return null;
  const n = Number(RAW_MAX_BUDGET);
  return Number.isFinite(n) && n > 0 ? n : null;
})();
const VIEWER = import.meta.dirname;
const ROOT = path.resolve(VIEWER, '..');
const DIGEST = path.join(ROOT, 'digest', 'runs');
const HUNT_MD = path.join(ROOT, 'orchestrator', 'hunt.md');
const HUNT_CODEX_MD = path.join(ROOT, 'orchestrator', 'hunt.codex.md');
const DB_PATH = path.join(ROOT, 'state', 'findings.db');
const IDEAS_DIR = path.join(ROOT, 'digest', 'ideas');
// Per-gem user notepads — markdown bodies keyed by gems.id. Sticky across
// runs and buckets: a gem's notepad is the same file whether the gem is in
// findings, shortlist, approved, rejected, or surfacing in ideas mode.
// Sits next to digest/ideas/ so the consultant skill can read both.
const NOTEPADS_DIR = path.join(ROOT, 'digest', 'notepads');
// Curated topic prompts — a small JSON store the slash-command picker
// reads from. Skills can write to this file directly to seed the user's
// menu with hunt ideas (`source: "skill"`).
const PROMPTS_PATH = path.join(ROOT, 'state', 'topic-prompts.json');
// Pool of ordinary, mostly short names handed out one-per-scout-spawn for
// each run. The list lives in a checked-in JSON file so adding/removing
// names is a one-line edit, and the pool is large enough that collisions
// inside a single run are essentially impossible.
const SCOUT_NAMES_PATH = path.join(ROOT, 'state', 'scout-names.json');
// Settings → Prompts pane edits the live orchestrator templates. On a user's
// first save we copy the existing on-disk file into here, so "Reset" can roll
// back to "what it was before I started fiddling." If the snapshot is missing
// (never saved before, or the user nuked the dir), Reset falls back to the
// git HEAD version of the file. hunt.codex.md is currently untracked so it
// has no git fallback — the UI handles that case by disabling Reset.
const PROMPT_SNAPSHOTS_DIR = path.join(ROOT, 'state', 'prompt-snapshots');
const ORCHESTRATOR_PROMPT_FILES = {
  claude: { abs: HUNT_MD,       rel: 'orchestrator/hunt.md' },
  codex:  { abs: HUNT_CODEX_MD, rel: 'orchestrator/hunt.codex.md' },
};
const VALID_IDEA_MODES    = new Set(['adopt', 'extract', 'distill', 'resurrect']);
const VALID_IDEA_STATUSES = new Set(['incubating', 'active', 'parked', 'killed']);
const VALID_TAG_KINDS     = new Set(['project', 'skill']);
// Legacy single-budget shape — kept only as the per-process safety net
// passed to `claude --print --max-budget-usd`. v2's authoritative budget
// lives on runState.budget (see resolveBudget in scripts/budget-tracker.mjs),
// which splits scout vs synth and tracks each pool separately. The SDK
// cap is the last-resort backstop; server-side cost accounting drives
// wind-down, scout-cap, and hard-cap behaviour.
const CODEX_RUN_TIMEOUT_MS = positiveIntEnv(
  process.env.REPO_HUNTER_CODEX_RUN_TIMEOUT_MS ?? process.env.CODEX_RUN_TIMEOUT_MS,
  90 * 60 * 1000,
);
const LOG_BUFFER_LIMIT = 600;
const VALID_BACKENDS = new Set(['claude', 'codex']);
const SERVER_STARTED_AT = new Date().toISOString();
const SERVER_BOOT_ID = randomUUID();
const SERVER_CAPABILITIES = Object.freeze([
  'api-health-v1',
  'runner-compatible-v1',
  'rich-current-v1',
  'codex-timeout-config-v1',
]);
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8')).version || null;
  } catch {
    return null;
  }
})();
const GIT_HEAD = (() => {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : null;
})();
const GIT_DIRTY_AT_BOOT = (() => {
  const result = spawnSync('git', ['status', '--short'], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim().length > 0 : null;
})();

function positiveIntEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const send = (res, status, body, ct = 'application/json') => {
  res.writeHead(status, {
    'Content-Type': ct,
    'Cache-Control': 'no-store',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

const safeRead = (p) => fs.readFile(p, 'utf-8').catch(() => null);

async function listRuns() {
  const dirs = await fs.readdir(DIGEST).catch(() => []);
  const runs = [];
  const backendByRun = getRunBackendMap();
  const nicknameByRun = getRunNicknameMap();
  const topicByRun = getRunTopicMap();

  // In-progress runs (one per backend max) sit at the top of the list so the
  // dropdown surfaces them. Sorted by startedAt desc so the most-recently-
  // launched is on top.
  const inFlight = [...activeRuns.values()].sort(
    (a, b) => new Date(b.startedAt) - new Date(a.startedAt)
  );
  for (const r of inFlight) {
    runs.push({
      timestamp: r.runId || 'pending',
      version: 'in-progress',
      in_progress: true,
      config: r.config,
      backend: r.config?.backend || 'claude',
      nickname: null,
      gems_kept: 0,
      gems_borderline: 0,
      gems_duplicate: 0,
      synthesis_written: false,
    });
  }
  const inFlightIds = new Set(inFlight.map((r) => r.runId).filter(Boolean));

  for (const d of dirs.sort().reverse()) {
    // Skip if this dir matches any in-progress run (already added above).
    if (inFlightIds.has(d)) continue;
    const m = await safeRead(path.join(DIGEST, d, 'manifest.json'));
    if (!m) {
      // Folder exists but no manifest — failed/incomplete run. Surface so
      // the user can see it (and find run.log if present).
      runs.push({
        timestamp: d,
        version: 'incomplete',
        incomplete: true,
        gems_kept: 0,
        gems_borderline: 0,
        gems_duplicate: 0,
        synthesis_written: false,
        backend: backendByRun[d] || 'claude',
        nickname: nicknameByRun[d] || null,
        topic: topicByRun[d] || null,
        log_present: !!(await safeRead(path.join(DIGEST, d, 'run.log'))),
      });
      continue;
    }
    try {
      const manifest = JSON.parse(m);
      runs.push({
        timestamp: d,
        version: manifest.version,
        gems_kept: manifest.gems_kept ?? 0,
        gems_borderline: manifest.gems_borderline ?? 0,
        gems_duplicate: manifest.gems_duplicate ?? 0,
        synthesis_written: !!manifest.synthesis_written,
        backend: manifest.backend || backendByRun[d] || 'claude',
        nickname: manifest.nickname || nicknameByRun[d] || null,
        topic: topicByRun[d] || null,
      });
    } catch {}
  }
  return runs;
}

// Inbox view — same set of runs as listRuns(), enriched with a short
// synthesis preview (headline + first paragraph) so each row can be read
// at a glance without opening the run. Keeps the heavy parts (full
// synthesis markdown, gem bodies) on the per-run endpoints; only the
// snippet needed for the row is shipped here.
async function listHome() {
  const runs = await listRuns();
  const enriched = await Promise.all(runs.map(async (r) => {
    if (r.in_progress || r.incomplete || !r.synthesis_written) return r;
    const text = await safeRead(path.join(DIGEST, r.timestamp, 'synthesis.md'));
    if (!text) return r;
    const preview = synthesisPreview(text);
    return { ...r, preview };
  }));
  return enriched;
}

// Pull a headline + first prose paragraph out of a synthesis.md. The
// synthesizer's house style varies — some files lead with "# Synthesis —
// <ts>" then a paragraph, others lead with a real title. We want the
// first meaningful prose, not the boilerplate header, so we take the
// first non-trivial paragraph after any leading h1 and use it as the
// snippet; the headline is the leading h1 itself (or the topic, upstream).
function synthesisPreview(md) {
  const lines = String(md).split(/\r?\n/);
  let headline = '';
  let snippet = '';
  let i = 0;
  // Skip blank leading lines.
  while (i < lines.length && !lines[i].trim()) i++;
  // First h1 becomes the headline, if present.
  if (i < lines.length && /^# /.test(lines[i])) {
    headline = lines[i].replace(/^#\s+/, '').trim();
    i++;
  }
  // Walk paragraphs until we find one with real prose (skip h2/h3,
  // bullet lists, code fences, hr's, boilerplate "# Synthesis — TS").
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const para = [];
    while (i < lines.length && lines[i].trim()) {
      para.push(lines[i]);
      i++;
    }
    const block = para.join(' ').trim();
    const first = para[0]?.trim() || '';
    const isHeading = /^#{1,6}\s/.test(first);
    const isList = /^[-*+]\s|^\d+\.\s/.test(first);
    const isFence = /^```/.test(first);
    const isHr = /^[-_*]{3,}$/.test(first);
    if (!isHeading && !isList && !isFence && !isHr && block.length > 40) {
      snippet = block.replace(/\s+/g, ' ');
      break;
    }
  }
  // Headline fallback — if the h1 was just "Synthesis — <ts>", drop it
  // so the row falls back to the topic. (The topic is more informative
  // than a timestamp the user can already see on the row.)
  if (/^Synthesis\b[\s—-]/i.test(headline)) headline = '';
  return { headline, snippet: snippet.slice(0, 280) };
}

async function getRun(ts) {
  const m = await safeRead(path.join(DIGEST, ts, 'manifest.json'));
  if (!m) return null;
  const manifest = JSON.parse(m);
  manifest.timestamp ||= ts;
  manifest.backend ||= getRunBackend(ts) || 'claude';
  // Nickname: prefer manifest's value (if synthesizer wrote it there);
  // fall back to the runs-table entry (orchestrator's UPDATE after synth).
  if (!manifest.nickname) {
    const row = dbQuery(`SELECT nickname FROM runs WHERE id = ${sq(ts)};`)[0];
    if (row?.nickname) manifest.nickname = row.nickname;
  }
  // Topic: only on the runs row (never written into the manifest by the
  // orchestrator). Filter out the 'skills-hunt' default sentinel — it's
  // not a real prompt, just the fallback when the user typed nothing.
  if (!manifest.topic) {
    const row = dbQuery(`SELECT topic FROM runs WHERE id = ${sq(ts)};`)[0];
    if (row?.topic && row.topic !== 'skills-hunt') manifest.topic = row.topic;
  }

  // Merge per-gem meta.json fields + source_key (used for status lookup).
  for (const gem of manifest.gems || []) {
    const metaRaw = await safeRead(path.join(DIGEST, ts, 'gems', gem.id, 'meta.json'));
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw);
        gem.summary = meta.summary;
        gem.confidence = meta.confidence;
        gem.language = meta.language;
        gem.ecosystem = meta.ecosystem;
        gem.domain = meta.domain;
        gem.flavor ||= meta.flavor;
        gem.tier ||= meta.tier;
        const derived = deriveSourceKey(meta);
        if (derived) gem.source_key = derived;
      } catch {}
    }
  }

  // Single batch query: pull bucket statuses for this run's gems, scoped
  // to this run only (per-run buckets — a different run's curation of the
  // same source_key doesn't bleed into this view).
  const sourceKeys = (manifest.gems || [])
    .map((g) => g.source_key)
    .filter(Boolean);
  if (sourceKeys.length) {
    const inList = sourceKeys.map(sq).join(',');
    const rows = dbQuery(
      `SELECT g.source_key, gs.status, gs.changed_at
       FROM gems g JOIN gem_status gs ON g.id = gs.gem_id
       WHERE g.source_key IN (${inList}) AND gs.run_id = ${sq(ts)};`
    );
    const byKey = Object.fromEntries(rows.map((r) => [r.source_key, r]));
    for (const gem of manifest.gems || []) {
      const row = gem.source_key && byKey[gem.source_key];
      if (row) {
        gem.status = row.status;
        gem.status_changed_at = row.changed_at;
      }
    }
  }

  // Token/cost usage (filled in by the viewer at run end). Optional —
  // older runs (or runs that crashed) will have no row.
  const usage = getRunUsage(ts);
  if (usage) manifest.usage = usage;

  // Paused sentinel — set by pauseRun(), cleared by resumeRun(). Surfaces
  // the resume affordance on the run page across reloads.
  const pausedRaw = await safeRead(path.join(DIGEST, ts, 'paused.json'));
  if (pausedRaw) {
    try { manifest.paused = JSON.parse(pausedRaw); } catch {}
  }

  // Per-gem notepad indicator — sticky across runs/buckets, so the dot
  // shows wherever a noted gem appears.
  await decorateGemsWithNotepadFlag(manifest.gems);

  return manifest;
}

async function getGem(ts, id) {
  const dir = path.join(DIGEST, ts, 'gems', id);
  const metaRaw = await safeRead(path.join(dir, 'meta.json'));
  if (!metaRaw) return null;
  const meta = JSON.parse(metaRaw);
  const sourceKey = deriveSourceKey(meta);
  let status = null;
  if (sourceKey) {
    // Per-run scope — only this run's status, not a sibling run's curation.
    const rows = dbQuery(
      `SELECT gs.status, gs.changed_at, gs.note
       FROM gems g JOIN gem_status gs ON g.id = gs.gem_id
       WHERE g.source_key = ${sq(sourceKey)} AND gs.run_id = ${sq(ts)};`
    );
    if (rows.length) status = rows[0];
  }
  // Per-gem notepad — same body across whichever run/bucket surfaces it.
  const notepad = await getNotepad(sourceKey);
  return {
    meta,
    content: (await safeRead(path.join(dir, 'content.md'))) || '',
    notes: (await safeRead(path.join(dir, 'notes.md'))) || '',
    source_key: sourceKey,
    run_ts: ts,
    status,
    notepad,
  };
}

// ─── DB helpers (sqlite3 CLI via stdin; no shell-escape footgun) ───

const sq = (v) => v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`;

function dbQuery(sql) {
  try {
    const out = execSync(`sqlite3 -json "${DB_PATH}"`, {
      input: sql,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return out.trim() ? JSON.parse(out) : [];
  } catch (e) {
    console.error('dbQuery error:', e.message, 'sql:', sql.slice(0, 200));
    return [];
  }
}

function dbExec(sql) {
  try {
    execSync(`sqlite3 "${DB_PATH}"`, {
      input: sql,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return true;
  } catch (e) {
    console.error('dbExec error:', e.message, 'sql:', sql.slice(0, 200));
    throw e;
  }
}

function getRunBackendMap() {
  const rows = dbQuery(`SELECT id, COALESCE(backend, 'claude') AS backend FROM runs;`);
  return Object.fromEntries(rows.map((r) => [r.id, r.backend || 'claude']));
}

function getRunBackend(runId) {
  const row = dbQuery(
    `SELECT COALESCE(backend, 'claude') AS backend FROM runs WHERE id = ${sq(runId)};`
  )[0];
  return row?.backend || null;
}

function getRunNicknameMap() {
  // Nickname is the synthesizer's evocative short-tag for a completed run.
  // Returned alongside backend so the UI can render dropdown rows as
  // memorable names instead of raw timestamps. NULL for runs without one.
  const rows = dbQuery(`SELECT id, nickname FROM runs WHERE nickname IS NOT NULL;`);
  return Object.fromEntries(rows.map((r) => [r.id, r.nickname]));
}

function getRunTopicMap() {
  // The user-typed prompt that drove each hunt. Used to surface a
  // collapsible topic row at the top of the gem list. The default
  // 'skills-hunt' sentinel and NULL both mean "no real prompt"; the UI
  // hides the row in those cases, so they're filtered out here.
  const rows = dbQuery(
    `SELECT id, topic FROM runs WHERE topic IS NOT NULL AND topic != 'skills-hunt';`
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.topic]));
}

// Parse the topic out of a run.log header. Header format (set by
// persistRunLogs):
//   # Repo Hunter run log — <ts>
//   # config: backend=<b> topic=<t> depth=<d> preset=<p>
//   # captured: <iso>
//   # ------------------------------------------------------------
// The topic value can contain newlines (multi-line prompts), which
// breaks the one-line `key=value` shape — the trailing ` depth=<d>
// preset=<p>` ends up appended to the topic's last line. So the parser
// scans from `topic=` until it hits `# captured:` (the next header
// directive), then strips a trailing ` depth=… preset=…` if present.
// Returns null if no topic could be extracted.
function parseTopicFromRunLog(content) {
  if (!content) return null;
  const configIdx = content.indexOf('# config:');
  if (configIdx === -1) return null;
  const topicMarker = 'topic=';
  const topicIdx = content.indexOf(topicMarker, configIdx);
  if (topicIdx === -1) return null;
  const start = topicIdx + topicMarker.length;
  // End at the next directive line (`\n# captured:` or `\n# ----`),
  // whichever comes first.
  const endCaptured = content.indexOf('\n# captured:', start);
  const endRule     = content.indexOf('\n# ---',      start);
  const candidates  = [endCaptured, endRule].filter((n) => n !== -1);
  const end         = candidates.length ? Math.min(...candidates) : content.length;
  let topic = content.slice(start, end).trim();
  // Strip trailing ` depth=<d> preset=<p>` if present (one-line case
  // and trailing-tail-of-multi-line case both look the same).
  topic = topic.replace(/\s*depth=\S+\s+preset=\S+\s*$/, '').trim();
  if (!topic || topic === '?') return null;
  return topic;
}

// Backfill `runs.topic` from run.log for any run whose row has NULL
// topic but whose folder still has a parseable run.log. One pass at
// startup; subsequent reads hit the DB only. Idempotent.
async function backfillRunTopics() {
  let nullRows;
  try {
    nullRows = dbQuery(`SELECT id FROM runs WHERE topic IS NULL;`);
  } catch {
    return;
  }
  for (const { id } of nullRows) {
    const log = await safeRead(path.join(DIGEST, id, 'run.log'));
    if (!log) continue;
    const topic = parseTopicFromRunLog(log);
    if (!topic) continue;
    try {
      dbExec(`UPDATE runs SET topic = ${sq(topic)} WHERE id = ${sq(id)};`);
    } catch (e) {
      console.error(`backfillRunTopics: ${id} failed:`, e.message);
    }
  }
}

// ─── bucket queries ────────────────────────────────────────────────

async function getBucketGems(bucket, runId) {
  if (!['shortlist', 'approved', 'rejected'].includes(bucket)) return [];
  if (!runId) return [];

  const rows = dbQuery(`
    SELECT g.id, g.source_key, g.title, g.url, g.tier, g.flavor,
           g.ecosystem, g.language, g.domain, g.best_confidence, g.best_run,
           gs.status, gs.run_id, gs.changed_at AS status_changed_at, gs.note AS status_note
    FROM gems g
    JOIN gem_status gs ON g.id = gs.gem_id
    WHERE gs.status = ${sq(bucket)} AND gs.run_id = ${sq(runId)}
    ORDER BY gs.changed_at DESC;
  `);
  if (!rows.length) return rows;

  // The bucket is per-run, so all rows belong to the same manifest. Read
  // it once, then attach per-row {run_ts, gem_id_in_run, rank, verdict,
  // summary, confidence} for the UI's detail link + card content.
  const manifestRaw = await safeRead(path.join(DIGEST, runId, 'manifest.json'));
  if (!manifestRaw) return rows;
  let manifest;
  try { manifest = JSON.parse(manifestRaw); } catch { return rows; }

  const byUrl = Object.fromEntries(
    (manifest.gems || []).map((g) => [g.url, g])
  );
  for (const row of rows) {
    const inManifest = byUrl[row.url];
    if (!inManifest) continue;
    row.run_ts = runId;
    row.gem_id_in_run = inManifest.id;
    row.rank = inManifest.rank;
    row.verdict = inManifest.verdict;
    const metaRaw = await safeRead(
      path.join(DIGEST, runId, 'gems', inManifest.id, 'meta.json')
    );
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw);
        row.summary = meta.summary;
        row.confidence = meta.confidence;
      } catch {}
    }
  }
  await decorateGemsWithNotepadFlag(rows);
  return rows;
}

async function getApprovedGemsCrossRun() {
  // Cross-run aggregation of every gem in the 'approved' bucket across ALL
  // runs. Used by the ideas mode to surface what's been committed-to-keep
  // regardless of which hunt found it. A gem approved in two different runs
  // returns once (most recent approval wins) so the user doesn't see dupes.
  const rows = dbQuery(`
    SELECT g.id, g.source_key, g.title, g.url, g.tier, g.flavor,
           g.ecosystem, g.language, g.domain, g.best_confidence,
           gs.run_id, gs.changed_at AS status_changed_at, gs.note AS status_note,
           'approved' AS status
    FROM gems g
    JOIN gem_status gs ON g.id = gs.gem_id
    JOIN (
      SELECT gem_id, MAX(changed_at) AS max_at
      FROM gem_status
      WHERE status = 'approved'
      GROUP BY gem_id
    ) latest ON latest.gem_id = gs.gem_id AND latest.max_at = gs.changed_at
    WHERE gs.status = 'approved'
    ORDER BY gs.changed_at DESC;
  `);
  if (!rows.length) return rows;

  // Each row's run_id may point at a different manifest. Cache reads.
  const manifestCache = {};
  async function loadManifest(runId) {
    if (manifestCache[runId] !== undefined) return manifestCache[runId];
    const raw = await safeRead(path.join(DIGEST, runId, 'manifest.json'));
    let m = null;
    if (raw) try { m = JSON.parse(raw); } catch {}
    manifestCache[runId] = m;
    return m;
  }

  for (const row of rows) {
    const manifest = await loadManifest(row.run_id);
    if (!manifest) continue;
    const inManifest = (manifest.gems || []).find((g) => g.url === row.url);
    if (!inManifest) continue;
    row.run_ts = row.run_id;
    row.gem_id_in_run = inManifest.id;
    row.rank = inManifest.rank;
    row.verdict = inManifest.verdict;
    const metaRaw = await safeRead(
      path.join(DIGEST, row.run_id, 'gems', inManifest.id, 'meta.json')
    );
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw);
        row.summary = meta.summary;
        row.confidence = meta.confidence;
      } catch {}
    }
  }
  await decorateGemsWithNotepadFlag(rows);
  return rows;
}

async function getReviewGemsCrossRun() {
  // Cross-run review inbox. One row per source_key, enriched with the latest
  // bucket assignment (if any) plus a manifest-backed deep link to the best
  // available run detail. This is a review queue, not a new bucket: untriaged
  // means "no gem_status row exists for this gem anywhere."
  const rows = dbQuery(`
    SELECT g.id, g.source_key, g.title, g.url, g.tier, g.flavor,
           g.ecosystem, g.language, g.domain, g.best_confidence, g.best_run,
           g.first_seen, g.last_seen, g.seen_count,
           latest.status, latest.run_id AS status_run_id,
           latest.changed_at AS status_changed_at, latest.note AS status_note,
           COALESCE(status_counts.status_count, 0) AS status_count
    FROM gems g
    LEFT JOIN gem_status latest ON latest.rowid = (
      SELECT gs2.rowid
      FROM gem_status gs2
      WHERE gs2.gem_id = g.id
      ORDER BY gs2.changed_at DESC, gs2.rowid DESC
      LIMIT 1
    )
    LEFT JOIN (
      SELECT gem_id, COUNT(*) AS status_count
      FROM gem_status
      GROUP BY gem_id
    ) status_counts ON status_counts.gem_id = g.id
    ORDER BY
      CASE
        WHEN latest.status IS NULL THEN 0
        WHEN latest.status = 'shortlist' THEN 1
        WHEN latest.status = 'approved' THEN 2
        WHEN latest.status = 'rejected' THEN 3
        ELSE 4
      END,
      COALESCE(latest.changed_at, g.last_seen) DESC;
  `);
  if (!rows.length) return rows;

  const manifestCache = {};
  async function loadManifest(runId) {
    if (!runId) return null;
    if (manifestCache[runId] !== undefined) return manifestCache[runId];
    const raw = await safeRead(path.join(DIGEST, runId, 'manifest.json'));
    let m = null;
    if (raw) try { m = JSON.parse(raw); } catch {}
    manifestCache[runId] = m;
    return m;
  }

  for (const row of rows) {
    row.review_status = row.status || 'untriaged';
    const candidateRuns = [
      row.best_run,
      row.status_run_id,
      row.last_seen,
      row.first_seen,
    ].filter(Boolean);
    for (const runId of [...new Set(candidateRuns)]) {
      const manifest = await loadManifest(runId);
      const inManifest = (manifest?.gems || []).find((g) =>
        g.source_key === row.source_key || g.url === row.url
      );
      if (!inManifest) continue;

      row.run_ts = runId;
      row.gem_id_in_run = inManifest.id;
      row.rank = inManifest.rank;
      row.verdict = inManifest.verdict;

      const metaRaw = await safeRead(
        path.join(DIGEST, runId, 'gems', inManifest.id, 'meta.json')
      );
      if (metaRaw) {
        try {
          const meta = JSON.parse(metaRaw);
          row.summary = meta.summary;
          row.confidence = meta.confidence;
          row.tier ||= meta.tier;
          row.flavor ||= meta.flavor;
          row.ecosystem ||= meta.ecosystem;
          row.language ||= meta.language;
          row.domain ||= meta.domain;
        } catch {}
      }
      break;
    }
  }
  await decorateGemsWithNotepadFlag(rows);
  return rows;
}

function setGemStatus(sourceKey, runTs, status, note) {
  if (!runTs) throw new Error('run_ts required (per-run buckets)');

  // status === null/undefined/empty → remove from this run's bucket only.
  if (!status) {
    dbExec(
      `DELETE FROM gem_status
       WHERE run_id = ${sq(runTs)}
         AND gem_id = (SELECT id FROM gems WHERE source_key = ${sq(sourceKey)});`
    );
    invalidateScoutApprovalCache();
    return { source_key: sourceKey, run_ts: runTs, status: null };
  }
  if (!['shortlist', 'approved', 'rejected'].includes(status)) {
    throw new Error(`invalid status: ${status} (must be 'shortlist' | 'approved' | 'rejected' | null)`);
  }
  // verify the gem exists
  const row = dbQuery(`SELECT id FROM gems WHERE source_key = ${sq(sourceKey)};`)[0];
  if (!row) throw new Error(`gem not found: ${sourceKey}`);
  // verify the run exists (FK would catch this anyway, but a clear error
  // beats SQLite's generic "FOREIGN KEY constraint failed").
  const runRow = dbQuery(`SELECT id FROM runs WHERE id = ${sq(runTs)};`)[0];
  if (!runRow) throw new Error(`run not found: ${runTs}`);

  const now = new Date().toISOString();
  dbExec(`
    INSERT INTO gem_status (gem_id, run_id, status, changed_at, note)
    VALUES (${row.id}, ${sq(runTs)}, ${sq(status)}, ${sq(now)}, ${sq(note || null)})
    ON CONFLICT(gem_id, run_id) DO UPDATE SET
      status = excluded.status,
      changed_at = excluded.changed_at,
      note = excluded.note;
  `);
  invalidateScoutApprovalCache();
  return { source_key: sourceKey, run_ts: runTs, status, changed_at: now };
}

// ─── per-gem notepads ──────────────────────────────────────────────
//
// One markdown file per gem at digest/notepads/<gems.id>.md. The id is the
// stable autoincrement primary key from the gems table — a gem keeps the
// same id across runs and across bucket transitions, so the notepad
// follows it everywhere it surfaces in the viewer.
//
// Storage as plain markdown (not HTML) so the consultant skill can read
// and reason over notes without parsing — same shape as digest/ideas/.
// Empty bodies delete the file rather than leaving a zero-byte trail.

function gemIdForSourceKey(sourceKey) {
  if (!sourceKey) return null;
  const row = dbQuery(`SELECT id FROM gems WHERE source_key = ${sq(sourceKey)};`)[0];
  return row?.id ?? null;
}

function notepadPathForId(gemId) {
  return path.join(NOTEPADS_DIR, `${gemId}.md`);
}

function countWords(text) {
  if (!text) return 0;
  // Strip common markdown noise so the count reflects content, not syntax.
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>~\-\[\]\(\)]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
}

async function getNotepad(sourceKey) {
  const gemId = gemIdForSourceKey(sourceKey);
  if (!gemId) {
    return { source_key: sourceKey, gem_id: null, body: '', updated_at: null, words: 0 };
  }
  const filePath = notepadPathForId(gemId);
  const body = (await safeRead(filePath)) || '';
  const stat = body ? await fs.stat(filePath).catch(() => null) : null;
  return {
    source_key: sourceKey,
    gem_id: gemId,
    body,
    updated_at: stat ? stat.mtime.toISOString() : null,
    words: countWords(body),
  };
}

async function putNotepad(sourceKey, body) {
  const gemId = gemIdForSourceKey(sourceKey);
  if (!gemId) throw new Error(`gem not found: ${sourceKey}`);
  const filePath = notepadPathForId(gemId);
  // Empty body → delete the file. Keeps the notepads tree representative
  // of "gems that actually have a note", which the listExistingNotepadIds
  // scan relies on for the has_notepad indicator dots.
  const trimmed = (body || '').trim();
  if (!trimmed) {
    try { await fs.unlink(filePath); } catch {}
    return { ok: true, source_key: sourceKey, gem_id: gemId, updated_at: null, words: 0 };
  }
  await fs.mkdir(NOTEPADS_DIR, { recursive: true });
  await fs.writeFile(filePath, body);
  const stat = await fs.stat(filePath);
  return {
    ok: true,
    source_key: sourceKey,
    gem_id: gemId,
    updated_at: stat.mtime.toISOString(),
    words: countWords(body),
  };
}

// Cheap directory scan returning the set of gem ids that have a notepad.
// Used to decorate gem-list responses with `has_notepad: true` so cards
// can show a dot. Reads the dir on every relevant request — fine at
// repo-hunter scale (notepads count tracks the user's curation, not gem
// volume).
async function listExistingNotepadIds() {
  try {
    const files = await fs.readdir(NOTEPADS_DIR);
    return new Set(
      files
        .filter((f) => f.endsWith('.md'))
        .map((f) => parseInt(f.slice(0, -3), 10))
        .filter(Number.isFinite),
    );
  } catch {
    return new Set();
  }
}

async function decorateGemsWithNotepadFlag(gems) {
  const sourceKeys = (gems || []).map((g) => g.source_key).filter(Boolean);
  if (!sourceKeys.length) return;
  const notepadIds = await listExistingNotepadIds();
  if (!notepadIds.size) return;
  const inList = sourceKeys.map(sq).join(',');
  const idRows = dbQuery(
    `SELECT id, source_key FROM gems WHERE source_key IN (${inList});`,
  );
  const idByKey = Object.fromEntries(idRows.map((r) => [r.source_key, r.id]));
  for (const gem of gems) {
    const gemId = gem.source_key && idByKey[gem.source_key];
    if (gemId && notepadIds.has(gemId)) gem.has_notepad = true;
  }
}

// ─── curated topic prompts (slash-command picker) ─────────────────
//
// Lives at state/topic-prompts.json so the file is grep-able and
// version-controllable, and so any skill (the repo-hunter skill, the
// consultant, future ones) can append to it directly without going
// through the HTTP API. Schema is stable and intentionally tiny:
//
//   { "version": 1, "prompts": [ { id, label, prompt, created_at, source } ] }
//
// `label` falls back to the prompt's first line if not provided, so
// skills writing in bulk only need to set `prompt`.

async function readPromptsFile() {
  const raw = await safeRead(PROMPTS_PATH);
  if (!raw) return { version: 1, prompts: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.prompts)) return { version: 1, prompts: [] };
    return parsed;
  } catch {
    // Don't crash the API on a hand-edit gone wrong — fall back to empty
    // and let the user (or skill) re-seed.
    console.error(`warning: ${PROMPTS_PATH} is not valid JSON; ignoring`);
    return { version: 1, prompts: [] };
  }
}

async function writePromptsFile(data) {
  await fs.mkdir(path.dirname(PROMPTS_PATH), { recursive: true });
  await fs.writeFile(PROMPTS_PATH, JSON.stringify(data, null, 2) + '\n');
}

function deriveLabel(prompt) {
  // First non-empty line, capped, with whitespace squashed. Skills don't
  // need to think about labels — first line is usually the gist anyway.
  const line = String(prompt || '').split('\n').find((l) => l.trim()) || '';
  return line.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function newPromptId() {
  return 'p_' + Math.random().toString(36).slice(2, 9);
}

async function listPrompts() {
  return await readPromptsFile();
}

async function createPrompt({ label, prompt, source }) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('prompt required (non-empty string)');
  const data = await readPromptsFile();
  const now = new Date().toISOString();

  // Dedupe by exact body match — if the user (or a skill) tries to save
  // a prompt that's already there, treat it as a "recently used" bump:
  // refresh updated_at and move the entry to the top of the file. This
  // makes the picker self-organize: the prompts you actually run keep
  // floating up, the ones you don't sink. Skip the bump for skill-
  // authored saves of an existing entry — we don't want a skill to
  // rearrange the user's recency order behind their back.
  const existingIdx = data.prompts.findIndex((p) => p.prompt.trim() === text);
  if (existingIdx !== -1) {
    const [existing] = data.prompts.splice(existingIdx, 1);
    if (source !== 'skill') {
      existing.updated_at = now;
      data.prompts.unshift(existing);
    } else {
      // Skill re-save: leave it in place at its old position.
      data.prompts.splice(existingIdx, 0, existing);
    }
    await writePromptsFile(data);
    return existing;
  }

  const entry = {
    id: newPromptId(),
    label: (label && String(label).trim()) || deriveLabel(text),
    prompt: text,
    created_at: now,
    updated_at: now,
    source: source === 'skill' ? 'skill' : 'user',
  };
  data.prompts.unshift(entry);
  await writePromptsFile(data);
  return entry;
}

async function deletePrompt(id) {
  const data = await readPromptsFile();
  const before = data.prompts.length;
  data.prompts = data.prompts.filter((p) => p.id !== id);
  if (data.prompts.length === before) return false;
  await writePromptsFile(data);
  return true;
}

// ─── settings → orchestrator prompts (Claude / Codex hunt templates) ──
//
// Two operations: load the live template, and save a new version. Save also
// captures a snapshot of the *previous* version on first edit, so Reset has
// something to roll back to. Reset prefers the snapshot, falls back to git
// HEAD. The git fallback is read with `git show` so we don't need to shell
// out to a working-copy checkout that could clobber unrelated edits.

function snapshotPathFor(backend) {
  const file = ORCHESTRATOR_PROMPT_FILES[backend];
  if (!file) return null;
  return path.join(PROMPT_SNAPSHOTS_DIR, path.basename(file.abs));
}

async function fileExists(p) {
  return !!(await fs.stat(p).catch(() => null));
}

function gitShowHead(relPath) {
  // Returns the file contents at HEAD, or null if the file isn't tracked or
  // git is unavailable. Untracked files (like hunt.codex.md today) just give
  // us null and the caller falls through.
  try {
    return execSync(`git show HEAD:"${relPath}"`, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    return null;
  }
}

async function getOrchestratorPrompt(backend) {
  const file = ORCHESTRATOR_PROMPT_FILES[backend];
  if (!file) throw new Error(`unknown backend: ${backend}`);
  const content = await safeRead(file.abs);
  if (content == null) throw new Error(`prompt file missing: ${file.rel}`);
  const snapPath = snapshotPathFor(backend);
  const [hasSnapshot, gitContent] = await Promise.all([
    fileExists(snapPath),
    Promise.resolve(gitShowHead(file.rel)),
  ]);
  return {
    backend,
    path: file.rel,
    content,
    has_snapshot: hasSnapshot,
    has_git: gitContent != null,
  };
}

async function saveOrchestratorPrompt(backend, content) {
  const file = ORCHESTRATOR_PROMPT_FILES[backend];
  if (!file) throw new Error(`unknown backend: ${backend}`);
  if (typeof content !== 'string') throw new Error('content must be a string');

  // First save snapshots the *current* on-disk version so Reset has a target.
  // We deliberately don't refresh the snapshot on subsequent saves — the
  // semantics are "Reset returns me to where I was before I started editing,"
  // not "before my last save."
  const snapPath = snapshotPathFor(backend);
  if (!(await fileExists(snapPath))) {
    const existing = await safeRead(file.abs);
    if (existing != null) {
      await fs.mkdir(PROMPT_SNAPSHOTS_DIR, { recursive: true });
      await fs.writeFile(snapPath, existing);
    }
  }

  await fs.writeFile(file.abs, content);
  return await getOrchestratorPrompt(backend);
}

async function resetOrchestratorPrompt(backend) {
  const file = ORCHESTRATOR_PROMPT_FILES[backend];
  if (!file) throw new Error(`unknown backend: ${backend}`);

  const snapPath = snapshotPathFor(backend);
  let restored = await safeRead(snapPath);
  let from = 'snapshot';
  if (restored == null) {
    restored = gitShowHead(file.rel);
    from = 'git';
  }
  if (restored == null) {
    const err = new Error('no snapshot or git version available to reset to');
    err.code = 'NO_RESET_SOURCE';
    throw err;
  }

  await fs.writeFile(file.abs, restored);
  // Clear the snapshot so a future first-save can capture a fresh "before"
  // version. Without this, the user would be stuck reverting forever to the
  // same snapshot taken on their very first edit.
  if (from === 'snapshot') {
    await fs.unlink(snapPath).catch(() => {});
  }
  return { ...(await getOrchestratorPrompt(backend)), reset_from: from };
}

async function deleteRun(ts) {
  // Removes a run's folder + all run-scoped DB rows (run_usage, gem_status,
  // runs). The gems table is intentionally NOT touched — gems are cross-run
  // memory; deleting a run shouldn't forget gems first found in it (they
  // may resurface in future runs and benefit from dedup history).
  if (!ts) throw new Error('run timestamp required');

  // Refuse to delete a run that is currently in progress for any backend —
  // it'd race with that orchestrator.
  for (const r of activeRuns.values()) {
    if (r.runId === ts) {
      throw new Error('cannot delete a run that is currently in progress');
    }
  }

  const dir = path.join(DIGEST, ts);
  const stat = await fs.stat(dir).catch(() => null);
  const dbRow = dbQuery(`SELECT id FROM runs WHERE id = ${sq(ts)};`)[0];
  if (!stat && !dbRow) throw new Error(`run not found: ${ts}`);

  // DB cleanup first (transactional). FK pragma resets per call so we
  // explicitly cascade the same way setGemStatus does.
  dbExec(`
    BEGIN;
    DELETE FROM run_usage WHERE run_id = ${sq(ts)};
    DELETE FROM gem_status WHERE run_id = ${sq(ts)};
    DELETE FROM runs WHERE id = ${sq(ts)};
    COMMIT;
  `);

  if (stat) {
    await fs.rm(dir, { recursive: true, force: true });
  }

  return { deleted: true, ts };
}

// ─── ideas (curated insights from gems / free-form) ────────────────
//
// Body content lives at digest/ideas/<id>.md and the ideas table holds the
// index. body_path is stored relative to ROOT so the project directory is
// portable. Like setGemStatus, this code does NOT rely on FK ON DELETE
// CASCADE — every dbExec call is a fresh sqlite3 connection where the
// foreign_keys pragma defaults to off, so cascades are done manually.

function ideaBodyAbs(relPath) {
  return relPath ? path.join(ROOT, relPath) : null;
}

function ideaBodyRel(id) {
  return path.posix.join('digest', 'ideas', `${id}.md`);
}

function fetchIdeaTags(ideaIds) {
  if (!ideaIds.length) return {};
  const inList = ideaIds.map((n) => parseInt(n, 10)).filter(Number.isFinite).join(',');
  if (!inList) return {};
  const rows = dbQuery(
    `SELECT idea_id, kind, value FROM idea_tags
     WHERE idea_id IN (${inList}) ORDER BY kind, value;`
  );
  const byId = {};
  for (const r of rows) {
    (byId[r.idea_id] ??= []).push({ kind: r.kind, value: r.value });
  }
  return byId;
}

function validateIdeaFields(data, { partial = false } = {}) {
  const { title, mode, status, source_gem, tags } = data;
  if (!partial || title !== undefined) {
    if (typeof title !== 'string' || !title.trim()) {
      throw new Error('title required (non-empty string)');
    }
  }
  if (mode !== undefined && mode !== null && !VALID_IDEA_MODES.has(mode)) {
    throw new Error(`invalid mode: must be one of ${[...VALID_IDEA_MODES].join(', ')}`);
  }
  if (status !== undefined && status !== null && !VALID_IDEA_STATUSES.has(status)) {
    throw new Error(`invalid status: must be one of ${[...VALID_IDEA_STATUSES].join(', ')}`);
  }
  if (source_gem !== undefined && source_gem !== null) {
    const id = parseInt(source_gem, 10);
    if (!Number.isFinite(id)) throw new Error('source_gem must be an integer gem id');
    const row = dbQuery(`SELECT id FROM gems WHERE id = ${id};`)[0];
    if (!row) throw new Error(`source_gem not found: ${source_gem}`);
  }
  if (tags !== undefined && tags !== null) {
    if (!Array.isArray(tags)) throw new Error('tags must be an array');
    for (const t of tags) {
      if (!t || !VALID_TAG_KINDS.has(t.kind)) {
        throw new Error(`invalid tag kind: ${t?.kind} (must be 'project' or 'skill')`);
      }
      if (typeof t.value !== 'string' || !t.value.trim()) {
        throw new Error('tag value required (non-empty string)');
      }
    }
  }
}

function writeIdeaTags(ideaId, tags) {
  // Replace-all semantics — atomic via BEGIN/COMMIT.
  const stmts = [`DELETE FROM idea_tags WHERE idea_id = ${ideaId};`];
  for (const t of tags || []) {
    stmts.push(
      `INSERT INTO idea_tags (idea_id, kind, value)
       VALUES (${ideaId}, ${sq(t.kind)}, ${sq(t.value.trim())});`
    );
  }
  dbExec(`BEGIN;\n${stmts.join('\n')}\nCOMMIT;`);
}

async function listIdeas(filters = {}) {
  const where = [];
  if (filters.status && VALID_IDEA_STATUSES.has(filters.status)) {
    where.push(`i.status = ${sq(filters.status)}`);
  }
  if (filters.mode && VALID_IDEA_MODES.has(filters.mode)) {
    where.push(`i.mode = ${sq(filters.mode)}`);
  }
  if (filters.source_gem) {
    const id = parseInt(filters.source_gem, 10);
    if (Number.isFinite(id)) where.push(`i.source_gem = ${id}`);
  }
  if (filters.project) {
    where.push(
      `i.id IN (SELECT idea_id FROM idea_tags WHERE kind='project' AND value = ${sq(filters.project)})`
    );
  }
  if (filters.skill) {
    where.push(
      `i.id IN (SELECT idea_id FROM idea_tags WHERE kind='skill' AND value = ${sq(filters.skill)})`
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const ideas = dbQuery(`
    SELECT i.id, i.title, i.essence, i.source_gem, i.mode, i.status,
           i.body_path, i.created_at, i.updated_at,
           g.title AS source_gem_title, g.url AS source_gem_url
    FROM ideas i
    LEFT JOIN gems g ON g.id = i.source_gem
    ${whereSql}
    ORDER BY i.updated_at DESC;
  `);
  const tagsById = fetchIdeaTags(ideas.map((i) => i.id));
  for (const idea of ideas) idea.tags = tagsById[idea.id] || [];
  return ideas;
}

async function getIdea(id) {
  const rows = dbQuery(`
    SELECT i.id, i.title, i.essence, i.source_gem, i.mode, i.status,
           i.body_path, i.created_at, i.updated_at,
           g.title AS source_gem_title, g.url AS source_gem_url
    FROM ideas i
    LEFT JOIN gems g ON g.id = i.source_gem
    WHERE i.id = ${id};
  `);
  const idea = rows[0];
  if (!idea) return null;
  idea.tags = fetchIdeaTags([idea.id])[idea.id] || [];
  idea.body = idea.body_path ? ((await safeRead(ideaBodyAbs(idea.body_path))) || '') : '';
  return idea;
}

async function createIdea(data) {
  validateIdeaFields(data);
  const now = new Date().toISOString();
  const rows = dbQuery(`
    INSERT INTO ideas (title, essence, source_gem, mode, status, body_path, created_at, updated_at)
    VALUES (
      ${sq(data.title.trim())},
      ${data.essence == null ? 'NULL' : sq(data.essence)},
      ${data.source_gem == null ? 'NULL' : parseInt(data.source_gem, 10)},
      ${data.mode == null ? 'NULL' : sq(data.mode)},
      ${sq(data.status || 'incubating')},
      NULL,
      ${sq(now)},
      ${sq(now)}
    );
    SELECT last_insert_rowid() AS id;
  `);
  const id = rows[0]?.id;
  if (!id) throw new Error('failed to insert idea');

  if (data.body !== undefined && data.body !== null) {
    await fs.mkdir(IDEAS_DIR, { recursive: true });
    const rel = ideaBodyRel(id);
    await fs.writeFile(path.join(ROOT, rel), String(data.body));
    dbExec(`UPDATE ideas SET body_path = ${sq(rel)} WHERE id = ${id};`);
  }

  if (Array.isArray(data.tags) && data.tags.length) {
    writeIdeaTags(id, data.tags);
  }

  return await getIdea(id);
}

async function updateIdea(id, data) {
  const existing = dbQuery(`SELECT id, body_path FROM ideas WHERE id = ${id};`)[0];
  if (!existing) return null;

  validateIdeaFields(data, { partial: true });

  const updates = [];
  if (data.title !== undefined)      updates.push(`title = ${sq(data.title.trim())}`);
  if (data.essence !== undefined)    updates.push(`essence = ${data.essence == null ? 'NULL' : sq(data.essence)}`);
  if (data.source_gem !== undefined) updates.push(`source_gem = ${data.source_gem == null ? 'NULL' : parseInt(data.source_gem, 10)}`);
  if (data.mode !== undefined)       updates.push(`mode = ${data.mode == null ? 'NULL' : sq(data.mode)}`);
  if (data.status !== undefined)     updates.push(`status = ${sq(data.status)}`);

  if (data.body !== undefined) {
    await fs.mkdir(IDEAS_DIR, { recursive: true });
    const rel = existing.body_path || ideaBodyRel(id);
    await fs.writeFile(path.join(ROOT, rel), String(data.body));
    if (!existing.body_path) updates.push(`body_path = ${sq(rel)}`);
  }

  if (updates.length) {
    updates.push(`updated_at = ${sq(new Date().toISOString())}`);
    dbExec(`UPDATE ideas SET ${updates.join(', ')} WHERE id = ${id};`);
  }

  if (data.tags !== undefined) {
    writeIdeaTags(id, data.tags || []);
  }

  return await getIdea(id);
}

async function deleteIdea(id) {
  const existing = dbQuery(`SELECT body_path FROM ideas WHERE id = ${id};`)[0];
  if (!existing) return false;
  // Manual cascade — see header comment about FK pragma.
  dbExec(`
    BEGIN;
    DELETE FROM idea_tags WHERE idea_id = ${id};
    DELETE FROM ideas WHERE id = ${id};
    COMMIT;
  `);
  if (existing.body_path) {
    try { await fs.unlink(path.join(ROOT, existing.body_path)); } catch {}
  }
  return true;
}

// ─── run launcher ──────────────────────────────────────────────────
//
// Concurrency model: at most ONE run per backend, never two of the same.
// activeRuns is a Map<backend, runState>. A backend's slot is occupied
// from spawn until the child process exits (or errors out). This is what
// lets a Claude hunt and a Codex hunt run side-by-side — they share GitHub
// rate budgets but not provider rate budgets, and the rate-limit math
// (wave-1 sequential, wave-2 walkers parallel-but-bounded) leaves plenty
// of headroom for two concurrent hunts. See SKILL.md "Anti-patterns" — the
// rule is "don't run two of the same backend at once," not "no concurrency
// ever."
//
// Every SSE event the server broadcasts now carries a `backend` field so
// the UI can route log lines to the right per-backend log panel.

const activeRuns = new Map();
const sseClients = new Set();

// ─── structured event vocabulary ─────────────────────────────────────
//
// Every observable thing the orchestrator does is one of these types. The
// frontend renders against `type`; nothing pattern-matches log strings
// anymore. Thirteen types cover the swarm's full surface; we resist adding
// a fourteenth without good reason — small vocabulary keeps downstream
// rendering simple. The thirteenth (CANDIDATE) was added in Session 3 so
// findings can render as their own first-class moments rather than buried
// in a tool_result line.
//
// Shape: { type, ts, payload } broadcast as { backend, event } over SSE.
// Event-specific fields live on payload (tool, text, agent_id, agent_name,
// phase, severity, etc) so the wrapper schema stays stable.

const EV = Object.freeze({
  LAUNCH:       'launch',         // server: run started
  INIT:         'init',           // orchestrator session/thread came up
  PHASE:        'phase',          // server: state.json phase transition
  AGENT_SPAWN:  'agent_spawn',    // subagent dispatched (Task / spawn_agent)
  AGENT_RETURN: 'agent_return',   // subagent returned (tool_result / wait)
  TOOL_CALL:    'tool_call',      // bash, read, write, edit, glob, grep, exec
  TOOL_RESULT:  'tool_result',    // matching result for a non-Task tool_call
  PROSE:        'prose',          // agent text/reasoning blocks ("> ...")
  NOTICE:       'notice',         // server: paused/resumed/cancelled/timeout
  ERROR:        'error',          // stderr, spawn failures
  RESULT:       'result',         // final usage/cost block
  EXIT:         'exit',           // child process exited
  CANDIDATE:    'candidate',      // a scout landed a candidate (Session 3)
});
const VALID_EVENT_TYPES = new Set(Object.values(EV));

// ─── scout naming (Session 3 feature 5) ──────────────────────────────
//
// Scouts get short, memorable names per run. The pool lives in
// state/scout-names.json (ordinary Danish-first names); the per-run assignment
// gets persisted to digest/runs/<TS>/scouts.json so historical mode and
// gem records can resolve names afterwards. Two reserved labels never
// come from the pool: "The Orchestrator" (the top-level driver — implicit,
// the voice the panel hears in PROSE events) and "The Editor" (the
// finalizer / synthesizer subagent). Detecting "The Editor" is a static
// heuristic against the spawn description — orchestrator prompts label
// these subagents with words like "synth", "evaluat", "editor", "final".

const EDITOR_HINT_RE = /\b(synth|evaluat|finaliz|editor|final\s*pass)\b/i;
const ORCHESTRATOR_LABEL = 'The Orchestrator';
const EDITOR_LABEL       = 'The Editor';
let SCOUT_NAME_POOL = null;
async function loadScoutNamePool() {
  if (SCOUT_NAME_POOL) return SCOUT_NAME_POOL;
  try {
    const raw = await fs.readFile(SCOUT_NAMES_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed?.names) ? parsed.names : [];
    SCOUT_NAME_POOL = [...new Set(arr.filter((n) => typeof n === 'string' && n.length))];
  } catch {
    SCOUT_NAME_POOL = [];
  }
  return SCOUT_NAME_POOL;
}

// Pick a name for this spawn. Reuses the run's name table when the
// agent_id has been seen before (Codex's two-phase spawn fires the same
// label twice, once pending and once with a real receiver id), and
// otherwise draws an unused name from the pool. Falls back to a short
// hex when the pool is exhausted (large pool + a single run = won't
// happen in practice, but the fallback keeps the rest of the system
// from depending on the pool's size).
//
// Two parallel indexes are maintained:
//   run.scoutNames    — Map<agent_id, friendly_name> (Claude tool_use_id /
//                       Codex receiver thread id)
//   run.scoutByLabel  — Map<agent_label, friendly_name> (the orchestrator's
//                       human handle: wave1-1, walk-foo-bar, etc.) — this
//                       is the join key for candidates.ndjson rows.
function assignScoutName(run, ev) {
  if (!run || !ev) return null;
  const p = ev.payload || {};
  const id = p.agent_id;
  if (!id) return null;
  if (!run.scoutNames)   run.scoutNames   = new Map();
  if (!run.scoutByLabel) run.scoutByLabel = new Map();
  if (!run.scoutTaken)   run.scoutTaken   = new Set();
  if (run.scoutNames.has(id)) return run.scoutNames.get(id);

  // Editor heuristic — checks the orchestrator's description and the
  // subagent_type. Stable label, never randomized; we still record the
  // mapping so AGENT_RETURN / candidates resolve to "The Editor" too.
  const desc = `${p.label || ''} ${p.agent_label || ''} ${p.subagent_type || ''}`.trim();
  if (EDITOR_HINT_RE.test(desc)) {
    run.scoutNames.set(id, EDITOR_LABEL);
    if (p.agent_label) run.scoutByLabel.set(p.agent_label, EDITOR_LABEL);
    return EDITOR_LABEL;
  }

  // If the orchestrator already used this label this run (Codex's pending
  // + receiver-id flow ends up calling assignScoutName twice for the same
  // logical scout), reuse the previously-assigned name.
  if (p.agent_label && run.scoutByLabel.has(p.agent_label)) {
    const reused = run.scoutByLabel.get(p.agent_label);
    run.scoutNames.set(id, reused);
    return reused;
  }

  const pool = SCOUT_NAME_POOL || [];
  let name = null;
  // Random walk through the pool starting at a random offset so the
  // first scout is unpredictable and consecutive runs feel different.
  const start = pool.length ? Math.floor(Math.random() * pool.length) : 0;
  for (let i = 0; i < pool.length; i += 1) {
    const candidate = pool[(start + i) % pool.length];
    if (candidate === EDITOR_LABEL || candidate === ORCHESTRATOR_LABEL) continue;
    if (run.scoutTaken.has(candidate)) continue;
    name = candidate;
    break;
  }
  if (!name) {
    // Pool exhausted — fall back to first 6 chars of agent id.
    name = String(id).replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'scout';
  }
  run.scoutNames.set(id, name);
  if (p.agent_label) run.scoutByLabel.set(p.agent_label, name);
  run.scoutTaken.add(name);
  return name;
}

function lookupScoutName(run, agentId) {
  if (!run || !agentId) return null;
  return run.scoutNames?.get(agentId) ?? null;
}

// Persist the run's name table to disk so the historical viewer and the
// candidate-signing path (append-candidate.sh) can resolve names without
// the in-memory map. Async + best-effort; the source of truth is always
// the live event stream, this is just a recovery surface.
//
// File format (state shared with append-candidate.sh):
//   { version: 1,
//     agents: { "<tool_use_id>": { name, label } },
//     by_label: { "wave1-1": "Hanna" } }
async function persistScoutNames(run) {
  if (!run?.runId || !run?.scoutNames) return;
  const dir = path.join(DIGEST, run.runId);
  const agents = {};
  for (const [id, name] of run.scoutNames) {
    // Find the label for this id, if any (reverse-lookup is rare so the
    // O(n) cost is fine — runs have at most a few dozen scouts).
    let label = null;
    if (run.scoutByLabel) {
      for (const [k, v] of run.scoutByLabel) {
        if (v === name) { label = k; break; }
      }
    }
    agents[id] = { name, label };
  }
  const byLabel = {};
  if (run.scoutByLabel) {
    for (const [k, v] of run.scoutByLabel) byLabel[k] = v;
  }
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'scouts.json'),
      JSON.stringify({ version: 1, agents, by_label: byLabel }, null, 2),
    );
  } catch {}
}

function makeEvent(type, payload = {}) {
  return { type, ts: new Date().toISOString(), payload };
}

// Backwards-compatible single-line text rendering of any event. Only used
// for (a) writing legacy mirror lines into older log readers if needed, and
// (b) the historical-mode fallback when the run.log on disk is in the old
// flat format. The new live path renders directly from the event object.
function eventToLine(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const p = ev.payload || {};
  switch (ev.type) {
    case EV.LAUNCH:       return `▶ launching: ${p.runId || ''}`;
    case EV.INIT:         return `[init] ${p.session ? `session ${p.session}` : ''}${p.model ? ` · ${p.model}` : ''}`.trim();
    case EV.PHASE:        return `[phase] ${p.phase}${p.status === 'started' ? ' started' : ' done'}`;
    case EV.AGENT_SPAWN:  return `[agent spawn] ${p.label || p.agent_name || p.agent_id || ''}`;
    case EV.AGENT_RETURN: return `  ⎿ ${p.label || p.agent_name || p.agent_id || ''}${p.status ? ` ${p.status}` : ''}`;
    case EV.TOOL_CALL:    return `[${p.tool || 'tool'}] ${p.text || ''}`;
    case EV.TOOL_RESULT:  return `  ⎿ ${p.text || ''}`;
    case EV.PROSE:        return `> ${p.text || ''}`;
    case EV.NOTICE:       return `• ${p.text || ''}`;
    case EV.ERROR:        return `[stderr] ${p.text || ''}`;
    case EV.RESULT:       return `[result] ${p.text || ''}`;
    case EV.EXIT:         return `◼ exit code=${p.code ?? '?'} signal=${p.signal ?? '-'}`;
    default:              return p.text || '';
  }
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

// pushEvent is the single funnel for everything the run panel ever shows.
// In-memory buffer holds full event objects (not strings) so the SSE replay
// on reconnect rebuilds typed events, not lossy text.
function pushEvent(backend, event) {
  const run = activeRuns.get(backend);
  if (!run) return;
  run.events.push(event);
  if (run.events.length > LOG_BUFFER_LIMIT) {
    run.events.splice(0, run.events.length - LOG_BUFFER_LIMIT);
  }
  broadcast('log', { backend, event });
}

// Generate a Repo Hunter run id: YYYY-MM-DD-HHMMSS in local time.
// Seconds granularity matters here for two reasons:
//   1) the digest folder is digest/runs/<runId>/, and two backends started
//      in the same minute would otherwise collide on the same path.
//   2) `runs.id` is the SQLite primary key — collision = INSERT failure.
function formatRunTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function chunkText(text, maxLen = 220) {
  // Split a long line on sentence/word boundaries so the log reads cleanly
  // instead of one huge truncated paragraph.
  if (text.length <= maxLen) return [text];
  const out = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('. ', maxLen);
    if (cut < maxLen * 0.6) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < 0) cut = maxLen;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}

function firstLine(text, maxLen = 200) {
  const raw = String(text || '').split('\n').find((l) => l.trim()) || '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function codexSpawnPrompt(item) {
  return [
    item?.prompt,
    item?.message,
    item?.input?.message,
    item?.input?.prompt,
  ].filter((v) => typeof v === 'string' && v.trim()).join('\n');
}

function codexAgentLabel(item) {
  // Codex spawn events do not carry a separate description field. The durable
  // scout id lives inside the prompt ("You are scout wave1-1") and in the
  // output path, so extract it before falling back to a human-readable first line.
  const prompt = codexSpawnPrompt(item);
  const scout = prompt.match(/\bYou are scout\s+([a-z0-9][a-z0-9_-]{0,80})\b/i);
  if (scout) return scout[1];
  const outputPath = prompt.match(/(?:^|[/\\])scouts[/\\]([a-z0-9][a-z0-9_-]{0,80})\.json\b/i);
  if (outputPath) return outputPath[1];
  const explicit = prompt.match(/\bSCOUT_ID\b\s*[:=]\s*`?([a-z0-9][a-z0-9_-]{0,80})`?/i);
  if (explicit) return explicit[1];
  if (/\bRepo Hunter synthesizer\b|\bsynthesizer\b/i.test(prompt)) return 'synthesize';
  return firstLine(prompt, 160) || 'subagent';
}

function fmtTokenCount(n) {
  if (n == null || isNaN(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

function summarizeStreamEvent(evt, ctx) {
  // claude --output-format stream-json emits typed JSON events. We translate
  // each one into our 12-type event vocabulary. Returns ARRAY of events.
  // ctx tracks per-run state across calls (e.g. tool_use_id → name) so we
  // can route tool_results back to the right tool_call.
  if (!evt || typeof evt !== 'object') return [];
  const out = [];
  const t = evt.type;

  if (t === 'system' && evt.subtype === 'init') {
    out.push(makeEvent(EV.INIT, {
      session: evt.session_id?.slice(0, 8) ?? null,
      model: evt.model || null,
    }));
    return out;
  }

  if (t === 'assistant' && evt.message?.content) {
    for (const block of evt.message.content) {
      if (block.type === 'tool_use') {
        const name = block.name;
        // Track tool_use_id → kind so the matching tool_result lands on the
        // right type. Without this, subagent returns ("⎿ wave1-1 done…")
        // would render as a generic tool_result line and the scout-counter
        // / agent-return logic would have nothing to hook on to.
        if (ctx) ctx.toolByUseId.set(block.id, { name, input: block.input || {} });
        if (name === 'Task') {
          // agent_label = orchestrator's human handle for the scout
          // ("wave1-1", "walk-foo-bar"), persisted via append-candidate.sh
          // and used as the join key when resolving names in candidates.
          // agent_name = the friendly handle (Hanna / The Editor), assigned
          // by emitEvent below; left blank here so assignScoutName owns it.
          const description = block.input?.description ?? null;
          out.push(makeEvent(EV.AGENT_SPAWN, {
            agent_id: block.id,
            agent_label: description,
            agent_name: null,
            subagent_type: block.input?.subagent_type ?? null,
            model: block.input?.model ?? null,
            label: [description, block.input?.subagent_type].filter(Boolean).join(' · '),
          }));
        } else if (name === 'Bash') {
          const cmd = (block.input?.command ?? '').replace(/\s+/g, ' ').slice(0, 200);
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: 'bash', text: cmd }));
        } else if (name === 'Write') {
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: 'write', text: path.relative(ROOT, block.input?.file_path ?? '?') }));
        } else if (name === 'Edit' || name === 'MultiEdit') {
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: 'edit', text: path.relative(ROOT, block.input?.file_path ?? '?') }));
        } else if (name === 'Read') {
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: 'read', text: path.relative(ROOT, block.input?.file_path ?? '?') }));
        } else if (name === 'Glob' || name === 'Grep') {
          const q = block.input?.pattern ?? block.input?.query ?? '';
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: name.toLowerCase(), text: q.slice(0, 140) }));
        } else {
          out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: block.id, tool: name.toLowerCase(), text: '' }));
        }
      } else if (block.type === 'text' && block.text) {
        const txt = block.text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
        if (txt) {
          for (const c of chunkText(txt, 220)) {
            out.push(makeEvent(EV.PROSE, { text: c }));
          }
        }
      }
      // skip thinking blocks — internal monologue, not status
    }
    return out;
  }

  if (t === 'user' && evt.message?.content) {
    for (const block of evt.message.content) {
      if (block.type !== 'tool_result') continue;
      const raw =
        typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.find((c) => c.type === 'text')?.text || ''
            : '';
      const text = raw ? (raw.split('\n').find((l) => l.trim()) || '').slice(0, 240) : '';
      const useId = block.tool_use_id;
      const matched = ctx?.toolByUseId.get(useId);
      if (matched?.name === 'Task') {
        // A subagent returned. This is the single most signal-bearing event
        // in the stream — the scout/walker just landed candidates. Counts
        // toward the "scouts-in-flight" decrement and feeds the run-level
        // candidate counter once final eval runs. agent_label preserves the
        // orchestrator's scout id (wave1-1, walk-foo-bar) so the candidate
        // watcher can join names; agent_name is filled in by emitEvent.
        const description = matched.input?.description ?? null;
        out.push(makeEvent(EV.AGENT_RETURN, {
          agent_id: useId,
          agent_label: description,
          agent_name: null,
          status: 'done',
          label: description || (text || 'subagent'),
          text,
        }));
      } else {
        out.push(makeEvent(EV.TOOL_RESULT, {
          tool_use_id: useId,
          tool: matched?.name?.toLowerCase() || null,
          text,
        }));
      }
      if (ctx && useId) ctx.toolByUseId.delete(useId);
    }
    return out;
  }

  if (t === 'result') {
    const cost = evt.total_cost_usd ? `$${evt.total_cost_usd.toFixed(2)}` : '';
    const turns = evt.num_turns ? `${evt.num_turns} turns` : '';
    out.push(makeEvent(EV.RESULT, {
      cost_usd: evt.total_cost_usd ?? null,
      num_turns: evt.num_turns ?? null,
      duration_ms: evt.duration_ms ?? null,
      text: [cost, turns].filter(Boolean).join(' '),
    }));
    return out;
  }

  return out;
}

function summarizeCodexEvent(evt, ctx) {
  // codex exec --json emits item lifecycle events. Translate to our 12-type
  // vocabulary. Subagent internals are represented in the parent stream as
  // spawn/wait calls plus final messages — those map cleanly to our
  // AGENT_SPAWN / AGENT_RETURN events so the scouts-in-flight counter and
  // agent-return surface work uniformly across both backends.
  if (!evt || typeof evt !== 'object') return [];
  const out = [];

  if (evt.type === 'thread.started') {
    out.push(makeEvent(EV.INIT, {
      session: evt.thread_id?.slice(0, 8) ?? null,
      model: null,
    }));
    return out;
  }

  // turn.started fires on every model exchange (often dozens per run) and
  // signals nothing actionable to a human watcher. Drop at the source —
  // calmness is cheaper than filtering downstream.
  if (evt.type === 'turn.started') return out;

  if (evt.type === 'item.started' || evt.type === 'item.completed') {
    const item = evt.item || {};
    const completed = evt.type === 'item.completed';

    if (item.type === 'command_execution') {
      if (!completed) {
        const cmd = (item.command || '').replace(/\s+/g, ' ').slice(0, 200);
        out.push(makeEvent(EV.TOOL_CALL, { tool_use_id: item.id, tool: 'bash', text: cmd }));
      } else {
        const text = firstLine(item.aggregated_output, 200);
        const exit = item.exit_code == null ? '?' : item.exit_code;
        out.push(makeEvent(EV.TOOL_RESULT, {
          tool_use_id: item.id,
          tool: 'bash',
          exit_code: item.exit_code ?? null,
          text: `exit ${exit}${text ? ` · ${text}` : ''}`,
        }));
      }
      return out;
    }

    if (item.type === 'collab_tool_call') {
      const tool = item.tool || 'agent';
      if (!completed && tool === 'spawn_agent') {
        // Spawn pending — assigned a real ID once the receiver thread comes up.
        // Extract the orchestrator's scout id from the prompt so candidates
        // can join back to the friendly name via scouts.json.
        const label = codexAgentLabel(item);
        if (ctx) {
          if (!ctx.pendingSpawns) ctx.pendingSpawns = new Map();
          ctx.pendingSpawns.set(item.id, label);
        }
        out.push(makeEvent(EV.AGENT_SPAWN, {
          agent_id: item.id,
          agent_label: label,
          agent_name: null,
          label,
          ready: false,
        }));
      } else if (completed && tool === 'spawn_agent') {
        const ids = item.receiver_thread_ids || [];
        const label = ctx?.pendingSpawns?.get(item.id) || codexAgentLabel(item);
        if (ids.length) {
          // Re-emit a spawn with the real thread id so the counter has a stable
          // handle. Codex sometimes only attaches receiver ids on completion.
          for (const id of ids) {
            if (ctx) {
              if (!ctx.codexAgentLabels) ctx.codexAgentLabels = new Map();
              ctx.codexAgentLabels.set(id, label);
            }
            out.push(makeEvent(EV.AGENT_SPAWN, {
              agent_id: id,
              agent_label: label,
              agent_name: null,
              label: `${id.slice(0, 8)} · ${label}`,
              ready: true,
            }));
          }
        } else {
          out.push(makeEvent(EV.NOTICE, {
            severity: 'warn',
            text: 'agent spawn failed',
          }));
        }
        if (ctx?.pendingSpawns) ctx.pendingSpawns.delete(item.id);
      } else if (!completed && tool === 'wait') {
        // The orchestrator is blocking on N agents — purely transitional;
        // the subsequent wait-completed brings the actual returns.
      } else if (completed && tool === 'wait') {
        const states = item.agents_states || {};
        for (const [id, state] of Object.entries(states)) {
          const msg = firstLine(state?.message, 200);
          const label = ctx?.codexAgentLabels?.get(id) || null;
          out.push(makeEvent(EV.AGENT_RETURN, {
            agent_id: id,
            agent_label: label,
            agent_name: null,
            status: state?.status || 'done',
            label: `${label || id.slice(0, 8)} ${state?.status || 'done'}`,
            text: msg,
          }));
        }
      } else {
        out.push(makeEvent(EV.TOOL_CALL, { tool: `codex.${tool}`, text: '' }));
      }
      return out;
    }

    if (item.type === 'agent_message' && item.text) {
      const txt = item.text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
      for (const c of chunkText(txt, 220)) {
        out.push(makeEvent(EV.PROSE, { text: c }));
      }
      return out;
    }
  }

  if (evt.type === 'turn.completed') {
    const u = evt.usage || {};
    const total =
      (u.input_tokens || 0) +
      (u.output_tokens || 0) +
      (u.cached_input_tokens || 0) +
      (u.reasoning_output_tokens || 0);
    out.push(makeEvent(EV.RESULT, {
      tokens: total,
      input_tokens: u.input_tokens ?? null,
      output_tokens: u.output_tokens ?? null,
      cache_read_tokens: u.cached_input_tokens ?? null,
      reasoning_output_tokens: u.reasoning_output_tokens ?? null,
      text: `${fmtTokenCount(total)} tokens`,
    }));
  }

  return out;
}

function captureUsageFromResult(evt) {
  if (!evt || evt.type !== 'result') return null;
  const u = evt.usage || {};
  return {
    total_cost_usd: evt.total_cost_usd ?? null,
    num_turns: evt.num_turns ?? null,
    duration_ms: evt.duration_ms ?? null,
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    cache_read_tokens: u.cache_read_input_tokens ?? null,
    cache_creation_tokens: u.cache_creation_input_tokens ?? null,
    reasoning_output_tokens: null,
  };
}

function captureUsageFromCodexEvent(evt) {
  if (!evt || evt.type !== 'turn.completed') return null;
  const u = evt.usage || {};
  return {
    total_cost_usd: null,
    num_turns: 1,
    duration_ms: null,
    input_tokens: u.input_tokens ?? null,
    output_tokens: u.output_tokens ?? null,
    cache_read_tokens: u.cached_input_tokens ?? null,
    cache_creation_tokens: null,
    reasoning_output_tokens: u.reasoning_output_tokens ?? null,
  };
}

// The launcher generates the run timestamp before spawning the orchestrator
// and stows it on the runState. Earlier code looked at "newest folder" in
// digest/runs/, which is fine for one hunt at a time but breaks the moment
// two backends run in parallel — both have a recent folder and the heuristic
// can't tell which is whose.
function getRunIdForBackend(backend) {
  return activeRuns.get(backend)?.runId || null;
}

async function persistRunUsage(backend, usage) {
  const runId = getRunIdForBackend(backend);
  if (!runId) return;
  try {
    dbExec(`
      INSERT OR REPLACE INTO run_usage
        (run_id, total_cost_usd, num_turns, duration_ms,
         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
         reasoning_output_tokens,
         recorded_at)
      VALUES (
        ${sq(runId)},
        ${usage.total_cost_usd ?? 'NULL'},
        ${usage.num_turns ?? 'NULL'},
        ${usage.duration_ms ?? 'NULL'},
        ${usage.input_tokens ?? 'NULL'},
        ${usage.output_tokens ?? 'NULL'},
        ${usage.cache_read_tokens ?? 'NULL'},
        ${usage.cache_creation_tokens ?? 'NULL'},
        ${usage.reasoning_output_tokens ?? 'NULL'},
        ${sq(new Date().toISOString())}
      );
    `);
  } catch (e) {
    console.error('persistRunUsage failed:', e.message);
  }
}

async function persistRunBackend(backend) {
  const runId = getRunIdForBackend(backend);
  if (!runId) return;
  try {
    dbExec(`UPDATE runs SET backend = ${sq(backend)} WHERE id = ${sq(runId)};`);
  } catch (e) {
    console.error('persistRunBackend failed:', e.message);
  }
}

async function persistRunTopic(backend, topic) {
  const runId = getRunIdForBackend(backend);
  if (!runId || !topic) return;
  try {
    dbExec(`UPDATE runs SET topic = ${sq(topic)} WHERE id = ${sq(runId)};`);
  } catch (e) {
    console.error('persistRunTopic failed:', e.message);
  }
}

async function persistRunLogs(backend, events, config) {
  // Write the captured event log to disk so failed/successful runs both
  // leave a forensic trail. Format: header (`#` comment lines) + one JSON
  // event per line. The header keeps the existing `# config: topic=…` row
  // so parseTopicFromRunLog and any external grep-based tools keep working.
  // Older flat-text run.logs stay as-is — historical-mode reader handles
  // both shapes.
  const runId = getRunIdForBackend(backend);
  if (!runId) return;
  const dir = path.join(DIGEST, runId);
  try {
    await fs.mkdir(dir, { recursive: true });
    const header =
      `# Repo Hunter run log — ${runId}\n` +
      `# config: backend=${config?.backend ?? 'claude'} topic=${config?.topic ?? '?'} depth=${config?.depth ?? '?'} preset=${config?.preset ?? '?'}\n` +
      `# captured: ${new Date().toISOString()}\n` +
      `# format: structured-events-v1\n` +
      `# ------------------------------------------------------------\n`;
    const body = (events || [])
      .map((e) => (typeof e === 'string' ? JSON.stringify({ type: 'legacy', ts: null, payload: { text: e } }) : JSON.stringify(e)))
      .join('\n');
    await fs.writeFile(path.join(dir, 'run.log'), header + body + '\n');
  } catch (e) {
    console.error('persistRunLogs failed:', e.message);
  }
}

async function appendRunUsageEvent(backend, usage, source = 'model') {
  const run = activeRuns.get(backend);
  if (!run?.runId || !usage) return;
  const dir = path.join(DIGEST, run.runId);
  const totalTokens =
    (usage.input_tokens || 0) +
    (usage.output_tokens || 0) +
    (usage.cache_read_tokens || 0) +
    (usage.cache_creation_tokens || 0) +
    (usage.reasoning_output_tokens || 0);
  const row = {
    ts: new Date().toISOString(),
    run_id: run.runId,
    backend,
    source,
    phase: run.phase || null,
    model: run.modelLabel || null,
    total_tokens: totalTokens,
    total_cost_usd: usage.total_cost_usd ?? null,
    num_turns: usage.num_turns ?? null,
    duration_ms: usage.duration_ms ?? null,
    input_tokens: usage.input_tokens ?? null,
    output_tokens: usage.output_tokens ?? null,
    cache_read_tokens: usage.cache_read_tokens ?? null,
    cache_creation_tokens: usage.cache_creation_tokens ?? null,
    reasoning_output_tokens: usage.reasoning_output_tokens ?? null,
  };
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(path.join(dir, 'usage.ndjson'), `${JSON.stringify(row)}\n`);
  } catch (e) {
    console.error('appendRunUsageEvent failed:', e.message);
  }
}

// Per-backend marker files (one per backend, lives in state/). The wrapper
// scans them on Cmd+Q to decide whether to show the "hunt(s) running"
// dialog and to enumerate which hunts are in flight. Pre-concurrent
// versions wrote a single state/in-progress.json — that file is treated
// as legacy here and cleaned up at startup.
const STATE_DIR_PATH = path.join(ROOT, 'state');
const LEGACY_IN_PROGRESS_FILE = path.join(STATE_DIR_PATH, 'in-progress.json');
const inProgressMarkerPath = (backend) =>
  path.join(STATE_DIR_PATH, `in-progress.${backend}.json`);
// Wind-down / scout-cap signal file. Polled by the orchestrator hunt
// template between waves so it can stop spawning new scouts when the
// server says the pool is exhausted. Per-backend so a Claude wind-down
// doesn't cross-signal a Codex hunt running in parallel.
const runBudgetPath = (backend) =>
  path.join(STATE_DIR_PATH, `run-budget.${backend}.json`);

async function writeInProgressMarker(backend, payload) {
  try {
    await fs.mkdir(STATE_DIR_PATH, { recursive: true });
    await fs.writeFile(inProgressMarkerPath(backend), JSON.stringify(payload, null, 2));
  } catch {}
}
async function clearInProgressMarker(backend) {
  try { await fs.unlink(inProgressMarkerPath(backend)); } catch {}
}
async function readInProgressMarker(backend) {
  try {
    const raw = await fs.readFile(inProgressMarkerPath(backend), 'utf-8');
    return JSON.parse(raw);
  } catch { return null; }
}
async function writeRunBudgetFile(backend, payload) {
  try {
    await fs.mkdir(STATE_DIR_PATH, { recursive: true });
    await fs.writeFile(runBudgetPath(backend), JSON.stringify(payload, null, 2));
  } catch {}
}
async function clearRunBudgetFile(backend) {
  try { await fs.unlink(runBudgetPath(backend)); } catch {}
}
async function clearAllInProgressMarkers() {
  for (const backend of VALID_BACKENDS) {
    await clearInProgressMarker(backend);
    await clearRunBudgetFile(backend);
  }
  // Also remove any leftover legacy single-file marker.
  try { await fs.unlink(LEGACY_IN_PROGRESS_FILE); } catch {}
}

// Refresh the in-progress marker with the live budget snapshot. Called
// after each cost-bearing usage event. wrapper.swift's Cmd+Q dialog
// reads arbitrary marker JSON keys, so the new `budget` block is purely
// additive — existing dialog code that only looks at `pid` / `config`
// keeps working unchanged.
async function refreshBudgetMarker(backend, runState) {
  if (!runState?.tracker) return;
  const marker = await readInProgressMarker(backend);
  if (!marker) return;
  marker.updated_at = new Date().toISOString();
  marker.status = runState.status || marker.status || null;
  marker.phase = runState.phase || marker.phase || null;
  marker.phase_slot = runState.phaseSlot || marker.phase_slot || null;
  marker.pid = runState.phaseSlot === 'synthesis'
    ? (runState.synthChild?.pid ?? marker.pid)
    : (runState.child?.pid ?? marker.pid);
  marker.last_event_at = runState.lastEventAt
    ? new Date(runState.lastEventAt).toISOString()
    : marker.last_event_at || null;
  marker.budget = runState.tracker.snapshot();
  marker.budget.synth_model = runState.synthModel || null;
  await writeInProgressMarker(backend, marker);
}

function getRunUsage(runId) {
  const rows = dbQuery(
    `SELECT total_cost_usd, num_turns, duration_ms,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            reasoning_output_tokens,
            recorded_at
     FROM run_usage
     WHERE run_id = ${sq(runId)};`
  );
  return rows[0] || null;
}

function getUsageSummary(days = 7) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = dbQuery(
    `SELECT
       COUNT(*) AS run_count,
       COALESCE(SUM(u.total_cost_usd), 0) AS total_cost,
       COALESCE(SUM(u.num_turns), 0) AS total_turns,
       COALESCE(SUM(
         COALESCE(u.input_tokens, 0) +
         COALESCE(u.output_tokens, 0) +
         COALESCE(u.cache_read_tokens, 0) +
         COALESCE(u.cache_creation_tokens, 0) +
         COALESCE(u.reasoning_output_tokens, 0)
       ), 0) AS total_tokens,
       COALESCE(SUM(u.duration_ms), 0) AS total_duration_ms,
       COALESCE(SUM(COALESCE(r.gems_kept, 0) + COALESCE(r.gems_borderline, 0)), 0) AS total_surfaced_gems,
       COALESCE(SUM(CASE
         WHEN COALESCE(r.gems_kept, 0) + COALESCE(r.gems_borderline, 0) = 0 THEN 1
         ELSE 0
       END), 0) AS zero_result_runs
     FROM run_usage u
     LEFT JOIN runs r ON r.id = u.run_id
     WHERE u.recorded_at > ${sq(cutoff)};`
  );
  const row = rows[0] || {};
  const totalTokens = Number(row.total_tokens || 0);
  const totalSurfaced = Number(row.total_surfaced_gems || 0);
  return {
    window_days: days,
    ...row,
    avg_tokens_per_surfaced_gem: totalSurfaced ? Math.round(totalTokens / totalSurfaced) : null,
  };
}

// Step 2.1 — duration percentiles for ETA hint. SQLite has no native
// percentile function, so we pull the duration_ms list for the matching
// runs and compute p25 / p75 in JS. The runs table doesn't store depth
// today; the `depth` parameter is accepted but currently ignored so the
// caller (the panel) can pass it through without us silently filtering
// on a column that doesn't exist. Sample size N is returned so the
// client can render "(n=21)" honestly when the interval is loose.
function getRunEtaPercentiles({ backend, depth: _depth } = {}) {
  const safeBackend = String(backend || '').toLowerCase();
  if (safeBackend && !['claude', 'codex'].includes(safeBackend)) {
    return { backend: safeBackend, sample_n: 0, p25_ms: null, p75_ms: null };
  }
  const where = safeBackend ? `WHERE COALESCE(r.backend, 'claude') = ${sq(safeBackend)}` : '';
  const rows = dbQuery(
    `SELECT u.duration_ms FROM run_usage u
     LEFT JOIN runs r ON r.id = u.run_id
     ${where}
     ${where ? 'AND' : 'WHERE'} u.duration_ms IS NOT NULL AND u.duration_ms > 0;`
  );
  const durations = rows
    .map((r) => Number(r.duration_ms))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  const n = durations.length;
  if (n === 0) return { backend: safeBackend, sample_n: 0, p25_ms: null, p75_ms: null };
  const percentile = (sorted, p) => {
    if (sorted.length === 1) return sorted[0];
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const frac = idx - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
  };
  return {
    backend: safeBackend,
    sample_n: n,
    p25_ms: Math.round(percentile(durations, 0.25)),
    p75_ms: Math.round(percentile(durations, 0.75)),
    median_ms: Math.round(percentile(durations, 0.5)),
  };
}

// Step 3.5 — cost percentiles from finished runs, filtered by backend.
// Mirrors getRunEtaPercentiles' shape so the rehearsal modal can show
// "$1.40–$3.20 across 11 prior runs" before the user commits to a launch.
// Same caveat: depth isn't yet a first-class column on `runs`, so the
// filter is backend-only until that schema lift happens.
function getRunCostPercentiles({ backend } = {}) {
  const safeBackend = String(backend || '').toLowerCase();
  if (safeBackend && !['claude', 'codex'].includes(safeBackend)) {
    return { backend: safeBackend, sample_n: 0, p25_usd: null, p75_usd: null, median_usd: null };
  }
  const where = safeBackend ? `WHERE COALESCE(r.backend, 'claude') = ${sq(safeBackend)}` : '';
  const rows = dbQuery(
    `SELECT u.total_cost_usd FROM run_usage u
     LEFT JOIN runs r ON r.id = u.run_id
     ${where}
     ${where ? 'AND' : 'WHERE'} u.total_cost_usd IS NOT NULL AND u.total_cost_usd > 0;`,
  );
  const costs = rows
    .map((r) => Number(r.total_cost_usd))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  const n = costs.length;
  if (n === 0) {
    return { backend: safeBackend, sample_n: 0, p25_usd: null, p75_usd: null, median_usd: null };
  }
  const percentile = (sorted, p) => {
    if (sorted.length === 1) return sorted[0];
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const frac = idx - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
  };
  return {
    backend: safeBackend,
    sample_n: n,
    p25_usd: percentile(costs, 0.25),
    p75_usd: percentile(costs, 0.75),
    median_usd: percentile(costs, 0.5),
  };
}

// Step 3.5 — rehearsal endpoint helpers.
//
// `gh auth status` is the one risk that the modal cannot self-amend
// (clicking "rehearse" doesn't get the user a logged-in shell), so we
// hard-block on it and surface the path-out command verbatim. Cached
// briefly so consecutive rehearsals don't fork `gh` over and over.
let ghAuthCache = null;
const GH_AUTH_CACHE_MS = 30_000;
async function checkGhAuth() {
  const now = Date.now();
  if (ghAuthCache && now - ghAuthCache.checkedAt < GH_AUTH_CACHE_MS) {
    return ghAuthCache;
  }
  const result = await new Promise((resolve) => {
    let stderr = '';
    let stdout = '';
    let child;
    try {
      child = spawn('gh', ['auth', 'status'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, missingBinary: true, message: err.message });
      return;
    }
    child.stdout.on('data', (b) => (stdout += b.toString('utf-8')));
    child.stderr.on('data', (b) => (stderr += b.toString('utf-8')));
    child.on('error', (err) => {
      // ENOENT here means `gh` itself is not on PATH.
      resolve({ ok: false, missingBinary: true, message: err.message });
    });
    child.on('close', (code) => {
      // `gh auth status` writes its account summary to stderr on success.
      const text = (stderr || stdout || '').trim();
      resolve({ ok: code === 0, missingBinary: false, message: text });
    });
  });
  ghAuthCache = { ...result, checkedAt: now };
  return ghAuthCache;
}

// Check whether the orchestrator binary the launcher needs is reachable
// from this process. Claude needs `claude` on PATH; Codex resolves through
// the same resolveCodexCommand() the real launch path uses.
function checkOrchestratorBinary(backend) {
  if (backend === 'claude') {
    try {
      const found = execSync('command -v claude', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (found) return { ok: true, path: found };
    } catch {}
    return { ok: false, path: null };
  }
  if (backend === 'codex') {
    const resolved = resolveCodexCommand();
    try {
      const found = execSync(`command -v ${JSON.stringify(resolved)}`, {
        encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (found) return { ok: true, path: found };
    } catch {}
    return { ok: false, path: resolved };
  }
  return { ok: false, path: null };
}

// Heuristic scout-count projection. Mirrors the orchestrator's wave
// scheduling — quick is one wave, standard adds refined+walkers, deep
// adds wave3 — without actually parsing the template. Used by the
// rehearsal modal so the user sees roughly how many seats the run will
// burn before launching.
function projectScoutCount(depth) {
  if (depth === 'quick')    return { low: 2, high: 4 };
  if (depth === 'deep')     return { low: 8, high: 14 };
  return { low: 4, high: 8 };  // standard
}

// Build the full pre-flight projection for a not-yet-launched hunt.
// Reads the same body shape /api/runs/new accepts, runs the body through
// the resolvers (so the projection matches what the launcher *would*
// actually do), and assembles a risk list using the existing error
// catalog's vocabulary — soft-warn on anything the user can fix inside
// the modal; hard-block only on things they can't.
async function getRehearsalProjection(body) {
  const safeBackend = VALID_BACKENDS.has(body.backend) ? body.backend : null;
  if (!safeBackend) {
    throw new Error('backend required: choose claude or codex');
  }

  let safeTopic = (body.topic || '').trim() || 'skills-hunt';
  // Mirror startRun's route resolution — rehearsal should show what the
  // launcher will actually do, including auto-classification.
  const route = resolveTopicRoute(safeTopic);
  safeTopic = route.topic;
  const searchBackend = route.backend;
  const safeDepth  = ['quick', 'standard', 'deep'].includes(body.depth)   ? body.depth   : 'standard';
  const safePreset = ['light', 'balanced', 'heavy'].includes(body.preset) ? body.preset  : 'balanced';

  // Validate the model trio against MODEL_OPTIONS + ROLE_OPTIONS. If the
  // user's persisted trio contains a stale ID, the launcher silently
  // falls back to the preset default — rehearsal makes that visible.
  const rawModels = body.models || {};
  const resolvedModels = resolveRoleModels(safeBackend, safePreset, rawModels);
  const allowed = ROLE_OPTIONS[safeBackend] || {};
  const retiredRoleIds = [];
  for (const role of ['orchestrator', 'scouts', 'synthesis']) {
    const want = rawModels[role];
    if (want && (!MODEL_OPTIONS[want] || !(allowed[role] || []).includes(want))) {
      retiredRoleIds.push({ role, requested: want, resolved: resolvedModels[role] });
    }
  }

  // Soft cap normalization — same logic as startRun, lighter-touch (no
  // hard-cap snap-down; rehearsal can surface the relationship to the
  // user instead of silently snapping).
  let requestedCostCap = null;
  if (body.costCapUsd != null && body.costCapUsd !== '') {
    const n = Number(body.costCapUsd);
    if (Number.isFinite(n) && n > 0) requestedCostCap = n;
  }

  // Phase shape comes straight from the live phaseOrderForRun helper so
  // ribbon and projection can't drift.
  const phases = phaseOrderForRun({ depth: safeDepth }).map((name) => ({
    name,
    // Friendly display label. The ribbon already humanises these on the
    // client side; we only need the canonical name to keep wire payload
    // small. The label slot is for surfaces that render the projection
    // outside the ribbon (e.g. plain text in tooltips).
    label: name.replace(/_/g, ' '),
  }));

  const eta = getRunEtaPercentiles({ backend: safeBackend, depth: safeDepth });
  const cost = getRunCostPercentiles({ backend: safeBackend });
  const scoutCount = projectScoutCount(safeDepth);

  const risks = [];

  // ── HARD BLOCKS ──
  // gh auth missing — `gh` is required by the GitHub search path even
  // when a web backend is later picked, because the orchestrator may
  // shell out for repo metadata. Block early; surface the path-out.
  const gh = await checkGhAuth();
  if (!gh.ok) {
    risks.push({
      id: 'gh-auth-missing',
      severity: 'block',
      catalogKey: 'gh-auth',
      title: gh.missingBinary ? 'GitHub CLI not found' : 'GitHub authentication missing',
      message: gh.missingBinary
        ? 'The `gh` CLI is not on PATH. Repo Hunter cannot search without it.'
        : 'Repo Hunter cannot authenticate with GitHub. Sign in with `gh auth login`, then re-rehearse.',
      pathOut: gh.missingBinary
        ? { label: 'Install gh: brew install gh', command: 'brew install gh' }
        : { label: 'Run `gh auth login` in a terminal', command: 'gh auth login' },
    });
  }

  // Orchestrator binary missing — without this the spawn() in startRun
  // throws ENOENT and the user sees a generic "Could not start hunt".
  // Catch it earlier so the rehearsal can point at the missing binary.
  const orch = checkOrchestratorBinary(safeBackend);
  if (!orch.ok) {
    const cmd = safeBackend === 'claude' ? 'claude' : (orch.path || 'codex');
    risks.push({
      id: 'orchestrator-binary-missing',
      severity: 'block',
      catalogKey: null,
      title: `${safeBackend} CLI not found`,
      message: `\`${cmd}\` is not on PATH for the viewer process. The hunt cannot launch without it.`,
      pathOut: safeBackend === 'claude'
        ? { label: 'Install Claude Code', command: 'See https://docs.anthropic.com/claude/docs/claude-code' }
        : { label: 'Install Codex CLI', command: 'See https://github.com/openai/codex' },
    });
  }

  // Another run already on this backend — startRun returns 409 in that
  // case, so a launch attempt would fail. The user cannot launch from
  // inside the modal until the current one finishes; this is a block,
  // and the path-out is "wait or stop the other run."
  if (activeRuns.has(safeBackend)) {
    risks.push({
      id: 'backend-busy',
      severity: 'block',
      catalogKey: null,
      title: `A ${safeBackend} hunt is already in progress`,
      message: `Only one hunt per backend can run at a time. Stop the running one before launching another, or pick the other backend.`,
      pathOut: null,
    });
  }

  // ── SOFT WARNS ──
  // GH rate-limit close to cap. Same vocabulary the error catalog uses
  // post-hoc; here we get there proactively.
  try {
    const rl = await getGithubRateLimit();
    const search = rl?.search;
    if (search && Number.isFinite(search.remaining)) {
      const headroom = Number(search.remaining);
      if (headroom <= 5) {
        risks.push({
          id: 'gh-rate-limit-exhausted',
          severity: 'warn',
          catalogKey: 'gh-rate-limit',
          title: 'GitHub search budget nearly empty',
          message: `Only ${headroom} GitHub searches left before the next reset. The hunt may stall mid-flight.`,
          pathOut: null,
        });
      } else if (headroom <= 30) {
        risks.push({
          id: 'gh-rate-limit-low',
          severity: 'warn',
          catalogKey: 'gh-rate-limit',
          title: 'GitHub search budget is low',
          message: `${headroom} searches left. A ${safeDepth} hunt typically uses ${scoutCount.low}–${scoutCount.high * 4} searches.`,
          pathOut: null,
        });
      }
    }
  } catch (e) {
    // Rate-limit fetch is best-effort — don't fail the rehearsal because
    // gh is briefly unhappy. The hard-block above already catches the
    // "gh is broken" case.
  }

  // Retired / stale model in the picker — surface so the user sees
  // *which* picked model fell back to the preset default instead of
  // launching on the model they thought they picked.
  if (retiredRoleIds.length > 0) {
    const lines = retiredRoleIds
      .map((r) => `${r.role}: ${r.requested} → ${r.resolved}`)
      .join('; ');
    risks.push({
      id: 'model-fallback',
      severity: 'warn',
      catalogKey: null,
      title: 'A picked model is no longer available',
      message: `Your saved pick isn't in the current model registry. Repo Hunter will use the preset default instead — ${lines}.`,
      pathOut: null,
    });
  }

  // Cost-cap below the projected median — the run will likely auto-stop
  // before completing. The user can amend the cap right in the modal.
  if (requestedCostCap != null && cost.median_usd && requestedCostCap < cost.median_usd) {
    risks.push({
      id: 'cost-cap-tight',
      severity: 'warn',
      catalogKey: 'budget-cap',
      title: 'Cost cap is below the typical run cost',
      message: `You set $${requestedCostCap.toFixed(2)} but ${cost.sample_n} prior ${safeBackend} runs hit a median of $${cost.median_usd.toFixed(2)}. The hunt will likely auto-stop early.`,
      pathOut: null,
    });
  }

  // Scout-count vs query breadth heuristic. Very short topics (1–2
  // tokens) on a deep hunt waste scout seats; long, dense topics on a
  // quick hunt under-cover the surface area. The thresholds are
  // intentionally generous so we don't nag for borderline cases.
  const topicWords = safeTopic.split(/\s+/).filter(Boolean);
  const isDefaultSkillsHunt = safeTopic === 'skills-hunt';
  if (!isDefaultSkillsHunt) {
    if (safeDepth === 'deep' && topicWords.length <= 2) {
      risks.push({
        id: 'scope-narrow-for-depth',
        severity: 'warn',
        catalogKey: null,
        title: 'Topic looks narrow for a deep hunt',
        message: `"${safeTopic}" is ${topicWords.length} word${topicWords.length === 1 ? '' : 's'}. A deep hunt schedules ${scoutCount.low}–${scoutCount.high} scouts — they may overlap on the same surface area.`,
        pathOut: null,
      });
    }
    if (safeDepth === 'quick' && topicWords.length >= 18) {
      risks.push({
        id: 'scope-broad-for-depth',
        severity: 'warn',
        catalogKey: null,
        title: 'Topic looks broad for a quick hunt',
        message: `"${safeTopic.slice(0, 60)}…" is a wide query. A quick hunt only runs ${scoutCount.low}–${scoutCount.high} scouts — consider standard or deep.`,
        pathOut: null,
      });
    }
  } else {
    // Default skill hunt — surface that no specific topic was provided
    // so the user can confirm they wanted the catch-all hunt path.
    risks.push({
      id: 'default-skill-hunt',
      severity: 'warn',
      catalogKey: null,
      title: 'No topic provided — running the default skill hunt',
      message: 'Repo Hunter will run its catch-all skill-discovery hunt. If you wanted to search a specific topic, fill in the topic field.',
      pathOut: null,
    });
  }

  const canLaunch = !risks.some((r) => r.severity === 'block');

  return {
    ok: true,
    config: {
      topic: safeTopic,
      depth: safeDepth,
      preset: safePreset,
      backend: safeBackend,
      models: resolvedModels,
      searchBackend: searchBackend || null,
      route: publicRoute(route),
      costCapUsd: requestedCostCap,
    },
    phases,
    projections: {
      eta,
      cost,
      scoutCount,
    },
    risks,
    canLaunch,
  };
}

// Step 3.2 — closer-card learning insights. Three post-run insights
// computed from manifest.json + the runs/gems/gem_status/run_usage
// tables. Locked priority (per Phase 3 locks in the campaign):
//
//   1. duplicate-of-prior-approved — "5 of 8 finds are already in your
//      shortlist (3 new)". Compares this run's manifest source_keys to
//      prior runs' gem_status entries (shortlist | approved). The first
//      question after a run is "did this teach me anything
//      new?" — so this lands first.
//   2. cost-vs-comparable — "$2.40 vs $1.10 median across 7 similar runs
//      (claude)". A 2× anomaly is the only signal that improves *future*
//      prompts. Comparable set is "same backend, excluding this run" —
//      depth/topic-family aren't first-class columns yet (see
//      getRunEtaPercentiles' note), so backend is the honest minimum.
//   3. scout-missed-coverage — "Scout `wave1-3` returned zero finds —
//      broaden the topic or drop the scout next time." Per-scout query
//      promotions = 0 means the seat was wasted. Surfaces the bottom one
//      so a re-hunt can act on it.
//
// Cache invalidates only when the run folder mutates (which doesn't
// happen post-completion in practice). Manifest absence → empty
// payload; the client renders "Learning summary not ready yet" rather
// than blank chrome.
const CLOSER_INSIGHTS_CACHE = new Map();
const CLOSER_INSIGHTS_CACHE_MS = 5 * 60_000;

async function getCloserInsights(runId) {
  if (!runId) return null;
  const cached = CLOSER_INSIGHTS_CACHE.get(runId);
  if (cached && Date.now() - cached.ts < CLOSER_INSIGHTS_CACHE_MS) return cached.payload;

  const manifestRaw = await safeRead(path.join(DIGEST, runId, 'manifest.json'));
  if (!manifestRaw) return { runId, ready: false, insights: [] };
  let manifest;
  try { manifest = JSON.parse(manifestRaw); } catch { return { runId, ready: false, insights: [] }; }

  const insights = [];

  // ── 1. duplicate-of-prior-approved ──
  // Manifest gems carry a source_key like "owner/repo:path" or "web:url".
  // We compare against gem_status rows from OTHER runs (gs.run_id != runId)
  // with status IN ('shortlist','approved'). Each source_key counts at
  // most once toward each bucket — duplicate gem_status rows across runs
  // are common and would otherwise inflate the prior_approved tally.
  try {
    const manifestGems = (manifest.gems || []).filter((g) => g && g.source_key);
    const total = manifestGems.length;
    if (total > 0) {
      const sourceKeys = manifestGems.map((g) => g.source_key);
      const inList = sourceKeys.map((k) => sq(k)).join(',');
      const rows = dbQuery(`
        SELECT DISTINCT g.source_key, gs.status
        FROM gems g
        JOIN gem_status gs ON g.id = gs.gem_id
        WHERE g.source_key IN (${inList})
          AND gs.run_id != ${sq(runId)}
          AND gs.status IN ('shortlist', 'approved');
      `);
      // For a given source_key, "approved" wins over "shortlist" when both
      // exist — approved is the stronger signal of prior agreement.
      const verdictBySk = new Map();
      for (const row of rows) {
        const prev = verdictBySk.get(row.source_key);
        if (row.status === 'approved' || !prev) verdictBySk.set(row.source_key, row.status);
      }
      let approved = 0;
      let shortlisted = 0;
      for (const v of verdictBySk.values()) {
        if (v === 'approved') approved += 1;
        else if (v === 'shortlist') shortlisted += 1;
      }
      const dup = approved + shortlisted;
      const fresh = Math.max(0, total - dup);
      insights.push({
        kind: 'duplicate',
        total,
        prior_approved: approved,
        prior_shortlist: shortlisted,
        new_count: fresh,
      });
    }
  } catch (e) {
    console.error('closer-insights duplicate calc error:', e.message);
  }

  // ── 2. cost-vs-comparable ──
  // This run's cost is in run_usage; the comparable set is finished runs
  // on the same backend, excluding this run, with a positive cost row.
  // Median over the comparable set keeps the insight robust to outliers.
  try {
    const runRow = dbQuery(
      `SELECT u.total_cost_usd, COALESCE(r.backend, 'claude') AS backend
       FROM run_usage u
       LEFT JOIN runs r ON r.id = u.run_id
       WHERE u.run_id = ${sq(runId)};`,
    )[0];
    const thisCost = Number(runRow?.total_cost_usd);
    const backend = runRow?.backend || null;
    if (Number.isFinite(thisCost) && thisCost > 0 && backend) {
      const peerRows = dbQuery(`
        SELECT u.total_cost_usd
        FROM run_usage u
        LEFT JOIN runs r ON r.id = u.run_id
        WHERE u.run_id != ${sq(runId)}
          AND COALESCE(r.backend, 'claude') = ${sq(backend)}
          AND u.total_cost_usd IS NOT NULL AND u.total_cost_usd > 0;
      `);
      const peers = peerRows
        .map((r) => Number(r.total_cost_usd))
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b);
      if (peers.length > 0) {
        const mid = peers.length === 1
          ? peers[0]
          : (peers.length % 2
              ? peers[(peers.length - 1) / 2]
              : (peers[peers.length / 2 - 1] + peers[peers.length / 2]) / 2);
        insights.push({
          kind: 'cost',
          this_run_usd: thisCost,
          median_usd: mid,
          sample_n: peers.length,
          backend,
        });
      }
    }
  } catch (e) {
    console.error('closer-insights cost calc error:', e.message);
  }

  // ── 3. scout-missed-coverage ──
  // manifest.queries[].promotions counts how many of that scout's
  // candidates were promoted into the manifest. A zero means the scout
  // returned nothing useful. We surface up to two — the first is the
  // headline, a second optional one keeps the closer compact (the
  // brief caps at 3 insights total; this entry is itself one of the 3).
  try {
    const candidateRowsRaw = await safeRead(path.join(DIGEST, runId, 'candidates.ndjson'));
    const candidateCountByScout = new Map();
    if (candidateRowsRaw) {
      for (const line of candidateRowsRaw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (!row?.scout_id) continue;
          const count = Array.isArray(row.payload)
            ? row.payload.filter((c) => c && typeof c === 'object').length
            : 0;
          candidateCountByScout.set(row.scout_id, count);
        } catch {}
      }
    }
    const queries = manifest.queries || [];
    if (queries.length > 0) {
      const missed = queries
        .filter((q) => {
          if (!q?.scout_id) return false;
          const returned = candidateCountByScout.has(q.scout_id)
            ? candidateCountByScout.get(q.scout_id)
            : Number.isFinite(Number(q.candidates_returned))
              ? Number(q.candidates_returned)
              : null;
          if (returned != null) return returned === 0;
          return (Number(q.promotions) || 0) === 0;
        })
        .map((q) => ({
          scout_id: q.scout_id,
          query: q.query || null,
          flavor: q.flavor || null,
          profile: q.profile || null,
          candidates_returned: candidateCountByScout.has(q.scout_id)
            ? candidateCountByScout.get(q.scout_id)
            : q.candidates_returned ?? null,
        }));
      // Only surface the insight when at least one scout missed; an
      // empty array is more cognitive load than signal.
      if (missed.length > 0) {
        insights.push({
          kind: 'missed_coverage',
          scouts: missed.slice(0, 4),
          total_scouts: queries.length,
          missed_count: missed.length,
        });
      }
    }
  } catch (e) {
    console.error('closer-insights missed-coverage calc error:', e.message);
  }

  // Cap at 3 — the closer is a glance surface, not a dashboard. The
  // ordering above matches the Phase 3 lock so the most cognitively
  // valuable insight lands first.
  const payload = { runId, ready: true, insights: insights.slice(0, 3) };
  CLOSER_INSIGHTS_CACHE.set(runId, { ts: Date.now(), payload });
  return payload;
}

// Step 3.4 — scout × approval-rate aggregation.
//
// Live chips in the run panel currently colour themselves by raw
// scout-emitted confidence. That number reflects what the scout *thought*
// about a candidate, not whether the user later approved it. This builds
// the loop the other way: for each scout, count how many of its past
// landings were approved vs rejected, and let the chip render reflect that
// historical signal.
//
// Phase 3 lock (Step 3.1):
//   - Identity: the scout is keyed by its `query` string (durable across
//     runs); fall back to `scout_id` for legacy logs that don't carry a
//     query in the candidate payload.
//   - Threshold: N = 5 verdicts (approved + rejected). Below that the
//     binary rate is too noisy — chip falls back to cold-start.
//   - Ship `(scout, all-confidences)` first; per-confidence-bucket
//     subdivision is the locked follow-up only if data density supports it.
//
// Source data: walk every `digest/runs/<runId>/run.log` and parse
// candidate events. Each event tells us `(scout_key, run_id, source_key)`.
// Join against `gem_status` for the verdict (approved | rejected |
// shortlist | null). Aggregate per scout_key.
//
// Cache: 5-minute TTL in-process. Invalidated immediately when
// `setGemStatus` writes — that's the only operation that changes the
// numerator/denominator from the viewer side.
const SCOUT_APPROVAL_CACHE_MS = 5 * 60_000;
const SCOUT_APPROVAL_THRESHOLD = 5;
let scoutApprovalCache = null;
let scoutApprovalInFlight = null;

function invalidateScoutApprovalCache() {
  scoutApprovalCache = null;
}

function normalizeScoutKey(payload) {
  // Query is the durable identifier — "site:borger.dk form" means the
  // same intent in every run. scout_id ("wave1-1") only carries identity
  // within a single run, so it's the legacy fallback. Trim+collapse
  // whitespace so trivial query variations don't fragment the bucket.
  const q = typeof payload?.query === 'string' ? payload.query.trim().replace(/\s+/g, ' ') : '';
  if (q) return q;
  const sid = typeof payload?.scout_id === 'string' ? payload.scout_id.trim() : '';
  return sid || null;
}

async function computeScoutApprovalRates() {
  const dirs = await fs.readdir(DIGEST).catch(() => []);
  // landings[scoutKey] = Map<runId, Set<source_key>>
  const landings = new Map();

  for (const runId of dirs) {
    if (!runId || runId.startsWith('.')) continue;
    const logPath = path.join(DIGEST, runId, 'run.log');
    const raw = await safeRead(logPath);
    if (!raw) continue;
    // Skip flat-text legacy logs quickly — they have no structured
    // candidate events to mine.
    if (!raw.includes('"type":"candidate"')) continue;
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line || line[0] !== '{') continue;
      if (line.indexOf('"type":"candidate"') === -1) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (!ev || ev.type !== 'candidate') continue;
      const p = ev.payload || {};
      const sourceKey = p.source_key || null;
      if (!sourceKey) continue;
      const scoutKey = normalizeScoutKey(p);
      if (!scoutKey) continue;
      let perRun = landings.get(scoutKey);
      if (!perRun) {
        perRun = new Map();
        landings.set(scoutKey, perRun);
      }
      let perRunKeys = perRun.get(runId);
      if (!perRunKeys) {
        perRunKeys = new Set();
        perRun.set(runId, perRunKeys);
      }
      perRunKeys.add(sourceKey);
    }
  }

  if (landings.size === 0) {
    return { rates: {}, threshold: SCOUT_APPROVAL_THRESHOLD, computed_at: Date.now() };
  }

  // Collect every (run_id, source_key) we saw and resolve verdicts in a
  // single query. The result map is `${run_id}::${source_key} -> status`.
  const verdictMap = new Map();
  const sourceKeys = new Set();
  for (const perRun of landings.values()) {
    for (const keys of perRun.values()) {
      for (const sk of keys) sourceKeys.add(sk);
    }
  }
  if (sourceKeys.size > 0) {
    const inList = [...sourceKeys].map((k) => sq(k)).join(',');
    const rows = dbQuery(`
      SELECT g.source_key, gs.run_id, gs.status
      FROM gems g
      JOIN gem_status gs ON g.id = gs.gem_id
      WHERE g.source_key IN (${inList});
    `);
    for (const row of rows) {
      verdictMap.set(`${row.run_id}::${row.source_key}`, row.status);
    }
  }

  const rates = {};
  for (const [scoutKey, perRun] of landings.entries()) {
    let landed = 0;
    let approved = 0;
    let rejected = 0;
    let shortlist = 0;
    let untriaged = 0;
    for (const [runId, keys] of perRun.entries()) {
      for (const sk of keys) {
        landed += 1;
        const status = verdictMap.get(`${runId}::${sk}`) || null;
        if (status === 'approved')      approved += 1;
        else if (status === 'rejected') rejected += 1;
        else if (status === 'shortlist') shortlist += 1;
        else                             untriaged += 1;
      }
    }
    const sample_n = approved + rejected;
    const rate = sample_n > 0 ? approved / sample_n : null;
    rates[scoutKey] = {
      landed,
      approved,
      rejected,
      shortlist,
      untriaged,
      sample_n,
      rate,
    };
  }
  return { rates, threshold: SCOUT_APPROVAL_THRESHOLD, computed_at: Date.now() };
}

async function getScoutApprovalRates() {
  if (scoutApprovalCache && Date.now() - scoutApprovalCache.computed_at < SCOUT_APPROVAL_CACHE_MS) {
    return scoutApprovalCache;
  }
  // De-dupe overlapping callers — the first request does the walk, the
  // rest await the same promise.
  if (scoutApprovalInFlight) return scoutApprovalInFlight;
  scoutApprovalInFlight = (async () => {
    try {
      const payload = await computeScoutApprovalRates();
      scoutApprovalCache = payload;
      return payload;
    } finally {
      scoutApprovalInFlight = null;
    }
  })();
  return scoutApprovalInFlight;
}

// Step 2.1 — proactive GitHub rate-limit poll. Shells out to `gh api
// rate_limit` and caches the result for 30s so a chatty panel doesn't
// fork the CLI for every status repaint. Returns the standard payload
// shape: { search: {limit, remaining, reset}, core: {...}, fetchedAt }.
let ghRateLimitCache = null;
let ghRateLimitInFlight = null;
const GH_RATE_LIMIT_CACHE_MS = 30_000;
async function getGithubRateLimit() {
  const now = Date.now();
  if (ghRateLimitCache && now - ghRateLimitCache.fetchedAt < GH_RATE_LIMIT_CACHE_MS) {
    return ghRateLimitCache;
  }
  if (ghRateLimitInFlight) return ghRateLimitInFlight;
  ghRateLimitInFlight = (async () => {
    try {
      const raw = await new Promise((resolve, reject) => {
        const child = spawn('gh', ['api', 'rate_limit'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (b) => (stdout += b.toString('utf-8')));
        child.stderr.on('data', (b) => (stderr += b.toString('utf-8')));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve(stdout);
          else reject(new Error(stderr.trim() || `gh api rate_limit exited ${code}`));
        });
      });
      const json = JSON.parse(raw);
      const out = {
        search: json?.resources?.search || null,
        core:   json?.resources?.core   || null,
        graphql: json?.resources?.graphql || null,
        fetchedAt: Date.now(),
      };
      ghRateLimitCache = out;
      return out;
    } finally {
      ghRateLimitInFlight = null;
    }
  })();
  return ghRateLimitInFlight;
}

function parseStreamLine(raw) {
  const line = raw.trim();
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

// Step 2.2 picker registry — single source of truth for model options.
// Every picker ID in MODEL_OPTIONS resolves to either a Claude CLI --model
// argument or a Codex {model, reasoning} pair. The frontend reads this
// table over GET /api/model-options so the UI and the launcher never
// drift apart.
const MODEL_OPTIONS = Object.freeze({
  'sonnet-4.6':     { label: 'Sonnet 4.6',     backend: 'claude', claudeArg: 'sonnet' },
  'opus-4.8':       { label: 'Opus 4.8',       backend: 'claude', claudeArg: 'claude-opus-4-8' },
  'opus-4.8-1m':    { label: 'Opus 4.8 (1M)',  backend: 'claude', claudeArg: 'claude-opus-4-8[1m]' },
  'haiku-4.5':      { label: 'Haiku 4.5',      backend: 'claude', claudeArg: 'haiku' },
  'gpt-5.5/high':   { label: 'gpt-5.5/high',   backend: 'codex',  codex: { model: 'gpt-5.5', reasoning: 'high'  } },
  'gpt-5.5/xhigh':  { label: 'gpt-5.5/xhigh',  backend: 'codex',  codex: { model: 'gpt-5.5', reasoning: 'xhigh' } },
  'gpt-5.4/medium': { label: 'gpt-5.4/medium', backend: 'codex',  codex: { model: 'gpt-5.4', reasoning: 'medium'} },
  'gpt-5.4/high':   { label: 'gpt-5.4/high',   backend: 'codex',  codex: { model: 'gpt-5.4', reasoning: 'high'  } },
});

// Allowed picker IDs per role, per backend. Mixing providers across roles
// is not supported in Phase 2 (single runtime per hunt — see
// docs/v2-decisions/budget-and-picker.md).
const ROLE_OPTIONS = Object.freeze({
  claude: {
    orchestrator: ['sonnet-4.6', 'opus-4.8', 'opus-4.8-1m'],
    scouts:       ['sonnet-4.6', 'haiku-4.5'],
    synthesis:    ['opus-4.8', 'opus-4.8-1m', 'sonnet-4.6'],
  },
  codex: {
    orchestrator: ['gpt-5.5/high', 'gpt-5.5/xhigh'],
    scouts:       ['gpt-5.4/medium', 'gpt-5.4/high'],
    synthesis:    ['gpt-5.5/xhigh', 'gpt-5.5/high'],
  },
});

// Preset → role trio. Clicking a preset chip in the UI writes these IDs
// into the three role pickers; the budget split lives separately on the
// BudgetTracker. Light keeps synth on Sonnet because the $2 synth budget
// can't fit an Opus pass — "Sonnet for cost-conscious hunts" per the doc.
const PRESET_MODEL_DEFAULTS = Object.freeze({
  claude: {
    light:    { orchestrator: 'sonnet-4.6', scouts: 'haiku-4.5',  synthesis: 'sonnet-4.6' },
    balanced: { orchestrator: 'sonnet-4.6', scouts: 'sonnet-4.6', synthesis: 'opus-4.8'   },
    heavy:    { orchestrator: 'opus-4.8',   scouts: 'sonnet-4.6', synthesis: 'opus-4.8'   },
  },
  codex: {
    light:    { orchestrator: 'gpt-5.5/high',  scouts: 'gpt-5.4/medium', synthesis: 'gpt-5.5/high'  },
    balanced: { orchestrator: 'gpt-5.5/high',  scouts: 'gpt-5.4/medium', synthesis: 'gpt-5.5/xhigh' },
    heavy:    { orchestrator: 'gpt-5.5/xhigh', scouts: 'gpt-5.4/high',   synthesis: 'gpt-5.5/xhigh' },
  },
});

// resolveRoleModels(backend, preset, override) — turns the request into the
// final per-role picker-ID trio. Override values must appear in
// ROLE_OPTIONS[backend][role]; invalid IDs fall back to the preset default
// (the launcher never crashes on a typo'd model).
function resolveRoleModels(backend, preset, override = {}) {
  const presetTable = PRESET_MODEL_DEFAULTS[backend] || PRESET_MODEL_DEFAULTS.claude;
  const defaults = presetTable[preset] || presetTable.balanced;
  const allowed = ROLE_OPTIONS[backend] || ROLE_OPTIONS.claude;
  const pick = (role) => {
    const want = override[role];
    if (want && allowed[role].includes(want)) return want;
    return defaults[role];
  };
  return {
    orchestrator: pick('orchestrator'),
    scouts:       pick('scouts'),
    synthesis:    pick('synthesis'),
  };
}

function claudeArgFor(pickerId) {
  return MODEL_OPTIONS[pickerId]?.claudeArg || pickerId;
}

function codexPairFor(pickerId, fallback) {
  return MODEL_OPTIONS[pickerId]?.codex || fallback;
}

function resolveCodexCommand() {
  if (process.env.CODEX_CLI) return process.env.CODEX_CLI;
  try {
    const found = execSync('command -v codex', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch {}
  return path.join(process.env.HOME || '', '.local', 'bin', 'codex');
}

function normalizeToolPath(rawPath = process.env.PATH || '') {
  const home = process.env.HOME || '';
  const candidates = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    '/Applications/Codex.app/Contents/Resources',
    home && path.join(home, '.local', 'bin'),
    home && path.join(home, '.volta', 'bin'),
    home && path.join(home, '.bun', 'bin'),
    home && path.join(home, 'Library', 'pnpm'),
  ].filter(Boolean);
  const parts = String(rawPath || '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  return [...new Set([...candidates, ...parts])].join(':');
}

function applyPromptReplacements(template, replacements) {
  let prompt = template;
  for (const [key, value] of Object.entries(replacements)) {
    prompt = prompt.replaceAll(`{{${key}}}`, String(value));
  }
  return prompt;
}

// Per-token partial-message events drive the live "typing" UI in the run
// panel. Headless / overnight runs have no watcher, and the per-token stdout
// volume they create is the prime back-pressure suspect behind the setup wedge
// (CL3). Default on for interactive UX; the overnight runner sets
// REPO_HUNTER_STREAM_PARTIALS=0 to drop the flag and shrink the stdout stream.
const INCLUDE_PARTIAL_MESSAGES = process.env.REPO_HUNTER_STREAM_PARTIALS !== '0';

// Setup watchdog deadline (CL3 / Codex C9). A healthy run leaves the `setup`
// phase within a couple of minutes; if it has not, it is wedged. 0 disables.
const SETUP_WATCHDOG_MS = Number(process.env.REPO_HUNTER_SETUP_WATCHDOG_MS ?? 8 * 60_000);

function buildClaudeLaunch(prompt, { orchestratorPickerId, scoutBudgetUsd }) {
  // The SDK's --max-budget-usd is now the per-pool cap, not a single
  // run-wide ceiling. We pass the scout pool here; the synth pass is
  // a separate child process with its own --max-budget-usd. That
  // separation is what makes "never silently downgrade synthesis"
  // structural — see docs/v2-decisions/budget-and-picker.md.
  const claudeArg = claudeArgFor(orchestratorPickerId);
  return {
    command: 'claude',
    args: [
      '--print',
      '--verbose',                          // required by --output-format=stream-json
      '--output-format', 'stream-json',
      ...(INCLUDE_PARTIAL_MESSAGES ? ['--include-partial-messages'] : []),
      '--permission-mode', 'bypassPermissions',
      '--max-budget-usd', String(scoutBudgetUsd),
      '--model', claudeArg,
      '--no-session-persistence',
      prompt,
    ],
    modelLabel: orchestratorPickerId,
    summarizeEvent: summarizeStreamEvent,
    captureUsage: captureUsageFromResult,
    timeoutMs: null,
  };
}

// Second-phase invocation. Spawned by the server after the orchestrator
// exits — uses the reserved synth_budget and the user's chosen synthesis
// model. The reservation guarantees this call gets to run on the picked
// model even if scout overran its own pool: scout cannot eat the synth
// pool because they're separate processes with separate caps.
function buildSynthLaunch(prompt, { synthPickerId, synthBudgetUsd }) {
  const claudeArg = claudeArgFor(synthPickerId);
  return {
    command: 'claude',
    args: [
      '--print',
      '--verbose',
      '--output-format', 'stream-json',
      ...(INCLUDE_PARTIAL_MESSAGES ? ['--include-partial-messages'] : []),
      '--permission-mode', 'bypassPermissions',
      '--max-budget-usd', String(synthBudgetUsd),
      '--model', claudeArg,
      '--no-session-persistence',
      prompt,
    ],
    modelLabel: synthPickerId,
    summarizeEvent: summarizeStreamEvent,
    captureUsage: captureUsageFromResult,
    timeoutMs: null,
  };
}

function buildCodexLaunch(prompt, { orchestratorPair }) {
  return {
    command: resolveCodexCommand(),
    args: [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--ephemeral',
      '--ignore-user-config',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model', orchestratorPair.model,
      '-c', `model_reasoning_effort="${orchestratorPair.reasoning}"`,
      '-C', ROOT,
      prompt,
    ],
    modelLabel: `${orchestratorPair.model}/${orchestratorPair.reasoning}`,
    summarizeEvent: summarizeCodexEvent,
    captureUsage: captureUsageFromCodexEvent,
    timeoutMs: CODEX_RUN_TIMEOUT_MS,
  };
}

// Stderr-line classifier (Session 2 feature 5, extended).
//
// Three classes, picked top-down:
//   1. SUPPRESSED  — lines the user can't act on AND that fire dozens
//      of times per run. Dropped before they ever reach the terminal.
//      Codex's "failed to load skill" pre-flight is the canonical case:
//      Codex can load large skill directories on every session start and
//      every sub-agent spawn
//      (so ~10 noise lines × every scout). The rejected skills never
//      enter the model context — they cost zero tokens — but they
//      drown out the actual run signal. Truly useless for the captain.
//   2. TRANSIENT   — recoverable warnings: the run kept going, the user
//      probably doesn't need them, but they're rare enough to keep as a
//      quiet inline notice in case of debugging.
//   3. ERROR       — everything else. The real-error channel stays loud.
const SUPPRESSED_STDERR_PATTERNS = [
  // Codex local skill-loading pre-flight noise. Fires per session and
  // per sub-agent spawn — 10+ lines × every scout = wall of irrelevance.
  /codex_core::session: failed to load skill/i,
];
const TRANSIENT_STDERR_PATTERNS = [
  // Cache TTL renewal failures bubble up from a few different tools.
  /cache.{0,8}TTL/i,
  /failed to renew cache/i,
  // Skill-loading skips (Claude side; framework continues with the
  // remaining skills).
  /skipping skill .* (invalid|unsupported)/i,
];
function isSuppressedStderr(text) {
  return SUPPRESSED_STDERR_PATTERNS.some((re) => re.test(text));
}
function isTransientStderr(text) {
  return TRANSIENT_STDERR_PATTERNS.some((re) => re.test(text));
}

function summarizeStderrLine(line, backend, run) {
  const text = line.trim();
  if (!text) return [];
  // Drop fully-suppressed noise before any backend-specific branches —
  // these lines don't deserve even a quiet notice slot.
  if (isSuppressedStderr(text)) return [];
  if (backend === 'codex') {
    if (text === 'Reading additional input from stdin...') return [];
    if (/nul byte found|NUL byte|CreateProcess.*Rejected/i.test(text)) {
      return [makeEvent(EV.NOTICE, {
        severity: 'warn',
        source: 'stderr',
        text: 'Codex rejected one malformed shell command containing an invisible NUL byte. The run can continue from saved checkpoints.',
        raw: text.slice(0, 300),
      })];
    }
    if (/collab spawn failed: agent thread limit reached|agent thread limit reached/i.test(text)) {
      return [makeEvent(EV.NOTICE, {
        severity: 'warn',
        source: 'stderr',
        text: 'Codex hit the local subagent limit, so an extra scout was skipped. Already-running scouts can continue.',
        raw: text.slice(0, 300),
      })];
    }
  }
  if (isTransientStderr(text)) {
    return [makeEvent(EV.NOTICE, {
      severity: 'transient',
      source: 'stderr',
      text: text.slice(0, 240),
    })];
  }
  return [makeEvent(EV.ERROR, { source: 'stderr', text: text.slice(0, 300) })];
}

// Route a single per-turn usage record through the budget tracker and
// emit the right notice/file side-effects when thresholds cross. Called
// from the orchestrator's stdout pipeline and (later) the synth child's.
// Codex usage carries no cost number — total_cost_usd is null there, so
// applyCost(null) silently does nothing and Codex falls back to the
// wall-clock timeout as its primary safety net.
async function routeUsageToBudget(backend, usage, runState) {
  if (!runState?.tracker || !usage) return;
  const cost = usage.total_cost_usd;
  if (cost == null || !Number.isFinite(cost) || cost <= 0) {
    // No cost in this turn — keep the marker fresh anyway so the panel
    // can show non-cost fields advance (turn counts, tokens).
    await refreshBudgetMarker(backend, runState);
    return;
  }
  const transitions = runState.tracker.applyCost(cost);
  // Snapshot ONCE for all of: wind-down file, marker refresh, transition
  // notices. Keeps the four files in lockstep so a watcher reading any
  // one of them sees the same numbers.
  const snap = runState.tracker.snapshot();
  for (const t of transitions) {
    if (t.type === 'winddown') {
      await writeRunBudgetFile(backend, { ...snap, signal: 'winddown' });
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'warn',
        source: 'budget',
        signal: 'winddown',
        text: `budget wind-down — scout at $${snap.scout_spent_usd.toFixed(2)} of $${snap.scout_budget_usd} (${Math.round(WINDDOWN_THRESHOLD * 100)}%); stop spawning new scouts`,
        budget: snap,
      }));
    } else if (t.type === 'scout_cap') {
      await writeRunBudgetFile(backend, { ...snap, signal: 'scout_cap' });
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'warn',
        source: 'budget',
        signal: 'scout_cap',
        text: `scout budget exhausted — $${snap.scout_spent_usd.toFixed(2)} of $${snap.scout_budget_usd}; finishing in-flight scout and pivoting to synthesis`,
        budget: snap,
      }));
    } else if (t.type === 'hard_cap') {
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'error',
        source: 'budget',
        signal: 'hard_cap',
        text: `hard cap hit — total $${snap.total_spent_usd.toFixed(2)} of $${snap.hard_cap_usd}; terminating`,
        budget: snap,
      }));
      // Kill the active child — orchestrator or synth, whichever is
      // currently spending. SDK's --max-budget-usd is the SDK-level
      // backstop, this is the server-level one.
      const active = runState.phaseSlot === 'synthesis'
        ? runState.synthChild
        : runState.child;
      try { active?.kill('SIGTERM'); } catch {}
    }
  }
  // Step 2.3 — soft cost cap. Independent of the BudgetTracker transitions;
  // checked against the same authoritative spend snapshot. Fires its own
  // notice + flips runState.costCapStopped so the exit handler can stamp
  // 'cap-stopped' onto the closer card. We send an 80% heads-up once before
  // the kill so the captain can intervene (raise cap, pause, let it finish).
  const cap = runState.costCapUsd;
  if (cap != null && cap > 0 && !runState.costCapStopped) {
    const total = Number(snap.total_spent_usd) || 0;
    if (!runState.capWarnFired && total >= cap * 0.8 && total < cap) {
      runState.capWarnFired = true;
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'warn',
        source: 'budget',
        signal: 'cost_cap_warn',
        text: `cost cap warning — $${total.toFixed(2)} of $${cap.toFixed(2)} (${Math.round((total / cap) * 100)}%); raise the cap or expect auto-stop`,
        budget: snap,
        cap_usd: cap,
      }));
    }
    if (total >= cap) {
      runState.costCapStopped = true;
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'error',
        source: 'budget',
        signal: 'cost_cap_stop',
        text: `cost cap reached — $${total.toFixed(2)} of $${cap.toFixed(2)}; auto-stopping`,
        budget: snap,
        cap_usd: cap,
      }));
      // Drop a paused.json so resume picks up the original config (depth,
      // preset, picker trio) instead of falling back to defaults. The
      // closer card's "raise cap & resume" hits the same resume endpoint
      // as a normal paused run.
      try {
        await fs.writeFile(
          path.join(DIGEST, runState.runId, 'paused.json'),
          JSON.stringify({
            paused_at: new Date().toISOString(),
            backend,
            config: runState.config,
            cap_stopped: true,
            cap_usd: cap,
          }, null, 2),
        );
      } catch {
        // Best-effort — without the sentinel, resume falls back to
        // defaults (still recoverable, just less faithful to the original
        // config). The cap-stop notice above is the user-visible truth.
      }
      const active = runState.phaseSlot === 'synthesis'
        ? runState.synthChild
        : runState.child;
      try { active?.kill('SIGTERM'); } catch {}
    }
  }
  await refreshBudgetMarker(backend, runState);
}

function normalizeSearchBackend(value) {
  const v = String(value || '').trim().toLowerCase();
  return ['github', 'web', 'hybrid'].includes(v) ? v : null;
}

function publicRoute(route) {
  if (!route) return null;
  return {
    mode: route.mode,
    backend: route.backend,
    profile: route.profile || null,
    confidence: route.confidence ?? null,
    signals_matched: route.signals_matched || [],
    fallback_reason: route.fallback_reason || null,
    reason: route.reason || null,
  };
}

function manualRoute(topic, backend, reason) {
  return {
    topic,
    mode: 'manual',
    backend,
    profile: null,
    confidence: null,
    signals_matched: [],
    fallback_reason: null,
    reason,
  };
}

function classifyTopicWithHuntTools(topic) {
  const huntToolsBin = path.join(ROOT, 'scripts', 'hunt-tools.mjs');
  const result = spawnSync('node', [huntToolsBin, 'classify-topic', '--topic', topic], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    const msg = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`;
    return {
      backend: 'github',
      profile: 'skills',
      confidence: 0.45,
      signals_matched: ['classifier-error'],
      fallback_reason: `classifier_failed:${msg.split('\n')[0].slice(0, 120)}`,
    };
  }
  try {
    const route = JSON.parse(result.stdout);
    const backend = normalizeSearchBackend(route.backend) || 'github';
    return {
      backend,
      profile: route.profile || (backend === 'web' ? 'domain-content' : 'skills'),
      confidence: Number.isFinite(Number(route.confidence)) ? Number(route.confidence) : null,
      signals_matched: Array.isArray(route.signals_matched) ? route.signals_matched : [],
      fallback_reason: route.fallback_reason || null,
    };
  } catch (err) {
    return {
      backend: 'github',
      profile: 'skills',
      confidence: 0.45,
      signals_matched: ['classifier-parse-error'],
      fallback_reason: `classifier_parse_failed:${err.message}`,
    };
  }
}

function resolveTopicRoute(rawTopic) {
  let topic = (rawTopic || '').trim() || 'skills-hunt';
  const backendPrefix = /^BACKEND=(web|github|hybrid)\s*:\s*/i.exec(topic);
  if (backendPrefix) {
    const backend = backendPrefix[1].toLowerCase();
    topic = topic.slice(backendPrefix[0].length).trim() || 'skills-hunt';
    return manualRoute(topic, backend, `BACKEND=${backend} prefix`);
  }

  const envBackend = normalizeSearchBackend(process.env.REPO_HUNTER_SEARCH_BACKEND);
  if (envBackend) {
    return manualRoute(topic, envBackend, 'REPO_HUNTER_SEARCH_BACKEND env');
  }

  const classified = classifyTopicWithHuntTools(topic);
  return {
    topic,
    mode: 'auto',
    reason: 'classify-topic',
    ...classified,
  };
}

function routeNoticeText(route) {
  if (!route) return '';
  if (route.mode === 'manual') {
    return `Manually routed: ${route.backend}${route.reason ? ` (${route.reason})` : ''}`;
  }
  const label = `${route.backend}${route.profile ? ` + ${route.profile}` : ''}`;
  if (route.fallback_reason === 'low_confidence_default') {
    return `Auto-routed: ${label} (low confidence; fallback)`;
  }
  const confidence = route.confidence != null ? `, confidence ${Number(route.confidence).toFixed(2)}` : '';
  const low = route.confidence != null && Number(route.confidence) < 0.75 ? 'low confidence, ' : '';
  return `Auto-routed: ${label} (${low}${confidence.replace(/^, /, '')})`;
}

// Pre-compile assignments for web/hybrid runs. Spawns hunt-tools.mjs
// synchronously so the orchestrator child boots with a ready assignments.json.
// Keeps backend selection out of the model's hands. Throws on failure so
// the caller can decide whether to fall back to the orchestrator-driven path.
async function precompileAssignments(runId, { searchBackend, routeProfile, topic, depth, preset, backend }) {
  const runDir = path.join(ROOT, 'digest', 'runs', runId);
  await fs.mkdir(runDir, { recursive: true });
  const huntToolsBin = path.join(ROOT, 'scripts', 'hunt-tools.mjs');

  const runHuntTool = (cmd, extraArgs = []) => {
    const result = spawnSync('node', [huntToolsBin, cmd,
      '--run-id', runId,
      '--topic', topic,
      '--depth', depth,
      '--preset', preset,
      '--backend', backend,
      ...extraArgs,
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8' });
    if (result.status !== 0) {
      const msg = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`;
      throw new Error(`${cmd}: ${msg.split('\n')[0]}`);
    }
    return result.stdout.trim();
  };

  const profileArgs = routeProfile ? ['--profile', routeProfile] : [];

  if (searchBackend === 'web') {
    runHuntTool('compile-assignments-web', profileArgs);
  } else if (searchBackend === 'hybrid') {
    // Hybrid: 3 web + 2 github, web first because web is the typical
    // primary intent when a hybrid backend is chosen explicitly.
    runHuntTool('compile-assignments-web', profileArgs);
    const webPath = path.join(runDir, 'assignments.json');
    const webJson = await fs.readFile(webPath, 'utf-8');
    runHuntTool('compile-assignments', profileArgs);
    const ghJson = await fs.readFile(webPath, 'utf-8');
    const web = JSON.parse(webJson);
    const gh = JSON.parse(ghJson);
    const merged = {
      ...gh,
      search_backend: 'hybrid',
      profiles_used: [...new Set([...(gh.profiles_used || []), ...(web.profiles_used || [])])],
      assignments: [...(web.assignments || []).slice(0, 3), ...(gh.assignments || []).slice(0, 2)],
    };
    await fs.writeFile(webPath, JSON.stringify(merged, null, 2));
  }

  // Always run memory-packet + preflight after compile so the orchestrator
  // boots into a fully-prepared run dir.
  runHuntTool('memory-packet');
  spawnSync('node', [huntToolsBin, 'preflight-assignments',
    '--run-id', runId, '--topic', topic, '--backend', backend,
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8' });
}

async function startRun({ topic, depth, preset, backend, models, budget, costCapUsd }) {
  if (!VALID_BACKENDS.has(backend)) {
    throw new Error('backend required: choose claude or codex');
  }
  const safeBackend = backend;
  // Per-backend concurrency: only the same backend gets a 409. A Claude
  // hunt and a Codex hunt are allowed to run side-by-side.
  if (activeRuns.has(safeBackend)) {
    throw new Error(`a ${safeBackend} run is already in progress`);
  }

  let safeTopic     = (topic   || '').trim() || 'skills-hunt';
  const safeDepth   = ['quick', 'standard', 'deep'].includes(depth)   ? depth   : 'standard';
  const safePreset  = ['light', 'balanced', 'heavy'].includes(preset) ? preset  : 'balanced';

  // Resolve the search route before any assignment work. Manual routes
  // (`BACKEND=...:` or REPO_HUNTER_SEARCH_BACKEND) skip the classifier;
  // ordinary launches call `hunt-tools classify-topic` and carry the
  // chosen backend/profile through env + precompile.
  const route = resolveTopicRoute(safeTopic);
  safeTopic = route.topic;
  const searchBackend = route.backend;

  // v2 budget split — scout pool + reserved synth pool + finish-in-flight
  // buffer. Per-role model picker (Step 2.2) feeds into `models`; legacy
  // preset selection still works when `models` is omitted. The synth pool
  // only buys anything if synthesis literally runs on the picked model,
  // so we stash both on runState and the second-phase spawn uses them.
  const roleModels = resolveRoleModels(safeBackend, safePreset, models || {});
  const resolvedBudget = resolveBudget(safePreset, budget || {});

  // Step 2.3 — soft per-run cost cap (auto-stop). Caller may pass a number;
  // otherwise the env default applies. Clamp to a sensible upper bound of
  // the resolved hard_cap_usd — a user-set soft cap above the hard cap can
  // never fire, so silently snap it down rather than letting the panel show
  // "0%" progress against an unreachable target.
  let resolvedCostCap = null;
  if (costCapUsd != null && costCapUsd !== '') {
    const n = Number(costCapUsd);
    if (Number.isFinite(n) && n > 0) resolvedCostCap = n;
  } else if (DEFAULT_COST_CAP_USD != null) {
    resolvedCostCap = DEFAULT_COST_CAP_USD;
  }
  if (resolvedCostCap != null && resolvedCostCap > resolvedBudget.hard_cap_usd) {
    resolvedCostCap = resolvedBudget.hard_cap_usd;
  }

  // For Codex, the prompt template's CODEX_*_MODEL placeholders get the
  // per-role values too. Falls back to the preset defaults if a role's
  // picker ID isn't a Codex one (e.g. a stale request).
  const codexOrchestrator = codexPairFor(roleModels.orchestrator, { model: 'gpt-5.5', reasoning: 'high' });
  const codexHunter       = codexPairFor(roleModels.scouts,       { model: 'gpt-5.4', reasoning: 'medium' });
  const codexSynthesizer  = codexPairFor(roleModels.synthesis,    { model: 'gpt-5.5', reasoning: 'xhigh' });

  // Generate the run timestamp here (seconds granularity so two backends
  // started in the same minute can't collide on digest/runs/<TS>/) and
  // hand it to the orchestrator via the REPO_HUNTER_RUN_TS env var (set
  // on the spawn() call below). The orchestrator reads it in step 9 with
  // `TS="${REPO_HUNTER_RUN_TS:-$(date +%Y-%m-%d-%H%M%S)}"`. We deliberately
  // do NOT inject it as a {{RUN_TS}} prompt placeholder anymore — that
  // path lived inside a self-referential conditional ("use X if X is not
  // the literal X") which broke after replaceAll substituted both sides
  // and silently caused the orchestrator to mint its own drifted timestamp.
  const runId = formatRunTimestamp(new Date());

  // Pre-compile assignments for web/hybrid runs. The orchestrator's setup
  // step previously did this itself via a shell conditional that read
  // REPO_HUNTER_SEARCH_BACKEND — but the model would occasionally skip
  // the conditional and fall through to the GitHub compile-assignments
  // path, producing GitHub queries for a web hunt and burning preflight
  // time only to declare no_viable_assignments. Doing it here makes
  // backend selection deterministic: by the time the orchestrator starts,
  // assignments.json already exists with the right shape. The env var
  // REPO_HUNTER_ASSIGNMENTS_PRECOMPILED tells the orchestrator to skip
  // its own compile call.
  let assignmentsPrecompiled = false;
  if (searchBackend === 'web' || searchBackend === 'hybrid') {
    try {
      await precompileAssignments(runId, {
        searchBackend,
        routeProfile: route.profile,
        topic: safeTopic,
        depth: safeDepth,
        preset: safePreset,
        backend: safeBackend,
      });
      assignmentsPrecompiled = true;
    } catch (err) {
      // Don't fatal-out — fall through to the legacy orchestrator-driven
      // path. The orchestrator's setup step still has the conditional.
      console.error(`pre-compile assignments failed (${err.message}); falling back to orchestrator path`);
    }
  }

  const template = await fs.readFile(safeBackend === 'codex' ? HUNT_CODEX_MD : HUNT_MD, 'utf-8');
  const prompt = applyPromptReplacements(template, {
    TOPIC: safeTopic,
    DEPTH: safeDepth,
    PRESET: safePreset,
    CODEX_ORCHESTRATOR_MODEL: codexOrchestrator.model,
    CODEX_ORCHESTRATOR_REASONING: codexOrchestrator.reasoning,
    CODEX_HUNTER_MODEL: codexHunter.model,
    CODEX_HUNTER_REASONING: codexHunter.reasoning,
    CODEX_SYNTHESIZER_MODEL: codexSynthesizer.model,
    CODEX_SYNTHESIZER_REASONING: codexSynthesizer.reasoning,
    CODEX_TIMEOUT_MINUTES: Math.round(CODEX_RUN_TIMEOUT_MS / 60_000),
  });

  const launch = safeBackend === 'codex'
    ? buildCodexLaunch(prompt, { orchestratorPair: codexOrchestrator })
    : buildClaudeLaunch(prompt, {
        orchestratorPickerId: roleModels.orchestrator,
        scoutBudgetUsd: resolvedBudget.scout_usd,
      });

  const startedAt = new Date().toISOString();
  const childEnv = {
    ...process.env,
    PATH: normalizeToolPath(process.env.PATH),
    REPO_HUNTER_RUN_TS: runId,
    // Server-driven synthesis is the v2 default for Claude — the
    // orchestrator skips its inline synth subagent and exits after
    // final_eval, then the server fires a second `claude --print`
    // child against the reserved synth pool. Codex still runs synth
    // inline today (Phase 4 will split that path too).
    REPO_HUNTER_SYNTH_VIA_SERVER: safeBackend === 'claude' ? '1' : '',
    REPO_HUNTER_SEARCH_BACKEND: searchBackend,
    REPO_HUNTER_ROUTE_MODE: route.mode,
    ...(route.profile ? { REPO_HUNTER_ROUTE_PROFILE: route.profile } : {}),
    ...(route.confidence != null ? { REPO_HUNTER_ROUTE_CONFIDENCE: String(route.confidence) } : {}),
    ...(route.fallback_reason ? { REPO_HUNTER_ROUTE_FALLBACK: route.fallback_reason } : {}),
    ...(route.signals_matched?.length ? { REPO_HUNTER_ROUTE_SIGNALS: route.signals_matched.join('|') } : {}),
    ...(assignmentsPrecompiled ? { REPO_HUNTER_ASSIGNMENTS_PRECOMPILED: '1' } : {}),
  };
  const child = spawn(launch.command, launch.args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    // REPO_HUNTER_RUN_TS is the source of truth for the orchestrator's
    // run timestamp. Step 9 of hunt.md / hunt.codex.md reads it via
    // `TS="${REPO_HUNTER_RUN_TS:-$(date +%Y-%m-%d-%H%M%S)}"` — the
    // launcher always sets it, the `date` fallback only fires for
    // manual CLI launches outside the viewer.
    env: childEnv,
  });

  const runState = {
    runId,
    config: {
      topic: safeTopic,
      depth: safeDepth,
      preset: safePreset,
      backend: safeBackend,
      model: launch.modelLabel,
      models: roleModels,
      route: publicRoute(route),
    },
    startedAt,
    pid: child.pid,
    events: [],                // structured events buffer (rolling, capped)
    child,
    status: 'running',         // running | paused | cancelling | exited
    // Per-stream parser context. Claude needs to map tool_use_id → tool name
    // so the matching tool_result lands as the right event type. Codex needs
    // to map spawn call ids and receiver thread ids back to scout labels.
    parserCtx: {
      toolByUseId: new Map(),
      pendingSpawns: new Map(),
      codexAgentLabels: new Map(),
    },
    modelLabel: launch.modelLabel,
    synthModel: roleModels.synthesis,
    phase: null,               // last known phase from state.json
    phaseHistory: [],           // [{phase, status, ts}] in arrival order
    lastEventAt: Date.now(),    // for heartbeat
    scoutsInFlight: 0,
    activeScoutIds: new Set(),
    activeScoutLabels: new Set(),
    candidatesCount: 0,
    // Budget accounting — v2's never-degrade-synthesis core. The
    // tracker accumulates total_cost_usd from every `result` event,
    // fires winddown / scout_cap / hard_cap transitions exactly once,
    // and exposes a snapshot for the marker / run-budget file.
    tracker: new BudgetTracker(resolvedBudget),
    childEnv,
    launchArgs: launch.args,
    phaseSlot: 'orchestrator', // 'orchestrator' | 'synthesis'
    synthChild: null,
    synthLaunched: false,
    // Step 2.3 — soft cap & auto-stop bookkeeping. costCapUsd is the
    // user-visible auto-stop threshold (null when no soft cap is set).
    // costCapStopped flips true the moment we SIGTERM the active child
    // because spend crossed the cap; the exit handler reads it to map
    // finalStatus → 'cap-stopped' so the closer card can speak specifically
    // ("auto-stopped at $X cap") rather than masquerading as a generic
    // 'cancelled'. capWarnFired prevents repeating the 80% warning.
    costCapUsd: resolvedCostCap,
    costCapStopped: false,
    capWarnFired: false,
  };
  activeRuns.set(safeBackend, runState);

  if (launch.timeoutMs) {
    runState.timeout = setTimeout(() => {
      const cur = activeRuns.get(safeBackend);
      if (!cur) return;
      cur.timedOut = true;
      emitEvent(safeBackend, makeEvent(EV.NOTICE, {
        severity: 'error',
        text: `${safeBackend} run exceeded ${Math.round(launch.timeoutMs / 60_000)} min; stopping`,
      }));
      try { cur.child.kill('SIGTERM'); } catch {}
    }, launch.timeoutMs);
  }

  // Cross-process marker — wrapper reads these on quit to show a
  // confirmation dialog and to enumerate all in-flight hunts. One file
  // per backend; the wrapper scans state/in-progress.*.json. The
  // `budget` block is the v2 addition: live scout/synth spend so the
  // Cmd+Q dialog and any future watcher can show "$0.42 of $11 used".
  // wrapper.swift reads named keys only, so adding fields is safe.
  writeInProgressMarker(safeBackend, {
    runId,
    pid: child.pid,
    started_at: startedAt,
    updated_at: startedAt,
    status: runState.status,
    phase: runState.phase,
    phase_slot: runState.phaseSlot,
    last_event_at: new Date(runState.lastEventAt).toISOString(),
    config: runState.config,
    server: {
      pid: process.pid,
      port: PORT,
      boot_id: SERVER_BOOT_ID,
      capabilities: SERVER_CAPABILITIES,
      git_head: GIT_HEAD,
      dirty_at_boot: GIT_DIRTY_AT_BOOT,
    },
    timeout_ms: launch.timeoutMs,
    budget: { ...runState.tracker.snapshot(), synth_model: runState.synthModel },
  });

  broadcast('start', { backend: safeBackend, runId, config: runState.config, startedAt, status: 'running', costCapUsd: runState.costCapUsd ?? null });

  // The launch event replaces the old "▶ launching:" log line. The run.log
  // header already records (backend, topic, depth, preset) — having a second
  // copy in the live stream was duplicate noise. Now the launch event carries
  // the fields in structured form for the panel header and nothing else.
  emitEvent(safeBackend, makeEvent(EV.LAUNCH, {
    runId,
    backend: safeBackend,
    topic: safeTopic,
    depth: safeDepth,
    preset: safePreset,
    model: launch.modelLabel,
    models: roleModels,
    route: publicRoute(route),
  }));

  emitEvent(safeBackend, makeEvent(EV.NOTICE, {
    severity: route.mode === 'auto' && route.fallback_reason ? 'warn' : 'info',
    source: 'routing',
    text: routeNoticeText(route),
    route: publicRoute(route),
  }));

  // Phase polling: state.json is the authoritative phase source. Watch for
  // changes during the run and emit PHASE events when the orchestrator's
  // mark-phase.sh writes new values. Polling beats fs.watch for portability.
  startPhaseWatcher(safeBackend, runId);

  // Setup watchdog (CL3 / Codex C9): a healthy run leaves the `setup` phase
  // within a couple of minutes (compile-assignments + memory-packet, then
  // wave1). If it is still in setup/null after the deadline it is wedged — the
  // classic no-run.log, $0-spent, phase=setup hang seen under nested launch.
  // Fail loudly and SIGTERM so the overnight runner classifies a partial and
  // stops, instead of wedging all night. (Complements the runner's passive
  // stall warnings, which warn but do not cancel.)
  if (SETUP_WATCHDOG_MS > 0) {
    runState.setupWatchdog = setTimeout(() => {
      const cur = activeRuns.get(safeBackend);
      if (!cur || cur.status !== 'running') return;
      if (cur.phase && cur.phase !== 'setup') return; // progressed — healthy
      emitEvent(safeBackend, makeEvent(EV.NOTICE, {
        severity: 'error',
        source: 'watchdog',
        text: `setup watchdog: still in '${cur.phase || 'setup'}' after ${Math.round(SETUP_WATCHDOG_MS / 60_000)} min with no phase progress — treating as a setup wedge and stopping`,
      }));
      cur.setupWedged = true;
      try { cur.child.kill('SIGTERM'); } catch {}
    }, SETUP_WATCHDOG_MS);
    runState.setupWatchdog.unref?.();
  }

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf-8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      try {
        const evt = parseStreamLine(raw);
        if (!evt) continue;
        // Capture the final usage block — persisted on exit.
        const usage = launch.captureUsage(evt);
        const cur = activeRuns.get(safeBackend);
        if (usage && cur) {
          cur.usage = {
            ...usage,
            duration_ms: usage.duration_ms ?? Date.now() - new Date(startedAt).getTime(),
          };
          appendRunUsageEvent(safeBackend, cur.usage, 'stream').catch(() => {});
          // Route per-turn cost through the v2 budget tracker. The
          // helper fires wind-down / scout-cap / hard-cap transitions
          // and refreshes the marker so wrapper.swift + UI see live
          // spend.
          routeUsageToBudget(safeBackend, usage, cur).catch(() => {});
        }
        const events = launch.summarizeEvent(evt, runState.parserCtx);
        for (const ev of events) emitEvent(safeBackend, ev);
      } catch (err) {
        noteDrainError(safeBackend, 'orchestrator', err);
      }
    }
  });

  let stderrBuffer = '';
  child.stderr.on('data', (chunk) => {
    stderrBuffer += chunk.toString('utf-8');
    let idx;
    while ((idx = stderrBuffer.indexOf('\n')) !== -1) {
      const raw = stderrBuffer.slice(0, idx);
      stderrBuffer = stderrBuffer.slice(idx + 1);
      for (const ev of summarizeStderrLine(raw, safeBackend, activeRuns.get(safeBackend))) {
        emitEvent(safeBackend, ev);
      }
    }
  });

  child.on('exit', async (code, signal) => {
    const stderrTail = stderrBuffer.trim();
    if (stderrTail) {
      for (const ev of summarizeStderrLine(stderrTail, safeBackend, activeRuns.get(safeBackend))) {
        emitEvent(safeBackend, ev);
      }
    }
    emitEvent(safeBackend, makeEvent(EV.EXIT, { code, signal: signal ?? null }));
    stopPhaseWatcher(safeBackend);
    const snapshot = activeRuns.get(safeBackend);
    if (snapshot) {
      if (snapshot.timeout) clearTimeout(snapshot.timeout);
      if (snapshot.setupWatchdog) clearTimeout(snapshot.setupWatchdog);
      await persistRunBackend(safeBackend);
      await persistRunTopic(safeBackend, snapshot.config.topic);
      if (snapshot.usage) await persistRunUsage(safeBackend, snapshot.usage);
    }

    // v2 synthesis trigger. For Claude, the orchestrator exits after
    // final_eval and the server fires a separate `claude --print`
    // child against the reserved synth pool. Conditions for skipping:
    //   - Codex backend (synthesis runs inline today; Phase 4)
    //   - DEPTH=quick (no synth pass)
    //   - Already paused/cancelling/hard-capped — finalize as normal
    //   - Cost-capped (Step 2.3) — the captain said "stop spending"; honor it
    //   - Synthesis already ran (defensive — shouldn't happen)
    const pausedExit = snapshot?.status === 'paused';
    const cancelling = snapshot?.status === 'cancelling';
    const hardCapped = snapshot?.tracker?.hardCapFired;
    const capStopped = !!snapshot?.costCapStopped;
    const shouldFireSynth =
      snapshot &&
      safeBackend === 'claude' &&
      !pausedExit &&
      !cancelling &&
      !hardCapped &&
      !capStopped &&
      !snapshot.synthLaunched &&
      snapshot.config.depth !== 'quick';

    if (shouldFireSynth) {
      try {
        await launchSynthesisPhase(safeBackend, snapshot, startedAt);
        // launchSynthesisPhase wires its own exit handler that finalizes
        // the run. Return early — orchestrator's finalize path is the
        // wrong one once we've handed off to synth.
        return;
      } catch (err) {
        emitEvent(safeBackend, makeEvent(EV.ERROR, {
          source: 'synth-launch',
          text: `failed to launch synthesis phase: ${err.message}`,
        }));
        // Fall through to the normal finalize path below.
      }
    }

    if (snapshot) {
      await persistRunLogs(safeBackend, snapshot.events, snapshot.config);
    }
    await clearInProgressMarker(safeBackend);
    await clearRunBudgetFile(safeBackend);
    // Map exit reason → closer status. The old code reported every
    // non-paused exit as 'completed' — a crash, OOM, or non-zero exit
    // would render the green "Hunt complete" closer card. Truth ranking:
    //   cost-cap auto-stopped  → cap-stopped (server-initiated soft-cap kill)
    //   paused-set-before-exit → paused (resume affordance)
    //   status was cancelling  → cancelled (user-initiated stop)
    //   signal-driven exit     → cancelled (SIGTERM, SIGKILL)
    //   non-zero exit code     → errored (crash, OOM, throw)
    //   else                   → completed
    // cap-stopped is ranked above 'cancelled' because the user-facing
    // closer should say "we stopped because of *your* cap" rather than
    // hiding the cap reason behind a generic cancellation. capStopped is
    // already in scope from the synthesis-trigger block above.
    const finalStatus =
      capStopped          ? 'cap-stopped'
      : pausedExit        ? 'paused'
      : cancelling        ? 'cancelled'
      : signal            ? 'cancelled'
      : code !== 0        ? 'errored'
      :                     'completed';
    broadcast('done', {
      backend: safeBackend,
      code,
      signal,
      durationMs: Date.now() - new Date(startedAt).getTime(),
      status: finalStatus,
      // Step 2.3 — when finalStatus is 'cap-stopped', the closer card needs
      // the cap value + total spend to explain the auto-stop in dollars.
      costCapUsd: snapshot?.costCapUsd ?? null,
      totalSpentUsd: snapshot?.tracker?.snapshot?.()?.total_spent_usd ?? null,
    });
    activeRuns.delete(safeBackend);
  });

  child.on('error', async (err) => {
    const cur = activeRuns.get(safeBackend);
    if (cur?.timeout) clearTimeout(cur.timeout);
    stopPhaseWatcher(safeBackend);
    emitEvent(safeBackend, makeEvent(EV.ERROR, { source: 'spawn', text: err.message }));
    broadcast('done', { backend: safeBackend, code: -1, error: err.message, status: 'errored' });
    await clearInProgressMarker(safeBackend);
    await clearRunBudgetFile(safeBackend);
    activeRuns.delete(safeBackend);
  });

  return runState;
}

// Spawn the synthesis pass as a separate `claude --print` child against
// the reserved synth_budget. This is the structural enforcement of
// "never silently downgrade synthesis": the synth model runs in its own
// process with its own --max-budget-usd cap, so a scout overrun cannot
// eat into it. If the synth budget is exhausted at start (because scout
// blew through both pools), we surface a loud error event and abort
// instead of running synth on a degraded budget.
async function launchSynthesisPhase(backend, runState, runStartedAt) {
  if (backend !== 'claude') return;  // codex inline path; Phase 4 splits it

  const synthModel = runState.synthModel;
  const synthBudget = runState.tracker.budget.synth_usd;

  if (!runState.tracker.synthReservationIntact()) {
    // Scout overran into the synth reservation. The strict-by-design
    // contract from the decision doc kicks in: no silent fallback. We
    // surface a clear error and finalize the run without synthesis.
    emitEvent(backend, makeEvent(EV.ERROR, {
      source: 'budget',
      signal: 'synth_reservation_breached',
      text: `synthesis aborted — scout overran ($${runState.tracker.scoutSpend.toFixed(2)} > scout budget $${runState.tracker.budget.scout_usd}); refusing to downgrade synth model`,
      budget: runState.tracker.snapshot(),
    }));
    await persistRunLogs(backend, runState.events, runState.config);
    await clearInProgressMarker(backend);
    await clearRunBudgetFile(backend);
    broadcast('done', {
      backend,
      code: 0,
      signal: null,
      durationMs: Date.now() - new Date(runStartedAt).getTime(),
      status: 'completed-without-synth',
    });
    activeRuns.delete(backend);
    return;
  }

  // Flip the tracker phase so any further cost-bearing turns charge
  // the synth pool, not scout.
  runState.tracker.enterSynthesis();
  runState.phaseSlot = 'synthesis';
  runState.synthLaunched = true;

  // Load the synth prompt template and substitute the run timestamp.
  const synthTemplatePath = path.join(ROOT, 'orchestrator', 'synth.md');
  let synthPrompt;
  try {
    const tpl = await fs.readFile(synthTemplatePath, 'utf-8');
    synthPrompt = applyPromptReplacements(tpl, {
      RUN_TS: runState.runId,
      TIMESTAMP: runState.runId,
    });
  } catch (e) {
    emitEvent(backend, makeEvent(EV.ERROR, {
      source: 'synth-launch',
      text: `synth.md template missing or unreadable: ${e.message}`,
    }));
    await persistRunLogs(backend, runState.events, runState.config);
    await clearInProgressMarker(backend);
    await clearRunBudgetFile(backend);
    broadcast('done', { backend, code: 1, status: 'errored' });
    activeRuns.delete(backend);
    return;
  }

  const launch = buildSynthLaunch(synthPrompt, {
    synthPickerId: synthModel,
    synthBudgetUsd: synthBudget,
  });
  const synthLabel = MODEL_OPTIONS[synthModel]?.label || synthModel;

  emitEvent(backend, makeEvent(EV.NOTICE, {
    severity: 'info',
    source: 'budget',
    signal: 'synth_start',
    text: `synthesis pass starting on ${synthLabel} with $${synthBudget} reserved`,
    model: synthModel,
    model_label: synthLabel,
    role: 'synthesis',
    budget: runState.tracker.snapshot(),
  }));

  const synthChild = spawn(launch.command, launch.args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: runState.childEnv,
  });
  runState.synthChild = synthChild;
  // Update the marker so wrapper.swift sees the new child's pid + model.
  await writeInProgressMarker(backend, {
    runId: runState.runId,
    pid: synthChild.pid,
    started_at: runState.startedAt,
    updated_at: new Date().toISOString(),
    config: runState.config,
    phase: 'synthesis',
    phase_slot: 'synthesis',
    status: runState.status,
    last_event_at: runState.lastEventAt ? new Date(runState.lastEventAt).toISOString() : null,
    server: {
      pid: process.pid,
      port: PORT,
      boot_id: SERVER_BOOT_ID,
      capabilities: SERVER_CAPABILITIES,
      git_head: GIT_HEAD,
      dirty_at_boot: GIT_DIRTY_AT_BOOT,
    },
    budget: { ...runState.tracker.snapshot(), synth_model: synthModel },
  });

  let synthBuffer = '';
  synthChild.stdout.on('data', (chunk) => {
    synthBuffer += chunk.toString('utf-8');
    let idx;
    while ((idx = synthBuffer.indexOf('\n')) !== -1) {
      const raw = synthBuffer.slice(0, idx);
      synthBuffer = synthBuffer.slice(idx + 1);
      try {
        const evt = parseStreamLine(raw);
        if (!evt) continue;
        const usage = launch.captureUsage(evt);
        const cur = activeRuns.get(backend);
        if (usage && cur) {
          cur.usage = {
            ...usage,
            duration_ms: usage.duration_ms ?? Date.now() - new Date(runStartedAt).getTime(),
          };
          appendRunUsageEvent(backend, cur.usage, 'synth-stream').catch(() => {});
          routeUsageToBudget(backend, usage, cur).catch(() => {});
        }
        const events = launch.summarizeEvent(evt, runState.parserCtx);
        for (const ev of events) emitEvent(backend, ev);
      } catch (err) {
        noteDrainError(backend, 'synthesis', err);
      }
    }
  });

  let synthStderr = '';
  synthChild.stderr.on('data', (chunk) => {
    synthStderr += chunk.toString('utf-8');
    let idx;
    while ((idx = synthStderr.indexOf('\n')) !== -1) {
      const raw = synthStderr.slice(0, idx);
      synthStderr = synthStderr.slice(idx + 1);
      for (const ev of summarizeStderrLine(raw, backend, activeRuns.get(backend))) {
        emitEvent(backend, ev);
      }
    }
  });

  synthChild.on('exit', async (code, signal) => {
    const tail = synthStderr.trim();
    if (tail) {
      for (const ev of summarizeStderrLine(tail, backend, activeRuns.get(backend))) {
        emitEvent(backend, ev);
      }
    }
    emitEvent(backend, makeEvent(EV.EXIT, { code, signal: signal ?? null, phase: 'synthesis' }));
    const snapshot = activeRuns.get(backend);

    // Synth overrun: ship whatever partial synthesis landed with a
    // loud warn notice. Never swap models.
    if (snapshot?.tracker) {
      const snap = snapshot.tracker.snapshot();
      if (snap.synth_spent_usd > snap.synth_budget_usd) {
        emitEvent(backend, makeEvent(EV.NOTICE, {
          severity: 'warn',
          source: 'budget',
          signal: 'synth_overrun',
          text: `synthesis exceeded reserved pool ($${snap.synth_spent_usd.toFixed(2)} > $${snap.synth_budget_usd}); shipping partial synthesis`,
          budget: snap,
        }));
      }
    }

    if (snapshot) {
      if (snapshot.usage) await persistRunUsage(backend, snapshot.usage);
      await persistRunLogs(backend, snapshot.events, snapshot.config);
    }
    await clearInProgressMarker(backend);
    await clearRunBudgetFile(backend);
    // Same truth-ranking as the orchestrator exit handler: cap-stopped →
    // cap-stopped, cancelling → cancelled, signal → cancelled, non-zero →
    // errored, else completed. Keeps the closer card honest for stops
    // that arrive during synth (Step 2.3 — cost-cap can fire mid-synth).
    const cancellingSynth = snapshot?.status === 'cancelling';
    const synthCapStopped = !!snapshot?.costCapStopped;
    const synthStatus =
      synthCapStopped ? 'cap-stopped'
      : cancellingSynth ? 'cancelled'
      : signal        ? 'cancelled'
      : code !== 0    ? 'errored'
      :                 'completed';
    broadcast('done', {
      backend,
      code,
      signal,
      durationMs: Date.now() - new Date(runStartedAt).getTime(),
      status: synthStatus,
      costCapUsd: snapshot?.costCapUsd ?? null,
      totalSpentUsd: snapshot?.tracker?.snapshot?.()?.total_spent_usd ?? null,
    });
    activeRuns.delete(backend);
  });

  synthChild.on('error', async (err) => {
    emitEvent(backend, makeEvent(EV.ERROR, { source: 'synth-spawn', text: err.message }));
    await persistRunLogs(backend, runState.events, runState.config);
    await clearInProgressMarker(backend);
    await clearRunBudgetFile(backend);
    broadcast('done', { backend, code: -1, error: err.message, status: 'errored' });
    activeRuns.delete(backend);
  });
}

// emitEvent is the funnel for everything reaching the panel. It also
// updates derived per-run state (heartbeat timestamp, scouts-in-flight
// counter, scout name table, spawn timestamps) so /api/runs/current can
// serve fresh truth without re-deriving from the buffer on every poll.
function trackScoutStarted(run, payload = {}) {
  if (!run) return;
  if (!run.activeScoutIds) run.activeScoutIds = new Set();
  if (!run.activeScoutLabels) run.activeScoutLabels = new Set();
  if (!run.activeScoutIdToLabel) run.activeScoutIdToLabel = new Map();
  if (!run.activeScoutLabelToIds) run.activeScoutLabelToIds = new Map();
  const id = payload.agent_id || null;
  const label = payload.agent_label || payload.label || null;
  if ((id && run.activeScoutIds.has(id)) || (label && run.activeScoutLabels.has(label))) return;
  if (id) run.activeScoutIds.add(id);
  if (label) run.activeScoutLabels.add(label);
  if (id && label) {
    run.activeScoutIdToLabel.set(id, label);
    const ids = run.activeScoutLabelToIds.get(label) || new Set();
    ids.add(id);
    run.activeScoutLabelToIds.set(label, ids);
  }
  run.scoutsInFlight += 1;
}

function trackScoutFinished(run, payload = {}) {
  if (!run) return;
  if (!run.activeScoutIds) run.activeScoutIds = new Set();
  if (!run.activeScoutLabels) run.activeScoutLabels = new Set();
  if (!run.activeScoutIdToLabel) run.activeScoutIdToLabel = new Map();
  if (!run.activeScoutLabelToIds) run.activeScoutLabelToIds = new Map();
  const id = payload.agent_id || payload.agentId || null;
  const label = payload.agent_label || payload.agentLabel || payload.scout_id || payload.scoutId || null;
  let matched = false;
  if (id && run.activeScoutIds.delete(id)) {
    matched = true;
    const linkedLabel = run.activeScoutIdToLabel.get(id);
    run.activeScoutIdToLabel.delete(id);
    if (linkedLabel) {
      const ids = run.activeScoutLabelToIds.get(linkedLabel);
      if (ids) {
        ids.delete(id);
        if (!ids.size) {
          run.activeScoutLabelToIds.delete(linkedLabel);
          run.activeScoutLabels.delete(linkedLabel);
        }
      }
    }
  }
  if (label && run.activeScoutLabels.delete(label)) {
    matched = true;
    const ids = run.activeScoutLabelToIds.get(label);
    if (ids) {
      for (const linkedId of ids) {
        run.activeScoutIds.delete(linkedId);
        run.activeScoutIdToLabel.delete(linkedId);
      }
      run.activeScoutLabelToIds.delete(label);
    }
  }
  if (matched || (!run.activeScoutIds.size && !run.activeScoutLabels.size && run.scoutsInFlight > 0)) {
    run.scoutsInFlight = Math.max(0, run.scoutsInFlight - 1);
  }
}

function trackScoutFinishedFromCandidateLine(rawLine, run) {
  try {
    const row = JSON.parse(rawLine);
    if (row?.scout_id) trackScoutFinished(run, { scout_id: row.scout_id });
  } catch {}
}

// A throw while processing a single stdout line (an unexpected event shape, a
// summarizer bug) must never break out of the drain loop — an undrained pipe
// fills, the child blocks on write, and the run wedges (CL3). Swallow, log
// (throttled per run), and keep reading.
function noteDrainError(backend, where, err) {
  const run = activeRuns.get(backend);
  if (run) run.drainErrors = (run.drainErrors || 0) + 1;
  if (!run || run.drainErrors <= 3) {
    console.error(`[drain:${where}] ${backend} stdout line error (continuing): ${err?.message || err}`);
  }
}

function emitEvent(backend, ev) {
  const run = activeRuns.get(backend);
  if (!run) return;
  run.lastEventAt = Date.now();
  if (ev.type === EV.AGENT_SPAWN) {
    // Codex emits a "pending" spawn followed by the same logical spawn with a
    // real receiver thread id (ready=true). Only count the second one so the
    // counter doesn't double-bounce. Claude has one Task tool_use per agent.
    // Assign a name (or pick up the existing one for this id) and stamp
    // the spawn time. AGENT_RETURN reads spawnAt to compute "out for 3m".
    const name = assignScoutName(run, ev);
    if (name) ev.payload.agent_name = name;
    if (run.config.backend !== 'codex' || ev.payload?.ready) {
      trackScoutStarted(run, ev.payload);
    }
    if (!run.spawnTimes) run.spawnTimes = new Map();
    if (ev.payload?.agent_id && !run.spawnTimes.has(ev.payload.agent_id)) {
      run.spawnTimes.set(ev.payload.agent_id, Date.now());
    }
    // Best-effort persist on every change; cheap enough at the spawn rate
    // we operate at (a few dozen per run, max).
    persistScoutNames(run);
  } else if (ev.type === EV.AGENT_RETURN) {
    trackScoutFinished(run, ev.payload);
    // Resolve the scout's name from the per-run table (set at spawn).
    const name = lookupScoutName(run, ev.payload?.agent_id);
    if (name) ev.payload.agent_name = name;
    // Compute how long the scout was out — drives the "(3m)" suffix on
    // return rows. Falls back to null when we never saw the spawn (e.g.
    // server restarted mid-run); the renderer handles null gracefully.
    const spawnedAt = run.spawnTimes?.get(ev.payload?.agent_id);
    if (spawnedAt) {
      ev.payload.duration_ms = Date.now() - spawnedAt;
      run.spawnTimes.delete(ev.payload.agent_id);
    }
    // Tag the outcome so the renderer can choose between "returned with
    // 1 candidate", "returned empty", "timed out". Real candidate counts
    // come from the candidates.ndjson watcher (it sees the full payload);
    // here we just classify based on what the stream already gave us.
    if (!ev.payload.outcome) {
      const status = String(ev.payload?.status || '').toLowerCase();
      if (status.includes('timeout') || status.includes('timed_out')) {
        ev.payload.outcome = 'timeout';
      } else if (ev.payload?.text && ev.payload.text.trim()) {
        ev.payload.outcome = 'returned';
      } else {
        ev.payload.outcome = 'empty';
      }
    }
  }
  pushEvent(backend, ev);
}

function cancelRun(backend) {
  const run = activeRuns.get(backend);
  if (!run) return false;
  run.status = 'cancelling';
  // Kill whichever child is currently spending. After the orchestrator
  // hands off to synthesis the original `child` may already be dead;
  // the synth child is now the active one.
  try { run.child?.kill('SIGTERM'); } catch {}
  try { run.synthChild?.kill('SIGTERM'); } catch {}
  emitEvent(backend, makeEvent(EV.NOTICE, { severity: 'warn', text: 'cancellation requested' }));
  return true;
}

// Parse a saved run.log into structured events. Newer logs have a
// `# format: structured-events-v1` directive in the header, after which
// each non-comment line is a JSON event. Older logs (no format directive)
// are flat text — synthesize legacy events so the renderer doesn't have
// to know about two shapes.
function parseStructuredRunLogLine(line) {
  if (!line.startsWith('{')) return null;
  let parsed;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  if (!VALID_EVENT_TYPES.has(parsed.type)) return null;
  const payload = parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
    ? parsed.payload
    : {};
  return {
    ...parsed,
    type: parsed.type,
    ts: parsed.ts || null,
    payload,
  };
}

function parseRunLogToEvents(raw) {
  const lines = raw.split('\n');
  const events = [];
  let inHeader = true;
  let format = 'legacy';
  let header = {};
  for (const line of lines) {
    if (inHeader) {
      if (line.startsWith('# Repo Hunter run log')) {
        const m = /— (.+)$/.exec(line);
        if (m) header.runId = m[1];
        continue;
      }
      if (line.startsWith('# config:')) {
        // Multi-line topics break the naive `key=value` shape, so the topic
        // value may run across header lines. parseTopicFromRunLog handles
        // that — reuse it for the canonical topic, then use a small regex
        // for the single-token fields.
        const c = {};
        const m1 = /backend=(\S+)/.exec(line);
        if (m1) c.backend = m1[1];
        const m2 = /depth=(\S+)/.exec(line);
        if (m2) c.depth = m2[1];
        const m3 = /preset=(\S+)/.exec(line);
        if (m3) c.preset = m3[1];
        // Defer topic to parseTopicFromRunLog (already used elsewhere) —
        // it walks across header lines until it hits the next directive.
        const topic = parseTopicFromRunLog(raw);
        if (topic) c.topic = topic;
        header.config = c;
        continue;
      }
      if (line.startsWith('# captured:')) {
        header.captured = line.replace('# captured:', '').trim();
        continue;
      }
      if (line.startsWith('# format:')) {
        format = line.replace('# format:', '').trim();
        continue;
      }
      if (line.startsWith('# ---')) {
        inHeader = false;
        continue;
      }
      // Tolerate other comment lines in the header — skip them.
      if (line.startsWith('#')) continue;
      // Any non-comment line means we've crossed into the body without a
      // separator; treat as legacy and parse from here.
      inHeader = false;
    }
    if (!line) continue;
    const structured = parseStructuredRunLogLine(line);
    if (structured) {
      events.push(structured);
      continue;
    }
    // Legacy fallback — wrap the raw line in a synthetic event so the
    // historical-mode renderer can show it identically to a typed event.
    // The renderer keys off type === 'legacy' to skip class derivation.
    events.push({ type: 'legacy', ts: null, payload: { text: line } });
  }
  return { format, header, events };
}

// progress.log lines look like: "ISO_TS [phase-start] wave1" or
// "ISO_TS [phase-done] wave1". Used to backfill the phase ribbon for
// historical (post-mortem) views.
function parseProgressLog(raw) {
  const out = [];
  for (const line of raw.split('\n')) {
    const m = /^(\S+)\s+\[(phase-start|phase-done)\]\s+(\S+)/.exec(line);
    if (!m) continue;
    out.push({ ts: m[1], status: m[2] === 'phase-done' ? 'done' : 'started', phase: m[3] });
  }
  return out;
}

// Resume a paused (or otherwise dead) run by re-launching the orchestrator
// with RESUME=<TS> as the topic. The orchestrator's RESUME section reads
// state.json and candidates.ndjson, skips finished phases, and continues.
// Implementation wraps scripts/resume-run.sh so behaviour stays in one
// place — that script also vets cross-backend concurrency.
async function resumeRun(runId, backend, overrides = {}) {
  const safeBackend = backend && VALID_BACKENDS.has(backend) ? backend : (getRunBackend(runId) || 'claude');
  if (activeRuns.has(safeBackend)) {
    throw new Error(`a ${safeBackend} run is already in progress`);
  }
  // Verify the run dir exists with a state.json — that's the contract the
  // resume script depends on.
  const stateFile = path.join(DIGEST, runId, 'state.json');
  const stateRaw = await safeRead(stateFile);
  if (!stateRaw) throw new Error(`run not found or missing state.json: ${runId}`);

  // Re-spawn through startRun's regular path with TOPIC=RESUME=<TS>. That
  // way every code path that knows about a run (manifest, in-progress
  // markers, SSE replay) sees a consistent run, just with a synthetic topic
  // that the orchestrator interprets as resume.
  const config = JSON.parse(stateRaw)?._resume_config || null;
  // Pull the original run's config out of the paused sentinel if present —
  // resumes should preserve depth/preset, not silently fall back to defaults.
  const pausedRaw = await safeRead(path.join(DIGEST, runId, 'paused.json'));
  let pausedCfg = null;
  if (pausedRaw) { try { pausedCfg = JSON.parse(pausedRaw)?.config || null; } catch {} }
  const fallbackConfig = { depth: 'standard', preset: 'balanced' };
  const merged = {
    depth:   pausedCfg?.depth   || fallbackConfig.depth,
    preset:  pausedCfg?.preset  || fallbackConfig.preset,
    backend: safeBackend,
    topic:   `RESUME=${runId}`,
    // Preserve the original picker trio across resumes — without this, a
    // user who launched on Opus synth would silently restart on whatever
    // the preset's default model happens to be.
    models:  pausedCfg?.models || undefined,
    // Step 2.3 — cap-stopped resumes need a fresh cap or the resumed run
    // would re-trigger the same auto-stop. Caller passes the user's new
    // value; null/undefined means "no soft cap on the resumed run".
    ...(Object.prototype.hasOwnProperty.call(overrides, 'costCapUsd')
        ? { costCapUsd: overrides.costCapUsd } : {}),
  };
  // Remove the sentinel so a successful resume drops the "paused" badge
  // immediately — the new run is the authoritative ledger from here on.
  try { await fs.unlink(path.join(DIGEST, runId, 'paused.json')); } catch {}
  return await startRun(merged);
}

async function pauseRun(backend) {
  const run = activeRuns.get(backend);
  if (!run) return { paused: false, reason: 'no-active-run' };
  if (run.status !== 'running') return { paused: false, reason: `status:${run.status}` };
  // Drop a sentinel into the run dir so a page reload after pause still
  // surfaces the Resume affordance. resumeRun() removes it. Awaited
  // (not fire-and-forget) because if the write fails, the panel must NOT
  // claim "paused" — without the sentinel, a reload would lose the resume
  // affordance and the user would have no way back to this run. Latency
  // cost is a single fs.writeFile; pause is rare enough that it doesn't
  // matter.
  try {
    await fs.writeFile(
      path.join(DIGEST, run.runId, 'paused.json'),
      JSON.stringify({ paused_at: new Date().toISOString(), backend, config: run.config }, null, 2),
    );
  } catch (err) {
    emitEvent(backend, makeEvent(EV.ERROR, {
      source: 'pause',
      text: `pause failed — could not write paused.json: ${err.message}`,
    }));
    return { paused: false, reason: 'sentinel-write-failed', error: err.message };
  }
  run.status = 'paused';
  // SIGTERM is graceful — the orchestrator's checkpoints (state.json,
  // candidates.ndjson, scout/*.json) are already on disk, so the resume
  // path picks up exactly where this leaves off.
  try { run.child.kill('SIGTERM'); } catch {}
  emitEvent(backend, makeEvent(EV.NOTICE, { severity: 'info', text: 'paused — run will resume from checkpoints' }));
  return { paused: true };
}

function phaseOrderForRun(config = {}) {
  if (config.depth === 'quick') return ['setup', 'wave1', 'final_eval'];
  if (config.depth === 'deep') return ['setup', 'wave1', 'wave2_refined', 'wave2_walkers', 'wave3', 'final_eval', 'synthesis'];
  return ['setup', 'wave1', 'wave2_refined', 'wave2_walkers', 'final_eval', 'synthesis'];
}

function isPhaseComplete(state, phase) {
  return Boolean(state?.[`${phase}_complete`]);
}

function deriveLivePhase(state, config = {}) {
  if (!state) return null;
  const order = phaseOrderForRun(config);
  for (const phase of order) {
    if (!isPhaseComplete(state, phase)) return phase;
  }
  if (order.includes(state.phase)) return state.phase;
  return order[order.length - 1] || state.phase || null;
}

// state.json watcher — polled, not fs.watch, because fs.watch cross-platform
// behavior is uneven and 1s polling adds nothing measurable to load. When
// state.json's `phase` changes (or a `<phase>_complete` flips), we emit
// PHASE events so the ribbon and headline can update from canonical truth
// rather than tailing log lines.
const phaseWatchers = new Map();
function startPhaseWatcher(backend, runId) {
  const stateFile = path.join(DIGEST, runId, 'state.json');
  let lastDerivedPhase = null;
  let lastCompleteSignature = '';
  const tick = async () => {
    const raw = await safeRead(stateFile);
    if (!raw) return;
    let s;
    try { s = JSON.parse(raw); } catch { return; }
    const run = activeRuns.get(backend);
    if (!run) return;
    // Capture the active phase + the set of completed flags so we can emit
    // a single event per real change.
    const completes = Object.keys(s)
      .filter((k) => k.endsWith('_complete') && s[k] === true)
      .sort()
      .join('|');
    if (completes !== lastCompleteSignature) {
      // Find newly-completed phases (set difference). Emit one event per.
      const before = new Set(lastCompleteSignature ? lastCompleteSignature.split('|') : []);
      const after = new Set(completes ? completes.split('|') : []);
      for (const k of after) {
        if (before.has(k)) continue;
        const phase = k.replace(/_complete$/, '');
        run.phaseHistory.push({ phase, status: 'done', ts: s.updated_at || new Date().toISOString() });
        emitEvent(backend, makeEvent(EV.PHASE, { phase, status: 'done' }));
      }
      lastCompleteSignature = completes;
    }
    const derivedPhase = deriveLivePhase(s, run.config);
    if (derivedPhase) run.phase = derivedPhase;
    if (derivedPhase && derivedPhase !== lastDerivedPhase) {
      lastDerivedPhase = derivedPhase;
      if (!isPhaseComplete(s, derivedPhase)) {
        run.phaseHistory.push({ phase: derivedPhase, status: 'started', ts: s.updated_at || new Date().toISOString() });
        emitEvent(backend, makeEvent(EV.PHASE, { phase: derivedPhase, status: 'started' }));
      }
    }
    // Tail candidates.ndjson — every new line is a scout return that
    // dropped one or more candidates on disk. Each candidate inside a
    // line's `payload` array becomes its own CANDIDATE event. We track
    // the line cursor (not the byte offset) since rewrites are forbidden
    // by the orchestrator's append-only contract.
    try {
      const cnd = await fs.readFile(path.join(DIGEST, runId, 'candidates.ndjson'), 'utf-8').catch(() => '');
      const lines = cnd ? cnd.split('\n').filter((l) => l.trim()) : [];
      run.candidatesCount = countCandidatePayloads(lines);
      const seen = run.candidatesSeenLines || 0;
      if (lines.length > seen) {
        for (let i = seen; i < lines.length; i += 1) {
          trackScoutFinishedFromCandidateLine(lines[i], run);
          const events = parseCandidateLine(lines[i], run);
          for (const ev of events) emitEvent(backend, ev);
        }
        run.candidatesSeenLines = lines.length;
      }
    } catch {}
  };
  const handle = setInterval(tick, 1000);
  tick();
  phaseWatchers.set(backend, handle);
}
function stopPhaseWatcher(backend) {
  const h = phaseWatchers.get(backend);
  if (h) clearInterval(h);
  phaseWatchers.delete(backend);
}

function countCandidatePayloads(lines) {
  let total = 0;
  for (const rawLine of lines) {
    try {
      const row = JSON.parse(rawLine);
      if (Array.isArray(row?.payload)) {
        total += row.payload.filter((c) => c && typeof c === 'object').length;
      }
    } catch {}
  }
  return total;
}

// One candidates.ndjson line corresponds to one scout return; its
// `payload` array can carry zero, one, or many actual candidates. We
// emit one CANDIDATE event per real candidate, leaving the AGENT_RETURN
// event itself to handle the empty/timeout case. Best-effort: any line
// shape we can't parse is silently dropped — the source file is the
// authoritative record, and a malformed line will already have
// triggered an error elsewhere.
function parseCandidateLine(rawLine, run) {
  let row;
  try { row = JSON.parse(rawLine); } catch { return []; }
  const scoutId = row?.scout_id || null;
  // Resolve the scout's friendly name in three preference levels:
  //   1. The row already carries scout_name (append-candidate.sh resolved
  //      it from scouts.json — this is the durable, post-mortem source).
  //   2. The in-memory by-label map (live runs).
  //   3. Falls back to null; the renderer shows the raw scout_id.
  const named = (row?.scout_name && row.scout_name.trim())
    || scoutByLabel(run, scoutId)
    || null;
  const payload = Array.isArray(row?.payload) ? row.payload : [];
  const out = [];
  for (const c of payload) {
    if (!c || typeof c !== 'object') continue;
    const repo = pickRepoLabel(c);
    const url = pickRepoUrl(c) || null;
    const headline = String(c.why || c.headline || c.title || c.summary || '').trim().slice(0, 200);
    const confidence = numOrNull(c.confidence ?? c.conf ?? c.score);
    const sourceKey = pickSourceKey(c);
    out.push(makeEvent(EV.CANDIDATE, {
      scout_id: scoutId,
      // agent_label is what the renderer's scoutHandle uses to reach
      // for an id when the friendly name is missing — making the
      // candidate row read as "wave1-1 found owner/repo" instead of
      // the placeholder "scout found owner/repo" when the orchestrator
      // didn't pass the scout id as the Task description.
      agent_label: scoutId,
      agent_name: named,
      wave: row?.wave ?? null,
      query: row?.query ?? null,
      repo,
      url,
      headline,
      confidence,
      source_key: sourceKey,
    }));
  }
  return out;
}
function pickRepoLabel(c) {
  if (typeof c.repo === 'string' && c.repo.includes('/')) return c.repo;
  if (typeof c.full_name === 'string') return c.full_name;
  if (c.owner && c.repo_name) return `${c.owner}/${c.repo_name}`;
  if (typeof c.url === 'string') {
    const m = /github\.com\/([^/]+\/[^/]+)/.exec(c.url);
    if (m) return m[1];
  }
  if (typeof c.title === 'string') return c.title.slice(0, 64);
  return 'candidate';
}
function pickRepoUrl(c) {
  if (typeof c.url === 'string' && c.url.startsWith('http')) return c.url;
  if (typeof c.html_url === 'string') return c.html_url;
  return null;
}
function pickSourceKey(c) {
  // Mirrors scripts/search-tool.mjs:deriveSourceKey — the canonical key
  // that ends up on gem.source_key once final_eval runs. The chip-click
  // handler queries `.gem-card[data-source-key="..."]`, so any other
  // shape will silently miss every card. Canonical shapes:
  //   - domain gem  → `domain:<ascii-fqdn>`
  //   - repo present → `${repo}:${path || '.repo'}`
  //   - no repo     → null  (chip click degrades to log-row scroll only)
  // The bare `owner/repo` form is deliberately not emitted any more — it
  // was the symptom that prompted this fix.
  const domain = deriveSourceKey({
    profile: c.profile,
    domain: c.domain,
    ascii_domain: c.ascii_domain,
    display_domain: c.display_domain,
    title: c.title,
  });
  if (domain?.startsWith('domain:')) return domain;
  const repo = pickCanonicalRepo(c);
  if (!repo) return null;
  const p = typeof c.path === 'string' && c.path.trim() ? c.path.trim() : '.repo';
  return `${repo}:${p}`;
}
// Like pickRepoLabel but tightened to canonical owner/repo only — no
// title fallback (a title isn't a key), no truncation. Returns null when
// we can't be sure we have a real owner/repo handle.
function pickCanonicalRepo(c) {
  if (typeof c.repo === 'string' && /^[^/\s]+\/[^/\s]+$/.test(c.repo)) return c.repo;
  if (typeof c.full_name === 'string' && /^[^/\s]+\/[^/\s]+$/.test(c.full_name)) return c.full_name;
  if (c.owner && c.repo_name) return `${c.owner}/${c.repo_name}`;
  if (typeof c.url === 'string') {
    const m = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:[/#?]|$)/.exec(c.url);
    if (m) return m[1];
  }
  return null;
}
function numOrNull(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}
// Scout id (orchestrator-side label like "wave1-1", "walk-foo-bar")
// → friendly name. The label is the join key the orchestrator writes
// into candidates.ndjson; the in-memory map gets populated at spawn
// time when the orchestrator passes the scout_id as the Task spawn
// description. Returns null when the join doesn't match — the renderer
// falls back to the raw scout_id and the user still sees who found it.
function scoutByLabel(run, label) {
  if (!run?.scoutByLabel || !label) return null;
  return run.scoutByLabel.get(label) ?? null;
}

async function statArtifact(absPath, relPath, kind) {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() && !st.isDirectory()) return null;
    return {
      kind,
      path: relPath,
      abs_path: absPath,
      size: st.isFile() ? st.size : null,
      mtime: st.mtime.toISOString(),
      mtimeMs: st.mtimeMs,
      ageMs: Math.max(0, Date.now() - st.mtimeMs),
    };
  } catch {
    return null;
  }
}

async function listDirArtifacts(absDir, relDir, kind, limit = 30) {
  let names;
  try {
    names = await fs.readdir(absDir);
  } catch {
    return [];
  }
  const rows = [];
  for (const name of names.slice(0, 500)) {
    const abs = path.join(absDir, name);
    const rel = path.join(relDir, name);
    const row = await statArtifact(abs, rel, kind);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

async function inspectRunDiskEvidence(runId) {
  if (!runId) return null;
  const runDir = path.join(DIGEST, runId);
  const relRunDir = path.join('digest', 'runs', runId);
  const directSpecs = [
    ['state', 'state.json'],
    ['progress', 'progress.log'],
    ['events', 'run.log'],
    ['candidates', 'candidates.ndjson'],
    ['manifest', 'manifest.json'],
    ['synthesis', 'synthesis.md'],
    ['assignments', 'assignments.json'],
    ['preflight', 'preflight.json'],
    ['memory', 'memory-packet.json'],
    ['paused', 'paused.json'],
  ];
  const direct = [];
  for (const [kind, file] of directSpecs) {
    const row = await statArtifact(path.join(runDir, file), path.join(relRunDir, file), kind);
    if (row) direct.push(row);
  }
  const [scouts, pendingGems, gemDirs] = await Promise.all([
    listDirArtifacts(path.join(runDir, 'scouts'), path.join(relRunDir, 'scouts'), 'scout-output', 50),
    listDirArtifacts(path.join(runDir, 'pending-gems'), path.join(relRunDir, 'pending-gems'), 'pending-gem', 50),
    listDirArtifacts(path.join(runDir, 'gems'), path.join(relRunDir, 'gems'), 'gem', 50),
  ]);
  const artifacts = [...direct, ...scouts, ...pendingGems, ...gemDirs]
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const stateRaw = await safeRead(path.join(runDir, 'state.json'));
  let state = null;
  if (stateRaw) {
    try { state = JSON.parse(stateRaw); } catch {}
  }

  const candidatesRaw = await safeRead(path.join(runDir, 'candidates.ndjson'));
  const candidateLines = candidatesRaw
    ? candidatesRaw.split('\n').filter((line) => line.trim())
    : [];

  const latest = artifacts[0] || null;
  return {
    runDir,
    statePath: path.join(runDir, 'state.json'),
    statePhase: state?.phase || null,
    stateUpdatedAt: state?.updated_at || null,
    phaseComplete: Object.fromEntries(
      Object.entries(state || {})
        .filter(([k, v]) => k.endsWith('_complete') && typeof v === 'boolean'),
    ),
    manifestExists: direct.some((a) => a.kind === 'manifest'),
    runLogExists: direct.some((a) => a.kind === 'events'),
    synthesisExists: direct.some((a) => a.kind === 'synthesis'),
    candidateRows: candidateLines.length,
    candidatesCount: countCandidatePayloads(candidateLines),
    scoutFiles: scouts.length,
    pendingGems: pendingGems.length,
    gemDirs: gemDirs.length,
    lastArtifact: latest ? {
      kind: latest.kind,
      path: latest.path,
      abs_path: latest.abs_path,
      size: latest.size,
      mtime: latest.mtime,
      ageMs: latest.ageMs,
    } : null,
    lastPersistedArtifactAt: latest?.mtime || null,
    lastPersistedArtifactAgeMs: latest?.ageMs ?? null,
  };
}

async function currentRunPayload(backend, run, { includeEvents = true } = {}) {
  if (!run) return null;
  const disk = await inspectRunDiskEvidence(run.runId);
  const now = Date.now();
  return {
    backend,
    runId: run.runId,
    config: run.config,
    startedAt: run.startedAt,
    status: run.status,
    phase: run.phase,
    phaseSlot: run.phaseSlot,
    phaseHistory: run.phaseHistory,
    pid: run.pid ?? null,
    childPid: run.child?.pid ?? null,
    synthPid: run.synthChild?.pid ?? null,
    timeoutMs: run.config?.backend === 'codex' ? CODEX_RUN_TIMEOUT_MS : null,
    timedOut: !!run.timedOut,
    scoutsInFlight: run.scoutsInFlight,
    activeScouts: [...(run.activeScoutLabels || [])],
    activeScoutIds: [...(run.activeScoutIds || [])],
    candidatesCount: run.candidatesCount,
    lastEventAt: run.lastEventAt,
    lastEventAgeMs: run.lastEventAt ? Math.max(0, now - run.lastEventAt) : null,
    disk,
    markerPath: inProgressMarkerPath(backend),
    budget: run.tracker?.snapshot?.() ?? null,
    costCapUsd: run.costCapUsd ?? null,
    ...(includeEvents ? { events: run.events.slice(-100) } : {}),
    scouts: run.scoutNames ? Object.fromEntries(run.scoutNames) : {},
  };
}

async function buildHealthPayload() {
  const runs = {};
  for (const backend of VALID_BACKENDS) {
    runs[backend] = await currentRunPayload(backend, activeRuns.get(backend), { includeEvents: false });
  }
  return {
    ok: true,
    service: 'repo-hunter-viewer',
    apiVersion: 1,
    version: PACKAGE_VERSION,
    capabilities: SERVER_CAPABILITIES,
    server: {
      bootId: SERVER_BOOT_ID,
      startedAt: SERVER_STARTED_AT,
      pid: process.pid,
      port: PORT,
      root: ROOT,
      cwd: process.cwd(),
      node: process.version,
      code: {
        gitHead: GIT_HEAD,
        dirtyAtBoot: GIT_DIRTY_AT_BOOT,
      },
    },
    config: {
      validBackends: [...VALID_BACKENDS],
      codexRunTimeoutMs: CODEX_RUN_TIMEOUT_MS,
      codexRunTimeoutMinutes: Math.round(CODEX_RUN_TIMEOUT_MS / 60_000),
      logBufferLimit: LOG_BUFFER_LIMIT,
      defaultCostCapUsd: DEFAULT_COST_CAP_USD,
    },
    runs,
  };
}

// ─── HTTP routing ──────────────────────────────────────────────────

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function readJsonBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const u = {
      pathname: parsedUrl.pathname,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
    };
    let m;

    if (u.pathname === '/api/health' && req.method === 'GET') {
      return send(res, 200, await buildHealthPayload());
    }
    if (u.pathname === '/api/runs') {
      return send(res, 200, await listRuns());
    }
    if (u.pathname === '/api/home') {
      return send(res, 200, await listHome());
    }
    if (u.pathname === '/api/model-options' && req.method === 'GET') {
      // Picker registry — frontend hydrates the role selects + preset
      // chips from this so the picker UI and the launcher never drift.
      const options = {};
      for (const [id, meta] of Object.entries(MODEL_OPTIONS)) {
        options[id] = { label: meta.label, backend: meta.backend };
      }
      return send(res, 200, {
        options,
        roles: ROLE_OPTIONS,
        presets: PRESET_MODEL_DEFAULTS,
      });
    }
    if (u.pathname === '/api/runs/new' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const run = await startRun(body);
        return send(res, 200, {
          ok: true,
          backend: run.config.backend,
          runId: run.runId,
          config: run.config,
          startedAt: run.startedAt,
          costCapUsd: run.costCapUsd ?? null,
        });
      } catch (e) {
        // 409 only when the conflict is "same backend already running"; any
        // other failure is a 400 (bad input, missing CLI, etc.).
        const status = /already in progress/.test(e.message) ? 409 : 400;
        return send(res, status, { error: e.message });
      }
    }
    if (u.pathname === '/api/runs/rehearse' && req.method === 'POST') {
      // Step 3.5 — pre-flight rehearsal. Returns the same projection the
      // launcher *would* run if /api/runs/new were called with this body,
      // plus a list of soft warnings and hard blocks the user should see
      // before spending money. Hard blocks are reserved for risks the
      // user cannot fix from inside the modal (gh auth missing,
      // orchestrator binary missing, backend busy).
      try {
        const body = await readJsonBody(req);
        const projection = await getRehearsalProjection(body || {});
        return send(res, 200, projection);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (u.pathname === '/api/runs/defaults' && req.method === 'GET') {
      // Step 2.3 — the new-run modal pre-fills its "max spend" input from
      // this endpoint. Returning a real number means "the env set a soft
      // cap"; null means "no soft cap by default, leave the input blank".
      return send(res, 200, {
        defaultCostCapUsd: DEFAULT_COST_CAP_USD,
      });
    }
    if ((m = u.pathname.match(/^\/api\/runs\/current\/cost-cap$/)) && req.method === 'POST') {
      // Step 2.3 — let the panel raise/lower/clear the soft cap mid-run by
      // clicking the cap vital. Body: { costCapUsd: number|null }. A null
      // (or 0/negative) value clears the cap; positive numbers re-arm.
      // The exit handler still maps to 'cap-stopped' if a kill has already
      // landed — we don't try to undo an in-flight SIGTERM.
      const backend = u.query.backend;
      if (!backend) return send(res, 400, { error: 'backend query param required' });
      const run = activeRuns.get(backend);
      if (!run) return send(res, 404, { error: 'no active run' });
      const body = await readJsonBody(req);
      const raw = body?.costCapUsd;
      let next = null;
      if (raw != null && raw !== '') {
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) next = Math.min(n, run.tracker?.budget?.hard_cap_usd ?? n);
      }
      run.costCapUsd = next;
      // Re-arm the 80% warning whenever the cap changes — a fresh higher
      // cap should fire its own warning if spend already sits in the new
      // 80–100 band, instead of silently moving the line.
      run.capWarnFired = false;
      emitEvent(backend, makeEvent(EV.NOTICE, {
        severity: 'info',
        source: 'budget',
        signal: 'cost_cap_set',
        text: next == null
          ? 'cost cap cleared — no soft auto-stop'
          : `cost cap set to $${next.toFixed(2)}`,
        cap_usd: next,
      }));
      return send(res, 200, { ok: true, backend, costCapUsd: next });
    }
    if (u.pathname === '/api/runs/current' && req.method === 'GET') {
      // Returns the in-flight run state for every supported backend. Each
      // slot is null when idle. The UI iterates the map to render a panel
      // per running hunt. We include derived state (phase, scouts-in-flight,
      // candidates-so-far, last-event-at) so the panel chrome can stay fresh
      // without re-deriving from the event buffer on every poll.
      const out = { runs: {} };
      for (const backend of VALID_BACKENDS) {
        const r = activeRuns.get(backend);
        out.runs[backend] = r ? await currentRunPayload(backend, r, { includeEvents: true }) : null;
      }
      return send(res, 200, out);
    }
    if (u.pathname === '/api/runs/current/pause' && req.method === 'POST') {
      // Graceful pause: SIGTERM the orchestrator. Its checkpoints (state.json,
      // candidates.ndjson, scouts/*.json) are already on disk, so resuming
      // later picks up where this leaves off via scripts/resume-run.sh.
      // pauseRun now AWAITS the sentinel write — if it fails, we must
      // surface a real error to the panel, not optimistically claim paused.
      const backend = u.query.backend;
      if (!backend) return send(res, 400, { error: 'backend query param required' });
      const result = await pauseRun(backend);
      if (result.paused) return send(res, 200, { paused: true, backend });
      if (result.reason === 'no-active-run') return send(res, 404, { paused: false, backend, error: 'no active run' });
      if (result.reason === 'sentinel-write-failed') {
        return send(res, 500, { paused: false, backend, error: result.error || 'could not write pause sentinel' });
      }
      return send(res, 409, { paused: false, backend, error: result.reason || 'pause refused' });
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/resume$/)) && req.method === 'POST') {
      try {
        // Body is optional — used for cap-stopped resumes (Step 2.3) so
        // the user can hand a new soft cap into the resumed run without
        // re-tripping the same auto-stop.
        let overrides = {};
        try { overrides = (await readJsonBody(req)) || {}; } catch { overrides = {}; }
        const result = await resumeRun(m[1], u.query.backend, overrides);
        return send(res, 200, result);
      } catch (e) {
        const status = /already in progress/.test(e.message) ? 409
                     : /not found/.test(e.message) ? 404
                     : 400;
        return send(res, status, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/events$/))) {
      // Historical-mode event stream for a finished run. Reads run.log and
      // returns either the typed events (new format) or the legacy text
      // lines (older format) so the panel can render either uniformly.
      const ts = m[1];
      const raw = await safeRead(path.join(DIGEST, ts, 'run.log'));
      if (!raw) return send(res, 404, { error: 'no run.log saved for this run' });
      const result = parseRunLogToEvents(raw);
      // Also include the run's phase history (parsed from progress.log if
      // present) so the historical-mode ribbon can fill in phase markers.
      const progressRaw = await safeRead(path.join(DIGEST, ts, 'progress.log'));
      result.phaseHistory = progressRaw ? parseProgressLog(progressRaw) : [];
      // Manifest + usage feed the receipt header in historical mode.
      const manifest = await getRun(ts);
      result.manifest = manifest || null;
      result.runId = ts;
      return send(res, 200, result);
    }
    if (u.pathname === '/api/runs/current' && req.method === 'DELETE') {
      // Per-backend cancel. ?backend=claude|codex required if any hunts are
      // running; if omitted we cancel the first one we find (handles the UI
      // case where exactly one is running and the user clicks "stop").
      const backend = u.query.backend;
      if (backend) {
        const did = cancelRun(backend);
        return send(res, did ? 200 : 404, { cancelled: did, backend });
      }
      const first = [...activeRuns.keys()][0];
      if (!first) return send(res, 404, { cancelled: false });
      const did = cancelRun(first);
      return send(res, did ? 200 : 404, { cancelled: did, backend: first });
    }
    if (u.pathname === '/api/runs/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      // Replay the start frame + any buffered events for every in-flight run,
      // tagging each event with its backend so the UI can route to the
      // right per-backend panel.
      for (const [backend, r] of activeRuns) {
        res.write(`event: start\ndata: ${JSON.stringify({
          backend, runId: r.runId, config: r.config, startedAt: r.startedAt, status: r.status,
          costCapUsd: r.costCapUsd ?? null,
        })}\n\n`);
        for (const ev of r.events) {
          res.write(`event: log\ndata: ${JSON.stringify({ backend, event: ev })}\n\n`);
        }
      }
      sseClients.add(res);
      const keepalive = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 15000);
      req.on('close', () => {
        clearInterval(keepalive);
        sseClients.delete(res);
      });
      return; // do not end the response
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/synthesis$/))) {
      const text = await safeRead(path.join(DIGEST, m[1], 'synthesis.md'));
      return send(res, text ? 200 : 404, text || 'No synthesis for this run.', 'text/markdown; charset=utf-8');
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/closer-insights$/)) && req.method === 'GET') {
      // Step 3.2 — learning-artifact payload for the closer card on
      // completed runs. Returns up to 3 insights (duplicate, cost,
      // missed-coverage). Per-run cache lives inside getCloserInsights.
      try {
        const payload = await getCloserInsights(m[1]);
        return send(res, 200, payload || { runId: m[1], ready: false, insights: [] });
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/log$/))) {
      const text = await safeRead(path.join(DIGEST, m[1], 'run.log'));
      return send(res, text ? 200 : 404, text || 'No log saved for this run.', 'text/plain; charset=utf-8');
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/gems\/([^/]+)$/))) {
      const gem = await getGem(m[1], m[2]);
      return send(res, gem ? 200 : 404, gem ?? { error: 'gem not found' });
    }
    if ((m = u.pathname.match(/^\/api\/buckets\/([^/]+)$/))) {
      const runTs = u.query.run;
      if (!runTs) return send(res, 400, { error: 'run query param required' });
      return send(res, 200, await getBucketGems(m[1], runTs));
    }
    if (u.pathname === '/api/review-gems') {
      return send(res, 200, await getReviewGemsCrossRun());
    }
    if (u.pathname === '/api/approved-gems') {
      // Cross-run aggregation of approved gems — surfaces in ideas mode
      // alongside actual ideas. Each gem appears once (most recent approval).
      return send(res, 200, await getApprovedGemsCrossRun());
    }
    if (u.pathname === '/api/usage/summary') {
      const days = parseInt(u.query.days ?? '7', 10);
      return send(res, 200, getUsageSummary(Number.isFinite(days) ? days : 7));
    }
    if (u.pathname === '/api/eta' && req.method === 'GET') {
      // Step 2.1 — duration percentiles from finished runs, filtered by
      // backend (and best-effort by depth if/when the runs schema gains
      // a depth column). The runs schema currently stores backend but
      // not depth; the depth filter is therefore passed through and
      // ignored on the SQL side, with a TODO to revisit once depth is
      // promoted to a first-class column.
      const backend = String(u.query.backend || '').toLowerCase();
      const depth = String(u.query.depth || '');
      try {
        const stats = getRunEtaPercentiles({ backend, depth });
        return send(res, 200, stats);
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }
    if (u.pathname === '/api/scouts/approval-rates' && req.method === 'GET') {
      // Step 3.4 — historical approval-rate map for chip recolor. The
      // panel fetches once per session and re-renders chips against the
      // cached payload; the cache invalidates the moment a gem_status
      // write lands (the only viewer-side mutation that changes a rate).
      try {
        const data = await getScoutApprovalRates();
        return send(res, 200, data);
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }
    if (u.pathname === '/api/github/rate-limit' && req.method === 'GET') {
      // Step 2.1 — proactive GH rate-limit poll. Cached for 30s so a
      // chatty panel doesn't fork `gh` constantly.
      try {
        const data = await getGithubRateLimit();
        return send(res, 200, data);
      } catch (e) {
        return send(res, 503, { error: e.message });
      }
    }
    if (u.pathname === '/api/gems/status' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const { source_key, run_ts, status, note } = body;
        if (!source_key) return send(res, 400, { error: 'source_key required' });
        if (!run_ts)     return send(res, 400, { error: 'run_ts required' });
        const result = setGemStatus(source_key, run_ts, status, note);
        return send(res, 200, result);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (u.pathname === '/api/gems/notepad' && req.method === 'GET') {
      const sourceKey = u.query.source_key;
      if (!sourceKey) return send(res, 400, { error: 'source_key required' });
      return send(res, 200, await getNotepad(sourceKey));
    }
    if (u.pathname === '/api/gems/notepad' && req.method === 'PUT') {
      try {
        const body = await readJsonBody(req);
        if (!body.source_key) return send(res, 400, { error: 'source_key required' });
        const result = await putNotepad(body.source_key, body.body || '');
        return send(res, 200, result);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (u.pathname === '/api/prompts' && req.method === 'GET') {
      return send(res, 200, await listPrompts());
    }
    if (u.pathname === '/api/prompts' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const created = await createPrompt(body);
        return send(res, 201, created);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/prompts\/([^/]+)$/)) && req.method === 'DELETE') {
      const ok = await deletePrompt(m[1]);
      return send(res, ok ? 200 : 404, { deleted: ok, id: m[1] });
    }
    if ((m = u.pathname.match(/^\/api\/settings\/prompts\/([^/]+)\/reset$/)) && req.method === 'POST') {
      try {
        const result = await resetOrchestratorPrompt(m[1]);
        return send(res, 200, result);
      } catch (e) {
        const status = e.code === 'NO_RESET_SOURCE' ? 404 : 400;
        return send(res, status, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/settings\/prompts\/([^/]+)$/))) {
      if (req.method === 'GET') {
        try {
          return send(res, 200, await getOrchestratorPrompt(m[1]));
        } catch (e) {
          return send(res, 400, { error: e.message });
        }
      }
      if (req.method === 'PUT') {
        try {
          const body = await readJsonBody(req);
          const result = await saveOrchestratorPrompt(m[1], body.content);
          return send(res, 200, result);
        } catch (e) {
          return send(res, 400, { error: e.message });
        }
      }
    }
    if (u.pathname === '/api/ideas' && req.method === 'GET') {
      return send(res, 200, await listIdeas({
        status:     u.query.status,
        mode:       u.query.mode,
        project:    u.query.project,
        skill:      u.query.skill,
        source_gem: u.query.source_gem,
      }));
    }
    if (u.pathname === '/api/ideas' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const idea = await createIdea(body);
        return send(res, 201, idea);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/ideas\/(\d+)$/))) {
      const id = parseInt(m[1], 10);
      if (req.method === 'GET') {
        const idea = await getIdea(id);
        return send(res, idea ? 200 : 404, idea ?? { error: 'idea not found' });
      }
      if (req.method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const idea = await updateIdea(id, body);
          return send(res, idea ? 200 : 404, idea ?? { error: 'idea not found' });
        } catch (e) {
          return send(res, 400, { error: e.message });
        }
      }
      if (req.method === 'DELETE') {
        const ok = await deleteIdea(id);
        return send(res, ok ? 200 : 404, { deleted: ok, id });
      }
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)$/))) {
      if (req.method === 'DELETE') {
        try {
          const result = await deleteRun(m[1]);
          return send(res, 200, result);
        } catch (e) {
          const status = /in progress/.test(e.message) ? 409
                       : /not found/.test(e.message)   ? 404
                       : 400;
          return send(res, status, { error: e.message });
        }
      }
      const run = await getRun(m[1]);
      return send(res, run ? 200 : 404, run ?? { error: 'run not found' });
    }

    // static files (index.html, style.css, app.js)
    const requested = u.pathname === '/' ? '/index.html' : u.pathname;
    if (requested.includes('..')) return send(res, 400, { error: 'invalid path' });
    const localPath = path.join(VIEWER, requested);
    const stat = await fs.stat(localPath).catch(() => null);
    if (!stat || stat.isDirectory()) return send(res, 404, { error: 'not found' });
    const ct = STATIC_TYPES[path.extname(localPath)] || 'application/octet-stream';
    let body = await fs.readFile(localPath, 'utf-8');
    // index.html: stamp app.js / style.css references with mtime so any
    // disk edit forces WKWebView to re-fetch. Without this, the dock app
    // keeps running JS/CSS that was loaded at launch even after the
    // underlying files change — a quiet trap when iterating on the UI.
    if (requested === '/index.html') {
      const stamp = async (rel) => {
        const s = await fs.stat(path.join(VIEWER, rel)).catch(() => null);
        return s ? Math.floor(s.mtimeMs).toString(36) : Date.now().toString(36);
      };
      const v = await Promise.all([stamp('app.js'), stamp('style.css')]);
      body = body
        .replace(/href="\/style\.css"/g, `href="/style.css?v=${v[1]}"`)
        .replace(/src="\/app\.js"/g, `src="/app.js?v=${v[0]}"`);
    }
    return send(res, 200, body, ct);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

// Ensure schema exists at startup (idempotent — adds gem_status table on
// upgrade from older DBs without it).
try {
  execSync(`bash "${path.join(ROOT, 'state', 'init.sh')}"`, { stdio: 'ignore' });
} catch (e) {
  console.error('warning: state/init.sh failed at startup:', e.message);
}

// Backfill topics from existing run.log files for runs that predate the
// runs.topic column. Fire-and-forget — the UI just won't show the topic
// row until the backfill completes for a given run, which is fine.
backfillRunTopics().catch((e) => {
  console.error('warning: backfillRunTopics failed:', e.message);
});

// If a previous Node process died mid-hunt, in-progress markers may
// still be on disk falsely indicating runs are active. Clean them up —
// we know there are no current children since we just started. Also
// removes the legacy single-file marker (state/in-progress.json) from
// older versions of the server.
clearAllInProgressMarkers().catch(() => {});

// Warm the scout name pool so the first spawn doesn't have to wait on
// a disk read. Best-effort — if the file is missing we keep an empty
// pool and assignScoutName falls back to a hex slice.
loadScoutNamePool().catch(() => {});

server.listen(PORT, () => {
  console.log(`repo-hunter viewer  →  http://localhost:${PORT}`);
  console.log(`  reading from ${DIGEST}`);
});

function waitForChildExit(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', resolve);
    child.once('error', resolve);
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// graceful shutdown — kill any running children (one per active backend), give
// their normal exit handlers a short window to persist logs and clear markers,
// then remove any leftover markers so a killed server can't leave a sticky
// quit dialog behind.
let stopping = false;
async function stop(sig) {
  if (stopping) return;
  stopping = true;

  const runs = [...activeRuns.values()];
  for (const r of runs) {
    r.status = 'cancelling';
    try { r.child?.kill('SIGTERM'); } catch {}
    try { r.synthChild?.kill('SIGTERM'); } catch {}
  }

  if (runs.length) {
    await Promise.race([
      Promise.all(runs.flatMap((r) => [
        r.child   ? waitForChildExit(r.child)      : Promise.resolve(),
        r.synthChild ? waitForChildExit(r.synthChild) : Promise.resolve(),
      ])),
      delay(3000),
    ]);
  }
  await clearAllInProgressMarkers();

  const forceExit = setTimeout(() => process.exit(0), 1000);
  forceExit.unref();
  server.close(() => process.exit(0));
}
process.on('SIGTERM', () => { stop('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT', () => { stop('SIGINT').catch(() => process.exit(1)); });
