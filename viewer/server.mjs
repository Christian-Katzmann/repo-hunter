// Repo Hunter viewer server.
// Reads digest/runs/ and exposes a small JSON API. No npm deps.
//
// Endpoints:
//   GET  /api/runs                       → list of run summaries
//   GET  /api/runs/:ts                   → full manifest with gem details merged in
//   GET  /api/runs/:ts/gems/:id          → { meta, content, notes, status? } for one gem
//   GET  /api/runs/:ts/synthesis         → synthesis.md text
//   POST /api/runs/new                   → kick off a new hunt run
//   GET  /api/runs/current               → current-run status (idle | running)
//   GET  /api/runs/stream                → SSE: live log lines from the running hunt
//   DELETE /api/runs/current             → cancel the running hunt
//   GET  /api/buckets/:bucket            → cross-run gems in 'shortlist' or 'approved'
//   POST /api/gems/status                → { source_key, status, note? } — set bucket
// Static files (index.html, style.css, app.js) served from this directory.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import url from 'node:url';
import { spawn, execSync } from 'node:child_process';

const PORT = parseInt(process.env.PORT ?? '5050', 10);
const VIEWER = import.meta.dirname;
const ROOT = path.resolve(VIEWER, '..');
const DIGEST = path.join(ROOT, 'digest', 'runs');
const HUNT_MD = path.join(ROOT, 'orchestrator', 'hunt.md');
const DB_PATH = path.join(ROOT, 'state', 'findings.db');
const MAX_BUDGET_USD = '10';
const LOG_BUFFER_LIMIT = 600;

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

  // In-progress run, if any, sits at the top so the dropdown shows it.
  if (currentRun) {
    const runId = await detectRunId();
    runs.push({
      timestamp: runId || 'pending',
      version: 'in-progress',
      in_progress: true,
      config: currentRun.config,
      gems_kept: 0,
      gems_borderline: 0,
      gems_duplicate: 0,
      synthesis_written: false,
    });
  }

  for (const d of dirs.sort().reverse()) {
    // Skip if this dir is the in-progress run (already added above).
    if (currentRun && runs[0]?.timestamp === d) continue;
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
      });
    } catch {}
  }
  return runs;
}

async function getRun(ts) {
  const m = await safeRead(path.join(DIGEST, ts, 'manifest.json'));
  if (!m) return null;
  const manifest = JSON.parse(m);
  manifest.timestamp ||= ts;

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
        if (meta.source?.repo && meta.source?.path) {
          gem.source_key = `${meta.source.repo}:${meta.source.path}`;
        }
      } catch {}
    }
  }

  // Single batch query: pull all bucket statuses for this run's gems.
  const sourceKeys = (manifest.gems || [])
    .map((g) => g.source_key)
    .filter(Boolean);
  if (sourceKeys.length) {
    const inList = sourceKeys.map(sq).join(',');
    const rows = dbQuery(
      `SELECT g.source_key, gs.status, gs.changed_at
       FROM gems g JOIN gem_status gs ON g.id = gs.gem_id
       WHERE g.source_key IN (${inList});`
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

  return manifest;
}

async function getGem(ts, id) {
  const dir = path.join(DIGEST, ts, 'gems', id);
  const metaRaw = await safeRead(path.join(dir, 'meta.json'));
  if (!metaRaw) return null;
  const meta = JSON.parse(metaRaw);
  const sourceKey = meta.source ? `${meta.source.repo}:${meta.source.path}` : null;
  let status = null;
  if (sourceKey) {
    const rows = dbQuery(
      `SELECT gs.status, gs.changed_at, gs.note
       FROM gems g JOIN gem_status gs ON g.id = gs.gem_id
       WHERE g.source_key = ${sq(sourceKey)};`
    );
    if (rows.length) status = rows[0];
  }
  return {
    meta,
    content: (await safeRead(path.join(dir, 'content.md'))) || '',
    notes: (await safeRead(path.join(dir, 'notes.md'))) || '',
    source_key: sourceKey,
    status,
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

// ─── bucket queries ────────────────────────────────────────────────

async function getBucketGems(bucket) {
  if (!['shortlist', 'approved'].includes(bucket)) return [];

  const rows = dbQuery(`
    SELECT g.id, g.source_key, g.title, g.url, g.tier, g.flavor,
           g.ecosystem, g.language, g.domain, g.best_confidence, g.best_run,
           gs.status, gs.changed_at AS status_changed_at, gs.note AS status_note
    FROM gems g
    JOIN gem_status gs ON g.id = gs.gem_id
    WHERE gs.status = ${sq(bucket)}
    ORDER BY gs.changed_at DESC;
  `);

  // for each row, locate the gem in its run's manifest to get summary +
  // the per-run gem id (NNN), so the UI can deep-link to its detail view.
  for (const row of rows) {
    if (!row.best_run) continue;
    const manifestRaw = await safeRead(path.join(DIGEST, row.best_run, 'manifest.json'));
    if (!manifestRaw) continue;
    try {
      const m = JSON.parse(manifestRaw);
      // match by url (gh blob URL is unique per gem)
      const inManifest = (m.gems || []).find((g) => g.url === row.url);
      if (!inManifest) continue;
      row.run_ts = row.best_run;
      row.gem_id_in_run = inManifest.id;
      row.rank = inManifest.rank;
      row.verdict = inManifest.verdict;
      // load summary + confidence from meta.json
      const metaRaw = await safeRead(
        path.join(DIGEST, row.best_run, 'gems', inManifest.id, 'meta.json')
      );
      if (metaRaw) {
        const meta = JSON.parse(metaRaw);
        row.summary = meta.summary;
        row.confidence = meta.confidence;
      }
    } catch {}
  }
  return rows;
}

function setGemStatus(sourceKey, status, note) {
  // status === null/undefined/empty → remove from any bucket
  if (!status) {
    dbExec(
      `DELETE FROM gem_status
       WHERE gem_id = (SELECT id FROM gems WHERE source_key = ${sq(sourceKey)});`
    );
    return { source_key: sourceKey, status: null };
  }
  if (!['shortlist', 'approved'].includes(status)) {
    throw new Error(`invalid status: ${status} (must be 'shortlist' | 'approved' | null)`);
  }
  // verify the gem exists
  const row = dbQuery(`SELECT id FROM gems WHERE source_key = ${sq(sourceKey)};`)[0];
  if (!row) throw new Error(`gem not found: ${sourceKey}`);

  const now = new Date().toISOString();
  dbExec(`
    INSERT INTO gem_status (gem_id, status, changed_at, note)
    VALUES (${row.id}, ${sq(status)}, ${sq(now)}, ${sq(note || null)})
    ON CONFLICT(gem_id) DO UPDATE SET
      status = excluded.status,
      changed_at = excluded.changed_at,
      note = excluded.note;
  `);
  return { source_key: sourceKey, status, changed_at: now };
}

// ─── run launcher ──────────────────────────────────────────────────

let currentRun = null;
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

function pushLog(line) {
  if (!currentRun) return;
  currentRun.logs.push(line);
  if (currentRun.logs.length > LOG_BUFFER_LIMIT) {
    currentRun.logs.splice(0, currentRun.logs.length - LOG_BUFFER_LIMIT);
  }
  broadcast('log', { line });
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

function summarizeStreamEvent(evt) {
  // claude --output-format stream-json emits typed JSON events.
  // Returns ARRAY of human-readable lines for the run panel.
  if (!evt || typeof evt !== 'object') return [];
  const lines = [];
  const t = evt.type;

  if (t === 'system' && evt.subtype === 'init') {
    const session = evt.session_id?.slice(0, 8) ?? '?';
    const model = evt.model ? ` · ${evt.model}` : '';
    lines.push(`[init] session ${session}${model}`);
    return lines;
  }

  if (t === 'assistant' && evt.message?.content) {
    // Emit a line for EVERY relevant block in the message — earlier code
    // returned only the first, so most of the orchestrator's reasoning
    // never reached the panel.
    for (const block of evt.message.content) {
      if (block.type === 'tool_use') {
        const name = block.name;
        if (name === 'Task') {
          const desc = block.input?.description ?? '?';
          const sub = block.input?.subagent_type ?? '?';
          const model = block.input?.model;
          lines.push(`[task spawn] ${desc} · ${sub}${model ? ` · ${model}` : ''}`);
        } else if (name === 'Bash') {
          const cmd = (block.input?.command ?? '').replace(/\s+/g, ' ').slice(0, 140);
          lines.push(`[bash] ${cmd}`);
        } else if (name === 'Write') {
          lines.push(`[write] ${path.relative(ROOT, block.input?.file_path ?? '?')}`);
        } else if (name === 'Edit' || name === 'MultiEdit') {
          lines.push(`[edit] ${path.relative(ROOT, block.input?.file_path ?? '?')}`);
        } else if (name === 'Read') {
          lines.push(`[read] ${path.relative(ROOT, block.input?.file_path ?? '?')}`);
        } else if (name === 'Glob' || name === 'Grep') {
          const q = block.input?.pattern ?? block.input?.query ?? '';
          lines.push(`[${name.toLowerCase()}] ${q.slice(0, 100)}`);
        } else {
          lines.push(`[tool] ${name}`);
        }
      } else if (block.type === 'text' && block.text) {
        const txt = block.text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
        if (txt) {
          for (const c of chunkText(txt, 220)) {
            lines.push(`> ${c}`);
          }
        }
      }
      // skip thinking blocks — they're internal monologue, not status
    }
    return lines;
  }

  if (t === 'user' && evt.message?.content) {
    // tool_result events. Surface task completion summaries (those carry
    // the subagent's final return value, which is the most informative
    // single line you can show per Task).
    for (const block of evt.message.content) {
      if (block.type !== 'tool_result') continue;
      const raw =
        typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.find((c) => c.type === 'text')?.text || ''
            : '';
      if (!raw) continue;
      const firstLine = raw.split('\n').find((l) => l.trim()) || '';
      // Indent so the result visually attaches to its tool_use above.
      lines.push(`  ⎿ ${firstLine.slice(0, 200)}`);
    }
    return lines;
  }

  if (t === 'result') {
    const cost = evt.total_cost_usd ? ` $${evt.total_cost_usd.toFixed(2)}` : '';
    const turns = evt.num_turns ? ` ${evt.num_turns} turns` : '';
    lines.push(`[result]${cost}${turns}`);
    return lines;
  }

  return lines;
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
  };
}

async function detectRunId() {
  // The orchestrator picks its own timestamp (`date +%Y-%m-%d-%H%M`) and
  // mkdirs digest/runs/<TS>/ early. Newest folder = current run. Concurrency
  // guard ensures only one run is in flight at a time, so this is unambiguous.
  try {
    const dirs = await fs.readdir(DIGEST);
    if (!dirs.length) return null;
    return dirs.sort().reverse()[0];
  } catch {
    return null;
  }
}

async function persistRunUsage(usage) {
  const runId = await detectRunId();
  if (!runId) return;
  try {
    dbExec(`
      INSERT OR REPLACE INTO run_usage
        (run_id, total_cost_usd, num_turns, duration_ms,
         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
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
        ${sq(new Date().toISOString())}
      );
    `);
  } catch (e) {
    console.error('persistRunUsage failed:', e.message);
  }
}

async function persistRunLogs(logs, config) {
  // Write the captured stream-event log to disk so failed/successful runs
  // both leave a forensic trail. Lives next to the manifest at
  // digest/runs/<TS>/run.log — easy to grep across hunts later.
  const runId = await detectRunId();
  if (!runId) return;
  const dir = path.join(DIGEST, runId);
  try {
    await fs.mkdir(dir, { recursive: true });
    const header =
      `# Repo Hunter run log — ${runId}\n` +
      `# config: topic=${config?.topic ?? '?'} depth=${config?.depth ?? '?'} preset=${config?.preset ?? '?'}\n` +
      `# captured: ${new Date().toISOString()}\n` +
      `# ------------------------------------------------------------\n`;
    await fs.writeFile(path.join(dir, 'run.log'), header + (logs || []).join('\n') + '\n');
  } catch (e) {
    console.error('persistRunLogs failed:', e.message);
  }
}

const IN_PROGRESS_FILE = path.join(ROOT, 'state', 'in-progress.json');

async function writeInProgressMarker(payload) {
  // Cross-process signal: the wrapper reads this before quit to decide
  // whether to show the "hunt running" dialog. Also lets the dropdown
  // surface the in-progress run after a page reload.
  try {
    await fs.mkdir(path.dirname(IN_PROGRESS_FILE), { recursive: true });
    await fs.writeFile(IN_PROGRESS_FILE, JSON.stringify(payload, null, 2));
  } catch {}
}
async function clearInProgressMarker() {
  try { await fs.unlink(IN_PROGRESS_FILE); } catch {}
}
async function readInProgressMarker() {
  try {
    const raw = await fs.readFile(IN_PROGRESS_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch { return null; }
}

function getRunUsage(runId) {
  const rows = dbQuery(
    `SELECT total_cost_usd, num_turns, duration_ms,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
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
       COALESCE(SUM(total_cost_usd), 0) AS total_cost,
       COALESCE(SUM(num_turns), 0) AS total_turns,
       COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens), 0) AS total_tokens,
       COALESCE(SUM(duration_ms), 0) AS total_duration_ms
     FROM run_usage
     WHERE recorded_at > ${sq(cutoff)};`
  );
  return { window_days: days, ...(rows[0] || {}) };
}

function parseStreamLine(raw) {
  const line = raw.trim();
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

const HUNTER_MODELS = { light: 'haiku', balanced: 'haiku', heavy: 'sonnet' };
const SYNTH_MODELS  = { light: 'haiku', balanced: 'opus',  heavy: 'opus' };
const ORCH_MODELS   = { light: 'sonnet', balanced: 'sonnet', heavy: 'opus' };

async function startRun({ topic, depth, preset }) {
  if (currentRun) throw new Error('a run is already in progress');

  const safeTopic   = (topic   || '').trim() || 'skills-hunt';
  const safeDepth   = ['quick', 'standard', 'deep'].includes(depth)   ? depth   : 'standard';
  const safePreset  = ['light', 'balanced', 'heavy'].includes(preset) ? preset  : 'balanced';

  const template = await fs.readFile(HUNT_MD, 'utf-8');
  const prompt = template
    .replaceAll('{{TOPIC}}',  safeTopic)
    .replaceAll('{{DEPTH}}',  safeDepth)
    .replaceAll('{{PRESET}}', safePreset);

  const orchestratorModel = ORCH_MODELS[safePreset];

  const args = [
    '--print',
    '--verbose',                          // required by --output-format=stream-json
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--permission-mode', 'bypassPermissions',
    '--max-budget-usd', MAX_BUDGET_USD,
    '--model', orchestratorModel,
    '--no-session-persistence',
    prompt,
  ];

  const startedAt = new Date().toISOString();
  const child = spawn('claude', args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  currentRun = {
    config: { topic: safeTopic, depth: safeDepth, preset: safePreset },
    startedAt,
    pid: child.pid,
    logs: [],
    child,
  };

  // Cross-process marker — wrapper reads this on quit to show a confirmation
  // dialog. Also makes the in-progress state survive a page reload.
  writeInProgressMarker({
    pid: child.pid,
    started_at: startedAt,
    config: currentRun.config,
  });

  broadcast('start', { config: currentRun.config, startedAt });
  pushLog(`▶ launching: topic=${safeTopic} depth=${safeDepth} preset=${safePreset} model=${orchestratorModel}`);

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf-8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const evt = parseStreamLine(raw);
      if (!evt) continue;
      // Capture the final result event's usage block — persisted on exit.
      const usage = captureUsageFromResult(evt);
      if (usage && currentRun) currentRun.usage = usage;
      const summaryLines = summarizeStreamEvent(evt);
      for (const line of summaryLines) {
        if (line) pushLog(line);
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf-8').trim();
    if (text) pushLog(`[stderr] ${text.slice(0, 300)}`);
  });

  child.on('exit', async (code, signal) => {
    pushLog(`◼ exit code=${code} signal=${signal ?? '-'}`);
    if (currentRun) {
      // Persist before clearing — failed runs leave a forensic trail too.
      const snapshot = currentRun;
      if (snapshot.usage) await persistRunUsage(snapshot.usage);
      await persistRunLogs(snapshot.logs, snapshot.config);
    }
    await clearInProgressMarker();
    broadcast('done', {
      code,
      signal,
      durationMs: Date.now() - new Date(startedAt).getTime(),
    });
    currentRun = null;
  });

  child.on('error', (err) => {
    pushLog(`[spawn error] ${err.message}`);
    broadcast('done', { code: -1, error: err.message });
    currentRun = null;
  });

  return currentRun;
}

function cancelRun() {
  if (!currentRun) return false;
  try { currentRun.child.kill('SIGTERM'); } catch {}
  pushLog('✕ cancellation requested');
  return true;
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
    const u = url.parse(req.url, true);
    let m;

    if (u.pathname === '/api/runs') {
      return send(res, 200, await listRuns());
    }
    if (u.pathname === '/api/runs/new' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const run = await startRun(body);
        return send(res, 200, { ok: true, config: run.config, startedAt: run.startedAt });
      } catch (e) {
        return send(res, currentRun ? 409 : 400, { error: e.message });
      }
    }
    if (u.pathname === '/api/runs/current') {
      if (!currentRun) return send(res, 200, { idle: true });
      return send(res, 200, {
        idle: false,
        config: currentRun.config,
        startedAt: currentRun.startedAt,
        logs: currentRun.logs.slice(-50),
      });
    }
    if (u.pathname === '/api/runs/current' && req.method === 'DELETE') {
      const did = cancelRun();
      return send(res, did ? 200 : 404, { cancelled: did });
    }
    if (u.pathname === '/api/runs/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      // replay any buffered logs
      if (currentRun) {
        for (const line of currentRun.logs) {
          res.write(`event: log\ndata: ${JSON.stringify({ line })}\n\n`);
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
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/log$/))) {
      const text = await safeRead(path.join(DIGEST, m[1], 'run.log'));
      return send(res, text ? 200 : 404, text || 'No log saved for this run.', 'text/plain; charset=utf-8');
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)\/gems\/([^/]+)$/))) {
      const gem = await getGem(m[1], m[2]);
      return send(res, gem ? 200 : 404, gem ?? { error: 'gem not found' });
    }
    if ((m = u.pathname.match(/^\/api\/buckets\/([^/]+)$/))) {
      return send(res, 200, await getBucketGems(m[1]));
    }
    if (u.pathname === '/api/usage/summary') {
      const days = parseInt(u.query.days ?? '7', 10);
      return send(res, 200, getUsageSummary(Number.isFinite(days) ? days : 7));
    }
    if (u.pathname === '/api/gems/status' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const { source_key, status, note } = body;
        if (!source_key) return send(res, 400, { error: 'source_key required' });
        const result = setGemStatus(source_key, status, note);
        return send(res, 200, result);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if ((m = u.pathname.match(/^\/api\/runs\/([^/]+)$/))) {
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
    return send(res, 200, await fs.readFile(localPath, 'utf-8'), ct);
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

// If a previous Node process died mid-hunt, the in-progress marker may
// still be on disk falsely indicating a run is active. Clean it up — we
// know there's no current child since we just started.
clearInProgressMarker().catch(() => {});

server.listen(PORT, () => {
  console.log(`repo-hunter viewer  →  http://localhost:${PORT}`);
  console.log(`  reading from ${DIGEST}`);
});

// graceful shutdown — kill any running child
const stop = (sig) => {
  if (currentRun) {
    try { currentRun.child.kill('SIGTERM'); } catch {}
  }
  server.close(() => process.exit(0));
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
