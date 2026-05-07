#!/usr/bin/env node
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (firstError) {
    const bundled = path.join(
      os.homedir(),
      '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'
    );
    try {
      return require(bundled);
    } catch {
      throw firstError;
    }
  }
}

const { chromium } = loadPlaywright();
const port = process.env.PORT || '5050';
const url = `http://localhost:${port}/`;

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() =>
      typeof runPanelState !== 'undefined' &&
      typeof runPanelEls !== 'undefined' &&
      typeof showRunPanel === 'function' &&
      typeof appendEvent === 'function'
    );

    const backend = await page.evaluate(() => {
      const visible = document.querySelector('.run-panel:not([hidden])');
      const b = visible?.dataset.backend || 'claude';
      if (!runPanelState[b]?.runId) {
        showRunPanel(b, {
          config: { backend: b, topic: 'terminal log smoke probe', depth: 'probe', preset: 'probe' },
          runId: 'terminal-log-smoke',
          startedAt: new Date().toISOString(),
          status: 'completed',
          mode: 'historical',
        });
      }
      return b;
    });

    const hasDiagnosticButton = await page.$(`.run-panel[data-backend="${backend}"] .run-panel-copy-diagnostic`);
    assert.ok(hasDiagnosticButton, 'copy diagnostic button exists');

    const diagnostic = await page.evaluate((b) => buildRunDiagnosticMd(b, runPanelState[b]), backend);
    assert.match(diagnostic, /^# Repo Hunter diagnostic/m);
    assert.match(diagnostic, /^## Recent meaningful events/m);
    assert.match(diagnostic, /^## Next action/m);
    assert.equal(diagnostic.includes('{"'), false, 'diagnostic avoids raw JSON');

    const injected = await page.evaluate((b) => {
      const log = runPanelEls[b].log;
      setLogLayer(b, 'balance');
      const before = log.querySelectorAll('.scout-summary').length;
      const stamp = new Date().toISOString();
      const spawn = {
        type: 'agent_spawn',
        ts: stamp,
        payload: { agent_label: 'probe-scout', agent_name: 'Hanna', agent_id: 'toolu_probe' },
      };
      const ret = {
        type: 'agent_return',
        ts: stamp,
        payload: {
          agent_label: 'probe-scout',
          agent_name: 'Hanna',
          agent_id: 'toolu_probe',
          outcome: 'returned',
          duration_ms: 64000,
          text: 'found one thing',
        },
      };
      const cand = {
        type: 'candidate',
        ts: stamp,
        payload: {
          scout_id: 'probe-scout',
          agent_label: 'probe-scout',
          agent_name: 'Hanna',
          repo: 'owner/repo',
          headline: 'test finding',
          source_key: 'owner/repo:README.md',
          provenance: 'verified',
        },
      };
      const phase = {
        type: 'phase',
        ts: stamp,
        payload: { phase: 'wave2_walkers', status: 'started' },
      };
      appendEvent(b, spawn);
      appendEvent(b, ret);
      const candidateRow = appendEvent(b, cand);
      bumpScoutCandidateCount(b, cand);
      const phaseRow = appendEvent(b, phase);
      const summaries = [...log.querySelectorAll('.scout-summary')];
      const summary = summaries[summaries.length - 1];
      const member = log.querySelector(`.scout-member[data-scout-group-id="${summary?.dataset.scoutGroupId}"]`);
      return {
        before,
        summaryCount: summaries.length,
        summaryText: summary?.textContent || '',
        collapsedMemberDisplay: member ? getComputedStyle(member).display : 'missing',
        candidateVisible: getComputedStyle(candidateRow).display !== 'none',
        candidateRole: candidateRow.getAttribute('role'),
        candidateProvenance: candidateRow.querySelector('.provenance-label')?.textContent || '',
        phaseProvenance: phaseRow.querySelector('.provenance-label')?.textContent || '',
      };
    }, backend);

    assert.ok(injected.summaryCount > injected.before, 'scout summary was created');
    assert.ok(injected.summaryText.includes('Hanna returned'), 'summary says scout returned');
    assert.ok(injected.summaryText.includes('1 finding'), 'summary counts finding');
    assert.equal(injected.collapsedMemberDisplay, 'none', 'scout internals collapsed by default');
    assert.equal(injected.candidateVisible, true, 'finding row remains visible');
    assert.equal(injected.candidateRole, 'button', 'finding row remains clickable');
    assert.equal(injected.candidateProvenance, 'verified', 'explicit candidate provenance shown');
    assert.equal(injected.phaseProvenance, 'verified', 'phase provenance shown');

    const expanded = await page.evaluate((b) => {
      const log = runPanelEls[b].log;
      setLogLayer(b, 'balance');
      const summary = [...log.querySelectorAll('.scout-summary')].at(-1);
      summary.click();
      const member = log.querySelector(`.scout-member[data-scout-group-id="${summary.dataset.scoutGroupId}"]`);
      const expandedDisplay = getComputedStyle(member).display;
      setLogLayer(b, 'full');
      const fullDisplay = getComputedStyle(member).display;
      return { expandedDisplay, fullDisplay, layer: log.dataset.layer };
    }, backend);
    assert.notEqual(expanded.expandedDisplay, 'none', 'summary click reveals scout internals in Balance');
    assert.notEqual(expanded.fullDisplay, 'none', 'Full exposes scout internals');
    assert.equal(expanded.layer, 'full', 'Full layer set');

    await page.focus(`.run-panel[data-backend="${backend}"] .run-log`);
    await page.keyboard.press('/');
    const focusedSearch = await page.$eval(
      `.run-panel[data-backend="${backend}"] .run-log-find-input`,
      (el) => document.activeElement === el
    );
    assert.equal(focusedSearch, true, '/ focuses log search');
    await page.keyboard.type('Hanna');
    await page.keyboard.press('Escape');
    const cleared = await page.$eval(
      `.run-panel[data-backend="${backend}"] .run-log-find-input`,
      (el) => el.value
    );
    assert.equal(cleared, '', 'Esc clears search input');

    await page.focus(`.run-panel[data-backend="${backend}"] .run-log`);
    await page.keyboard.press('f');
    await page.keyboard.press('b');
    await page.keyboard.press('u');
    const layer = await page.$eval(`.run-panel[data-backend="${backend}"] .run-log`, (el) => el.dataset.layer);
    assert.equal(layer, 'full', 'density shortcuts work from log focus');

    await page.evaluate((b) => setLogSearch(b, 'Hanna', { scroll: false }), backend);
    await page.focus(`.run-panel[data-backend="${backend}"] .run-log`);
    await page.keyboard.press('j');
    await page.keyboard.press('k');
    const matchCount = await page.$eval(
      `.run-panel[data-backend="${backend}"] .run-log-find-count`,
      (el) => el.textContent
    );
    assert.ok(matchCount.includes('/'), 'j/k walk search matches when search is active');

    await page.setViewportSize({ width: 1024, height: 800 });
    const overlaps = await page.$$eval('.run-panel:not([hidden]) .run-panel-bar > *', (nodes) => {
      const rects = nodes
        .filter((n) => getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().width > 0)
        .map((n) => ({ cls: n.className, r: n.getBoundingClientRect() }));
      const bad = [];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i].r;
          const b = rects[j].r;
          const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          if (x > 1 && y > 1) bad.push([rects[i].cls, rects[j].cls]);
        }
      }
      return bad;
    });
    assert.deepEqual(overlaps, [], '1024px panel bar has no overlapping controls');

    console.log('terminal-log-ux-smoke passed');
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
})().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exitCode = 1;
});
