#!/usr/bin/env node

import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HUNT_TOOLS = path.join(ROOT, 'scripts', 'hunt-tools.mjs');

const cases = [
  {
    topic: 'find a fast JSON parser in Rust',
    backend: 'github',
    profile: 'library',
  },
  {
    topic: 'Public Sector Design Dialect - borger.dk virk.dk sundhed.dk',
    backend: 'web',
    profile: 'gov-pattern',
  },
  {
    topic: '# Domain Name Hunt - Master Prompt ... dataforvaltning.dk-class brief',
    backend: 'web',
    profile: 'domain-availability',
  },
  {
    topic: 'Reverse-engineer competitor pricing pages for Linear, Notion, Vercel',
    backend: 'web',
    profile: 'competitor',
  },
  {
    topic: 'Find official GDPR / NIS2 compliance guidance for Danish public agencies',
    backend: 'web',
    profile: 'regulatory-source',
  },
  {
    topic: 'Find old abandoned self-improving AI agent repositories',
    backend: 'github',
    profile: 'buried-treasure',
  },
  {
    topic: 'React UI implementation patterns for dense admin dashboards',
    backend: 'github',
    profile: 'pattern',
  },
  {
    topic: 'Compare rendered docs and source repos for GOV.UK Design System components',
    backend: 'hybrid',
    profile: 'gov-pattern',
  },
  {
    topic: 'Hunt for repos and posts about RAG evaluation methodologies',
    backend: 'hybrid',
    profile: 'library',
  },
];

for (const testCase of cases) {
  const result = spawnSync(process.execPath, [
    HUNT_TOOLS,
    'classify-topic',
    '--topic',
    testCase.topic,
  ], {
    cwd: ROOT,
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(`classify-topic failed for ${JSON.stringify(testCase.topic)}: ${result.stderr || result.stdout}`);
  }
  const route = JSON.parse(result.stdout);
  assert.equal(route.backend, testCase.backend, `${testCase.topic} backend`);
  assert.equal(route.profile, testCase.profile, `${testCase.topic} profile`);
  assert.equal(Array.isArray(route.signals_matched), true, `${testCase.topic} signals`);
}

console.log(`classify-topic-test passed (${cases.length} cases)`);
