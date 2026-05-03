// Repo Hunter viewer — frontend logic.
// State, render, navigate. No framework — vanilla DOM.

const $  = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const VIEWS = ['findings', 'shortlist', 'approved'];

const state = {
  runs: [],
  currentRun: null,        // findings is per-run scoped
  currentGem: null,        // detail panel content
  bucketGems: { shortlist: [], approved: [] },
  view: 'findings',
};

async function api(p, opts) {
  const res = await fetch(p, opts);
  if (!res.ok) throw new Error(`${res.status} ${p}`);
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

const padRank = (n) => String(n).padStart(3, '0');
const fmtConf = (c) => (typeof c === 'number' ? c.toFixed(2) : '?.??');

function relativeTime(iso) {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

// ─── runs ─────────────────────────────────────────────

async function loadRuns() {
  state.runs = await api('/api/runs');
  const select = $('#run-select');
  select.innerHTML = '';
  if (!state.runs.length) {
    select.innerHTML = '<option>no runs yet</option>';
    select.disabled = true;
    $('#gem-list').innerHTML = `<div class="empty">No runs in <code>digest/runs/</code> yet.<br><br>Click <strong>+ new run</strong> above, or fire from terminal:<br><code>./orchestrator/start-nightly.sh</code></div>`;
    $('#run-stats').textContent = '';
    return;
  }
  for (const r of state.runs) {
    const opt = document.createElement('option');
    opt.value = r.timestamp;
    let suffix = '';
    if (r.in_progress) suffix = ' · running';
    else if (r.incomplete) suffix = ' · incomplete';
    opt.textContent = `${r.timestamp}${suffix}`;
    select.appendChild(opt);
  }
  select.disabled = false;
  // Initial load: prefer the newest *complete* run as default. Incomplete or
  // in-progress runs are still in the dropdown but shouldn't be the landing
  // view — falling into them out of the gate gives a "the app looks broken"
  // first impression. If every run is incomplete, fall back to the first.
  const firstComplete =
    state.runs.find((r) => !r.incomplete && !r.in_progress) || state.runs[0];
  await loadRun(firstComplete.timestamp, { autoSynthesis: false });
}

async function loadRun(ts, { autoSynthesis = true } = {}) {
  $('#run-select').value = ts;
  // Special states: in-progress and incomplete runs don't have a manifest
  // (yet, or ever). Look them up from the runs list and render accordingly.
  const meta = state.runs.find((r) => r.timestamp === ts);
  if (meta?.in_progress) return renderInProgressView(meta);
  if (meta?.incomplete) return renderIncompleteView(meta);

  const run = await api(`/api/runs/${ts}`).catch(() => null);
  if (!run) return renderEmptyDetail();
  state.currentRun = run;
  state.currentGem = null;
  setView('findings');

  const k = run.gems_kept ?? 0;
  const b = run.gems_borderline ?? 0;
  const d = run.gems_duplicate ?? 0;
  $('#run-stats').textContent = `${k} kept · ${b} borderline · ${d} dup`;

  renderGemList(run.gems || [], { context: 'findings' });

  if (autoSynthesis && run.synthesis_written) {
    await loadSynthesisIntoDetail();
  } else {
    renderEmptyDetail();
  }
}

function renderInProgressView(runMeta) {
  state.currentRun = null;
  state.currentGem = null;
  setView('findings');
  $('#run-stats').textContent = 'running…';
  $('#gem-list').innerHTML =
    `<div class="empty">Hunt in progress.<br><br>Watch the <strong>panel below</strong> for live progress.<br>The runs dropdown will refresh when the hunt completes.</div>`;
  $('#detail').innerHTML =
    `<div class="empty">No gems written yet.<br><small>Topic: ${escapeHtml(runMeta.config?.topic || '?')} · ${escapeHtml(runMeta.config?.depth || '?')} · ${escapeHtml(runMeta.config?.preset || '?')}</small></div>`;
}

async function renderIncompleteView(runMeta) {
  state.currentRun = null;
  state.currentGem = null;
  setView('findings');
  $('#run-stats').textContent = 'incomplete';
  $('#gem-list').innerHTML =
    `<div class="empty">This run did not finish. No manifest was written.<br><br>${runMeta.log_present ? 'Log shown to the right.' : 'No log was saved either — the orchestrator may have died too early to capture anything.'}</div>`;
  if (runMeta.log_present) {
    try {
      const log = await api(`/api/runs/${runMeta.timestamp}/log`);
      $('#detail').innerHTML =
        `<div id="run-log-view"><h2 class="run-log-title">run.log</h2><pre class="run-log-content"></pre></div>`;
      $('#run-log-view .run-log-content').textContent = log;
    } catch (e) {
      $('#detail').innerHTML = `<div class="empty">Could not load log: ${escapeHtml(e.message)}</div>`;
    }
  } else {
    $('#detail').innerHTML = '<div class="empty">No log saved for this run.</div>';
  }
}

// ─── gem cards (shared between findings and bucket views) ──

function renderGemList(gems, { context, emptyMessage } = {}) {
  const list = $('#gem-list');
  list.innerHTML = '';

  // Findings view only: synthesis card sits at the top when this run has one.
  if (context === 'findings' && state.currentRun?.synthesis_written) {
    list.appendChild(buildSynthesisCard());
  }

  if (!gems.length) {
    if (!list.children.length) {
      list.innerHTML = `<div class="empty">${emptyMessage || 'No gems here.'}</div>`;
    }
    return;
  }
  for (const gem of gems) {
    list.appendChild(buildGemCard(gem, context));
  }
}

function buildSynthesisCard() {
  const card = document.createElement('div');
  card.className = 'synthesis-card';
  card.innerHTML = `
    <div class="synthesis-label">Synthesis</div>
    <div class="synthesis-subtitle">use cases per gem · meta-patterns across this run</div>
  `;
  card.addEventListener('click', () => loadSynthesisIntoDetail());
  return card;
}

function buildGemCard(gem, context) {
  const card = document.createElement('div');
  card.className = 'gem-card';

  // findings cards reference per-run gem id; bucket cards carry their
  // own run+id pair so we can deep-link back into the digest.
  if (context === 'findings') {
    card.dataset.id = gem.id;
    card.dataset.runTs = state.currentRun?.timestamp || '';
    // In findings view, gems already triaged into a bucket get a collapsed
    // dimmer treatment so the un-triaged gems are visually prominent.
    if (gem.status === 'shortlist' || gem.status === 'approved') {
      card.classList.add('triaged', `status-${gem.status}`);
    }
  } else {
    card.dataset.id = gem.gem_id_in_run || gem.id || '';
    card.dataset.runTs = gem.run_ts || gem.best_run || '';
    card.dataset.sourceKey = gem.source_key || '';
  }

  const rankRow = document.createElement('div');
  rankRow.className = 'gem-rank-row';
  const rankLabel = context === 'findings'
    ? `#${padRank(gem.rank)}`
    : (gem.run_ts || gem.best_run || '');
  rankRow.innerHTML = `
    <span>${rankLabel}</span>
    <span class="gem-conf">conf ${fmtConf(gem.confidence ?? gem.best_confidence)}</span>
  `;
  card.appendChild(rankRow);

  const title = document.createElement('div');
  title.className = 'gem-title';
  title.textContent = gem.title || '(untitled)';
  card.appendChild(title);

  if (gem.summary) {
    const summary = document.createElement('div');
    summary.className = 'gem-summary';
    summary.textContent = gem.summary;
    card.appendChild(summary);
  }

  const tags = document.createElement('div');
  tags.className = 'gem-tags';
  const verdict = gem.verdict || 'KEEP';
  tags.appendChild(makeTag(verdict, `verdict-${verdict}`));
  if (gem.tier)      tags.appendChild(makeTag(gem.tier));
  if (gem.flavor)    tags.appendChild(makeTag(gem.flavor));
  if (gem.ecosystem) tags.appendChild(makeTag(gem.ecosystem));
  if (gem.language && gem.language !== 'en') tags.appendChild(makeTag(gem.language, 'lang'));
  // bucket views show when the gem was added to that bucket
  if (context !== 'findings' && gem.status_changed_at) {
    tags.appendChild(makeTag(relativeTime(gem.status_changed_at), `status-${gem.status || ''}`));
  }
  card.appendChild(tags);

  card.addEventListener('click', () => selectGemFromCard(card));
  return card;
}

function makeTag(text, extraClass = '') {
  const span = document.createElement('span');
  span.className = `tag ${extraClass}`.trim();
  span.textContent = text;
  return span;
}

// ─── detail ───────────────────────────────────────────

async function selectGemFromCard(card) {
  const id = card.dataset.id;
  const ts = card.dataset.runTs;
  if (!id || !ts) return;
  $$('.gem-card').forEach((c) => c.classList.remove('active'));
  card.classList.add('active');
  try {
    const detail = await api(`/api/runs/${ts}/gems/${id}`);
    state.currentGem = detail;
    renderDetail();
  } catch (e) {
    $('#detail').innerHTML = `<div class="empty">Could not load gem: ${escapeHtml(e.message)}</div>`;
  }
}

function renderEmptyDetail() {
  $('#detail').innerHTML = '<div class="empty">Select a gem on the left.</div>';
}

function renderDetail() {
  const detail = $('#detail');
  if (!state.currentGem) return renderEmptyDetail();
  const { meta, content, notes, status, source_key } = state.currentGem;

  detail.innerHTML = '';
  const wrap = document.createElement('div');

  // Action bar (save/approve/remove + status badge)
  wrap.appendChild(buildActionBar(status, source_key));

  // Header
  const header = document.createElement('div');
  header.className = 'detail-header';
  const title = document.createElement('div');
  title.className = 'detail-title';
  title.textContent = meta.title || '(untitled)';
  header.appendChild(title);

  const metaRow = document.createElement('div');
  metaRow.className = 'detail-meta';
  const tags = [];
  if (meta.tier)      tags.push(meta.tier);
  if (meta.flavor)    tags.push(meta.flavor);
  if (meta.ecosystem) tags.push(meta.ecosystem);
  if (meta.domain)    tags.push(meta.domain);
  if (meta.language)  tags.push(meta.language);
  if (typeof meta.confidence === 'number') tags.push(`conf ${meta.confidence.toFixed(2)}`);
  metaRow.appendChild(textSpan(tags.join(' · ')));
  if (meta.source?.url) {
    const a = document.createElement('a');
    a.href = meta.source.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'source ↗';
    metaRow.appendChild(a);
  }
  header.appendChild(metaRow);
  wrap.appendChild(header);

  if (meta.summary) {
    wrap.appendChild(section('SUMMARY', textBlock(meta.summary, 'summary-text')));
  }
  wrap.appendChild(section('AGENT NOTES', markdownBlock(notes || '_No notes._')));
  wrap.appendChild(section('FULL CONTENT', markdownBlock(content || '_No content._')));

  detail.appendChild(wrap);
}

function buildActionBar(status, sourceKey) {
  const bar = document.createElement('div');
  bar.className = 'gem-actions';

  // Status badge (left)
  if (status?.status) {
    const badge = document.createElement('span');
    badge.className = `gem-status-badge ${status.status}`;
    const icon = status.status === 'shortlist' ? '★' : '✓';
    badge.textContent = `${icon} ${status.status}`;
    if (status.changed_at) {
      const when = document.createElement('small');
      when.style.opacity = '0.7';
      when.style.fontWeight = '400';
      when.style.marginLeft = '6px';
      when.textContent = relativeTime(status.changed_at);
      badge.appendChild(when);
    }
    bar.appendChild(badge);
  }

  bar.appendChild(spacer());

  // Action buttons
  const saveBtn = document.createElement('button');
  saveBtn.textContent = status?.status === 'shortlist' ? '★ shortlisted' : '★ shortlist';
  if (status?.status === 'shortlist') saveBtn.classList.add('is-current');
  saveBtn.addEventListener('click', () => moveGem(sourceKey, 'shortlist'));
  bar.appendChild(saveBtn);

  const approveBtn = document.createElement('button');
  approveBtn.textContent = status?.status === 'approved' ? '✓ approved' : '✓ approve';
  approveBtn.classList.add('approved');
  if (status?.status === 'approved') approveBtn.classList.add('is-current');
  approveBtn.addEventListener('click', () => moveGem(sourceKey, 'approved'));
  bar.appendChild(approveBtn);

  if (status?.status) {
    const removeBtn = document.createElement('button');
    removeBtn.className = 'ghost';
    removeBtn.textContent = '✕ remove';
    removeBtn.addEventListener('click', () => moveGem(sourceKey, null));
    bar.appendChild(removeBtn);
  }

  return bar;
}

function spacer() {
  const s = document.createElement('span');
  s.className = 'spacer';
  return s;
}

async function moveGem(sourceKey, status) {
  if (!sourceKey) return;
  try {
    await api('/api/gems/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_key: sourceKey, status }),
    });
    // refresh the current detail's status
    if (state.currentGem) {
      state.currentGem.status = status
        ? { status, changed_at: new Date().toISOString() }
        : null;
      renderDetail();
    }
    // refresh the current view's list — findings needs to re-render to
    // collapse/uncollapse the triaged card; bucket views need the new gem
    // to appear (or disappear).
    if (state.view === 'findings' && state.currentRun) {
      const run = await api(`/api/runs/${state.currentRun.timestamp}`);
      state.currentRun = run;
      // Preserve the active card visual on the same gem after re-render.
      const activeId = document.querySelector('.gem-card.active')?.dataset.id;
      renderGemList(run.gems || [], { context: 'findings' });
      if (activeId) {
        document.querySelector(`.gem-card[data-id="${activeId}"]`)?.classList.add('active');
      }
    } else if (state.view === 'shortlist' || state.view === 'approved') {
      await loadBucket(state.view);
    }
  } catch (e) {
    alert(`Could not update: ${e.message}`);
  }
}

function section(label, body) {
  const s = document.createElement('div');
  s.className = 'detail-section';
  const h = document.createElement('h2');
  h.textContent = label;
  s.appendChild(h);
  s.appendChild(body);
  return s;
}

function textBlock(text, cls) {
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  return div;
}

function markdownBlock(md) {
  const div = document.createElement('div');
  div.className = 'markdown-body';
  div.innerHTML = window.marked ? window.marked.parse(md) : escapeHtml(md);
  return div;
}

function textSpan(text) {
  const s = document.createElement('span');
  s.textContent = text;
  return s;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ─── view switching ───────────────────────────────────

function setView(view) {
  if (!VIEWS.includes(view)) return;
  state.view = view;
  for (const v of VIEWS) {
    const btn = $(`#${v}-btn`);
    if (btn) btn.classList.toggle('active', v === view);
  }
  // run-select is only relevant for findings (the per-run view)
  const isPerRun = view === 'findings';
  $('#run-select').hidden = !isPerRun;
  $('#run-stats').hidden = !isPerRun;
}

async function showFindings() {
  setView('findings');
  if (state.currentRun) {
    renderGemList(state.currentRun.gems || [], { context: 'findings' });
    if (state.currentGem) renderDetail();
    else renderEmptyDetail();
  } else {
    renderGemList([], { emptyMessage: 'No run loaded.' });
  }
}

async function loadSynthesisIntoDetail() {
  if (!state.currentRun) return;
  $$('.gem-card').forEach((c) => c.classList.remove('active'));
  $$('.synthesis-card').forEach((c) => c.classList.add('active'));
  state.currentGem = null;
  const ts = state.currentRun.timestamp;
  try {
    const [md, summary] = await Promise.all([
      api(`/api/runs/${ts}/synthesis`),
      api('/api/usage/summary?days=7').catch(() => null),
    ]);
    $('#detail').innerHTML = `
      <div id="synthesis-view">
        <div class="usage-stats" id="usage-stats"></div>
        <div class="markdown-body"></div>
      </div>
    `;
    renderUsageStats(state.currentRun.usage, summary);
    $('#synthesis-view .markdown-body').innerHTML = window.marked
      ? window.marked.parse(md)
      : escapeHtml(md);
  } catch {
    $('#detail').innerHTML = '<div class="empty">No synthesis written for this run yet.</div>';
  }
}

function fmtCost(n) {
  if (n == null || isNaN(n)) return '—';
  return `$${Number(n).toFixed(2)}`;
}
function fmtTokens(n) {
  if (n == null || isNaN(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}
function fmtDuration(ms) {
  if (ms == null || isNaN(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function renderUsageStats(runUsage, summary) {
  const wrap = $('#usage-stats');
  if (!wrap) return;

  const lines = [];

  if (runUsage) {
    const totalTok =
      (runUsage.input_tokens || 0) +
      (runUsage.output_tokens || 0) +
      (runUsage.cache_read_tokens || 0) +
      (runUsage.cache_creation_tokens || 0);
    const cachedTok =
      (runUsage.cache_read_tokens || 0) + (runUsage.cache_creation_tokens || 0);
    const cacheNote =
      cachedTok > 0 ? ` (${fmtTokens(cachedTok)} cached)` : '';
    lines.push({
      label: 'this run',
      values: [
        fmtCost(runUsage.total_cost_usd),
        runUsage.num_turns ? `${runUsage.num_turns} turns` : null,
        fmtDuration(runUsage.duration_ms),
        totalTok ? `${fmtTokens(totalTok)} tokens${cacheNote}` : null,
      ].filter(Boolean).join(' · '),
    });
  }

  if (summary && summary.run_count) {
    lines.push({
      label: `last ${summary.window_days || 7}d`,
      values: [
        `${summary.run_count} run${summary.run_count === 1 ? '' : 's'}`,
        fmtCost(summary.total_cost),
        summary.total_tokens ? `${fmtTokens(summary.total_tokens)} tokens` : null,
      ].filter(Boolean).join(' · '),
    });
  }

  if (!lines.length) {
    wrap.style.display = 'none';
    return;
  }

  wrap.innerHTML = lines
    .map(
      (l) =>
        `<div class="usage-row"><span class="usage-label">${escapeHtml(l.label)}</span><span class="usage-values">${escapeHtml(l.values)}</span></div>`
    )
    .join('');
}

async function showBucket(bucket) {
  setView(bucket);
  state.currentGem = null;
  renderEmptyDetail();
  await loadBucket(bucket);
}

async function loadBucket(bucket) {
  try {
    const gems = await api(`/api/buckets/${bucket}`);
    state.bucketGems[bucket] = gems;
    const empty = bucket === 'shortlist'
      ? 'Nothing on the shortlist yet.<br><br>Browse <strong>findings</strong>, click a gem, then ★ save.'
      : 'Nothing being adopted yet.<br><br>Approve a gem from findings or shortlist to land it here.';
    renderGemList(gems, { context: bucket, emptyMessage: empty });
  } catch (e) {
    $('#gem-list').innerHTML = `<div class="empty">Error: ${escapeHtml(e.message)}</div>`;
  }
}

// ─── new run modal + live progress ────────────────────

const modal = $('#new-run-modal');
const newRunBtn = $('#new-run-btn');
const cancelRunBtn = $('#cancel-run-btn');
const runPanel = $('#run-panel');
const runPanelToggle = $('#run-panel-toggle');
const runPanelConfig = $('#run-panel-config');
const runLog = $('#run-log');
const statusPill = $('#status-pill');
const statusText = statusPill.querySelector('.status-text');

function openModal() {
  if (typeof modal.showModal === 'function') {
    modal.showModal();
  } else {
    modal.setAttribute('open', '');
  }
  setTimeout(() => $('#topic')?.focus(), 50);
}
function closeModal() {
  if (typeof modal.close === 'function') modal.close();
  else modal.removeAttribute('open');
}

newRunBtn.addEventListener('click', openModal);
modal.querySelectorAll('.modal-close').forEach((el) =>
  el.addEventListener('click', closeModal)
);
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeModal();
});

$('#new-run-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic   = $('#topic').value.trim();
  const depth   = modal.querySelector('input[name="depth"]:checked')?.value;
  const preset  = modal.querySelector('input[name="preset"]:checked')?.value;
  const submit  = $('#new-run-submit');
  submit.disabled = true;
  submit.textContent = 'starting…';
  try {
    const res = await fetch('/api/runs/new', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, depth, preset }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || `failed: ${res.status}`);
      return;
    }
    closeModal();
    showRunPanel({ config: { topic: topic || 'skills-hunt', depth, preset } });
  } finally {
    submit.disabled = false;
    submit.textContent = 'start hunt';
  }
});

cancelRunBtn.addEventListener('click', async () => {
  if (!confirm('Stop the running hunt?')) return;
  await fetch('/api/runs/current', { method: 'DELETE' });
});

runPanelToggle.addEventListener('click', () => {
  runPanel.classList.toggle('collapsed');
  runPanelToggle.textContent = runPanel.classList.contains('collapsed') ? 'expand' : 'collapse';
});

function classifyLog(line) {
  if (line.startsWith('[task spawn]')) return 'task';
  if (line.startsWith('[write]'))      return 'write';
  if (line.startsWith('[edit]'))       return 'write';
  if (line.startsWith('[read]'))       return 'tool';
  if (line.startsWith('[glob]'))       return 'tool';
  if (line.startsWith('[grep]'))       return 'tool';
  if (line.startsWith('[bash]'))       return 'muted';
  if (line.startsWith('[init]'))       return 'muted';
  if (line.startsWith('[tool]'))       return 'tool';
  if (line.startsWith('[stderr]'))     return 'err';
  if (line.startsWith('  ⎿'))          return 'cont';
  if (line.startsWith('> '))           return 'say';
  if (line.startsWith('▶'))            return 'task';
  if (line.startsWith('◼'))            return 'done';
  if (line.startsWith('✕'))            return 'err';
  if (line.startsWith('[result]'))     return 'done';
  return '';
}

function appendLog(line) {
  const span = document.createElement('span');
  span.className = `log-line ${classifyLog(line)}`.trim();
  span.textContent = line;
  runLog.appendChild(span);
  runLog.scrollTop = runLog.scrollHeight;
}

function showRunPanel({ config }) {
  runPanel.hidden = false;
  runPanel.classList.remove('collapsed');
  runPanelToggle.textContent = 'collapse';
  runLog.innerHTML = '';
  runPanelConfig.textContent =
    `${config.topic} · ${config.depth} · ${config.preset}`;
  showStatus(`hunting · ${config.depth}`);
}

function showStatus(text) {
  statusPill.hidden = false;
  statusText.textContent = text;
}
function hideStatus() {
  statusPill.hidden = true;
}

let sse = null;
function connectStream() {
  if (sse) sse.close();
  sse = new EventSource('/api/runs/stream');
  sse.addEventListener('start', (e) => {
    const data = JSON.parse(e.data);
    showRunPanel({ config: data.config });
  });
  sse.addEventListener('log', (e) => {
    const data = JSON.parse(e.data);
    if (data.line) appendLog(data.line);
  });
  sse.addEventListener('done', async (e) => {
    const data = JSON.parse(e.data);
    appendLog(`✓ run complete${data.code ? ` (code ${data.code})` : ''}`);
    hideStatus();
    setTimeout(async () => {
      const before = state.runs.map((r) => r.timestamp);
      await loadRuns();
      const newest = state.runs[0]?.timestamp;
      if (newest && !before.includes(newest)) {
        await loadRun(newest);
      }
    }, 1000);
  });
  sse.onerror = () => {};
}

async function checkRunningOnLoad() {
  try {
    const cur = await api('/api/runs/current');
    if (!cur.idle) {
      showRunPanel({ config: cur.config });
      for (const line of cur.logs || []) appendLog(line);
    }
  } catch {}
}

// ─── wiring ───────────────────────────────────────────

$('#run-select').addEventListener('change', (e) => loadRun(e.target.value));
$('#findings-btn').addEventListener('click', showFindings);
$('#shortlist-btn').addEventListener('click', () => showBucket('shortlist'));
$('#approved-btn').addEventListener('click', () => showBucket('approved'));

loadRuns().catch((e) => {
  $('#gem-list').innerHTML = `<div class="empty">Error: ${escapeHtml(e.message)}</div>`;
});

checkRunningOnLoad();
connectStream();
