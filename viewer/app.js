// Repo Hunter viewer — frontend logic.
// State, render, navigate. No framework — vanilla DOM.

const $  = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const VIEWS = ['findings', 'review', 'shortlist', 'approved', 'rejected'];
const MODES = ['hunts', 'ideas'];

const state = {
  runs: [],
  currentRunId: null,      // active run across all three tabs (the dropdown's value)
  currentRun: null,        // findings manifest, lazy-loaded for the findings tab
  currentGem: null,        // detail panel content
  bucketGems: { shortlist: [], approved: [], rejected: [] },
  reviewGems: [],          // cross-run review inbox, one row per source_key
  view: 'findings',
  huntsFilter: {
    search: '',
  },
  reviewFilter: {
    scope: 'needs_review', // needs_review | untriaged | shortlist | approved | rejected | all
    search: '',
    sort: 'oldest',        // oldest | recent | confidence | seen
  },
  // Top-level mode: 'hunts' shows runs/gems, 'ideas' shows the curated
  // insights library (sibling to reuse-kit, populated by the consultant
  // skill or manual entry). Mode is orthogonal to view — view only matters
  // when mode === 'hunts'.
  mode: 'hunts',
  ideas: [],
  approvedGems: [],
  currentIdea: null,
  // Ideas-mode filter slice. Project pivot is single-select ("show me my
  // workbench for X"); status filter is multi-select ("show me everything
  // I'm not done with"). Search composes with both — narrows within scope,
  // never overrides it. Default statuses hide parked + killed so the working
  // set stays small; the chip row makes them reachable in one click.
  ideasFilter: {
    subtab: 'ideas',                            // 'ideas' | 'approvals'
    search: '',
    project: 'all',                             // 'all' or a project tag value
    statuses: ['active', 'incubating'],
    sort: 'recent',                             // 'recent' | 'status'
  },
  toast: null,                                  // { message, undo, until }
};

async function api(p, opts) {
  let res;
  try {
    res = await fetch(p, opts);
  } catch (netErr) {
    // Network-level failure (server down, DNS, etc). Surface a clear,
    // tagged error so callers can render "is the viewer server running?"
    // instead of a bare TypeError.
    const err = new Error(`network error · ${p}`);
    err.status = 0;
    err.path = p;
    err.network = true;
    err.serverMessage = netErr?.message || '';
    throw err;
  }
  if (!res.ok) {
    // Try to extract the server's structured `error` field so the panel
    // can show "topic is required" instead of "400 /api/runs/new".
    let serverMessage = '';
    try {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const body = await res.json();
        serverMessage = body?.error || body?.message || '';
      } else {
        const txt = await res.text();
        // Only adopt short, single-line text — long HTML stacks aren't
        // useful as a headline. They land in technical-details if needed.
        if (txt && txt.length < 240 && !txt.includes('<')) serverMessage = txt.trim();
      }
    } catch { /* body parse failure isn't actionable; fall through */ }
    const err = new Error(serverMessage
      ? `${res.status} ${p} — ${serverMessage}`
      : `${res.status} ${p}`);
    err.status = res.status;
    err.path = p;
    err.serverMessage = serverMessage;
    throw err;
  }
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
  if (!state.runs.length) {
    renderRunPickerEmpty();
    return;
  }
  renderRunPicker(state.runs);
  // Default landing view is the inbox (home). The run picker is still
  // populated so clicking into a run from the inbox lands in a wired-up
  // viewer — we just don't auto-open the latest run on boot.
}

// ─── run picker (custom combobox) ─────────────────────
//
// Replaces the native <select> so each row can hold completion icon,
// backend icon, nickname, and date — all of which a native <option>
// can't render. Trigger shows the current selection; popover lists
// every run; keyboard nav supported.

// Claude burst: authentic mark via simple-icons (CC0 / brand-indicating use).
// OpenAI/Codex: 3-ellipse rosette — homage to OpenAI's flower mark without
// using the trademarked exact path (simple-icons removed the OpenAI icon).
const SVG_CLAUDE = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>`;
const SVG_CODEX  = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.6"><ellipse cx="12" cy="12" rx="3.6" ry="9"/><ellipse cx="12" cy="12" rx="3.6" ry="9" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="3.6" ry="9" transform="rotate(120 12 12)"/></g></svg>`;
const SVG_CHECK  = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 8.2 L6.4 11.4 L13 4.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SVG_NIL    = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6"/><line x1="3.8" y1="12.2" x2="12.2" y2="3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const SVG_SPIN   = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" class="spin"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="6 4"/></svg>`;
const SVG_TRASH  = `<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M3.2 4.2 L12.8 4.2 M5.5 2.2 L10.5 2.2 L10.5 4.2 M4.3 4.2 L4.9 13.6 L11.1 13.6 L11.7 4.2 M6.7 6.6 L6.7 11.4 M9.3 6.6 L9.3 11.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function runStatusIcon(r) {
  if (r.in_progress) return `<span class="run-status-icon running">${SVG_SPIN}</span>`;
  if (r.incomplete)  return `<span class="run-status-icon incomplete">${SVG_NIL}</span>`;
  return `<span class="run-status-icon complete">${SVG_CHECK}</span>`;
}

function runBackendIcon(backend) {
  const b = backend === 'codex' ? 'codex' : 'claude';
  const svg = b === 'codex' ? SVG_CODEX : SVG_CLAUDE;
  return `<span class="run-backend-icon ${b}" title="${b}">${svg}</span>`;
}

function backendDisplayName(backend) {
  return backend === 'codex' ? 'Codex' : 'Claude';
}

function runDisplayName(r) {
  if (r.in_progress) return 'running…';
  return r.nickname || formatRunDate(r.timestamp);
}

// Render a run-id timestamp as "DD/MM/YY-HHMM". Three shapes may exist in
// run folders:
//   1. "2026-05-03-2244"        — legacy minute granularity
//   2. "2026-05-04-084847"      — mid-era second granularity (no T/Z)
//   3. "2026-05-07T172153Z"     — current ISO-compact (T separator, Z suffix)
// All three render to minute precision so the dropdown stays compact;
// seconds, when present, are dropped. Falls back to the raw input on
// any shape mismatch (incomplete-run folders, hand-named runs, etc).
function formatRunDate(ts) {
  if (!ts) return '';
  const s = String(ts);
  // Shape 3: 2026-05-07T172153Z (or any HHMMSS / HHMMSSZ with a T separator)
  let m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(?:\d{2})?Z?$/.exec(s);
  if (m) {
    const [, year, month, day, hh, mm] = m;
    return `${day}/${month}/${year.slice(2)}-${hh}${mm}`;
  }
  // Shapes 1 & 2: dash-separated, four- or six-digit time
  m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(?:\d{2})?$/.exec(s);
  if (m) {
    const [, year, month, day, hh, mm] = m;
    return `${day}/${month}/${year.slice(2)}-${hh}${mm}`;
  }
  return s;
}

function buildRunOptionHTML(r) {
  // Layout: name · status · backend · delete. Name leads the row (primary
  // handle); status caps the entry's outcome; backend sits behind the
  // status as a smaller secondary signal; trash sits at the far edge,
  // hidden until hover/focus. Date dropped — dropdown order conveys
  // recency, and the full timestamp lives in the run detail header.
  // formatRunDate() stays in use as the fallback when a run has no
  // nickname yet.
  return `
    <span class="run-name">${escapeHtml(runDisplayName(r))}</span>
    ${runStatusIcon(r)}
    ${runBackendIcon(r.backend)}
    <button class="run-option-delete" type="button" tabindex="-1"
            data-ts="${escapeHtml(r.timestamp)}"
            aria-label="Delete run ${escapeHtml(runDisplayName(r))}">${SVG_TRASH}</button>
  `;
}

function buildRunTriggerHTML(r) {
  // Trigger (closed-state view) — same name/status/backend trio as a row,
  // but no trash button (deletion lives in the popover, where rows are
  // discoverably hover-able).
  return `
    <span class="run-name">${escapeHtml(runDisplayName(r))}</span>
    ${runStatusIcon(r)}
    ${runBackendIcon(r.backend)}
  `;
}

function renderRunPicker(runs) {
  const popover = $('#run-picker-popover');
  popover.innerHTML = '';
  for (const r of runs) {
    const opt = document.createElement('div');
    opt.className = 'run-option';
    opt.dataset.value = r.timestamp;
    opt.setAttribute('role', 'option');
    opt.tabIndex = -1;
    opt.innerHTML = buildRunOptionHTML(r);
    popover.appendChild(opt);
  }
  // Click handling lives on the popover (delegated) — wired once in
  // wireRunPicker(). Per-row listeners caused subtle bugs where a click
  // on the small trash icon could land between strokes / on a path with
  // pointer-events:visiblePainted, miss the button's listener, bubble to
  // the row, and silently select the run instead of deleting it.
}

async function deleteRunFromPicker(r) {
  const label = runDisplayName(r);
  const isInProgress = r.in_progress;
  if (isInProgress) {
    alert(`Cannot delete "${label}" — it's currently running. Stop the hunt first.`);
    return;
  }
  const confirmMsg = r.incomplete
    ? `Delete incomplete run "${label}"? (folder + log will be removed; cannot be undone)`
    : `Delete run "${label}"? This removes the folder, manifest, synthesis, and per-run buckets. Gems remain in cross-run memory. Cannot be undone.`;
  if (!confirm(confirmMsg)) return;

  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(r.timestamp)}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      alert(`Could not delete: ${body.error || `${res.status}`}`);
      return;
    }
  } catch (e) {
    alert(`Could not delete: ${e.message}`);
    return;
  }

  // Refresh runs list. If the deleted run was selected, fall back to the
  // newest remaining run (or empty state if none left).
  const wasSelected = state.currentRunId === r.timestamp;
  await loadRuns();
  if (wasSelected && state.runs.length) {
    const next = state.runs.find((x) => !x.incomplete && !x.in_progress) || state.runs[0];
    await loadRun(next.timestamp, { autoSynthesis: false });
  }
}

function renderRunPickerEmpty() {
  $('#run-picker-trigger-content').innerHTML =
    '<span class="run-picker-empty">no runs yet</span>';
  $('#run-picker-popover').innerHTML = '';
  $('#run-picker').dataset.value = '';
}

function setRunPickerValue(ts) {
  const r = state.runs.find((x) => x.timestamp === ts);
  if (!r) return;
  $('#run-picker').dataset.value = ts;
  $('#run-picker-trigger-content').innerHTML = buildRunTriggerHTML(r);
  $$('.run-option').forEach((o) =>
    o.setAttribute('aria-selected', o.dataset.value === ts ? 'true' : 'false')
  );
}

function getRunPickerValue() {
  return $('#run-picker').dataset.value || null;
}

function openRunPicker() {
  const picker = $('#run-picker');
  if (picker.getAttribute('aria-expanded') === 'true') return;
  picker.setAttribute('aria-expanded', 'true');
  $('#run-picker-popover').hidden = false;
  // focus the currently-selected option so arrow keys work immediately
  const sel =
    $('.run-option[aria-selected="true"]') ||
    $('.run-option');
  if (sel) sel.focus();
}

function closeRunPicker() {
  $('#run-picker').setAttribute('aria-expanded', 'false');
  $('#run-picker-popover').hidden = true;
  $('#run-picker-trigger').focus();
}

function toggleRunPicker() {
  if ($('#run-picker').getAttribute('aria-expanded') === 'true') {
    closeRunPicker();
  } else {
    openRunPicker();
  }
}

// Wire keyboard + click-outside behavior once at startup.
function wireRunPicker() {
  const trigger = $('#run-picker-trigger');
  const popover = $('#run-picker-popover');
  const picker  = $('#run-picker');

  // Delegated click handler — covers both row-select and trash-delete.
  // One listener, attached once, survives every renderRunPicker() repaint.
  // Trash check runs FIRST so a click on the icon (even between SVG
  // strokes) can't accidentally fall through to row-select.
  popover.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('.run-option-delete');
    if (delBtn) {
      e.preventDefault();
      e.stopPropagation();
      const ts = delBtn.dataset.ts;
      const r = state.runs.find((x) => x.timestamp === ts);
      if (r) await deleteRunFromPicker(r);
      return;
    }
    const row = e.target.closest('.run-option');
    if (!row) return;
    const ts = row.dataset.value;
    setRunPickerValue(ts);
    closeRunPicker();
    picker.dispatchEvent(new CustomEvent('run-change', { detail: { value: ts } }));
  });

  trigger.addEventListener('click', toggleRunPicker);
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openRunPicker();
    }
  });

  popover.addEventListener('keydown', (e) => {
    const opts = [...popover.querySelectorAll('.run-option')];
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = opts[Math.min(idx + 1, opts.length - 1)] || opts[0];
      next?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = opts[Math.max(idx - 1, 0)] || opts[opts.length - 1];
      prev?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      document.activeElement?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeRunPicker();
    } else if (e.key === 'Home') {
      e.preventDefault();
      opts[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      opts[opts.length - 1]?.focus();
    }
  });

  document.addEventListener('click', (e) => {
    if (!picker.contains(e.target) && picker.getAttribute('aria-expanded') === 'true') {
      closeRunPicker();
    }
  });
}

async function loadRun(ts, { autoSynthesis = true, hydrateHistoricalPanel = true } = {}) {
  enterRunView();
  setRunPickerValue(ts);
  state.currentRunId = ts;
  // Special states: in-progress runs render the live panel and findings
  // shell; incomplete runs render an explanatory view + log dump.
  const meta = state.runs.find((r) => r.timestamp === ts);
  if (meta?.in_progress) return renderInProgressView(meta);
  if (meta?.incomplete) return renderIncompleteView(meta);

  const run = await api(`/api/runs/${ts}`).catch(() => null);
  if (!run) return renderEmptyDetail();
  state.currentRun = run;
  state.currentGem = null;
  setView('findings');

  renderGemList(run.gems || [], { context: 'findings' });

  // Historical mode: if this completed run isn't currently the live panel's
  // run, hydrate the panel from disk so the user can review what happened.
  // Two backends can run in parallel — only show the historical panel for
  // the run's actual backend, and only if no live run for that backend is
  // currently visible. Skipped on initial page load — see loadRuns()'s
  // hydrateHistoricalPanel:false call for the rationale.
  if (hydrateHistoricalPanel) {
    await loadHistoricalPanelIfApplicable(ts, run);
  }

  if (autoSynthesis && run.synthesis_written) {
    await loadSynthesisIntoDetail();
  } else {
    renderEmptyDetail();
  }
}

// loadHistoricalPanelIfApplicable hydrates the panel for a finished run
// from /api/runs/<ts>/events. Skips if a live run is showing for the same
// backend (don't trample the active hunt) or if the user is just glancing
// at the run dropdown without expecting the panel to follow.
async function loadHistoricalPanelIfApplicable(ts, run) {
  const backend = run.backend || run.config?.backend || 'claude';
  const els = runPanelEls[backend];
  if (!els) return;
  const liveSt = runPanelState[backend];
  // If a live (or paused) run for this backend is in the panel and it's a
  // *different* run, don't trample it. The user's live work wins.
  if (liveSt && liveSt.runId && liveSt.runId !== ts && (liveSt.mode === 'live' || liveSt.mode === 'paused')) {
    return;
  }
  // If we already have this run loaded historically, do nothing.
  if (liveSt && liveSt.runId === ts && liveSt.mode === 'historical') return;

  const data = await api(`/api/runs/${ts}/events`).catch(() => null);
  if (!data) return;

  // Build the panel's config from canonical sources, in order of trust:
  //   1. Live config if the manifest happens to carry one (rare for historical).
  //   2. run.topic from the DB (backfilled by parseTopicFromRunLog — handles
  //      multi-line topics correctly).
  //   3. Header config from the naive run.log parser (fallback only).
  // Depth/preset aren't recorded post-run anywhere, so stay as '?'.
  const headerCfg = data.header?.config || {};
  const launchCfg = (data.events || []).find((ev) => ev.type === 'launch')?.payload || {};
  const config = run.config || {
    backend: launchCfg.backend || backend,
    topic: run.topic || headerCfg.topic || '',
    depth: headerCfg.depth || '?',
    preset: headerCfg.preset || '?',
    model: launchCfg.model || headerCfg.model || '',
  };
  // Determine completion status from manifest + paused sentinel.
  let status = 'completed';
  if (run.paused) status = 'paused';

  showRunPanel(backend, {
    config,
    runId: ts,
    startedAt: data.header?.captured || run.usage?.recorded_at || null,
    status,
    mode: status === 'paused' ? 'paused' : 'historical',
  });
  const st = runPanelState[backend];
  if (!st) return;
  st.completionPayload = { code: 0, signal: null, durationMs: run.usage?.duration_ms || 0 };
  st.cost = run.usage?.total_cost_usd ?? null;
  st.candidatesCount = run.gems_kept + run.gems_borderline + run.gems_duplicate || 0;
  st.keptCount = run.gems_kept || 0;
  st.rejectedCount = run.gems_borderline || 0; // historical proxy
  st.phaseHistory = data.phaseHistory || [];
  st.phase = null;
  for (const ev of data.events) {
    const rowEl = appendEvent(backend, ev);
    if (ev.type === 'candidate') bumpScoutCandidateCount(backend, ev);
    if (ev.type === 'error' || (ev.type === 'notice' && ev.payload?.severity === 'error')) {
      pushErrorIntoTray(backend, ev);
    }
    recordRecentEvent(backend, ev, rowEl);
  }
  renderPhaseRibbon(backend);
  renderPhaseSummary(backend);
  renderStatusRow(backend);
  // Step 3.3 — paint the scrubber once on historical mount. The run is
  // already complete by definition; the heartbeat tick won't kick in
  // (mode !== 'live'), so this is the one shot the scrubber gets to
  // render its phase ticks for historical playback.
  renderTimelineScrubber(backend);
  // Closer card on first historical view — it acts as the live→historical
  // handoff. Hidden once dismissed.
  if (status === 'paused' && !st.closerDismissed) {
    renderCloserCard(backend);
  } else {
    els.closer.hidden = true;
  }
}

function renderInProgressView(runMeta) {
  state.currentRun = null;
  state.currentGem = null;
  setView('findings');
  $('#gem-list').innerHTML =
    `<div class="empty">Hunt in progress.<br><br>Watch the <strong>panel below</strong> for live progress.<br>The runs dropdown will refresh when the hunt completes.</div>`;
  $('#detail').innerHTML =
    `<div class="empty">No gems written yet.<br><small>${escapeHtml(runMeta.config?.backend || runMeta.backend || 'claude')} · ${escapeHtml(runMeta.config?.topic || '?')} · ${escapeHtml(runMeta.config?.depth || '?')} · ${escapeHtml(runMeta.config?.preset || '?')}</small></div>`;
}

async function renderIncompleteView(runMeta) {
  state.currentRun = null;
  state.currentGem = null;
  setView('findings');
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
  const filterHadFocus = document.activeElement?.id === 'hunts-gem-search';
  const filterSelStart = filterHadFocus ? document.activeElement.selectionStart : null;
  const filterSelEnd = filterHadFocus ? document.activeElement.selectionEnd : null;
  list.innerHTML = '';

  // Receipt header for completed runs — persistent post-completion marker
  // at the top of the run page. Same shape the closer card surfaces, just
  // page-level and permanent. Drawn from canonical sources only.
  if (context === 'findings' && state.currentRun) {
    const receipt = buildReceiptCard(state.currentRun);
    if (receipt) list.appendChild(receipt);
  }

  // Run-level header: the prompt that drove this hunt. Sits above
  // synthesis + gems in every view (findings + buckets), so the user
  // can always see what they asked for. Hidden when the run has no
  // real topic (default skill-hunt fallback, or a backfill miss).
  const topic = activeRunTopic();
  if (topic) list.appendChild(buildTopicCard(topic));

  // Findings view only: synthesis card sits at the top when this run has one.
  if (context === 'findings' && state.currentRun?.synthesis_written) {
    list.appendChild(buildSynthesisCard());
  }

  if (!gems.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = emptyMessage || 'No gems here.';
    list.appendChild(empty);
    return;
  }

  const filtered = filterHuntGems(gems, state.huntsFilter.search);
  list.appendChild(buildHuntsFilterControls(gems, filtered, { context, emptyMessage }));

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = `No gems match <strong>${escapeHtml(state.huntsFilter.search)}</strong>.`;
    list.appendChild(empty);
    restoreHuntsFilterFocus(filterHadFocus, filterSelStart, filterSelEnd);
    return;
  }

  for (const gem of filtered) {
    list.appendChild(buildGemCard(gem, context));
  }
  restoreHuntsFilterFocus(filterHadFocus, filterSelStart, filterSelEnd);
}

function filterHuntGems(gems, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return gems;
  const needles = q.split(/\s+/).filter(Boolean);
  return gems.filter((gem) => {
    const haystack = huntGemSearchText(gem);
    return needles.every((needle) => haystack.includes(needle));
  });
}

function huntGemSearchText(gem) {
  return [
    gem.title,
    gem.summary,
    gem.source_key,
    gem.url,
    gem.tier,
    gem.flavor,
    gem.ecosystem,
    gem.language,
    gem.domain,
    gem.verdict,
    gem.status,
    gem.review_status,
    gem.status_note,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function buildHuntsFilterControls(gems, filtered, opts) {
  const wrap = document.createElement('div');
  wrap.className = 'hunts-filter-controls';

  const input = document.createElement('input');
  input.id = 'hunts-gem-search';
  input.type = 'search';
  input.setAttribute('role', 'searchbox');
  input.setAttribute('aria-label', 'Filter gems');
  input.placeholder = opts.context === 'findings'
    ? 'filter this run...'
    : `filter ${opts.context || 'gems'}...`;
  input.value = state.huntsFilter.search;
  input.addEventListener('input', (e) => {
    state.huntsFilter.search = e.target.value;
    renderGemList(gems, opts);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.huntsFilter.search) {
      e.preventDefault();
      state.huntsFilter.search = '';
      renderGemList(gems, opts);
    }
  });
  wrap.appendChild(input);

  const count = document.createElement('span');
  count.className = 'hunts-filter-count';
  count.textContent = state.huntsFilter.search
    ? `${filtered.length}/${gems.length}`
    : `${gems.length}`;
  wrap.appendChild(count);

  if (state.huntsFilter.search) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'hunts-filter-clear';
    clear.textContent = 'clear';
    clear.addEventListener('click', () => {
      state.huntsFilter.search = '';
      renderGemList(gems, opts);
    });
    wrap.appendChild(clear);
  }

  return wrap;
}

function restoreHuntsFilterFocus(shouldRestore, selStart, selEnd) {
  if (!shouldRestore) return;
  const input = $('#hunts-gem-search');
  if (!input) return;
  input.focus();
  if (selStart != null && input.setSelectionRange) {
    try { input.setSelectionRange(selStart, selEnd); } catch {}
  }
}

// ─── cross-run review inbox ───────────────────────────
//
// The review inbox is not a fourth bucket. It is a cross-run lens over
// every known gem, with "untriaged" derived from the absence of any
// gem_status row and "needs review" meaning untriaged + shortlist.

const REVIEW_SCOPES = [
  { key: 'needs_review', label: 'needs review' },
  { key: 'untriaged', label: 'untriaged' },
  { key: 'shortlist', label: 'shortlist' },
  { key: 'approved', label: 'approved' },
  { key: 'rejected', label: 'rejected' },
  { key: 'all', label: 'all' },
];

const REVIEW_SORTS = [
  { key: 'oldest', label: 'oldest' },
  { key: 'recent', label: 'recent' },
  { key: 'confidence', label: 'confidence' },
  { key: 'seen', label: 'seen' },
];

async function showReviewInbox() {
  setView('review');
  state.currentGem = null;
  renderEmptyDetail();
  await loadReviewInbox();
}

async function loadReviewInbox({ activeSourceKey = null } = {}) {
  try {
    state.reviewGems = await api('/api/review-gems');
    renderReviewInbox({ activeSourceKey });
  } catch (e) {
    $('#gem-list').innerHTML = `<div class="empty">Error: ${escapeHtml(e.message)}</div>`;
  }
}

function setReviewFilter(patch) {
  state.reviewFilter = { ...state.reviewFilter, ...patch };
  renderReviewInbox({
    preserveFocus: true,
    activeSourceKey: state.currentGem?.source_key || null,
  });
}

function reviewStatus(gem) {
  return gem.review_status || gem.status || 'untriaged';
}

function reviewScopeMatches(gem, scope) {
  const status = reviewStatus(gem);
  if (scope === 'all') return true;
  if (scope === 'needs_review') return status === 'untriaged' || status === 'shortlist';
  return status === scope;
}

function reviewSearchText(gem) {
  return [
    huntGemSearchText(gem),
    gem.review_status,
    gem.first_seen,
    gem.last_seen,
    gem.seen_count,
  ].filter(Boolean).join(' ').toLowerCase();
}

function reviewTimestamp(gem) {
  return gem.status_changed_at || gem.last_seen || gem.first_seen || '';
}

function applyReviewFilters(gems, f) {
  const q = f.search.trim().toLowerCase();
  const needles = q.split(/\s+/).filter(Boolean);
  const filtered = gems.filter((gem) =>
    reviewScopeMatches(gem, f.scope) &&
    needles.every((needle) => reviewSearchText(gem).includes(needle))
  );

  filtered.sort((a, b) => {
    if (f.sort === 'confidence') {
      return (b.confidence ?? b.best_confidence ?? 0) - (a.confidence ?? a.best_confidence ?? 0);
    }
    if (f.sort === 'seen') {
      return (b.seen_count || 0) - (a.seen_count || 0) ||
        reviewTimestamp(b).localeCompare(reviewTimestamp(a));
    }
    if (f.sort === 'recent') {
      return reviewTimestamp(b).localeCompare(reviewTimestamp(a));
    }
    // Oldest first: the working queue should surface neglected items before
    // the shiny fresh ones.
    return reviewTimestamp(a).localeCompare(reviewTimestamp(b));
  });
  return filtered;
}

function countReviewScopes(gems) {
  const counts = { all: gems.length, needs_review: 0, untriaged: 0, shortlist: 0, approved: 0, rejected: 0 };
  for (const gem of gems) {
    const status = reviewStatus(gem);
    if (counts[status] != null) counts[status] += 1;
    if (status === 'untriaged' || status === 'shortlist') counts.needs_review += 1;
  }
  return counts;
}

function renderReviewInbox({ preserveFocus = false, activeSourceKey = null } = {}) {
  const list = $('#gem-list');
  let focusedId = null, selStart = null, selEnd = null;
  if (preserveFocus && document.activeElement) {
    focusedId = document.activeElement.id;
    selStart = document.activeElement.selectionStart;
    selEnd = document.activeElement.selectionEnd;
  }

  const filtered = applyReviewFilters(state.reviewGems, state.reviewFilter);
  list.innerHTML = '';
  list.appendChild(buildReviewControls(filtered));

  if (!state.reviewGems.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = 'No gems in cross-run memory yet.';
    list.appendChild(empty);
    return;
  }

  if (!filtered.length) {
    list.appendChild(buildReviewEmptyState());
  } else {
    for (const gem of filtered) {
      const card = buildGemCard(gem, 'review');
      if (activeSourceKey && card.dataset.sourceKey === activeSourceKey) card.classList.add('active');
      list.appendChild(card);
    }
  }

  if (focusedId) {
    const el = document.getElementById(focusedId);
    if (el) {
      el.focus();
      if (selStart != null && el.setSelectionRange) {
        try { el.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}

function buildReviewControls(filtered) {
  const f = state.reviewFilter;
  const root = document.createElement('div');
  root.className = 'review-controls';
  const counts = countReviewScopes(state.reviewGems);

  const searchRow = document.createElement('div');
  searchRow.className = 'review-search-row';
  const search = document.createElement('input');
  search.id = 'review-search';
  search.type = 'search';
  search.setAttribute('role', 'searchbox');
  search.setAttribute('aria-label', 'Search review inbox');
  search.placeholder = 'search all gems...';
  search.value = f.search;
  search.addEventListener('input', (e) => setReviewFilter({ search: e.target.value }));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && f.search) {
      e.preventDefault();
      setReviewFilter({ search: '' });
    }
  });
  searchRow.appendChild(search);

  const count = document.createElement('span');
  count.className = 'review-count';
  count.textContent = f.search ? `${filtered.length}/${state.reviewGems.length}` : `${filtered.length}`;
  searchRow.appendChild(count);
  root.appendChild(searchRow);

  const chipRow = document.createElement('div');
  chipRow.className = 'review-chip-row';
  chipRow.setAttribute('role', 'radiogroup');
  chipRow.setAttribute('aria-label', 'Review scope');
  for (const scope of REVIEW_SCOPES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `review-chip review-chip-${scope.key}`;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', f.scope === scope.key ? 'true' : 'false');
    if (f.scope === scope.key) btn.classList.add('active');
    btn.innerHTML = `<span>${scope.label}</span><span>${counts[scope.key] || 0}</span>`;
    btn.addEventListener('click', () => setReviewFilter({ scope: scope.key }));
    chipRow.appendChild(btn);
  }
  root.appendChild(chipRow);

  const sortRow = document.createElement('div');
  sortRow.className = 'review-sort-row';
  const sortLabel = document.createElement('span');
  sortLabel.className = 'review-sort-label';
  sortLabel.textContent = 'sort:';
  sortRow.appendChild(sortLabel);
  for (const sort of REVIEW_SORTS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'review-sort-btn';
    if (f.sort === sort.key) btn.classList.add('active');
    btn.textContent = sort.label;
    btn.addEventListener('click', () => setReviewFilter({ sort: sort.key }));
    sortRow.appendChild(btn);
  }
  root.appendChild(sortRow);

  return root;
}

function buildReviewEmptyState() {
  const f = state.reviewFilter;
  const wrap = document.createElement('div');
  wrap.className = 'review-empty';
  const title = document.createElement('div');
  title.className = 'review-empty-title';
  title.textContent = f.search
    ? `No gems match "${f.search}".`
    : 'No gems in this review slice.';
  wrap.appendChild(title);
  if (f.scope !== 'all') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'review-empty-action';
    btn.textContent = 'show all gems';
    btn.addEventListener('click', () => setReviewFilter({ scope: 'all', search: '' }));
    wrap.appendChild(btn);
  }
  return wrap;
}

// buildReceiptCard renders a single per-run header card for the run page.
// Same data the closer card surfaces (kept/rejected counts, elapsed, cost,
// nickname); different placement and persistence — sits above synthesis
// and gems forever, not just while the panel is open.
function buildReceiptCard(run) {
  if (!run) return null;
  const status = run.paused ? 'paused' : 'completed';
  const card = document.createElement('div');
  card.className = 'receipt-card';
  card.dataset.status = status;
  const title = run.paused
    ? 'Hunt paused'
    : run.nickname
      ? `Hunt: ${run.nickname}`
      : 'Hunt complete';
  const stats = [];
  if (run.gems_kept != null) stats.push(`<span class="closer-stat"><span class="closer-stat-value">${run.gems_kept}</span> gems kept</span>`);
  if (run.gems_borderline)   stats.push(`<span class="closer-stat"><span class="closer-stat-value">${run.gems_borderline}</span> borderline</span>`);
  if (run.gems_duplicate)    stats.push(`<span class="closer-stat"><span class="closer-stat-value">${run.gems_duplicate}</span> duplicate</span>`);
  if (run.usage?.total_cost_usd != null) stats.push(`<span class="closer-stat"><span class="closer-stat-value">$${run.usage.total_cost_usd.toFixed(2)}</span> cost</span>`);
  if (run.usage?.duration_ms)            stats.push(`<span class="closer-stat"><span class="closer-stat-value">${formatElapsed(run.usage.duration_ms)}</span> elapsed</span>`);
  card.innerHTML = `
    <div class="receipt-title" data-status="${status}">${escapeHtml(title)}</div>
    <div class="receipt-stats">${stats.join('')}</div>
    ${run.paused
      ? `<div class="receipt-actions">
           <button type="button" class="cta receipt-resume">resume</button>
         </div>`
      : ''}
  `;
  card.querySelector('.receipt-resume')?.addEventListener('click', async () => {
    await callRunApi(run.backend || 'claude', {
      label: 'Resume',
      method: 'POST',
      path: `/api/runs/${encodeURIComponent(run.timestamp)}/resume?backend=${encodeURIComponent(run.backend || 'claude')}`,
    });
  });
  return card;
}

// Returns the topic prompt for the currently selected run, or null when
// there is none (default 'skills-hunt', backfill miss, no run loaded).
// Prefers the freshly loaded manifest (state.currentRun) and falls back
// to the runs listing — which lets bucket views see the topic even
// though they don't refresh state.currentRun.
function activeRunTopic() {
  const ts = state.currentRunId;
  if (!ts) return null;
  if (state.currentRun?.timestamp === ts && state.currentRun.topic) {
    return state.currentRun.topic;
  }
  const meta = state.runs.find((r) => r.timestamp === ts);
  return meta?.topic || null;
}

// Topic card — a tiny header that shows what this hunt was about.
// Collapsed by default with a one-line preview; click to expand the
// full prompt inline. Long prompts (multi-paragraph) get a scroll cap
// inside the expanded state so the gem list stays usable. A copy
// button sits at the trailing edge so the user can grab the prompt
// without expanding + selecting + copying by hand — useful for
// pasting into a fresh hunt or sharing context with another tool.
//
// Implemented as a div (not a button) so the nested copy <button>
// is HTML-legal. Expand is wired to a click on the row; the copy
// button stops propagation so it doesn't toggle the expand state.
function buildTopicCard(topic) {
  const card = document.createElement('div');
  card.className = 'topic-card';
  card.setAttribute('aria-expanded', 'false');

  const firstLine = topic.split('\n').find((l) => l.trim()) || topic;
  const PREVIEW_LIMIT = 100;
  const previewTrimmed = firstLine.length > PREVIEW_LIMIT
    ? firstLine.slice(0, PREVIEW_LIMIT).trimEnd() + '…'
    : firstLine;
  // The chevron + expand affordance only makes sense if there's actually
  // hidden content — multi-line prompt or a single line longer than the
  // preview budget. Single short prompts render flat.
  const expandable = topic.includes('\n') || firstLine.length > PREVIEW_LIMIT;

  // Copy icon — two overlapping rounded rects, the visual shorthand for
  // copy that doesn't get confused with download/upload glyphs.
  const COPY_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
    <rect x="4.5" y="4.5" width="8" height="9" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.3"/>
    <path d="M3.5 11.5 L3.5 3.5 a1 1 0 0 1 1 -1 L10.5 2.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
  </svg>`;

  card.innerHTML = `
    <span class="topic-label">topic</span>
    <span class="topic-preview">${escapeHtml(previewTrimmed)}</span>
    <button type="button" class="topic-copy" title="Copy prompt" aria-label="Copy prompt">${COPY_SVG}</button>
    ${expandable ? '<span class="topic-chevron" aria-hidden="true">▸</span>' : ''}
    ${expandable ? `<div class="topic-full" hidden>${escapeHtml(topic)}</div>` : ''}
  `;

  // Wire the copy button before the row click so we can stop propagation —
  // otherwise clicking copy would also toggle the expand state.
  const copyBtn = card.querySelector('.topic-copy');
  copyBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(topic);
      copyBtn.classList.add('is-copied');
      copyBtn.setAttribute('title', 'Copied');
      setTimeout(() => {
        copyBtn.classList.remove('is-copied');
        copyBtn.setAttribute('title', 'Copy prompt');
      }, 1200);
    } catch {
      // Clipboard API can fail in sandboxed/insecure contexts. Fall back
      // to selecting the text in a hidden textarea + execCommand('copy'),
      // which still works in those contexts.
      const ta = document.createElement('textarea');
      ta.value = topic;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } finally { ta.remove(); }
      copyBtn.classList.add('is-copied');
      setTimeout(() => copyBtn.classList.remove('is-copied'), 1200);
    }
  });

  if (!expandable) {
    // Mark the row as non-interactive for the cursor / hover styling —
    // the copy button still works, but the row body itself doesn't toggle.
    card.classList.add('is-flat');
    return card;
  }

  // Expand toggle — click anywhere on the row except the copy button.
  card.addEventListener('click', () => {
    const full = card.querySelector('.topic-full');
    const expanded = card.getAttribute('aria-expanded') === 'true';
    card.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    if (full) full.hidden = expanded;
  });
  return card;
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
    if (gem.status === 'shortlist' || gem.status === 'approved' || gem.status === 'rejected') {
      card.classList.add('triaged', `status-${gem.status}`);
    }
  } else {
    card.dataset.id = gem.gem_id_in_run || gem.id || '';
    card.dataset.runTs = gem.run_ts || gem.best_run || '';
    card.dataset.sourceKey = gem.source_key || '';
  }

  // Stash source_key on every card so the notepad layer can find this
  // card when notes are saved/cleared and refresh its dot live without a
  // full list re-render.
  if (gem.source_key) card.dataset.sourceKey = gem.source_key;

  const rankRow = document.createElement('div');
  rankRow.className = 'gem-rank-row';
  const rankLabel = context === 'findings'
    ? `#${padRank(gem.rank)}`
    : context === 'review'
      ? reviewRankLabel(gem)
      : (gem.run_ts || gem.best_run || '');
  const noteDot = gem.has_notepad
    ? `<span class="has-notes-dot" title="You have notes on this gem" aria-label="Has notes"></span>`
    : '';
  rankRow.innerHTML = `
    <span>${rankLabel}${noteDot}</span>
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
  if (context === 'review') {
    const rs = reviewStatus(gem);
    tags.appendChild(makeTag(rs, `status-${rs}`));
  }
  if (gem.tier)      tags.appendChild(makeTag(gem.tier));
  if (gem.flavor)    tags.appendChild(makeTag(gem.flavor));
  if (gem.ecosystem) tags.appendChild(makeTag(gem.ecosystem));
  if (gem.language && gem.language !== 'en') tags.appendChild(makeTag(gem.language, 'lang'));
  if (context === 'review' && gem.seen_count > 1) {
    tags.appendChild(makeTag(`seen ${gem.seen_count}x`, 'seen'));
  }
  // bucket views show when the gem was added to that bucket
  if (context !== 'findings' && gem.status_changed_at) {
    tags.appendChild(makeTag(relativeTime(gem.status_changed_at), `status-${gem.status || ''}`));
  }
  card.appendChild(tags);

  card.addEventListener('click', () => selectGemFromCard(card));
  return card;
}

function reviewRankLabel(gem) {
  const status = reviewStatus(gem);
  const run = gem.last_seen || gem.best_run || gem.run_ts || '';
  if (status === 'untriaged') return run ? `untriaged · ${run}` : 'untriaged';
  return run ? `${status} · ${run}` : status;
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
  // Flush any pending save for the previous gem before loading the next
  // one — guarantees a click that switches gems never loses unsaved text.
  await notepad.flushPendingSave();
  $$('.gem-card').forEach((c) => c.classList.remove('active'));
  card.classList.add('active');
  try {
    const detail = await api(`/api/runs/${ts}/gems/${id}`);
    // Keep run_ts on the detail object so action-bar mutations know which
    // run's bucket to update (the API requires it).
    state.currentGem = { ...detail, run_ts: detail.run_ts || ts };
    renderDetail();
  } catch (e) {
    $('#detail').innerHTML = `<div class="empty">Could not load gem: ${escapeHtml(e.message)}</div>`;
  }
}

function renderEmptyDetail() {
  const text = state.mode === 'ideas' ? 'Select an idea on the left.' : 'Select a gem on the left.';
  $('#detail').innerHTML = `<div class="empty">${text}</div>`;
  notepad.clear();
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

  // Hand the notepad layer the gem's source_key + body. It owns the
  // editor lifecycle from here (load, autosave, has-notes-dot updates).
  notepad.loadForGem(state.currentGem);
}

// Three buckets: shortlist (review for signal) → approved (commit to
// integrate); rejected is the negative pile (looked at, dismissed).
// Each button toggles: clicking the current bucket clears the status.
const BUCKET_META = {
  shortlist: { icon: '★', verb: 'shortlist', state: 'shortlisted' },
  approved:  { icon: '✓', verb: 'approve',   state: 'approved'    },
  rejected:  { icon: '✕', verb: 'reject',    state: 'rejected'    },
};

function buildActionBar(status, sourceKey) {
  const bar = document.createElement('div');
  bar.className = 'gem-actions';

  const current = status?.status || null;

  // Status badge (left)
  if (current) {
    const badge = document.createElement('span');
    badge.className = `gem-status-badge ${current}`;
    badge.textContent = `${BUCKET_META[current].icon} ${current}`;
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

  for (const bucket of ['shortlist', 'approved', 'rejected']) {
    bar.appendChild(makeBucketButton(bucket, current, sourceKey));
  }

  return bar;
}

function makeBucketButton(bucket, current, sourceKey) {
  const meta = BUCKET_META[bucket];
  const isCurrent = current === bucket;
  const btn = document.createElement('button');
  btn.textContent = `${meta.icon} ${isCurrent ? meta.state : meta.verb}`;
  btn.classList.add(`bucket-${bucket}`);
  if (isCurrent) btn.classList.add('is-current');
  // Click the current button to clear; otherwise switch to that bucket.
  btn.addEventListener('click', () => moveGem(sourceKey, isCurrent ? null : bucket));
  return btn;
}

function spacer() {
  const s = document.createElement('span');
  s.className = 'spacer';
  return s;
}

async function moveGem(sourceKey, status) {
  if (!sourceKey) return;
  const runTs = state.currentGem?.run_ts || state.currentRunId;
  if (!runTs) return alert('Cannot save: no run selected.');
  try {
    await api('/api/gems/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_key: sourceKey, run_ts: runTs, status }),
    });
    // refresh the current detail's status
    if (state.currentGem) {
      state.currentGem.status = status
        ? { status, changed_at: new Date().toISOString() }
        : null;
      renderDetail();
    }
    // Refresh whatever list the user is currently looking at:
    //   ideas mode → reload approved-cross-run + ideas
    //   findings tab → re-render (triaged cards collapse/expand)
    //   bucket tabs → reload that bucket
    if (state.mode === 'ideas') {
      await loadIdeas();
    } else if (state.view === 'review') {
      await loadReviewInbox({ activeSourceKey: sourceKey });
    } else if (state.view === 'findings' && state.currentRun) {
      const run = await api(`/api/runs/${state.currentRun.timestamp}`);
      state.currentRun = run;
      // Preserve the active card visual on the same gem after re-render.
      const activeId = document.querySelector('.gem-card.active')?.dataset.id;
      renderGemList(run.gems || [], { context: 'findings' });
      if (activeId) {
        document.querySelector(`.gem-card[data-id="${activeId}"]`)?.classList.add('active');
      }
    } else if (state.view === 'shortlist' || state.view === 'approved' || state.view === 'rejected') {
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

// ─── ideas mode ───────────────────────────────────────
//
// Workbench shape: a sticky control bar (sub-tabs + search + project pivot
// + status chips + sort) above a scrollable card list. Project pivot is
// single-select ("show me my workbench for X"); status filter is multi-
// select ("show me everything I'm not done with"). Search composes with
// both — narrows within scope, never replaces it.
//
// All filter state lives in state.ideasFilter; every interaction patches
// that and calls renderIdeasMode(), which is idempotent and preserves
// search-input focus across re-renders.

async function loadIdeas() {
  state.currentIdea = null;
  renderEmptyDetail();
  try {
    const [ideas, approvedGems] = await Promise.all([
      api('/api/ideas'),
      api('/api/approved-gems'),
    ]);
    state.ideas = ideas;
    state.approvedGems = approvedGems;
    renderIdeasMode();
  } catch (e) {
    $('#gem-list').innerHTML = `<div class="empty">Error: ${escapeHtml(e.message)}</div>`;
  }
}

function setIdeasFilter(patch) {
  state.ideasFilter = { ...state.ideasFilter, ...patch };
  renderIdeasMode({ preserveFocus: true });
}

function deriveProjectOptions() {
  const seen = new Map();
  for (const idea of state.ideas) {
    if (!idea.tags) continue;
    for (const t of idea.tags) {
      if (t.kind !== 'project') continue;
      seen.set(t.value, (seen.get(t.value) || 0) + 1);
    }
  }
  return [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({ value, count }));
}

function countIdeasByStatus(ideas) {
  const counts = { active: 0, incubating: 0, parked: 0, killed: 0 };
  for (const i of ideas) if (counts[i.status] != null) counts[i.status]++;
  return counts;
}

const ALL_STATUSES = ['active', 'incubating', 'parked', 'killed'];

function applyIdeasFilter(ideas, f) {
  const q = f.search.trim().toLowerCase();
  const matchSearch = (i) => {
    if (!q) return true;
    if ((i.title || '').toLowerCase().includes(q)) return true;
    if ((i.essence || '').toLowerCase().includes(q)) return true;
    if ((i.body || '').toLowerCase().includes(q)) return true;
    if ((i.source_gem_title || '').toLowerCase().includes(q)) return true;
    return (i.tags || []).some((t) => t.value.toLowerCase().includes(q));
  };
  const matchProject = (i) =>
    f.project === 'all' ||
    (i.tags || []).some((t) => t.kind === 'project' && t.value === f.project);
  const matchStatus = (i) => f.statuses.includes(i.status);

  const filtered = ideas.filter((i) => matchSearch(i) && matchProject(i) && matchStatus(i));

  if (f.sort === 'status') {
    const order = { active: 0, incubating: 1, parked: 2, killed: 3 };
    filtered.sort((a, b) => {
      const da = order[a.status] ?? 99;
      const db = order[b.status] ?? 99;
      if (da !== db) return da - db;
      return (b.updated_at || '').localeCompare(a.updated_at || '');
    });
  } else {
    filtered.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }
  return filtered;
}

function renderIdeasMode({ preserveFocus = false } = {}) {
  const list = $('#gem-list');
  let focusedId = null, selStart = null, selEnd = null;
  if (preserveFocus && document.activeElement) {
    focusedId = document.activeElement.id;
    selStart = document.activeElement.selectionStart;
    selEnd = document.activeElement.selectionEnd;
  }

  list.innerHTML = '';
  list.appendChild(buildIdeasControls());
  const body = document.createElement('div');
  body.className = 'ideas-body';
  list.appendChild(body);
  renderIdeasBody(body);
  updateIdeasCount();

  if (focusedId) {
    const el = document.getElementById(focusedId);
    if (el) {
      el.focus();
      if (selStart != null && el.setSelectionRange) {
        try { el.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}

function updateIdeasCount() {
  const f = state.ideasFilter;
  const visible = applyIdeasFilter(state.ideas, f);
  const allStatuses = sameStatusSet(f.statuses, ALL_STATUSES);
  let label;
  if (f.subtab === 'approvals') {
    const n = state.approvedGems.length;
    label = `${n} approval${n === 1 ? '' : 's'} waiting`;
  } else if (f.search || f.project !== 'all' || !allStatuses) {
    label = `${visible.length} of ${state.ideas.length} ideas`;
  } else {
    const n = state.ideas.length;
    const m = state.approvedGems.length;
    label = `${n} idea${n === 1 ? '' : 's'}${m ? ` · ${m} unprocessed` : ''}`;
  }
  $('#ideas-count').textContent = label;
}

function sameStatusSet(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort(), sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function buildIdeasControls() {
  const f = state.ideasFilter;
  const root = document.createElement('div');
  root.className = 'ideas-controls';

  // Sub-tabs (ideas | unprocessed approvals)
  const subtabs = document.createElement('div');
  subtabs.className = 'ideas-subtabs';
  subtabs.setAttribute('role', 'tablist');
  for (const tab of [
    { key: 'ideas', label: 'ideas', count: state.ideas.length },
    { key: 'approvals', label: 'approvals', count: state.approvedGems.length },
  ]) {
    const b = document.createElement('button');
    b.className = 'ideas-subtab';
    b.dataset.subtab = tab.key;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', f.subtab === tab.key ? 'true' : 'false');
    if (f.subtab === tab.key) b.classList.add('active');
    b.innerHTML = `<span>${tab.label}</span><span class="ideas-subtab-count">${tab.count}</span>`;
    b.addEventListener('click', () => setIdeasFilter({ subtab: tab.key }));
    subtabs.appendChild(b);
  }
  root.appendChild(subtabs);

  // Approvals tab: lighter chrome — no search/chips/sort. Demoted by design.
  if (f.subtab !== 'ideas') return root;

  // Search row
  const searchRow = document.createElement('div');
  searchRow.className = 'ideas-search-row';
  const search = document.createElement('input');
  search.id = 'ideas-search';
  search.type = 'search';
  search.setAttribute('role', 'searchbox');
  search.setAttribute('aria-label', 'Search ideas');
  search.placeholder = 'search title, essence, body, tags…';
  search.value = f.search;
  let debounce = null;
  search.addEventListener('input', (e) => {
    const v = e.target.value;
    clearTimeout(debounce);
    debounce = setTimeout(() => setIdeasFilter({ search: v }), 80);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && f.search) {
      e.preventDefault();
      setIdeasFilter({ search: '' });
    }
  });
  searchRow.appendChild(search);
  root.appendChild(searchRow);

  // Project chip row (single-select pivot)
  const projects = deriveProjectOptions();
  if (projects.length) {
    const chips = document.createElement('div');
    chips.className = 'ideas-chip-row ideas-project-chips';
    chips.setAttribute('role', 'radiogroup');
    chips.setAttribute('aria-label', 'Filter by project');
    chips.appendChild(buildProjectChip('all', 'all', state.ideas.length, f.project === 'all'));
    for (const p of projects) {
      chips.appendChild(buildProjectChip(p.value, p.value, p.count, f.project === p.value));
    }
    root.appendChild(chips);
  }

  // Status chip row (multi-select)
  const counts = countIdeasByStatus(state.ideas);
  const statusChips = document.createElement('div');
  statusChips.className = 'ideas-chip-row ideas-status-chips';
  statusChips.setAttribute('role', 'group');
  statusChips.setAttribute('aria-label', 'Filter by status (multi-select)');
  for (const s of ALL_STATUSES) {
    statusChips.appendChild(buildStatusChip(s, counts[s], f.statuses.includes(s)));
  }
  root.appendChild(statusChips);

  // Sort row
  const sortRow = document.createElement('div');
  sortRow.className = 'ideas-sort-row';
  const sortLabel = document.createElement('span');
  sortLabel.className = 'ideas-sort-label';
  sortLabel.textContent = 'sort:';
  sortRow.appendChild(sortLabel);
  for (const s of [
    { key: 'recent', label: 'recent' },
    { key: 'status', label: 'by status' },
  ]) {
    const b = document.createElement('button');
    b.className = 'ideas-sort-btn';
    b.dataset.sort = s.key;
    b.textContent = s.label;
    if (f.sort === s.key) b.classList.add('active');
    b.addEventListener('click', () => setIdeasFilter({ sort: s.key }));
    sortRow.appendChild(b);
  }
  root.appendChild(sortRow);

  return root;
}

function buildProjectChip(value, label, count, active) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ideas-chip ideas-chip-project';
  b.dataset.value = value;
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', active ? 'true' : 'false');
  if (active) b.classList.add('active');
  b.innerHTML = `<span class="ideas-chip-label">${escapeHtml(label)}</span><span class="ideas-chip-count">${count}</span>`;
  b.addEventListener('click', () => setIdeasFilter({ project: value }));
  return b;
}

function buildStatusChip(status, count, active) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `ideas-chip ideas-chip-status status-${status}`;
  b.dataset.status = status;
  b.setAttribute('aria-pressed', active ? 'true' : 'false');
  if (active) b.classList.add('active');
  b.innerHTML = `<span class="ideas-chip-label">${status}</span><span class="ideas-chip-count">${count}</span>`;
  b.addEventListener('click', () => {
    const cur = state.ideasFilter.statuses;
    let next = cur.includes(status) ? cur.filter((s) => s !== status) : [...cur, status];
    if (!next.length) next = [status];        // never empty — defensive
    setIdeasFilter({ statuses: next });
  });
  return b;
}

function renderIdeasBody(body) {
  const f = state.ideasFilter;
  if (f.subtab === 'approvals') return renderApprovalsBody(body);
  const filtered = applyIdeasFilter(state.ideas, f);
  if (!filtered.length) {
    body.appendChild(buildIdeasEmptyState());
    return;
  }
  for (const idea of filtered) body.appendChild(buildIdeaCard(idea));
}

function renderApprovalsBody(body) {
  if (!state.approvedGems.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = `No unprocessed approvals.<br><br>Approve gems from <strong>findings</strong>, then run <code>repo-hunter-consultant</code> to convert them into ideas.`;
    body.appendChild(empty);
    return;
  }
  const hint = document.createElement('div');
  hint.className = 'ideas-approvals-hint';
  hint.textContent = 'gems you approved across runs · open one and run /repo-hunter-consultant to promote into ideas';
  body.appendChild(hint);
  for (const gem of state.approvedGems) {
    body.appendChild(buildGemCard(gem, 'approved-cross-run'));
  }
}

function buildIdeasEmptyState() {
  const f = state.ideasFilter;
  const wrap = document.createElement('div');
  wrap.className = 'ideas-empty';

  // Search-with-no-match takes priority over status-based empty state.
  if (f.search) {
    const where = f.project === 'all' ? 'in any project' : `in “${f.project}”`;
    const title = document.createElement('div');
    title.className = 'ideas-empty-title';
    title.textContent = `No ideas match “${f.search}” ${where}.`;
    wrap.appendChild(title);
    if (f.project !== 'all') {
      const a = document.createElement('button');
      a.type = 'button';
      a.className = 'ideas-empty-action';
      a.textContent = 'search across all projects →';
      a.addEventListener('click', () => setIdeasFilter({ project: 'all' }));
      wrap.appendChild(a);
    }
    return wrap;
  }

  // Compute status-by-project counts, ignoring the active status filter,
  // so the empty state can offer "n incubating" / "n parked" reveals.
  const projectMatch = (i) =>
    f.project === 'all' ||
    (i.tags || []).some((t) => t.kind === 'project' && t.value === f.project);
  const inScope = state.ideas.filter(projectMatch);
  const c = { active: 0, incubating: 0, parked: 0, killed: 0 };
  for (const i of inScope) if (c[i.status] != null) c[i.status]++;

  const title = document.createElement('div');
  title.className = 'ideas-empty-title';
  if (f.project !== 'all') {
    title.innerHTML = `No <code>${escapeHtml(f.statuses.join(' / '))}</code> ideas tagged <code>${escapeHtml(f.project)}</code>.`;
  } else {
    title.textContent = 'No ideas match these filters.';
  }
  wrap.appendChild(title);

  // Reveal hidden statuses. Phrase as click targets: "show 4 parked".
  const hidden = ALL_STATUSES.filter((s) => !f.statuses.includes(s) && c[s] > 0);
  if (hidden.length) {
    const reveal = document.createElement('div');
    reveal.className = 'ideas-empty-reveal';
    hidden.forEach((s, i) => {
      if (i > 0) reveal.appendChild(document.createTextNode(' · '));
      const a = document.createElement('button');
      a.type = 'button';
      a.className = 'ideas-empty-action ideas-empty-action-inline';
      a.textContent = `show ${c[s]} ${s}`;
      a.addEventListener('click', () => {
        setIdeasFilter({ statuses: [...new Set([...f.statuses, s])] });
      });
      reveal.appendChild(a);
    });
    wrap.appendChild(reveal);
  }

  // Pointer to approvals if there are any waiting.
  if (state.approvedGems.length) {
    const sub = document.createElement('div');
    sub.className = 'ideas-empty-reveal';
    const a = document.createElement('button');
    a.type = 'button';
    a.className = 'ideas-empty-action ideas-empty-action-inline';
    a.textContent = `${state.approvedGems.length} approved gem${state.approvedGems.length === 1 ? '' : 's'} waiting for synthesis →`;
    a.addEventListener('click', () => setIdeasFilter({ subtab: 'approvals' }));
    sub.appendChild(a);
    wrap.appendChild(sub);
  }

  return wrap;
}

function buildIdeaCard(idea) {
  const card = document.createElement('div');
  card.className = `idea-card status-${idea.status || 'incubating'}`;
  card.dataset.id = idea.id;

  // Title row: dominant title + small inline mode/status pills.
  const titleRow = document.createElement('div');
  titleRow.className = 'idea-card-title-row';

  const title = document.createElement('div');
  title.className = 'idea-title';
  title.textContent = idea.title || '(untitled)';
  titleRow.appendChild(title);

  const pills = document.createElement('div');
  pills.className = 'idea-card-pills';
  if (idea.mode) pills.appendChild(makePill(idea.mode, `mode-${idea.mode}`));
  if (idea.status) pills.appendChild(makePill(idea.status, `status-${idea.status}`));
  titleRow.appendChild(pills);

  card.appendChild(titleRow);

  // Single-line essence: CSS truncates, native title attribute reveals
  // full text on hover so recognition doesn't require a click.
  if (idea.essence) {
    const essence = document.createElement('div');
    essence.className = 'idea-essence-line';
    essence.textContent = idea.essence;
    essence.title = idea.essence;
    card.appendChild(essence);
  }

  card.addEventListener('click', () => selectIdeaFromCard(card));
  return card;
}

function makePill(text, cls = '') {
  const span = document.createElement('span');
  span.className = `pill ${cls}`.trim();
  span.textContent = text;
  return span;
}

async function selectIdeaFromCard(card) {
  const id = card.dataset.id;
  if (!id) return;
  // Ideas use their own body field as the writing surface, so flush any
  // pending gem-notepad save and close the gem-scoped drawer before
  // loading the idea.
  await notepad.flushPendingSave();
  notepad.clear();
  $$('.idea-card').forEach((c) => c.classList.remove('active'));
  card.classList.add('active');
  try {
    const idea = await api(`/api/ideas/${id}`);
    state.currentIdea = idea;
    renderIdeaDetail();
  } catch (e) {
    $('#detail').innerHTML = `<div class="empty">Could not load idea: ${escapeHtml(e.message)}</div>`;
  }
}

function renderIdeaDetail() {
  const detail = $('#detail');
  if (!state.currentIdea) return renderEmptyDetail();
  const idea = state.currentIdea;

  detail.innerHTML = '';
  const wrap = document.createElement('div');

  // Status action bar — kill/park/activate must be cheap (one click, undo
  // available via toast). The graveyard problem is real; making removal
  // expensive is what makes the vault rot.
  wrap.appendChild(buildIdeaActionBar(idea));

  const header = document.createElement('div');
  header.className = 'detail-header';
  const title = document.createElement('div');
  title.className = 'detail-title';
  title.textContent = idea.title || '(untitled)';
  header.appendChild(title);

  const metaRow = document.createElement('div');
  metaRow.className = 'detail-meta';

  const pillBox = document.createElement('span');
  pillBox.className = 'idea-detail-pills';
  if (idea.mode) pillBox.appendChild(makePill(idea.mode, `mode-${idea.mode}`));
  if (idea.status) pillBox.appendChild(makePill(idea.status, `status-${idea.status}`));
  metaRow.appendChild(pillBox);

  if (idea.source_gem_url) {
    const a = document.createElement('a');
    a.href = idea.source_gem_url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `source: ${idea.source_gem_title || 'gem'} ↗`;
    metaRow.appendChild(a);
  }

  if (idea.updated_at) {
    metaRow.appendChild(textSpan(`updated ${relativeTime(idea.updated_at)}`));
  }
  header.appendChild(metaRow);
  wrap.appendChild(header);

  if (idea.essence) {
    wrap.appendChild(section('ESSENCE', textBlock(idea.essence, 'summary-text')));
  }

  if (idea.tags && idea.tags.length) {
    const tagSection = document.createElement('div');
    tagSection.className = 'detail-section';
    const h = document.createElement('h2');
    h.textContent = 'TAGS';
    tagSection.appendChild(h);
    const tagList = document.createElement('div');
    tagList.className = 'idea-tags';
    for (const t of idea.tags) {
      tagList.appendChild(makePill(`${t.kind}: ${t.value}`, `tag-${t.kind}`));
    }
    tagSection.appendChild(tagList);
    wrap.appendChild(tagSection);
  }

  wrap.appendChild(section('NOTES',
    idea.body ? markdownBlock(idea.body) : textBlock('No notes yet.', 'empty-notes')
  ));

  detail.appendChild(wrap);
}

const IDEA_STATUSES = ['active', 'incubating', 'parked', 'killed'];
const IDEA_STATUS_VERB = {
  active: 'activate',
  incubating: 'incubate',
  parked: 'park',
  killed: 'kill',
};

function buildIdeaActionBar(idea) {
  const bar = document.createElement('div');
  bar.className = 'gem-actions idea-actions';

  const badge = document.createElement('span');
  badge.className = `gem-status-badge status-${idea.status || 'incubating'}`;
  badge.textContent = idea.status || 'incubating';
  if (idea.updated_at) {
    const when = document.createElement('small');
    when.style.opacity = '0.7';
    when.style.fontWeight = '400';
    when.style.marginLeft = '6px';
    when.textContent = relativeTime(idea.updated_at);
    badge.appendChild(when);
  }
  bar.appendChild(badge);

  const sp = document.createElement('span');
  sp.className = 'spacer';
  bar.appendChild(sp);

  for (const s of IDEA_STATUSES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `idea-status-btn status-${s}`;
    btn.textContent = IDEA_STATUS_VERB[s];
    if (idea.status === s) btn.classList.add('is-current');
    btn.addEventListener('click', () => changeIdeaStatus(idea.id, s, idea.status));
    bar.appendChild(btn);
  }
  return bar;
}

async function changeIdeaStatus(id, next, prev) {
  if (next === prev) return;
  try {
    await api(`/api/ideas/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next }),
    });
    if (state.currentIdea?.id === id) {
      state.currentIdea.status = next;
      state.currentIdea.updated_at = new Date().toISOString();
      renderIdeaDetail();
    }
    const cached = state.ideas.find((i) => i.id === id);
    if (cached) {
      cached.status = next;
      cached.updated_at = state.currentIdea?.updated_at || cached.updated_at;
    }
    renderIdeasMode({ preserveFocus: true });
    showToast(`Set to ${next}.`, prev ? () => changeIdeaStatus(id, prev, next) : null);
  } catch (e) {
    showToast(`Could not update: ${e.message}`);
  }
}

// ─── toast (ephemeral undo notice) ────────────────────
let toastTimer = null;
function showToast(message, undoFn = null, duration = 8000) {
  let host = document.getElementById('toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.className = 'toast-host';
    document.body.appendChild(host);
  }
  host.innerHTML = '';
  const t = document.createElement('div');
  t.className = 'toast';
  t.setAttribute('role', 'status');
  const msg = document.createElement('span');
  msg.className = 'toast-msg';
  msg.textContent = message;
  t.appendChild(msg);
  if (undoFn) {
    const u = document.createElement('button');
    u.type = 'button';
    u.className = 'toast-undo';
    u.textContent = 'undo';
    u.addEventListener('click', () => { undoFn(); hideToast(); });
    t.appendChild(u);
  }
  host.appendChild(t);
  requestAnimationFrame(() => t.classList.add('shown'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, duration);
}
function hideToast() {
  const host = document.getElementById('toast-host');
  if (!host) return;
  const t = host.querySelector('.toast');
  if (t) {
    t.classList.remove('shown');
    setTimeout(() => { host.innerHTML = ''; }, 200);
  }
}

function setMode(mode) {
  if (!MODES.includes(mode) || state.mode === mode) return;
  state.mode = mode;
  document.body.dataset.mode = mode;
  for (const m of MODES) {
    const btn = document.getElementById(`mode-${m}`);
    if (btn) btn.classList.toggle('active', m === mode);
  }
  if (mode === 'ideas') {
    loadIdeas();
  } else {
    // Restore the hunts view we were on. If currentRun is still loaded,
    // re-render its list; otherwise rely on initial loadRuns.
    $('#ideas-count').textContent = '';
    if (state.view === 'review') {
      loadReviewInbox({
        activeSourceKey: state.currentGem?.source_key || null,
      });
    } else if (state.view === 'findings' && state.currentRun) {
      renderGemList(state.currentRun.gems || [], { context: 'findings' });
    } else if (state.view === 'shortlist' || state.view === 'approved' || state.view === 'rejected') {
      loadBucket(state.view);
    }
    if (state.currentGem) renderDetail();
    else renderEmptyDetail();
  }
}

// ─── view switching ───────────────────────────────────

function setView(view) {
  if (!VIEWS.includes(view)) return;
  state.view = view;
  document.body.dataset.view = view;
  for (const v of VIEWS) {
    const btn = $(`#${v}-btn`);
    if (btn) btn.classList.toggle('active', v === view);
  }
  // The run picker is relevant for all three tabs — shortlist and
  // approved buckets are per-run, just like findings. Mode-aware CSS
  // hides the picker entirely when ideas mode is active, so no explicit
  // visibility toggle is needed here.
}

async function showFindings() {
  setView('findings');
  // The dropdown is the source of truth for which run is active. If the
  // user switched runs while on a bucket tab, currentRun is stale — reload.
  if (state.currentRunId && state.currentRun?.timestamp !== state.currentRunId) {
    await loadRun(state.currentRunId, { autoSynthesis: false });
    return;
  }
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
      (runUsage.cache_creation_tokens || 0) +
      (runUsage.reasoning_output_tokens || 0);
    const cachedTok =
      (runUsage.cache_read_tokens || 0) + (runUsage.cache_creation_tokens || 0);
    const reasoningNote =
      runUsage.reasoning_output_tokens ? ` · ${fmtTokens(runUsage.reasoning_output_tokens)} reasoning` : '';
    const cacheNote =
      cachedTok > 0 ? ` (${fmtTokens(cachedTok)} cached)` : '';
    lines.push({
      label: 'this run',
      values: [
        fmtCost(runUsage.total_cost_usd),
        runUsage.num_turns ? `${runUsage.num_turns} turns` : null,
        fmtDuration(runUsage.duration_ms),
        totalTok ? `${fmtTokens(totalTok)} tokens${cacheNote}${reasoningNote}` : null,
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
  const runTs = state.currentRunId;
  if (!runTs) {
    $('#gem-list').innerHTML = '<div class="empty">No run selected.</div>';
    return;
  }
  // In-progress / incomplete runs have no manifest, so nothing useful to show.
  const meta = state.runs.find((r) => r.timestamp === runTs);
  if (meta?.in_progress || meta?.incomplete) {
    $('#gem-list').innerHTML = `<div class="empty">${meta.in_progress ? 'Hunt still running — no gems to bucket yet.' : 'This run did not finish — no gems to bucket.'}</div>`;
    return;
  }
  try {
    const gems = await api(`/api/buckets/${bucket}?run=${encodeURIComponent(runTs)}`);
    state.bucketGems[bucket] = gems;
    const runLabel = `<small style="opacity:0.7">in run ${escapeHtml(runTs)}</small>`;
    const empty = {
      shortlist: `Nothing on the shortlist for this run yet. ${runLabel}<br><br>Open <strong>findings</strong>, click a gem, then ★ save.`,
      approved:  `Nothing approved for this run yet. ${runLabel}<br><br>Approve a gem from findings or the shortlist to land it here.`,
      rejected:  `Nothing rejected for this run yet. ${runLabel}<br><br>Use ✕ on a gem to mark it as already-considered.`,
    }[bucket];
    renderGemList(gems, { context: bucket, emptyMessage: empty });
  } catch (e) {
    $('#gem-list').innerHTML = `<div class="empty">Error: ${escapeHtml(e.message)}</div>`;
  }
}

// ─── new run modal + live progress ────────────────────

const modal = $('#new-run-modal');
const newRunBtn = $('#new-run-btn');

// ─── model picker (Step 2.2) ──────────────────────────
//
// Three role selects (orchestrator / scouts / synthesis) populated from
// /api/model-options at startup. Preset chips above the selects act as
// shortcuts — clicking one writes its model trio into the three selects.
// Backend choice filters the option lists (Claude IDs when backend=claude,
// Codex IDs when backend=codex); selecting an incompatible option re-snaps
// the picker to that backend's preset default. Last-used trio per backend
// persists in localStorage so the modal opens with the previous choice.
const MODEL_REGISTRY_KEY = 'repo-hunter:models:v1';
const modelPicker = {
  registry: null,                 // { options, roles, presets } from server
  loaded:   false,
  selects:  null,                 // { orchestrator, scouts, synthesis }
  // applyingPreset / applyingBackend guard re-entrant change handlers when
  // we update the selects programmatically (preset click, backend swap).
  _bulk: false,
};

async function loadModelRegistry() {
  if (modelPicker.loaded && modelPicker.registry) return modelPicker.registry;
  try {
    const data = await api('/api/model-options');
    modelPicker.registry = data;
    modelPicker.loaded = true;
    return data;
  } catch (e) {
    console.warn('model registry fetch failed:', e);
    return null;
  }
}

function loadPersistedPicker(backend) {
  try {
    const raw = localStorage.getItem(MODEL_REGISTRY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.[backend] || null;
  } catch {
    return null;
  }
}

function persistPicker(backend, trio) {
  try {
    const raw = localStorage.getItem(MODEL_REGISTRY_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed[backend] = trio;
    localStorage.setItem(MODEL_REGISTRY_KEY, JSON.stringify(parsed));
  } catch {}
}

function currentBackendInModal() {
  return modal.querySelector('input[name="backend"]:checked')?.value || 'codex';
}

function currentPresetInModal() {
  return modal.querySelector('input[name="preset"]:checked')?.value || 'balanced';
}

// Read the picker's current trio out of the three selects.
function readPickerTrio() {
  const o = $('#model-orchestrator')?.value || '';
  const s = $('#model-scouts')?.value || '';
  const y = $('#model-synthesis')?.value || '';
  return { orchestrator: o, scouts: s, synthesis: y };
}

// Repopulate one select with the options allowed for (backend, role).
// Highlights the currently-selected ID if it's still valid; otherwise
// snaps to the requested fallback (preset default).
function rebuildRoleSelect(role, backend, selectedId, fallbackId) {
  const reg = modelPicker.registry;
  if (!reg) return;
  const sel = modelPicker.selects?.[role];
  if (!sel) return;
  const allowed = reg.roles?.[backend]?.[role] || [];
  // If the currently picked ID is allowed for this backend keep it;
  // otherwise the fallback (preset default) wins.
  const useId = allowed.includes(selectedId) ? selectedId
              : allowed.includes(fallbackId) ? fallbackId
              : (allowed[0] || '');
  sel.innerHTML = '';
  for (const id of allowed) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = reg.options?.[id]?.label || id;
    if (id === useId) opt.selected = true;
    sel.appendChild(opt);
  }
}

// Repopulate all three selects for the active backend. `desiredTrio` is
// the trio we'd like to keep visible (last user pick / persisted pick);
// individual IDs that aren't allowed for this backend fall through to
// the preset's default for that role.
function applyBackendToPicker(backend, desiredTrio = null) {
  const reg = modelPicker.registry;
  if (!reg) return;
  const preset = currentPresetInModal();
  const presetDefaults = reg.presets?.[backend]?.[preset] || reg.presets?.[backend]?.balanced || {};
  const want = desiredTrio || readPickerTrio();
  modelPicker._bulk = true;
  rebuildRoleSelect('orchestrator', backend, want.orchestrator, presetDefaults.orchestrator);
  rebuildRoleSelect('scouts',       backend, want.scouts,       presetDefaults.scouts);
  rebuildRoleSelect('synthesis',    backend, want.synthesis,    presetDefaults.synthesis);
  modelPicker._bulk = false;
}

// Click on a preset chip — write the chip's model trio into the selects.
// The chips also drive budget defaults server-side via the `preset` field.
function applyPresetToPicker(preset) {
  const reg = modelPicker.registry;
  if (!reg) return;
  const backend = currentBackendInModal();
  const trio = reg.presets?.[backend]?.[preset];
  if (!trio) return;
  applyBackendToPicker(backend, trio);
}

async function initModelPicker() {
  modelPicker.selects = {
    orchestrator: $('#model-orchestrator'),
    scouts:       $('#model-scouts'),
    synthesis:    $('#model-synthesis'),
  };
  if (!modelPicker.selects.orchestrator) return;
  const reg = await loadModelRegistry();
  if (!reg) return;
  // Initial fill: persisted trio for the currently active backend wins;
  // otherwise the preset default for that backend.
  const backend = currentBackendInModal();
  const persisted = loadPersistedPicker(backend);
  applyBackendToPicker(backend, persisted);

  // Preset radio change → populate the selects with that preset's trio.
  for (const radio of modal.querySelectorAll('input[name="preset"]')) {
    radio.addEventListener('change', () => applyPresetToPicker(radio.value));
  }
  // Backend radio change → swap option lists; prefer the persisted trio
  // for the new backend if one exists.
  for (const radio of modal.querySelectorAll('input[name="backend"]')) {
    radio.addEventListener('change', () => {
      const newBackend = radio.value;
      const newPersisted = loadPersistedPicker(newBackend);
      applyBackendToPicker(newBackend, newPersisted);
    });
  }
  // Persist any manual change to the selects.
  for (const [role, sel] of Object.entries(modelPicker.selects)) {
    sel.addEventListener('change', () => {
      if (modelPicker._bulk) return;
      persistPicker(currentBackendInModal(), readPickerTrio());
    });
  }
}

// Live-progress panels — one per backend in flight. The wrapper itself
// is hidden when neither child is visible, so the page's main area
// keeps its full height at idle.
const runPanelsWrap = $('#run-panels');
const runPanelEls = (() => {
  const out = {};
  for (const el of document.querySelectorAll('#run-panels .run-panel')) {
    const backend = el.dataset.backend;
    out[backend] = {
      root:        el,
      log:         el.querySelector('.run-log'),
      logWrap:     el.querySelector('.run-log-wrap'),
      rejoin:      el.querySelector('.run-log-rejoin'),
      layerToggle: el.querySelector('.log-layer-toggle'),
      densityToggle: el.querySelector('.run-panel-density-toggle'),
      frameToggle: el.querySelector('.run-panel-frame-toggle'),
      find:        el.querySelector('.run-log-find'),
      findInput:   el.querySelector('.run-log-find-input'),
      findCount:   el.querySelector('.run-log-find-count'),
      findPrev:    el.querySelector('.run-log-find-prev'),
      findNext:    el.querySelector('.run-log-find-next'),
      findClear:   el.querySelector('.run-log-find-clear'),
      headline:    el.querySelector('.run-panel-headline'),
      meta:        el.querySelector('.run-panel-meta'),
      ribbon:      el.querySelector('.run-panel-ribbon'),
      statusRow:   el.querySelector('.run-panel-status'),
      statusText:  el.querySelector('.run-panel-status-text'),
      activity:    el.querySelector('.run-panel-activity'),
      phaseSummary: el.querySelector('.run-panel-phase-summary'),
      heartbeat:   el.querySelector('.run-panel-heartbeat'),
      vitals:      el.querySelector('.run-panel-vitals'),
      toggle:      el.querySelector('.run-panel-toggle'),
      pause:       el.querySelector('.run-panel-pause'),
      cancel:      el.querySelector('.run-panel-cancel'),
      resume:      el.querySelector('.run-panel-resume'),
      closer:      el.querySelector('.run-panel-closer'),
      // Session 3 — chip strip, error tray, copy buttons
      chipStrip:   el.querySelector('.run-panel-chips'),
      errorTray:   el.querySelector('.run-panel-errors'),
      recent:      el.querySelector('.run-panel-recent'),
      copyLog:     el.querySelector('.run-panel-copy-log'),
      copySum:     el.querySelector('.run-panel-copy-summary'),
      copyDiag:    el.querySelector('.run-panel-copy-diagnostic'),
      // Session 4 / Step 2.2 — scout roster, top-finds rail, scout-filter bar
      roster:        el.querySelector('.run-panel-roster'),
      rosterToggle:  el.querySelector('.run-panel-roster-toggle'),
      rosterCount:   el.querySelector('.run-panel-roster-count'),
      rosterGrid:    el.querySelector('.run-panel-roster-grid'),
      rail:          el.querySelector('.run-panel-rail'),
      railToggle:    el.querySelector('.run-panel-rail-toggle'),
      railCount:     el.querySelector('.run-panel-rail-count'),
      railGrid:      el.querySelector('.run-panel-rail-grid'),
      filterBar:     el.querySelector('.run-panel-filter'),
      filterName:    el.querySelector('.run-panel-filter-name'),
      filterClear:   el.querySelector('.run-panel-filter-clear'),
      // Session 4 / Step 2.3 — noteworthy-when-collapsed chip
      noteworthy:        el.querySelector('.run-panel-noteworthy'),
      noteworthyCountEl: el.querySelector('.run-panel-noteworthy-count'),
      // Session 4 / Step 3.3 — timeline scrubber + session pin
      scrubber:           el.querySelector('.run-panel-scrubber'),
      scrubberTrack:      el.querySelector('.scrubber-track'),
      scrubberPhaseTicks: el.querySelector('.scrubber-phase-ticks'),
      scrubberThumb:      el.querySelector('.scrubber-thumb'),
      scrubberPin:        el.querySelector('.scrubber-pin-marker'),
      scrubberTooltip:    el.querySelector('.scrubber-tooltip'),
      pinHere:            el.querySelector('.run-panel-pin-here'),
      pinBar:             el.querySelector('.run-panel-pin-bar'),
      pinBarTime:         el.querySelector('.run-panel-pin-bar-time'),
      pinBarToggle:       el.querySelector('.run-panel-pin-bar-toggle'),
      pinBarClear:        el.querySelector('.run-panel-pin-bar-clear'),
    };
  }
  return out;
})();

// ─── per-panel log-render state (Session 2) ───────────────
//
// Bookkeeping that lives between appendEvent calls: the 30s time-gutter
// stamp tracker, the in-flight auto-fold cluster, the in-flight prose
// paragraph (consecutive PROSE chunks join into one block), the in-flight
// transient-warning cluster, and the scroll-rejoin chip's "did the user
// scroll away" / "how many lines arrived since" counters. Reset on every
// showRunPanel — same lifecycle as the panel itself.
const logRenderState = {
  claude: emptyLogState(),
  codex:  emptyLogState(),
};
function emptyLogState() {
  return {
    lastStampedBucket: -1,    // 30s bucket index of the last row that printed a timestamp
    pendingCluster: null,     // { category, summaryRow, members[], firstTs, lastTs, clusterId, expanded }
    pendingProse: null,       // { row, paragraphEl, lastTs, lastIndex }
    pendingTransient: null,   // { summaryRow, members[], expanded, clusterId }
    nextClusterId: 0,
    scrolledAway: false,      // user scrolled up from the tail
    pendingNewLines: 0,       // count since they scrolled away — drives rejoin chip
    searchQuery: '',          // panel-bar find query for the currently visible layer
    searchMatches: [],        // visible .log-row elements matching searchQuery
    searchIndex: -1,          // active match within searchMatches
    scouts: new Map(),        // scout key → { summaryRow, labelEl, members[], candidateCount, ... }
    nextScoutGroupId: 0,
  };
}

// ─── per-backend live state ────────────────────────────
//
// `runPanelState` holds derived render state per backend. The server is
// authoritative for run-state truths (events, phase, scoutsInFlight,
// candidatesCount, lastEventAt) — the panel reflects them. We keep a
// shadow here so the heartbeat tick and the headline derivation can run
// without re-fetching. The values get refreshed on every SSE event and
// every poll of /api/runs/current.
const runPanelState = {
  claude: null,
  codex: null,
};
function emptyPanelState() {
  return {
    runId: null,
    config: null,
    startedAt: null,
    status: 'idle',          // idle | running | paused | completed | cancelled | errored
    mode: 'idle',            // idle | live | paused | historical
    phase: null,
    phaseHistory: [],        // [{phase, status, ts}]
    scoutsInFlight: 0,
    candidatesCount: 0,
    keptCount: 0,
    rejectedCount: 0,
    lastEventAt: 0,
    lastEvent: null,         // for headline derivation
    cost: null,
    completionPayload: null, // { code, signal, durationMs, status }
    closerDismissed: false,
    // Watermark of how many events from the server's per-run buffer this
    // panel has already accepted via handleStreamEvent. Used by reconcile to
    // decide whether the panel is genuinely behind the server (rebuild
    // warranted) vs. just visually denser due to clustering/folding
    // (no-op). DOM-row counts are unreliable here because rows fold,
    // group, and merge — the event count is authoritative.
    renderedEventCount: 0,
    // Session 3 — candidates buffered per panel for the chip strip
    // (feature 2) and copy-summary (feature 8). One entry per CANDIDATE
    // event, in arrival order. Each row is { repo, headline, confidence,
    // scout (friendly name), scoutId, sourceKey, rowEl } — rowEl points
    // to the .log-row for chip → log scroll deep-linking.
    candidates: [],
    // Per-scout tally — feeds copy-summary's per-scout breakdown.
    findsByScout: new Map(),
    // Errors raised but not yet dismissed from the pinned tray
    // (feature 4). Each entry is { id, ts, raw, title, explanation,
    // actions, cardEl }. Dismissed errors stay out for the rest of
    // the run (no re-surfacing of the same source string).
    errors: [],
    dismissedErrors: new Set(),
    recentEvents: [],       // meaningful event chips above the log, newest last
    // ─── Session 4 / Step 2.1 — captain's dials ──────────────────────────
    //
    // costSamples is a sliding window of recent `result` event cost values
    // used to compute "$/min" spend velocity. Each entry is { ts, cost }
    // where cost is the cumulative usd total at that sample, not the delta.
    // We trim entries older than 60s on every read so velocity reflects
    // the LAST minute, not the lifetime average.
    costSamples: [],
    // Budget snapshot from /api/runs/current (server's BudgetTracker.snapshot()).
    // Shape: { hard_cap_usd, scout_budget_usd, synth_budget_usd, total_spent_usd, ... }.
    // Drives the cap-progress vital bar. Falls back to a $10 floor when the
    // server hasn't reported one yet (e.g. early in the start handshake).
    budget: null,
    // Per-phase analytics — sourced from phaseHistory entries. We add
    // `started` rows to phaseHistory on PHASE start events so the ribbon
    // can compute elapsed for the *active* phase. perPhaseStats keeps the
    // small derived per-phase counts (events seen, errors raised) outside
    // phaseHistory itself.
    perPhaseStats: new Map(),
    // GitHub rate-limit signal (proactive — polled from the server, not
    // mined out of the log after exhaustion). { search: { remaining,
    // limit, reset }, fetchedAt }. null until the first poll lands.
    ghRateLimit: null,
    // ETA range from the runs table for this backend (currently grouped
    // by backend only; "depth" not yet stored in the runs schema, so it's
    // an undermatch — sample badge surfaces N so the user can read it
    // as confidence). { p25Ms, p75Ms, sampleN } | null.
    eta: null,
    // ─── Session 4 / Step 2.2 — above-the-log surfaces ───────────────
    //
    // scoutFilter is the groupId (matches row.dataset.scoutGroupId) of the
    // scout currently narrowing the log; null = unfiltered. The roster
    // owns toggle behaviour: click a tile to set, click the same tile (or
    // the filter bar's clear button) to unset.
    scoutFilter: null,
    scoutFilterLabel: null,
    rosterCollapsed: false,
    railCollapsed: false,
    // ─── Session 4 / Step 2.3 — during-run guardrails ────────────────
    //
    // Soft cost cap per run (mirror of server's runState.costCapUsd). The
    // panel reads this for the cap-progress vital and the closer card; null
    // means "no soft cap, use the hard cap fallback the BudgetTracker
    // exposes via st.budget.hard_cap_usd".
    costCapUsd: null,
    // Quiet detector bookkeeping. The heartbeat tick reads heartbeatState
    // (its previous tick value) to spot the quiet→silent transition, and
    // checks quietNoticeShown to avoid re-injecting the inline notice. The
    // quietNoticeRow ref lets us auto-clear the row the moment a candidate
    // arrives — silence has been resolved, the explainer is now stale.
    heartbeatState: 'idle',
    quietNoticeShown: false,
    quietNoticeRow: null,
    // Noteworthy-when-collapsed bookkeeping. The chip on the collapsed bar
    // bundles noteworthy events into a single count. seenCandidates /
    // seenErrors / lastStatus track what we've already accounted for so a
    // late re-render or reconcile doesn't double-count. The count zeroes
    // on every expand; the chip itself hides when count === 0.
    noteworthyCount: 0,
    noteworthySeenCandidates: 0,
    noteworthySeenErrors: 0,
    noteworthyLastStatus: null,
    // ─── Session 4 / Step 3.2 — closer learning artifact ─────────────
    //
    // Learning insights for the closer card on completed runs. The
    // payload comes from /api/runs/:id/closer-insights (cached per-run
    // server-side; fetched once per panel session). closerInsightsState
    // is 'idle' | 'loading' | 'loaded' | 'failed' — a re-render-driven
    // skeleton stays on screen while loading, and a failed fetch hides
    // the section rather than dead-ending the card.
    closerInsights: null,
    closerInsightsState: 'idle',
    // ─── Session 4 / Step 3.3 — log time-travel ──────────────────────
    //
    // Session pin: a single "since-this-point" mark per panel. The brief
    // locks the workflow as "I stepped away, what's new since?" — one
    // pin, not many. pinTs is the wall-clock ms; pinRowEl is the row
    // currently marked with the gutter glyph (kept so we can clear the
    // glyph when the pin moves or clears). pinFilterActive flips the
    // "since pin" toggle in the pin bar — when on, rows older than the
    // pin get .log-row-before-pin and CSS hides them.
    pinTs: null,
    pinRowEl: null,
    pinFilterActive: false,
    // Scrubber UI state. lastEventTsMs is the most-recent appended-event
    // wall-clock; the scrubber's right edge maps to this for a completed
    // run, or to Date.now() while running. scrubberArmed flips true the
    // first time elapsed crosses 60s so the track unhides; once armed,
    // it stays armed for the panel session — short hunts that briefly
    // crossed the threshold keep the track visible afterwards.
    lastEventTsMs: 0,
    scrubberArmed: false,
    // ─── Session 4 / Step 3.4 — confidence-recolor ───────────────────
    //
    // Map of `scoutKey → { landed, approved, rejected, shortlist,
    // untriaged, sample_n, rate }` from /api/scouts/approval-rates.
    // scoutKey is the candidate's query (preferred) or scout_id (legacy
    // fallback). Loaded lazily on the first candidate arrival and reused
    // for the panel session. scoutApprovalThreshold is the cold-start
    // floor (N = 5 per the Step 3.1 lock) — chips fall back to the
    // cold-start badge when sample_n < threshold.
    scoutApprovalRates: null,
    scoutApprovalThreshold: 5,
    scoutApprovalState: 'idle', // 'idle' | 'loading' | 'loaded' | 'failed'
  };
}

// Step 2.3 — server-supplied default for the soft cost cap. Loaded once
// on first modal open and reused; if the env var changes after the viewer
// boots, a tab refresh re-fetches it. null means "no default; leave input
// blank" — the brief leans toward MAX_BUDGET env as the source of truth.
let costCapDefaultUsd = null;
let costCapDefaultLoaded = false;
async function loadCostCapDefault() {
  if (costCapDefaultLoaded) return costCapDefaultUsd;
  try {
    const data = await api('/api/runs/defaults');
    if (data && Number.isFinite(Number(data.defaultCostCapUsd))) {
      costCapDefaultUsd = Number(data.defaultCostCapUsd);
    }
  } catch {
    // Silent — the input just stays blank, which means "no soft cap".
  }
  costCapDefaultLoaded = true;
  return costCapDefaultUsd;
}

function openModal() {
  if (typeof modal.showModal === 'function') {
    modal.showModal();
  } else {
    modal.setAttribute('open', '');
  }
  // Reset the cost-cap input on every open so it doesn't carry stale text
  // forward from a cancelled session, then pre-fill with the env default
  // (when set). Fire-and-forget — by the time the user fills the rest of
  // the form, the value is there.
  const capInput = document.getElementById('cost-cap');
  if (capInput) capInput.value = '';
  loadCostCapDefault().then(() => {
    const input = document.getElementById('cost-cap');
    if (input && !input.value && costCapDefaultUsd != null) {
      input.value = String(costCapDefaultUsd);
    }
  });
  // Hard reset the picker on every open so the slash-popover and its
  // "+ new" sub-form start fresh — covers the case where the modal was
  // dismissed via Esc or a form submit, paths that don't always run our
  // closeModal() helper (and where the dialog's native close event
  // doesn't reliably fire either).
  promptPicker.close();
  // Refresh prompt cache each open — picks up file edits skills made
  // while the app was idle (e.g. consultant added a few topics overnight).
  promptPicker.refresh();
  // Save-this-prompt defaults back to checked on every modal open. Each
  // hunt is its own decision; we don't carry an unchecked state forward.
  const saveCheck = $('#topic-save');
  if (saveCheck) saveCheck.checked = true;
  // Topic field starts empty on every open so the slash-popover doesn't
  // pop straight away from a stale "/foo" left behind by the previous
  // session — it's a fresh hunt, not a continuation.
  const topic = $('#topic');
  if (topic) topic.value = '';
  // Re-apply persisted picker state for the currently selected backend so
  // a user who edited the picker in a previous open sees that trio again.
  if (modelPicker.registry) {
    const b = currentBackendInModal();
    applyBackendToPicker(b, loadPersistedPicker(b));
  }
  // Step 3.5 — every open starts with the rehearsal section folded and
  // any stale hard-block on the start button released. The user runs a
  // fresh rehearsal per session; we never carry forward a verdict.
  if (typeof resetRehearsal === 'function') resetRehearsal();
  setTimeout(() => topic?.focus(), 50);
}
function closeModal() {
  promptPicker.close();
  clearNewRunNotice();
  if (typeof modal.close === 'function') modal.close();
  else modal.removeAttribute('open');
}

// New-run notice — shows the server's real rejection reason inline in
// the modal when /api/runs/new fails (no panel mounted to host the
// standard in-panel API notice).
function clearNewRunNotice() {
  const el = document.getElementById('new-run-notice');
  if (!el) return;
  el.innerHTML = '';
  el.hidden = true;
}
function showNewRunNotice(err, backend) {
  const el = document.getElementById('new-run-notice');
  if (!el) return;
  const title = `Could not start hunt${err?.status ? ` · ${err.status}` : ''}`;
  const what = err?.serverMessage || err?.message || 'The server rejected the request.';
  const hint = inferApiHint(err, 'Start');
  el.innerHTML = `
    <div class="modal-notice-title">${escapeHtml(title)}</div>
    <div class="modal-notice-body">${escapeHtml(what)}</div>
    ${hint ? `<div class="modal-notice-hint">${escapeHtml(hint)}</div>` : ''}
  `;
  el.hidden = false;
  // Long forms scroll the modal body — make sure the rejection notice
  // actually lands in view, not silently below the fold.
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  // Surface a console breadcrumb keyed to the backend so dev debugging has a
  // jump point even when the user just dismisses the modal afterward.
  console.warn(`[start ${backend}] rejected:`, err);
}

newRunBtn.addEventListener('click', openModal);
modal.querySelectorAll('.modal-close').forEach((el) =>
  el.addEventListener('click', closeModal)
);
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeModal();
});
// <dialog> fires a native `close` event whenever it closes — Esc, calls to
// dialog.close(), or form submission with method="dialog". Our closeModal()
// wrapper resets picker state, but those native paths bypass it. Hooking
// the native event here makes the slash-prompt picker (and especially its
// "+ new" sub-form) come up clean every time the modal reopens, instead of
// inheriting "isOpen=true / new-form-was-up" leftovers from last session.
modal.addEventListener('close', () => promptPicker.close());

// ─── slash-command picker for curated topic prompts ───
//
// UX:
//   - Type `/` at the start of the topic textarea → popover opens.
//   - Text after the `/` filters the saved prompts (case-insensitive
//     substring match against label + body).
//   - ↑/↓ navigate, Enter inserts the highlighted prompt (replacing the
//     `/<filter>` text), Esc closes without changing the textarea.
//   - "+ new" opens an inline form to save the typed prompt.
//   - Each row has a delete affordance on hover.
//
// Storage lives at state/topic-prompts.json — see README of that path.
// Skills can append to that file directly with `source: "skill"`.

const promptPicker = (() => {
  const $textarea = $('#topic');
  const $popover  = $('#prompt-popover');
  const $list     = $('#prompt-list');
  const $empty    = $('#prompt-empty');
  const $foot     = $popover.querySelector('.prompt-foot');
  const $addBtn   = $('#prompt-add');
  const $newForm  = $('#prompt-new-form');
  const $newText  = $('#prompt-new-text');
  const $newCancel = $('#prompt-new-cancel');
  const $field    = $textarea.closest('.field');

  let prompts = [];
  let visible = [];
  let activeIdx = 0;
  let isOpen = false;

  async function refresh() {
    try {
      const data = await api('/api/prompts');
      prompts = Array.isArray(data?.prompts) ? data.prompts : [];
    } catch {
      prompts = [];
    }
    if (isOpen) renderList();
  }

  function getFilter() {
    const v = $textarea.value;
    if (!v.startsWith('/')) return null;
    // Take everything from the first `/` until the first newline so
    // multiline pastes don't all become a filter query.
    const eol = v.indexOf('\n');
    return v.slice(1, eol === -1 ? v.length : eol);
  }

  function isSlashing() {
    return getFilter() !== null;
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    $popover.hidden = false;
    $field.classList.add('slashing');
    activeIdx = 0;
    hideNewForm();
    renderList();
  }

  function close() {
    // Idempotent — safe to call multiple times, and from contexts where
    // the picker may or may not have been open (e.g. modal reopen, where
    // we want a guaranteed-reset baseline). Each operation here is itself
    // idempotent, so re-running them on an already-closed picker is fine.
    isOpen = false;
    $popover.hidden = true;
    $field.classList.remove('slashing');
    hideNewForm();
  }

  function matches(prompt, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    return (
      prompt.label.toLowerCase().includes(needle) ||
      prompt.prompt.toLowerCase().includes(needle)
    );
  }

  function renderList() {
    const q = (getFilter() || '').trim();
    visible = prompts.filter((p) => matches(p, q));
    $list.innerHTML = '';
    if (!visible.length) {
      $empty.hidden = false;
      // Reword the empty hint depending on whether the store is empty
      // vs. just-no-matches-for-this-query.
      $empty.querySelector('.prompt-empty-line').textContent = prompts.length
        ? `No saved prompts match "${q}".`
        : 'No saved prompts yet.';
      return;
    }
    $empty.hidden = true;
    activeIdx = Math.min(activeIdx, visible.length - 1);
    visible.forEach((p, idx) => {
      const row = document.createElement('div');
      row.className = 'prompt-row' + (idx === activeIdx ? ' is-active' : '');
      row.dataset.id = p.id;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === activeIdx ? 'true' : 'false');

      const main = document.createElement('div');
      main.className = 'prompt-row-main';
      const label = document.createElement('span');
      label.className = 'prompt-row-label';
      label.textContent = p.label || '(untitled)';
      main.appendChild(label);
      // Only show the preview line if it's actually different from the label.
      const previewText = (p.prompt || '').replace(/\s+/g, ' ').trim();
      if (previewText && previewText !== p.label) {
        const preview = document.createElement('span');
        preview.className = 'prompt-row-preview';
        preview.textContent = previewText;
        main.appendChild(preview);
      }
      row.appendChild(main);

      const meta = document.createElement('span');
      meta.className = 'prompt-row-meta';
      if (p.source === 'skill') {
        const tag = document.createElement('span');
        tag.className = 'prompt-row-source source-skill';
        tag.textContent = 'skill';
        meta.appendChild(tag);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'prompt-row-delete';
      del.title = 'Delete prompt';
      del.setAttribute('aria-label', 'Delete prompt');
      del.textContent = '×';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deletePromptById(p.id);
      });
      meta.appendChild(del);
      row.appendChild(meta);

      row.addEventListener('mousemove', () => {
        if (idx !== activeIdx) {
          activeIdx = idx;
          updateActive();
        }
      });
      row.addEventListener('click', () => selectPrompt(p));

      $list.appendChild(row);
    });
  }

  function updateActive() {
    [...$list.querySelectorAll('.prompt-row')].forEach((row, idx) => {
      row.classList.toggle('is-active', idx === activeIdx);
      row.setAttribute('aria-selected', idx === activeIdx ? 'true' : 'false');
    });
    // Keep the active row visible when arrow-keying through a long list.
    const active = $list.querySelector('.prompt-row.is-active');
    active?.scrollIntoView({ block: 'nearest' });
  }

  function selectPrompt(p) {
    $textarea.value = p.prompt;
    // Move the cursor to the end so the user is positioned to edit.
    $textarea.selectionStart = $textarea.selectionEnd = p.prompt.length;
    $textarea.focus();
    close();
  }

  async function deletePromptById(id) {
    try {
      await api(`/api/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      prompts = prompts.filter((p) => p.id !== id);
      renderList();
    } catch (e) {
      alert(`Could not delete prompt: ${e.message}`);
    }
  }

  // ── new-prompt inline form ──────────────────────────

  function showNewForm() {
    $newForm.hidden = false;
    $list.style.display = 'none';
    $empty.hidden = true;
    $foot.hidden = true;
    // Pre-fill with whatever the user typed in the topic field, minus the
    // `/<filter>` prefix — that's usually what they wanted to save anyway.
    const v = $textarea.value;
    const eol = v.indexOf('\n');
    const prefilled = v.startsWith('/') && eol !== -1
      ? v.slice(eol + 1).trim()
      : v.startsWith('/') ? '' : v.trim();
    $newText.value = prefilled;
    setTimeout(() => $newText.focus(), 30);
  }
  function hideNewForm() {
    $newForm.hidden = true;
    $list.style.display = '';
    $foot.hidden = false;
  }

  $addBtn.addEventListener('click', showNewForm);
  $newCancel.addEventListener('click', hideNewForm);
  // Saved via the "save" button (the new-prompt panel is a <div>, not a
  // <form>, because nested forms aren't allowed).
  async function saveNewPrompt() {
    const text = $newText.value.trim();
    if (!text) return;
    try {
      const created = await api('/api/prompts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text, source: 'user' }),
      });
      prompts.unshift(created);
      hideNewForm();
      // Insert the just-saved prompt into the textarea — saving and
      // using are usually one motion.
      selectPrompt(created);
    } catch (err) {
      alert(`Could not save prompt: ${err.message}`);
    }
  }
  $('#prompt-new-save').addEventListener('click', saveNewPrompt);
  // Cmd/Ctrl+Enter inside the new-prompt textarea also saves, so the
  // user can stay on the keyboard.
  $newText.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      saveNewPrompt();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideNewForm();
      $textarea.focus();
    }
  });

  // ── textarea + keyboard wiring ──────────────────────

  $textarea.addEventListener('input', () => {
    if (isSlashing()) {
      open();
      renderList();
    } else {
      close();
    }
  });

  $textarea.addEventListener('keydown', (e) => {
    if (!isOpen) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (visible.length) {
        activeIdx = (activeIdx + 1) % visible.length;
        updateActive();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (visible.length) {
        activeIdx = (activeIdx - 1 + visible.length) % visible.length;
        updateActive();
      }
    } else if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      // Plain Enter inside the textarea would normally insert a newline.
      // While the popover is open, Enter selects the highlighted prompt.
      if (visible[activeIdx]) {
        e.preventDefault();
        selectPrompt(visible[activeIdx]);
      } else {
        // No matches → Enter opens the new-prompt form, so the user can
        // type-and-save without reaching for the mouse.
        e.preventDefault();
        showNewForm();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  // Closing the popover also when the textarea loses focus to a click
  // *outside* the popover. We don't want to close on focusing a row's
  // delete button, so check relatedTarget.
  $textarea.addEventListener('blur', (e) => {
    setTimeout(() => {
      if (!$popover.contains(document.activeElement)) close();
    }, 100);
  });

  // Submit guard — if the form is submitted while a slash is in the
  // textarea, the user almost certainly meant to pick a prompt rather
  // than send "/foo" as the topic. Auto-pick if there's a match.
  $('#new-run-form').addEventListener('submit', (e) => {
    if (isSlashing() && visible[activeIdx]) {
      e.preventDefault();
      selectPrompt(visible[activeIdx]);
    } else if (isSlashing()) {
      // No match — just clear the slash so the default-skill-hunt path
      // engages instead of submitting a literal "/whatever" topic.
      $textarea.value = '';
      close();
    }
  }, true); // capture phase: runs before the existing submit handler

  return { refresh, close };
})();

$('#new-run-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic   = $('#topic').value.trim();
  const backend = modal.querySelector('input[name="backend"]:checked')?.value || 'codex';
  const depth   = modal.querySelector('input[name="depth"]:checked')?.value;
  const preset  = modal.querySelector('input[name="preset"]:checked')?.value;
  const models  = readPickerTrio();
  const saveTopic = $('#topic-save')?.checked;
  // Step 2.3 — optional soft cost cap (auto-stop). Blank means "no soft
  // cap"; the server still enforces the preset's hard cap independently.
  const capRaw = $('#cost-cap')?.value?.trim();
  const costCapUsd = capRaw ? Number(capRaw) : null;
  const submit  = $('#new-run-submit');
  submit.disabled = true;
  submit.textContent = 'starting…';
  // Persist the user's trio for this backend so the next modal-open
  // remembers their last choice. The server is still the authority for
  // validation — invalid trios fall back to the preset default there.
  persistPicker(backend, models);
  // Fire-and-forget save-the-prompt before launching the hunt. Server
  // dedupes by exact body and bumps the existing entry to the top,
  // so the picker's order is "most recently used first" without any
  // explicit timestamp work on this side. Don't block the launch on
  // a save failure — the user's primary intent is "start the hunt."
  if (saveTopic && topic) {
    fetch('/api/prompts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: topic, source: 'user' }),
    }).catch((err) => console.warn('prompt auto-save failed:', err));
  }
  clearNewRunNotice();
  try {
    let data;
    try {
      data = await api('/api/runs/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, depth, preset, backend, models, costCapUsd }),
      });
    } catch (err) {
      // No panel exists yet to surface the error — render the message
      // inside the modal so the user can read the actual reason
      // ("topic is required", "another hunt is already running", etc.)
      // and fix the form without losing what they typed.
      showNewRunNotice(err, backend);
      return;
    }
    closeModal();
    showRunPanel(data.backend || backend, {
      config: data.config || { topic: topic || 'skills-hunt', depth, preset, backend, models },
      runId: data.runId || null,
      startedAt: data.startedAt || null,
      costCapUsd: data.costCapUsd ?? costCapUsd,
    });
    // Navigate the main page to the freshly-launched run so the user
    // lands on the right page immediately instead of staring at the
    // previous hunt's gems. The server adds the new run to /api/runs
    // with in_progress:true (viewer/server.mjs:132+), and loadRun()
    // detects that flag and renders the "Hunt in progress, watch the
    // panel" template — no gems yet, no synthesis yet, just the right
    // shell for the user to wait inside. hydrateHistoricalPanel:false
    // protects the live panel mount we just did above from being
    // overwritten by the historical-mode hydrate cascade.
    if (data.runId) {
      try {
        state.runs = await api('/api/runs');
        renderRunPicker(state.runs);
        await loadRun(data.runId, { autoSynthesis: false, hydrateHistoricalPanel: false });
      } catch (e) {
        // The SSE stream still works even if this navigation fails —
        // don't block the user; log so a regression surfaces in devtools.
        console.warn('post-start navigation failed:', e?.message || e);
      }
    }
  } finally {
    submit.disabled = false;
    submit.textContent = 'start hunt';
  }
});

// ─── Step 3.5 — pre-flight rehearsal ────────────────────────
//
// "Catch the bad call before spending money." Clicking the rehearse
// button POSTs the current form values to /api/runs/rehearse and
// renders the returned projection (phase ribbon shape, ETA/cost/scout
// vitals, risk badges) inline below the form fields. Form state is
// preserved so the user can amend and re-rehearse without losing
// inputs. Hard blocks (gh auth missing, orchestrator binary missing,
// backend busy) disable the "start hunt" button; soft warns leave it
// armed but visible. Re-armed every time the modal opens.
const rehearseBtn = document.getElementById('new-run-rehearse');
const rehearseSection = document.getElementById('rehearsal-section');
const rehearseBody = document.getElementById('rehearsal-body');
const rehearseLoading = document.getElementById('rehearsal-loading');
const rehearseError = document.getElementById('rehearsal-error');
const rehearseConfigEl = document.getElementById('rehearsal-config');
const rehearsePhasesEl = document.getElementById('rehearsal-phases');
const rehearseRisksEl = document.getElementById('rehearsal-risks');
const rehearseEtaEl   = document.getElementById('rehearsal-vital-eta');
const rehearseCostEl  = document.getElementById('rehearsal-vital-cost');
const rehearseScoutsEl = document.getElementById('rehearsal-vital-scouts');
const startHuntBtn = document.getElementById('new-run-submit');

function resetRehearsal() {
  if (!rehearseSection) return;
  rehearseSection.hidden = true;
  if (rehearseBody) rehearseBody.hidden = true;
  if (rehearseLoading) rehearseLoading.hidden = true;
  if (rehearseError) {
    rehearseError.hidden = true;
    rehearseError.textContent = '';
  }
  // Re-arm the start button — a stale block from a previous rehearsal
  // should never carry forward into a clean modal open.
  if (startHuntBtn) {
    startHuntBtn.disabled = false;
    startHuntBtn.removeAttribute('data-rehearsal-blocked');
    startHuntBtn.removeAttribute('title');
  }
}

// Friendly ms → "5 min" / "4–11 min" / "12s" formatting. Shows a single
// number when the percentile range is a degenerate single sample; a
// "low–high" range when there's a real spread.
function formatProjectionEtaRange(stats) {
  if (!stats || !stats.sample_n) return null;
  const toMin = (ms) => ms / 60_000;
  const round = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
  const lo = stats.p25_ms != null ? round(toMin(stats.p25_ms)) : null;
  const hi = stats.p75_ms != null ? round(toMin(stats.p75_ms)) : null;
  if (lo == null && hi == null) return null;
  if (lo == null) return `~${hi} min`;
  if (hi == null) return `~${lo} min`;
  if (lo === hi) return `~${lo} min`;
  return `${lo}–${hi} min`;
}

function formatCostRange(stats) {
  if (!stats || !stats.sample_n) return null;
  const round = (n) => Math.round(n * 100) / 100;
  const lo = stats.p25_usd != null ? round(stats.p25_usd) : null;
  const hi = stats.p75_usd != null ? round(stats.p75_usd) : null;
  if (lo == null && hi == null) return null;
  if (lo == null) return `~$${hi.toFixed(2)}`;
  if (hi == null) return `~$${lo.toFixed(2)}`;
  if (lo === hi) return `~$${lo.toFixed(2)}`;
  return `$${lo.toFixed(2)}–$${hi.toFixed(2)}`;
}

function renderRehearsalVital(el, valueText, subText) {
  if (!el) return;
  const value = el.querySelector('.rehearsal-vital-value');
  const sub   = el.querySelector('.rehearsal-vital-sub');
  if (value) value.textContent = valueText || '—';
  if (sub)   sub.textContent   = subText   || '';
}

function renderRehearsalPhases(phases) {
  if (!rehearsePhasesEl) return;
  rehearsePhasesEl.innerHTML = '';
  if (!Array.isArray(phases) || phases.length === 0) {
    rehearsePhasesEl.textContent = '—';
    return;
  }
  for (const p of phases) {
    const chip = document.createElement('span');
    chip.className = 'rehearsal-phase';
    chip.textContent = p.label || p.name || '?';
    rehearsePhasesEl.appendChild(chip);
  }
}

function renderRehearsalRisks(risks, canLaunch) {
  if (!rehearseRisksEl) return;
  rehearseRisksEl.innerHTML = '';
  if (!Array.isArray(risks) || risks.length === 0) {
    const ok = document.createElement('div');
    ok.className = 'rehearsal-risk rehearsal-risk-ok';
    ok.innerHTML = `
      <span class="rehearsal-risk-glyph" aria-hidden="true">✓</span>
      <div class="rehearsal-risk-body">
        <div class="rehearsal-risk-title">No flagged risks</div>
        <div class="rehearsal-risk-message">Pre-flight checks passed — safe to launch.</div>
      </div>`;
    rehearseRisksEl.appendChild(ok);
    return;
  }
  for (const risk of risks) {
    const row = document.createElement('div');
    row.className = 'rehearsal-risk';
    row.dataset.severity = risk.severity || 'warn';
    if (risk.id) row.dataset.riskId = risk.id;
    row.setAttribute('role', 'listitem');

    const glyph = document.createElement('span');
    glyph.className = 'rehearsal-risk-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = risk.severity === 'block' ? '✕' : '!';
    row.appendChild(glyph);

    const body = document.createElement('div');
    body.className = 'rehearsal-risk-body';

    const title = document.createElement('div');
    title.className = 'rehearsal-risk-title';
    title.textContent = risk.title || (risk.severity === 'block' ? 'Launch blocked' : 'Pre-flight warning');
    body.appendChild(title);

    if (risk.message) {
      const msg = document.createElement('div');
      msg.className = 'rehearsal-risk-message';
      msg.textContent = risk.message;
      body.appendChild(msg);
    }

    // Path-out — a shell command the user can run to clear the risk.
    // Even for hard blocks we render a copy affordance so the user can
    // dispatch to a terminal without retyping. (The rehearsal does NOT
    // execute the command — that's the user's job.)
    if (risk.pathOut?.command) {
      const path = document.createElement('div');
      path.className = 'rehearsal-risk-path';
      const label = document.createElement('span');
      label.className = 'rehearsal-risk-path-label';
      label.textContent = risk.pathOut.label || 'Try this:';
      const code = document.createElement('code');
      code.className = 'rehearsal-risk-path-code';
      code.textContent = risk.pathOut.command;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'ghost rehearsal-risk-copy';
      copy.title = 'Copy command';
      copy.textContent = 'copy';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(risk.pathOut.command);
          const original = copy.textContent;
          copy.textContent = 'copied';
          setTimeout(() => { copy.textContent = original; }, 1500);
        } catch {}
      });
      path.appendChild(label);
      path.appendChild(code);
      path.appendChild(copy);
      body.appendChild(path);
    }

    row.appendChild(body);
    rehearseRisksEl.appendChild(row);
  }

  // Hard-block disables the start button. A subsequent rehearsal that
  // comes back clean must re-enable it — resetRehearsal() handles that
  // at modal-open time; here we just enforce the current verdict.
  if (startHuntBtn) {
    if (canLaunch === false) {
      startHuntBtn.disabled = true;
      startHuntBtn.dataset.rehearsalBlocked = 'true';
      startHuntBtn.title = 'Pre-flight checks blocked this launch — resolve the issues above.';
    } else {
      startHuntBtn.disabled = false;
      delete startHuntBtn.dataset.rehearsalBlocked;
      startHuntBtn.removeAttribute('title');
    }
  }
}

function describeRehearsedConfig(cfg) {
  if (!cfg) return '';
  const parts = [];
  parts.push(cfg.backend || 'unknown');
  if (cfg.preset) parts.push(cfg.preset);
  if (cfg.depth) parts.push(`${cfg.depth} depth`);
  return parts.join(' · ');
}

async function runRehearsal() {
  if (!rehearseSection || !rehearseBtn) return;
  const topic   = $('#topic').value.trim();
  const backend = modal.querySelector('input[name="backend"]:checked')?.value || 'codex';
  const depth   = modal.querySelector('input[name="depth"]:checked')?.value;
  const preset  = modal.querySelector('input[name="preset"]:checked')?.value;
  const models  = readPickerTrio();
  const capRaw  = $('#cost-cap')?.value?.trim();
  const costCapUsd = capRaw ? Number(capRaw) : null;

  rehearseSection.hidden = false;
  if (rehearseBody) rehearseBody.hidden = true;
  if (rehearseError) { rehearseError.hidden = true; rehearseError.textContent = ''; }
  if (rehearseLoading) rehearseLoading.hidden = false;
  rehearseBtn.disabled = true;
  const originalLabel = rehearseBtn.textContent;
  rehearseBtn.textContent = 'projecting…';

  try {
    const data = await api('/api/runs/rehearse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, depth, preset, backend, models, costCapUsd }),
    });
    if (rehearseConfigEl) {
      rehearseConfigEl.textContent = describeRehearsedConfig(data.config);
    }
    renderRehearsalPhases(data.phases);
    const etaText  = formatProjectionEtaRange(data.projections?.eta);
    const costText = formatCostRange(data.projections?.cost);
    renderRehearsalVital(
      rehearseEtaEl,
      etaText || 'no history',
      data.projections?.eta?.sample_n
        ? `${data.projections.eta.sample_n} prior ${data.config.backend} run${data.projections.eta.sample_n === 1 ? '' : 's'}`
        : 'no prior runs to compare',
    );
    renderRehearsalVital(
      rehearseCostEl,
      costText || 'no history',
      data.projections?.cost?.sample_n
        ? `median $${(data.projections.cost.median_usd || 0).toFixed(2)} · ${data.projections.cost.sample_n} prior`
        : 'no prior runs to compare',
    );
    const sc = data.projections?.scoutCount;
    renderRehearsalVital(
      rehearseScoutsEl,
      sc ? `${sc.low}–${sc.high}` : '—',
      `projected for ${data.config.depth} depth`,
    );
    renderRehearsalRisks(data.risks, data.canLaunch);
    if (rehearseBody) rehearseBody.hidden = false;
  } catch (err) {
    if (rehearseError) {
      const what = err?.serverMessage || err?.message || 'Rehearsal failed.';
      rehearseError.textContent = `Could not run rehearsal: ${what}`;
      rehearseError.hidden = false;
    }
  } finally {
    if (rehearseLoading) rehearseLoading.hidden = true;
    rehearseBtn.disabled = false;
    rehearseBtn.textContent = originalLabel;
  }
}

if (rehearseBtn) {
  rehearseBtn.addEventListener('click', runRehearsal);
}

// Any form change invalidates the rehearsal verdict — the user must
// click "rehearse" again to refresh. Otherwise a hard block from a
// stale projection would lock the start button indefinitely after the
// user has already amended the underlying field. Listens on the form
// so radios, selects, textarea, and the cost-cap input all funnel
// through a single reset.
const newRunForm = $('#new-run-form');
if (newRunForm) {
  const invalidate = () => {
    if (rehearseSection && !rehearseSection.hidden) resetRehearsal();
  };
  newRunForm.addEventListener('input', invalidate);
  newRunForm.addEventListener('change', invalidate);
}

// Layer + chip helpers — hoisted ABOVE the per-panel init loop so the
// loop's synchronous calls into setLogLayer / readSavedLogLayer don't
// land in TDZ for the consts below.
const LOG_LAYER_KEY_PREFIX = 'repo-hunter:log-layer:';
const VALID_LAYERS = new Set(['focus', 'balance', 'full']);
function readSavedLogLayer(backend, fallback = 'balance') {
  const defaultLayer = VALID_LAYERS.has(fallback) ? fallback : 'balance';
  try {
    const v = localStorage.getItem(LOG_LAYER_KEY_PREFIX + backend);
    return VALID_LAYERS.has(v) ? v : defaultLayer;
  } catch {
    return defaultLayer;
  }
}
function setLogLayer(backend, layer, opts = {}) {
  if (!VALID_LAYERS.has(layer)) layer = 'balance';
  const els = runPanelEls[backend];
  if (!els) return;
  if (els.log) els.log.dataset.layer = layer;
  if (els.layerToggle) {
    for (const btn of els.layerToggle.querySelectorAll('.log-layer-btn')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.layer === layer));
    }
  }
  if (!opts.skipPersist) {
    try { localStorage.setItem(LOG_LAYER_KEY_PREFIX + backend, layer); } catch {}
  }
  applyLogSearch(backend, { preserveIndex: true, scroll: false });
}

// ─── Step 2.1 — typographic density toggle ───────────────────
//
// Separate from setLogLayer. Two states only: comfortable (12px/1.5,
// today's default) and compact (10px/1.3). The toggle drives a
// data-density attribute on .run-log; CSS at viewer/style.css does the
// actual typography swap so this stays a class flip, not a re-render.
//
// Per-backend localStorage so a user who likes compact for the noisier
// Codex stream and comfortable for Claude can keep both.
const LOG_DENSITY_KEY_PREFIX = 'repo-hunter:log-density:';
const VALID_DENSITIES = new Set(['comfortable', 'compact']);
function readSavedLogDensity(backend, fallback = 'comfortable') {
  const def = VALID_DENSITIES.has(fallback) ? fallback : 'comfortable';
  try {
    const v = localStorage.getItem(LOG_DENSITY_KEY_PREFIX + backend);
    return VALID_DENSITIES.has(v) ? v : def;
  } catch {
    return def;
  }
}
function setLogDensity(backend, density, opts = {}) {
  if (!VALID_DENSITIES.has(density)) density = 'comfortable';
  const els = runPanelEls[backend];
  if (!els) return;
  if (els.log) els.log.dataset.density = density;
  if (els.densityToggle) {
    for (const btn of els.densityToggle.querySelectorAll('.run-panel-density-btn')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.density === density));
    }
  }
  if (!opts.skipPersist) {
    try { localStorage.setItem(LOG_DENSITY_KEY_PREFIX + backend, density); } catch {}
  }
}

// ─── Frame toggle ("log only" mode) ───────────────────────────────────
//
// Binary: 'default' shows every layer (ribbon, scrubber, status, roster,
// rail, chips, recent, filter, pin-bar); 'minimal' hides all of them
// via a CSS rule on [data-frame="minimal"], leaving only the top bar
// and the log. The error tray and closer card stay visible — they're
// signal, not chrome. Per-backend localStorage so the choice survives
// reloads independently for each backend.
const LOG_FRAME_KEY_PREFIX = 'repo-hunter:log-frame:';
const VALID_FRAMES = new Set(['default', 'minimal']);
function readSavedLogFrame(backend, fallback = 'default') {
  const def = VALID_FRAMES.has(fallback) ? fallback : 'default';
  try {
    const v = localStorage.getItem(LOG_FRAME_KEY_PREFIX + backend);
    return VALID_FRAMES.has(v) ? v : def;
  } catch {
    return def;
  }
}
function setLogFrame(backend, frame, opts = {}) {
  if (!VALID_FRAMES.has(frame)) frame = 'default';
  const els = runPanelEls[backend];
  if (!els) return;
  if (frame === 'minimal') els.root.dataset.frame = 'minimal';
  else delete els.root.dataset.frame;
  if (els.frameToggle) {
    els.frameToggle.setAttribute('aria-pressed', String(frame === 'minimal'));
  }
  if (!opts.skipPersist) {
    try { localStorage.setItem(LOG_FRAME_KEY_PREFIX + backend, frame); } catch {}
  }
}
// Update the rejoin chip's visibility and label. Hidden when at the
// bottom; visible (with the count) when scrolled away.
function updateRejoinChip(backend) {
  const els = runPanelEls[backend];
  if (!els || !els.rejoin) return;
  const lst = logRenderState[backend];
  const visible = lst.scrolledAway && lst.pendingNewLines > 0;
  if (visible) {
    els.rejoin.hidden = false;
    const count = els.rejoin.querySelector('.rejoin-count');
    const label = els.rejoin.querySelector('.rejoin-label');
    if (count) count.textContent = String(lst.pendingNewLines);
    if (label) label.textContent = lst.pendingNewLines === 1 ? 'new line' : 'new lines';
  } else {
    els.rejoin.hidden = true;
  }
}

// Panel-bar find works against the rows visible in the current density
// (Focus / Balance / Full). That keeps the control honest: searching
// Focus finds the narrative spine, switching to Full searches the rawer
// instrument trail.
function normalizeLogSearchQuery(query) {
  return String(query || '').trim().toLowerCase();
}

function logRowSearchText(row) {
  const content = row?.querySelector?.('.log-content');
  return (content?.textContent || row?.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isLogRowVisibleForSearch(row) {
  if (!row) return false;
  return getComputedStyle(row).display !== 'none';
}

function clearLogSearchDecorations(log) {
  if (!log) return;
  for (const row of log.querySelectorAll('.log-row.log-search-hit, .log-row.log-search-current')) {
    row.classList.remove('log-search-hit', 'log-search-current');
  }
}

function syncLogSearchControls(backend) {
  const els = runPanelEls[backend];
  const lst = logRenderState[backend];
  if (!els || !lst) return;
  const query = lst.searchQuery || '';
  const matches = lst.searchMatches || [];
  const hasQuery = normalizeLogSearchQuery(query).length > 0;
  if (els.findInput && els.findInput.value !== query) els.findInput.value = query;
  if (els.findCount) {
    els.findCount.textContent = hasQuery
      ? (matches.length ? `${lst.searchIndex + 1}/${matches.length}` : '0')
      : '';
  }
  if (els.find) {
    els.find.dataset.state = !hasQuery ? 'idle' : matches.length ? 'match' : 'empty';
  }
  if (els.findPrev)  els.findPrev.disabled = !hasQuery || matches.length === 0;
  if (els.findNext)  els.findNext.disabled = !hasQuery || matches.length === 0;
  if (els.findClear) els.findClear.disabled = !hasQuery;
}

function activateLogSearchMatch(backend, index, opts = {}) {
  const els = runPanelEls[backend];
  const lst = logRenderState[backend];
  if (!els || !lst) return;
  const matches = lst.searchMatches || [];
  for (const row of matches) row.classList.remove('log-search-current');
  if (!matches.length) {
    lst.searchIndex = -1;
    syncLogSearchControls(backend);
    return;
  }
  lst.searchIndex = Math.max(0, Math.min(index, matches.length - 1));
  const current = matches[lst.searchIndex];
  current.classList.add('log-search-current');
  if (opts.scroll) current.scrollIntoView({ block: 'center', behavior: 'smooth' });
  syncLogSearchControls(backend);
}

function applyLogSearch(backend, opts = {}) {
  const els = runPanelEls[backend];
  const lst = logRenderState[backend];
  if (!els || !els.log || !lst) return;
  const needle = normalizeLogSearchQuery(lst.searchQuery);
  const previousCurrent = lst.searchMatches?.[lst.searchIndex] || null;
  clearLogSearchDecorations(els.log);

  if (!needle) {
    lst.searchMatches = [];
    lst.searchIndex = -1;
    syncLogSearchControls(backend);
    return;
  }

  const matches = [...els.log.querySelectorAll('.log-row')]
    .filter((row) => isLogRowVisibleForSearch(row) && logRowSearchText(row).includes(needle));

  lst.searchMatches = matches;
  for (const row of matches) row.classList.add('log-search-hit');

  if (!matches.length) {
    lst.searchIndex = -1;
    syncLogSearchControls(backend);
    return;
  }

  let nextIndex = 0;
  if (opts.preserveIndex && previousCurrent) {
    const preserved = matches.indexOf(previousCurrent);
    nextIndex = preserved >= 0 ? preserved : Math.min(Math.max(lst.searchIndex, 0), matches.length - 1);
  }
  activateLogSearchMatch(backend, nextIndex, { scroll: opts.scroll });
}

function setLogSearch(backend, query, opts = {}) {
  const lst = logRenderState[backend];
  if (!lst) return;
  lst.searchQuery = String(query || '');
  applyLogSearch(backend, { scroll: opts.scroll !== false });
}

function stepLogSearch(backend, delta) {
  const lst = logRenderState[backend];
  if (!lst || !normalizeLogSearchQuery(lst.searchQuery)) return;
  if (!lst.searchMatches?.length) applyLogSearch(backend, { scroll: false });
  const matches = lst.searchMatches || [];
  if (!matches.length) return;
  const next = (lst.searchIndex + delta + matches.length) % matches.length;
  activateLogSearchMatch(backend, next, { scroll: true });
}

function resetLogSearch(backend) {
  const els = runPanelEls[backend];
  const lst = logRenderState[backend];
  if (!els || !lst) return;
  lst.searchQuery = '';
  lst.searchMatches = [];
  lst.searchIndex = -1;
  clearLogSearchDecorations(els.log);
  syncLogSearchControls(backend);
}

function refreshLogSearchAfterMutation(backend) {
  const lst = logRenderState[backend];
  if (lst && normalizeLogSearchQuery(lst.searchQuery)) {
    applyLogSearch(backend, { preserveIndex: true, scroll: false });
  }
}

const RECENT_EVENT_LIMIT = 5;
const PHASE_SUMMARY_COPY = {
  setup:          { now: 'Setting up the hunt.', next: 'Wave 1 scouts.' },
  wave1:          { now: 'Wave 1 scouts are searching broadly.', next: 'Wave 2 refined queries.' },
  wave2_refined:  { now: 'Wave 2 refined queries are running.', next: 'Wave 2 walkers.' },
  wave2_walkers:  { now: 'Wave 2 walkers are exploring repos.', next: 'Evaluate candidates.' },
  wave3:          { now: 'Wave 3 deep walkers are checking promising leads.', next: 'Evaluate candidates.' },
  final_eval:     { now: 'Evaluating candidates.', next: 'Synthesize patterns.' },
  synthesis:      { now: 'Writing the synthesis.', next: null },
};

function phaseOrderForState(st) {
  if (st?.config?.depth === 'quick') return ['setup', 'wave1', 'final_eval'];
  if (st?.config?.depth === 'deep') return PHASE_ORDER;
  return PHASE_ORDER.filter((p) => p !== 'wave3');
}

function phaseSummaryFor(st) {
  if (!st || !st.runId) return '';
  if (st.status === 'completed') return 'Done: Hunt complete.';
  if (st.status === 'cancelled') return 'Stopped: Hunt stopped.';
  if (st.status === 'errored') return 'Stopped: Hunt errored.';
  if (st.status === 'cap-stopped') return 'Auto-stopped: cost cap reached.';
  if (st.status === 'paused') return 'Paused: Resume when ready.';
  const phase = st.phase;
  const copy = PHASE_SUMMARY_COPY[phase];
  if (!copy) return 'Now: Hunt running.';
  const order = phaseOrderForState(st);
  const idx = order.indexOf(phase);
  const nextPhase = idx >= 0 ? order[idx + 1] : null;
  const next = copy.next || (nextPhase ? `${prettyPhaseName(nextPhase)}.` : null);
  return next ? `Now: ${copy.now} Next: ${next}` : `Now: ${copy.now}`;
}

function renderPhaseSummary(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els?.phaseSummary || !st) return;
  const text = phaseSummaryFor(st);
  els.phaseSummary.textContent = text;
  els.phaseSummary.hidden = !text;
}

function lastEventTimeMs(st) {
  const n = Number(st?.lastEventAt);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(st?.lastEventAt || '');
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function formatActivityAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m < 60) return `${m}m${sec ? ` ${sec}s` : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function activityTextFor(st) {
  if (!st || st.mode !== 'live' || st.status !== 'running') return '';
  const silentMs = Date.now() - lastEventTimeMs(st);
  const age = formatActivityAge(silentMs);
  if (silentMs < 30_000) return `Last update ${age} ago`;
  if (silentMs < 120_000) return `Quiet for ${age}`;
  return `No activity for ${age} - still running`;
}

function scoutLabelForEvent(ev) {
  const p = ev?.payload || {};
  return p.agent_name || p.scout_id || p.agent_label || shortScoutId(null, p.agent_id) || 'scout';
}

function shortRecentText(text, maxLen = 64) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1).trim() + '…';
}

function recentEventFor(ev, rowEl) {
  if (!ev || !ev.type) return null;
  const p = ev.payload || {};
  const base = {
    ts: eventTimestampMs(ev),
    rowEl,
    state: classifyEventState(ev),
  };
  switch (ev.type) {
    case 'phase':
      if (!p.phase) return null;
      return {
        ...base,
        state: p.status === 'done' ? 'signal' : 'ink',
        label: `${p.status === 'done' ? 'Finished' : 'Now'}: ${prettyPhaseName(p.phase)}`,
      };
    case 'agent_spawn':
      if (p.ready === false) return null;
      return { ...base, label: `Scout sent: ${scoutLabelForEvent(ev)}` };
    case 'agent_return': {
      const outcome = p.outcome === 'timeout' ? 'timed out' : p.outcome === 'empty' ? 'returned empty' : 'returned';
      return { ...base, label: `Scout ${outcome}: ${scoutLabelForEvent(ev)}` };
    }
    case 'candidate':
      return { ...base, state: 'signal', label: `Finding: ${p.repo || 'candidate'}` };
    case 'notice': {
      const text = shortRecentText(p.text || 'Notice');
      const severity = p.severity || '';
      if (severity === 'transient') return null;
      if (severity === 'error') return { ...base, state: 'alarm', label: `Error: ${text}` };
      if (severity === 'warn' || /warn/i.test(text)) return { ...base, state: 'ink', label: `Warning: ${text}` };
      if (/paused/i.test(text)) return { ...base, state: 'ink', label: 'Paused' };
      if (/resumed/i.test(text)) return { ...base, state: 'ink', label: 'Resumed' };
      if (/cancel/i.test(text)) return { ...base, state: 'alarm', label: 'Stop requested' };
      return { ...base, label: text };
    }
    case 'error':
      return { ...base, state: 'alarm', label: `Error: ${shortRecentText(p.text || 'Something went wrong')}` };
    case 'result':
      return { ...base, state: 'signal', label: `Result: ${shortRecentText(p.text || 'written')}` };
    case 'exit':
      return { ...base, state: p.code === 0 ? 'signal' : 'alarm', label: p.code === 0 ? 'Process exited cleanly' : `Process exited with code ${p.code ?? '?'}` };
    default:
      return null;
  }
}

function recordRecentEvent(backend, ev, rowEl) {
  const st = runPanelState[backend];
  if (!st) return;
  const item = recentEventFor(ev, rowEl);
  if (!item) return;
  st.recentEvents.push({ id: `${item.ts}-${st.recentEvents.length}`, ...item });
  if (st.recentEvents.length > 30) st.recentEvents = st.recentEvents.slice(-30);
  renderRecentEvents(backend);
}

function recordRecentNote(backend, label, opts = {}) {
  const st = runPanelState[backend];
  if (!st) return;
  const ts = opts.ts ? eventTimestampMs({ ts: opts.ts }) : Date.now();
  st.recentEvents.push({
    id: `${ts}-${st.recentEvents.length}`,
    ts,
    label,
    state: opts.state || 'ink',
    rowEl: opts.rowEl || null,
  });
  if (st.recentEvents.length > 30) st.recentEvents = st.recentEvents.slice(-30);
  renderRecentEvents(backend);
}

function renderRecentEvents(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els?.recent || !st) return;
  const items = (st.recentEvents || []).slice(-RECENT_EVENT_LIMIT);
  els.recent.innerHTML = '';
  if (!items.length) {
    els.recent.hidden = true;
    return;
  }
  els.recent.hidden = false;
  for (const item of items) {
    const node = document.createElement(item.rowEl ? 'button' : 'span');
    node.className = 'recent-event';
    node.dataset.state = item.state || 'ink';
    node.setAttribute('role', 'listitem');
    const time = document.createElement('span');
    time.className = 'recent-event-time';
    time.textContent = formatStampHHMM(item.ts);
    node.appendChild(time);
    const label = document.createElement('span');
    label.className = 'recent-event-label';
    label.textContent = item.label;
    node.appendChild(label);
    if (item.rowEl) {
      node.type = 'button';
      node.title = 'Jump to this log line';
      node.addEventListener('click', () => scrollLogToRow(backend, item.rowEl));
    }
    els.recent.appendChild(node);
  }
}

// Per-panel cancel + collapse/expand. Each backend's panel has its own
// stop and collapse controls; the cancel call is scoped via ?backend=…
// so a Codex stop never reaches a Claude hunt and vice versa.
for (const [backend, els] of Object.entries(runPanelEls)) {
  // Wire control buttons. Pause and Stop both visible while running; the
  // resume button toggles in via state. Stop now opens an inline confirm
  // that names what would be lost (feature 10) — no more bare confirm().
  els.cancel.addEventListener('click', () => openStopConfirm(backend));
  els.pause.addEventListener('click', async () => {
    els.pause.disabled = true;
    try {
      const r = await callRunApi(backend, {
        label: 'Pause',
        method: 'POST',
        path: `/api/runs/current/pause?backend=${encodeURIComponent(backend)}`,
      });
      // Re-enable on failure so the user can try again. On success, the
      // SSE done/paused event will re-render the bar with the resume
      // button visible instead.
      if (!r.ok) els.pause.disabled = false;
    } catch (e) {
      els.pause.disabled = false;
      console.error('pause failed:', e);
    }
  });
  els.resume.addEventListener('click', async () => {
    const st = runPanelState[backend];
    if (!st?.runId) return;
    els.resume.disabled = true;
    try {
      // Successful resume becomes a brand new run via SSE 'start' event.
      await callRunApi(backend, {
        label: 'Resume',
        method: 'POST',
        path: `/api/runs/${encodeURIComponent(st.runId)}/resume?backend=${encodeURIComponent(backend)}`,
      });
    } finally {
      els.resume.disabled = false;
    }
  });
  els.toggle.addEventListener('click', () => {
    const isCollapsed = els.root.classList.toggle('collapsed');
    els.toggle.textContent = isCollapsed ? 'expand' : 'collapse';
    // Step 2.3 — expand zeroes the noteworthy chip (the user has seen the
    // panel again, so any "N new" debt clears). The chip element re-hides
    // via renderNoteworthyChip's count check.
    if (!isCollapsed) {
      const st = runPanelState[backend];
      if (st) {
        st.noteworthyCount = 0;
        renderNoteworthyChip(backend);
      }
    }
    // Re-evaluate the inter-panel split handle and wrapper height: a
    // collapsed-collapsed pair shrinks the wrapper to fit, exposing the
    // page underneath; a single expanded panel restores the saved height.
    if (typeof syncSplitHandle === 'function') syncSplitHandle();
    if (typeof syncRunPanelsHeight === 'function') syncRunPanelsHeight();
  });
  // Mirror the toggle on the CLAUDE/CODEX chip — clicking the model
  // label is a far bigger affordance than landing on the small text
  // button at the right end of the bar. Dispatching the click through
  // the existing toggle handler keeps state-sync in one path.
  els.root.querySelector('.run-panel-backend')?.addEventListener('click', () => {
    els.toggle.click();
  });

  // Step 2.3 — noteworthy chip click: expand the panel and reset the count.
  // Cheap event-listener attach (not delegation) since the chip is a stable
  // child of the bar from page load.
  els.noteworthy?.addEventListener('click', () => {
    const st = runPanelState[backend];
    if (st) st.noteworthyCount = 0;
    els.root.classList.remove('collapsed');
    els.toggle.textContent = 'collapse';
    renderNoteworthyChip(backend);
    if (typeof syncSplitHandle === 'function') syncSplitHandle();
    if (typeof syncRunPanelsHeight === 'function') syncRunPanelsHeight();
  });

  // Step 2.3 — cap-vital click: open an inline prompt to edit the soft cap
  // mid-run. Delegated because vitals are re-rendered via innerHTML on
  // every heartbeat tick, so anything attached to the cap span itself
  // would get blown away. We listen on the stable parent and key off
  // data-clickable.
  els.vitals?.addEventListener('click', (e) => {
    const capEl = e.target.closest('.vital.cap[data-clickable="true"]');
    if (!capEl) return;
    openCostCapEditor(backend);
  });
  els.vitals?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const capEl = e.target.closest('.vital.cap[data-clickable="true"]');
    if (!capEl) return;
    e.preventDefault();
    openCostCapEditor(backend);
  });

  // ── copy buttons (Session 3 features 7 + 8) ──
  // Fire-and-forget. Each handler grabs current state (events buffer or
  // run.log on disk) and pushes formatted text to the clipboard, then
  // flashes the button label briefly. No modal, no preview.
  if (els.copyLog) {
    els.copyLog.addEventListener('click', () => copyFullLog(backend));
  }
  if (els.copySum) {
    els.copySum.addEventListener('click', () => copySummary(backend));
  }
  if (els.copyDiag) {
    els.copyDiag.addEventListener('click', () => copyDiagnostic(backend));
  }

  // ── log find ──
  // Search only the rows visible in the active density. Enter/Shift+Enter
  // walk matches so a long historical run can be skimmed without losing
  // the surrounding story.
  if (els.findInput) {
    els.findInput.addEventListener('input', () => setLogSearch(backend, els.findInput.value));
    els.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        stepLogSearch(backend, e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setLogSearch(backend, '', { scroll: false });
      }
    });
  }
  els.findPrev?.addEventListener('click', () => stepLogSearch(backend, -1));
  els.findNext?.addEventListener('click', () => stepLogSearch(backend, 1));
  els.findClear?.addEventListener('click', () => {
    setLogSearch(backend, '', { scroll: false });
    els.findInput?.focus();
  });
  syncLogSearchControls(backend);

  // ── layer toggle (Session 2 feature 1) ──
  // Three densities — focus / balance / full — controlled by a CSS
  // attribute on .run-log so switching is a class flip, not a re-render.
  // Per-backend localStorage so Claude and Codex can keep different
  // defaults (the brief: "two orchestrators emit at different rhythms").
  const layerBtns = els.layerToggle?.querySelectorAll('.log-layer-btn') || [];
  for (const btn of layerBtns) {
    btn.addEventListener('click', () => {
      const layer = btn.dataset.layer;
      if (!layer) return;
      setLogLayer(backend, layer);
    });
  }
  // Apply the saved layer (or default 'balance') on init.
  setLogLayer(backend, readSavedLogLayer(backend), { skipPersist: true });

  // ── typographic density toggle (Step 2.1) ──
  const densityBtns = els.densityToggle?.querySelectorAll('.run-panel-density-btn') || [];
  for (const btn of densityBtns) {
    btn.addEventListener('click', () => {
      const density = btn.dataset.density;
      if (!density) return;
      setLogDensity(backend, density);
    });
  }
  setLogDensity(backend, readSavedLogDensity(backend), { skipPersist: true });

  // ── frame toggle ("log only" mode) ──
  // Binary toggle: click to flip between full chrome and log-only.
  els.frameToggle?.addEventListener('click', () => {
    const current = els.root.dataset.frame === 'minimal' ? 'minimal' : 'default';
    setLogFrame(backend, current === 'minimal' ? 'default' : 'minimal');
  });
  setLogFrame(backend, readSavedLogFrame(backend), { skipPersist: true });

  // ── scout roster + top-finds rail collapse (Step 2.2) ──
  if (els.rosterToggle) {
    els.rosterToggle.addEventListener('click', () => {
      const st = runPanelState[backend];
      if (!st) return;
      st.rosterCollapsed = !st.rosterCollapsed;
      writeSavedRosterCollapsed(backend, st.rosterCollapsed);
      applyRosterCollapsed(backend);
    });
  }
  if (els.railToggle) {
    els.railToggle.addEventListener('click', () => {
      const st = runPanelState[backend];
      if (!st) return;
      st.railCollapsed = !st.railCollapsed;
      writeSavedRailCollapsed(backend, st.railCollapsed);
      applyRailCollapsed(backend);
    });
  }
  if (els.filterClear) {
    els.filterClear.addEventListener('click', () => setScoutFilter(backend, null));
  }

  // ── timeline scrubber + session pin (Step 3.3) ──
  setupScrubberHandlers(backend);
  if (els.pinHere) {
    els.pinHere.addEventListener('click', () => pinTopVisible(backend));
  }
  if (els.pinBarToggle) {
    els.pinBarToggle.addEventListener('click', () => togglePinFilter(backend));
  }
  if (els.pinBarClear) {
    els.pinBarClear.addEventListener('click', () => clearPin(backend));
  }
  // Time-gutter click → toggle the session pin. Event-delegated so the
  // handler survives the constant churn of new rows. Cluster summaries,
  // scout summaries, and transient summaries all carry a .log-time child
  // — any log-row gutter is a pin target. Capture phase + stopPropagation
  // so the gutter click pins without also triggering the summary row's
  // expand/collapse listener.
  if (els.log) {
    els.log.addEventListener('click', (e) => {
      const time = e.target.closest('.log-time');
      if (!time) return;
      const row = time.closest('.log-row');
      if (!row) return;
      e.stopPropagation();
      togglePin(backend, row);
    }, true);
  }

  // ── scroll-rejoin chip (Session 2 feature 12) ──
  // The log is auto-scroll-pinned only when the user is at the bottom;
  // when they scroll up, auto-scroll pauses (Session 1 behavior). The
  // chip surfaces "work is still happening — N new lines" so the user
  // doesn't have to wonder whether the panel is alive while they read
  // earlier content. Click rejoins the tail.
  if (els.log) {
    let scrollTimer = null;
    els.log.addEventListener('scroll', () => {
      // Throttle with rAF — scroll events fire in dense bursts during a
      // mouse-wheel flick.
      if (scrollTimer) return;
      scrollTimer = requestAnimationFrame(() => {
        scrollTimer = null;
        const lst = logRenderState[backend];
        const atBottom =
          els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 12;
        if (atBottom) {
          // User caught up — clear the away state and the new-line counter.
          if (lst.scrolledAway || lst.pendingNewLines) {
            lst.scrolledAway = false;
            lst.pendingNewLines = 0;
            updateRejoinChip(backend);
          }
        } else {
          if (!lst.scrolledAway) {
            lst.scrolledAway = true;
            updateRejoinChip(backend);
          }
        }
      });
    });
  }
  if (els.rejoin) {
    els.rejoin.addEventListener('click', () => {
      els.log.scrollTop = els.log.scrollHeight;
      const lst = logRenderState[backend];
      lst.scrolledAway = false;
      lst.pendingNewLines = 0;
      updateRejoinChip(backend);
    });
  }
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase?.();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

function focusedLogBackend() {
  const active = document.activeElement;
  if (isTypingTarget(active)) return null;
  const log = active?.closest?.('.run-log');
  if (!log) return null;
  const panel = log.closest('.run-panel');
  if (!panel || panel.hidden) return null;
  return panel.dataset.backend || null;
}

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const backend = focusedLogBackend();
  if (!backend) return;
  const key = e.key.toLowerCase();
  if (key === '/') {
    e.preventDefault();
    runPanelEls[backend]?.findInput?.focus();
    return;
  }
  if (key === 'escape') {
    const lst = logRenderState[backend];
    if (normalizeLogSearchQuery(lst?.searchQuery)) {
      e.preventDefault();
      setLogSearch(backend, '', { scroll: false });
    }
    return;
  }
  if ((key === 'j' || key === 'k') && normalizeLogSearchQuery(logRenderState[backend]?.searchQuery)) {
    e.preventDefault();
    stepLogSearch(backend, key === 'j' ? 1 : -1);
    return;
  }
  const layer = { f: 'focus', b: 'balance', u: 'full' }[key];
  if (layer) {
    e.preventDefault();
    setLogLayer(backend, layer);
  }
});


// ─── tool-name → plain English (Session 2 feature 3) ──────
//
// Static lookup table — turns "[bash] /bin/zsh -lc 'sed -n …'" into
// "ran a shell command" + the literal command in mono on the same row.
// Translations live on the *label*; the underlying payload retains its
// raw form for Full mode and copy-out. When a tool isn't here we fall
// back to a sensible default. This is a tiny dictionary maintained in
// code — easy to PR-extend over time. Cover the obviously confusing
// dozen and let the rest accumulate.
const TOOL_TRANSLATIONS = {
  bash:        { verb: 'ran a shell command',  category: 'shell' },
  read:        { verb: 'read a file',          category: 'inspect' },
  write:       { verb: 'wrote a file',         category: 'edit' },
  edit:        { verb: 'edited a file',        category: 'edit' },
  multiedit:   { verb: 'edited a file',        category: 'edit' },
  glob:        { verb: 'searched for files',   category: 'inspect' },
  grep:        { verb: 'searched for a pattern', category: 'inspect' },
  webfetch:    { verb: 'fetched a URL',        category: 'fetch' },
  websearch:   { verb: 'searched the web',     category: 'fetch' },
  task:        { verb: 'launched a subagent',  category: 'agent' },
  todowrite:   { verb: 'updated its plan',     category: 'plan' },
  notebookread:{ verb: 'read a notebook',      category: 'inspect' },
  notebookedit:{ verb: 'edited a notebook',    category: 'edit' },
  // Codex collab tools — surface as the same shape so the renderer
  // can fall back gracefully without special-casing.
  'codex.spawn_agent': { verb: 'launched a subagent', category: 'agent' },
  'codex.wait':        { verb: 'waited on subagents', category: 'agent' },
};

// Translates a tool name to a {verb, category} pair. Falls back to the
// raw tool name (lightly cleaned up) so unmapped tools still read.
function translateTool(toolName) {
  if (!toolName) return { verb: 'ran a tool', category: 'shell' };
  const key = String(toolName).toLowerCase();
  if (TOOL_TRANSLATIONS[key]) return TOOL_TRANSLATIONS[key];
  // Sensible default: keep the original casing so unknown tools read
  // as themselves rather than turning into garbage.
  return { verb: toolName, category: 'shell' };
}

// ─── event → state, layer, type-key ──────────────────────
//
// classifyEventState resolves an event to one of four state colors —
// muted / ink / signal / alarm. Communicated only on the gutter stripe;
// nothing else uses these tokens to tint whole rows.
function classifyEventState(ev) {
  if (!ev || typeof ev !== 'object') return 'muted';
  const p = ev.payload || {};
  switch (ev.type) {
    case 'launch':       return 'muted';
    case 'init':         return 'muted';
    case 'phase':        return 'ink';
    case 'agent_spawn':  return 'ink';
    // Returns are punctuation now (Session 3 feature 3) — not the find
    // event itself. Successful returns still carry ink (something
    // happened), timeouts go alarm, empty returns stay ink. The signal
    // color is reserved for CANDIDATE — the actual find.
    case 'agent_return':
      if (p.outcome === 'timeout') return 'alarm';
      return 'ink';
    case 'candidate':    return 'signal';                     // the moment a gem lands
    case 'tool_call':    return 'muted';
    case 'tool_result':  return 'muted';
    case 'prose':        return 'ink';
    case 'notice':
      if (p.severity === 'error')     return 'alarm';
      if (p.severity === 'transient') return 'muted';
      return 'ink';
    case 'error':        return 'alarm';
    case 'result':       return 'signal';
    case 'exit':         return p.code === 0 ? 'signal' : 'alarm';
    case 'legacy':       return classifyLegacyState(p.text || '');
    default:             return 'muted';
  }
}
function classifyLegacyState(line) {
  if (line.startsWith('[stderr]'))     return 'alarm';
  if (line.startsWith('✕'))            return 'alarm';
  if (line.startsWith('[timeout]'))    return 'alarm';
  if (line.startsWith('▶'))            return 'muted';
  if (line.startsWith('◼'))            return 'signal';
  if (line.startsWith('[result]'))     return 'signal';
  if (line.startsWith('  ⎿'))          return 'muted';
  if (line.startsWith('> '))           return 'ink';
  return 'muted';
}

// classifyEventLayer returns a space-separated list of layers the row
// should appear in — "focus balance full", "balance full", or "full".
// CSS hides any row whose token list doesn't include the active layer.
//
// Focus = narrative spine (prose, finds, errors, phases).
// Balance = + spawns/returns + cluster summaries + meaningful notices.
// Full = everything (auto-fold still applies on top — even Full
//        benefits from rolled-up bash repetition).
function classifyEventLayer(ev) {
  if (!ev || typeof ev !== 'object') return 'full';
  const p = ev.payload || {};
  switch (ev.type) {
    case 'phase':        return 'focus balance full';
    case 'prose':        return 'focus balance full';
    // Findings are the only event type that's never filtered out — they
    // appear in all three layers (Session 3 feature 1).
    case 'candidate':    return 'focus balance full';
    // Scout returns are punctuation, not findings (those are CANDIDATE).
    // Focus is now the find-only spine; returns live in Balance and Full.
    // Timeouts (alarm) get raised to Focus so the user notices them.
    case 'agent_return':
      if (p.outcome === 'timeout') return 'focus balance full';
      return 'balance full';
    case 'agent_spawn':  return 'balance full';
    case 'error':        return 'focus balance full';
    case 'notice':
      if (p.severity === 'error')     return 'focus balance full';
      if (p.severity === 'transient') return 'full';          // demoted noise — only Full
      return 'balance full';                                  // paused/resumed/cancelled
    case 'launch':       return 'balance full';
    case 'exit':         return 'focus balance full';
    case 'result':       return 'focus balance full';
    case 'init':         return 'full';
    case 'tool_call':    return 'full';
    case 'tool_result':  return 'full';
    case 'legacy':       return 'focus balance full';   // old runs predate the type vocabulary; treat as content
    default:             return 'full';
  }
}

// Cluster summaries are *narrative* — they always belong in Balance and
// Full, and members get the original event's layer membership. Focus
// stays prose-and-finds-only and never sees the cluster summary.
function clusterSummaryLayer() { return 'balance full'; }

// Time-bucket helper for the time gutter. 30s buckets so we stamp at
// most twice a minute — anchors the run temporally without becoming
// per-line noise.
function thirtySBucket(ms) { return Math.floor(ms / 30000); }
function eventTimestampMs(ev) {
  const t = ev?.ts ? Date.parse(ev.ts) : NaN;
  return Number.isFinite(t) ? t : Date.now();
}
function formatStampHHMM(ms) {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch { return ''; }
}
function formatStampHHMMSS(ms) {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  } catch { return ''; }
}

const PROVENANCE_LABELS = new Set(['verified', 'inferred', 'cached', 'skipped']);
function provenanceLabelsFor(ev) {
  const p = ev?.payload || {};
  const labels = [];
  const add = (v) => {
    if (PROVENANCE_LABELS.has(v) && !labels.includes(v)) labels.push(v);
  };
  const raw = p.provenance || p.provenance_status || p.source_status;
  if (Array.isArray(raw)) raw.forEach(add);
  else if (typeof raw === 'string') raw.split(/[,\s]+/).forEach(add);
  if (p.verified === true) add('verified');
  if (p.inferred === true) add('inferred');
  if (p.cached === true || p.cache_hit === true) add('cached');
  if (p.skipped === true || p.status === 'skipped') add('skipped');
  // Phase rows are emitted from Repo Hunter's state/progress contract, not
  // guessed from prose. Keep this as the one automatic label.
  if (ev?.type === 'phase') add('verified');
  return labels;
}

function appendProvenanceLabels(row, ev) {
  const labels = provenanceLabelsFor(ev);
  if (!labels.length) return;
  const content = row.querySelector('.log-content');
  if (!content) return;
  const wrap = document.createElement('span');
  wrap.className = 'provenance-labels';
  for (const label of labels) {
    const pill = document.createElement('span');
    pill.className = 'provenance-label';
    pill.dataset.provenance = label;
    pill.textContent = label;
    wrap.appendChild(pill);
  }
  content.appendChild(wrap);
}

// ─── scout handle helpers (Session 3 feature 5) ──────────
//
// Format: `Name (id):` — Name is the friendly handle (Hanna / The Editor),
// id is a short hex slice for grep-ability. The id falls back from the
// orchestrator's scout label (wave1-1) to the wire id (tool_use_id /
// thread id), and tail-trims long hex to 8 chars so it stays scannable.
function shortScoutId(label, id) {
  // Prefer a human label like "wave1-1"; otherwise tail of the wire id.
  if (label && /^[a-z0-9_-]{1,16}$/i.test(label)) return label;
  if (label && label.length <= 16) return label.replace(/[^a-z0-9_-]/gi, '').slice(0, 12) || null;
  if (id) return String(id).replace(/[^a-z0-9]/gi, '').slice(-8) || null;
  return null;
}
function scoutHandle(p) {
  if (!p) return { name: null, id: null };
  const name = p.agent_name || null;
  const id = shortScoutId(p.agent_label, p.agent_id);
  return { name, id };
}
function handleParts(h) {
  // Assembles the visual `Name (id):` shape into our chunk array. When
  // only one half is present we collapse — naming "wave1-1" with no
  // friendly handle reads cleaner than "wave1-1 (wave1-1)".
  const out = [];
  if (h.name && h.id && h.name !== h.id) {
    out.push({ kind: 'mono', text: h.name, strong: true });
    out.push({ kind: 'sep', text: ' ' });
    out.push({ kind: 'mono', text: `(${h.id})` });
  } else if (h.name) {
    out.push({ kind: 'mono', text: h.name, strong: true });
  } else if (h.id) {
    out.push({ kind: 'mono', text: h.id, strong: true });
  } else {
    out.push({ kind: 'mono', text: 'scout', strong: true });
  }
  return out;
}
function formatScoutDuration(ms) {
  // "47s" / "3m" — short form, no "ago" or "elapsed" boilerplate.
  // Anything under 5s reads as instant; the panel's heartbeat already
  // tells the user something fast happened.
  if (!Number.isFinite(ms) || ms < 5_000) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return `${m}m`;
}

// ─── narration helpers (sans register) ────────────────────
//
// Each helper returns either a string (becomes a sans .narration span)
// or an array of {kind: 'narration'|'mono', text} chunks for rows that
// mix sans and mono on one line (a translated tool label + its raw
// path, for example). The renderer assembles these into the row's
// content column.
function narrationFor(ev) {
  const p = ev.payload || {};
  switch (ev.type) {
    case 'launch':
      return `launching ${backendDisplayName(p.backend)}${p.model ? ` · ${p.model}` : ''}`;
    case 'init':
      return `init${p.session ? ` · session ${p.session}` : ''}${p.model ? ` · ${p.model}` : ''}`;
    case 'phase':
      return `${prettyPhaseName(p.phase)} ${p.status === 'started' ? 'started' : 'done'}`;
    case 'agent_spawn': {
      // Two-tier handle: friendly Name (Hanna) + parenthetical id for
      // grep-ability. agent_label is the orchestrator's scout id (wave1-1)
      // when present; agent_id is the wire-level handle (Claude tool_use_id
      // / Codex thread id). When the friendly name is missing (legacy
      // events, pool exhausted), fall back to the orchestrator label.
      const handle = scoutHandle(p);
      return [
        { kind: 'narration', text: 'sent out' },
        { kind: 'sep', text: '·' },
        ...handleParts(handle),
      ];
    }
    case 'agent_return': {
      // Three outcomes drive the wording: timeout / empty / returned.
      // Each gets a distinct verb so the row reads like a sentence.
      // The (3m) duration sits in mono on the same row.
      const handle = scoutHandle(p);
      const outcome = p.outcome || (p.text ? 'returned' : 'empty');
      const dur = formatScoutDuration(p.duration_ms);
      const verb =
        outcome === 'timeout' ? 'timed out'
        : outcome === 'empty' ? 'returned empty'
        : 'returned';
      const out = [
        { kind: 'arrow', text: '↳' },
        ...handleParts(handle),
        { kind: 'sep', text: ' ' },
        { kind: 'narration', text: verb },
      ];
      if (dur) {
        out.push({ kind: 'sep', text: ' ' });
        out.push({ kind: 'mono', text: `(${dur})` });
      }
      return out;
    }
    case 'candidate': {
      // First-class find row (Session 3 feature 1). Plain-English "X found
      // Y" naming the scout and the repo. The repo is mono so the row's
      // identity is visually anchored on the actual handle to copy/grep.
      const handle = scoutHandle(p);
      const repo = p.repo || 'a repo';
      const out = [
        ...handleParts(handle),
        { kind: 'sep', text: ' ' },
        { kind: 'narration', text: 'found' },
        { kind: 'sep', text: ' ' },
        { kind: 'mono', text: repo, strong: true },
      ];
      if (p.headline) {
        out.push({ kind: 'sep', text: '·' });
        out.push({ kind: 'narration', text: p.headline });
      }
      return out;
    }
    case 'tool_call': {
      const t = translateTool(p.tool);
      const detail = p.text || '';
      const out = [{ kind: 'narration', text: t.verb }];
      if (detail) {
        out.push({ kind: 'sep', text: '·' });
        out.push({ kind: 'mono', text: detail });
      }
      return out;
    }
    case 'tool_result': {
      const detail = p.text || '';
      const out = [{ kind: 'arrow', text: '↳' }];
      if (detail) out.push({ kind: 'mono', text: detail });
      else        out.push({ kind: 'narration', text: 'done' });
      return out;
    }
    case 'prose':
      return p.text || '';
    case 'notice':
      return p.text || '';
    case 'error':
      return [
        { kind: 'narration', text: 'error' },
        { kind: 'sep', text: '·' },
        { kind: 'mono', text: p.text || '' },
      ];
    case 'result': {
      const detail = p.text || '';
      const out = [{ kind: 'narration', text: 'finished' }];
      if (detail) {
        out.push({ kind: 'sep', text: '·' });
        out.push({ kind: 'mono', text: detail, strong: true });
      }
      return out;
    }
    case 'exit':
      return `exit · code ${p.code ?? '?'}${p.signal ? ` · ${p.signal}` : ''}`;
    case 'legacy':
      return p.text || '';
    default:
      return p.text || '';
  }
}

// Backwards-compat shim — older code paths and tests still call eventToText.
// Renders the text the panel WOULD show, joined into a single string. Used
// as the fallback for the legacy historical reader; the live rendering
// path uses narrationFor + buildContentNodes directly.
function eventToText(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const n = narrationFor(ev);
  if (typeof n === 'string') return n;
  return n.map((part) => part.text).filter(Boolean).join(' ');
}

const PHASE_LABELS = {
  setup: 'Setup',
  wave1: 'Wave 1',
  wave2_refined: 'Wave 2 refined',
  wave2_walkers: 'Wave 2 walkers',
  wave3: 'Wave 3 deep',
  final_eval: 'Evaluate',
  synthesis: 'Synthesize',
};
const PHASE_ORDER = ['setup', 'wave1', 'wave2_refined', 'wave2_walkers', 'wave3', 'final_eval', 'synthesis'];

function prettyPhaseName(phase) {
  return PHASE_LABELS[phase] || phase || '';
}

// ─── content column builder ───────────────────────────────
//
// Turns the result of narrationFor() into DOM children for the .log-content
// column. A string becomes one .narration span; an array of {kind, text}
// chunks becomes a mix of sans and mono spans on the same row. Mono is
// used only for instrument output (paths, commands, hashes, raw text the
// user might copy or grep) — narration is everything else. Both sit on
// the same baseline so the row reads as a unit.
function buildContentNodes(narration) {
  const out = [];
  if (typeof narration === 'string') {
    const span = document.createElement('span');
    span.className = 'narration';
    span.textContent = narration;
    out.push(span);
    return out;
  }
  if (!Array.isArray(narration)) return out;
  for (const part of narration) {
    if (!part || !part.text) continue;
    const span = document.createElement('span');
    if (part.kind === 'mono') {
      span.className = part.strong ? 'mono detail-strong' : 'mono';
      span.textContent = part.text;
    } else if (part.kind === 'sep') {
      span.className = 'narration sep';
      span.textContent = part.text;
    } else if (part.kind === 'arrow') {
      span.className = 'narration return-arrow';
      span.textContent = part.text;
    } else {
      span.className = 'narration';
      span.textContent = part.text;
    }
    out.push(span);
  }
  return out;
}

// Build a single log row. The grid columns get filled in order:
//   1) time gutter — populated only when this row opens a new 30s bucket
//   2) severity stripe — empty visual element, color via [data-state]
//   3) content — sans + mono spans assembled by buildContentNodes
function buildLogRow(backend, ev, opts = {}) {
  const tsMs = eventTimestampMs(ev);
  const bucket = thirtySBucket(tsMs);
  const lst = logRenderState[backend];
  const showStamp = bucket !== lst.lastStampedBucket;
  if (showStamp) lst.lastStampedBucket = bucket;

  const row = document.createElement('div');
  row.className = 'log-row';
  row.dataset.eventType = ev.type || 'unknown';
  row.dataset.state = opts.state || classifyEventState(ev);
  row.dataset.showIn = opts.layer || classifyEventLayer(ev);
  row.dataset.ts = String(tsMs);

  const time = document.createElement('span');
  time.className = 'log-time';
  if (showStamp) time.textContent = formatStampHHMM(tsMs);
  // Step 3.3 — every time gutter is a pin target, even when its stamp is
  // hidden by the 30s-bucket gate. The exact HH:MM:SS rides in the title
  // so hover reveals what clicking will pin to.
  time.title = `${formatStampHHMMSS(tsMs)} — click to pin "since here"`;
  row.appendChild(time);

  const stripe = document.createElement('span');
  stripe.className = 'log-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  row.appendChild(stripe);

  const content = document.createElement('span');
  content.className = 'log-content';
  if (opts.contentNodes) {
    for (const n of opts.contentNodes) content.appendChild(n);
  } else {
    for (const n of buildContentNodes(narrationFor(ev))) content.appendChild(n);
  }
  row.appendChild(content);

  // Findings are click-to-detail (Session 3 feature 1). The hover
  // affordance is purely CSS (cursor + subtle gutter brightening). The
  // click navigates to the run's gem list scrolled to this candidate, or
  // — when the gem detail view is available — straight to that view.
  if (ev.type === 'candidate') {
    row.classList.add('log-row-finding');
    row.dataset.candidateRepo = ev.payload?.repo || '';
    row.dataset.candidateSourceKey = ev.payload?.source_key || '';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `View finding ${ev.payload?.repo || 'candidate'}`);
    row.addEventListener('click', () => navigateToCandidate(backend, ev));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        navigateToCandidate(backend, ev);
      }
    });
  }

  appendProvenanceLabels(row, ev);
  return row;
}

// Auto-fold cluster category. Returns null when the event isn't
// cluster-eligible. Same category + ≥ THRESHOLD consecutive events
// become a folded summary row.
const CLUSTER_THRESHOLD = 3;
function clusterCategoryFor(ev) {
  if (!ev || (ev.type !== 'tool_call' && ev.type !== 'tool_result')) return null;
  const tool = ev.payload?.tool;
  if (!tool) return null;
  const t = translateTool(tool);
  return t.category;
}
function categoryLabel(category, count) {
  const noun = (singular, plural) => `${count} ${count === 1 ? singular : plural}`;
  switch (category) {
    case 'shell':   return noun('shell command', 'shell commands');
    case 'inspect': return noun('file inspection', 'file inspections');
    case 'edit':    return noun('file edit', 'file edits');
    case 'fetch':   return noun('fetch', 'fetches');
    case 'agent':   return noun('agent step', 'agent steps');
    case 'plan':    return noun('plan update', 'plan updates');
    default:        return noun('tool call', 'tool calls');
  }
}
function formatDurationShort(startMs, endMs) {
  const ms = Math.max(0, endMs - startMs);
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Build a cluster summary row. Tied to its members by data-cluster-id;
// click toggles the members' .is-expanded class (sibling rule in CSS).
function buildClusterSummaryRow(backend, cluster) {
  const summary = document.createElement('div');
  summary.className = 'log-row cluster-summary';
  summary.dataset.eventType = 'cluster';
  summary.dataset.state = 'muted';
  summary.dataset.showIn = clusterSummaryLayer();
  summary.dataset.clusterId = cluster.clusterId;
  summary.dataset.expanded = 'false';
  summary.dataset.ts = String(cluster.firstTs);

  // Time gutter for the summary uses the cluster's first timestamp.
  const lst = logRenderState[backend];
  const bucket = thirtySBucket(cluster.firstTs);
  const showStamp = bucket !== lst.lastStampedBucket;
  if (showStamp) lst.lastStampedBucket = bucket;

  const time = document.createElement('span');
  time.className = 'log-time';
  if (showStamp) time.textContent = formatStampHHMM(cluster.firstTs);
  time.title = `${formatStampHHMMSS(cluster.firstTs)} — click to pin "since here"`;
  summary.appendChild(time);

  const stripe = document.createElement('span');
  stripe.className = 'log-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  summary.appendChild(stripe);

  const content = document.createElement('span');
  content.className = 'log-content';

  const caret = document.createElement('span');
  caret.className = 'cluster-caret';
  caret.textContent = '▸';
  content.appendChild(caret);

  const label = document.createElement('span');
  label.className = 'narration';
  label.textContent = `${categoryLabel(cluster.category, cluster.members.length)} · ${formatDurationShort(cluster.firstTs, cluster.lastTs)}`;
  content.appendChild(label);

  summary.appendChild(content);

  // Click toggles the cluster: flips data-expanded + reveals the
  // matching .cluster-member rows (gated by data-cluster-id).
  summary.addEventListener('click', () => {
    const expanded = summary.dataset.expanded === 'true';
    const next = !expanded;
    summary.dataset.expanded = String(next);
    const log = summary.parentElement;
    if (!log) return;
    const id = summary.dataset.clusterId;
    for (const m of log.querySelectorAll(`.log-row.cluster-member[data-cluster-id="${id}"]`)) {
      m.classList.toggle('is-expanded', next);
    }
  });

  return summary;
}

// Decorate an existing row as a cluster member (hidden by default;
// shown only when its summary toggles open).
function markRowAsClusterMember(row, clusterId) {
  row.classList.remove('cluster-summary');
  row.classList.add('cluster-member');
  row.dataset.clusterId = clusterId;
  row.classList.remove('is-expanded');
  // Members carry the same "show this in any layer the user picked"
  // membership their event would have, but they're additionally hidden
  // by the cluster-collapsed CSS until expanded.
}

// Build a transient-warning summary row. Reuses the same expand
// mechanism — clicking it shows the underlying notice rows. Members
// are gated by .transient-member rather than .cluster-member so the
// CSS rules stay readable.
function buildTransientSummaryRow(backend, cluster) {
  const summary = document.createElement('div');
  summary.className = 'log-row transient-summary';
  summary.dataset.eventType = 'transient';
  summary.dataset.state = 'muted';
  // Visible from balance up. Real errors stay loud on their own rows;
  // this is the demoted noise. In Focus mode the summary stays hidden
  // (Focus is the calmest layer and noise has no place there).
  summary.dataset.showIn = 'balance full';
  summary.dataset.clusterId = cluster.clusterId;
  summary.dataset.expanded = 'false';
  summary.dataset.ts = String(cluster.firstTs);

  const lst = logRenderState[backend];
  const bucket = thirtySBucket(cluster.firstTs);
  const showStamp = bucket !== lst.lastStampedBucket;
  if (showStamp) lst.lastStampedBucket = bucket;

  const time = document.createElement('span');
  time.className = 'log-time';
  if (showStamp) time.textContent = formatStampHHMM(cluster.firstTs);
  time.title = `${formatStampHHMMSS(cluster.firstTs)} — click to pin "since here"`;
  summary.appendChild(time);

  const stripe = document.createElement('span');
  stripe.className = 'log-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  summary.appendChild(stripe);

  const content = document.createElement('span');
  content.className = 'log-content';

  const label = document.createElement('span');
  label.className = 'narration';
  const n = cluster.members.length;
  label.textContent = `${n} transient warning${n === 1 ? '' : 's'} · expand`;
  content.appendChild(label);

  summary.appendChild(content);

  summary.addEventListener('click', () => {
    const expanded = summary.dataset.expanded === 'true';
    const next = !expanded;
    summary.dataset.expanded = String(next);
    const log = summary.parentElement;
    if (!log) return;
    const id = summary.dataset.clusterId;
    for (const m of log.querySelectorAll(`.log-row.transient-member[data-cluster-id="${id}"]`)) {
      m.classList.toggle('is-expanded', next);
    }
    // Keep label informative while expanded — "expand" → "collapse".
    label.textContent = next
      ? `${cluster.members.length} transient warning${cluster.members.length === 1 ? '' : 's'} · collapse`
      : `${cluster.members.length} transient warning${cluster.members.length === 1 ? '' : 's'} · expand`;
  });

  return summary;
}

// Finalize the in-flight cluster: if it grew past the threshold and
// hasn't already been promoted in-flight, insert a summary row and
// fold every member. If it was already promoted (≥THRESHOLD members
// reached during the stride, so the appendEvent path inserted the
// summary live), this is a no-op — we just stop accumulating into it.
function finalizeCluster(backend) {
  const lst = logRenderState[backend];
  const c = lst.pendingCluster;
  lst.pendingCluster = null;
  if (!c) return;
  if (c.summary) return;                                         // already promoted
  if (c.members.length < CLUSTER_THRESHOLD) return;              // below the bar — leave as-is

  const first = c.members[0];
  if (!first || !first.parentElement) return;
  const summary = buildClusterSummaryRow(backend, c);
  first.parentElement.insertBefore(summary, first);
  for (const m of c.members) markRowAsClusterMember(m, c.clusterId);
}

// Same shape as finalizeCluster but for the transient-warning grouping.
// Threshold is 1 here — any consecutive run of transient warnings folds.
function finalizeTransientCluster(backend) {
  const lst = logRenderState[backend];
  const c = lst.pendingTransient;
  lst.pendingTransient = null;
  if (!c || c.members.length === 0) return;

  const els = runPanelEls[backend];
  const log = els?.log;
  if (!log) return;
  // Always promote to a summary — even a single transient warning is
  // demoted on its own. (The brief: "noise should go quiet.")
  const first = c.members[0];
  if (!first || !first.parentElement) return;
  const summary = buildTransientSummaryRow(backend, c);
  first.parentElement.insertBefore(summary, first);
  for (const m of c.members) {
    m.classList.add('transient-member');
    m.dataset.clusterId = c.clusterId;
    m.classList.remove('is-expanded');
  }
}

// Finalize the pending prose paragraph — there's no "finalize" needed
// in the sense that paragraph DOM is already written, but the next
// non-prose event must end the paragraph so a future prose chunk
// starts a fresh one.
function endPendingProse(backend) {
  logRenderState[backend].pendingProse = null;
}

function scoutKeyForPayload(p) {
  return p?.agent_label || p?.scout_id || p?.agent_id || p?.agent_name || null;
}

function scoutEntryFor(backend, ev) {
  const key = scoutKeyForPayload(ev?.payload || {});
  if (!key) return null;
  const lst = logRenderState[backend];
  if (!lst.scouts.has(key)) {
    lst.scouts.set(key, {
      key,
      groupId: `s${lst.nextScoutGroupId++}`,
      label: scoutLabelForEvent(ev),
      outcome: null,
      duration: '',
      candidateCount: 0,
      firstTs: null,
      lastTs: null,
      summaryRow: null,
      labelEl: null,
      members: [],
    });
  }
  const entry = lst.scouts.get(key);
  const label = scoutLabelForEvent(ev);
  if (label && label !== 'scout') entry.label = label;
  return entry;
}

function markScoutMember(row, entry) {
  if (!row || !entry) return;
  row.classList.add('scout-member');
  row.dataset.scoutGroupId = entry.groupId;
  row.classList.remove('is-expanded');
  const ts = Number(row.dataset.ts);
  if (Number.isFinite(ts)) {
    entry.firstTs = entry.firstTs == null ? ts : Math.min(entry.firstTs, ts);
    entry.lastTs = entry.lastTs == null ? ts : Math.max(entry.lastTs, ts);
  }
  if (!entry.members.includes(row)) entry.members.push(row);
}

function scoutReturnOutcome(ev) {
  const p = ev.payload || {};
  const outcome = p.outcome || (p.text ? 'returned' : 'empty');
  if (outcome === 'timeout') return 'timed out';
  if (outcome === 'empty') return 'returned empty';
  return 'returned';
}

function updateScoutSummaryLabel(entry) {
  if (!entry?.labelEl) return;
  const bits = [`${entry.label || 'scout'} ${entry.outcome || 'sent out'}`];
  if (entry.duration) bits.push(`(${entry.duration})`);
  if (entry.candidateCount) {
    bits.push(`· ${entry.candidateCount} finding${entry.candidateCount === 1 ? '' : 's'}`);
  }
  entry.labelEl.textContent = bits.join(' ');
}

function buildScoutSummaryRow(backend, ev, entry) {
  const tsMs = entry.firstTs ?? eventTimestampMs(ev);
  const bucket = thirtySBucket(tsMs);
  const lst = logRenderState[backend];
  const showStamp = bucket !== lst.lastStampedBucket;
  if (showStamp) lst.lastStampedBucket = bucket;

  const row = document.createElement('div');
  row.className = 'log-row scout-summary';
  row.dataset.eventType = 'scout';
  row.dataset.state = classifyEventState(ev);
  row.dataset.showIn = classifyEventLayer(ev);
  row.dataset.scoutGroupId = entry.groupId;
  row.dataset.expanded = 'false';
  row.dataset.ts = String(tsMs);

  const time = document.createElement('span');
  time.className = 'log-time';
  if (showStamp) time.textContent = formatStampHHMM(tsMs);
  time.title = `${formatStampHHMMSS(tsMs)} — click to pin "since here"`;
  row.appendChild(time);

  const stripe = document.createElement('span');
  stripe.className = 'log-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  row.appendChild(stripe);

  const content = document.createElement('span');
  content.className = 'log-content';
  const caret = document.createElement('span');
  caret.className = 'scout-caret';
  caret.textContent = '▸';
  content.appendChild(caret);
  const label = document.createElement('span');
  label.className = 'narration';
  content.appendChild(label);
  row.appendChild(content);

  entry.summaryRow = row;
  entry.labelEl = label;
  updateScoutSummaryLabel(entry);

  row.addEventListener('click', () => {
    const next = row.dataset.expanded !== 'true';
    row.dataset.expanded = String(next);
    for (const member of entry.members) member.classList.toggle('is-expanded', next);
  });

  return row;
}

function appendScoutSpawn(backend, ev, row) {
  // Codex emits a pending spawn before it knows the real receiver thread id.
  // The ready=true follow-up is the durable scout; rendering both produces
  // duplicate "sent out" rows for a single logical scout.
  if (ev.payload?.ready === false) {
    return null;
  }
  const entry = scoutEntryFor(backend, ev);
  if (!entry) {
    runPanelEls[backend]?.log?.appendChild(row);
    return row;
  }
  entry.outcome ||= 'sent out';
  markScoutMember(row, entry);
  const log = runPanelEls[backend]?.log;
  if (!log) return row;
  log.appendChild(row);
  if (!entry.summaryRow) {
    const summary = buildScoutSummaryRow(backend, ev, entry);
    log.insertBefore(summary, row);
  } else {
    updateScoutSummaryLabel(entry);
  }
  renderScoutRoster(backend);
  applyScoutFilterToLog(backend);
  return entry.summaryRow || row;
}

function appendScoutReturn(backend, ev, row) {
  const entry = scoutEntryFor(backend, ev);
  if (!entry) {
    runPanelEls[backend]?.log?.appendChild(row);
    return row;
  }
  entry.outcome = scoutReturnOutcome(ev);
  entry.duration = formatScoutDuration(ev.payload?.duration_ms);
  markScoutMember(row, entry);

  const log = runPanelEls[backend]?.log;
  if (!log) return row;
  log.appendChild(row);

  if (!entry.summaryRow) {
    const summary = buildScoutSummaryRow(backend, ev, entry);
    const anchor = entry.members[0] || row;
    log.insertBefore(summary, anchor);
  } else {
    entry.summaryRow.dataset.state = classifyEventState(ev);
    entry.summaryRow.dataset.showIn = classifyEventLayer(ev);
    updateScoutSummaryLabel(entry);
  }
  renderScoutRoster(backend);
  applyScoutFilterToLog(backend);
  return entry.summaryRow || row;
}

function bumpScoutCandidateCount(backend, ev) {
  const entry = scoutEntryFor(backend, ev);
  if (!entry) return;
  entry.candidateCount += 1;
  // Track lastTs from the candidate event so "time since last event" in
  // the roster bumps even when no scout-return has landed yet.
  const ts = eventTimestampMs(ev);
  if (Number.isFinite(ts)) entry.lastTs = ts;
  updateScoutSummaryLabel(entry);
  renderScoutRoster(backend);
}

// Determine if a pair of prose events should join into one paragraph.
// They need to be temporally close — large gaps are different
// "speeches" and should render as separate paragraphs.
const PROSE_JOIN_GAP_MS = 8 * 1000;
function shouldJoinProse(prevTs, nextTs) {
  return Number.isFinite(prevTs) && Number.isFinite(nextTs) && (nextTs - prevTs) <= PROSE_JOIN_GAP_MS;
}

// ─── appendEvent (Session 2) ──────────────────────────────
//
// The single funnel for everything the panel renders. Builds a row,
// updates the time gutter, runs the auto-fold clusterer, joins
// consecutive prose chunks into paragraphs, demotes transient warnings
// into a quiet inline summary, and tracks scroll-rejoin counts.
//
// Live AND historical paths both go through here so every Session 2
// affordance — layer toggle, gutter, clusters, prose paragraphs —
// works in either mode.
function appendEvent(backend, ev) {
  const els = runPanelEls[backend];
  if (!els || !els.log) return;
  const lst = logRenderState[backend];
  const log = els.log;
  const tsMs = eventTimestampMs(ev);

  // Step 3.3 — bookkeep the most-recent event ts so the scrubber's right
  // edge has a real anchor (otherwise it would map every historical run
  // to Date.now()). Live runs read max(lastEventTsMs, Date.now()).
  const st = runPanelState[backend];
  if (st && Number.isFinite(tsMs) && tsMs > (st.lastEventTsMs || 0)) {
    st.lastEventTsMs = tsMs;
  }

  // Scroll bookkeeping — capture *before* mutation. The chip uses
  // "scrolled away" to decide whether to bump the new-line count.
  const isAtBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 12;
  if (lst.scrolledAway && !isAtBottom) {
    lst.pendingNewLines += 1;
    updateRejoinChip(backend);
  }

  // Prose paragraph grouping (Session 2 feature 6). Consecutive prose
  // chunks within PROSE_JOIN_GAP_MS join into one .prose-paragraph
  // element with line breaks between chunks. Long prose (capped at 220
  // chars by chunkText on the server) often produces 3-6 consecutive
  // PROSE events; this turns them into one block instead of one row
  // per chunk.
  if (ev.type === 'prose') {
    // A non-prose event broke the paragraph stride; reset clusters.
    if (lst.pendingCluster)   finalizeCluster(backend);
    if (lst.pendingTransient) finalizeTransientCluster(backend);

    const text = (ev.payload?.text || '').trim();
    if (lst.pendingProse && shouldJoinProse(lst.pendingProse.lastTs, tsMs)) {
      // Append to the existing paragraph element with a newline so the
      // CSS white-space:pre-line preserves it.
      const para = lst.pendingProse.paragraphEl;
      para.textContent = (para.textContent ? para.textContent + '\n' : '') + text;
      lst.pendingProse.lastTs = tsMs;
      // No new row; paragraph is the same row as before.
    } else {
      const row = buildLogRow(backend, ev);
      // Replace the default content with a paragraph element.
      const content = row.querySelector('.log-content');
      content.innerHTML = '';
      const para = document.createElement('div');
      para.className = 'prose-paragraph';
      para.textContent = text;
      content.appendChild(para);
      log.appendChild(row);
      lst.pendingProse = { row, paragraphEl: para, lastTs: tsMs };
    }
    refreshLogSearchAfterMutation(backend);
    if (isAtBottom) log.scrollTop = log.scrollHeight;
    return lst.pendingProse?.row || null;
  }
  // Anything non-prose ends the paragraph stride.
  endPendingProse(backend);

  // Transient-warning grouping (Session 2 feature 5). Demote on first
  // arrival: a single transient warning still becomes a "1 transient
  // warning · expand" summary row, and the underlying notice is hidden
  // until expanded. Real errors and meaningful notices route through
  // the default path and stay prominent.
  if (ev.type === 'notice' && ev.payload?.severity === 'transient') {
    // A transient ends any in-flight tool cluster.
    if (lst.pendingCluster) finalizeCluster(backend);

    // Build the underlying member row (hidden by default via
    // .transient-member CSS). It carries the original event text so
    // expanding the summary reveals the actual warning content.
    const memberRow = buildLogRow(backend, ev);
    memberRow.classList.add('transient-member');
    memberRow.classList.remove('is-expanded');

    if (lst.pendingTransient) {
      // Stride continues — append the member, bump the count.
      memberRow.dataset.clusterId = lst.pendingTransient.clusterId;
      log.appendChild(memberRow);
      lst.pendingTransient.members.push(memberRow);
      lst.pendingTransient.lastTs = tsMs;
      // Update summary label live.
      const label = lst.pendingTransient.summary?.querySelector('.log-content .narration');
      if (label) {
        const n = lst.pendingTransient.members.length;
        const expanded = lst.pendingTransient.summary.dataset.expanded === 'true';
        label.textContent = `${n} transient warning${n === 1 ? '' : 's'} · ${expanded ? 'collapse' : 'expand'}`;
      }
    } else {
      // First transient — create the summary and append both.
      const cluster = {
        clusterId: `t${lst.nextClusterId++}`,
        members: [memberRow],
        firstTs: tsMs,
        lastTs: tsMs,
      };
      memberRow.dataset.clusterId = cluster.clusterId;
      const summary = buildTransientSummaryRow(backend, cluster);
      cluster.summary = summary;
      log.appendChild(summary);
      log.appendChild(memberRow);
      lst.pendingTransient = cluster;
    }
    refreshLogSearchAfterMutation(backend);
    if (isAtBottom) log.scrollTop = log.scrollHeight;
    return lst.pendingTransient?.summary || memberRow;
  }
  // Any non-transient event ends the transient stride. The summary row
  // is already in the DOM; we just stop accumulating into it.
  if (lst.pendingTransient) lst.pendingTransient = null;

  // Auto-fold tool clusters (Session 2 feature 2). Consecutive
  // tool_call/tool_result of the same category fold into a summary
  // row once they cross CLUSTER_THRESHOLD. Below the threshold the
  // events stand alone — the user sees the first 2 reads or bashes
  // before the panel decides "this is repetitive enough to roll up."
  const category = clusterCategoryFor(ev);
  if (category) {
    // Different category from the in-flight cluster → close it.
    if (lst.pendingCluster && lst.pendingCluster.category !== category) {
      finalizeCluster(backend);
    }

    const row = buildLogRow(backend, ev);
    log.appendChild(row);

    if (!lst.pendingCluster) {
      // Start a fresh stride. No summary yet — promotion happens on
      // the THRESHOLD-th member.
      lst.pendingCluster = {
        clusterId: `c${lst.nextClusterId++}`,
        category,
        members: [row],
        firstTs: tsMs,
        lastTs: tsMs,
        summary: null,
      };
    } else {
      // Same category — extend the stride.
      const c = lst.pendingCluster;
      c.members.push(row);
      c.lastTs = tsMs;

      if (!c.summary && c.members.length === CLUSTER_THRESHOLD) {
        // Promote: insert summary before the first member and mark
        // every member as folded. Future same-category events will
        // grow this same cluster.
        const summary = buildClusterSummaryRow(backend, c);
        c.members[0].parentElement.insertBefore(summary, c.members[0]);
        for (const m of c.members) markRowAsClusterMember(m, c.clusterId);
        c.summary = summary;
      } else if (c.summary) {
        // Already promoted — fold the new row in.
        markRowAsClusterMember(row, c.clusterId);
        const label = c.summary.querySelector('.log-content .narration');
        if (label) {
          label.textContent =
            `${categoryLabel(c.category, c.members.length)} · ${formatDurationShort(c.firstTs, c.lastTs)}`;
        }
      }
    }
    refreshLogSearchAfterMutation(backend);
    if (isAtBottom) log.scrollTop = log.scrollHeight;
    return row;
  }
  // Non-cluster-eligible event — finalize any in-flight cluster.
  if (lst.pendingCluster) finalizeCluster(backend);

  if (ev.type === 'agent_spawn') {
    const row = buildLogRow(backend, ev);
    const rowEl = appendScoutSpawn(backend, ev, row);
    refreshLogSearchAfterMutation(backend);
    if (isAtBottom) log.scrollTop = log.scrollHeight;
    return rowEl;
  }

  if (ev.type === 'agent_return') {
    const row = buildLogRow(backend, ev);
    const rowEl = appendScoutReturn(backend, ev, row);
    refreshLogSearchAfterMutation(backend);
    if (isAtBottom) log.scrollTop = log.scrollHeight;
    return rowEl;
  }

  // Default path — build the row and append.
  const row = buildLogRow(backend, ev);
  log.appendChild(row);

  refreshLogSearchAfterMutation(backend);
  if (isAtBottom) log.scrollTop = log.scrollHeight;
  return row;
}

function syncRunPanelsWrapVisibility() {
  const anyVisible = Object.values(runPanelEls).some((els) => !els.root.hidden);
  runPanelsWrap.hidden = !anyVisible;
  // The inter-panel split handle (Claude ↔ Codex) only makes sense when
  // both backends are mounted and expanded. The wrapper-shrink rule
  // kicks in when every visible panel is collapsed. Both helpers are
  // defined later in the file — safe to call here because every
  // mount/unmount routes through this single sync point.
  if (typeof syncSplitHandle === 'function') syncSplitHandle();
  if (typeof syncRunPanelsHeight === 'function') syncRunPanelsHeight();
}

// showRunPanel resets a panel for a brand-new run. Called both from SSE
// 'start' (live mode) and from the page-level run loader (historical mode).
function showRunPanel(backend, { config, runId, startedAt, status = 'running', mode = 'live', costCapUsd = null }) {
  const els = runPanelEls[backend];
  if (!els) return;
  // When a new live run starts, dismiss any sibling backend's panel
  // that's just sitting in historical mode (the user picked a different
  // run from the dropdown earlier and never closed it). Two genuinely
  // concurrent live hunts (one Claude + one Codex) keep both visible —
  // we only hide the sibling when its panel isn't itself in live or
  // paused mode.
  if (mode === 'live') {
    for (const [other, otherEls] of Object.entries(runPanelEls)) {
      if (other === backend) continue;
      if (otherEls.root.hidden) continue;
      const otherSt = runPanelState[other];
      const otherMode = otherSt?.mode || otherEls.root.dataset.mode;
      if (otherMode !== 'live' && otherMode !== 'paused') {
        hideRunPanel(other);
      }
    }
  }
  const st = emptyPanelState();
  st.runId = runId;
  st.config = config;
  st.startedAt = startedAt || new Date().toISOString();
  st.status = status;
  st.mode = mode;
  st.lastEventAt = Date.now();
  // Step 2.3 — surface the soft cost cap on the panel state so the cap
  // vital can switch its label/zone math, and the closer card has the
  // number to quote if the run auto-stops. null means "no soft cap".
  st.costCapUsd = (costCapUsd != null && Number.isFinite(Number(costCapUsd)))
    ? Number(costCapUsd) : null;
  runPanelState[backend] = st;

  els.root.hidden = false;
  // Mobile (≤800px): start collapsed so the panel doesn't eat the screen
  // on first paint. The user taps "expand" to reveal the log when they
  // actually want it. Desktop keeps the existing behavior (always opens
  // expanded on a fresh run).
  const isMobile = typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 800px)').matches;
  if (isMobile) {
    els.root.classList.add('collapsed');
    els.toggle.textContent = 'expand';
  } else {
    els.root.classList.remove('collapsed');
    els.toggle.textContent = 'collapse';
  }
  els.root.dataset.mode = mode;
  els.log.innerHTML = '';
  // Reset Session 3 surfaces so a fresh run starts with no leftover chips
  // or error cards from a previous panel state.
  if (els.chipStrip) { els.chipStrip.innerHTML = ''; els.chipStrip.hidden = true; }
  if (els.errorTray) { els.errorTray.innerHTML = ''; els.errorTray.hidden = true; }
  if (els.recent) { els.recent.innerHTML = ''; els.recent.hidden = true; }
  // Reset Session 4 / Step 2.2 surfaces (roster, top-finds rail, filter).
  if (els.rosterGrid) els.rosterGrid.innerHTML = '';
  if (els.roster) els.roster.hidden = true;
  if (els.railGrid) els.railGrid.innerHTML = '';
  if (els.rail) els.rail.hidden = true;
  if (els.filterBar) els.filterBar.hidden = true;
  // Step 2.3 — reset the noteworthy chip on every fresh panel mount. A
  // brand-new run starts with a clean slate; any leftover count from a
  // previous run would otherwise look like fresh activity.
  if (els.noteworthy) els.noteworthy.hidden = true;
  // Step 3.3 — reset the scrubber + pin chrome on every fresh mount.
  // Carrying a stale pin or "armed" scrubber across runs would visually
  // claim chrome that no longer fits the current run.
  if (els.scrubber) els.scrubber.hidden = true;
  if (els.scrubberPhaseTicks) els.scrubberPhaseTicks.innerHTML = '';
  if (els.scrubberThumb) els.scrubberThumb.style.left = '0%';
  if (els.scrubberPin) els.scrubberPin.hidden = true;
  if (els.scrubberTooltip) els.scrubberTooltip.hidden = true;
  if (els.pinBar) els.pinBar.hidden = true;
  if (els.pinBarToggle) {
    els.pinBarToggle.setAttribute('aria-pressed', 'false');
    els.pinBarToggle.textContent = 'since pin';
  }
  if (els.log) delete els.log.dataset.pinFilter;
  // pin-here is useful in every mode (live, paused, historical) — any
  // time there's a log to pin into. We mount it as visible and rely on
  // the no-op when no rows exist yet.
  if (els.pinHere) els.pinHere.hidden = false;
  // Apply persisted roster/rail collapse choice (per-backend) before any
  // first render so the strip doesn't flash open on a fresh hunt.
  st.rosterCollapsed = readSavedRosterCollapsed(backend);
  st.railCollapsed = readSavedRailCollapsed(backend);
  applyRosterCollapsed(backend);
  applyRailCollapsed(backend);
  // Clear any leftover scout-filter from a previous panel render.
  setScoutFilter(backend, null);
  // Reset the per-panel render bookkeeping so the next event opens a
  // fresh time-bucket, fresh cluster, fresh prose paragraph, fresh
  // scroll-away state. Same lifecycle as the panel itself.
  logRenderState[backend] = emptyLogState();
  resetLogSearch(backend);
  if (els.rejoin) els.rejoin.hidden = true;
  // Re-apply the saved layer attribute. Historical runs default to Focus
  // when the user has not chosen a density yet; live runs keep Balance so
  // operational context stays visible while the hunt is still moving.
  const defaultLayer = mode === 'historical' ? 'focus' : 'balance';
  setLogLayer(backend, readSavedLogLayer(backend, defaultLayer), { skipPersist: true });
  els.closer.hidden = true;
  closeStopConfirm(backend);
  cancelStopUndo(backend);
  // Live vs historical chrome visibility: historical runs render from disk,
  // so heartbeat / scouts / pause make no sense. Hide the live-only bits.
  els.statusRow.hidden = (mode === 'historical');
  els.pause.hidden = (mode !== 'live');
  els.cancel.hidden = (mode !== 'live');
  els.resume.hidden = (mode !== 'paused');
  if (mode === 'historical') els.heartbeat.dataset.state = 'idle';

  renderPanelHeader(backend);
  renderPhaseRibbon(backend);
  renderPhaseSummary(backend);
  renderStatusRow(backend);
  syncRunPanelsWrapVisibility();
  // Step 2.1 — kick off the per-(backend,depth) ETA + a fresh GH rate-limit
  // poll the moment a live run mounts. ETA is a one-shot fetch; the GH
  // poll continues on its own 30s interval. Both are best-effort and
  // silent on failure.
  if (mode === 'live') {
    fetchEtaForPanel(backend);
    refreshGhRateLimit();
  }
}

function hideRunPanel(backend) {
  const els = runPanelEls[backend];
  if (!els) return;
  els.root.hidden = true;
  runPanelState[backend] = null;
  syncRunPanelsWrapVisibility();
}

// renderPanelHeader writes the two-line humanist header. Topic prompt's
// first phrase becomes the headline; meta line carries backend, depth,
// preset, started-at. Hover/title shows the full topic.
function renderPanelHeader(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els || !st) return;
  const cfg = st.config || {};
  const topic = cfg.topic && cfg.topic !== 'skills-hunt' ? cfg.topic : '';
  const headline = topic
    ? `Hunting: ${firstPhraseOf(topic, 90)}`
    : 'Skill hunt';
  els.headline.textContent = headline;
  if (topic && (topic.includes('\n') || topic.length > 90)) {
    els.headline.classList.add('has-detail');
    els.headline.title = topic;
  } else {
    els.headline.classList.remove('has-detail');
    els.headline.removeAttribute('title');
  }
  if (!topic) els.headline.classList.add('run-panel-headline-empty');
  else        els.headline.classList.remove('run-panel-headline-empty');

  const time = st.startedAt ? formatStartedClock(st.startedAt) : '';
  // Drop placeholder '?' values — they pollute historical headers where
  // depth/preset weren't recorded. Keep real values, drop sentinels.
  const realOrEmpty = (v) => (v && v !== '?' ? v : '');
  // Phase-aware model label. The orchestrator model fronts the meta line
  // while scouts are running; once the server fires the `synth_start`
  // notice, st.phaseSlot flips to 'synthesis' and the synth model takes
  // over — diagnostic value, lets the user confirm "synthesis is on Opus."
  const modelLabel = activeRoleModelLabel(cfg, st);
  const segs = [
    backendDisplayName(cfg.backend || backend),
    modelLabel,
    realOrEmpty(cfg.depth),
    realOrEmpty(cfg.preset),
    time ? `started ${time}` : '',
  ].filter(Boolean);
  els.meta.innerHTML = segs
    .map((s, i) => (i ? '<span class="meta-divider">·</span>' : '') + escapeHtml(s))
    .join('');
}

// Picker IDs are stable across server + client; the human label is only
// stored on the server registry (loaded into modelPicker.registry by
// initModelPicker). When the registry isn't loaded yet (historical run
// loaded before the panel ever opened the new-run modal), fall back to
// the raw picker ID.
function modelLabelFor(pickerId) {
  if (!pickerId) return '';
  return modelPicker.registry?.options?.[pickerId]?.label || pickerId;
}

// Compose the active phase's model chip: "scouts: Sonnet 4.6" while the
// orchestrator/scouts are running, "synthesis: Opus 4.8" once synth has
// started. Falls back to the legacy single `cfg.model` field for
// historical runs that don't carry per-role IDs.
function activeRoleModelLabel(cfg, st) {
  const models = cfg?.models || null;
  if (!models) {
    return cfg?.model && cfg.model !== '?' ? cfg.model : '';
  }
  if (st?.phaseSlot === 'synthesis') {
    return `synthesis: ${modelLabelFor(models.synthesis)}`;
  }
  return `scouts: ${modelLabelFor(models.scouts)}`;
}

function firstPhraseOf(text, maxLen) {
  const cleaned = String(text).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  // Prefer breaking at a sentence end.
  const cutAt = cleaned.lastIndexOf('. ', maxLen);
  if (cutAt > maxLen * 0.4) return cleaned.slice(0, cutAt + 1).trim();
  const wordCut = cleaned.lastIndexOf(' ', maxLen);
  return (wordCut > maxLen * 0.4 ? cleaned.slice(0, wordCut) : cleaned.slice(0, maxLen)).trim() + '…';
}

function formatStartedClock(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch { return ''; }
}

// ─── chip strip (Session 3 feature 2) ─────────────────────
//
// Live "found gems" strip. One chip per CANDIDATE event in arrival
// order. Click → scroll the log to the corresponding finding row, or
// (when the panel is in historical/finished mode) deep-link to the
// gem's detail in the run page. Hover → tooltip with confidence and
// scout signing. Strip overflows horizontally; we don't wrap because
// chips reading left-to-right preserve the chronological narrative.
//
// Step 3.4 — chips also reflect HISTORICAL approval rate per scout. The
// chip's `c.query` (or scout_id fallback) keys into the rates map loaded
// from /api/scouts/approval-rates. Above the cold-start threshold the
// chip gets a green / amber / red modifier class; below it, a small `?`
// badge marks the chip as cold-start so the colour isn't read as a
// verdict-grounded signal.
function renderChipStrip(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els || !st) return;
  const strip = els.chipStrip;
  if (!strip) return;
  const chips = st.candidates || [];
  if (!chips.length) {
    strip.hidden = true;
    strip.innerHTML = '';
    return;
  }
  strip.hidden = false;
  // Re-render is cheap (chips are tiny + capped by run size, dozens
  // max). Idempotent — preserves existing entries' identity.
  strip.innerHTML = '';
  const rates = st.scoutApprovalRates;
  const threshold = st.scoutApprovalThreshold || 5;
  chips.forEach((c, idx) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'gem-chip';
    chip.dataset.idx = String(idx);
    if (c.scout) chip.dataset.scout = c.scout;
    const conf = (c.confidence != null) ? `conf ${fmtConf(c.confidence)}` : '';
    const recolor = pickChipApprovalSignal(c, rates, threshold);
    if (recolor.tier) {
      chip.classList.add(`confidence-${recolor.tier}`);
      chip.dataset.confidenceTier = recolor.tier;
    }
    if (recolor.coldStart) {
      chip.classList.add('confidence-cold');
    }
    const tooltipParts = [
      c.headline,
      conf,
      c.scout ? `via ${c.scout}` : null,
      recolor.tooltip,
    ].filter(Boolean);
    if (tooltipParts.length) chip.title = tooltipParts.join(' · ');
    const repoLabel = chipRepoLabel(c.repo);
    const coldBadge = recolor.coldStart
      ? '<span class="gem-chip-cold-badge" aria-hidden="true">?</span>'
      : '';
    chip.innerHTML = `<span class="gem-chip-mark" aria-hidden="true">◆</span><span class="gem-chip-label">${escapeHtml(repoLabel)}</span>${coldBadge}`;
    const ariaSuffix = recolor.aria ? ` — ${recolor.aria}` : '';
    chip.setAttribute('aria-label', `Finding ${idx + 1}: ${c.repo || 'candidate'}${ariaSuffix}`);
    chip.addEventListener('click', () => navigateToChip(backend, idx));
    strip.appendChild(chip);
  });
}

// Step 3.4 — pick the historical signal for a chip. Returns a small
// object: { tier, coldStart, tooltip, aria }. Three branches:
//
//   1. No rates loaded yet (or no key for this scout): coldStart=true,
//      no tier — the `?` badge tells the user the colour is the scout's
//      raw confidence, not a verdict-grounded signal.
//   2. Below the verdict threshold (sample_n < N): coldStart=true, no
//      tier. The chip carries its raw confidence colour, but the badge
//      marks it as too thin to recolor by history.
//   3. Threshold met: tier in { 'high', 'mid', 'low' } based on the
//      approved/(approved+rejected) rate. Tooltip carries the rate and
//      sample size honestly ("approved 4/6 in past runs · 67%").
function pickChipApprovalSignal(candidate, rates, threshold) {
  const key = candidate?.query || candidate?.scoutId || candidate?.scout || null;
  if (!key || !rates) {
    return { tier: null, coldStart: true, tooltip: null, aria: null };
  }
  const entry = rates[key];
  if (!entry) {
    return { tier: null, coldStart: true, tooltip: null, aria: null };
  }
  const sampleN = Number(entry.sample_n) || 0;
  if (sampleN < threshold) {
    // Cold-start: show the badge with a "soon-to-light" hint in the tooltip.
    const tooltip = `cold-start: ${sampleN}/${threshold} verdicts so far`;
    return { tier: null, coldStart: true, tooltip, aria: 'cold-start (not enough history)' };
  }
  const rate = Number(entry.rate);
  if (!Number.isFinite(rate)) {
    return { tier: null, coldStart: true, tooltip: null, aria: null };
  }
  const tier = rate >= 0.6 ? 'high' : rate >= 0.3 ? 'mid' : 'low';
  const pct = Math.round(rate * 100);
  const tooltip = `approved ${entry.approved}/${sampleN} in past runs · ${pct}%`;
  const aria = `historical approval ${pct}%`;
  return { tier, coldStart: false, tooltip, aria };
}

// Step 3.4 — fetch the historical approval-rate map for the chip
// recolor. Once-per-panel-session: the map is large enough not to
// re-fetch on every candidate, small enough to hold in memory. Server
// invalidates its own cache on every gem_status write, so a fresh panel
// always sees current data.
async function loadScoutApprovalRates(backend) {
  const st = runPanelState[backend];
  if (!st) return;
  if (st.scoutApprovalState === 'loading' || st.scoutApprovalState === 'loaded') return;
  st.scoutApprovalState = 'loading';
  try {
    const data = await api('/api/scouts/approval-rates');
    st.scoutApprovalRates = data?.rates || {};
    st.scoutApprovalThreshold = Number(data?.threshold) || 5;
    st.scoutApprovalState = 'loaded';
    // The first candidate likely already painted with the cold-start
    // default — repaint now that real rates have landed.
    renderChipStrip(backend);
  } catch (e) {
    st.scoutApprovalState = 'failed';
    console.warn('scout approval-rates fetch failed:', e?.message || e);
  }
}

function chipRepoLabel(repo) {
  if (!repo) return 'candidate';
  // `owner/repo` shows tail-only when too long; preserves the
  // recognizable repo name over the namespace.
  if (repo.length <= 22) return repo;
  const slash = repo.indexOf('/');
  if (slash >= 0 && slash < repo.length - 1) {
    const tail = repo.slice(slash + 1);
    return tail.length <= 22 ? tail : tail.slice(0, 21) + '…';
  }
  return repo.slice(0, 21) + '…';
}

// ─── scout roster + filter + top-finds rail (Step 2.2) ──────
//
// Three render layers above the log. All read from existing state:
//   - roster: logRenderState[backend].scouts (Map populated by Session 3
//     scout-handle helpers). One tile per ready scout. Click → filter.
//   - filter bar: runPanelState[backend].scoutFilter — set/clear via tile
//     click or the "clear" button. Hides log rows whose dataset.scoutGroupId
//     doesn't match; non-scout rows hide too (a filtered view is *this
//     scout's* events).
//   - rail: runPanelState[backend].candidates ranked by confidence. Tie-
//     break is recency (later → higher) so a same-confidence freshly-landed
//     gem visibly bumps the rail; pure-confidence ranking would have the
//     rail look frozen even as new strong finds arrived.
const RAIL_TOP_N = 5;
const ROSTER_COLLAPSED_KEY = 'repo-hunter:roster-collapsed:v1';
const RAIL_COLLAPSED_KEY   = 'repo-hunter:rail-collapsed:v1';
const SCOUT_STATE_LABEL = {
  'sent out':       'searching',
  'returned':       'returned',
  'returned empty': 'empty',
  'timed out':      'timed out',
};
function scoutTileState(entry) {
  // Map the entry's outcome onto a small vocabulary the tile can colorise.
  // Lands a known label on every entry; defaults to "searching" until a
  // return event sets entry.outcome to anything else.
  const out = entry?.outcome || 'sent out';
  return SCOUT_STATE_LABEL[out] || out;
}
function scoutTileStateClass(stateLabel) {
  if (stateLabel === 'returned')  return 'returned';
  if (stateLabel === 'empty')     return 'empty';
  if (stateLabel === 'timed out') return 'timedout';
  return 'searching';
}
function readSavedRosterCollapsed(backend) {
  try {
    const raw = localStorage.getItem(ROSTER_COLLAPSED_KEY);
    if (!raw) return false;
    return Boolean(JSON.parse(raw)?.[backend]);
  } catch { return false; }
}
function writeSavedRosterCollapsed(backend, collapsed) {
  try {
    const raw = localStorage.getItem(ROSTER_COLLAPSED_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed[backend] = !!collapsed;
    localStorage.setItem(ROSTER_COLLAPSED_KEY, JSON.stringify(parsed));
  } catch {}
}
function readSavedRailCollapsed(backend) {
  try {
    const raw = localStorage.getItem(RAIL_COLLAPSED_KEY);
    if (!raw) return false;
    return Boolean(JSON.parse(raw)?.[backend]);
  } catch { return false; }
}
function writeSavedRailCollapsed(backend, collapsed) {
  try {
    const raw = localStorage.getItem(RAIL_COLLAPSED_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed[backend] = !!collapsed;
    localStorage.setItem(RAIL_COLLAPSED_KEY, JSON.stringify(parsed));
  } catch {}
}

function applyRosterCollapsed(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els?.roster || !st) return;
  const collapsed = !!st.rosterCollapsed;
  els.roster.classList.toggle('is-collapsed', collapsed);
  if (els.rosterToggle) {
    els.rosterToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    els.rosterToggle.title = collapsed ? 'Expand roster' : 'Collapse roster';
  }
}
function applyRailCollapsed(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els?.rail || !st) return;
  const collapsed = !!st.railCollapsed;
  els.rail.classList.toggle('is-collapsed', collapsed);
  if (els.railToggle) {
    els.railToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    els.railToggle.title = collapsed ? 'Expand top finds' : 'Collapse top finds';
  }
}

function formatSinceShort(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 5)   return 'now';
  if (s < 60)  return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60)  return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// renderScoutRoster paints one tile per scout, sorted by first appearance
// (groupId — scout-handle helpers assign monotonically increasing ids, so
// the order stays stable across re-renders). The Codex non-ready "pending"
// spawn at viewer/app.js:5465 is already filtered upstream — scoutEntryFor
// short-circuits when ready === false — so the roster never double-counts.
function renderScoutRoster(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  const lst = logRenderState[backend];
  if (!els?.roster || !st || !lst) return;
  const entries = [...lst.scouts.values()];
  // Stable sort by numeric tail of groupId (e.g. "s3" → 3).
  entries.sort((a, b) => {
    const an = Number(String(a.groupId || '').slice(1)) || 0;
    const bn = Number(String(b.groupId || '').slice(1)) || 0;
    return an - bn;
  });
  if (!entries.length) {
    els.roster.hidden = true;
    if (els.rosterGrid) els.rosterGrid.innerHTML = '';
    if (els.rosterCount) els.rosterCount.textContent = '0';
    return;
  }
  els.roster.hidden = false;
  if (els.rosterCount) els.rosterCount.textContent = String(entries.length);
  const grid = els.rosterGrid;
  if (!grid) return;
  grid.innerHTML = '';
  const now = Date.now();
  const activeFilter = st.scoutFilter;
  for (const entry of entries) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'scout-tile';
    tile.dataset.scoutGroupId = entry.groupId;
    const stateLabel = scoutTileState(entry);
    tile.dataset.state = scoutTileStateClass(stateLabel);
    if (activeFilter && activeFilter === entry.groupId) tile.classList.add('is-active');
    const lastTs = Number(entry.lastTs);
    const sinceMs = Number.isFinite(lastTs) ? (now - lastTs) : null;
    const since = sinceMs != null ? formatSinceShort(sinceMs) : '';
    const finds = entry.candidateCount || 0;
    const label = entry.label || entry.key || 'scout';
    tile.title = `${label} · ${stateLabel}${entry.duration ? ` (${entry.duration})` : ''}${since ? ` · ${since} ago` : ''}${finds ? ` · ${finds} find${finds === 1 ? '' : 's'}` : ''}\nClick to filter the log to this scout.`;
    tile.innerHTML = `
      <span class="scout-tile-name">${escapeHtml(label)}</span>
      <span class="scout-tile-state">${escapeHtml(stateLabel)}</span>
      <span class="scout-tile-meta">
        <span class="scout-tile-finds${finds ? ' has-finds' : ''}" aria-label="${finds} find${finds === 1 ? '' : 's'}">${finds}</span>
        <span class="scout-tile-since" aria-label="time since last event">${escapeHtml(since)}</span>
      </span>
    `;
    tile.addEventListener('click', () => toggleScoutFilter(backend, entry.groupId, label));
    grid.appendChild(tile);
  }
}

// renderTopFindsRail paints the top-N candidates by confidence. Tie-break:
// later candidates outrank earlier ones with the same confidence (recency).
// Confidence-less candidates fall to the bottom and only fill empty slots.
function renderTopFindsRail(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els?.rail || !st) return;
  const all = (st.candidates || []).map((c, idx) => ({ c, idx }));
  if (!all.length) {
    els.rail.hidden = true;
    if (els.railGrid) els.railGrid.innerHTML = '';
    if (els.railCount) els.railCount.textContent = '0';
    return;
  }
  const ranked = all
    .slice()
    .sort((a, b) => {
      const ac = typeof a.c.confidence === 'number' ? a.c.confidence : -1;
      const bc = typeof b.c.confidence === 'number' ? b.c.confidence : -1;
      if (bc !== ac) return bc - ac;
      // Recency tie-break: later arrival wins. idx is monotonic with arrival.
      return b.idx - a.idx;
    })
    .slice(0, RAIL_TOP_N);
  els.rail.hidden = false;
  if (els.railCount) els.railCount.textContent = String(ranked.length);
  const grid = els.railGrid;
  if (!grid) return;
  grid.innerHTML = '';
  for (const { c, idx } of ranked) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'rail-card';
    card.dataset.idx = String(idx);
    const conf = (typeof c.confidence === 'number') ? c.confidence : null;
    if (conf != null) card.dataset.confidence = String(Math.round(conf * 100));
    const repoLabel = chipRepoLabel(c.repo);
    const headline = c.headline ? c.headline : '';
    const scout = c.scout || '';
    const confDisplay = conf != null ? fmtConf(conf) : '—';
    const titleBits = [c.repo, c.headline, scout ? `via ${scout}` : null].filter(Boolean);
    card.title = titleBits.join(' · ');
    card.setAttribute('aria-label', `Top finding ${c.repo || 'candidate'} confidence ${confDisplay}`);
    card.innerHTML = `
      <span class="rail-card-conf" aria-hidden="true">${escapeHtml(confDisplay)}</span>
      <span class="rail-card-body">
        <span class="rail-card-repo">${escapeHtml(repoLabel)}</span>
        ${headline ? `<span class="rail-card-headline">${escapeHtml(headline)}</span>` : ''}
        ${scout ? `<span class="rail-card-scout">via ${escapeHtml(scout)}</span>` : ''}
      </span>
    `;
    card.addEventListener('click', () => navigateToChip(backend, idx));
    grid.appendChild(card);
  }
}

// toggleScoutFilter handles the "click same scout to clear" convention.
// Clicking a different scout swaps the filter; clicking the active one
// (or the bar's clear button) leaves filter mode.
function toggleScoutFilter(backend, groupId, label) {
  const st = runPanelState[backend];
  if (!st) return;
  if (st.scoutFilter === groupId) {
    setScoutFilter(backend, null);
    return;
  }
  setScoutFilter(backend, groupId, label);
}

function setScoutFilter(backend, groupId, label) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  st.scoutFilter = groupId || null;
  st.scoutFilterLabel = groupId ? (label || null) : null;
  if (els.log) {
    if (st.scoutFilter) els.log.dataset.scoutFilter = st.scoutFilter;
    else delete els.log.dataset.scoutFilter;
  }
  applyScoutFilterToLog(backend);
  renderScoutFilterBar(backend);
  // The roster paints the active tile differently; cheap to re-render.
  renderScoutRoster(backend);
  // Search matches change when row visibility changes — keep find counts
  // honest after filter changes.
  refreshLogSearchAfterMutation(backend);
}

function applyScoutFilterToLog(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els?.log || !st) return;
  const target = st.scoutFilter;
  const rows = els.log.querySelectorAll('.log-row');
  if (!target) {
    for (const row of rows) row.classList.remove('scout-filtered-out');
    return;
  }
  for (const row of rows) {
    const gid = row.dataset.scoutGroupId;
    row.classList.toggle('scout-filtered-out', gid !== target);
  }
}

function renderScoutFilterBar(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els?.filterBar || !st) return;
  if (!st.scoutFilter) {
    els.filterBar.hidden = true;
    return;
  }
  els.filterBar.hidden = false;
  if (els.filterName) {
    els.filterName.textContent = st.scoutFilterLabel || st.scoutFilter || 'scout';
  }
}

// Called after the scout entry's outcome / candidateCount / lastTs has
// changed. Cheap re-render of just the roster + rail; status row owns its
// own re-render path so we don't touch it here.
function refreshRosterAndRail(backend) {
  renderScoutRoster(backend);
  renderTopFindsRail(backend);
}

// ─── error tray (Session 3 feature 4) ─────────────────────
//
// Pinned tray that sits above the log body and outside its scroll
// region. Each ERROR event becomes a card with a plain-English title
// and explanation, optional action buttons (retry / skip), and a "view
// raw" toggle that reveals the original message. The dictionary below
// is the static lookup the brief calls for — no model calls, just a
// regex-keyed map of known errors to human translations and (where
// scripted) recovery actions. Unknown errors still render as cards
// with title+raw — graceful degradation.
const ERROR_TRANSLATIONS = [
  {
    re: /\bENOSPC\b|no space left on device|disk.*full/i,
    title: 'Disk is full',
    what: 'The hunt stopped because the Mac ran out of writable disk space.',
    cause: 'Repo Hunter could not write the next file or checkpoint.',
    impact: 'Findings already written to the run folder remain saved.',
    next: 'Free up disk space. If Resume is visible, continue this run; otherwise start a fresh hunt.',
    actions: ['cooldown', 'view-raw'],
  },
  {
    re: /\b403\b.*rate limit|API rate limit exceeded|x-ratelimit-remaining: 0/i,
    title: 'GitHub rate limit hit',
    what: 'GitHub is refusing more search requests for now.',
    cause: 'The run used too much of the available GitHub request budget.',
    impact: 'The hunt may slow down or stop, but saved findings stay available.',
    next: 'Wait a few minutes, then resume or retry when the limit resets.',
    actions: ['view-raw'],
  },
  {
    re: /authentication.*failed|gh auth status.*not logged in|HTTP 401/i,
    title: 'GitHub authentication missing',
    what: 'Repo Hunter could not authenticate with GitHub.',
    cause: 'The `gh` token is missing, expired, or not available to the viewer process.',
    impact: 'Search cannot continue until GitHub access is restored.',
    next: 'Run `gh auth login` in a terminal, then resume if available or start a new hunt.',
    actions: ['view-raw'],
  },
  {
    re: /budget.*exceeded|max-budget|MAX_BUDGET/i,
    title: 'Budget cap reached',
    what: 'The run reached its $10 budget cap.',
    cause: 'The orchestrator spent the allowed provider budget for this hunt.',
    impact: 'Anything found so far is saved; the current hunt will not spend more.',
    next: 'Review the saved findings or start a new hunt with a narrower topic.',
    actions: ['view-raw'],
  },
  {
    re: /SIGTERM|SIGKILL|process.*killed/i,
    title: 'Process was terminated',
    what: 'The orchestrator process was stopped before it finished.',
    cause: 'This can happen from Cmd+Q, a system signal, or a manual kill.',
    impact: 'Files already written remain on disk. The last unfinished step may need to rerun.',
    next: 'Use Resume if it appears; otherwise inspect the run and start a fresh hunt if needed.',
    actions: ['view-raw'],
  },
  {
    re: /ECONNRESET|ETIMEDOUT|fetch failed|network.*error/i,
    title: 'Network blip',
    what: 'A network request did not complete.',
    cause: 'The connection dropped, timed out, or an upstream service failed to respond.',
    impact: 'The hunt may recover automatically. Repeated errors can slow or stop this run.',
    next: 'Let it continue if activity resumes; otherwise pause and retry later.',
    actions: ['view-raw'],
  },
  {
    re: /jq.*error|invalid.*json|JSON.parse/i,
    title: 'A scout returned malformed JSON',
    what: 'A scout returned output Repo Hunter could not parse.',
    cause: 'The scout produced malformed JSON or a partial response.',
    impact: 'That scout output is skipped. Other scouts can still continue.',
    next: 'No action needed unless this repeats across many scouts.',
    actions: ['view-raw'],
  },
  {
    re: /nul byte found|NUL byte|command included NUL byte|CreateProcess.*Rejected/i,
    title: 'Codex rejected one shell command',
    what: 'A Codex subagent tried to run a command containing an invisible NUL character, so Codex blocked that single command.',
    cause: 'This is usually a malformed generated command or copied binary-ish text inside a scout, not a Repo Hunter state failure.',
    impact: 'Checkpointed scouts and candidates remain saved. If the run keeps logging activity, it has recovered and can continue.',
    next: 'Let the run continue. Only resume or restart if the panel goes quiet and the process stops.',
    actions: ['view-raw'],
  },
  {
    re: /agent thread limit reached|collab spawn failed/i,
    title: 'Codex skipped an extra scout',
    what: 'Codex hit its local child-agent limit while trying to launch more parallel scouts.',
    cause: 'The run asked for more simultaneous Codex subagents than the local session would allow.',
    impact: 'Already-running scouts keep working and saved scout files still count. The run may simply use fewer graph-walkers than planned.',
    next: 'No action needed unless the run goes quiet or produces too few candidates.',
    actions: ['view-raw'],
  },
  {
    re: /spawn.*ENOENT|command not found|no such file or directory/i,
    title: 'Missing CLI tool',
    what: 'A required command could not be found.',
    cause: 'The viewer process cannot see one of the needed CLI tools.',
    impact: 'This run cannot continue until the missing tool is available.',
    next: 'Install or expose the missing command, then start a fresh hunt.',
    actions: ['view-raw'],
  },
];

function translateError(rawText) {
  const text = String(rawText || '').slice(0, 800);
  for (const t of ERROR_TRANSLATIONS) {
    if (t.re.test(text)) {
      return {
        title: t.title,
        what: t.what || t.explanation || t.title,
        cause: t.cause || 'The raw message has the technical detail.',
        impact: t.impact || 'The run may need attention before it can continue.',
        next: t.next || 'Open the technical details or retry when ready.',
        actions: t.actions,
      };
    }
  }
  return {
    title: 'Something went wrong',
    what: 'Repo Hunter hit an error it does not recognize yet.',
    cause: 'The raw message has the technical detail.',
    impact: 'The run may need attention before it can continue.',
    next: 'Open technical details, then retry or resume if the viewer offers it.',
    actions: ['view-raw'],
  };
}

// Stable id for an error so duplicates don't pile up. The first 200
// chars of normalized text is enough to dedupe identical recurrences
// without conflating distinct errors that share a prefix.
function errorSignature(rawText) {
  return String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function pushErrorIntoTray(backend, ev) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els || !st || !els.errorTray) return;
  const raw = ev.payload?.text || '';
  const sig = errorSignature(raw);
  if (!sig) return;
  if (st.dismissedErrors.has(sig)) return;
  // Don't double-surface the same exact error.
  if (st.errors.some((e) => e.sig === sig)) return;
  const t = translateError(raw);
  const card = buildErrorCard(backend, { sig, raw, ts: ev.ts, ...t });
  st.errors.push({ sig, ts: ev.ts, raw, ...t, cardEl: card });
  els.errorTray.appendChild(card);
  els.errorTray.hidden = false;
}

function appendErrorSection(card, label, text) {
  if (!text) return;
  const section = document.createElement('div');
  section.className = 'error-card-section';
  const heading = document.createElement('div');
  heading.className = 'error-card-section-label';
  heading.textContent = label;
  section.appendChild(heading);
  const body = document.createElement('div');
  body.className = 'error-card-section-body';
  body.textContent = text;
  section.appendChild(body);
  card.appendChild(section);
}

function buildErrorCard(backend, { sig, raw, ts, title, what, cause, impact, next, actions }) {
  const card = document.createElement('div');
  card.className = 'error-card';
  card.dataset.sig = sig;

  const head = document.createElement('div');
  head.className = 'error-card-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'error-card-title';
  titleEl.textContent = title;
  head.appendChild(titleEl);
  const time = document.createElement('span');
  time.className = 'error-card-time';
  time.textContent = ts ? formatStampHHMM(Date.parse(ts)) : '';
  head.appendChild(time);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'error-card-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.title = 'Dismiss this error for the rest of the run';
  dismiss.textContent = '×';
  dismiss.addEventListener('click', () => dismissError(backend, sig));
  head.appendChild(dismiss);
  card.appendChild(head);

  const body = document.createElement('div');
  body.className = 'error-card-body';
  card.appendChild(body);
  appendErrorSection(body, 'What happened', what || title);
  appendErrorSection(body, 'Likely cause', cause);
  appendErrorSection(body, 'Impact', impact);
  appendErrorSection(body, 'Next', next);

  if (actions?.length) {
    const tray = document.createElement('div');
    tray.className = 'error-card-actions';
    for (const a of actions) {
      if (a === 'view-raw') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'error-card-action';
        btn.textContent = 'technical details';
        const rawEl = document.createElement('pre');
        rawEl.className = 'error-card-raw';
        rawEl.hidden = true;
        rawEl.textContent = raw;
        btn.addEventListener('click', () => {
          const expanded = !rawEl.hidden;
          rawEl.hidden = expanded;
          btn.textContent = expanded ? 'technical details' : 'hide details';
        });
        tray.appendChild(btn);
        // raw element appended after the action tray so it sits below
        card.dataset.hasRaw = '1';
        card.appendChild(tray);
        card.appendChild(rawEl);
        return card;
      } else if (a === 'cooldown') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'error-card-action error-card-action-strong';
        btn.textContent = 'run cooldown';
        btn.title = 'Surface a hint to run the cooldown skill (free disk + kill orphan dev servers).';
        btn.addEventListener('click', () => {
          // No exec from the viewer — the cooldown skill is a Claude Code
          // skill, not a server endpoint. We just leave a clipboard
          // breadcrumb so the user can paste it where it counts.
          copyToClipboard('Run /cooldown to free disk and kill orphan dev servers, then resume the hunt.');
          btn.textContent = 'copied · paste to claude';
        });
        tray.appendChild(btn);
      }
    }
    card.appendChild(tray);
  }

  return card;
}

function dismissError(backend, sig) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  st.dismissedErrors.add(sig);
  st.errors = st.errors.filter((e) => {
    if (e.sig !== sig) return true;
    if (e.cardEl?.parentElement) e.cardEl.parentElement.removeChild(e.cardEl);
    return false;
  });
  if (st.errors.length === 0 && els.errorTray) els.errorTray.hidden = true;
}

// ─── API notice in panel ──────────────────────────────────────────────
//
// When a panel-adjacent API call (start, pause, stop, resume) fails, surface
// the *real* server message — not the bare "400 /api/runs/start" the old
// alert() showed. The notice reuses the error tray's card chrome so it
// looks at home next to actual runtime errors, but it's tagged
// data-kind="api" so styling and dedupe stay separate.
//
// inferApiHint encodes the small recovery hints the user needs at a glance:
// 409 → already running, stop the other first; network → server may be
// down; 5xx → check the server log. Server-provided messages always win —
// the hint is the fallback when the response had nothing useful.
function inferApiHint(err, label) {
  if (err?.network) return 'Is the viewer server running? Check the terminal it was launched from.';
  const status = err?.status;
  if (status === 409) return 'A conflicting run may already be in flight — stop it first, then try again.';
  if (status === 401 || status === 403) return 'Check the viewer credentials, or restart the server with the right env.';
  if (status === 404) return 'The endpoint or run id wasn\'t found by the server.';
  if (status >= 500) return 'Server error — check the viewer\'s terminal log for the stack trace.';
  if (status === 400) return `Re-check the request — the server rejected the ${label.toLowerCase()} payload.`;
  return null;
}

function pushApiNoticeIntoPanel(backend, { label, err }) {
  const els = runPanelEls[backend];
  if (!els || !els.errorTray) {
    // No panel mounted (e.g., start failed before any panel could show).
    // Caller should already have a modal-level fallback for these — but
    // keep a console breadcrumb so we never swallow the error silently.
    console.error(`[api ${label}] no panel to surface error:`, err);
    return;
  }
  const status = err?.status;
  const path = err?.path || '';
  const serverMsg = err?.serverMessage || '';
  const title = `${label} failed${status ? ` · ${status}` : ''}`;
  const what = serverMsg || err?.message || `The ${label.toLowerCase()} request did not complete.`;
  const hint = inferApiHint(err, label);

  const card = document.createElement('div');
  card.className = 'error-card';
  card.dataset.kind = 'api';

  const head = document.createElement('div');
  head.className = 'error-card-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'error-card-title';
  titleEl.textContent = title;
  head.appendChild(titleEl);
  const time = document.createElement('span');
  time.className = 'error-card-time';
  time.textContent = formatStampHHMM(Date.now());
  head.appendChild(time);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'error-card-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.title = 'Dismiss this notice';
  dismiss.textContent = '×';
  dismiss.addEventListener('click', () => {
    card.remove();
    // Hide the tray again when this was the only API notice and there
    // are no real runtime error cards either.
    if (els.errorTray && !els.errorTray.children.length) els.errorTray.hidden = true;
  });
  head.appendChild(dismiss);
  card.appendChild(head);

  const body = document.createElement('div');
  body.className = 'error-card-body';
  card.appendChild(body);
  appendErrorSection(body, 'What happened', what);
  if (path) appendErrorSection(body, 'Endpoint', path);
  if (hint) appendErrorSection(body, 'Next', hint);

  els.errorTray.appendChild(card);
  els.errorTray.hidden = false;
  // Scroll the new card into view inside the tray so it's not silently
  // off-screen below a stack of older errors.
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Wrap a fetch() for a control-button API call (start, pause, stop,
// resume, delete). Surfaces real server errors in the panel — no more
// bare alert() / generic 400 toast — and returns { ok, data } so the
// caller can branch on success without writing its own try/catch.
async function callRunApi(backend, { label, method = 'POST', path, body = null }) {
  const opts = { method };
  if (body != null) {
    opts.headers = { 'Content-Type': 'application/json' };
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  try {
    const data = await api(path, opts);
    return { ok: true, data };
  } catch (err) {
    pushApiNoticeIntoPanel(backend, { label, err });
    return { ok: false, err };
  }
}

// Tiny clipboard helper used by error-tray actions and copy buttons.
// Falls back to a hidden textarea on browsers/contexts where the async
// clipboard API isn't available (rare on a localhost viewer, but cheap
// to keep working everywhere).
function copyToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

// ─── copy buttons (Session 3 features 7 + 8) ──────────────
//
// Two intents, two affordances. "Copy log" hands an LLM-friendly
// serialization of every event in the run buffer (live) or
// run.log (historical). "Copy summary" produces a clean markdown
// digest of the run drawn from the same canonical sources as the
// receipt header. Both fire-and-forget — no modal, just brief
// in-button confirmation that goes back to the original label.
function flashButton(btn, label, durMs = 1400) {
  if (!btn) return;
  const original = btn.textContent;
  btn.textContent = label;
  btn.disabled = true;
  setTimeout(() => {
    btn.textContent = original;
    btn.disabled = false;
  }, durMs);
}

async function copyFullLog(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  const btn = els.copyLog;
  let events = [];
  if (st.mode === 'live' || st.mode === 'paused') {
    // Live path: pull the buffered events directly from the server's
    // /api/runs/current. The local panel has at most the last ~100
    // events but we want all of them.
    try {
      const cur = await api('/api/runs/current');
      const r = cur?.runs?.[backend];
      if (r?.events?.length) events = r.events;
    } catch {}
  }
  if (!events.length && st.runId) {
    // Historical path: read run.log from disk via /api/runs/<ts>/events.
    try {
      const data = await api(`/api/runs/${encodeURIComponent(st.runId)}/events`);
      if (data?.events?.length) events = data.events;
    } catch {}
  }
  if (!events.length) {
    flashButton(btn, 'no events');
    return;
  }
  // Format: structured-events-v1, JSON-per-line. Stable enough for
  // grep/jq + LLM friendly (one event per line, no nesting). The
  // header repeats the on-disk shape so a paste round-trips through
  // parseRunLogToEvents on the server.
  const header =
    `# Repo Hunter run log — ${st.runId || 'unknown'}\n` +
    `# config: backend=${st.config?.backend ?? backend} topic=${st.config?.topic ?? '?'} depth=${st.config?.depth ?? '?'} preset=${st.config?.preset ?? '?'}\n` +
    `# captured: ${new Date().toISOString()}\n` +
    `# format: structured-events-v1\n` +
    `# ------------------------------------------------------------\n`;
  const body = events.map((e) => {
    try { return JSON.stringify(e); } catch { return ''; }
  }).filter(Boolean).join('\n');
  const ok = copyToClipboard(header + body + '\n');
  flashButton(btn, ok ? 'copied' : 'copy failed');
}

function copySummary(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  const btn = els.copySum;
  const md = buildRunSummaryMd(backend, st);
  const ok = copyToClipboard(md);
  flashButton(btn, ok ? 'copied' : 'copy failed');
}

function copyDiagnostic(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  const md = buildRunDiagnosticMd(backend, st);
  const ok = copyToClipboard(md);
  flashButton(els.copyDiag, ok ? 'copied' : 'copy failed');
}

function diagnosticNextAction(st) {
  const firstError = st.errors?.[0];
  if (firstError?.next) return firstError.next;
  if (st.status === 'paused') return 'Resume the run when ready.';
  if (st.status === 'completed') {
    const stats = runGemStats(st);
    if (!stats.written) return 'No gems were written. Broaden the query plan, then start a fresh hunt.';
    if (!stats.synthesisWritten) return 'Review the gems. Synthesis was not written for this run.';
    return 'Review gems and synthesis.';
  }
  if (st.status === 'cancelled') return 'Inspect saved output, then start a fresh hunt if needed.';
  if (st.status === 'errored') return 'Open the error details and retry or resume if available.';
  return 'Keep watching the run panel.';
}

function runMetaForPanel(st) {
  if (!st?.runId) return null;
  if (state.currentRun?.timestamp === st.runId) return state.currentRun;
  return state.runs?.find?.((r) => r.timestamp === st.runId) || null;
}

function runGemStats(st) {
  const meta = runMetaForPanel(st);
  const kept = Number(meta?.gems_kept ?? st?.keptCount ?? 0) || 0;
  const borderline = Number(meta?.gems_borderline ?? 0) || 0;
  const duplicates = Number(meta?.gems_duplicate ?? 0) || 0;
  const manifestCount = Array.isArray(meta?.gems) ? meta.gems.length : null;
  return {
    written: manifestCount ?? (kept + borderline),
    kept,
    borderline,
    duplicates,
    synthesisWritten: !!meta?.synthesis_written,
  };
}

function buildRunDiagnosticMd(backend, st) {
  const cfg = st.config || {};
  const lines = ['# Repo Hunter diagnostic', ''];
  if (st.runId) lines.push(`- Run id: \`${st.runId}\``);
  lines.push(`- Backend: ${cfg.backend ?? backend}`);
  lines.push(`- Status: ${st.status || 'unknown'}`);
  if (cfg.topic) lines.push(`- Topic: ${cfg.topic}`);
  if (st.phase) lines.push(`- ${st.status === 'completed' ? 'Last phase' : 'Current phase'}: ${prettyPhaseName(st.phase)}`);
  const stats = runGemStats(st);
  const scoutCandidates = st.candidates?.length || st.candidatesCount || 0;
  lines.push(`- Gems written: ${stats.written}`);
  lines.push(`- Scout candidates: ${scoutCandidates}`);
  if (stats.duplicates) lines.push(`- Duplicates skipped: ${stats.duplicates}`);
  if (st.startedAt) lines.push(`- Elapsed: ${formatElapsed(Date.now() - new Date(st.startedAt).getTime())}`);
  if (st.cost != null) lines.push(`- Cost: $${Number(st.cost).toFixed(2)}`);
  lines.push('');
  lines.push('## Recent meaningful events', '');
  const recent = (st.recentEvents || []).slice(-RECENT_EVENT_LIMIT);
  if (recent.length) {
    for (const item of recent) lines.push(`- ${formatStampHHMM(item.ts)} - ${item.label}`);
  } else {
    lines.push('- None recorded.');
  }
  lines.push('');
  lines.push('## Errors', '');
  const errors = st.errors || [];
  if (errors.length) {
    for (const err of errors) {
      lines.push(`### ${err.title}`);
      if (err.what) lines.push(`- What happened: ${err.what}`);
      if (err.cause) lines.push(`- Likely cause: ${err.cause}`);
      if (err.impact) lines.push(`- Impact: ${err.impact}`);
      if (err.next) lines.push(`- Next: ${err.next}`);
      lines.push('');
    }
  } else {
    lines.push('- None visible in the run panel.');
    lines.push('');
  }
  lines.push('## Next action', '');
  lines.push(diagnosticNextAction(st));
  lines.push('');
  return lines.join('\n');
}

// Build a markdown summary for sharing or archive. Pulls from the
// same canonical sources that drive the receipt header — runPanelState
// (config, candidatesCount, errors, candidates), per-scout tally,
// phaseHistory. Defensive about missing values; older historical runs
// may have NULL durations or no scout names.
function buildRunSummaryMd(backend, st) {
  const cfg = st.config || {};
  const nick = state.runs?.find?.((r) => r.timestamp === st.runId)?.nickname || null;
  const heading = nick ? `# Run: ${nick}` : (cfg.topic && cfg.topic !== 'skills-hunt' ? `# Run: ${firstPhraseOf(cfg.topic, 60)}` : '# Run');
  const lines = [heading, ''];
  if (st.runId) lines.push(`Run id: \`${st.runId}\``);
  lines.push('');
  lines.push('## Config');
  lines.push('');
  lines.push(`- Backend: ${cfg.backend ?? backend}`);
  if (cfg.topic) lines.push(`- Topic: ${cfg.topic}`);
  if (cfg.depth)  lines.push(`- Depth: ${cfg.depth}`);
  if (cfg.preset) lines.push(`- Preset: ${cfg.preset}`);
  lines.push('');
  lines.push('## Stats');
  lines.push('');
  const stats = runGemStats(st);
  const scoutCandidates = st.candidates?.length || st.candidatesCount || 0;
  const errors = (st.errors?.length || 0) + (st.dismissedErrors?.size || 0);
  const dur = st.completionPayload?.durationMs;
  lines.push(`- Gems written: ${stats.written}`);
  lines.push(`- Scout candidates: ${scoutCandidates}`);
  if (stats.duplicates) lines.push(`- Duplicates skipped: ${stats.duplicates}`);
  lines.push(`- Errors raised: ${errors}`);
  if (dur) lines.push(`- Run duration: ${formatScoutDuration(dur) || `${Math.round(dur / 1000)}s`}`);
  if (st.cost != null) lines.push(`- Cost: $${Number(st.cost).toFixed(2)}`);
  lines.push('');
  if (st.phaseHistory?.length) {
    lines.push('## Phase timings');
    lines.push('');
    const startedAt = (p) => st.phaseHistory.find((e) => e.phase === p && e.status === 'started')?.ts;
    const doneAt    = (p) => st.phaseHistory.find((e) => e.phase === p && e.status === 'done')?.ts;
    const seen = new Set();
    for (const e of st.phaseHistory) {
      if (e.status !== 'done' || seen.has(e.phase)) continue;
      seen.add(e.phase);
      const start = startedAt(e.phase);
      const done = doneAt(e.phase);
      const ms = (start && done) ? (Date.parse(done) - Date.parse(start)) : null;
      lines.push(`- ${prettyPhaseName(e.phase)}: ${ms ? formatScoutDuration(ms) || `${Math.round(ms / 1000)}s` : 'done'}`);
    }
    lines.push('');
  }
  if (st.findsByScout?.size) {
    lines.push('## Per-scout finds');
    lines.push('');
    const rows = [...st.findsByScout.entries()].sort((a, b) => b[1] - a[1]);
    for (const [scout, n] of rows) {
      lines.push(`- ${scout}: ${n}`);
    }
    lines.push('');
  }
  if (st.candidates?.length) {
    lines.push('## Findings');
    lines.push('');
    for (const c of st.candidates) {
      const conf = c.confidence != null ? ` · conf ${fmtConf(c.confidence)}` : '';
      const sig = c.scout ? ` · via ${c.scout}` : '';
      const head = c.headline ? ` — ${c.headline}` : '';
      lines.push(`- **${c.repo}**${head}${conf}${sig}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Resolves a chip click. Two paths:
//   1. The chip has a corresponding log row (live or rehydrated) →
//      scroll it into view and focus it briefly.
//   2. The run is finished + viewing the gem list → drill into the
//      candidate's detail (best-effort match against the run's gems).
function navigateToChip(backend, idx) {
  const st = runPanelState[backend];
  const c = st?.candidates?.[idx];
  if (!c) return;
  // Always reveal in the log first; expanding any clusters in the way.
  scrollLogToRow(backend, c.rowEl);
  navigateToCandidate(backend, { payload: { source_key: c.sourceKey, repo: c.repo } });
}

function scrollLogToRow(backend, row) {
  if (!row) return;
  const log = runPanelEls[backend]?.log;
  if (!log || !log.contains(row)) return;
  // If the current density hides this event, switch to the quietest layer
  // that includes it. Recent-event clicks should land somewhere visible.
  const showIn = row.dataset.showIn || '';
  if (getComputedStyle(row).display === 'none' && showIn) {
    const layer =
      showIn.includes('focus') ? 'focus'
      : showIn.includes('balance') ? 'balance'
      : 'full';
    setLogLayer(backend, layer);
  }
  // If the row is inside a folded cluster, expand it first so the
  // scroll target is actually visible.
  const clusterId = row.dataset.clusterId;
  if (clusterId && row.classList.contains('cluster-member') && !row.classList.contains('is-expanded')) {
    const summary = log.querySelector(`.log-row.cluster-summary[data-cluster-id="${clusterId}"]`);
    if (summary) summary.click();
  }
  if (clusterId && row.classList.contains('transient-member') && !row.classList.contains('is-expanded')) {
    const summary = log.querySelector(`.log-row.transient-summary[data-cluster-id="${clusterId}"]`);
    if (summary) summary.click();
  }
  const scoutGroupId = row.dataset.scoutGroupId;
  if (scoutGroupId && row.classList.contains('scout-member') && !row.classList.contains('is-expanded')) {
    const summary = log.querySelector(`.log-row.scout-summary[data-scout-group-id="${scoutGroupId}"]`);
    if (summary) summary.click();
  }
  // Brief flash so the eye finds the row after the scroll lands.
  row.classList.add('log-row-flash');
  setTimeout(() => row.classList.remove('log-row-flash'), 1400);
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// Click-to-detail behaviour for a finding row or chip. When the run is
// active, we route the user to the run page's gem list (state.currentRunId
// is set + state.view = 'findings'). When a matching gem is found by
// source_key, we open its detail; otherwise we just surface the findings
// view.
async function navigateToCandidate(backend, ev) {
  const p = ev?.payload || {};
  const st = runPanelState[backend];
  const runId = st?.runId;
  if (!runId) return;
  // Switch to findings view scoped to this run if we aren't already.
  try {
    if (state.currentRunId !== runId) {
      await loadRun(runId, { autoSynthesis: false });
    } else if (state.view !== 'findings') {
      setView('findings');
      renderGemList(state.currentRun?.gems || [], { context: 'findings' });
    }
  } catch {}
  // Try to drill into the matching gem's detail by source_key.
  const sk = p.source_key;
  if (!sk) return;
  const card = document.querySelector(`#gem-list .gem-card[data-source-key="${cssEscape(sk)}"]`);
  if (card) {
    selectGemFromCard(card);
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

// renderPhaseRibbon paints the named-phases strip from canonical state.
// Each phase is in one of three states: future (dim, dotted), active
// (filled), done (checked). Step 2.1 adds a per-phase elapsed badge:
// for `done` phases it's the wall-clock between started and done; for
// the `active` phase it's a live running counter. `title` carries the
// hover-expansion details (events/errors when we have them).
function renderPhaseRibbon(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els || !st) return;
  // Skip the ribbon for "quick" runs that only execute setup + wave1 — the
  // five-step strip would mostly be future-state and feel misleading.
  const order = phaseOrderForState(st);

  const startedAtFor = (phase) =>
    (st.phaseHistory || []).find((e) => e.phase === phase && e.status === 'started')?.ts;
  const doneAtFor = (phase) =>
    (st.phaseHistory || []).find((e) => e.phase === phase && e.status === 'done')?.ts;
  const completed = new Set(
    (st.phaseHistory || []).filter((e) => e.status === 'done').map((e) => e.phase)
  );
  const now = Date.now();
  const html = [];
  order.forEach((phase, i) => {
    let state = 'future';
    if (completed.has(phase)) state = 'done';
    else if (st.phase === phase) state = 'active';
    if (i) html.push(`<span class="ribbon-arrow">›</span>`);
    let elapsedHtml = '';
    let hoverTitle = '';
    if (state === 'done') {
      const start = startedAtFor(phase);
      const done = doneAtFor(phase);
      if (start && done) {
        const ms = Date.parse(done) - Date.parse(start);
        if (Number.isFinite(ms) && ms >= 0) {
          elapsedHtml = `<span class="ribbon-phase-elapsed">${escapeHtml(formatElapsed(ms))}</span>`;
          hoverTitle = `${prettyPhaseName(phase)} · ${formatElapsed(ms)} · done`;
        }
      }
    } else if (state === 'active') {
      const start = startedAtFor(phase);
      if (start) {
        const ms = now - Date.parse(start);
        if (Number.isFinite(ms) && ms >= 0) {
          elapsedHtml = `<span class="ribbon-phase-elapsed" data-running="true">${escapeHtml(formatElapsed(ms))}</span>`;
          hoverTitle = `${prettyPhaseName(phase)} · running ${formatElapsed(ms)}`;
        }
      } else {
        hoverTitle = `${prettyPhaseName(phase)} · active`;
      }
    } else {
      hoverTitle = `${prettyPhaseName(phase)} · waiting`;
    }
    const titleAttr = hoverTitle ? ` title="${escapeHtml(hoverTitle)}"` : '';
    html.push(
      `<span class="ribbon-phase" data-state="${state}" role="listitem"${titleAttr}>${escapeHtml(prettyPhaseName(phase))}${elapsedHtml}</span>`
    );
  });
  els.ribbon.innerHTML = html.join('');
  els.ribbon.hidden = false;
}

// ─── Step 3.3 — Timeline scrubber + session pin ───────────────────────
//
// Two log-navigation surfaces. The scrubber is a thin time track fused
// with the phase ribbon — the ribbon answers "which named phase are we
// in?", the scrubber answers "what does the moment-by-moment shape of
// the run look like?". Drag/click on the track scrolls the log to the
// row closest to that wall-clock time. Phase boundaries appear as small
// vertical ticks; the session pin (if set) appears as a small notch.
// The track stays hidden until the run is mature (elapsed ≥ 60s) so
// short hunts don't carry empty chrome.
//
// The session pin is a single "since-this-point" mark per panel. Lock
// from Step 3.1: one pin, not many. Click the time-gutter timestamp of
// any row to set/clear the pin; or hit "pin here" in the panel-bar to
// pin the top-most visible row. The pin bar surfaces a "since pin"
// toggle that filters the log to rows newer than the pin — the "I
// stepped away, what's new since?" workflow.

const SCRUBBER_ARM_MS = 60 * 1000;

function scrubberRange(st) {
  if (!st || !st.startedAt) return null;
  const start = Date.parse(st.startedAt);
  if (!Number.isFinite(start)) return null;
  const live = (st.status === 'running' || st.status === 'paused');
  const last = Math.max(st.lastEventTsMs || 0, live ? Date.now() : 0);
  const end = Math.max(start + 1, last || (start + 1));
  return { start, end };
}

function shouldArmScrubber(st) {
  const range = scrubberRange(st);
  if (!range) return false;
  return (range.end - range.start) >= SCRUBBER_ARM_MS;
}

function renderTimelineScrubber(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els || !els.scrubber || !st) return;
  // Hide entirely for idle panels or historical runs that never produced
  // an end timestamp. The phase ribbon is still meaningful on its own.
  if (!st.runId || !st.startedAt) {
    els.scrubber.hidden = true;
    return;
  }
  // Once armed (elapsed crossed 60s) stay armed for the panel session.
  if (!st.scrubberArmed && shouldArmScrubber(st)) st.scrubberArmed = true;
  if (!st.scrubberArmed) {
    els.scrubber.hidden = true;
    return;
  }
  els.scrubber.hidden = false;

  const range = scrubberRange(st);
  if (!range) return;
  const { start, end } = range;
  const span = Math.max(1, end - start);

  // Phase ticks — small vertical marks at each phase-start boundary.
  if (els.scrubberPhaseTicks) {
    const order = phaseOrderForState(st);
    const ticks = [];
    for (const phase of order) {
      const tsIso = (st.phaseHistory || []).find((e) => e.phase === phase && e.status === 'started')?.ts;
      if (!tsIso) continue;
      const t = Date.parse(tsIso);
      if (!Number.isFinite(t) || t < start || t > end) continue;
      const pct = ((t - start) / span) * 100;
      const label = `${prettyPhaseName(phase)} · ${formatStampHHMMSS(t)}`;
      ticks.push(
        `<span class="scrubber-phase-tick" style="left:${pct.toFixed(3)}%" data-phase="${escapeHtml(phase)}" title="${escapeHtml(label)}"></span>`
      );
    }
    els.scrubberPhaseTicks.innerHTML = ticks.join('');
  }

  // Pin marker — visible only when a pin is set within the current range.
  if (els.scrubberPin) {
    if (st.pinTs != null && st.pinTs >= start && st.pinTs <= end) {
      const pct = ((st.pinTs - start) / span) * 100;
      els.scrubberPin.style.left = `${pct.toFixed(3)}%`;
      els.scrubberPin.hidden = false;
      els.scrubberPin.title = `Pinned at ${formatStampHHMMSS(st.pinTs)}`;
    } else {
      els.scrubberPin.hidden = true;
    }
  }

  // Thumb position: derived from the topmost visible row's timestamp.
  // Falls back to the right edge (live tail) when no row is in view yet.
  if (els.scrubberThumb && els.scrubberTrack) {
    let thumbTs = end;
    const topRow = topmostVisibleLogRow(backend);
    const rowTs = topRow ? Number(topRow.dataset.ts) : NaN;
    if (Number.isFinite(rowTs)) thumbTs = Math.max(start, Math.min(end, rowTs));
    const pct = ((thumbTs - start) / span) * 100;
    els.scrubberThumb.style.left = `${pct.toFixed(3)}%`;
    els.scrubberTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
    els.scrubberTrack.setAttribute('aria-valuetext',
      `${formatStampHHMMSS(thumbTs)} (${Math.round(pct)}%)`);
  }
}

// Topmost row currently inside the log's viewport. Used to keep the
// scrubber thumb honest as the user free-scrolls the log — the log is
// the source of truth for "where am I?", the scrubber visualises it.
function topmostVisibleLogRow(backend) {
  const els = runPanelEls[backend];
  if (!els?.log) return null;
  const log = els.log;
  const logTop = log.getBoundingClientRect().top;
  const rows = log.querySelectorAll('.log-row');
  let best = null;
  for (const row of rows) {
    if (getComputedStyle(row).display === 'none') continue;
    const r = row.getBoundingClientRect();
    if (r.bottom >= logTop - 1) { best = row; break; }
  }
  return best;
}

// Convert an x position inside the track into a wall-clock ms.
function scrubberPxToTs(backend, clientX) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  const range = scrubberRange(st);
  if (!els?.scrubberTrack || !range) return null;
  const rect = els.scrubberTrack.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return Math.round(range.start + frac * (range.end - range.start));
}

// Scroll the log so the first row at-or-after `ts` is roughly centered.
// Returns the row we settled on (or null when no rows match the range).
function jumpLogToTime(backend, ts) {
  const els = runPanelEls[backend];
  if (!els?.log || !Number.isFinite(ts)) return null;
  const rows = els.log.querySelectorAll('.log-row');
  let target = null;
  let lastBefore = null;
  for (const row of rows) {
    if (getComputedStyle(row).display === 'none') continue;
    const rowTs = Number(row.dataset.ts);
    if (!Number.isFinite(rowTs)) continue;
    if (rowTs >= ts) { target = row; break; }
    lastBefore = row;
  }
  // If the time is past every row (run hasn't reached there yet for live)
  // settle on the last visible row so the thumb still moves and the user
  // sees the tail rather than scrolling to "nowhere".
  if (!target) target = lastBefore;
  if (!target) return null;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // Flash the destination row briefly so the eye lands.
  target.classList.add('scrubber-jump-target');
  setTimeout(() => target.classList.remove('scrubber-jump-target'), 1400);
  return target;
}

function updateScrubberTooltip(backend, clientX, hidden = false) {
  const els = runPanelEls[backend];
  if (!els?.scrubberTooltip || !els?.scrubberTrack) return;
  if (hidden) { els.scrubberTooltip.hidden = true; return; }
  const ts = scrubberPxToTs(backend, clientX);
  if (ts == null) { els.scrubberTooltip.hidden = true; return; }
  const rect = els.scrubberTrack.getBoundingClientRect();
  const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
  els.scrubberTooltip.hidden = false;
  els.scrubberTooltip.style.left = `${pct.toFixed(3)}%`;
  els.scrubberTooltip.textContent = formatStampHHMMSS(ts);
}

function setupScrubberHandlers(backend) {
  const els = runPanelEls[backend];
  if (!els?.scrubberTrack) return;
  const track = els.scrubberTrack;
  let dragging = false;

  const handleAt = (clientX) => {
    const ts = scrubberPxToTs(backend, clientX);
    if (ts == null) return;
    jumpLogToTime(backend, ts);
    // Manually nudge the thumb to the requested position so the user
    // sees instant feedback even before scroll lands and the heartbeat
    // tick re-renders.
    if (els.scrubberThumb) {
      const rect = track.getBoundingClientRect();
      const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
      els.scrubberThumb.style.left = `${pct.toFixed(3)}%`;
    }
    updateScrubberTooltip(backend, clientX);
  };

  track.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    track.classList.add('scrubber-dragging');
    handleAt(e.clientX);
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    handleAt(e.clientX);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    track.classList.remove('scrubber-dragging');
    updateScrubberTooltip(backend, 0, true);
  });
  track.addEventListener('mousemove', (e) => {
    if (dragging) return;
    updateScrubberTooltip(backend, e.clientX);
  });
  track.addEventListener('mouseleave', () => {
    if (dragging) return;
    updateScrubberTooltip(backend, 0, true);
  });

  // Keyboard nudges — arrow keys step the thumb in 2%/5% increments so
  // the scrubber stays operable when the panel has focus but mouse is
  // not the active modality.
  track.addEventListener('keydown', (e) => {
    const st = runPanelState[backend];
    const range = scrubberRange(st);
    if (!range) return;
    const span = range.end - range.start;
    const cur = Number(track.getAttribute('aria-valuenow')) || 0;
    let next = cur;
    if (e.key === 'ArrowLeft')        next = Math.max(0, cur - (e.shiftKey ? 10 : 2));
    else if (e.key === 'ArrowRight')  next = Math.min(100, cur + (e.shiftKey ? 10 : 2));
    else if (e.key === 'Home')        next = 0;
    else if (e.key === 'End')         next = 100;
    else return;
    e.preventDefault();
    const ts = range.start + (next / 100) * span;
    jumpLogToTime(backend, ts);
  });
}

// ── Session pin: a single "since-this-point" mark per panel session ──

function togglePin(backend, row) {
  if (!row) return;
  const st = runPanelState[backend];
  if (!st) return;
  const ts = Number(row.dataset.ts);
  if (!Number.isFinite(ts)) return;
  // Click the already-pinned row's time gutter again → clear the pin.
  if (st.pinRowEl === row) {
    clearPin(backend);
    return;
  }
  setPin(backend, ts, row);
}

function setPin(backend, ts, rowEl) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  if (st.pinRowEl) st.pinRowEl.classList.remove('log-row-pinned');
  st.pinTs = Number.isFinite(ts) ? Math.round(ts) : null;
  st.pinRowEl = rowEl || null;
  if (rowEl) rowEl.classList.add('log-row-pinned');
  applyPinFilterToLog(backend);
  renderPinBar(backend);
  renderTimelineScrubber(backend);
  refreshLogSearchAfterMutation(backend);
}

function clearPin(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  if (st.pinRowEl) st.pinRowEl.classList.remove('log-row-pinned');
  st.pinTs = null;
  st.pinRowEl = null;
  st.pinFilterActive = false;
  applyPinFilterToLog(backend);
  renderPinBar(backend);
  renderTimelineScrubber(backend);
  refreshLogSearchAfterMutation(backend);
}

// Apply / remove the "before pin" class on every row in the log. The
// CSS rule for [data-pin-filter="on"] hides rows carrying the class.
// Called on pin change AND on the scout filter recompute so the two
// filters compose cleanly.
function applyPinFilterToLog(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els?.log) return;
  const pinTs = st.pinTs;
  if (els.log) {
    if (st.pinFilterActive && pinTs != null) {
      els.log.dataset.pinFilter = 'on';
    } else {
      delete els.log.dataset.pinFilter;
    }
  }
  if (pinTs == null) {
    for (const row of els.log.querySelectorAll('.log-row.before-pin')) {
      row.classList.remove('before-pin');
    }
    return;
  }
  for (const row of els.log.querySelectorAll('.log-row')) {
    const ts = Number(row.dataset.ts);
    if (Number.isFinite(ts) && ts < pinTs) row.classList.add('before-pin');
    else row.classList.remove('before-pin');
  }
}

function renderPinBar(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els?.pinBar) return;
  if (st.pinTs == null) {
    els.pinBar.hidden = true;
    if (els.pinBarToggle) {
      els.pinBarToggle.setAttribute('aria-pressed', 'false');
      els.pinBarToggle.textContent = 'since pin';
    }
    return;
  }
  els.pinBar.hidden = false;
  if (els.pinBarTime) els.pinBarTime.textContent = formatStampHHMMSS(st.pinTs);
  if (els.pinBarToggle) {
    els.pinBarToggle.setAttribute('aria-pressed', String(!!st.pinFilterActive));
    els.pinBarToggle.textContent = st.pinFilterActive ? 'show all' : 'since pin';
  }
}

function togglePinFilter(backend) {
  const st = runPanelState[backend];
  if (!st || st.pinTs == null) return;
  st.pinFilterActive = !st.pinFilterActive;
  applyPinFilterToLog(backend);
  renderPinBar(backend);
  refreshLogSearchAfterMutation(backend);
}

// "Pin here" toolbar button — pins the top-most visible log row. Useful
// when the user has scrolled mid-log and doesn't want to hunt for a
// stamped timestamp to click. No-op when no rows are visible.
function pinTopVisible(backend) {
  const row = topmostVisibleLogRow(backend);
  if (!row) return;
  const ts = Number(row.dataset.ts);
  if (!Number.isFinite(ts)) return;
  setPin(backend, ts, row);
}

// Plain-English headline derivation. Keys off run state (phase + scout
// counter + last event type) — never the latest log line. Updates only on
// real state changes so the line doesn't flicker per event.
function deriveStatusText(st) {
  if (!st || !st.runId) return '';
  if (st.status === 'paused')     return 'Paused — click Resume to continue';
  if (st.status === 'cancelled')  return 'Hunt stopped';
  if (st.status === 'completed')  return 'Hunt complete';
  if (st.status === 'errored')    return 'Hunt errored';
  if (st.status === 'cap-stopped') return 'Auto-stopped at cost cap';
  const phase = st.phase;
  const scouts = st.scoutsInFlight || 0;
  if (phase === 'setup')                  return 'Setting up the hunt…';
  if (phase === 'wave1')                  return scouts ? `Wave 1 hunters out — ${scouts} working` : 'Wave 1 hunters working';
  if (phase === 'wave2_refined')          return scouts ? `Wave 2 refined — ${scouts} hunters working` : 'Wave 2 refined queries running';
  if (phase === 'wave2_walkers')          return scouts ? `Wave 2 walkers exploring — ${scouts} out` : 'Wave 2 walkers exploring repos';
  if (phase === 'wave3')                  return scouts ? `Wave 3 deep walkers — ${scouts} out` : 'Wave 3 deep walkers running';
  if (phase === 'final_eval')             return 'Evaluating candidates and writing gems';
  if (phase === 'synthesis')              return 'Synthesizing meta-patterns';
  if (scouts)                              return `${scouts} scout${scouts === 1 ? '' : 's'} out`;
  return 'Hunt running';
}

// computeSpendVelocity — returns $/min averaged across the last ~60s of
// `result` events, or null when we don't have enough samples to project.
// Uses cumulative-cost deltas (not per-sample deltas) so a single late
// sample doesn't blip the number; needs at least two samples spanning
// 10+ seconds before reporting (otherwise we'd extrapolate from one event).
function computeSpendVelocity(st) {
  const samples = (st?.costSamples || []).filter(Boolean);
  if (samples.length < 2) return null;
  const now = Date.now();
  const window = samples.filter((s) => now - s.ts < 60_000);
  if (window.length < 2) return null;
  const first = window[0];
  const last = window[window.length - 1];
  const dt = (last.ts - first.ts) / 1000;
  if (dt < 10) return null;
  const dCost = last.cost - first.cost;
  if (!Number.isFinite(dCost) || dCost < 0) return null;
  return (dCost / dt) * 60;
}

// formatEtaRange — render a "4–11 min based on N similar runs" hint from
// the percentile fields stored on st.eta. Returns null when sample N is
// too small for a believable interval (we don't want to over-trust two runs).
function formatEtaRange(eta) {
  if (!eta || !Number.isFinite(eta.sampleN) || eta.sampleN < 3) return null;
  if (!Number.isFinite(eta.p25Ms) || !Number.isFinite(eta.p75Ms)) return null;
  const lo = Math.max(1, Math.round(eta.p25Ms / 60000));
  const hi = Math.max(lo, Math.round(eta.p75Ms / 60000));
  return lo === hi ? `~${lo} min` : `${lo}–${hi} min`;
}

// renderStatusRow paints headline + heartbeat + scouts + vitals.
function renderStatusRow(backend) {
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els || !st) return;
  // Headline + optional ETA suffix (live mode only — historical runs already
  // know their total duration). The "based on N" badge is the user-visible
  // sample-size signal asked for in the brief.
  const headline = deriveStatusText(st);
  const etaText = (st.mode === 'live' && st.status === 'running')
    ? formatEtaRange(st.eta) : null;
  if (etaText) {
    const badge = ` · ETA ${etaText} (n=${st.eta.sampleN})`;
    els.statusText.textContent = headline + badge;
  } else {
    els.statusText.textContent = headline;
  }
  if (els.activity) els.activity.textContent = activityTextFor(st);
  renderPhaseSummary(backend);
  // Vitals strip — drawn from canonical sources only.
  const elapsed = st.startedAt ? Date.now() - new Date(st.startedAt).getTime() : 0;
  // Spend velocity: $/min averaged across the last 60s. Hidden when we
  // don't yet have enough samples — better than misleading.
  const velocity = computeSpendVelocity(st);
  const velocityHtml = (velocity != null)
    ? `<span class="vital velocity" title="Avg spend across the last 60s"><span class="vital-label">$/min</span><span class="vital-value">$${velocity.toFixed(2)}</span></span>`
    : '';
  // Cap progress: cost spent vs the operative cap. Step 2.3 added a
  // user-settable soft cap (st.costCapUsd) that fires the auto-stop; when
  // set, that's what the bar tracks toward. When unset, we fall back to
  // the BudgetTracker's hard_cap_usd so the bar still shows budget burn.
  // Clicking the vital while live opens an inline prompt to edit the soft
  // cap (or set one when none exists).
  const softCap = Number(st.costCapUsd);
  const hardCap = Number(st.budget?.hard_cap_usd) || null;
  const cap = (Number.isFinite(softCap) && softCap > 0) ? softCap : hardCap;
  const isSoft = (Number.isFinite(softCap) && softCap > 0);
  const spent = Number(st.budget?.total_spent_usd ?? st.cost) || 0;
  const isLive = (st.mode === 'live' && st.status === 'running');
  let capHtml = '';
  if (cap != null && cap > 0) {
    const pct = Math.min(100, Math.max(0, Math.round((spent / cap) * 100)));
    const zone = pct >= 95 ? 'critical' : pct >= 80 ? 'warn' : 'ok';
    const title = isSoft
      ? `Soft cap (auto-stop) — spent $${spent.toFixed(2)} of $${cap.toFixed(2)}${isLive ? ' · click to edit' : ''}`
      : `Spent $${spent.toFixed(2)} of the $${cap.toFixed(0)} run cap${isLive ? ' · click to add a soft cap' : ''}`;
    capHtml = `<span class="vital cap" data-zone="${zone}" data-soft="${isSoft}" data-clickable="${isLive}" title="${title}" role="${isLive ? 'button' : 'group'}" tabindex="${isLive ? '0' : '-1'}"><span class="vital-label">cap</span><span class="vital-bar" aria-hidden="true"><span class="vital-bar-fill" style="width:${pct}%"></span></span><span class="vital-value">${pct}%</span></span>`;
  } else if (isLive) {
    // No cap at all yet — still surface a clickable affordance so the
    // captain can set one mid-run without digging through menus.
    capHtml = `<span class="vital cap" data-clickable="true" title="Click to add a soft auto-stop cap" role="button" tabindex="0"><span class="vital-label">cap</span><span class="vital-value">add</span></span>`;
  }
  // GitHub search rate-limit — fetched server-side every 30s; null until
  // the first poll completes. Display goes amber under 100 and red under 10.
  const gh = st.ghRateLimit?.search;
  let ghHtml = '';
  if (gh && Number.isFinite(gh.remaining) && Number.isFinite(gh.limit)) {
    const zone = gh.remaining <= 10 ? 'critical' : gh.remaining <= 100 ? 'warn' : 'ok';
    const resetSec = Math.max(0, (gh.reset * 1000 - Date.now()) / 1000);
    const resetLabel = resetSec > 60 ? `${Math.ceil(resetSec / 60)} min` : `${Math.ceil(resetSec)}s`;
    ghHtml = `<span class="vital gh" data-zone="${zone}" title="GitHub search remaining — resets in ${resetLabel}"><span class="vital-label">gh</span><span class="vital-value">${gh.remaining}/${gh.limit}</span></span>`;
  }
  const vitals = [
    st.scoutsInFlight !== null
      ? `<span class="vital scouts" data-zero="${st.scoutsInFlight === 0}"><span class="vital-label">scouts</span><span class="vital-value">${st.scoutsInFlight}</span></span>`
      : '',
    `<span class="vital elapsed"><span class="vital-label">elapsed</span><span class="vital-value">${formatElapsed(elapsed)}</span></span>`,
    st.cost != null
      ? `<span class="vital cost"><span class="vital-label">cost</span><span class="vital-value">$${st.cost.toFixed(2)}</span></span>`
      : '',
    velocityHtml,
    capHtml,
    ghHtml,
    `<span class="vital candidates"><span class="vital-label">found</span><span class="vital-value">${st.candidatesCount || 0}</span></span>`,
  ].filter(Boolean).join('');
  els.vitals.innerHTML = vitals;
  // Heartbeat state. Live mode only.
  let nextHeartbeat;
  if (st.mode === 'live' && st.status === 'running') {
    const silent = Date.now() - st.lastEventAt;
    if (silent < 30_000)       nextHeartbeat = 'alive';
    else if (silent < 120_000) nextHeartbeat = 'quiet';
    else                       nextHeartbeat = 'silent';
  } else if (st.mode === 'paused' || st.status === 'paused') {
    nextHeartbeat = 'paused';
  } else {
    nextHeartbeat = 'idle';
  }
  els.heartbeat.dataset.state = nextHeartbeat;
  // Step 2.3 — quiet detector. Fire the inline notice on the quiet→silent
  // transition AND only if no candidates have landed. Auto-clear handled in
  // handleStreamEvent when the first candidate arrives.
  if (nextHeartbeat !== st.heartbeatState) {
    if (nextHeartbeat === 'silent'
        && st.heartbeatState === 'quiet'
        && (st.candidatesCount || 0) === 0
        && !st.quietNoticeShown) {
      injectQuietNotice(backend);
    }
    st.heartbeatState = nextHeartbeat;
  }
}

function formatElapsed(ms) {
  if (!ms || ms < 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m < 60) return `${m}m${sec ? ' ' + sec + 's' : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

// ─── Step 2.3 — during-run guardrail helpers ─────────────────
//
// Three small surfaces, all read-only against canonical state:
//   - openCostCapEditor: mid-run cap edit via the existing soft-cap endpoint.
//   - injectQuietNotice / clearQuietNotice: quiet→silent inline explainer.
//   - bumpNoteworthy / renderNoteworthyChip: collapsed-bar new-events chip.

async function openCostCapEditor(backend) {
  const st = runPanelState[backend];
  if (!st || st.mode !== 'live' || st.status !== 'running') return;
  const cur = (st.costCapUsd != null) ? String(st.costCapUsd) : '';
  // window.prompt is the smallest move that fits the in-panel feel — the
  // proper inline editor lands later if this turns out to be a hot path.
  // Blank or "0" or "off" clears the cap. The server still enforces the
  // hard cap independently, so a cleared soft cap is genuinely "no soft
  // stop, hard cap as before" — never "no protection at all".
  const raw = window.prompt(
    'Soft auto-stop ($). Leave blank to clear; the preset hard cap still applies.',
    cur,
  );
  if (raw === null) return; // user cancelled
  const trimmed = raw.trim();
  let next = null;
  if (trimmed !== '' && trimmed.toLowerCase() !== 'off') {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) {
      // Silent reject — telling the user via the same prompt window would
      // close it; opening a second prompt is uglier than a no-op + console.
      console.warn('[cap edit] ignored non-positive value:', trimmed);
      return;
    }
    next = n;
  }
  try {
    const data = await api(`/api/runs/current/cost-cap?backend=${encodeURIComponent(backend)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ costCapUsd: next }),
    });
    if (data && Object.prototype.hasOwnProperty.call(data, 'costCapUsd')) {
      st.costCapUsd = data.costCapUsd ?? null;
    } else {
      st.costCapUsd = next;
    }
    renderStatusRow(backend);
  } catch (e) {
    console.warn('[cap edit] failed:', e);
  }
}

function injectQuietNotice(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els?.log || !st) return;
  if (st.quietNoticeShown) return;
  const topic = (st.config?.topic || 'this topic').trim();
  const row = document.createElement('div');
  row.className = 'log-row notice-quiet';
  row.dataset.eventType = 'notice';
  row.dataset.state = 'muted';
  row.dataset.showIn = 'focus'; // appears at every density
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = formatStampHHMM(Date.now());
  row.appendChild(time);
  const stripe = document.createElement('span');
  stripe.className = 'log-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  row.appendChild(stripe);
  const content = document.createElement('span');
  content.className = 'log-content';
  content.textContent = `Scouts searching for "${topic}", nothing matching yet — try broadening the topic or lowering the confidence threshold.`;
  row.appendChild(content);
  els.log.appendChild(row);
  st.quietNoticeShown = true;
  st.quietNoticeRow = row;
}

function clearQuietNotice(backend) {
  const st = runPanelState[backend];
  if (!st || !st.quietNoticeRow) return;
  const row = st.quietNoticeRow;
  if (row.parentElement) row.parentElement.removeChild(row);
  st.quietNoticeRow = null;
}

// Bump the noteworthy counter and re-render the chip. Safe to call from
// any event handler; renderNoteworthyChip ignores increments while the
// panel is expanded (those events are already in view).
function bumpNoteworthy(backend, n = 1) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els?.root) return;
  if (!els.root.classList.contains('collapsed')) return;
  st.noteworthyCount = (st.noteworthyCount || 0) + n;
  renderNoteworthyChip(backend);
}

function renderNoteworthyChip(backend) {
  const els = runPanelEls[backend];
  const st  = runPanelState[backend];
  if (!els?.noteworthy || !st) return;
  const count = st.noteworthyCount || 0;
  const collapsed = els.root.classList.contains('collapsed');
  // Hide the chip whenever the panel is open OR there's nothing to surface.
  // Expanding the panel zeroes the count via the toggle handler, so the
  // count-only check would be enough — the collapsed gate is belt-and-braces
  // for the rare path where the panel transitions back into view without
  // running through the toggle (status reconcile, page nav).
  if (!collapsed || count === 0) {
    els.noteworthy.hidden = true;
    return;
  }
  els.noteworthy.hidden = false;
  if (els.noteworthyCountEl) els.noteworthyCountEl.textContent = String(count);
  els.noteworthy.title = `${count} new event${count === 1 ? '' : 's'} since you collapsed the panel — click to expand`;
}

// Detect noteworthy event additions during a streamed event. Called from
// handleStreamEvent after the per-type bookkeeping has already updated
// st.candidatesCount / st.errors.length / etc., so the comparison is
// against the previous "noteworthy seen" snapshot. Status changes are
// handled separately at handleStreamDone time.
function captureNoteworthyFromEvent(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els?.root) return;
  const collapsed = els.root.classList.contains('collapsed');
  // Track seenCandidates/seenErrors even when expanded so the next collapse
  // does not surface backlog from events the user already saw live.
  const curCands  = st.candidatesCount || 0;
  const curErrors = (st.errors || []).length;
  const newCands  = Math.max(0, curCands  - (st.noteworthySeenCandidates || 0));
  const newErrors = Math.max(0, curErrors - (st.noteworthySeenErrors || 0));
  st.noteworthySeenCandidates = curCands;
  st.noteworthySeenErrors     = curErrors;
  if (!collapsed) return;
  if (newCands + newErrors > 0) bumpNoteworthy(backend, newCands + newErrors);
}

// Heartbeat tick — re-renders every status row once a second so the
// elapsed counter, heartbeat color, and silent-detection thresholds stay
// honest without depending on event arrival.
setInterval(() => {
  for (const backend of Object.keys(runPanelEls)) {
    const st = runPanelState[backend];
    if (!st || st.status === 'idle') continue;
    if (runPanelEls[backend].root.hidden) continue;
    renderStatusRow(backend);
    // The active-phase elapsed badge needs a tick too; renderPhaseRibbon
    // is cheap (innerHTML on a single ribbon container) and the only path
    // that picks up the wall-clock delta on the active phase chip.
    if (st.mode === 'live' && st.status === 'running') {
      renderPhaseRibbon(backend);
      // The scout roster's "time since last event" label drifts every
      // second; piggyback on the same heartbeat tick so it stays honest
      // without spinning up an extra interval. Cheap re-render: only the
      // tiles already mounted, none of the log body.
      renderScoutRoster(backend);
    }
    // Step 3.3 — re-paint the scrubber every second so the right edge
    // keeps up with wall-clock for live runs, the arm-threshold check
    // flips at 60s, and the thumb tracks the topmost visible row even
    // when the user is just reading without scrolling.
    renderTimelineScrubber(backend);
  }
}, 1000);

// ─── Step 2.1 — GitHub rate-limit poll & ETA fetch ─────────────
//
// Both are proactive surfaces — the panel shouldn't wait until a 403 to
// know GitHub is running thin, and the captain shouldn't have to guess
// how long a hunt usually takes for this backend.
//
// gh poll: every 30s while ANY backend is running, hit /api/github/rate-limit
// once and broadcast the answer to all live panels. Both Claude and Codex
// share the same `gh` CLI / token, so one poll per tick is enough.
const GH_RATE_LIMIT_POLL_MS = 30_000;
let ghRateLimitInFlight = false;
async function refreshGhRateLimit() {
  if (ghRateLimitInFlight) return;
  // Only ask the server when there's a live or paused panel that cares.
  const anyLive = Object.values(runPanelState).some(
    (st) => st && (st.mode === 'live' || st.mode === 'paused')
  );
  if (!anyLive) return;
  ghRateLimitInFlight = true;
  try {
    const data = await api('/api/github/rate-limit');
    for (const backend of Object.keys(runPanelEls)) {
      const st = runPanelState[backend];
      if (!st) continue;
      st.ghRateLimit = { ...data, fetchedAt: Date.now() };
      if (!runPanelEls[backend].root.hidden) renderStatusRow(backend);
    }
  } catch (e) {
    // Silent — the absence of the gh vital is itself the failure signal.
    // We don't want a noisy banner just because gh isn't installed.
  } finally {
    ghRateLimitInFlight = false;
  }
}
setInterval(refreshGhRateLimit, GH_RATE_LIMIT_POLL_MS);
// Kick the first poll a couple of seconds after page load so initial paint
// stays cheap.
setTimeout(refreshGhRateLimit, 2_500);

// ETA fetch: one call per (backend, depth) tuple per live run mount. Stored
// on the panel state and read by renderStatusRow. We deliberately *don't*
// re-poll — the percentile is computed off historical durations, which
// don't shift inside a single run window.
async function fetchEtaForPanel(backend) {
  const st = runPanelState[backend];
  if (!st || !st.runId) return;
  // Skip historical/paused mounts; ETA is only meaningful when the user is
  // actively waiting for this run to finish.
  if (st.mode !== 'live') return;
  const depth = st.config?.depth || '';
  const query = new URLSearchParams({ backend, depth });
  try {
    const data = await api(`/api/eta?${query.toString()}`);
    if (!data || data.error) return;
    st.eta = {
      p25Ms: Number(data.p25_ms) || null,
      p75Ms: Number(data.p75_ms) || null,
      sampleN: Number(data.sample_n) || 0,
    };
    if (!runPanelEls[backend].root.hidden) renderStatusRow(backend);
  } catch {}
}

// Tab title + favicon flip on background completion. Restored to original
// values when the tab regains focus.
const ORIGINAL_TITLE = document.title;
let titleFlipActive = false;
function flipTitleAndFavicon(text) {
  if (document.visibilityState === 'visible') return;
  if (titleFlipActive) return;
  titleFlipActive = true;
  document.title = text;
  injectFaviconDot();
}
function restoreTitleAndFavicon() {
  if (!titleFlipActive) return;
  titleFlipActive = false;
  document.title = ORIGINAL_TITLE;
  removeFaviconDot();
}
function injectFaviconDot() {
  // Replace whatever favicon is set with a tiny SVG that's the existing
  // brand glyph + a notification dot. Falls back gracefully when no
  // favicon link exists yet.
  let link = document.querySelector('link[rel~="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  link.dataset.previousHref = link.dataset.previousHref || link.href || '';
  link.href = 'data:image/svg+xml;utf8,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
       <rect x="4" y="4" width="24" height="24" rx="4" fill="#16161a"/>
       <text x="16" y="22" text-anchor="middle" font-family="ui-sans-serif,system-ui" font-size="16" fill="#c4a06c">R</text>
       <circle cx="25" cy="7" r="5" fill="#7fb39e"/>
     </svg>`
  );
}
function removeFaviconDot() {
  const link = document.querySelector('link[rel~="icon"]');
  if (!link) return;
  if (link.dataset.previousHref) {
    link.href = link.dataset.previousHref;
    delete link.dataset.previousHref;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') restoreTitleAndFavicon();
});

// ─── stop with consequences ─────────────────────────────
//
// Replaces the bare confirm() with in-panel UI. Two shapes, picked by the
// blast radius of stopping right now:
//
//   - Destructive stop (any candidate saved OR any scout still in flight):
//     a weighted confirm dialog that names what's kept and what's lost,
//     and asks the user to commit. The user has to mean it.
//
//   - Non-destructive stop (nothing saved, nothing in flight): a small
//     in-panel undo toast with a 5-second countdown. Stop fires when the
//     timer runs out; click "undo" to cancel. No reason to make the user
//     confirm a decision with no consequences — but no reason to commit
//     a no-op stop instantly either, in case the click was a misfire.
//
// Both surfaces live inside the panel — no browser confirm(), no full-page
// modal. The DELETE call to /api/runs/current is the same in both branches.
async function performStop(backend) {
  await callRunApi(backend, {
    label: 'Stop',
    method: 'DELETE',
    path: `/api/runs/current?backend=${encodeURIComponent(backend)}`,
  });
}

function openStopConfirm(backend) {
  closeStopConfirm(backend);
  cancelStopUndo(backend);
  const els = runPanelEls[backend];
  const st = runPanelState[backend];
  if (!els || !st) return;
  // Belt-and-braces: candidatesCount is incremented on every candidate push,
  // but if a reconcile briefly resets it before the next push lands, the
  // chip-strip array is still authoritative. Take the max so the dialog
  // never under-reports what's already saved.
  const saved = Math.max(st.candidatesCount || 0, st.candidates?.length || 0);
  const inFlight = st.scoutsInFlight || 0;

  // Non-destructive branch: nothing saved, no scouts to lose. Skip the
  // modal weight; offer a 5-second undo and fire on timeout.
  if (!saved && !inFlight) {
    openStopUndo(backend);
    return;
  }

  const dialog = document.createElement('div');
  dialog.className = 'stop-confirm';
  dialog.innerHTML = `
    <div class="stop-confirm-head">Stop the ${escapeHtml(backend)} hunt?</div>
    <div class="stop-confirm-body">
      ${saved ? `<strong>${saved}</strong> candidate${saved === 1 ? '' : 's'} already saved.` : `<em>No candidates saved yet.</em>`}<br>
      ${inFlight ? `<strong>${inFlight}</strong> scout${inFlight === 1 ? '' : 's'} in flight <em>(lost)</em>.` : `<em>No scouts in flight.</em>`}
      <br><br>
      Stop is irreversible. Pause if you want to come back to this run.
    </div>
    <div class="stop-confirm-actions">
      <button type="button" class="ghost stop-confirm-cancel">cancel</button>
      <button type="button" class="ghost danger stop-confirm-go">stop hunt</button>
    </div>
  `;
  dialog.querySelector('.stop-confirm-cancel').addEventListener('click', () => closeStopConfirm(backend));
  dialog.querySelector('.stop-confirm-go').addEventListener('click', () => {
    closeStopConfirm(backend);
    performStop(backend);
  });
  els.root.querySelector('.run-panel-bar').appendChild(dialog);
  // Click-outside to dismiss.
  setTimeout(() => {
    document.addEventListener('click', stopConfirmOutsideHandler, true);
  }, 0);
}
function closeStopConfirm(backend) {
  const els = runPanelEls[backend];
  if (!els) return;
  const dialog = els.root.querySelector('.stop-confirm');
  if (dialog) dialog.remove();
  document.removeEventListener('click', stopConfirmOutsideHandler, true);
}
function stopConfirmOutsideHandler(e) {
  const dialog = document.querySelector('.stop-confirm');
  if (!dialog) {
    document.removeEventListener('click', stopConfirmOutsideHandler, true);
    return;
  }
  if (dialog.contains(e.target)) return;
  // Don't close if the click was on a stop button (already opened a different panel's).
  if (e.target.classList?.contains('run-panel-cancel')) return;
  for (const backend of Object.keys(runPanelEls)) closeStopConfirm(backend);
}

// ── 5-second undo toast for non-destructive stops ──
// Lives in the same .run-panel-bar slot as the stop-confirm so the two
// can't overlap. One timer per backend; cancelStopUndo on bar repaint,
// new run start, or click of the "undo" button. Auto-fires the actual
// DELETE when the timer expires.
const stopUndoTimers = Object.create(null);
function openStopUndo(backend) {
  cancelStopUndo(backend);
  const els = runPanelEls[backend];
  if (!els) return;
  const bar = els.root.querySelector('.run-panel-bar');
  if (!bar) return;
  const SECONDS = 5;
  const toast = document.createElement('div');
  toast.className = 'stop-undo';
  toast.innerHTML = `
    <span class="stop-undo-label">Stopping ${escapeHtml(backend)} in <span class="stop-undo-count">${SECONDS}</span>s · nothing saved yet</span>
    <button type="button" class="ghost stop-undo-go">undo</button>
    <span class="stop-undo-bar"><span class="stop-undo-bar-fill"></span></span>
  `;
  bar.appendChild(toast);
  toast.querySelector('.stop-undo-go').addEventListener('click', () => cancelStopUndo(backend));

  let remaining = SECONDS;
  const countEl = toast.querySelector('.stop-undo-count');
  // Drive the fill via a CSS transition triggered next-frame, so the
  // animation runs over the full SECONDS window without a JS step-loop.
  requestAnimationFrame(() => {
    const fill = toast.querySelector('.stop-undo-bar-fill');
    if (fill) {
      fill.style.transition = `width ${SECONDS}s linear`;
      fill.style.width = '0%';
    }
  });
  const tick = setInterval(() => {
    remaining -= 1;
    if (countEl) countEl.textContent = String(Math.max(remaining, 0));
  }, 1000);
  const fire = setTimeout(() => {
    clearInterval(tick);
    cancelStopUndo(backend, { skipCleanup: true });
    toast.remove();
    performStop(backend);
  }, SECONDS * 1000);
  stopUndoTimers[backend] = { tick, fire, toast };
}
function cancelStopUndo(backend, { skipCleanup = false } = {}) {
  const handle = stopUndoTimers[backend];
  if (!handle) return;
  if (handle.tick) clearInterval(handle.tick);
  if (handle.fire) clearTimeout(handle.fire);
  if (!skipCleanup && handle.toast?.parentElement) handle.toast.remove();
  delete stopUndoTimers[backend];
}

// ─── closer card helpers — diagnostic + learning (Step 3.2) ───────
//
// Diagnostic recovery: when a run errors, the closer should not say "Hunt
// errored" and stop there. It should say WHY, in the same English the
// error tray uses (translateError is the single source of truth). We
// pick the most recent tray-class error as the headline; if the tray
// is empty (errored without a stderr/stderr-like notice we matched on),
// we fall back to a generic "Hunt errored" block that still names what
// happened and suggests the obvious next move.
function pickDiagnosticEntry(backend) {
  const st = runPanelState[backend];
  if (!st) return null;
  // st.errors holds matched entries (sig + title/what/cause/impact/next).
  // The tray pushes in arrival order; the latest matched error is the
  // closest match to the actual failure that ended the run.
  const matched = (st.errors || []).slice().reverse();
  if (matched.length > 0) {
    const top = matched[0];
    return {
      sig: top.sig,
      raw: top.raw || '',
      title: top.title,
      what: top.what,
      cause: top.cause,
      impact: top.impact,
      next: top.next,
    };
  }
  return null;
}

function renderCloserDiagnosticHTML(backend) {
  const st = runPanelState[backend];
  if (!st) return '';
  const entry = pickDiagnosticEntry(backend);
  if (entry) {
    const next = entry.next || '';
    const rows = [
      entry.what  ? `<div class="closer-diagnostic-row"><span class="closer-diagnostic-label">what</span><span>${escapeHtml(entry.what)}</span></div>`  : '',
      entry.cause ? `<div class="closer-diagnostic-row"><span class="closer-diagnostic-label">cause</span><span>${escapeHtml(entry.cause)}</span></div>` : '',
      entry.impact? `<div class="closer-diagnostic-row"><span class="closer-diagnostic-label">impact</span><span>${escapeHtml(entry.impact)}</span></div>`: '',
    ].filter(Boolean).join('');
    const nextBtn = next
      ? `<button type="button" class="cta closer-diagnostic-copy" data-next="${escapeHtml(next)}">${escapeHtml(next)}</button>`
      : '';
    return `
      <div class="closer-diagnostic">
        <div class="closer-diagnostic-headline">${escapeHtml(entry.title || 'Run errored')}</div>
        ${rows ? `<div class="closer-diagnostic-body">${rows}</div>` : ''}
        ${nextBtn ? `<div class="closer-diagnostic-next">${nextBtn}</div>` : ''}
      </div>
    `;
  }
  // Fallback — errored without a tray match. The user still needs to
  // know what happened in human terms; "view run log" + "start new hunt"
  // live in the action row below so the body is just orientation.
  return `
    <div class="closer-diagnostic">
      <div class="closer-diagnostic-headline">Run ended with an error</div>
      <div class="closer-diagnostic-body">
        <div class="closer-diagnostic-row">
          <span class="closer-diagnostic-label">what</span>
          <span>The orchestrator exited before the run completed normally. Saved findings on disk are still readable.</span>
        </div>
        <div class="closer-diagnostic-row">
          <span class="closer-diagnostic-label">next</span>
          <span>Open the run log to see the tail, then start a fresh hunt or retry the same topic.</span>
        </div>
      </div>
    </div>
  `;
}

// Learning artifact — renders up to 3 insights from the cached payload.
// The render is intentionally tolerant: any missing field or empty
// payload yields a graceful skeleton (loading) or an empty block
// (loaded but no data), never a half-rendered insight card.
function renderCloserLearningHTML(backend) {
  const st = runPanelState[backend];
  if (!st) return '';
  if (st.closerInsightsState === 'failed') return '';
  if (st.closerInsightsState !== 'loaded') {
    return `
      <div class="closer-learning" data-state="loading">
        <div class="closer-learning-skeleton">Reading what this hunt taught you…</div>
      </div>
    `;
  }
  const insights = st.closerInsights?.insights || [];
  if (insights.length === 0) {
    return ''; // empty is honest — don't fake a section with nothing in it
  }
  const items = insights.slice(0, 3).map((ins) => {
    if (ins.kind === 'duplicate') {
      const total = Number(ins.total) || 0;
      const dup   = (Number(ins.prior_approved) || 0) + (Number(ins.prior_shortlist) || 0);
      const fresh = Math.max(0, Number(ins.new_count) || 0);
      if (total <= 0) return '';
      const headline = `${dup} of ${total} finds already in your shortlist`;
      const sub = `${fresh} new · ${ins.prior_approved || 0} previously approved`;
      const tone = fresh === 0 ? 'neutral' : (fresh >= Math.ceil(total / 2) ? 'positive' : 'mixed');
      return `
        <div class="closer-insight" data-kind="duplicate" data-tone="${tone}">
          <div class="closer-insight-headline">${escapeHtml(headline)}</div>
          <div class="closer-insight-sub">${escapeHtml(sub)}</div>
        </div>
      `;
    }
    if (ins.kind === 'cost') {
      const thisRun = Number(ins.this_run_usd);
      const median  = Number(ins.median_usd);
      const n       = Number(ins.sample_n) || 0;
      if (!Number.isFinite(thisRun) || !Number.isFinite(median) || median <= 0 || n <= 0) return '';
      const ratio = thisRun / median;
      const tone = ratio >= 1.7 ? 'high' : ratio <= 0.6 ? 'low' : 'neutral';
      const headline = `$${thisRun.toFixed(2)} vs $${median.toFixed(2)} median`;
      const sub = `across ${n} similar ${ins.backend || ''} run${n === 1 ? '' : 's'}`.trim();
      const note = ratio >= 1.7
        ? 'This hunt cost noticeably more than the typical comparable — tighten the prompt or depth before the next run.'
        : ratio <= 0.6
          ? 'This hunt was unusually cheap — note what worked for next time.'
          : '';
      return `
        <div class="closer-insight" data-kind="cost" data-tone="${tone}">
          <div class="closer-insight-headline">${escapeHtml(headline)}</div>
          <div class="closer-insight-sub">${escapeHtml(sub)}</div>
          ${note ? `<div class="closer-insight-note">${escapeHtml(note)}</div>` : ''}
        </div>
      `;
    }
    if (ins.kind === 'missed_coverage') {
      const scouts = ins.scouts || [];
      if (scouts.length === 0) return '';
      const first = scouts[0];
      const more  = scouts.length > 1 ? ` (+${scouts.length - 1} other${scouts.length - 1 === 1 ? '' : 's'})` : '';
      const label = first.scout_id || first.profile || 'scout';
      const queryHint = first.query ? ` · ${first.query}` : '';
      const headline = `Scout \`${label}\` returned zero finds${more}`;
      const sub = `Broaden the topic or drop the scout next time.${queryHint}`;
      return `
        <div class="closer-insight" data-kind="missed-coverage" data-tone="mixed">
          <div class="closer-insight-headline">${escapeHtml(headline)}</div>
          <div class="closer-insight-sub">${escapeHtml(sub)}</div>
        </div>
      `;
    }
    return '';
  }).filter(Boolean);
  if (items.length === 0) return '';
  return `
    <div class="closer-learning" data-state="loaded">
      <div class="closer-learning-label">What this hunt taught you</div>
      ${items.join('')}
    </div>
  `;
}

async function fetchCloserInsights(backend, runId) {
  try {
    const data = await api(`/api/runs/${encodeURIComponent(runId)}/closer-insights`);
    const st = runPanelState[backend];
    if (!st || st.runId !== runId) return; // panel moved on; drop the result
    st.closerInsights = data || { runId, ready: false, insights: [] };
    st.closerInsightsState = 'loaded';
    renderCloserCard(backend);
  } catch (e) {
    const st = runPanelState[backend];
    if (st) st.closerInsightsState = 'failed';
    console.warn('closer-insights fetch failed:', e?.message || e);
  }
}

// ─── closer card (post-completion, in-panel) ────────────
//
// Renders inside the panel after the run finishes. Drawn from canonical
// sources (manifest + run_usage), not log heuristics. Stays until dismissed.
//
// Step 3.2 — two new modes layered on the base card:
//   * Diagnostic recovery (status === 'errored'). Surfaces the top
//     error from the run's tray (or a generic fallback) with the
//     catalog's title/what/cause/impact/next text, lifted from the
//     ERROR_TRANSLATIONS dictionary the tray already uses.
//   * Learning artifact (status === 'completed'). Up to 3 inline
//     insights fetched from /api/runs/:id/closer-insights in the order
//     locked in the Step 3.1 grill (duplicate → cost → missed coverage).
function renderCloserCard(backend) {
  const st = runPanelState[backend];
  const els = runPanelEls[backend];
  if (!st || !els) return;
  if (st.closerDismissed) { els.closer.hidden = true; return; }
  const status = st.status;
  if (status === 'running' || status === 'idle') { els.closer.hidden = true; return; }

  const titleByStatus = {
    completed:    'Hunt complete',
    paused:       'Hunt paused',
    cancelled:    'Hunt stopped',
    errored:      'Hunt errored',
    'cap-stopped': 'Hunt auto-stopped at cost cap',
  };
  const title = titleByStatus[status] || 'Hunt finished';
  const stats = [];
  // Same belt-and-braces as the stop dialog — never under-report finds.
  const cands = Math.max(st.candidatesCount || 0, st.candidates?.length || 0);
  if (cands)             stats.push(`<span class="closer-stat"><span class="closer-stat-value">${cands}</span> candidate${cands === 1 ? '' : 's'}</span>`);
  if (st.keptCount)      stats.push(`<span class="closer-stat"><span class="closer-stat-value">${st.keptCount}</span> kept</span>`);
  if (st.rejectedCount)  stats.push(`<span class="closer-stat"><span class="closer-stat-value">${st.rejectedCount}</span> rejected</span>`);
  const dur = st.completionPayload?.durationMs ?? (Date.now() - new Date(st.startedAt).getTime());
  stats.push(`<span class="closer-stat"><span class="closer-stat-value">${formatElapsed(dur)}</span> elapsed</span>`);
  if (st.cost != null)   stats.push(`<span class="closer-stat"><span class="closer-stat-value">$${st.cost.toFixed(2)}</span> cost</span>`);

  // Step 2.3 — when the run auto-stopped at the soft cap, the closer
  // needs to explain it in dollars and offer a one-tap "raise cap and
  // resume". The resume button reuses the existing /api/runs/:id/resume
  // path; we don't auto-raise the cap server-side because the new value
  // is the user's call — instead we drop into the same prompt the cap
  // vital uses, which the user can confirm or amend before launch.
  const capStoppedExplain = (status === 'cap-stopped')
    ? (() => {
        const cap   = Number(st.completionPayload?.costCapUsd ?? st.costCapUsd);
        const spent = Number(st.completionPayload?.totalSpentUsd ?? st.cost);
        const capPart   = Number.isFinite(cap)   ? `$${cap.toFixed(2)}`   : 'the configured cap';
        const spentPart = Number.isFinite(spent) ? ` after spending $${spent.toFixed(2)}` : '';
        return `<div class="closer-explain">Auto-stopped at ${capPart}${spentPart}. Saved findings are intact — raise the cap and resume to continue, or start a fresh hunt.</div>`;
      })()
    : '';

  const diagnosticHTML = (status === 'errored') ? renderCloserDiagnosticHTML(backend) : '';
  const learningHTML   = (status === 'completed') ? renderCloserLearningHTML(backend) : '';

  els.closer.innerHTML = `
    <div class="closer-title" data-status="${status}">${escapeHtml(title)}</div>
    <div class="closer-stats">${stats.join('')}</div>
    ${capStoppedExplain}
    ${diagnosticHTML}
    ${learningHTML}
    <div class="closer-actions">
      ${status === 'paused'
        ? `<button type="button" class="cta closer-resume">resume</button>`
        : ''}
      ${status === 'cap-stopped'
        ? `<button type="button" class="cta closer-resume-raise">raise cap & resume</button>`
        : ''}
      ${status === 'completed'
        ? `<button type="button" class="ghost closer-shortlist">view shortlist</button>
           <button type="button" class="ghost closer-followup">start follow-up</button>`
        : ''}
      ${status === 'errored'
        ? `<button type="button" class="ghost closer-view-log">view run log</button>
           <button type="button" class="ghost closer-retry">start new hunt</button>`
        : ''}
      <button type="button" class="ghost closer-dismiss">dismiss</button>
    </div>
  `;
  els.closer.hidden = false;

  // Diagnostic action hooks (errored status). "view run log" opens the
  // raw text endpoint in a new tab so the user can scroll for context
  // beyond the matched tail; "start new hunt" re-opens the modal with
  // the prior topic, mirroring the completed-case "start follow-up".
  if (status === 'errored') {
    els.closer.querySelector('.closer-view-log')?.addEventListener('click', () => {
      if (!st.runId) return;
      window.open(`/api/runs/${encodeURIComponent(st.runId)}/log`, '_blank', 'noopener');
    });
    els.closer.querySelector('.closer-retry')?.addEventListener('click', () => {
      openModal();
      const topic = $('#topic');
      if (topic) topic.value = st.config?.topic || '';
    });
    els.closer.querySelector('.closer-diagnostic-copy')?.addEventListener('click', (e) => {
      const text = e.currentTarget.dataset.next || '';
      if (text) copyToClipboard(text);
      const old = e.currentTarget.textContent;
      e.currentTarget.textContent = 'copied';
      setTimeout(() => { e.currentTarget.textContent = old; }, 1200);
    });
  }

  // Learning artifact — lazily fetch the insights payload the first time
  // a completed-run card renders. The fetch is fire-and-forget; when it
  // lands we re-render the card so the skeleton swaps in for real data.
  if (status === 'completed' && st.closerInsightsState === 'idle' && st.runId) {
    st.closerInsightsState = 'loading';
    fetchCloserInsights(backend, st.runId);
  }
  els.closer.querySelector('.closer-dismiss')?.addEventListener('click', () => {
    st.closerDismissed = true;
    els.closer.hidden = true;
    // Once dismissed, the panel has handed off to the historical view —
    // the receipt header on the run page is the persistent surface from now on.
  });
  els.closer.querySelector('.closer-shortlist')?.addEventListener('click', () => {
    setView('shortlist');
    if (st.runId) loadRun(st.runId, { autoSynthesis: false });
  });
  els.closer.querySelector('.closer-followup')?.addEventListener('click', () => {
    openModal();
    const topic = $('#topic');
    if (topic) topic.value = st.config?.topic || '';
  });
  els.closer.querySelector('.closer-resume')?.addEventListener('click', async () => {
    if (!st.runId) return;
    await callRunApi(backend, {
      label: 'Resume',
      method: 'POST',
      path: `/api/runs/${encodeURIComponent(st.runId)}/resume?backend=${encodeURIComponent(backend)}`,
    });
  });
  els.closer.querySelector('.closer-resume-raise')?.addEventListener('click', async () => {
    // Cap-stopped runs can be resumed via the same endpoint as paused
    // runs — the orchestrator's checkpoints (state.json, candidates.ndjson,
    // scouts/*.json) are intact at SIGTERM time. We prompt for a new cap
    // first so the resume doesn't immediately re-trigger the same auto-stop.
    if (!st.runId) return;
    const cur = Number(st.completionPayload?.costCapUsd ?? st.costCapUsd ?? 0);
    const suggested = cur > 0 ? (cur * 1.5).toFixed(2) : '';
    const raw = window.prompt(
      'New soft cap ($) for the resumed hunt. Leave blank for no soft cap.',
      suggested,
    );
    if (raw === null) return;
    const trimmed = raw.trim();
    let next = null;
    if (trimmed !== '') {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return;
      next = n;
    }
    // The resume endpoint clones the prior run's config; pass the new
    // costCapUsd via a body param so the server propagates it into the
    // resumed run's startRun() call. The cost-cap PATCH endpoint also
    // exists for a running hunt — this is the start-time variant.
    await callRunApi(backend, {
      label: 'Resume',
      method: 'POST',
      path: `/api/runs/${encodeURIComponent(st.runId)}/resume?backend=${encodeURIComponent(backend)}`,
      body: { costCapUsd: next },
    });
  });
}

// Drag-to-resize on the handle at the top of the panel wrapper. Height is
// persisted in localStorage so it survives reloads. The wrapper sets its
// flex-basis from the --run-panels-h custom property; we just write to that.
const RUN_PANELS_HEIGHT_KEY = 'repo-hunter:run-panels-height';
(function initRunPanelsResize() {
  const handle = runPanelsWrap.querySelector('.run-panels-resize');
  if (!handle) return;

  const saved = localStorage.getItem(RUN_PANELS_HEIGHT_KEY);
  if (saved) runPanelsWrap.style.setProperty('--run-panels-h', saved);

  let startY = 0;
  let startH = 0;

  handle.addEventListener('pointerdown', (e) => {
    startY = e.clientY;
    startH = runPanelsWrap.getBoundingClientRect().height;
    handle.classList.add('is-dragging');
    handle.setPointerCapture(e.pointerId);
    // Disable text selection during drag so the cursor doesn't keep flipping
    // to I-beam over the gem cards above.
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  handle.addEventListener('pointermove', (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    // Drag UP grows the panel (the panel anchors to the bottom).
    const delta = startY - e.clientY;
    const newH = Math.max(120, Math.min(window.innerHeight * 0.8, startH + delta));
    runPanelsWrap.style.setProperty('--run-panels-h', `${newH}px`);
  });

  const finish = (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    handle.classList.remove('is-dragging');
    document.body.style.userSelect = '';
    const finalH = runPanelsWrap.style.getPropertyValue('--run-panels-h');
    if (finalH) localStorage.setItem(RUN_PANELS_HEIGHT_KEY, finalH);
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
})();

// ─── Inter-panel split (Claude ↔ Codex) ──────────────────────────────
//
// When BOTH backends are mounted AND neither is collapsed, a horizontal
// drag handle sits between them. Dragging it pins Claude's height
// (inline flex-basis) and lets Codex auto-fill the wrapper's remainder.
// Persisted per-session in localStorage. Cleared the moment a panel
// hides or collapses so the visible/expanded panel reclaims the full
// wrapper without fighting an inline style override.
const RUN_PANELS_SPLIT_KEY = 'repo-hunter:run-panels-split';

function readSavedSplitHeight() {
  try {
    const raw = localStorage.getItem(RUN_PANELS_SPLIT_KEY);
    if (!raw) return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

function clearInlinePanelFlex() {
  for (const key of Object.keys(runPanelEls)) {
    runPanelEls[key]?.root?.style.removeProperty('flex');
  }
}

// Called from showRunPanel, hideRunPanel, and the collapse toggle.
// Single source of truth for "is the wrapper at its saved height, or
// shrunk to fit collapsed bars?". When every visible panel is collapsed
// the wrapper drops its fixed flex-basis (via the CSS data-attr rule)
// so the page reclaims that vertical space — no empty void below the
// last bar. The instant any panel expands, the rule lifts and the saved
// --run-panels-h kicks back in.
function syncRunPanelsHeight() {
  const visible = Object.values(runPanelEls).filter((els) => !els.root.hidden);
  const allCollapsed = visible.length > 0
    && visible.every((els) => els.root.classList.contains('collapsed'));
  if (allCollapsed) runPanelsWrap.dataset.allCollapsed = 'true';
  else delete runPanelsWrap.dataset.allCollapsed;
}

// Called from showRunPanel, hideRunPanel, and the collapse toggle.
// Single source of truth for "is the split-handle live?".
function syncSplitHandle() {
  const both = runPanelEls.claude && runPanelEls.codex
    && !runPanelEls.claude.root.hidden
    && !runPanelEls.codex.root.hidden;
  const bothExpanded = both
    && !runPanelEls.claude.root.classList.contains('collapsed')
    && !runPanelEls.codex.root.classList.contains('collapsed');
  if (bothExpanded) {
    runPanelsWrap.dataset.split = 'active';
    const saved = readSavedSplitHeight();
    if (saved != null) {
      const wrapH = runPanelsWrap.getBoundingClientRect().height;
      // Clamp on restore — wrapper might have shrunk since last drag.
      const clamped = Math.max(80, Math.min(wrapH - 88, saved));
      runPanelEls.claude.root.style.flex = `0 0 ${clamped}px`;
    }
  } else {
    delete runPanelsWrap.dataset.split;
    // Fall back to flex:1 1 0 from CSS so the visible/expanded panel
    // claims the full wrapper. Inline styles override class CSS, so
    // explicitly clearing them is mandatory — otherwise a collapsed
    // panel would stay pinned to its prior height.
    clearInlinePanelFlex();
  }
}

(function initRunPanelsSplit() {
  const handle = runPanelsWrap.querySelector('.run-panel-split-handle');
  if (!handle) return;

  let startY = 0;
  let startH = 0;
  let dragging = false;

  handle.addEventListener('pointerdown', (e) => {
    const claudeRoot = runPanelEls.claude?.root;
    if (!claudeRoot) return;
    startY = e.clientY;
    startH = claudeRoot.getBoundingClientRect().height;
    dragging = true;
    handle.classList.add('is-dragging');
    handle.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  handle.addEventListener('pointermove', (e) => {
    if (!dragging || !handle.hasPointerCapture(e.pointerId)) return;
    const claudeRoot = runPanelEls.claude?.root;
    if (!claudeRoot) return;
    const wrap = runPanelsWrap.getBoundingClientRect();
    const minH = 80;                 // keep Claude's bar visible
    const maxH = wrap.height - 88;   // leave room for Codex's bar
    const newH = Math.max(minH, Math.min(maxH, startH + (e.clientY - startY)));
    claudeRoot.style.flex = `0 0 ${newH}px`;
  });

  const finish = (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    handle.classList.remove('is-dragging');
    document.body.style.userSelect = '';
    dragging = false;
    const claudeRoot = runPanelEls.claude?.root;
    if (!claudeRoot) return;
    const h = Math.round(claudeRoot.getBoundingClientRect().height);
    if (h > 0) localStorage.setItem(RUN_PANELS_SPLIT_KEY, String(h));
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
})();

let sse = null;
let sseReconnectTimer = null;
let sseReconnectAttempt = 0;

function scheduleSseReconnect() {
  if (sseReconnectTimer) return;
  sseReconnectAttempt += 1;
  // 1s, 2s, 4s, 8s, capped at 15s. Reset to 0 on a clean 'open'.
  const delay = Math.min(15000, 1000 * 2 ** (sseReconnectAttempt - 1));
  sseReconnectTimer = setTimeout(() => {
    sseReconnectTimer = null;
    connectStream();
  }, delay);
}

function connectStream() {
  if (sse) {
    sse.close();
    sse = null;
  }
  sse = new EventSource('/api/runs/stream');
  sse.addEventListener('open', () => {
    sseReconnectAttempt = 0;
  });
  sse.addEventListener('start', (e) => {
    const data = JSON.parse(e.data);
    showRunPanel(data.backend, {
      config: data.config,
      runId: data.runId,
      startedAt: data.startedAt,
      status: data.status || 'running',
      mode: 'live',
      costCapUsd: data.costCapUsd ?? null,
    });
  });
  sse.addEventListener('log', (e) => {
    const data = JSON.parse(e.data);
    if (!data.event) return;
    handleStreamEvent(data.backend, data.event);
  });
  sse.addEventListener('done', async (e) => {
    const data = JSON.parse(e.data);
    handleStreamDone(data);
    // Refresh the runs list so the just-finished hunt appears in the dropdown.
    setTimeout(async () => {
      const before = state.runs.map((r) => r.timestamp);
      await loadRuns();
      const newest = state.runs[0]?.timestamp;
      if (newest && !before.includes(newest)) {
        // Don't auto-navigate away from the user's currently selected run —
        // they may be reading a different finished run while a background
        // hunt completes.
      }
    }, 800);
  });
  sse.onerror = () => {
    // EventSource auto-reconnects on transient drops, but WKWebView can
    // suspend a hidden window's socket long enough that readyState lands
    // in CLOSED with no built-in recovery. When that happens, run our own
    // backoff reconnect — the server replays the `start` frame plus the
    // buffered events for every in-flight run on each new SSE connection,
    // so the panel rebuilds cleanly on reattach.
    if (sse && sse.readyState === EventSource.CLOSED) {
      scheduleSseReconnect();
    }
  };
}

// Handle one structured event from the SSE log stream. Side-effects on the
// per-backend runPanelState (scouts counter, phase, lastEventAt) plus the
// DOM (event line + status row).
function handleStreamEvent(backend, ev) {
  let st = runPanelState[backend];
  if (!st) {
    // Got an event before 'start' — synthesize a minimal state shell so the
    // event isn't dropped. The next 'start' frame (or reconcile) overwrites it.
    st = emptyPanelState();
    st.status = 'running';
    runPanelState[backend] = st;
  }
  st.lastEventAt = Date.now();
  st.lastEvent = ev;
  // Capture "was at bottom" before any chrome layout changes (chip strip
  // first-show, error-tray first-show — both flip flex children from
  // hidden to visible and shrink the log container's clientHeight).
  // Without this, an auto-scroll inside appendEvent runs against the
  // pre-shrink height and the user's view ends up above the new row.
  const els0 = runPanelEls[backend];
  const log0 = els0?.log;
  const wasAtBottom = log0
    ? (log0.scrollHeight - log0.scrollTop - log0.clientHeight) < 12
    : false;
  if (ev.type === 'agent_spawn') {
    // Codex emits a "pending" spawn (no ready flag) that doesn't actually
    // increment a real subagent — only count the ready=true followup.
    if (st.config?.backend === 'codex') {
      if (ev.payload?.ready) st.scoutsInFlight = (st.scoutsInFlight || 0) + 1;
    } else {
      st.scoutsInFlight = (st.scoutsInFlight || 0) + 1;
    }
  } else if (ev.type === 'agent_return') {
    st.scoutsInFlight = Math.max(0, (st.scoutsInFlight || 0) - 1);
  } else if (ev.type === 'candidate') {
    // Stash the chip-strip entry now; the rowEl reference gets attached
    // below, after appendEvent puts the row into the DOM.
    const p = ev.payload || {};
    const scout = p.agent_name || p.scout_id || null;
    st.candidates.push({
      repo: p.repo || 'candidate',
      url: p.url || null,
      headline: p.headline || '',
      confidence: p.confidence ?? null,
      scout,
      scoutId: p.scout_id || null,
      // Step 3.4 — query is the durable identifier the historical
      // approval-rate map keys on. Falls back to scout_id at lookup time.
      query: p.query || null,
      sourceKey: p.source_key || null,
      rowEl: null,
      ts: ev.ts,
    });
    // Keep candidatesCount in lockstep with candidates.length during the
    // live stream. The reconcile poller overrides this from the server's
    // authoritative count (server-side state.json); between polls, the
    // SSE push is the truth — without this increment, the stop dialog and
    // closer card would show "0 found" up to 5s after a candidate landed.
    st.candidatesCount = st.candidates.length;
    if (scout) {
      st.findsByScout.set(scout, (st.findsByScout.get(scout) || 0) + 1);
    }
    // Step 3.4 — lazy-load historical approval rates on the first
    // candidate of the panel session. Subsequent candidates re-render
    // the strip cheaply against the cached map; the load itself is a
    // no-op when state is already 'loaded' or 'loading'.
    loadScoutApprovalRates(backend);
  } else if (ev.type === 'error' || (ev.type === 'notice' && ev.payload?.severity === 'error')) {
    // Mirror error-class events into the pinned tray (Session 3 feature 4).
    // The raw event row stays in the log body (alarm gutter); the tray
    // is the actionable surface above it. NOTICE/severity=error covers
    // server-emitted run-level failures (timeouts, cancellation) that
    // don't go through the stderr path.
    pushErrorIntoTray(backend, ev);
  } else if (ev.type === 'phase') {
    // Capture both `started` AND `done` entries on the client so the
    // ribbon can compute elapsed time for the *active* phase (step 2.1).
    // Before this we only stored `done` entries — fine for the closer's
    // phase-timing breakdown but not enough for live per-phase elapsed.
    if (ev.payload?.status === 'started') {
      st.phase = ev.payload.phase;
      st.phaseHistory = [
        ...(st.phaseHistory || []),
        { phase: ev.payload.phase, status: 'started', ts: ev.ts },
      ];
    }
    if (ev.payload?.status === 'done') {
      st.phaseHistory = [
        ...(st.phaseHistory || []),
        { phase: ev.payload.phase, status: 'done', ts: ev.ts },
      ];
    }
    renderPhaseRibbon(backend);
    renderPhaseSummary(backend);
  } else if (ev.type === 'result') {
    if (ev.payload?.cost_usd != null) {
      st.cost = ev.payload.cost_usd;
      // Append to the velocity window. We keep cumulative cost (not delta)
      // and trim entries older than 60s on read — the delta between the
      // newest and oldest sample in the window gives $/min directly.
      const now = Date.now();
      st.costSamples = (st.costSamples || []).filter((s) => now - s.ts < 65_000);
      st.costSamples.push({ ts: now, cost: Number(st.cost) || 0 });
    }
  } else if (ev.type === 'launch') {
    // Launch event tightens the panel header from the canonical payload —
    // but only fields actually present, so a partial replay doesn't blank
    // out depth/preset that were correctly set at showRunPanel time.
    const p = ev.payload || {};
    if (st.config) {
      const next = { ...st.config };
      if (p.topic)  next.topic  = p.topic;
      if (p.depth)  next.depth  = p.depth;
      if (p.preset) next.preset = p.preset;
      if (p.backend) next.backend = p.backend;
      if (p.model)  next.model  = p.model;
      if (p.models) next.models = p.models;
      st.config = next;
      renderPanelHeader(backend);
    }
  } else if (ev.type === 'notice' && /paused/i.test(ev.payload?.text || '')) {
    st.status = 'paused';
    st.mode = 'paused';
    runPanelEls[backend].root.dataset.mode = 'paused';
    runPanelEls[backend].pause.hidden = true;
    runPanelEls[backend].cancel.hidden = true;
    runPanelEls[backend].resume.hidden = false;
    // Status change is noteworthy when the panel is collapsed.
    if (st.noteworthyLastStatus !== 'paused') {
      st.noteworthyLastStatus = 'paused';
      bumpNoteworthy(backend, 1);
    }
  } else if (ev.type === 'notice' && ev.payload?.signal === 'synth_start') {
    // Synthesis pass picked up — flip the panel's phase slot so the meta
    // line shows the synth model instead of the scouts model. This is
    // the diagnostic surface the picker promises: at a glance the user
    // sees "synthesis is on Opus."
    st.phaseSlot = 'synthesis';
    renderPanelHeader(backend);
  }
  const rowEl = appendEvent(backend, ev);
  recordRecentEvent(backend, ev, rowEl);
  // Once the candidate row is in the DOM, link it to the chip entry so
  // a chip click can scroll the log to the row. Then refresh the strip.
  if (ev.type === 'candidate') {
    const last = st.candidates[st.candidates.length - 1];
    if (last) last.rowEl = rowEl;
    bumpScoutCandidateCount(backend, ev);
    renderChipStrip(backend);
    renderTopFindsRail(backend);
    // If the filter is active and this candidate's scout matches, the new
    // row needs the filter applied immediately or it'll briefly show even
    // when filtered out.
    applyScoutFilterToLog(backend);
    // Step 2.3 — silence is officially over. Drop the quiet-detector notice
    // (auto-clear lean from the brief — signal arriving solves the problem
    // the notice was explaining).
    clearQuietNotice(backend);
  }
  // Step 2.3 — bookkeep noteworthy events for the collapsed-bar chip.
  // captureNoteworthyFromEvent compares against the previous-seen snapshot
  // and only bumps the chip when the panel is collapsed.
  captureNoteworthyFromEvent(backend);
  // Watermark advances per accepted event, regardless of how the row
  // landed in the DOM (folded/clustered/merged). This is what the
  // reconcile poller compares against the server's buffered count.
  st.renderedEventCount = (st.renderedEventCount || 0) + 1;
  renderStatusRow(backend);
  // Re-pin the log to the bottom if the user was already there, AFTER
  // every chrome side-effect has settled. The chip strip first-show and
  // error-tray first-show shrink the log container, leaving the
  // pre-layout-shift scrollTop above the new bottom; this catches that
  // and similar drift from any late-mutation path.
  if (wasAtBottom && log0) log0.scrollTop = log0.scrollHeight;
}

function handleStreamDone(data) {
  const backend = data.backend;
  const st = runPanelState[backend];
  if (!st) return;
  // status from the server: completed | paused | cancelled | errored.
  // Trust the server's status field first — the orchestrator exit handler
  // now ranks pausedExit > cancelling > signal > code !== 0 > completed.
  // Falling back to code/signal heuristics covers older payloads and the
  // 'completed-without-synth' edge case (which behaves like completed).
  const explicit = data.status;
  const status =
      explicit === 'paused'                       ? 'paused'
    : explicit === 'cancelled'                    ? 'cancelled'
    : explicit === 'errored'                      ? 'errored'
    : data.code === 0                             ? 'completed'
    : data.signal                                 ? 'cancelled'
    :                                               'errored';
  st.status = status;
  st.mode = (status === 'paused') ? 'paused' : 'historical';
  st.completionPayload = { code: data.code, signal: data.signal, durationMs: data.durationMs };
  // After completion, refresh the run page so the receipt header appears
  // and the gem list/manifest reflects the finished run. Only do this if
  // the user is currently viewing this run; otherwise leave their context.
  if (state.currentRunId === st.runId) {
    loadRun(st.runId, { autoSynthesis: false });
  }
  const els = runPanelEls[backend];
  els.root.dataset.mode = st.mode;
  els.pause.hidden = true;
  els.cancel.hidden = true;
  els.resume.hidden = (status !== 'paused');
  els.heartbeat.dataset.state = (status === 'paused') ? 'paused' : 'idle';
  recordRecentNote(
    backend,
    status === 'completed' ? 'Hunt complete'
      : status === 'paused' ? 'Hunt paused'
      : status === 'cancelled' ? 'Hunt stopped'
      : status === 'cap-stopped' ? 'Hunt auto-stopped at cap'
      : 'Hunt errored',
    { state: status === 'completed' ? 'signal' : status === 'paused' ? 'ink' : 'alarm' }
  );
  // Step 2.3 — surface status changes on the collapsed-bar chip. Any of
  // completed/paused/errored/cancelled/cap-stopped is worth a "new" bump
  // for a user who collapsed the panel and walked away.
  if (status !== st.noteworthyLastStatus) {
    st.noteworthyLastStatus = status;
    bumpNoteworthy(backend, 1);
  }
  // Stash the cap stop payload so the closer card can quote the cap value
  // even on cold reload (handleStreamDone runs before any reconcile pull).
  if (status === 'cap-stopped') {
    st.completionPayload = {
      ...(st.completionPayload || {}),
      code: data.code,
      signal: data.signal,
      durationMs: data.durationMs,
      costCapUsd: data.costCapUsd ?? st.costCapUsd ?? null,
      totalSpentUsd: data.totalSpentUsd ?? null,
    };
    // Mirror the soft-cap value back onto the panel state when the server
    // hands it back through `done` — covers the rare case where the cap was
    // edited via the PATCH endpoint and we missed the reconcile pull before
    // the run exited.
    if (data.costCapUsd != null) st.costCapUsd = data.costCapUsd;
  }
  renderPhaseSummary(backend);
  renderStatusRow(backend);
  renderCloserCard(backend);
  // Background-tab signal — flip title + favicon if the user is elsewhere.
  if (status === 'completed') {
    flipTitleAndFavicon(`✓ done — repo-hunter`);
  } else if (status === 'paused') {
    flipTitleAndFavicon(`⏸ paused — repo-hunter`);
  }
}

// When the window comes back to the foreground after a long suspension,
// EventSource's own reconnect doesn't always fire — the underlying socket
// was killed silently while we were hidden. Force a fresh stream + a one-
// shot reconcile so the panel catches up without the user having to reload.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Always reconcile on resume — even if SSE looks healthy, we may have
  // missed a stretch of broadcasts while throttled.
  fetchAndReconcile('visible');
  // Only rebuild SSE when it's actually dead. Tearing down a CONNECTING
  // socket (readyState 0) on every focus would cause flicker on the
  // initial post-load tick if the page becomes visible mid-handshake.
  if (sse && (sse.readyState === EventSource.OPEN || sse.readyState === EventSource.CONNECTING)) return;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  sseReconnectAttempt = 0;
  connectStream();
});

// Reconcile the panel state for one backend with what the server reports.
// `run` is null when no hunt is in flight for that backend, otherwise it's
// `{ runId, config, startedAt, status, phase, scoutsInFlight, candidatesCount, lastEventAt, events }`.
// This is the single source of truth the page falls back to whenever it
// might be out of sync — page load, poller tick, post-reconnect, panel-
// was-hidden recovery all funnel through here.
function reconcileRunPanel(backend, run) {
  const els = runPanelEls[backend];
  if (!els) return;
  if (!run) {
    // Server says idle for this backend. If the panel is showing a *live*
    // run for this backend, the SSE 'done' event has already fired and the
    // panel is in historical/paused mode — leave it alone. If the panel is
    // hidden, nothing to do.
    return;
  }
  // Update derived state from server's authoritative values.
  let st = runPanelState[backend];
  const serverEvents = run.events || [];
  // Authoritative comparison: the per-panel renderedEventCount watermark
  // counts every event accepted by handleStreamEvent. Compare it to the
  // server's buffered length, not the DOM row count — clustering and
  // folding routinely produce fewer DOM rows than accepted events, so a
  // row-count comparison would force a rebuild on every poll.
  const acceptedEvents = st?.renderedEventCount ?? 0;
  const needsRebuild =
    els.root.hidden ||
    !st ||
    st.runId !== run.runId ||
    acceptedEvents === 0 ||
    acceptedEvents < serverEvents.length;
  if (needsRebuild) {
    showRunPanel(backend, {
      config: run.config,
      runId: run.runId,
      startedAt: run.startedAt,
      status: run.status || 'running',
      mode: 'live',
      costCapUsd: run.costCapUsd ?? null,
    });
    st = runPanelState[backend];
    for (const ev of serverEvents) handleStreamEvent(backend, ev);
  }
  // Pull derived numbers from the server even when not rebuilding — the
  // server has been polling state.json and counting scouts in real time.
  st.phase = run.phase ?? st.phase;
  st.phaseHistory = run.phaseHistory ?? st.phaseHistory;
  st.scoutsInFlight = run.scoutsInFlight ?? st.scoutsInFlight;
  st.candidatesCount = run.candidatesCount ?? st.candidatesCount;
  st.lastEventAt = run.lastEventAt ?? st.lastEventAt;
  // Server now exposes a `budget` snapshot for the active run (from the
  // BudgetTracker). Surface it to the cap-progress vital. Note that
  // `total_spent_usd` is the *authoritative* total — the stream-driven
  // st.cost can briefly lag while the next `result` event is buffered.
  if (run.budget) st.budget = run.budget;
  // Step 2.3 — soft cap mirror. Keep client-side st.costCapUsd in lockstep
  // with the server (covers reconnects, mid-run cap edits via the PATCH
  // endpoint, and any place we cold-hydrate the panel from /api/runs/current
  // rather than the SSE start frame).
  if (Object.prototype.hasOwnProperty.call(run, 'costCapUsd')) {
    st.costCapUsd = run.costCapUsd ?? null;
  }
  if (run.status && run.status !== st.status && st.mode === 'live') {
    st.status = run.status;
  }
  renderPhaseRibbon(backend);
  renderStatusRow(backend);
}

async function fetchAndReconcile(reason) {
  try {
    const cur = await api('/api/runs/current');
    for (const [backend, run] of Object.entries(cur.runs || {})) {
      reconcileRunPanel(backend, run);
    }
  } catch (e) {
    // Surface the failure — silent catches are why "logs aren't showing"
    // is hard to diagnose. console.warn shows up in WebKit Inspector
    // without breaking anything.
    console.warn(`[run-panel] reconcile (${reason}) failed:`, e.message);
  }
}

async function checkRunningOnLoad() {
  // Surface any in-flight runs on first load.
  await fetchAndReconcile('initial');
}

// Polling fallback. The SSE stream is the primary live channel, but if it
// silently dies (proxy, WKWebView suspension, unknown environment quirk),
// the panel would otherwise stay frozen even when the run is alive on the
// server. Re-fetch the current state every 5s and reconcile — cheap, only
// repaints when it sees drift, and self-heals any breakage of SSE.
setInterval(() => fetchAndReconcile('poll'), 5000);

// ─── settings modal ───────────────────────────────────
//
// Sidebar+content shape from day one (today's only pane is "Prompts" —
// the live orchestrator hunt template per backend). Each pane owns its
// own footer buttons; the modal swaps them when you change panes. Save
// writes the live template on disk and snapshots the previous version
// so Reset has a target. Reset prefers the snapshot, falls back to git.
//
// Dirty tracking is intentionally per-backend: editing the Claude prompt
// then flipping to Codex doesn't lose your Claude edit. We hold both
// loaded versions in memory and re-render the editor when you switch.

const settings = (() => {
  const $modal     = $('#settings-modal');
  const $btn       = $('#settings-btn');
  const $editor    = $('#prompts-editor');
  const $status    = $('#prompts-status');
  const $meta      = $('#settings-footer-meta');
  const $pathLabel = $('#prompts-path');
  const $save      = $('#prompts-save');
  const $reset     = $('#prompts-reset');
  const $backendInputs = $modal.querySelectorAll('input[name="settings-backend"]');

  // Per-backend cached state. `loaded` is the on-disk content as last fetched
  // (the baseline for "is the editor dirty"). `current` is the textarea value
  // so we don't lose unsaved edits when the user flips backends.
  const cache = {
    claude: { loaded: null, current: null, has_snapshot: false, has_git: false, path: 'orchestrator/hunt.md' },
    codex:  { loaded: null, current: null, has_snapshot: false, has_git: false, path: 'orchestrator/hunt.codex.md' },
  };
  let activeBackend = 'claude';
  let statusTimer = null;

  function open() {
    if (typeof $modal.showModal === 'function') $modal.showModal();
    else $modal.setAttribute('open', '');
    // Always sync to whatever radio was last selected (defaults to claude).
    activeBackend = $modal.querySelector('input[name="settings-backend"]:checked')?.value || 'claude';
    loadActive();
  }

  function close() {
    flushEditorToCache();
    if (typeof $modal.close === 'function') $modal.close();
    else $modal.removeAttribute('open');
  }

  function flushEditorToCache() {
    if (cache[activeBackend]) cache[activeBackend].current = $editor.value;
  }

  function setStatus(text, kind) {
    $status.textContent = text || '';
    $status.dataset.kind = kind || '';
    if (statusTimer) clearTimeout(statusTimer);
    if (text && kind === 'ok') {
      statusTimer = setTimeout(() => {
        if ($status.textContent === text) setStatus('');
      }, 3000);
    }
  }

  function isDirty() {
    const c = cache[activeBackend];
    return c.loaded != null && c.current != null && c.current !== c.loaded;
  }

  function refreshFooter() {
    const c = cache[activeBackend];
    $save.disabled = !isDirty();
    // Reset is allowed when there's *something* to roll back to. If we never
    // saved AND the file isn't tracked in git, there's no source — disable.
    const canReset = c.has_snapshot || c.has_git;
    $reset.disabled = !canReset;
    $reset.title = canReset
      ? (c.has_snapshot ? 'Restore the version from before your first edit' : 'Restore the version from git HEAD')
      : 'Nothing to reset to (no snapshot and file not tracked in git)';
    $pathLabel.textContent = c.path;
    $meta.textContent = isDirty() ? 'unsaved changes' : '';
  }

  function renderEditor() {
    const c = cache[activeBackend];
    $editor.value = c.current ?? c.loaded ?? '';
    refreshFooter();
  }

  async function loadActive() {
    const c = cache[activeBackend];
    // If we already have content for this backend in memory, keep what's there
    // (the user may have unsaved edits) and just refresh meta from server.
    const hadCurrent = c.current != null;
    if (!hadCurrent) {
      $editor.value = '';
      $editor.placeholder = 'Loading…';
      setStatus('loading…');
    }
    try {
      const data = await api(`/api/settings/prompts/${activeBackend}`);
      c.loaded = data.content;
      c.has_snapshot = !!data.has_snapshot;
      c.has_git = !!data.has_git;
      c.path = data.path || c.path;
      if (!hadCurrent) c.current = data.content;
      setStatus('');
      renderEditor();
    } catch (e) {
      setStatus(`load failed: ${e.message}`, 'err');
    }
  }

  async function save() {
    flushEditorToCache();
    const c = cache[activeBackend];
    if (!isDirty()) return;
    $save.disabled = true;
    setStatus('saving…');
    try {
      const res = await fetch(`/api/settings/prompts/${activeBackend}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: c.current }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      c.loaded = data.content;
      c.has_snapshot = !!data.has_snapshot;
      c.has_git = !!data.has_git;
      c.current = data.content;
      setStatus('saved', 'ok');
      refreshFooter();
    } catch (e) {
      setStatus(`save failed: ${e.message}`, 'err');
      $save.disabled = false;
    }
  }

  async function reset() {
    const c = cache[activeBackend];
    if (!c.has_snapshot && !c.has_git) return;
    const source = c.has_snapshot ? 'the version from before your first edit' : 'the version from git HEAD';
    if (!confirm(`Reset the ${activeBackend} hunt prompt to ${source}? Your current edits in this pane will be lost.`)) return;
    $reset.disabled = true;
    setStatus('resetting…');
    try {
      const res = await fetch(`/api/settings/prompts/${activeBackend}/reset`, { method: 'POST' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      c.loaded = data.content;
      c.current = data.content;
      c.has_snapshot = !!data.has_snapshot;
      c.has_git = !!data.has_git;
      setStatus(`reset from ${data.reset_from || 'snapshot'}`, 'ok');
      renderEditor();
    } catch (e) {
      setStatus(`reset failed: ${e.message}`, 'err');
    } finally {
      refreshFooter();
    }
  }

  // Wiring
  $btn.addEventListener('click', open);
  $modal.querySelectorAll('.modal-close').forEach((el) => el.addEventListener('click', close));
  $modal.addEventListener('click', (e) => { if (e.target === $modal) close(); });
  $modal.addEventListener('cancel', (e) => { e.preventDefault(); close(); });

  $editor.addEventListener('input', () => {
    cache[activeBackend].current = $editor.value;
    refreshFooter();
  });

  for (const input of $backendInputs) {
    input.addEventListener('change', () => {
      flushEditorToCache();
      activeBackend = input.value;
      loadActive();
    });
  }

  $save.addEventListener('click', save);
  $reset.addEventListener('click', reset);

  // Cmd/Ctrl+S inside the editor saves
  $editor.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      save();
    }
  });

  return { open, close };
})();

// ─── wiring ───────────────────────────────────────────

// The custom run picker dispatches a 'run-change' CustomEvent (see
// run-picker section). Same handler shape as the old native-select
// 'change' listener — just reads the new value from event.detail.
$('#run-picker').addEventListener('run-change', async (e) => {
  const ts = e.detail.value;
  state.currentRunId = ts;
  state.currentGem = null;
  renderEmptyDetail();
  if (state.view === 'findings') {
    await loadRun(ts);
  } else if (state.view === 'review') {
    await loadReviewInbox();
  } else {
    // Bucket views: keep the tab, just re-scope the bucket to the new run.
    await loadBucket(state.view);
  }
});
wireRunPicker();
// Populate the model picker registry once at boot. Subsequent modal opens
// just re-apply persisted state without re-fetching.
initModelPicker().catch((e) => console.warn('model picker init failed:', e));
$('#findings-btn').addEventListener('click', showFindings);
$('#review-btn').addEventListener('click', showReviewInbox);
$('#shortlist-btn').addEventListener('click', () => showBucket('shortlist'));
$('#approved-btn').addEventListener('click', () => showBucket('approved'));
$('#rejected-btn').addEventListener('click', () => showBucket('rejected'));

// Mode toggle — top-level switch between hunts and ideas.
$('#mode-hunts').addEventListener('click', () => setMode('hunts'));
$('#mode-ideas').addEventListener('click', () => setMode('ideas'));

// ─── notepad ──────────────────────────────────────────
//
// Per-gem rich-text notepad. Sticky to the gem (keyed by source_key →
// gems.id on the server), so notes survive bucket transitions and
// re-runs. Stored on disk as plain Markdown at digest/notepads/<id>.md
// so the repo-hunter-consultant skill (and any other tool) can read it
// directly. Editor is contenteditable; the round-trip uses marked
// (md → html on load) and turndown (html → md on save).
//
// UX rules of the road:
//  - Auto-save 600ms after the last keystroke; flush on gem switch.
//  - One global toggle persisted in localStorage; pref applies to all
//    gems, but the body shown is always the current gem's.
//  - "Saved · 3 mins ago" is the only acknowledgement — no save button.
//  - The has-notes dot on cards is the trail you follow back to past
//    thoughts. It updates live when you save or empty a notepad.

const notepad = (() => {
  const $editor = $('#notepad-editor');
  const $status = $('#notepad-status');
  const $stats  = $('#notepad-stats');
  const $body   = $('#notepad-body');
  const $empty  = $('#notepad-empty');
  const $reopen = $('#notepad-reopen');
  const $collapse = $('#notepad-collapse');
  const $toolbar  = document.querySelector('.notepad-toolbar');
  const STORAGE_KEY = 'rh-notepad-enabled';
  const SAVE_DEBOUNCE_MS = 600;

  // Configure marked for clean output: GFM, no smartypants, no html
  // wrapping. Returns inner HTML that contenteditable can render.
  const renderer = window.marked
    ? new window.marked.Renderer()
    : null;
  if (window.marked) {
    window.marked.use({ gfm: true, breaks: false, headerIds: false, mangle: false });
  }
  const turndown = window.TurndownService
    ? new window.TurndownService({
        headingStyle: 'atx',          // '#' headings, not setext underlines
        codeBlockStyle: 'fenced',     // ``` blocks
        bulletListMarker: '-',
        emDelimiter: '_',
        strongDelimiter: '**',
        linkStyle: 'inlined',
      })
    : null;

  let activeSourceKey = null;
  let activeGemId = null;
  let savedBody = '';            // last-known-saved markdown
  let saveTimer = null;
  let pendingPromise = null;
  let savingNow = false;
  let updatedAt = null;

  function isEnabled() {
    // Default ON. Only an explicit "false" string disables it.
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  }

  function applyEnabledState(on) {
    document.body.dataset.notepad = on ? 'on' : 'off';
    $reopen.hidden = on;
  }

  function setStatus(state, text) {
    $status.classList.remove('dirty', 'saving', 'saved', 'error');
    if (state) $status.classList.add(state);
    $status.textContent = text || '';
  }

  function updateStats(html) {
    const text = ($editor.innerText || '').trim();
    if (!text) {
      $stats.textContent = updatedAt ? `last saved ${relativeTime(updatedAt)}` : '';
      return;
    }
    const words = text.split(/\s+/).filter(Boolean).length;
    const chars = text.length;
    const when = updatedAt ? ` · saved ${relativeTime(updatedAt)}` : '';
    $stats.textContent = `${words} word${words === 1 ? '' : 's'} · ${chars} char${chars === 1 ? '' : 's'}${when}`;
  }

  function refreshHasNotesDot(sourceKey, hasNotes) {
    if (!sourceKey) return;
    document.querySelectorAll(`.gem-card[data-source-key="${cssEscape(sourceKey)}"]`)
      .forEach((card) => {
        const rankRow = card.querySelector('.gem-rank-row');
        if (!rankRow) return;
        const dot = rankRow.querySelector('.has-notes-dot');
        if (hasNotes && !dot) {
          const span = document.createElement('span');
          span.className = 'has-notes-dot';
          span.title = 'You have notes on this gem';
          span.setAttribute('aria-label', 'Has notes');
          rankRow.querySelector('span:first-child')?.appendChild(span);
        } else if (!hasNotes && dot) {
          dot.remove();
        }
      });
  }

  function cssEscape(s) {
    // Keep this dependency-free: CSS.escape exists in modern browsers.
    return window.CSS?.escape ? window.CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function htmlToMarkdown() {
    if (!turndown) return $editor.innerText || '';
    // contenteditable browsers love wrapping plain text in <div>/<br>.
    // Normalize before turndown to keep the markdown clean.
    const html = $editor.innerHTML
      .replace(/<div><br\s*\/?><\/div>/gi, '<br>')
      .replace(/<div>/gi, '<br>')
      .replace(/<\/div>/gi, '');
    return turndown.turndown(html).trim();
  }

  function markdownToHtml(md) {
    if (!md) return '';
    if (!window.marked) return escapeHtml(md);
    return window.marked.parse(md);
  }

  function showEmpty() {
    $body.hidden = true;
    $empty.hidden = false;
  }
  function showBody() {
    $empty.hidden = true;
    $body.hidden = false;
  }

  function clear() {
    activeSourceKey = null;
    activeGemId = null;
    savedBody = '';
    updatedAt = null;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    $editor.innerHTML = '';
    setStatus(null, '');
    $stats.textContent = '';
    showEmpty();
  }

  function loadForGem(gem) {
    if (!gem || !gem.source_key) {
      // No source_key → can't reliably store; treat as disabled.
      $body.hidden = true;
      $empty.hidden = false;
      $empty.querySelector('.notepad-empty-hint').textContent =
        'This gem has no stable source key — notepad disabled.';
      return;
    }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    showBody();
    $empty.querySelector('.notepad-empty-hint').textContent = 'Pick a gem to write notes.';
    activeSourceKey = gem.source_key;
    activeGemId = gem.notepad?.gem_id ?? null;
    savedBody = gem.notepad?.body || '';
    updatedAt = gem.notepad?.updated_at || null;
    $editor.innerHTML = markdownToHtml(savedBody);
    setStatus(null, '');
    updateStats();
  }

  async function flushPendingSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      await performSave();
    } else if (pendingPromise) {
      try { await pendingPromise; } catch {}
    }
  }

  async function performSave() {
    if (!activeSourceKey) return;
    const md = htmlToMarkdown();
    if (md === savedBody) {
      setStatus(null, '');
      return;
    }
    savingNow = true;
    setStatus('saving', 'saving…');
    try {
      pendingPromise = api('/api/gems/notepad', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_key: activeSourceKey, body: md }),
      });
      const res = await pendingPromise;
      savedBody = md;
      updatedAt = res?.updated_at || new Date().toISOString();
      const hasNotes = !!md.trim();
      refreshHasNotesDot(activeSourceKey, hasNotes);
      // Mirror has_notepad on the in-memory state so future renders
      // (e.g. after a bucket move re-fetches the run) keep the dot.
      if (state.currentGem && state.currentGem.source_key === activeSourceKey) {
        state.currentGem.notepad = {
          ...(state.currentGem.notepad || {}),
          body: md,
          updated_at: updatedAt,
          words: res?.words ?? 0,
        };
      }
      setStatus('saved', updatedAt ? `saved ${relativeTime(updatedAt)}` : 'saved');
      updateStats();
    } catch (e) {
      setStatus('error', `save failed: ${e.message}`);
    } finally {
      savingNow = false;
      pendingPromise = null;
    }
  }

  function scheduleSave() {
    if (!activeSourceKey) return;
    setStatus('dirty', 'editing…');
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      performSave();
    }, SAVE_DEBOUNCE_MS);
  }

  // ── editing commands ─────────────────────────────────

  function focusEditor() { $editor.focus(); }

  function execCmd(cmd) {
    focusEditor();
    switch (cmd) {
      case 'bold':       document.execCommand('bold'); break;
      case 'italic':     document.execCommand('italic'); break;
      case 'h2':         document.execCommand('formatBlock', false, 'H2'); break;
      case 'ul':         document.execCommand('insertUnorderedList'); break;
      case 'ol':         document.execCommand('insertOrderedList'); break;
      case 'code':       wrapInline('code'); break;
      case 'quote':      document.execCommand('formatBlock', false, 'BLOCKQUOTE'); break;
      case 'clear':      document.execCommand('removeFormat'); break;
    }
    scheduleSave();
  }

  function wrapInline(tagName) {
    // No execCommand for <code>; do a manual wrap of the selection.
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) {
      // Insert empty <code> and put the caret inside it.
      const el = document.createElement(tagName);
      el.textContent = '​'; // zero-width so the tag has size to enter
      range.insertNode(el);
      range.setStart(el, 1);
      range.setEnd(el, 1);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    const fragment = range.extractContents();
    const wrapper = document.createElement(tagName);
    wrapper.appendChild(fragment);
    range.insertNode(wrapper);
    sel.removeAllRanges();
    const newRange = document.createRange();
    newRange.selectNodeContents(wrapper);
    sel.addRange(newRange);
  }

  // ── wiring ────────────────────────────────────────────

  $editor.addEventListener('input', () => scheduleSave());

  // Paste-as-plain-text — keeps the editor free of foreign styles.
  $editor.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text);
  });

  // ⌘S inside the editor flushes the pending save immediately.
  $editor.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      flushPendingSave();
    }
  });

  // ⌘\ anywhere toggles the drawer.
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
      e.preventDefault();
      toggle();
    }
  });

  $toolbar?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cmd]');
    if (!btn) return;
    e.preventDefault();
    execCmd(btn.dataset.cmd);
  });

  function toggle() {
    const next = !isEnabled();
    localStorage.setItem(STORAGE_KEY, next ? 'true' : 'false');
    applyEnabledState(next);
    if (next) focusEditor();
  }
  $reopen.addEventListener('click', toggle);
  $collapse.addEventListener('click', toggle);

  // Save on tab away / page hide so a closed window can't drop edits.
  window.addEventListener('beforeunload', () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      // Best effort: synchronous fetch via sendBeacon when there's pending data.
      if (activeSourceKey && htmlToMarkdown() !== savedBody) {
        const md = htmlToMarkdown();
        navigator.sendBeacon?.(
          '/api/gems/notepad',
          new Blob(
            [JSON.stringify({ source_key: activeSourceKey, body: md })],
            { type: 'application/json' },
          ),
        );
      }
    }
  });

  // Initial state on page load.
  applyEnabledState(isEnabled());

  return { loadForGem, clear, flushPendingSave, toggle };
})();

// ─── home / inbox ─────────────────────────────────────
//
// Inbox landing view. One row per run. The synthesis is the unit —
// click a row to open the run viewer; click the brand to come back.
// Read state lives in localStorage so the unread bold is meaningful
// across sessions. Search filters across topic, nickname, headline,
// and synthesis snippet on every keystroke.
//
// Page transitions are CSS-driven via body[data-page]; this module
// just sets the attribute and renders the list.

const HOME_READ_KEY = 'rh:home:read';

function getReadSet() {
  try {
    const raw = localStorage.getItem(HOME_READ_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}
function markRead(ts) {
  const set = getReadSet();
  if (set.has(ts)) return;
  set.add(ts);
  try { localStorage.setItem(HOME_READ_KEY, JSON.stringify([...set])); } catch {}
}

function enterHome() {
  document.body.dataset.page = 'home';
  // Reset run-scoped selection so any background reconcile doesn't try
  // to redraw a gem list that's not on screen.
  state.currentRunId = null;
  state.currentRun = null;
  state.currentGem = null;
  renderHome().catch((e) => {
    const $empty = $('#home-empty');
    $empty.hidden = false;
    $empty.innerHTML = `<strong>Couldn't load runs</strong>${escapeHtml(e.message)}`;
  });
}

function enterRunView() {
  document.body.dataset.page = 'run';
}

// Headline picker. Synthesis headline wins; otherwise topic; otherwise
// nickname; otherwise the raw timestamp. Keeps every row meaningful
// even for older runs that pre-date the synthesizer's h1 convention.
function homeHeadline(r) {
  const h = r.preview?.headline?.trim();
  if (h) return h;
  if (r.topic) return r.topic;
  if (r.nickname) return r.nickname;
  return formatRunDate(r.timestamp);
}

// "Sender" — what shows in the topic column. Topic is the rich signal
// (what was the hunt about); nickname is the friendly handle. Topics
// can be very long, so we lean on the column's overflow-ellipsis.
function homeTopic(r) {
  if (r.in_progress) return 'in progress';
  if (r.incomplete) return 'incomplete';
  return r.nickname || (r.topic ? r.topic.split('—')[0].trim() : 'untitled');
}

function homeSnippet(r) {
  if (r.in_progress) return 'scouts running…';
  if (r.incomplete) return 'this run did not finish — open to see the log';
  return r.preview?.snippet || '';
}

function homeGemBadge(r) {
  if (r.in_progress || r.incomplete) return '';
  const kept = r.gems_kept ?? 0;
  const borderline = r.gems_borderline ?? 0;
  const total = kept + borderline;
  if (!total) return '<span class="home-gems">no gems</span>';
  if (!borderline) return `<span class="home-gems"><strong>${kept}</strong> gems</span>`;
  return `<span class="home-gems"><strong>${kept}</strong>+${borderline} gems</span>`;
}

function homeState(r) {
  if (r.in_progress) return 'running';
  if (r.incomplete) return 'incomplete';
  return 'done';
}

function homeRowHTML(r, read) {
  const state = homeState(r);
  const headlineText = homeHeadline(r);
  const label = escapeHtml(headlineText);
  const ariaLabel = escapeHtml(
    (r.nickname || headlineText).slice(0, 60).replace(/\s+\S*$/, '')
  );
  return `
    <li class="home-row" role="button" tabindex="0"
        data-ts="${escapeHtml(r.timestamp)}"
        data-state="${state}"
        data-read="${read ? 'true' : 'false'}">
      <span class="home-dot" aria-hidden="true"></span>
      <span class="home-topic">${escapeHtml(homeTopic(r))}</span>
      <div class="home-body">
        <div class="home-headline">${label}</div>
        <div class="home-snippet">${escapeHtml(homeSnippet(r))}</div>
      </div>
      <div class="home-meta">
        ${homeGemBadge(r)}
        <span class="home-time">${escapeHtml(formatRunDate(r.timestamp))}</span>
      </div>
      <button class="home-row-delete" type="button" tabindex="-1"
              data-ts="${escapeHtml(r.timestamp)}"
              aria-label="Delete ${ariaLabel}"
              title="Delete hunt">${SVG_TRASH}</button>
    </li>
  `;
}

function matchesHomeSearch(r, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [
    r.topic, r.nickname, r.timestamp, r.backend,
    r.preview?.headline, r.preview?.snippet,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(needle);
}

let homeRuns = [];
async function renderHome() {
  homeRuns = await api('/api/home');
  drawHome();
  // Auto-open the top row's synthesis so the reader pane is never
  // empty on a non-empty inbox. Preserves the user's selection if
  // they've already picked a run during this session.
  if (homeRuns.length) {
    const target = selectedHomeTs && homeRuns.find((r) => r.timestamp === selectedHomeTs)
      ? selectedHomeTs
      : homeRuns[0].timestamp;
    selectRunOnHome(target);
  } else {
    selectedHomeTs = null;
    $('#home-reader').hidden = true;
    $('#home-reader-empty').hidden = false;
  }
}

function drawHome() {
  const $list = $('#home-list');
  const $empty = $('#home-empty');
  const q = ($('#home-search-input')?.value || '').trim();
  const readSet = getReadSet();
  const filtered = homeRuns.filter((r) => matchesHomeSearch(r, q));
  if (!homeRuns.length) {
    $list.innerHTML = '';
    $empty.hidden = false;
    $empty.innerHTML = `
      <strong>No runs yet</strong>
      Start a hunt to see its synthesis here.
    `;
    return;
  }
  if (!filtered.length) {
    $list.innerHTML = '';
    $empty.hidden = false;
    $empty.innerHTML = `
      <strong>Nothing matches "${escapeHtml(q)}"</strong>
      Try a topic word, a nickname, or part of a synthesis.
    `;
    return;
  }
  $empty.hidden = true;
  $list.innerHTML = filtered.map((r) => homeRowHTML(r, readSet.has(r.timestamp))).join('');
}

function wireHome() {
  $('#home-link')?.addEventListener('click', enterHome);
  $('#home-new-run')?.addEventListener('click', () => {
    // Reuse the existing new-run modal — header button is hidden on
    // home, so this is the only path in from the inbox.
    $('#new-run-btn')?.click();
  });
  const $search = $('#home-search-input');
  if ($search) {
    $search.addEventListener('input', () => {
      drawHome();
      // If the currently-selected run was filtered out, auto-select
      // the top of the filtered list so the reader pane stays useful.
      const stillVisible = $('#home-list')
        ?.querySelector(`.home-row[data-ts="${selectedHomeTs}"]`);
      if (!stillVisible) {
        const first = $('#home-list')?.querySelector('.home-row');
        if (first) selectRunOnHome(first.dataset.ts);
      }
    });
    $search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $search.value = '';
        drawHome();
      }
    });
  }
  $('#home-list')?.addEventListener('click', (e) => {
    const del = e.target.closest('.home-row-delete');
    if (del) {
      e.stopPropagation();
      deleteRunFromHome(del.dataset.ts);
      return;
    }
    const row = e.target.closest('.home-row');
    if (!row) return;
    selectRunOnHome(row.dataset.ts);
  });
  $('#home-list')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.home-row');
    if (!row) return;
    e.preventDefault();
    selectRunOnHome(row.dataset.ts);
  });
  // Reader pane CTA — takes the selected run into the hunt viewer.
  $('#home-reader-open')?.addEventListener('click', () => {
    if (!selectedHomeTs) return;
    openRunInViewer(selectedHomeTs);
  });
  // Topic line toggles the full-prompt panel. Only fires when the
  // run has a real topic; clicks on a non-expandable row are no-ops
  // (the affordance is also visually hidden via the CSS class).
  $('#home-reader-topic')?.addEventListener('click', () => {
    const btn = $('#home-reader-topic');
    if (!btn.classList.contains('home-reader-topic--expandable')) return;
    const pre = $('#home-reader-prompt');
    const expanded = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    pre.hidden = expanded;
  });
}

let selectedHomeTs = null;

// Pick a run from the inbox. Marks it read, highlights it in the list,
// and loads its synthesis into the reader pane. Stays on the home page.
async function selectRunOnHome(ts) {
  if (!ts) return;
  selectedHomeTs = ts;
  markRead(ts);
  // Update the row state in-place so the user gets immediate feedback
  // (selected highlight + read transition) without a full re-render
  // that would scroll-jump the list.
  $$('.home-row').forEach((row) => {
    row.dataset.selected = row.dataset.ts === ts ? 'true' : 'false';
    if (row.dataset.ts === ts) row.dataset.read = 'true';
  });
  await renderReader(ts);
}

// "Go to hunt" — leave the inbox and open the run viewer for this run.
async function openRunInViewer(ts) {
  if (!ts) return;
  markRead(ts);
  await loadRun(ts, { autoSynthesis: false }).catch((e) => {
    console.warn('open run from home failed', e);
  });
}

// Trash drawer on a row → opens the styled delete-confirm modal.
// Blocks in-progress runs up-front (no modal needed — there's nothing
// to confirm). The modal's confirm button executes the actual delete.
function deleteRunFromHome(ts) {
  const r = homeRuns.find((x) => x.timestamp === ts);
  if (!r) return;
  if (r.in_progress) {
    alert(`Can't delete this hunt — it's currently running. Stop the hunt first.`);
    return;
  }
  openDeleteModal(r);
}

// Pending-delete target. The modal's confirm button reads from this,
// so the modal can be reused for any row without re-binding listeners.
let pendingDelete = null;

function openDeleteModal(r) {
  const dialog = $('#home-delete-modal');
  if (!dialog) return;
  pendingDelete = r;
  const raw = (r.nickname || homeHeadline(r) || formatRunDate(r.timestamp))
    .replace(/\s+/g, ' ')
    .trim();
  const label = raw.length > 100 ? raw.slice(0, 100).replace(/\s+\S*$/, '') + '…' : raw;
  $('#home-delete-target').innerHTML = `<strong>${escapeHtml(label)}</strong>`;
  $('#home-delete-explain').textContent = r.incomplete
    ? 'The folder and log will be removed. This cannot be undone.'
    : 'This removes the folder, manifest, synthesis, and per-run buckets. Gems remain in cross-run memory. This cannot be undone.';
  dialog.showModal();
  // Move focus to Cancel by default — destructive action shouldn't be
  // one-keystroke-away on a freshly-opened dialog.
  dialog.querySelector('button.ghost[data-close]')?.focus();
}

function closeDeleteModal() {
  pendingDelete = null;
  const dialog = $('#home-delete-modal');
  if (dialog?.open) dialog.close();
}

async function confirmDeleteFromModal() {
  const r = pendingDelete;
  if (!r) return;
  const ts = r.timestamp;
  const $btn = $('#home-delete-confirm');
  $btn.disabled = true;
  $btn.textContent = 'Deleting…';
  try {
    const res = await fetch(`/api/runs/${encodeURIComponent(ts)}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      alert(`Could not delete: ${body.error || res.status}`);
      return;
    }
  } catch (e) {
    alert(`Could not delete: ${e.message}`);
    return;
  } finally {
    $btn.disabled = false;
    $btn.textContent = 'Delete hunt';
  }
  if (selectedHomeTs === ts) selectedHomeTs = null;
  closeDeleteModal();
  await renderHome();
  // Keep state.runs in sync for the picker dropdown / run-view paths.
  loadRuns().catch(() => {});
}

function wireDeleteModal() {
  const dialog = $('#home-delete-modal');
  if (!dialog) return;
  dialog.querySelectorAll('[data-close]').forEach((el) =>
    el.addEventListener('click', closeDeleteModal)
  );
  $('#home-delete-confirm')?.addEventListener('click', confirmDeleteFromModal);
  // Backdrop click closes too. <dialog> reports clicks on the backdrop
  // as clicks on the dialog element itself (the form-content children
  // never bubble that target up), so we check target === dialog.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) closeDeleteModal();
  });
  // ESC is handled natively by <dialog> — but make sure we clear the
  // pending target so a stale reference can't fire after re-open.
  dialog.addEventListener('close', () => { pendingDelete = null; });
}

wireDeleteModal();

async function renderReader(ts) {
  const run = homeRuns.find((r) => r.timestamp === ts);
  if (!run) return;
  const $empty = $('#home-reader-empty');
  const $reader = $('#home-reader');
  $empty.hidden = true;
  $reader.hidden = false;
  // Topic line — collapsed view shows a one-line preview; clicking
  // expands a <pre> block below to show the full prompt as written.
  // Only runs with a real topic field get the expand affordance;
  // nickname-only / timestamp-only rows have nothing more to reveal.
  const topicText = run.topic || run.nickname || formatRunDate(run.timestamp);
  $('#home-reader-topic-text').textContent = topicText;
  $('#home-reader-prompt').textContent = run.topic || '';
  // Reset to collapsed on every selection — switching runs shouldn't
  // surprise the user with someone else's open prompt panel.
  $('#home-reader-topic').setAttribute('aria-expanded', 'false');
  $('#home-reader-prompt').hidden = true;
  $('#home-reader-topic').classList.toggle('home-reader-topic--expandable', !!run.topic);
  $('#home-reader-time').textContent = formatRunDate(run.timestamp);
  $('#home-reader-title').textContent = homeReaderTitle(run);
  $('#home-reader-gems').innerHTML = homeReaderStats(run);
  $('#home-reader-backend').textContent = run.backend ? `· ${run.backend}` : '';
  const $body = $('#home-reader-body');
  // Reset the scroll so opening a new run starts at the top of its
  // synthesis, not mid-document.
  const $reader2 = $('#home-reader');
  $reader2.scrollTop = 0;
  if (run.in_progress) {
    $body.innerHTML = `<p><em>This hunt is still running. Open the hunt to follow scouts live.</em></p>`;
    return;
  }
  if (run.incomplete || !run.synthesis_written) {
    $body.innerHTML = `<p><em>No synthesis for this run yet.</em> Open the hunt to see the log and any partial output.</p>`;
    return;
  }
  $body.innerHTML = '<p><em>Loading synthesis…</em></p>';
  try {
    const md = await api(`/api/runs/${ts}/synthesis`);
    $body.innerHTML = window.marked ? window.marked.parse(md) : escapeHtml(md);
  } catch (e) {
    $body.innerHTML = `<p><em>Couldn't load synthesis: ${escapeHtml(e.message)}</em></p>`;
  }
}

function homeReaderTitle(r) {
  const h = r.preview?.headline?.trim();
  if (h) return h;
  if (r.topic) return r.topic.split('—')[0].trim();
  if (r.nickname) return r.nickname;
  return formatRunDate(r.timestamp);
}

function homeReaderStats(r) {
  const parts = [];
  const kept = r.gems_kept ?? 0;
  const borderline = r.gems_borderline ?? 0;
  if (kept || borderline) {
    const inner = borderline
      ? `<strong>${kept}</strong>+${borderline} gems`
      : `<strong>${kept}</strong> gems`;
    parts.push(inner);
  } else {
    parts.push('no gems kept');
  }
  return parts.join(' · ');
}

wireHome();

// Bootstrap: populate runs in the background, then paint the inbox.
// loadRuns() no longer auto-opens a run; the inbox is the landing view.
(async () => {
  try {
    await loadRuns();
  } catch (e) {
    console.warn('loadRuns failed', e);
  }
  enterHome();
})();

checkRunningOnLoad();
connectStream();
