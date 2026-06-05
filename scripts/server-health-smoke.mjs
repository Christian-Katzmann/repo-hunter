#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const PORT = 5098;

let server = null;
try {
  server = spawn(process.execPath, ['viewer/server.mjs'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT) },
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});

  const health = await waitForJson(`http://localhost:${PORT}/api/health`, 7000);
  assert.equal(health.ok, true);
  assert.equal(health.service, 'repo-hunter-viewer');
  assert.ok(health.capabilities.includes('api-health-v1'));
  assert.ok(health.capabilities.includes('runner-compatible-v1'));
  assert.ok(health.capabilities.includes('rich-current-v1'));
  assert.equal(health.server.port, PORT);
  assert.equal(health.server.pid, server.pid);
  assert.ok(health.config.codexRunTimeoutMs >= 90 * 60 * 1000);

  const current = await waitForJson(`http://localhost:${PORT}/api/runs/current`, 2000);
  assert.deepEqual(Object.keys(current.runs).sort(), ['claude', 'codex']);
  assert.equal(current.runs.claude, null);
  assert.equal(current.runs.codex, null);

  console.log('server-health-smoke passed');
} finally {
  if (server) {
    await stopProcess(server);
    await assertPortClosed(PORT);
  }
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(50);
  }
  throw lastError || new Error(`timeout waiting for ${url}`);
}

async function stopProcess(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const done = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
  if (!done) {
    child.kill('SIGKILL');
    await exited;
  }
}

async function assertPortClosed(port) {
  for (let i = 0; i < 20; i += 1) {
    try {
      await fetch(`http://localhost:${port}/api/health`);
    } catch {
      return;
    }
    await sleep(100);
  }
  throw new Error(`port ${port} still responds after server shutdown`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
