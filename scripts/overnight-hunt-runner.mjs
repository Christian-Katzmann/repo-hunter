#!/usr/bin/env node
// Overnight hunt runner.
//
// Drives Repo Hunter through the viewer HTTP API, one hunt at a time. The
// viewer owns orchestration details: budget split, in-progress markers, backend
// concurrency guard, and synthesis handoff. This runner owns queue sequencing,
// server compatibility, partial-run classification, and process cleanup.

import { setTimeout as sleep } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const RUNNER_CAPABILITY = 'overnight-runner-v2';
export const REQUIRED_SERVER_CAPABILITIES = Object.freeze([
  'api-health-v1',
  'runner-compatible-v1',
  'rich-current-v1',
]);

const DEFAULT_QUEUE = path.join(ROOT, 'state', 'overnight-queue-2026-06-05.json');
const VALID_BACKENDS = new Set(['claude', 'codex']);

export function cleanedEnv(source = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(ANTHROPIC|CLAUDE|CODEX)/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function positiveInt(value, fallback) {
  return Math.floor(positiveNumber(value, fallback));
}

function backendDefaults(backend, env = process.env) {
  if (backend === 'codex') {
    return {
      models: {
        orchestrator: env.HUNT_ORCH || 'gpt-5.5/high',
        scouts: env.HUNT_SCOUTS || 'gpt-5.4/high',
        synthesis: env.HUNT_SYNTH || 'gpt-5.5/xhigh',
      },
      huntMaxMin: positiveInt(env.HUNT_MAX_MIN, 95),
    };
  }
  return {
    models: {
      orchestrator: env.HUNT_ORCH || 'opus-4.8',
      scouts: env.HUNT_SCOUTS || 'sonnet-4.6',
      synthesis: env.HUNT_SYNTH || 'opus-4.8',
    },
    huntMaxMin: positiveInt(env.HUNT_MAX_MIN, 75),
  };
}

export function buildConfig(env = process.env, root = ROOT) {
  const backend = String(env.HUNT_BACKEND || 'claude').trim().toLowerCase();
  if (!VALID_BACKENDS.has(backend)) {
    throw new Error(`unsupported HUNT_BACKEND="${backend}"`);
  }
  const defaults = backendDefaults(backend, env);
  const stateSuffix = backend === 'claude' ? '' : `.${backend}`;
  return {
    root,
    backend,
    port: positiveInt(env.HUNT_PORT, 5050),
    portAuto: env.HUNT_PORT_AUTO !== '0',
    portSearchLimit: positiveInt(env.HUNT_PORT_SEARCH_LIMIT, 20),
    queueFile: env.HUNT_QUEUE || DEFAULT_QUEUE,
    // CL10 — claude overnight-smooth default: standard depth + balanced preset
    // (full wave1+wave2+Opus-synth, ~15-20 min, fewer walkers) covers the whole
    // queue in a night where deep/heavy only does ~6-9. Codex keeps its tuned
    // deep/heavy. Override either via HUNT_DEPTH / HUNT_PRESET.
    depth: env.HUNT_DEPTH || (backend === 'claude' ? 'standard' : 'deep'),
    preset: env.HUNT_PRESET || (backend === 'claude' ? 'balanced' : 'heavy'),
    models: defaults.models,
    budget: {
      scout_usd: positiveNumber(env.HUNT_SCOUT_USD, backend === 'codex' ? 28 : 18),
      synth_usd: positiveNumber(env.HUNT_SYNTH_USD, backend === 'codex' ? 8 : 6),
      hard_cap_buffer_usd: positiveNumber(env.HUNT_BUFFER_USD, backend === 'codex' ? 4 : 3),
    },
    costCapUsd: env.HUNT_COST_CAP_USD ? positiveNumber(env.HUNT_COST_CAP_USD, null) : null,
    stopHHMM: String(env.HUNT_STOP_HHMM || '0645').padStart(4, '0'),
    pollSecs: positiveInt(env.HUNT_POLL_SECS, 30),
    huntMaxMin: defaults.huntMaxMin,
    idleMaxMin: positiveInt(env.HUNT_IDLE_MAX_MIN, 5),
    stallWarnMin: positiveNumber(env.HUNT_STALL_WARN_MIN, 8),
    artifactStallWarnMin: positiveNumber(env.HUNT_ARTIFACT_STALL_WARN_MIN, 8),
    startIndex: Math.max(0, positiveInt(env.HUNT_START_INDEX, 0)),
    limit: env.HUNT_LIMIT ? Math.max(0, positiveInt(env.HUNT_LIMIT, 0)) : null,
    stopOnPartial: env.HUNT_STOP_ON_PARTIAL === '1',
    minCodexTimeoutMs: positiveInt(env.HUNT_MIN_CODEX_TIMEOUT_MS, 90 * 60 * 1000),
    statusFile: env.HUNT_STATUS_FILE || path.join(root, 'state', `overnight-status${stateSuffix}.json`),
    pidFile: env.HUNT_PID_FILE || path.join(root, 'state', `overnight-runner${stateSuffix}.pid`),
  };
}

export function normalizeQueue(raw) {
  const rows = Array.isArray(raw) ? raw : raw?.hunts;
  if (!Array.isArray(rows)) throw new Error('queue file must be an array or an object with a hunts array');
  return rows.map((row, index) => {
    const topic = typeof row === 'string'
      ? row
      : String(row?.topic || row?.prompt || row?.query || '').trim();
    if (!topic) throw new Error(`queue hunt #${index + 1} is missing topic`);
    const label = typeof row === 'object' && row?.label
      ? String(row.label)
      : topic.replace(/\s+/g, ' ').slice(0, 92);
    return {
      ...((row && typeof row === 'object') ? row : {}),
      n: row?.n ?? index + 1,
      label,
      topic,
    };
  });
}

export function pidMetadata(cfg, pid = process.pid, argv = process.argv) {
  return {
    version: 1,
    capability: RUNNER_CAPABILITY,
    pid,
    backend: cfg.backend,
    port: cfg.port,
    root: cfg.root,
    queueFile: cfg.queueFile,
    statusFile: cfg.statusFile,
    startedAt: new Date().toISOString(),
    command: argv.join(' '),
  };
}

async function writePidFile(cfg) {
  await mkdir(path.dirname(cfg.pidFile), { recursive: true });
  await writeFile(cfg.pidFile, JSON.stringify(pidMetadata(cfg), null, 2));
}

async function removeOwnedPidFile(cfg) {
  try {
    const raw = await readFile(cfg.pidFile, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed?.pid !== process.pid) return false;
  } catch {}
  try {
    await rm(cfg.pidFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function countEntries(dir) {
  try {
    return (await readdir(dir)).length;
  } catch {
    return 0;
  }
}

async function latestArtifact(root, runId) {
  const runDir = path.join(root, 'digest', 'runs', runId);
  const candidates = [];
  const add = async (rel, kind) => {
    const abs = path.join(runDir, rel);
    try {
      const s = await stat(abs);
      candidates.push({ kind, path: abs, rel, mtimeMs: s.mtimeMs, mtime: s.mtime.toISOString(), size: s.size });
    } catch {}
  };
  for (const [rel, kind] of [
    ['state.json', 'state'],
    ['progress.log', 'progress'],
    ['run.log', 'events'],
    ['candidates.ndjson', 'candidates'],
    ['manifest.json', 'manifest'],
    ['synthesis.md', 'synthesis'],
    ['assignments.json', 'assignments'],
    ['preflight.json', 'preflight'],
  ]) {
    await add(rel, kind);
  }
  for (const [dir, kind] of [['scouts', 'scout-output'], ['pending-gems', 'pending-gem'], ['gems', 'gem']]) {
    let names = [];
    try { names = await readdir(path.join(runDir, dir)); } catch {}
    for (const name of names.slice(0, 100)) await add(path.join(dir, name), kind);
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0] || null;
}

export async function inspectRunCompletion(root, runId) {
  if (!runId) return { ok: false, reason: 'missing-run-id', artifacts: [] };
  const runDir = path.join(root, 'digest', 'runs', runId);
  const manifestPath = path.join(runDir, 'manifest.json');
  const artifacts = {
    runDir,
    manifest: manifestPath,
    state: path.join(runDir, 'state.json'),
    runLog: path.join(runDir, 'run.log'),
    progress: path.join(runDir, 'progress.log'),
    candidates: path.join(runDir, 'candidates.ndjson'),
  };
  try {
    JSON.parse(await readFile(manifestPath, 'utf-8'));
    return { ok: true, reason: 'manifest', artifacts, latestArtifact: await latestArtifact(root, runId) };
  } catch {}

  let phase = 'unknown';
  let state = null;
  try {
    state = JSON.parse(await readFile(artifacts.state, 'utf-8'));
    phase = state.phase || phase;
  } catch {}

  let signal = null;
  let exitCode = null;
  try {
    const logText = await readFile(artifacts.runLog, 'utf-8');
    for (const line of logText.trim().split('\n').reverse()) {
      if (!line || line.startsWith('#')) continue;
      try {
        const event = JSON.parse(line);
        if (event?.type === 'exit') {
          signal = event.payload?.signal ?? null;
          exitCode = event.payload?.code ?? null;
          break;
        }
      } catch {}
    }
  } catch {}

  const reason = signal
    ? `signal-${signal}-before-manifest`
    : exitCode != null && exitCode !== 0
      ? `exit-${exitCode}-before-manifest`
      : `no-manifest-phase-${phase}`;
  return {
    ok: false,
    reason,
    phase,
    state,
    artifacts,
    latestArtifact: await latestArtifact(root, runId),
    scoutFiles: await countEntries(path.join(runDir, 'scouts')),
    pendingGems: await countEntries(path.join(runDir, 'pending-gems')),
    gemDirs: await countEntries(path.join(runDir, 'gems')),
    hasRunLog: await pathExists(artifacts.runLog),
  };
}

export function assessServerHealth(health, cfg) {
  const reasons = [];
  if (!health?.ok || health.service !== 'repo-hunter-viewer') reasons.push('not-repo-hunter-health');
  const caps = new Set(Array.isArray(health?.capabilities) ? health.capabilities : []);
  for (const cap of REQUIRED_SERVER_CAPABILITIES) {
    if (!caps.has(cap)) reasons.push(`missing-capability:${cap}`);
  }
  if (health?.server?.root && path.resolve(health.server.root) !== path.resolve(cfg.root)) {
    reasons.push(`root-mismatch:${health.server.root}`);
  }
  if (cfg.backend === 'codex') {
    const timeout = Number(health?.config?.codexRunTimeoutMs || 0);
    if (!Number.isFinite(timeout) || timeout < cfg.minCodexTimeoutMs) {
      reasons.push(`codex-timeout-too-low:${timeout || 'unknown'}`);
    }
  }
  return { compatible: reasons.length === 0, reasons };
}

function finiteMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function slotElapsedMs(slot, now) {
  const started = Date.parse(slot?.startedAt || '');
  return Number.isFinite(started) ? Math.max(0, now - started) : null;
}

function formatAgeMs(value) {
  return value == null ? 'none' : `${Math.round(value / 1000)}s`;
}

export function slotStallWarning(slot, cfg, now = Date.now()) {
  if (!slot) return null;
  const eventWarnMs = positiveNumber(cfg?.stallWarnMin, 8) * 60_000;
  const artifactWarnMs = positiveNumber(cfg?.artifactStallWarnMin, 8) * 60_000;
  const eventAgeMs = finiteMs(slot.lastEventAgeMs);
  const artifactAgeMs = finiteMs(
    slot.disk?.lastPersistedArtifactAgeMs ?? slot.disk?.lastArtifact?.ageMs,
  );
  const elapsedMs = slotElapsedMs(slot, now);
  const eventQuiet = eventAgeMs == null
    ? elapsedMs != null && elapsedMs >= eventWarnMs
    : eventAgeMs >= eventWarnMs;
  const artifactQuiet = artifactAgeMs == null
    ? elapsedMs != null && elapsedMs >= artifactWarnMs
    : artifactAgeMs >= artifactWarnMs;
  if (!eventQuiet || !artifactQuiet) return null;

  const activeScouts = Array.isArray(slot.activeScouts)
    ? slot.activeScouts.filter(Boolean)
    : [];
  const phase = slot.phase || slot.disk?.statePhase || 'unknown-phase';
  const kind = activeScouts.length
    ? 'scout-stall'
    : /final/i.test(phase)
      ? 'final-eval-stall'
      : 'phase-stall';
  const basisMs = Math.max(eventAgeMs ?? 0, artifactAgeMs ?? 0, elapsedMs ?? 0);
  const bucket = Math.max(1, Math.floor(basisMs / Math.max(eventWarnMs, artifactWarnMs, 1)));
  const scoutText = activeScouts.length ? ` active=${activeScouts.join(',')}` : '';
  const artifact = slot.disk?.lastArtifact;
  const artifactText = artifact
    ? `${artifact.kind}:${formatAgeMs(artifactAgeMs)}`
    : `none:${formatAgeMs(artifactAgeMs)}`;
  return {
    kind,
    key: `${slot.runId || '?'}:${kind}:${phase}:${activeScouts.join(',') || '-'}:${bucket}`,
    runId: slot.runId || null,
    phase,
    activeScouts,
    eventAgeMs,
    artifactAgeMs,
    lastArtifact: artifact ? { kind: artifact.kind, path: artifact.path, ageMs: artifactAgeMs } : null,
    message: `${kind} phase=${phase}${scoutText} event-age=${formatAgeMs(eventAgeMs)} last-artifact=${artifactText}`,
  };
}

async function canBindPort(port) {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    // Bind exactly like viewer/server.mjs (`server.listen(PORT)` → all
    // interfaces / `::`). Checking only 127.0.0.1 here would call a port "free"
    // that the desktop app holds on `::`, then the owned server would crash with
    // EADDRINUSE. The check must use the same interface as the real bind.
    server.listen(port);
  });
}

function minutesFromHHMM(hhmm) {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2));
}

function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}

function pastCutoff(stopHHMM) {
  const now = minutesFromHHMM(nowHHMM());
  const stop = minutesFromHHMM(stopHHMM);
  return now >= stop && now < 12 * 60;
}

function logPrefix() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export class OvernightRunner {
  constructor(cfg = buildConfig()) {
    this.cfg = { ...cfg };
    this.base = `http://localhost:${this.cfg.port}`;
    this.ownServer = null;
    this.stopping = false;
    this.status = {
      startedAt: new Date().toISOString(),
      backend: this.cfg.backend,
      port: this.cfg.port,
      cutoff: this.cfg.stopHHMM,
      limit: this.cfg.limit,
      runnerCapability: RUNNER_CAPABILITY,
      hunts: [],
      completed: 0,
      partial: 0,
      timedOut: 0,
      warnings: [],
    };
    this.stallWarningKeys = new Set();
  }

  log(...args) {
    console.log(logPrefix(), ...args);
  }

  setPort(port) {
    this.cfg.port = port;
    this.status.port = port;
    this.base = `http://localhost:${port}`;
  }

  async api(method, pathname, body, { base = this.base, timeoutMs = 10_000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}${pathname}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      let json = null;
      const text = await res.text();
      try { json = text ? JSON.parse(text) : null; } catch {}
      return { status: res.status, ok: res.ok, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  async probeHealth(port) {
    const base = `http://localhost:${port}`;
    try {
      const r = await this.api('GET', '/api/health', null, { base, timeoutMs: 1500 });
      if (r.ok && r.json) return { reachable: true, health: r.json };
    } catch {}
    return { reachable: false, health: null };
  }

  async waitForCompatibleHealth(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const probe = await this.probeHealth(port);
      if (probe.reachable) {
        const assessment = assessServerHealth(probe.health, this.cfg);
        if (assessment.compatible) return probe.health;
      }
      await sleep(500);
    }
    return null;
  }

  // Gem-promotion safety net (CL5 / CL11 / Codex C5). A run can "complete"
  // (manifest present) yet record 0 gems if the orchestrator improvised the
  // final-eval step and its inline script broke (see run 2026-06-05-110412).
  // When that happens but scouts found candidates, deterministically promote
  // them so an overnight never yields a hollow 0-gem "success". No-op when the
  // run already recorded gems or found nothing.
  async promoteIfEmpty(runId) {
    const dir = path.join(this.cfg.root, 'digest', 'runs', runId);
    let gemsKept = 0;
    try { gemsKept = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf-8')).gems_kept || 0; } catch {}
    let hasCandidates = false;
    try { hasCandidates = (await stat(path.join(dir, 'candidates.ndjson'))).size > 0; } catch {}
    if (gemsKept > 0 || !hasCandidates) return;
    this.log(`${runId}: completed with 0 recorded gems but candidates exist — auto-promoting (final-eval likely stalled)`);
    const res = spawnSync(process.execPath, ['scripts/hunt-tools.mjs', 'promote-candidates', '--run-id', runId], {
      cwd: this.cfg.root,
      env: cleanedEnv(),
      encoding: 'utf-8',
    });
    const out = (res.stdout || '').trim().split('\n').filter(Boolean).pop();
    this.log(`${runId}: promote-candidates → ${out || (res.stderr || '').trim() || `exit ${res.status}`}`);
  }

  async startOwnedServer(port) {
    this.log(`starting owned viewer server on :${port}`);
    this.ownServer = spawn(process.execPath, ['viewer/server.mjs'], {
      cwd: this.cfg.root,
      env: {
        ...cleanedEnv(),
        PORT: String(port),
        // CL3: overnight runs have no live viewer watching the token stream, so
        // drop the per-token partial-message events — the prime stdout
        // back-pressure suspect behind the setup wedge. Structured events still
        // flow. Override by exporting REPO_HUNTER_STREAM_PARTIALS=1.
        REPO_HUNTER_STREAM_PARTIALS: process.env.REPO_HUNTER_STREAM_PARTIALS ?? '0',
        ...(process.env.REPO_HUNTER_SETUP_WATCHDOG_MS
          ? { REPO_HUNTER_SETUP_WATCHDOG_MS: process.env.REPO_HUNTER_SETUP_WATCHDOG_MS }
          : {}),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: false,
    });
    const exited = new Promise((resolve) => {
      this.ownServer.once('exit', (code, signal) => {
        if (!this.stopping) this.log(`owned server exited code=${code ?? '?'} signal=${signal ?? '-'}`);
        resolve({ code, signal });
      });
    });
    // Race readiness against an early exit. If the port is held by a
    // non-compatible server (e.g. the desktop app) the spawned server dies with
    // EADDRINUSE almost immediately — surface that fast so ensureServer can roll
    // to the next port instead of blocking for the full health timeout.
    const outcome = await Promise.race([
      this.waitForCompatibleHealth(port, 60_000).then((health) => ({ health })),
      exited.then((info) => ({ exited: info })),
    ]);
    if (outcome.exited) {
      throw new Error(`owned server on :${port} exited before becoming healthy (code=${outcome.exited.code ?? '?'}) — port likely occupied`);
    }
    if (!outcome.health) throw new Error(`owned server on :${port} did not become compatible`);
    this.log(`owned server ready on :${port} (pid ${this.ownServer.pid})`);
  }

  async ensureServer() {
    for (let offset = 0; offset <= this.cfg.portSearchLimit; offset += 1) {
      const port = this.cfg.port + offset;
      const probe = await this.probeHealth(port);
      if (probe.reachable) {
        const assessment = assessServerHealth(probe.health, { ...this.cfg, port });
        if (assessment.compatible) {
          this.setPort(port);
          this.log(`reusing compatible server on :${port} (pid ${probe.health.server?.pid || '?'})`);
          return;
        }
        this.log(`server on :${port} is not compatible: ${assessment.reasons.join(', ')}`);
        if (!this.cfg.portAuto) throw new Error(`server on :${port} is incompatible`);
        continue;
      }
      if (!(await canBindPort(port))) {
        this.log(`port :${port} is occupied by a non-compatible process`);
        if (!this.cfg.portAuto) throw new Error(`port :${port} is occupied`);
        continue;
      }
      this.setPort(port);
      try {
        await this.startOwnedServer(port);
        return;
      } catch (err) {
        // The bind raced and lost (port grabbed between the free-check and
        // spawn, or an interface mismatch). Clean up the dead child and try the
        // next port under portAuto.
        this.log(`could not start owned server on :${port}: ${err.message}`);
        if (this.ownServer && !this.ownServer.killed) { try { this.ownServer.kill('SIGTERM'); } catch {} }
        this.ownServer = null;
        if (!this.cfg.portAuto) throw err;
        continue;
      }
    }
    throw new Error(`no compatible/free port found from :${this.cfg.port} through :${this.cfg.port + this.cfg.portSearchLimit}`);
  }

  async backendSlot() {
    const r = await this.api('GET', '/api/runs/current');
    if (!r.ok || !r.json) return undefined;
    return r.json.runs?.[this.cfg.backend];
  }

  async waitForIdle(maxMin = this.cfg.idleMaxMin) {
    const deadline = Date.now() + maxMin * 60_000;
    while (Date.now() < deadline) {
      const slot = await this.backendSlot().catch(() => undefined);
      if (slot === null) return true;
      if (slot === undefined) this.log('server unreachable while waiting for idle; retrying');
      await sleep(this.cfg.pollSecs * 1000);
    }
    return false;
  }

  async persistStatus() {
    this.status.updatedAt = new Date().toISOString();
    await mkdir(path.dirname(this.cfg.statusFile), { recursive: true });
    await writeFile(this.cfg.statusFile, JSON.stringify(this.status, null, 2));
  }

  async runOne(hunt, idx, total) {
    const tag = `[${idx + 1}/${total}] ${hunt.label}`;
    const entry = {
      n: hunt.n,
      label: hunt.label,
      topic: hunt.topic,
      startedAt: new Date().toISOString(),
      runId: null,
      outcome: null,
      minutes: null,
      evidence: null,
      warnings: [],
    };
    this.status.hunts.push(entry);
    await this.persistStatus();

    await this.ensureServer();
    if (!(await this.waitForIdle())) {
      this.log(`${tag} backend did not go idle; cancelling ${this.cfg.backend} slot only`);
      await this.api('DELETE', `/api/runs/current?backend=${encodeURIComponent(this.cfg.backend)}`).catch(() => {});
      await this.waitForIdle();
    }

    const body = {
      topic: hunt.topic,
      depth: this.cfg.depth,
      preset: this.cfg.preset,
      backend: this.cfg.backend,
      models: this.cfg.models,
      budget: this.cfg.budget,
      ...(this.cfg.costCapUsd != null ? { costCapUsd: this.cfg.costCapUsd } : {}),
    };
    this.log(`${tag} launching backend=${this.cfg.backend} depth=${this.cfg.depth} preset=${this.cfg.preset} models=${JSON.stringify(this.cfg.models)}`);
    let post = await this.api('POST', '/api/runs/new', body);
    if (post.status === 409) {
      this.log(`${tag} got 409; waiting for idle and retrying once`);
      await this.waitForIdle();
      post = await this.api('POST', '/api/runs/new', body);
    }
    if (!post.ok) {
      entry.outcome = `launch-failed:${post.status}`;
      entry.evidence = post.json || post.text || null;
      await this.persistStatus();
      this.log(`${tag} launch failed status=${post.status} ${post.json?.error || post.text || ''}`);
      return;
    }

    entry.runId = post.json?.runId || null;
    this.log(`${tag} running as ${entry.runId}`);
    await this.persistStatus();

    const started = Date.now();
    let lastHeartbeat = '';
    while (!this.stopping) {
      await sleep(this.cfg.pollSecs * 1000);
      const mins = (Date.now() - started) / 60_000;
      const slot = await this.backendSlot().catch(() => undefined);
      if (slot === null) {
        const completion = await inspectRunCompletion(this.cfg.root, entry.runId);
        entry.outcome = completion.ok ? 'completed' : `partial:${completion.reason}`;
        entry.minutes = Math.round(mins);
        entry.evidence = completion;
        if (completion.ok) {
          await this.promoteIfEmpty(entry.runId);
          this.status.completed += 1;
          this.log(`${tag} DONE in ${entry.minutes} min (${entry.runId})`);
        } else {
          this.status.partial += 1;
          this.log(`${tag} PARTIAL in ${entry.minutes} min reason=${completion.reason} (${entry.runId})`);
        }
        await this.persistStatus();
        if (!completion.ok && this.cfg.stopOnPartial) {
          throw new Error(`partial-run:${entry.runId}:${completion.reason}`);
        }
        return;
      }
      if (slot) {
        const artifact = slot.disk?.lastArtifact;
        const heartbeat = [
          slot.phase || 'unknown-phase',
          `${Math.round(mins)}m`,
          `${slot.candidatesCount ?? 0} candidates`,
          slot.lastEventAgeMs != null ? `event-age=${Math.round(slot.lastEventAgeMs / 1000)}s` : null,
          artifact ? `last-artifact=${artifact.kind}:${Math.round((artifact.ageMs || 0) / 1000)}s` : 'no-artifact',
          slot.activeScouts?.length ? `active=${slot.activeScouts.join(',')}` : null,
        ].filter(Boolean).join(' ');
        if (heartbeat !== lastHeartbeat) {
          this.log(`${tag} ${heartbeat}`);
          lastHeartbeat = heartbeat;
        }
        const warning = slotStallWarning(slot, this.cfg);
        if (warning && !this.stallWarningKeys.has(warning.key)) {
          this.stallWarningKeys.add(warning.key);
          const warningEntry = { at: new Date().toISOString(), ...warning };
          entry.warnings.push(warningEntry);
          this.status.warnings.push(warningEntry);
          this.log(`${tag} WARN ${warning.message}`);
          await this.persistStatus();
        }
      }
      if (mins > this.cfg.huntMaxMin) {
        this.status.timedOut += 1;
        this.log(`${tag} exceeded ${this.cfg.huntMaxMin} min; cancelling ${this.cfg.backend} slot`);
        await this.api('DELETE', `/api/runs/current?backend=${encodeURIComponent(this.cfg.backend)}`).catch(() => {});
        await this.waitForIdle();
        const completion = await inspectRunCompletion(this.cfg.root, entry.runId);
        entry.outcome = `timed-out:${completion.reason}`;
        entry.minutes = Math.round(mins);
        entry.evidence = completion;
        await this.persistStatus();
        return;
      }
    }
  }

  async stopOwnedServer() {
    if (!this.ownServer || this.ownServer.exitCode != null || this.ownServer.signalCode != null) return;
    try {
      const r = await this.api('GET', '/api/runs/current', null, { timeoutMs: 1500 });
      const other = Object.entries(r.json?.runs || {})
        .filter(([backend, slot]) => backend !== this.cfg.backend && slot);
      if (other.length) {
        this.log(`not stopping owned server because another backend is active: ${other.map(([b]) => b).join(', ')}`);
        return;
      }
    } catch {}
    this.stopping = true;
    this.log(`stopping owned viewer server pid ${this.ownServer.pid}`);
    const child = this.ownServer;
    const exited = child.exitCode != null || child.signalCode != null
      ? Promise.resolve()
      : new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const done = await Promise.race([
      exited.then(() => true),
      sleep(3000).then(() => false),
    ]);
    if (!done) {
      try { child.kill('SIGKILL'); } catch {}
      await Promise.race([exited, sleep(1000)]);
    }
  }

  async shutdown(reason, { cancelActive = false } = {}) {
    if (this.stopping && reason !== 'cleanup') return;
    this.stopping = true;
    this.status.finishedAt = new Date().toISOString();
    this.status.endReason = reason;
    if (cancelActive) {
      await this.api('DELETE', `/api/runs/current?backend=${encodeURIComponent(this.cfg.backend)}`).catch(() => {});
    }
    await this.persistStatus().catch(() => {});
    await this.stopOwnedServer();
    await removeOwnedPidFile(this.cfg);
  }

  async run() {
    const raw = JSON.parse(await readFile(this.cfg.queueFile, 'utf-8'));
    const hunts = normalizeQueue(raw);
    this.status.total = hunts.length;
    await writePidFile(this.cfg);
    this.log(`runner up pid=${process.pid} backend=${this.cfg.backend} queue=${hunts.length} startIndex=${this.cfg.startIndex} cutoff=${this.cfg.stopHHMM}`);
    await this.ensureServer();
    await writePidFile(this.cfg);
    await this.persistStatus();
    try {
      const stopIndex = this.cfg.limit == null
        ? hunts.length
        : Math.min(hunts.length, this.cfg.startIndex + this.cfg.limit);
      for (let i = this.cfg.startIndex; i < stopIndex; i += 1) {
        if (pastCutoff(this.cfg.stopHHMM)) {
          this.log(`cutoff ${this.cfg.stopHHMM} reached; ${hunts.length - i} hunts left`);
          break;
        }
        await this.runOne(hunts[i], i, hunts.length);
      }
      await this.shutdown('queue-complete-or-cutoff');
    } catch (err) {
      await this.shutdown(err?.message || 'fatal-error', { cancelActive: true });
      throw err;
    }
  }
}

async function main() {
  const runner = new OvernightRunner(buildConfig());
  process.once('SIGINT', () => {
    runner.shutdown('SIGINT', { cancelActive: true }).finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    runner.shutdown('SIGTERM', { cancelActive: true }).finally(() => process.exit(0));
  });
  await runner.run();
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    console.error(logPrefix(), 'FATAL', err?.stack || err?.message || String(err));
    process.exit(1);
  });
}
