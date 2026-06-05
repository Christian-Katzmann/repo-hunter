#!/usr/bin/env node
// CL7 — partial-run detection for the claude backend.
//
// Regression for the overnight cascade where 4 back-to-back 401s were each
// marked "DONE in 1 min" because the runner treated "backend slot null" as
// success. The runner now classifies completion from on-disk artifacts via
// inspectRunCompletion(root, runId): only a parseable manifest.json counts as
// done; everything else is a partial with a specific reason. With
// HUNT_STOP_ON_PARTIAL=1 the batch halts instead of cascading.
//
// This proves the four claude-relevant shapes classify correctly. It imports
// the real exported helper (no hunt, no server, no network).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { inspectRunCompletion } from './overnight-hunt-runner.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overnight-runner-claude-'));
const runsDir = path.join(root, 'digest', 'runs');

function makeRun(id, files = {}) {
  const dir = path.join(runsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return id;
}

try {
  // 1) Clean completion — manifest.json present and parseable.
  const done = makeRun('2099-01-01-000001', {
    'manifest.json': { runId: '2099-01-01-000001', gems: [] },
    'state.json': { phase: 'synthesis' },
  });
  let r = await inspectRunCompletion(root, done);
  assert.equal(r.ok, true, `completed run should be ok: ${JSON.stringify(r)}`);
  assert.equal(r.reason, 'manifest');

  // 2) The 401 / auth-fail shape — child died in ~1s, no artifacts at all.
  //    This is the exact cascade trigger; it must NOT read as completed.
  const auth401 = makeRun('2099-01-01-000002');
  r = await inspectRunCompletion(root, auth401);
  assert.equal(r.ok, false, `401 shape must be partial: ${JSON.stringify(r)}`);
  assert.equal(r.reason, 'no-manifest-phase-unknown');

  // 3) The setup wedge — state.json frozen at phase=setup, no manifest.
  const wedged = makeRun('2099-01-01-000003', { 'state.json': { phase: 'setup' } });
  r = await inspectRunCompletion(root, wedged);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-manifest-phase-setup');

  // 4) Killed mid-flight — run.log carries an exit event with a signal, no
  //    manifest yet (e.g. the per-hunt ceiling or watchdog SIGTERM'd it).
  const killed = makeRun('2099-01-01-000004', {
    'state.json': { phase: 'wave2_refined' },
    'run.log':
      '# Repo Hunter run log — 2099-01-01-000004\n'
      + `${JSON.stringify({ type: 'phase', payload: { phase: 'wave2_refined' } })}\n`
      + `${JSON.stringify({ type: 'exit', payload: { code: null, signal: 'SIGTERM' } })}\n`,
  });
  r = await inspectRunCompletion(root, killed);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'signal-SIGTERM-before-manifest');

  // 5) Missing run id — defensive.
  r = await inspectRunCompletion(root, null);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing-run-id');

  console.log('overnight-runner-claude-smoke passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
