#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-hunter-tools-'));
const db = path.join(root, 'state', 'findings.db');
const runId = '2099-01-02-030405';
const tool = path.resolve('scripts/hunt-tools.mjs');

fs.mkdirSync(path.join(root, 'state'), { recursive: true });
fs.mkdirSync(path.join(root, 'digest', 'runs', runId, 'scouts'), { recursive: true });
fs.mkdirSync(path.join(root, 'digest', 'runs', runId, 'pending-gems'), { recursive: true });

execFileSync('sqlite3', [db], {
  input: `
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  backend TEXT,
  topic TEXT,
  finished_at TEXT,
  hunters_spawned INTEGER DEFAULT 0,
  candidates_promoted INTEGER DEFAULT 0,
  gems_kept INTEGER DEFAULT 0,
  gems_borderline INTEGER DEFAULT 0,
  gems_duplicate INTEGER DEFAULT 0,
  nickname TEXT,
  notes TEXT
);
CREATE TABLE gems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT UNIQUE NOT NULL,
  title TEXT,
  url TEXT NOT NULL,
  tier TEXT,
  language TEXT,
  flavor TEXT,
  ecosystem TEXT,
  domain TEXT,
  best_confidence REAL,
  best_run TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE gem_status (
  gem_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (gem_id, run_id)
);
CREATE TABLE run_usage (
  run_id TEXT PRIMARY KEY,
  total_cost_usd REAL,
  num_turns INTEGER,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  reasoning_output_tokens INTEGER,
  recorded_at TEXT NOT NULL
);
`,
});

try {
  let out = runTool('record-run-start', {
    run_id: runId,
    backend: 'codex',
    topic: 'PROFILE=library: event log repair tools',
  });
  assert.equal(out.status, 'ok');

  out = runTool('compile-assignments', {
    run_id: runId,
    backend: 'codex',
    topic: 'PROFILE=library: event log repair tools',
  });
  assert.equal(out.assignments.length, 5);
  assert.deepEqual(out.profiles_used, ['library']);

  out = runTool('memory-packet', { run_id: runId });
  assert.equal(out.status, 'ok');

  out = runTool('preflight-assignments', { run_id: runId, offline: true });
  assert.equal(out.status, 'ok');
  assert.equal(out.assignments_passed, 5);

  const scoutFile = path.join(root, 'digest', 'runs', runId, 'scouts', 'wave1-1.json');
  fs.writeFileSync(scoutFile, JSON.stringify([
    {
      repo: 'owner/repo',
      path: 'docs/idea.md',
      url: 'https://github.com/owner/repo/blob/HEAD/docs/idea.md',
      title: 'A useful idea',
      summary: 'A compact summary.',
      confidence: 0.8,
      raw_content: 'source evidence',
    },
  ]));
  out = runTool('record-scout-return', {
    run_id: runId,
    scout_id: 'wave1-1',
    wave: '1',
    search_kind: 'code',
    query: 'event log repair',
  });
  assert.equal(out.status, 'recorded');
  assert.equal(out.candidate_count, 1);

  out = runTool('record-scout-return', {
    run_id: runId,
    scout_id: 'wave1-1',
    wave: '1',
    search_kind: 'code',
    query: 'event log repair',
  });
  assert.equal(out.status, 'already_recorded');
  const candidateLines = fs.readFileSync(path.join(root, 'digest', 'runs', runId, 'candidates.ndjson'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(candidateLines.length, 1);

  fs.writeFileSync(path.join(root, 'digest', 'runs', runId, 'scouts', 'wave1-2.json'), '{ nope');
  out = runTool('record-scout-return', {
    run_id: runId,
    scout_id: 'wave1-2',
    wave: '1',
    search_kind: 'code',
    query: 'bad json',
  });
  assert.equal(out.status, 'recorded_error');

  out = runTool('record-scout-return', {
    run_id: runId,
    scout_id: 'wave1-3',
    wave: '1',
    search_kind: 'code',
    query: 'missing',
  });
  assert.equal(out.status, 'recorded_error');

  writePendingGem('001', "O'Reilly repair loop", 'KEEP', 'docs/idea.md');
  out = runTool('record-gem', { run_id: runId, rank: '001' });
  assert.equal(out.status, 'new');
  assert.equal(out.manifest_count, 1);
  const statusRows = dbRows('SELECT status FROM gem_status;');
  assert.deepEqual(statusRows.map((row) => row.status), ['shortlist']);

  writePendingGem('002', "O'Reilly repair loop duplicate", 'BORDERLINE', 'docs/idea.md');
  out = runTool('record-gem', { run_id: runId, rank: '002' });
  assert.equal(out.status, 'duplicate');
  assert.equal(out.manifest_count, 1);

  out = runTool('build-synthesis-packet', { run_id: runId });
  assert.equal(out.status, 'ok');
  assert.equal(out.gems.length, 1);
  assert.match(out.gems[0].caveat, /could disappoint/);

  out = runTool('finalize-run', { run_id: runId, candidates_promoted: 1 });
  assert.equal(out.status, 'ok');

  console.log('hunt-tools-smoke passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

function dbRows(sql) {
  const out = execFileSync('sqlite3', ['-json', db], {
    input: sql,
    encoding: 'utf8',
  });
  return out.trim() ? JSON.parse(out) : [];
}

function runTool(command, input) {
  const result = spawnSync(process.execPath, [tool, command, '--input', JSON.stringify(input)], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REPO_HUNTER_ROOT: root,
      REPO_HUNTER_DB: db,
    },
  });
  if (result.status !== 0) {
    throw new Error(`${command} failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

function writePendingGem(rank, title, verdict, sourcePath) {
  fs.writeFileSync(
    path.join(root, 'digest', 'runs', runId, 'pending-gems', `${rank}.json`),
    JSON.stringify({
      title,
      summary: 'This is a compact gem summary.',
      verdict,
      confidence: 0.82,
      tier: 'T1',
      language: 'en',
      flavor: 'test',
      ecosystem: 'test',
      domain: 'testing',
      profile: 'library',
      search_kind: 'code',
      source: {
        repo: 'owner/repo',
        path: sourcePath,
        url: `https://github.com/owner/repo/blob/HEAD/${sourcePath}`,
      },
      content_md: '# Source evidence\n\nUseful source text.',
      notes_md: `# ${title}

## What this is, in one sentence
A reusable test fixture.

## Why it matters
It catches quote escaping.

## Where you'd use it
Inside smoke tests.

## Other places this idea could go
- Regression checks.

## Where this could disappoint
It could disappoint if duplicate handling regresses.
`,
    }),
  );
}
