#!/usr/bin/env node

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const runId = `smoke-domain-${Date.now()}`;
const runDir = path.join(root, 'digest', 'runs', runId);
const topic = [
  'PROFILE=domain-availability:',
  '# Domain Name Hunt - Master Prompt',
  'dataforvaltning.dk-class brief',
  'PRIMARY TLD: .dk',
  'SECONDARY TLDS: .com .eu .org',
  'Audience: Danish public-sector compliance professionals',
].join(' ');

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-hunter-domain-smoke-'));
const tempDb = path.join(tempDir, 'findings.db');

try {
  initTempDb(tempDb);
  runNode(['scripts/hunt-tools.mjs', 'compile-assignments-web',
    '--run-id', runId,
    '--topic', topic,
    '--backend', 'codex',
  ]);
  runNode(['scripts/hunt-tools.mjs', 'preflight-assignments',
    '--run-id', runId,
    '--topic', topic,
    '--backend', 'codex',
  ]);

  const assignments = await readJson(path.join(runDir, 'assignments.json'));
  assert(assignments.profiles_used.includes('domain-availability'), 'profile not used');
  assert(assignments.assignments.length === 5, 'expected five lens assignments');
  assert(assignments.assignments.every((row) => row.mcp_servers_required?.[0]?.id === 'mcp-domain-availability'), 'MCP declaration missing');
  assert(assignments.assignments.map((row) => row.candidate_lens).join(',') === 'literal-word,place-name,older-word,function-verb,adjacent-concept', 'lens order drifted');

  const preflight = await readJson(path.join(runDir, 'preflight.json'));
  assert(preflight.status === 'ok', 'preflight did not pass');
  assert(preflight.assignments_passed === 5, 'not all domain assignments passed');
  assert(preflight.assignments.every((row) => row.mcp_health?.[0]?.command_available), 'WHOIS MCP command not reachable');
  assert(preflight.assignments.every((row) => row.mcp_health?.[0]?.configured), 'WHOIS MCP not configured');

  const manifest = await readJson(path.join(runDir, 'mcp', 'wave1-1.json'));
  assert(manifest.mcp_servers_required?.[0]?.expected_tools?.includes('check_domain'), 'manifest missing check_domain');

  const pendingDir = path.join(runDir, 'pending-gems');
  const scoutsDir = path.join(runDir, 'scouts');
  await fs.mkdir(scoutsDir, { recursive: true });
  await fs.writeFile(path.join(scoutsDir, 'wave1-1.json'), JSON.stringify([domainGemFixture()], null, 2));
  const scoutReturn = runNode(['scripts/hunt-tools.mjs', 'record-scout-return',
    '--run-id', runId,
    '--scout-id', 'wave1-1',
    '--wave', '1',
    '--search-kind', 'web',
    '--query', 'domain smoke literal lens',
  ]);
  const scoutResult = JSON.parse(scoutReturn.stdout);
  assert(scoutResult.candidate_count === 1, 'scout return candidate count missing');

  await fs.mkdir(pendingDir, { recursive: true });
  await fs.writeFile(path.join(pendingDir, '001.json'), JSON.stringify(domainGemFixture(), null, 2));

  runNode(['scripts/hunt-tools.mjs', 'record-run-start',
    '--run-id', runId,
    '--backend', 'codex',
    '--topic', topic,
  ], { REPO_HUNTER_DB: tempDb });
  const record = runNode(['scripts/hunt-tools.mjs', 'record-gem',
    '--run-id', runId,
    '--rank', '1',
  ], { REPO_HUNTER_DB: tempDb });
  const result = JSON.parse(record.stdout);
  assert(result.source_key === 'domain:datatilsyn.dk', `wrong source key: ${result.source_key}`);

  const dbRows = sqlite(tempDb, 'SELECT g.source_key, gs.status FROM gems g JOIN gem_status gs ON gs.gem_id = g.id;');
  assert(dbRows.trim() === 'domain:datatilsyn.dk|shortlist', `unexpected DB rows: ${dbRows}`);

  runNode(['scripts/hunt-tools.mjs', 'finalize-run',
    '--run-id', runId,
    '--candidates-promoted', '1',
  ], { REPO_HUNTER_DB: tempDb });
  const finalManifest = await readJson(path.join(runDir, 'manifest.json'));
  assert(finalManifest.search_backend === 'web', 'final manifest missing search_backend');
  assert(finalManifest.depth === 'standard', 'final manifest missing depth');
  assert(finalManifest.preset === 'balanced', 'final manifest missing preset');
  const query = finalManifest.queries.find((row) => row.scout_id === 'wave1-1');
  assert(query?.candidates_returned === 1, 'final manifest missing candidates_returned');

  console.log('domain-availability-smoke passed');
} finally {
  await fs.rm(runDir, { recursive: true, force: true });
  await fs.rm(tempDir, { recursive: true, force: true });
}

function runNode(args, env = {}) {
  const result = spawnSync('node', args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${args.join(' ')} failed\n${result.stderr || result.stdout}`);
  }
  return result;
}

function initTempDb(dbPath) {
  sqlite(dbPath, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      backend TEXT,
      finished_at TEXT,
      hunters_spawned INTEGER DEFAULT 0,
      candidates_promoted INTEGER DEFAULT 0,
      gems_kept INTEGER DEFAULT 0,
      gems_borderline INTEGER DEFAULT 0,
      gems_duplicate INTEGER DEFAULT 0,
      nickname TEXT,
      notes TEXT,
      topic TEXT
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
      gem_id INTEGER NOT NULL REFERENCES gems(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('shortlist', 'approved', 'rejected')),
      changed_at TEXT NOT NULL,
      note TEXT,
      PRIMARY KEY (gem_id, run_id)
    );
  `);
}

function sqlite(dbPath, sql) {
  const result = spawnSync('sqlite3', [dbPath, sql], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(result.stderr || `sqlite3 exit ${result.status}`);
  return result.stdout;
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function domainGemFixture() {
  const checkedAt = new Date().toISOString();
  return {
    title: 'datatilsyn.dk',
    summary: 'A plain Danish authority-flavored name for a data governance service.',
    confidence: 0.82,
    tier: 'T1',
    language: 'da',
    flavor: 'literal-word',
    profile: 'domain-availability',
    search_kind: 'web',
    domain: 'datatilsyn.dk',
    display_domain: 'datatilsyn.dk',
    ascii_domain: 'datatilsyn.dk',
    primary_tld: '.dk',
    secondary_tlds: ['.com', '.eu', '.org'],
    lens: 'literal-word',
    tlds: {
      '.dk': {
        domain: 'datatilsyn.dk',
        available: true,
        status: 'available',
        availability_confidence: 'high',
        registrar_price_usd: null,
        source_url: 'mcp://mcp-domain-availability/check_domain',
        checked_at: checkedAt,
      },
    },
    trademark_flags: [],
    brand_collision_flags: [],
    audience_fit_note: 'Reads like a public-sector place, not a SaaS vendor.',
    source: {
      backend: 'web',
      url: 'mcp://mcp-domain-availability/check_domain/datatilsyn.dk',
      title: 'Domain availability check',
      fetched_at: checkedAt,
    },
    raw_content: 'Availability evidence from the smoke fixture.',
  };
}
