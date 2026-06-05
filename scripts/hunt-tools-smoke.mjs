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

  out = runTool('compile-assignments', {
    run_id: runId,
    backend: 'codex',
    topic: 'We are building Security Observatory, a local-first repo security dashboard for modern AI-era codebases. The app runs open-source scanners for SBOM, SARIF, SLSA, CI/CD security, and prompt injection tooling.',
  });
  assert.equal(out.assignments.length, 5);
  assert.ok(out.assignments.some((assignment) => assignment.query === 'sbom vulnerability'));
  assert.ok(out.assignments.some((assignment) => assignment.query === 'prompt injection framework'));
  assert.ok(out.assignments.every((assignment) => !assignment.query.includes('building security observatory')));

  // Long-sentence queue topics must yield real search concepts, not boundary
  // bigrams like "querying over" or terms from Reject:/Per gem: clauses.
  out = runTool('compile-assignments', {
    run_id: runId,
    backend: 'codex',
    topic:
      'PROFILE=library,pattern: Trustworthy natural-language and semantic-layer '
      + 'querying over official or statistical datasets. Want: metric/semantic '
      + 'layers (dbt-metrics, cube-style), grounded text-to-SQL with verification. '
      + 'Reject: bare LLM-to-SQL toy wrappers, chat-over-docs RAG with no provenance. '
      + 'Per gem: the trust mechanism for private-dashboard.example.',
  });
  assert.equal(out.assignments.length, 5);
  const longTopicQueries = out.assignments.map((assignment) => assignment.query.toLowerCase());
  assert.ok(
    longTopicQueries.some((query) => query.includes('natural-language') || query.includes('semantic-layer')),
    `expected a headline compound seed, got: ${longTopicQueries.join(' | ')}`,
  );
  assert.ok(
    longTopicQueries.some((query) => query.includes('text-to-sql') || query.includes('dbt-metrics') || query.includes('cube-style')),
    `expected a Want-clause compound seed, got: ${longTopicQueries.join(' | ')}`,
  );
  assert.ok(
    longTopicQueries.every((query) => !/\bover\b/.test(query)),
    `connective "over" leaked into a seed: ${longTopicQueries.join(' | ')}`,
  );
  assert.ok(
    longTopicQueries.every((query) => !query.includes('wrapper') && !query.includes('private-dashboard')),
    `reject/per-gem term leaked into a seed: ${longTopicQueries.join(' | ')}`,
  );

  out = runTool('memory-packet', { run_id: runId });
  assert.equal(out.status, 'ok');

  out = runTool('preflight-assignments', { run_id: runId, offline: true });
  assert.equal(out.status, 'ok');
  assert.equal(out.assignments_passed, 5);
  assert.equal(out.assignments_viable, 5);

  out = runTool('preflight-assignments', { run_id: runId, offline: true, depth: 'quick' });
  assert.equal(out.status, 'ok');
  assert.equal(out.assignments_passed, 3);
  assert.equal(out.assignments_viable, 5);
  assert.equal(out.assignments_limit, 3);
  assert.ok(out.warnings.some((warning) => warning.includes('selected 3/5')));

  // ─── compile-assignments-web (Phase 3.2) ─────────────────────────
  // Classifier should pick gov-pattern, queries should include
  // site-restricted ones for the named .dk domains, and offline
  // preflight should pass without `no_viable_assignments`.
  out = runTool('compile-assignments-web', {
    run_id: runId,
    backend: 'claude',
    topic: 'Public Sector Design Dialect — mine borger.dk, virk.dk, sundhed.dk for form, status, color, microcopy, trust',
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.search_backend, 'web');
  assert.equal(out.assignments.length, 5);
  assert.deepEqual(out.profiles_used, ['gov-pattern']);
  assert.ok(
    out.assignments.every((a) => a.search_kind === 'web'),
    'web assignments should all have search_kind="web"',
  );
  assert.ok(
    out.assignments.some((a) => a.query.startsWith('site:borger.dk')),
    'expected a site:borger.dk query',
  );
  assert.ok(
    out.assignments.some((a) => a.language === 'da'),
    'expected at least one Danish-language slot',
  );
  assert.ok(
    out.assignments.every((a) => typeof a.profile_gem_def === 'string' && a.profile_gem_def.length > 0),
    'web assignments must carry their profile_gem_def',
  );

  // Profile override + classifier coverage for the second profile slot.
  out = runTool('compile-assignments-web', {
    run_id: runId,
    backend: 'claude',
    topic: 'PROFILE=competitor: notion vs asana vs monday onboarding patterns',
  });
  assert.deepEqual(out.profiles_used, ['competitor']);
  assert.ok(out.assignments.every((a) => a.profile === 'competitor'));

  // Offline preflight handles web rows the same way it handles
  // GitHub rows.
  out = runTool('preflight-assignments', { run_id: runId, offline: true });
  assert.equal(out.status, 'ok');
  assert.equal(out.assignments_passed, 5);

  // Mocked web preflight — exercises the real assess path without
  // actually shelling out to `claude --print`.
  const mockedAssignment = {
    scout_id: 'wave-mock',
    search_kind: 'web',
    query: 'site:borger.dk form pattern',
    profile: 'gov-pattern',
    tier: 'T1',
    language: 'da',
    flavor: 'form',
    site: 'borger.dk',
    mock_results: [
      {
        url: 'https://borger.dk/forms/foo',
        title: 'Borger.dk form pattern',
        excerpt: 'How to use the form pattern correctly. Pattern guidance for borger services.',
      },
      {
        url: 'https://borger.dk/forms/bar',
        title: 'Another borger form',
        excerpt: 'A second form pattern page with rule and rationale.',
      },
      {
        url: 'https://random-blog.com/borger-forms',
        title: 'Borger forms blog post',
        excerpt: 'Some unrelated chatter.',
      },
    ],
  };
  out = runTool('preflight-assignments', {
    run_id: runId,
    assignments: [mockedAssignment],
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.assignments_passed, 1);
  const mockRow = out.results[0];
  assert.equal(mockRow.passed, true);
  assert.ok(mockRow.plausible >= 2, `expected ≥2 plausible hits, got ${mockRow.plausible}`);
  // The off-domain result must be rejected by the `site:` gate.
  assert.ok(
    mockRow.top_hits.some(
      (h) => h.status === 'NOISE' && /random-blog\.com/.test(h.url || ''),
    ),
    'off-domain hit must be flagged NOISE',
  );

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

  // Web-backend pending gem — proves the gems table accepts web rows
  // (source_key shaped `web:<canonical-url>`, no schema migration).
  writeWebPendingGem('003', 'Borger.dk form pattern', 'https://borger.dk/blanket/123?utm_source=hunt');
  out = runTool('record-gem', { run_id: runId, rank: '003' });
  assert.equal(out.status, 'new', 'web pending gem should record as new');
  assert.equal(out.source_key, 'web:https://borger.dk/blanket/123');
  const webRows = dbRows("SELECT source_key FROM gems WHERE source_key LIKE 'web:%';");
  assert.equal(webRows.length, 1);
  assert.equal(webRows[0].source_key, 'web:https://borger.dk/blanket/123');

  out = runTool('build-synthesis-packet', { run_id: runId });
  assert.equal(out.status, 'ok');
  assert.equal(out.gems.length, 2);
  assert.match(out.gems[0].caveat, /could disappoint/);
  assert.ok(out.gems.some((g) => g.title === 'Borger.dk form pattern'));

  out = runTool('finalize-run', { run_id: runId, candidates_promoted: 1 });
  assert.equal(out.status, 'ok');

  const malformed = spawnTool([
    'mark-phase',
    '--run-id', runId,
    '--phase', 'final_eval',
    '--status', 'done',
    'node',
    'scripts/hunt-tools.mjs',
    'finalize-run',
  ]);
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stdout, /unexpected positional argument/);

  // ─── promote-candidates (CL5/CL11/Codex C5 — deterministic gem promotion) ──
  // A run can "complete" with 0 recorded gems if the model improvised the
  // final-eval step and its inline script broke. promote-candidates turns
  // candidates.ndjson into recorded gems (manifest.gems + untriaged inbox),
  // deduping by URL, KEEP/BORDERLINE by confidence.
  const promoteRun = '2099-03-04-050607';
  const promoteDir = path.join(root, 'digest', 'runs', promoteRun);
  fs.mkdirSync(promoteDir, { recursive: true });
  fs.writeFileSync(path.join(promoteDir, 'candidates.ndjson'), [
    JSON.stringify({ scout_id: 'wave1-1', wave: '1', query: 'delta sync', search_kind: 'code', payload: [
      { repo: 'acme/delta', url: 'https://github.com/acme/delta', title: 'Delta Sync Engine', summary: 'cursor-based sync', confidence: 0.9, tier: 'T1', profile: 'library' },
      { repo: 'acme/dupe', url: 'https://github.com/acme/dupe', title: 'Dupe', summary: 's', confidence: 0.5, tier: 'T3', profile: 'library' },
    ] }),
    JSON.stringify({ scout_id: 'wave1-2', wave: '1', query: 'checkpoint', search_kind: 'code', payload: [
      { repo: 'acme/dupe', url: 'https://github.com/acme/dupe', title: 'Dupe again', summary: 's', confidence: 0.6, tier: 'T3', profile: 'library' },
    ] }),
  ].join('\n') + '\n');
  out = runTool('promote-candidates', { run_id: promoteRun });
  assert.equal(out.status, 'ok');
  assert.equal(out.total_candidates, 2, 'two unique URLs after dedup');
  assert.equal(out.promoted, 2);
  const promoteManifest = JSON.parse(fs.readFileSync(path.join(promoteDir, 'manifest.json'), 'utf8'));
  assert.equal(promoteManifest.gems.length, 2, 'both unique candidates recorded into manifest.gems');
  assert.ok(promoteManifest.gems.some((g) => g.verdict === 'KEEP' && g.title === 'Delta Sync Engine'));
  assert.ok(promoteManifest.gems.some((g) => g.verdict === 'BORDERLINE'), 'confidence<0.6 → BORDERLINE');
  assert.equal(
    dbRows(`SELECT g.id FROM gems g JOIN gem_status s ON s.gem_id = g.id WHERE s.run_id = '${promoteRun}';`).length,
    0,
    'promoted finds carry no gem_status row → they land in the untriaged review inbox',
  );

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
  const result = spawnTool([command, '--input', JSON.stringify(input)]);
  if (result.status !== 0) {
    throw new Error(`${command} failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

function spawnTool(args) {
  return spawnSync(process.execPath, [tool, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REPO_HUNTER_ROOT: root,
      REPO_HUNTER_DB: db,
    },
  });
}

function writeWebPendingGem(rank, title, url) {
  fs.writeFileSync(
    path.join(root, 'digest', 'runs', runId, 'pending-gems', `${rank}.json`),
    JSON.stringify({
      title,
      summary: 'A web-backend gem summary.',
      verdict: 'KEEP',
      confidence: 0.7,
      tier: 'web',
      language: 'da',
      flavor: 'pattern',
      ecosystem: 'gov-dk',
      domain: 'design-dialect',
      profile: 'library',
      search_kind: 'web',
      source: {
        backend: 'web',
        url,
        title,
        favicon: 'https://borger.dk/favicon.ico',
        fetched_at: '2026-05-20T10:30:00Z',
      },
      content_md: '# Page excerpt\n\nThe rendered borger.dk pattern…',
      notes_md: '# Notes\n\n## Where this could disappoint\nIt may not generalize.\n',
    }),
  );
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
