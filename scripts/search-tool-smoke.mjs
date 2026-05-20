#!/usr/bin/env node
// Smoke test for scripts/search-tool.mjs.
//
// Offline mode (default): validates the abstraction's shape against
// in-memory mock results — no `gh`, no `claude --print`, no network.
// Verifies canonicalizeUrl rules, deriveSourceKey shape, and the
// normalized web-hit envelope.
//
// Live mode: set LIVE_WEB_SEARCH=1 to actually spawn
// `claude --print --allowedTools WebSearch` for the acceptance query
// `search('borger.dk forms', { backend: 'web' })` and verify real hits
// come back with the documented evidence shape.

import assert from 'node:assert/strict';
import {
  search,
  searchWeb,
  canonicalizeUrl,
  deriveSourceKey,
} from './search-tool.mjs';

const liveWeb = process.env.LIVE_WEB_SEARCH === '1';

await testCanonicalizeUrl();
await testDeriveSourceKey();
await testWebBackendMocked();

if (liveWeb) {
  await testWebBackendLive();
} else {
  console.log('skipping live web search (set LIVE_WEB_SEARCH=1 to enable)');
}

console.log('search-tool-smoke passed');

// ─── tests ──────────────────────────────────────────────────────────

async function testCanonicalizeUrl() {
  // Lowercase scheme + host.
  assert.equal(
    canonicalizeUrl('HTTPS://Borger.DK/forms'),
    'https://borger.dk/forms',
  );
  // Drop default ports.
  assert.equal(
    canonicalizeUrl('https://example.com:443/x'),
    'https://example.com/x',
  );
  assert.equal(
    canonicalizeUrl('http://example.com:80/x'),
    'http://example.com/x',
  );
  // Drop fragment.
  assert.equal(
    canonicalizeUrl('https://example.com/x#section'),
    'https://example.com/x',
  );
  // Drop tracking params, sort the rest.
  assert.equal(
    canonicalizeUrl('https://example.com/?utm_source=foo&b=2&a=1&fbclid=xx'),
    'https://example.com/?a=1&b=2',
  );
  // Trailing-slash collapse (non-root).
  assert.equal(
    canonicalizeUrl('https://example.com/foo/'),
    'https://example.com/foo',
  );
  assert.equal(
    canonicalizeUrl('https://example.com/'),
    'https://example.com/',
  );
  // No scheme — assume https.
  assert.equal(
    canonicalizeUrl('borger.dk/blanket'),
    'https://borger.dk/blanket',
  );
  // Empty / garbage input returns ''.
  assert.equal(canonicalizeUrl(''), '');
  assert.equal(canonicalizeUrl('::not::a::url'), '');
}

async function testDeriveSourceKey() {
  // GitHub-shape meta.
  assert.equal(
    deriveSourceKey({ source: { repo: 'foo/bar', path: 'README.md' } }),
    'foo/bar:README.md',
  );
  // GitHub meta without path → .repo fallback.
  assert.equal(
    deriveSourceKey({ source: { repo: 'foo/bar' } }),
    'foo/bar:.repo',
  );
  // Web-shape meta.
  assert.equal(
    deriveSourceKey({
      source: { backend: 'web', url: 'https://borger.dk/forms' },
    }),
    'web:https://borger.dk/forms',
  );
  // Web fallback: no backend field but no repo + URL present.
  assert.equal(
    deriveSourceKey({ source: { url: 'https://example.com/page?utm_source=z' } }),
    'web:https://example.com/page',
  );
  // Nothing derivable.
  assert.equal(deriveSourceKey({ source: {} }), null);
  assert.equal(deriveSourceKey(null), null);
  // Bare meta (no .source wrapper) still works.
  assert.equal(
    deriveSourceKey({ backend: 'web', url: 'https://example.com/' }),
    'web:https://example.com/',
  );
}

async function testWebBackendMocked() {
  const mock = [
    {
      url: 'https://borger.dk/blanket/123?utm_source=test',
      title: 'Sample form page',
      excerpt: 'A 500-character markdown excerpt would live here...',
    },
    {
      url: 'https://virk.dk/myndigheder',
      title: 'Virk page',
      excerpt: 'Another excerpt.',
      favicon: 'https://virk.dk/favicon.ico',
    },
  ];
  const results = await searchWeb('borger.dk forms', {
    mockResults: mock,
  });
  assert.equal(results.length, 2);
  for (const hit of results) {
    assert.equal(hit.backend, 'web');
    assert.equal(hit.search_kind, 'web');
    assert.match(hit.source_key, /^web:/);
    assert.equal(typeof hit.url, 'string');
    assert.equal(typeof hit.title, 'string');
    assert.equal(typeof hit.evidence.excerpt, 'string');
    assert.equal(typeof hit.evidence.fetched_at, 'string');
  }
  // Canonicalization: utm_source stripped from source_key.
  assert.equal(
    results[0].source_key,
    'web:https://borger.dk/blanket/123',
  );
  // Top-level `search()` dispatch by backend.
  const viaSearch = await search('borger.dk forms', {
    backend: 'web',
    mockResults: mock,
  });
  assert.equal(viaSearch.length, 2);
  assert.equal(viaSearch[0].source_key, results[0].source_key);
}

async function testWebBackendLive() {
  const results = await search('borger.dk forms', {
    backend: 'web',
    limit: 5,
    timeoutMs: 180_000,
  });
  console.log(`live web search returned ${results.length} hits`);
  assert.ok(Array.isArray(results), 'live web search must return an array');
  assert.ok(results.length > 0, 'live web search returned 0 hits');
  for (const hit of results) {
    assert.equal(hit.backend, 'web');
    assert.match(hit.source_key, /^web:https?:\/\//);
    assert.ok(typeof hit.url === 'string' && hit.url.startsWith('http'));
    assert.ok(typeof hit.title === 'string' && hit.title.length > 0);
    assert.ok(
      typeof hit.evidence.excerpt === 'string',
      'live hit missing evidence.excerpt',
    );
  }
}
