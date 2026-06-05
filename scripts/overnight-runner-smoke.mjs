#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  REQUIRED_SERVER_CAPABILITIES,
  assessServerHealth,
  buildConfig,
  cleanedEnv,
  inspectRunCompletion,
  normalizeQueue,
  slotStallWarning,
} from './overnight-hunt-runner.mjs';

const env = cleanedEnv({
  PATH: '/usr/bin',
  HOME: '/tmp/home',
  ANTHROPIC_AUTH_TOKEN: 'bad',
  CLAUDECODE: '1',
  CLAUDE_FOO: 'bad',
  CODEX_CLI: '/bad/codex',
  CODEX_SANDBOX: 'bad',
  HUNT_BACKEND: 'codex',
});
assert.equal(env.PATH, '/usr/bin');
assert.equal(env.HOME, '/tmp/home');
assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
assert.equal(env.CLAUDECODE, undefined);
assert.equal(env.CLAUDE_FOO, undefined);
assert.equal(env.CODEX_CLI, undefined);
assert.equal(env.CODEX_SANDBOX, undefined);

const cfg = buildConfig({
  HUNT_BACKEND: 'codex',
  HUNT_PORT: '6123',
  HUNT_QUEUE: '/tmp/queue.json',
  HUNT_STOP_ON_PARTIAL: '1',
  HUNT_LIMIT: '1',
  HUNT_STALL_WARN_MIN: '2.5',
  HUNT_ARTIFACT_STALL_WARN_MIN: '3',
}, '/repo/root');
assert.equal(cfg.backend, 'codex');
assert.equal(cfg.port, 6123);
assert.equal(cfg.models.orchestrator, 'gpt-5.5/high');
assert.equal(cfg.models.scouts, 'gpt-5.4/high');
assert.equal(cfg.stopOnPartial, true);
assert.equal(cfg.limit, 1);
assert.equal(cfg.stallWarnMin, 2.5);
assert.equal(cfg.artifactStallWarnMin, 3);
assert.equal(cfg.statusFile, '/repo/root/state/overnight-status.codex.json');
assert.equal(cfg.pidFile, '/repo/root/state/overnight-runner.codex.pid');

const hunts = normalizeQueue({
  hunts: [
    { topic: 'BACKEND=github: robust sync engines', label: 'sync' },
    'BACKEND=web: public datasets with citations',
  ],
});
assert.equal(hunts.length, 2);
assert.equal(hunts[0].label, 'sync');
assert.equal(hunts[1].n, 2);

const goodHealth = {
  ok: true,
  service: 'repo-hunter-viewer',
  capabilities: REQUIRED_SERVER_CAPABILITIES,
  server: { root: '/repo/root' },
  config: { codexRunTimeoutMs: 90 * 60 * 1000 },
};
assert.equal(assessServerHealth(goodHealth, cfg).compatible, true);

const badHealth = {
  ...goodHealth,
  capabilities: ['api-health-v1'],
  config: { codexRunTimeoutMs: 50 * 60 * 1000 },
};
const bad = assessServerHealth(badHealth, cfg);
assert.equal(bad.compatible, false);
assert.ok(bad.reasons.some((r) => r.startsWith('missing-capability:')));
assert.ok(bad.reasons.some((r) => r.startsWith('codex-timeout-too-low:')));

const now = Date.parse('2026-06-05T08:00:00.000Z');
assert.equal(slotStallWarning({
  runId: 'run-ok',
  phase: 'wave1',
  startedAt: new Date(now - 10 * 60_000).toISOString(),
  lastEventAgeMs: 9 * 60_000,
  activeScouts: ['wave1-1'],
  disk: { lastPersistedArtifactAgeMs: 30_000, lastArtifact: { kind: 'progress', path: 'progress.log' } },
}, { stallWarnMin: 8, artifactStallWarnMin: 8 }, now), null);

const scoutStall = slotStallWarning({
  runId: 'run-stall',
  phase: 'wave1',
  startedAt: new Date(now - 12 * 60_000).toISOString(),
  lastEventAgeMs: 9 * 60_000,
  activeScouts: ['wave1-2'],
  disk: { lastPersistedArtifactAgeMs: 10 * 60_000, lastArtifact: { kind: 'scout-output', path: 'scouts/wave1-2.json' } },
}, { stallWarnMin: 8, artifactStallWarnMin: 8 }, now);
assert.equal(scoutStall.kind, 'scout-stall');
assert.equal(scoutStall.phase, 'wave1');
assert.deepEqual(scoutStall.activeScouts, ['wave1-2']);
assert.match(scoutStall.message, /wave1-2/);
assert.match(scoutStall.message, /event-age=540s/);
assert.match(scoutStall.key, /^run-stall:scout-stall:wave1:wave1-2:/);

const finalEvalStall = slotStallWarning({
  runId: 'run-final',
  phase: 'final_eval',
  startedAt: new Date(now - 12 * 60_000).toISOString(),
  lastEventAgeMs: 9 * 60_000,
  activeScouts: [],
  disk: { lastPersistedArtifactAgeMs: 10 * 60_000, lastArtifact: { kind: 'candidates', path: 'candidates.ndjson' } },
}, { stallWarnMin: 8, artifactStallWarnMin: 8 }, now);
assert.equal(finalEvalStall.kind, 'final-eval-stall');
assert.match(finalEvalStall.message, /phase=final_eval/);

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-runner-smoke-'));
try {
  const okRun = '2026-06-05-100000';
  const okDir = path.join(tmp, 'digest', 'runs', okRun);
  await fs.mkdir(okDir, { recursive: true });
  await fs.writeFile(path.join(okDir, 'manifest.json'), JSON.stringify({ version: 1, gems: [] }));
  const ok = await inspectRunCompletion(tmp, okRun);
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, 'manifest');

  const partialRun = '2026-06-05-100100';
  const partialDir = path.join(tmp, 'digest', 'runs', partialRun);
  await fs.mkdir(partialDir, { recursive: true });
  await fs.writeFile(path.join(partialDir, 'state.json'), JSON.stringify({ phase: 'wave2_walkers' }));
  await fs.writeFile(
    path.join(partialDir, 'run.log'),
    `# format: structured-events-v1\n${JSON.stringify({ type: 'exit', payload: { code: null, signal: 'SIGTERM' } })}\n`,
  );
  const partial = await inspectRunCompletion(tmp, partialRun);
  assert.equal(partial.ok, false);
  assert.equal(partial.reason, 'signal-SIGTERM-before-manifest');
  assert.equal(partial.phase, 'wave2_walkers');
  assert.equal(partial.hasRunLog, true);
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}

console.log('overnight-runner-smoke passed');
