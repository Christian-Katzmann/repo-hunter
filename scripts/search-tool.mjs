#!/usr/bin/env node
// Repo Hunter — search-tool abstraction.
//
// One interface, two backends. The orchestrator and preflight call
// `search(query, opts)` and get back a normalized result list, no matter
// whether the actual search hit GitHub code/repo search or the open web.
//
// Backends:
//   - "github": shells out to `gh search code` / `gh search repos`
//     (existing behavior, lifted here from hunt-tools.mjs so preflight
//     and any future caller share one implementation).
//   - "web":    spawns `claude --print --allowedTools WebSearch,WebFetch`
//     with a tiny prompt asking for JSON results. This mirrors what a
//     scout subagent does inside its own session, just driven from Node
//     so preflight + standalone tests can use it too.
//
// Escape hatch: swapping in Tavily/Brave/Exa later is one new module
// behind the same `search(query, opts) → results[]` contract. See the
// Phase 1.1 decision doc (docs/v2-decisions/web-backend.md, Decision 1).
//
// Result shape (normalized across backends):
//   {
//     backend: "github" | "web",
//     search_kind: "code" | "repo" | "web",
//     source_key: "owner/repo:path" | "web:<canonical-url>",
//     url, title,
//     evidence: { ... backend-specific },
//     raw: <untouched provider response>,
//   }

import { spawnSync } from 'node:child_process';
import { domainToASCII } from 'node:url';

const SUPPORTED_BACKENDS = new Set(['github', 'web']);

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'msclkid', 'ref', 'source',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'yclid', '_hsenc', '_hsmi',
]);

export async function search(query, opts = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new Error('search(): query must be a non-empty string');
  }
  const backend = opts.backend || 'github';
  if (!SUPPORTED_BACKENDS.has(backend)) {
    throw new Error(`search(): unknown backend: ${backend}`);
  }
  if (backend === 'github') return searchGitHub(query, opts);
  return searchWeb(query, opts);
}

// ─── GitHub backend ────────────────────────────────────────────────────

export function searchGitHub(query, opts = {}) {
  const kind = opts.search_kind || opts.searchKind || 'code';
  if (kind === 'repo') return searchGitHubRepos(query, opts);
  if (kind === 'code') return searchGitHubCode(query, opts);
  throw new Error(`searchGitHub(): unknown search_kind: ${kind}`);
}

function searchGitHubCode(query, opts) {
  const limit = clampLimit(opts.limit, 10, 100);
  const hits = ghJson([
    'search', 'code', query,
    '--json', 'repository,path,textMatches',
    '--limit', String(limit),
  ]);
  return hits.map((hit) => {
    const repo = hit.repository?.fullName
      || hit.repository?.nameWithOwner
      || hit.repository?.name
      || 'unknown/repo';
    const filePath = hit.path || '';
    const fragments = (hit.textMatches || [])
      .map((m) => m.fragment || '')
      .filter(Boolean);
    return {
      backend: 'github',
      search_kind: 'code',
      source_key: `${repo}:${filePath}`,
      url: hit.repository?.url
        ? `${hit.repository.url}/blob/HEAD/${filePath}`
        : null,
      title: `${repo}:${filePath}`,
      repo,
      path: filePath,
      evidence: {
        text_matches: fragments,
        fragment: fragments[0] || '',
      },
      raw: hit,
    };
  });
}

function searchGitHubRepos(query, opts) {
  const limit = clampLimit(opts.limit, 10, 100);
  const args = [
    'search', 'repos', query,
    '--stars', '>=25',
    '--include-forks=false',
    '--match', 'name,description,readme',
    '--sort', 'stars',
    '--order', 'desc',
    '--json', 'fullName,description,stargazersCount,createdAt,updatedAt,pushedAt,isArchived,language,url',
    '--limit', String(limit),
  ];
  if (opts.stale) args.splice(3, 0, '--updated', '<2021-01-01');
  const hits = ghJson(args);
  return hits.map((hit) => ({
    backend: 'github',
    search_kind: 'repo',
    source_key: `${hit.fullName}:.repo`,
    url: hit.url,
    title: hit.fullName,
    repo: hit.fullName,
    path: '.repo',
    evidence: {
      description: hit.description || '',
      stars: hit.stargazersCount,
      pushed_at: hit.pushedAt,
      is_archived: hit.isArchived,
      language: hit.language,
    },
    raw: hit,
  }));
}

function ghJson(args) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `gh ${args.join(' ')} failed`);
  }
  return JSON.parse(result.stdout || '[]');
}

// ─── Web backend ──────────────────────────────────────────────────────
//
// We invoke `claude --print` as a sub-process and ask it to use the
// WebSearch (and optionally WebFetch) tools. Output is parsed as JSON.
// This is the same evidence-shape a scout subagent will produce inside
// its own session — just driven from Node so preflight + standalone
// tests share the path.

export async function searchWeb(query, opts = {}) {
  const limit = clampLimit(opts.limit, 5, 20);
  const fetchPages = opts.fetch_pages ?? opts.fetchPages ?? false;
  const timeoutMs = Number(opts.timeoutMs ?? opts.timeout_ms ?? 120_000);
  const claudeBin = opts.claudeBin || process.env.REPO_HUNTER_CLAUDE_BIN || 'claude';

  if (opts.mockResults) {
    return opts.mockResults.slice(0, limit).map((hit) => normalizeWebHit(hit));
  }

  const prompt = buildWebSearchPrompt(query, { limit, fetchPages });
  const allowedTools = fetchPages ? 'WebSearch,WebFetch' : 'WebSearch';
  const args = [
    '--print',
    '--allowedTools', allowedTools,
    '--output-format', 'json',
    prompt,
  ];

  const result = spawnSync(claudeBin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `claude --print exit ${result.status}`);
  }

  const text = extractFinalText(result.stdout);
  const hits = parseJsonArray(text);
  return hits.slice(0, limit).map(normalizeWebHit);
}

function buildWebSearchPrompt(query, { limit, fetchPages }) {
  const fetchHint = fetchPages
    ? `For each result, also use WebFetch to grab the page and extract a 500-2000 character markdown excerpt that demonstrates why it matches the query. Include it as "excerpt".`
    : `Use the snippet from the search result as "excerpt".`;
  return [
    `You are a search tool. Use WebSearch to find up to ${limit} relevant pages for the query below.`,
    `Query: ${query}`,
    fetchHint,
    `Respond with ONLY a JSON array, no surrounding prose. Each element MUST have:`,
    `  { "url": "<page url>", "title": "<page title>", "excerpt": "<quoted text>" }`,
    `Optional fields: "favicon" (favicon URL), "fetched_at" (ISO timestamp).`,
    `If the search returns nothing, respond with [].`,
  ].join('\n');
}

function extractFinalText(stdout) {
  if (!stdout) return '';
  const trimmed = stdout.trim();
  if (!trimmed) return '';
  // `claude --print --output-format json` returns one JSON object whose
  // `result` field is the final assistant text. Be liberal about parse
  // failures so a stray non-JSON wrapper doesn't kill us.
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.result === 'string') return parsed.result;
    if (typeof parsed?.response === 'string') return parsed.response;
    if (Array.isArray(parsed)) return JSON.stringify(parsed);
    if (parsed && typeof parsed === 'object') return JSON.stringify(parsed);
  } catch {
    // fall through
  }
  return trimmed;
}

function parseJsonArray(text) {
  if (!text) return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // try to recover an array embedded in surrounding prose
  }
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return [];
}

function normalizeWebHit(hit) {
  const url = String(hit.url || '').trim();
  const canonical = url ? canonicalizeUrl(url) : '';
  const fetchedAt = hit.fetched_at || hit.fetchedAt || new Date().toISOString();
  return {
    backend: 'web',
    search_kind: 'web',
    source_key: canonical ? `web:${canonical}` : null,
    url,
    canonical_url: canonical,
    title: String(hit.title || '').trim() || url,
    favicon: hit.favicon || faviconFor(url),
    evidence: {
      excerpt: String(hit.excerpt || hit.snippet || '').trim(),
      fetched_at: fetchedAt,
    },
    raw: hit,
  };
}

function faviconFor(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/favicon.ico`;
  } catch {
    return null;
  }
}

// ─── URL canonicalization & source-key derivation ──────────────────────
//
// Rules per Phase 1.1 decision doc (Decision 4):
//   1. Lowercase scheme + host.
//   2. Drop default ports (:80 for http, :443 for https).
//   3. Drop URL fragment (#section).
//   4. Drop common tracking params: utm_*, fbclid, gclid, mc_*, ref, source.
//   5. Sort remaining query params alphabetically by key.
//   6. Collapse trailing slash for non-root paths (/foo/ → /foo).
//   7. Percent-decode safe characters; leave reserved chars escaped.

export function canonicalizeUrl(input) {
  if (!input || typeof input !== 'string') return '';
  let raw = input.trim();
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+\-.]*:/i.test(raw)) raw = `https://${raw}`;
  let url;
  try { url = new URL(raw); } catch { return ''; }

  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === 'http:' && url.port === '80')
   || (url.protocol === 'https:' && url.port === '443')) {
    url.port = '';
  }
  url.hash = '';

  const params = [...url.searchParams.entries()]
    .filter(([key]) => !isTrackingParam(key));
  params.sort(([a], [b]) => a.localeCompare(b));
  // Rebuild searchParams atomically.
  for (const k of [...url.searchParams.keys()]) url.searchParams.delete(k);
  for (const [k, v] of params) url.searchParams.append(k, v);

  // Trailing-slash collapse (non-root).
  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.replace(/\/+$/, '');
  }

  // Safe percent-decode of the path. URL already keeps reserved chars
  // escaped on serialization, so this only flattens obvious overescapes.
  try {
    const decoded = decodeURI(url.pathname);
    url.pathname = encodeURI(decoded);
  } catch {
    // leave as-is on weird sequences
  }

  return url.toString();
}

function isTrackingParam(key) {
  const lower = String(key || '').toLowerCase();
  if (TRACKING_PARAMS.has(lower)) return true;
  if (lower.startsWith('utm_')) return true;
  if (lower.startsWith('mc_')) return true;
  return false;
}

export function canonicalizeDomain(input) {
  if (!input || typeof input !== 'string') return '';
  let raw = input.trim().normalize('NFC').toLowerCase();
  if (!raw) return '';
  raw = raw.replace(/^domain:/i, '').trim();

  try {
    if (/^[a-z][a-z0-9+\-.]*:\/\//i.test(raw)) {
      raw = new URL(raw).hostname;
    }
  } catch {
    return '';
  }

  raw = raw
    .replace(/^\*\./, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .trim();
  if (!raw || !raw.includes('.')) return '';

  const ascii = domainToASCII(raw);
  if (!ascii || !ascii.includes('.')) return '';
  const labels = ascii.split('.');
  if (labels.some((label) => !label || label.length > 63)) return '';
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) return '';
  return ascii.toLowerCase();
}

function deriveDomainSourceKey(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const candidate = meta.ascii_domain
    || meta.domain
    || meta.display_domain
    || (meta.profile === 'domain-availability' ? meta.title : null);
  if (meta.profile !== 'domain-availability' && !canonicalizeDomain(String(candidate || ''))) {
    return null;
  }
  const domain = canonicalizeDomain(String(candidate || ''));
  return domain ? `domain:${domain}` : null;
}

// `meta` is the gem meta block (or anything shaped like it). Returns the
// namespaced source_key — `domain:<ascii-fqdn>` for domain-availability
// gems, `web:<canonical-url>` for other web gems, the existing
// `owner/repo:path` shape for GitHub gems, or null when none is derivable.
export function deriveSourceKey(meta) {
  if (!meta) return null;
  const domainSourceKey = deriveDomainSourceKey(meta);
  if (domainSourceKey) return domainSourceKey;
  const source = meta.source || meta;
  const url = source.canonical_url || source.url;
  if (url && (source.backend === 'web' || !source.repo)) {
    const canonical = canonicalizeUrl(url);
    if (canonical) return `web:${canonical}`;
  }
  if (source.repo) {
    const sourcePath = source.path || '.repo';
    return `${source.repo}:${sourcePath}`;
  }
  if (url) {
    const canonical = canonicalizeUrl(url);
    if (canonical) return `web:${canonical}`;
  }
  return null;
}

function clampLimit(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}
