#!/usr/bin/env node

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  search as searchTool,
  canonicalizeUrl,
  canonicalizeDomain,
  deriveSourceKey,
} from './search-tool.mjs';

const ROOT = process.env.REPO_HUNTER_ROOT
  ? path.resolve(process.env.REPO_HUNTER_ROOT)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIGEST = path.join(ROOT, 'digest', 'runs');
const DB_PATH = process.env.REPO_HUNTER_DB || path.join(ROOT, 'state', 'findings.db');

const DOMAIN_AVAILABILITY_MCP = {
  id: 'mcp-domain-availability',
  required: true,
  command: 'uvx',
  args: [
    '--python=3.10',
    '--from',
    'git+https://github.com/imprvhub/mcp-domain-availability',
    'mcp-domain-availability',
  ],
  expected_tools: ['check_domain'],
};

const DOMAIN_LENSES = [
  {
    id: 'literal-word',
    label: 'literal public-sector vocabulary',
    prompt: 'literal Danish and English terms from the brief',
  },
  {
    id: 'place-name',
    label: 'place or institution naming',
    prompt: 'place-like names that feel credible in Danish public-sector contexts',
  },
  {
    id: 'older-word',
    label: 'older or civic vocabulary',
    prompt: 'older, official, or civic words that still read clearly today',
  },
  {
    id: 'function-verb',
    label: 'function or verb naming',
    prompt: 'verbs and service functions implied by the product',
  },
  {
    id: 'adjacent-concept',
    label: 'adjacent concept naming',
    prompt: 'nearby concepts that preserve the brief without repeating it',
  },
];

const VALID_PHASES = new Set([
  'setup',
  'wave1',
  'wave2_refined',
  'wave2_walkers',
  'wave3',
  'final_eval',
  'synthesis',
]);

const PROFILE_DEFS = {
  skills: {
    gem_def:
      'Gem shape: opinionated, expertise-carrying workflow with clear when-to-use / when-not-to-use judgment. Accept signals: anti-patterns, named principles, dense workflow instructions, forensic + implement pairings.',
    mode: 'code',
    backend: 'github',
  },
  'buried-treasure': {
    gem_def:
      'Gem shape: old or stalled repo with a useful idea that was too costly to execute before, but could now be revived by an AI-assisted builder. Accept signals: ambitious README, real workflow pain, stale pushedAt, incomplete but valuable architecture.',
    mode: 'repo',
    backend: 'github',
  },
  library: {
    gem_def:
      'Gem shape: reusable library or engine with a strong technical point of view. Accept signals: why/design/principles sections, explicit tradeoffs, opinionated defaults, clear comparison to alternatives.',
    mode: 'mixed',
    backend: 'github',
  },
  pattern: {
    gem_def:
      'Gem shape: distinctive product, UI, UX, or implementation move embedded in real code. Accept signals: design decision notes, named tricks, production context, why-this-choice explanations.',
    mode: 'code',
    backend: 'github',
  },
  // ─── Web-shaped profiles (Phase 1.1 decision 5) ──────────────────────
  // These describe gems that live on the rendered web, not in source
  // code. They pair with `compile-assignments-web` and the web scout
  // template. Each profile carries `mode: 'web'` so callers can branch
  // without a separate switch.
  'gov-pattern': {
    gem_def:
      'Gem shape: a specific UI/UX/microcopy pattern from a credible public-sector website (a form field, a status badge, an error message, a multi-step flow) that meaningfully departs from SaaS-default conventions. Accept signals: rendered page with the pattern visible, exact microcopy quoted, named institution, accessibility framing, hex codes/dimensions where relevant.',
    mode: 'web',
    backend: 'web',
  },
  competitor: {
    gem_def:
      'Gem shape: a specific product, marketing, onboarding, or pricing move from a competitor page that reveals their stance — not the surface, the reasoning behind it. Accept signals: feature page with named choice, comparison table that excludes a category on purpose, blog post articulating a tradeoff, changelog entry showing trajectory.',
    mode: 'web',
    backend: 'web',
  },
  'domain-content': {
    gem_def:
      'Gem shape: substantive page from inside a target domain (vendor, regulator, knowledge base) that demonstrates a concrete practice, decision, or named process. Accept signals: page with worked examples, domain-specific terminology, dated text, links to authoritative source documents, not marketing chrome.',
    mode: 'web',
    backend: 'web',
  },
  'design-system-page': {
    gem_def:
      'Gem shape: a rendered design-system documentation page (NOT the source repo) that explains a component or pattern with rule + rationale + do/dont examples. Accept signals: live preview, accessibility rationale, transplantable rule, named state variants, real-world usage embedded in the doc.',
    mode: 'web',
    backend: 'web',
  },
  'regulatory-source': {
    gem_def:
      'Gem shape: an official regulatory, legal, or policy page that defines a requirement, classification, threshold, or compliance baseline. Accept signals: government/standards-body domain, dated text, structured articles or paragraphs, normative language, citations to underlying law.',
    mode: 'web',
    backend: 'web',
  },
  'domain-availability': {
    gem_def:
      'Gem shape: a viable domain-name candidate whose primary TLD is available or convincingly clear, with a per-TLD availability map, evidence source, trademark or brand-collision flags, and a short audience-fit note. Accept signals: high-confidence WHOIS/DNS evidence, primary TLD checked first, secondary TLDs used as tie-breakers, exact-name trademark checks from official surfaces, and a plain reason the name fits the audience.',
    mode: 'web',
    backend: 'web',
    assignment_strategy: 'domain-lenses',
    mcp_servers: [DOMAIN_AVAILABILITY_MCP],
  },
};

const WEB_PROFILES = new Set(
  Object.entries(PROFILE_DEFS)
    .filter(([, def]) => def.backend === 'web')
    .map(([name]) => name),
);

const GITHUB_PROFILES = new Set(
  Object.entries(PROFILE_DEFS)
    .filter(([, def]) => def.backend === 'github')
    .map(([name]) => name),
);

const DEFAULT_SKILLS_ASSIGNMENTS = [
  {
    scout_id: 'wave1-1',
    tier: 'T1',
    language: 'en',
    flavor: 'meta',
    search_kind: 'code',
    query: '"description: Use this skill when"',
    profile: 'skills',
  },
  {
    scout_id: 'wave1-2',
    tier: 'T4',
    language: 'en',
    flavor: 'thinking',
    search_kind: 'code',
    query: '"## When NOT to use"',
    profile: 'skills',
  },
  {
    scout_id: 'wave1-3',
    tier: 'T4',
    language: 'en',
    flavor: 'thinking',
    search_kind: 'code',
    query: '"## Anti-pattern"',
    profile: 'skills',
  },
  {
    scout_id: 'wave1-4',
    tier: 'T2',
    language: 'zh',
    flavor: 'any',
    search_kind: 'code',
    query: '适用场景',
    profile: 'skills',
  },
  {
    scout_id: 'wave1-5',
    tier: 'T2',
    language: 'ja',
    flavor: 'any',
    search_kind: 'code',
    query: 'スキル "使う"',
    profile: 'skills',
  },
];

main().catch((error) => {
  jsonOut({ status: 'error', error: error.message });
  process.exitCode = 1;
});

async function main() {
  const command = process.argv[2];
  if (!command || command === '--help' || command === '-h') {
    jsonOut({
      status: 'ok',
      commands: [
        'compile-assignments',
        'compile-assignments-web',
        'classify-topic',
        'memory-packet',
        'preflight-assignments',
        'record-run-start',
        'mark-phase',
        'record-scout-return',
        'record-gem',
        'promote-candidates',
        'build-synthesis-packet',
        'finalize-run',
      ],
    });
    return;
  }
  const input = await readInput(process.argv.slice(3));
  const handlers = {
    'compile-assignments': compileAssignments,
    'compile-assignments-web': compileAssignmentsWeb,
    'classify-topic': classifyTopicCommand,
    'memory-packet': memoryPacket,
    'preflight-assignments': preflightAssignments,
    'record-run-start': recordRunStart,
    'mark-phase': markPhase,
    'record-scout-return': recordScoutReturn,
    'record-gem': recordGem,
    'promote-candidates': promoteCandidates,
    'build-synthesis-packet': buildSynthesisPacket,
    'finalize-run': finalizeRun,
  };
  const handler = handlers[command];
  if (!handler) throw new Error(`unknown command: ${command}`);
  jsonOut(await handler(input));
}

function jsonOut(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function readInput(args) {
  const input = {};
  const unexpected = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--input') {
      const value = args[++i];
      if (value == null) throw new Error('--input requires a JSON value');
      if (i < args.length - 1) throw new Error(`unexpected argument after --input: ${formatArg(args[i + 1])}`);
      return JSON.parse(value || '{}');
    }
    if (arg === '--input-file') {
      const value = args[++i];
      if (value == null) throw new Error('--input-file requires a path');
      if (i < args.length - 1) throw new Error(`unexpected argument after --input-file: ${formatArg(args[i + 1])}`);
      return JSON.parse(await fs.readFile(value, 'utf8'));
    }
    if (arg.startsWith('--')) {
      const rawKey = arg.slice(2);
      const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const snakeKey = rawKey.replace(/-/g, '_');
      const next = args[i + 1];
      let value;
      if (next == null || next.startsWith('--')) {
        value = true;
      } else {
        value = next;
        i += 1;
      }
      input[key] = value;
      input[snakeKey] = value;
    } else {
      unexpected.push(arg);
    }
  }
  if (unexpected.length) {
    throw new Error(`unexpected positional argument(s): ${unexpected.map(formatArg).join(', ')}`);
  }
  if (!Object.keys(input).length && !process.stdin.isTTY) {
    const raw = await readStdin();
    if (raw.trim()) return JSON.parse(raw);
  }
  return input;
}

function formatArg(value) {
  return JSON.stringify(String(value).slice(0, 80));
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function requireRunId(input) {
  const runId = input.run_id || input.runId;
  if (!runId) throw new Error('run_id required');
  return String(runId);
}

function runDir(runId) {
  return path.join(DIGEST, runId);
}

async function safeRead(file) {
  return fs.readFile(file, 'utf8').catch(() => null);
}

async function readJsonFile(file, fallback = null) {
  const raw = await safeRead(file);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function writeJsonFile(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

function sq(value) {
  return value == null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`;
}

function dbQuery(sql) {
  try {
    const out = execFileSync('sqlite3', ['-json', DB_PATH], {
      input: sql,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return out.trim() ? JSON.parse(out) : [];
  } catch {
    return [];
  }
}

function dbExec(sql) {
  execFileSync('sqlite3', [DB_PATH], {
    input: sql,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function compileAssignments(input) {
  const runId = requireRunId(input);
  // Idempotency / launcher-precompile guard. If assignments.json already
  // exists with a `search_backend` field, treat the launcher as authoritative
  // and return the existing file unchanged. This prevents an orchestrator
  // that ignored REPO_HUNTER_ASSIGNMENTS_PRECOMPILED from clobbering a
  // pre-compiled web/hybrid plan with GitHub queries.
  const existingPath = path.join(runDir(runId), 'assignments.json');
  const existing = await readJsonFile(existingPath, null);
  if (existing && existing.search_backend && existing.search_backend !== 'github') {
    process.stderr.write(`compile-assignments: refusing to overwrite pre-compiled ${existing.search_backend} assignments\n`);
    return existing;
  }
  const topic = cleanTopic(input.topic || 'skills-hunt');
  const parsed = parseProfileOverride(topic);
  const normalizedTopic = parsed.topic || 'skills-hunt';
  const requestedProfiles = parseRequestedProfiles(input, GITHUB_PROFILES);
  const profiles = requestedProfiles?.length
    ? requestedProfiles
    : parsed.profiles?.length
    ? parsed.profiles
    : classifyProfiles(normalizedTopic);
  const topicSummary = summarizeTopic(normalizedTopic);
  const assignments = normalizedTopic === 'skills-hunt' && profiles.length === 1 && profiles[0] === 'skills'
    ? DEFAULT_SKILLS_ASSIGNMENTS
    : buildAssignmentsForTopic(normalizedTopic, profiles);
  const enriched = assignments.slice(0, 5).map((assignment, index) => ({
    scout_id: assignment.scout_id || `wave1-${index + 1}`,
    profile_gem_def: profileGemDef(assignment.profile || profiles[0]),
    ...assignment,
  }));
  const output = {
    status: 'ok',
    run_id: runId,
    topic: normalizedTopic,
    topic_summary: topicSummary,
    depth: input.depth || 'standard',
    preset: input.preset || 'balanced',
    backend: input.backend || 'claude',
    profiles_used: profiles,
    assignments: enriched,
    warnings: [],
  };
  if (profiles.length > 2) output.warnings.push('profile list capped to two profiles');
  await writeJsonFile(path.join(runDir(runId), 'assignments.json'), output);
  return output;
}

function cleanTopic(topic) {
  const text = String(topic || '').trim();
  if (!text || text === '{{TOPIC}}') return 'skills-hunt';
  return text;
}

function parseProfileOverride(topic, allowed = GITHUB_PROFILES) {
  const match = /^PROFILE=([a-z,-]+):\s*([\s\S]*)$/i.exec(topic);
  if (!match) return { topic, profiles: null };
  const profiles = match[1]
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => PROFILE_DEFS[p] && allowed.has(p))
    .slice(0, 2);
  if (profiles.includes('pattern') && profiles.includes('buried-treasure')) {
    return { topic: match[2].trim(), profiles: ['pattern'] };
  }
  const fallback = allowed.has('skills') ? ['skills'] : ['domain-content'];
  return { topic: match[2].trim(), profiles: profiles.length ? profiles : fallback };
}

function parseRequestedProfiles(input, allowed) {
  const raw = input.profile || input.profiles || input.route_profile || input.routeProfile;
  if (!raw) return null;
  const profiles = String(raw)
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => PROFILE_DEFS[p] && allowed.has(p))
    .slice(0, 2);
  return profiles.length ? profiles : null;
}

function classifyProfiles(topic) {
  const t = topic.toLowerCase();
  const profiles = [];
  if (/\b(old|abandoned|forgotten|stale|dormant|unmaintained|revive|resurrect|buried)\b/.test(t)) {
    profiles.push('buried-treasure');
  }
  if (/\b(library|libraries|framework|engine|sdk|runtime|package|tool|tools|tooling|toolkit|scanner|scanners|dashboard|platform)\b/.test(t)) {
    profiles.push('library');
  }
  if (/\b(ui|ux|interaction|animation|layout|pattern|component|design)\b/.test(t)) {
    profiles.push('pattern');
  }
  if (!profiles.length || /\b(skill|workflow|prompt|agent|method|mental model|principle|playbook)\b/.test(t)) {
    profiles.push('skills');
  }
  const unique = [...new Set(profiles)];
  if (unique.includes('pattern') && unique.includes('buried-treasure')) {
    return unique.filter((p) => p !== 'buried-treasure').slice(0, 2);
  }
  if (unique.includes('buried-treasure') && /\b(mechanism|framework|library|tool|docs|skill|workflow)\b/.test(t) && !unique.includes('library')) {
    unique.push('library');
  }
  return unique.slice(0, 2);
}

async function classifyTopicCommand(input) {
  const topic = cleanTopic(input.topic || input.text || 'skills-hunt');
  const hint = normalizeBackendHint(input.hint);
  return classifyTopic(topic, { hint });
}

function normalizeBackendHint(value) {
  const v = String(value || '').trim().toLowerCase();
  return ['github', 'web', 'hybrid'].includes(v) ? v : null;
}

function classifyTopic(topic, { hint = null } = {}) {
  const normalizedTopic = cleanTopic(topic || 'skills-hunt');
  const t = normalizedTopic.toLowerCase();
  const signals = new Set();
  const backendScores = { github: 0, web: 0, hybrid: 0 };
  const profileScores = {};

  const addBackend = (backend, weight, signal) => {
    backendScores[backend] += weight;
    if (signal) signals.add(`${backend}.${signal}`);
  };
  const addProfile = (profile, weight, signal) => {
    profileScores[profile] = (profileScores[profile] || 0) + weight;
    if (signal) signals.add(`${profile}: ${signal}`);
  };
  const has = (re) => re.test(t);

  if (hint) addBackend(hint, 0.28, `hint:${hint}`);
  if (normalizedTopic === 'skills-hunt') {
    addBackend('github', 1.1, 'default-topic');
    addProfile('skills', 1.0, 'default-topic');
  }

  const domains = extractTopicDomains(normalizedTopic);
  if (domains.length) {
    addBackend('web', 0.32 + Math.min(0.22, domains.length * 0.04), 'named-domain');
    if (domains.some((d) => /(?:^|\.)gov(?:\.|$)|borger\.dk|virk\.dk|sundhed\.dk|retsinformation\.dk|skat\.dk|digst\.dk|nldesignsystem|digital\.gov/.test(d))) {
      addProfile('gov-pattern', 0.72, 'public-sector-domain');
    }
  }

  if (has(/\b(domain name hunt|domain naming|available domain|domain availability|availability map)\b/)) {
    addBackend('web', 0.92, 'availability-intent');
    addProfile('domain-availability', 1.35, 'domain-name-hunt');
  }
  if (has(/\b(primary tld|secondary tlds?|tld|whois|registrar|trademark|clearance|brand collision)\b/)) {
    addBackend('web', 0.62, 'domain-clearance-term');
    addProfile('domain-availability', 1.05, 'tld-clearance');
  }
  if (has(/\b[a-z0-9-]+\.(?:dk|com|eu|org|net|io|ai)-class\b/)) {
    addBackend('web', 0.55, 'domain-class-brief');
    addProfile('domain-availability', 0.86, 'domain-class-brief');
  }

  if (has(/\b(website|web site|page|pricing|landing page|docs page|knowledge base|regulator page|policy page|public content|screenshot|microcopy|rendered|fetch)\b/)) {
    addBackend('web', 0.5, 'page-shaped');
  }
  if (has(/\b(government|public[- ]sector|kommune|borger|virk|sundhed|retsinformation|digitaliseringsstyrelsen|digst|mitid|gov\.uk|uswds|18f|digital\.gov)\b/)) {
    addBackend('web', 0.46, 'public-sector');
    addProfile('gov-pattern', 0.82, 'public-sector');
  }
  if (has(/\b(design system|designsystem|component library|pattern library|style guide|component docs?|do\/dont|do and don)\b/)) {
    addBackend('web', 0.28, 'design-system-docs');
    addProfile('design-system-page', 0.72, 'design-system-docs');
  }
  if (has(/\b(competitor|competing|alternative|alternatives|versus|vs\.?|teardown|reverse[- ]engineer|pricing page|positioning|launch|onboarding)\b/)) {
    addBackend('web', 0.48, 'competitor-research');
    addProfile('competitor', 0.9, 'competitor-research');
  }
  if (has(/\b(regulation|regulatory|law|legal|compliance|gdpr|nis2|ai act|directive|standard|iso\s?\d{4,5}|article \d+|paragraph|official guidance)\b/)) {
    addBackend('web', 0.64, 'regulatory-source');
    addProfile('regulatory-source', 0.92, 'regulatory-source');
  }

  if (has(/\b(github|repo|repos|repositories|open[- ]source|source code|code|implementation|examples?|package|manifest)\b/)) {
    addBackend('github', 0.5, 'source-artifact');
  }
  if (has(/\b(library|libraries|framework|sdk|runtime|cli|engine|parser|scanner|linter|plugin|mcp server|package|tooling|api|rag|evaluation|evals?)\b/)) {
    addBackend('github', 0.62, 'library-artifact');
    addProfile('library', 0.86, 'library-artifact');
  }
  if (has(/\b(ui|ux|interaction|animation|layout|component|design pattern|implementation pattern|admin dashboard|dense dashboard|production trick)\b/)) {
    addBackend('github', 0.32, 'implementation-pattern');
    addProfile('pattern', 0.78, 'implementation-pattern');
  }
  if (has(/\b(old|abandoned|forgotten|stale|dormant|unmaintained|revive|resurrect|buried)\b/)) {
    addBackend('github', 0.42, 'buried-treasure');
    addProfile('buried-treasure', 0.94, 'buried-treasure');
  }
  if (has(/\b(skill|workflow|prompt|agent|playbook|methodolog|mental model|principle)\b/)) {
    addBackend('github', 0.28, 'skill-workflow');
    addProfile('skills', 0.58, 'skill-workflow');
  }

  if (has(/\b(repos?|repositories|github|source|code)\b[\s\S]{0,80}\b(posts?|pages?|website|rendered|docs?|documentation|web)\b/)
    || has(/\b(posts?|pages?|website|rendered|docs?|documentation|web)\b[\s\S]{0,80}\b(repos?|repositories|github|source|code)\b/)
    || has(/\bcompare\b[\s\S]{0,80}\b(rendered|website|docs?|pages?)\b[\s\S]{0,80}\b(source|repos?|github|implementation)\b/)) {
    addBackend('hybrid', 1.15, 'explicit-mixed-evidence');
  }

  let backend = pickBackend(backendScores);
  let confidence = confidenceForScores(backend, backendScores);
  let fallbackReason = null;
  if (backendScores[backend] < 0.55) {
    backend = 'github';
    confidence = 0.45;
    fallbackReason = 'low_confidence_default';
    addProfile('skills', 0.1, 'low-confidence-default');
  }

  let profile = pickProfileByScore(profileScores);
  if (backend === 'web' && !WEB_PROFILES.has(profile)) {
    profile = classifyWebProfiles(normalizedTopic)[0] || 'domain-content';
  } else if (backend === 'github' && !GITHUB_PROFILES.has(profile)) {
    profile = classifyProfiles(normalizedTopic)[0] || 'skills';
  } else if (!profile || !PROFILE_DEFS[profile]) {
    profile = backend === 'web' ? 'domain-content' : 'skills';
  }

  return {
    backend,
    profile,
    confidence,
    signals_matched: [...signals],
    fallback_reason: fallbackReason,
  };
}

function pickBackend(scores) {
  if (scores.hybrid >= 1 && scores.web >= 0.45 && scores.github >= 0.45) return 'hybrid';
  return Object.entries(scores)
    .sort((a, b) => (b[1] - a[1]) || backendPriority(a[0]) - backendPriority(b[0]))[0][0];
}

function backendPriority(backend) {
  return backend === 'github' ? 0 : backend === 'web' ? 1 : 2;
}

function confidenceForScores(backend, scores) {
  const values = Object.entries(scores)
    .filter(([name]) => name !== 'hybrid' || backend === 'hybrid')
    .sort((a, b) => b[1] - a[1]);
  const top = scores[backend] || values[0]?.[1] || 0;
  const runner = values.find(([name]) => name !== backend)?.[1] || 0;
  const margin = top - runner;
  const confidence = 0.5 + (margin / Math.max(top + runner, 1)) * 0.38 + Math.min(top, 2.5) * 0.04;
  return Number(Math.max(0.35, Math.min(0.98, confidence)).toFixed(2));
}

function pickProfileByScore(scores) {
  const priority = {
    'domain-availability': 0,
    'regulatory-source': 1,
    'gov-pattern': 2,
    'design-system-page': 3,
    competitor: 4,
    library: 5,
    pattern: 6,
    'buried-treasure': 7,
    'domain-content': 8,
    skills: 9,
  };
  return Object.entries(scores)
    .sort((a, b) => (b[1] - a[1]) || (priority[a[0]] ?? 99) - (priority[b[0]] ?? 99))[0]?.[0] || null;
}

function summarizeTopic(topic) {
  return String(topic)
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, 260);
}

function searchableTopicText(topic) {
  return String(topic || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b(?:we|i)\s+(?:are\s+)?(?:am\s+)?(?:building|making|creating|working on)\s+[^,.;:\n]+[,.;:]\s*/ig, ' ')
    .replace(/\b(?:we're|i'm)\s+(?:building|making|creating|working on)\s+[^,.;:\n]+[,.;:]\s*/ig, ' ');
}

function keywords(topic) {
  const stop = new Set([
    'about', 'across', 'after', 'agent', 'agents', 'also', 'and', 'any', 'app',
    'application', 'are', 'around', 'because', 'being', 'build', 'building',
    'built', 'code', 'could', 'dashboard', 'docs', 'does', 'find', 'first',
    'for', 'from', 'github', 'have', 'into', 'local', 'local-first', 'looking',
    'making', 'modern', 'not', 'open', 'open-source', 'our', 'platform',
    'product', 'project', 'repo', 'repos', 'repositories', 'run', 'running',
    'runs', 'search', 'should', 'source', 'that', 'the', 'their', 'them',
    'these', 'this', 'tool', 'tools', 'use', 'user', 'when', 'where', 'with',
    'work',
  ]);
  const seen = new Set();
  const shortTerms = new Set(['ai', 'ci', 'cd']);
  return searchableTopicText(topic)
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((token) => (token.length >= 3 || shortTerms.has(token)) && !stop.has(token))
    .filter((token) => {
      if (seen.has(token)) return false;
      seen.add(token);
      return true;
    })
    .slice(0, 8);
}

// Connectives and gem-definition scaffolding that slip through the keyword
// stoplist but are never topic content. Left in, they produced boundary-
// spanning noise seeds like "querying over" / "over time" and let scouts
// search the "Want:" header word itself.
const SEED_STOP = new Set([
  'over', 'onto', 'upon', 'via', 'per', 'using', 'used', 'based', 'within',
  'without', 'through', 'toward', 'towards', 'beyond', 'atop', 'into', 'across',
  'around', 'among', 'amongst', 'versus', 'vs', 'etc',
  'want', 'wants', 'wanted', 'seeking', 'goal', 'gem', 'gems', 'reject',
  'rejects', 'welcome', 'welcomed', 'each', 'every', 'time', 'times',
  'local-first', 'open-source', 'state-of-the-art',
]);

// Two/three-letter tokens that are real, searchable technical terms.
const SHORT_TECH_SEEDS = new Set([
  'ai', 'ci', 'cd', 'ml', 'sql', 'llm', 'api', 'rag', 'sdk', 'orm', 'dsl',
  'tts', 'stt', 'p2p',
]);

// Restrict seed generation to the part of a topic that describes what to find:
// the headline and the Want: wishlist. Reject: lists anti-topic terms, and Per
// gem: often names private projects; searching either hurts gem yield.
function topicSearchText(topic) {
  let text = String(topic || '');
  const cut = text.search(/\b(?:reject|rejects|per[\s-]?gem)\b\s*:/i);
  if (cut > 0) text = text.slice(0, cut);
  return text.replace(/\b(?:want|wants|seeking|goal)\s*:/gi, ' ');
}

function topicSearchSeeds(topic) {
  const text = searchableTopicText(topicSearchText(topic)).toLowerCase();
  const seeds = [];
  const add = (seed) => {
    const normalized = seed.trim().replace(/\s+/g, ' ');
    if (normalized && !seeds.includes(normalized)) seeds.push(normalized);
  };

  if (/\b(?:security|vulnerabilit|scanner|scanners|sbom|sarif|slsa|supply chain|secret|secrets|prompt injection|codeql)\b/.test(text)) {
    add('sbom vulnerability');
    add('sarif scanner');
    add('slsa provenance');
    add('ci cd security');
    if (/\b(?:ai|llm|prompt|agent)\b/.test(text)) add('prompt injection');
    add('secret scanning');
    add('codeql security');
    add('dependency audit');
  }

  const isStrong = (token) =>
    token.includes('-') || token.length >= 4 || SHORT_TECH_SEEDS.has(token);

  // Hyphenated compounds such as semantic-layer, knowledge-tracing, and
  // dbt-metrics are usually high-signal seeds, but they can live deep in the
  // wishlist and get lost to keywords()' doc-order cap. Harvest them directly.
  const compounds = [...new Set(
    (text.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu) || [])
      .filter((compound) => compound.length >= 5 && !SEED_STOP.has(compound) && !/^\d/.test(compound)),
  )].sort((a, b) => a.split('-').length - b.split('-').length);

  // Concept bigrams, but only between two strong tokens - never a connective.
  const base = keywords(topicSearchText(topic)).filter((token) => !SEED_STOP.has(token));
  const bigrams = [];
  for (let i = 0; i < base.length - 1; i += 1) {
    if (isStrong(base[i]) && isStrong(base[i + 1])) bigrams.push(`${base[i]} ${base[i + 1]}`);
  }

  compounds.forEach(add);
  bigrams.filter((bigram) => bigram.includes('-')).forEach(add);
  bigrams.forEach(add);
  base.filter(isStrong).forEach(add);
  base.forEach(add);

  return seeds.slice(0, 8);
}

function seedAt(seeds, index, fallback) {
  return seeds[index] || seeds[index % Math.max(seeds.length, 1)] || fallback;
}

function repoQuery(seed, modifier) {
  if (/\bprompt injection\b/i.test(seed)) return `${seed} framework`;
  return seed.includes(' ') ? seed : `${seed} ${modifier}`;
}

function buildAssignmentsForTopic(topic, profiles) {
  const base = keywords(topic);
  const seeds = topicSearchSeeds(topic);
  const fallbackSeed = base.slice(0, 3).join(' ') || summarizeTopic(topic).split(/\s+/).slice(0, 3).join(' ');
  const primary = profiles[0] || 'skills';
  const has = (profile) => profiles.includes(profile);
  let shapes;
  if (has('library') && has('buried-treasure')) {
    shapes = [
      ['code', seedAt(seeds, 0, fallbackSeed), 'library', 'T1', 'en', 'stance'],
      ['code', seedAt(seeds, 1, fallbackSeed), 'library', 'T1', 'en', 'why'],
      ['code', seedAt(seeds, 2, fallbackSeed), 'library', 'T4', 'en', 'tradeoff'],
      ['repo', `${seedAt(seeds, 3, fallbackSeed)} framework`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${seedAt(seeds, 4, fallbackSeed)} automation`, 'buried-treasure', 'T2', 'zh', 'stale'],
    ];
  } else if (has('library')) {
    shapes = [
      ['code', seedAt(seeds, 0, fallbackSeed), 'library', 'T1', 'en', 'stance'],
      ['code', seedAt(seeds, 1, fallbackSeed), 'library', 'T1', 'en', 'why'],
      ['code', seedAt(seeds, 2, fallbackSeed), 'library', 'T4', 'en', 'tradeoff'],
      ['repo', repoQuery(seedAt(seeds, 3, fallbackSeed), 'library'), 'library', 'T3', 'en', 'active'],
      ['repo', repoQuery(seedAt(seeds, 4, fallbackSeed), 'framework'), 'library', 'T2', 'ja', 'active'],
    ];
  } else if (has('buried-treasure')) {
    shapes = [
      ['repo', `${seedAt(seeds, 0, fallbackSeed)} automation`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${seedAt(seeds, 1, fallbackSeed)} framework`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${seedAt(seeds, 2, fallbackSeed)} repair`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${seedAt(seeds, 3, fallbackSeed)} workflow`, 'buried-treasure', 'T4', 'en', 'stale'],
      ['repo', `${seedAt(seeds, 4, fallbackSeed)} platform`, 'buried-treasure', 'T2', 'zh', 'stale'],
    ];
  } else if (has('pattern')) {
    shapes = [
      ['code', `${seedAt(seeds, 0, fallbackSeed)} "design decision"`, 'pattern', 'T1', 'en', 'decision'],
      ['code', `${seedAt(seeds, 1, fallbackSeed)} "why we chose"`, 'pattern', 'T1', 'en', 'why'],
      ['code', `${seedAt(seeds, 2, fallbackSeed)} "the trick is"`, 'pattern', 'T3', 'en', 'implementation'],
      ['code', `${seedAt(seeds, 3, fallbackSeed)} 設計`, 'pattern', 'T2', 'zh', 'any'],
      ['code', `${seedAt(seeds, 4, fallbackSeed)} 使う`, 'pattern', 'T2', 'ja', 'any'],
    ];
  } else {
    shapes = [
      ['code', `${seedAt(seeds, 0, fallbackSeed)} "when not to use"`, primary, 'T1', 'en', 'thinking'],
      ['code', `${seedAt(seeds, 1, fallbackSeed)} "anti-pattern"`, primary, 'T4', 'en', 'thinking'],
      ['code', `${seedAt(seeds, 2, fallbackSeed)} "principles"`, primary, 'T3', 'en', 'meta'],
      ['code', `${seedAt(seeds, 3, fallbackSeed)} 適用場景`, primary, 'T2', 'zh', 'any'],
      ['code', `${seedAt(seeds, 4, fallbackSeed)} 使う`, primary, 'T2', 'ja', 'any'],
    ];
  }
  return shapes.map(([search_kind, query, profile, tier, language, flavor], index) => ({
    scout_id: `wave1-${index + 1}`,
    search_kind,
    query: query.trim().replace(/\s+/g, ' '),
    profile,
    tier,
    language,
    flavor,
    stale: profile === 'buried-treasure' || (has('buried-treasure') && search_kind === 'repo'),
  }));
}

function profileGemDef(profile) {
  return PROFILE_DEFS[profile]?.gem_def || PROFILE_DEFS.skills.gem_def;
}

function profileMcpServers(profile) {
  const servers = PROFILE_DEFS[profile]?.mcp_servers;
  return Array.isArray(servers) ? servers.map((server) => ({ ...server })) : [];
}

// ─── compile-assignments-web (Phase 3.2 / Decision 5: fork cleanly) ────
//
// Web hunts have natural-language phrase queries (often with `site:`
// restrictors), a different profile catalog (gov-pattern, competitor,
// domain-content, design-system-page, regulatory-source), and parallel
// dispatch (WebSearch has no per-minute rate cap at our scale).
//
// This lives as a sibling of `compileAssignments` rather than a flag on
// it because the two diverge meaningfully in query shape, profile
// catalog, and preflight strategy. See docs/v2-decisions/web-backend.md
// Decision 5 for the rationale.
async function compileAssignmentsWeb(input) {
  const runId = requireRunId(input);
  const topic = cleanTopic(input.topic || 'web-hunt');
  const parsed = parseProfileOverride(topic, WEB_PROFILES);
  const normalizedTopic = parsed.topic || topic;
  const requestedProfiles = parseRequestedProfiles(input, WEB_PROFILES);
  const profiles = requestedProfiles?.length
    ? requestedProfiles
    : parsed.profiles?.length
    ? parsed.profiles
    : classifyWebProfiles(normalizedTopic);
  const topicSummary = summarizeTopic(normalizedTopic);
  const capture = (input.capture || 'text').toLowerCase() === 'screenshot'
    ? 'screenshot'
    : 'text';
  const assignments = buildWebAssignmentsForTopic(normalizedTopic, profiles);
  // Future specialized profiles use the same path: add an inline
  // `mcp_servers` array to the profile entry (for example
  // `library-eval` could declare a package-registry MCP), and the
  // compiler will carry it into every matching assignment.
  const enriched = assignments.slice(0, 5).map((assignment, index) => {
    const profile = assignment.profile || profiles[0];
    const mcpServers = profileMcpServers(profile);
    return {
      scout_id: assignment.scout_id || `wave1-${index + 1}`,
      profile_gem_def: profileGemDef(profile),
      capture,
      ...assignment,
      ...(mcpServers.length ? { mcp_servers_required: mcpServers } : {}),
    };
  });
  const output = {
    status: 'ok',
    run_id: runId,
    topic: normalizedTopic,
    topic_summary: topicSummary,
    depth: input.depth || 'standard',
    preset: input.preset || 'balanced',
    backend: input.backend || 'claude',
    search_backend: 'web',
    capture,
    profiles_used: profiles,
    assignments: enriched,
    warnings: [],
  };
  if (profiles.length > 2) output.warnings.push('profile list capped to two profiles');
  await writeJsonFile(path.join(runDir(runId), 'assignments.json'), output);
  return output;
}

function classifyWebProfiles(topic) {
  const t = topic.toLowerCase();
  const picked = [];
  const has = (re) => re.test(t);
  if (has(/\b(domain name hunt|domain naming|available domain|domain availability|availability map|primary tld|secondary tlds?|whois|registrar|trademark|clearance|brand collision)\b/)
    || has(/\b[a-z0-9-]+\.(?:dk|com|eu|org|net|io|ai)-class\b/)) {
    picked.push('domain-availability');
  }
  if (has(/\b(gov|government|public[- ]sector|borger|virk|sundhed|skat|nemlog|mitid|digst|retsinformation|gov\.uk|18f|estonia\.ee|gov\.au|nldesignsystem|digital\.gov)\b/)) {
    picked.push('gov-pattern');
  }
  if (has(/\b(design system|designsystem|component library|pattern library|style guide|gov\.uk design|uswds)\b/)) {
    picked.push('design-system-page');
  }
  if (has(/\b(competitor|competing|alternative|vs\.|versus|teardown|reverse[- ]engineer|landing page|pricing page|positioning|launch)\b/)) {
    picked.push('competitor');
  }
  if (has(/\b(regulation|regulatory|law|legal|compliance|gdpr|nis2|ai act|directive|standard|iso\s?\d{4,5}|article \d+|paragraph)\b/)) {
    picked.push('regulatory-source');
  }
  // Always include domain-content as a generic fallback when nothing else fired.
  if (!picked.length) picked.push('domain-content');
  // Cap at 2 to keep query allocation tractable.
  return picked.slice(0, 2);
}

// Pull domains the user explicitly named in the topic (borger.dk,
// virk.dk, gov.uk, …). These become `site:` restrictors. Cap at 8 so a
// brief that lists 20 ministry sites doesn't crowd out broader queries.
function extractTopicDomains(topic) {
  const counts = new Map();
  const firstSeenAt = new Map();
  // Unicode-letter-aware so Danish-special chars (æ ø å) and other
  // Latin-1 letters survive the boundary. Lookbehind/lookahead replace
  // `\b` because `\b` is ASCII-only and would split "beskæftigelse.dk"
  // at the ø.
  const re = /(?<![\p{L}0-9-])((?:[\p{L}0-9](?:[\p{L}0-9-]*[\p{L}0-9])?\.)+(?:dk|com|org|net|eu|uk|gov(?:\.[a-z]{2})?|edu|io|ai|nl|de|fr|se|no|fi|ee|au|us))(?![\p{L}0-9-])/giu;
  let match;
  while ((match = re.exec(topic)) !== null) {
    const d = match[1].toLowerCase();
    if (d.startsWith('e.g') || d.endsWith('.md') || d.endsWith('.json')) continue;
    counts.set(d, (counts.get(d) || 0) + 1);
    if (!firstSeenAt.has(d)) firstSeenAt.set(d, match.index);
  }
  // Rank by occurrence frequency (a domain mentioned in a list of
  // primary properties beats a one-off product reference), tiebreak
  // by first-seen position. This avoids the "the deliverable lives
  // at foo.com" mention crowding out the real scrape targets.
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (firstSeenAt.get(a[0]) - firstSeenAt.get(b[0])))
    .slice(0, 8)
    .map(([d]) => d);
}

// Aspect words for web hunts — what slice of a site we're asking about.
// These bias query generation away from the SaaS-defaults the GitHub
// builder would produce and toward concrete pattern hunts.
function extractWebAspects(topic) {
  const aspects = [
    ['form', /\b(form|input|field|blanket|skema|formul)/i],
    ['error', /\b(error|fejl|warning|invalid|validation)/i],
    ['status', /\b(status|state|progress|under behandling|modtaget|afgjort)/i],
    ['color', /\b(color|colour|palette|hex|farve|brand)/i],
    ['typography', /\b(typograph|font|type scale|line height|leading)/i],
    ['microcopy', /\b(microcopy|micro[- ]copy|copy|wording|label|hint)/i],
    ['trust', /\b(trust|credibility|authentic|legitimate|institution)/i],
    ['onboarding', /\b(onboarding|signup|sign[- ]up|welcome|first run)/i],
    ['pricing', /\b(pricing|plan|tier|paywall|subscription)/i],
    ['accessibility', /\b(accessibility|a11y|aria|wcag)/i],
    ['empty-state', /\b(empty state|no data|nothing here)/i],
    ['multi-step', /\b(multi[- ]step|wizard|stepper|flow|indberet)/i],
  ];
  const hits = aspects.filter(([, re]) => re.test(topic)).map(([name]) => name);
  if (hits.length) return hits.slice(0, 6);
  // Fall back to generic content axes if nothing matched.
  return ['pattern', 'principle', 'example'];
}

function detectWebLanguages(topic, domains) {
  const langs = new Set(['en']);
  const t = topic.toLowerCase();
  if (domains.some((d) => d.endsWith('.dk')) || /\b(danish|dansk|danmark|borger|virk|sundhed|digst|mitid)\b/.test(t)) langs.add('da');
  if (domains.some((d) => d.endsWith('.de')) || /\b(german|deutsch)\b/.test(t)) langs.add('de');
  if (domains.some((d) => d.endsWith('.nl')) || /\b(dutch|nederland)\b/.test(t)) langs.add('nl');
  if (domains.some((d) => d.endsWith('.no')) || /\b(norwegian|norsk)\b/.test(t)) langs.add('no');
  if (domains.some((d) => d.endsWith('.se')) || /\b(swedish|svensk)\b/.test(t)) langs.add('sv');
  if (domains.some((d) => d.endsWith('.ee')) || /\b(estonian)\b/.test(t)) langs.add('et');
  return [...langs];
}

function extractDomainTlds(topic) {
  const ordered = [];
  const add = (tld) => {
    const normalized = String(tld || '').trim().toLowerCase().replace(/^[^.]/, (m) => `.${m}`);
    if (/^\.[a-z]{2,12}$/.test(normalized) && !ordered.includes(normalized)) ordered.push(normalized);
  };
  const primaryMatch = /\bprimary\s+tld\s*[:=-]?\s*(\.[a-z]{2,12})/i.exec(topic);
  if (primaryMatch) add(primaryMatch[1]);
  const secondaryMatch = /\bsecondary\s+tlds?\s*[:=-]?\s*([^\n]+)/i.exec(topic);
  if (secondaryMatch) {
    for (const tld of secondaryMatch[1].match(/\.[a-z]{2,12}/gi) || []) add(tld);
  }
  for (const tld of topic.match(/\.(?:dk|com|eu|org|net|io|ai|co|de|nl|se|no|fi|uk)\b/gi) || []) add(tld);
  if (!ordered.length) add(/\b(danish|dansk|danmark|public sector|kommune|borger|virk|digst)\b/i.test(topic) ? '.dk' : '.com');
  const primary_tld = ordered[0];
  const defaults = primary_tld === '.dk' ? ['.com', '.eu', '.org'] : ['.com', '.net', '.org', '.eu'];
  for (const tld of defaults) add(tld);
  return {
    primary_tld,
    secondary_tlds: ordered.filter((tld) => tld !== primary_tld).slice(0, 4),
  };
}

function detectDomainLanguage(topic, primaryTld) {
  const t = topic.toLowerCase();
  if (primaryTld === '.dk' || /\b(danish|dansk|danmark|kommune|forvaltning|borger|virk|sundhed|digst)\b/.test(t)) return 'da';
  if (primaryTld === '.de' || /\b(german|deutsch)\b/.test(t)) return 'de';
  if (primaryTld === '.nl' || /\b(dutch|nederland)\b/.test(t)) return 'nl';
  return 'en';
}

function extractDomainAudience(topic) {
  const lines = String(topic || '').split(/\n+/);
  const explicit = lines
    .map((line) => /\b(?:audience|target users?|buyers?)\s*[:=-]\s*(.+)$/i.exec(line)?.[1])
    .find(Boolean);
  if (explicit) return brief(explicit, 160);
  if (/\b(public[- ]sector|government|kommune|borger|virk|digst|forvaltning)\b/i.test(topic)) {
    return 'Danish public-sector compliance professionals';
  }
  return 'People named in the domain hunt brief';
}

function buildDomainLensQuery(topic, lens, primaryTld, secondaryTlds) {
  const summary = summarizeTopic(topic).replace(/\s+/g, ' ').slice(0, 180);
  return [
    `domain name candidates`,
    lens.prompt,
    `primary ${primaryTld}`,
    `secondary ${secondaryTlds.join(' ')}`,
    summary,
  ].join(' ');
}

function buildDomainAvailabilityAssignments(topic) {
  const { primary_tld, secondary_tlds } = extractDomainTlds(topic);
  const language = detectDomainLanguage(topic, primary_tld);
  const audience = extractDomainAudience(topic);
  return DOMAIN_LENSES.map((lens, index) => ({
    scout_id: `wave1-${index + 1}`,
    search_kind: 'web',
    profile: 'domain-availability',
    query: buildDomainLensQuery(topic, lens, primary_tld, secondary_tlds),
    candidate_lens: lens.id,
    primary_tld,
    secondary_tlds,
    language,
    audience,
    candidate_target: 10,
    tier: index < 2 ? 'T1' : 'T2',
    flavor: lens.id,
    lens_label: lens.label,
    site: null,
  }));
}

function buildWebAssignmentsForTopic(topic, profiles) {
  if (profiles.includes('domain-availability')) {
    return buildDomainAvailabilityAssignments(topic);
  }
  const domains = extractTopicDomains(topic);
  const aspects = extractWebAspects(topic);
  const languages = detectWebLanguages(topic, domains);
  const primary = profiles[0] || 'domain-content';
  const base = keywords(topic).slice(0, 4);
  const fallbackPhrase = base.length
    ? base.slice(0, 3).join(' ')
    : summarizeTopic(topic).split(/\s+/).slice(0, 4).join(' ');

  // Helper: pair a site-restricted query with the next aspect in line.
  const restrictedQuery = (domain, aspect) => {
    const aspectWord = aspect && aspect !== 'pattern' ? aspect : 'pattern';
    return `site:${domain} ${aspectWord}`.trim();
  };
  const broadQuery = (profile, aspectIdx) => {
    const aspect = aspects[aspectIdx % aspects.length] || 'pattern';
    if (profile === 'domain-availability') return `${fallbackPhrase} domain availability whois trademark`;
    if (profile === 'design-system-page') return `${fallbackPhrase} design system ${aspect}`;
    if (profile === 'regulatory-source') return `${fallbackPhrase} regulation official ${aspect}`;
    if (profile === 'competitor') return `${fallbackPhrase} ${aspect} comparison`;
    if (profile === 'gov-pattern') return `government website ${aspect} pattern ${fallbackPhrase}`;
    return `${fallbackPhrase} ${aspect}`;
  };

  const slots = [];
  // 1) Up to 3 site-restricted queries when the user named domains.
  domains.slice(0, 3).forEach((domain, idx) => {
    const tldLang = domain.endsWith('.dk') ? 'da'
      : domain.endsWith('.de') ? 'de'
      : domain.endsWith('.nl') ? 'nl'
      : domain.endsWith('.no') ? 'no'
      : domain.endsWith('.se') ? 'sv'
      : 'en';
    slots.push({
      search_kind: 'web',
      query: restrictedQuery(domain, aspects[idx]),
      profile: pickProfile(profiles, 'gov-pattern', primary),
      tier: 'T1',
      language: tldLang,
      flavor: aspects[idx] || 'pattern',
      site: domain,
    });
  });

  // 2) Pad up to 5 with broader queries cycling through profiles and
  //    aspects. Always reserve at least one slot for a non-primary
  //    profile when two profiles are active.
  let aspectCursor = domains.length;
  const cycle = profiles.length === 1
    ? [profiles[0], profiles[0]]
    : [profiles[1], profiles[0]];
  while (slots.length < 5) {
    const profile = cycle[(slots.length - domains.length) % cycle.length] || primary;
    slots.push({
      search_kind: 'web',
      query: broadQuery(profile, aspectCursor),
      profile,
      tier: slots.length < 3 ? 'T2' : 'T3',
      language: 'en',
      flavor: aspects[aspectCursor % aspects.length] || 'pattern',
    });
    aspectCursor += 1;
  }

  // 3) Promote one foreign-language slot when a non-English language is
  //    in play. Replace the lowest-priority slot rather than appending.
  const foreignLang = languages.find((l) => l !== 'en');
  if (foreignLang && !slots.some((s) => s.language === foreignLang && !s.site)) {
    const swapIndex = slots.length - 1;
    const aspect = aspects[swapIndex % aspects.length] || 'pattern';
    slots[swapIndex] = {
      search_kind: 'web',
      query: foreignPhrase(foreignLang, aspect, fallbackPhrase),
      profile: pickProfile(profiles, 'regulatory-source', primary),
      tier: 'T2',
      language: foreignLang,
      flavor: aspect,
    };
  }

  return slots.slice(0, 5).map((slot, index) => ({
    scout_id: `wave1-${index + 1}`,
    ...slot,
    query: String(slot.query).trim().replace(/\s+/g, ' '),
  }));
}

function pickProfile(profiles, preferred, fallback) {
  if (profiles.includes(preferred)) return preferred;
  return fallback || profiles[0];
}

function foreignPhrase(lang, aspect, fallbackPhrase) {
  const aspectByLang = {
    da: { form: 'blanket', error: 'fejl', status: 'status', pattern: 'mønster', principle: 'designprincipper', microcopy: 'mikrotekst' },
    de: { form: 'Formular', error: 'Fehler', status: 'Status', pattern: 'Muster', principle: 'Gestaltungsprinzip' },
    nl: { form: 'formulier', error: 'fout', status: 'status', pattern: 'patroon', principle: 'ontwerpprincipe' },
    no: { form: 'skjema', error: 'feil', status: 'status', pattern: 'mønster' },
    sv: { form: 'formulär', error: 'fel', status: 'status', pattern: 'mönster' },
    et: { form: 'vorm', error: 'viga', status: 'olek', pattern: 'muster' },
  };
  const map = aspectByLang[lang] || {};
  const native = map[aspect] || map.pattern || aspect;
  return `${native} ${fallbackPhrase}`.trim();
}

async function memoryPacket(input) {
  const runId = requireRunId(input);
  const limit = Number.parseInt(input.limit || '12', 10);
  const approved = dbQuery(`
    SELECT g.source_key, g.title, g.url, g.tier, g.flavor, g.domain,
           gs.changed_at
    FROM gems g
    JOIN gem_status gs ON gs.gem_id = g.id
    WHERE gs.status = 'approved'
    ORDER BY gs.changed_at DESC
    LIMIT ${Number.isFinite(limit) ? limit : 12};
  `);
  const rejected = dbQuery(`
    SELECT g.source_key, g.title, g.url, gs.note, gs.changed_at
    FROM gems g
    JOIN gem_status gs ON gs.gem_id = g.id
    WHERE gs.status = 'rejected'
    ORDER BY gs.changed_at DESC
    LIMIT ${Number.isFinite(limit) ? limit : 12};
  `);
  const recent = dbQuery(`
    SELECT source_key, title, tier, flavor, domain, seen_count, last_seen
    FROM gems
    ORDER BY last_seen DESC
    LIMIT ${Number.isFinite(limit) ? limit : 12};
  `);
  const usage = dbQuery(`
    SELECT COUNT(*) AS runs_with_usage,
           COALESCE(SUM(total_cost_usd), 0) AS total_cost_usd,
           COALESCE(SUM(
             COALESCE(input_tokens, 0) +
             COALESCE(output_tokens, 0) +
             COALESCE(cache_read_tokens, 0) +
             COALESCE(cache_creation_tokens, 0) +
             COALESCE(reasoning_output_tokens, 0)
           ), 0) AS total_tokens
    FROM run_usage;
  `)[0] || { runs_with_usage: 0, total_cost_usd: 0, total_tokens: 0 };
  const output = {
    status: 'ok',
    run_id: runId,
    approved_examples: approved,
    rejected_patterns: rejected,
    recent_source_keys: recent,
    usage_summary: usage,
  };
  await writeJsonFile(path.join(runDir(runId), 'memory-packet.json'), output);
  return output;
}

async function preflightAssignments(input) {
  const runId = requireRunId(input);
  const assignmentsInput = input.assignments || (await readJsonFile(path.join(runDir(runId), 'assignments.json'), {}))?.assignments || [];
  if (!Array.isArray(assignmentsInput) || !assignmentsInput.length) {
    throw new Error('assignments required');
  }
  const rows = [];
  for (const assignment of assignmentsInput) {
    let result;
    try {
      result = await preflightOne(assignment, { ...input, run_id: runId });
      if (!result.passed && !input.offline && !input.dry_run) {
        const repair = repairAssignment(assignment);
        if (repair) {
          const repaired = await preflightOne(repair, { ...input, run_id: runId });
          if (repaired.passed) {
            result = { ...repaired, repaired_from: assignment.query };
          }
        }
      }
    } catch (error) {
      result = {
        assignment,
        passed: false,
        plausible: 0,
        total: 0,
        top_hits: [],
        error: error.message,
      };
    }
    rows.push(result);
  }
  const viable = rows.filter((row) => row.passed).map((row) => row.assignment);
  const selectionLimit = preflightAssignmentLimit(input);
  const passing = selectionLimit == null ? viable : viable.slice(0, selectionLimit);
  const status = passing.length ? 'ok' : 'no_viable_assignments';
  const warnings = [];
  if (selectionLimit != null && viable.length > passing.length) {
    warnings.push(`depth=quick selected ${passing.length}/${viable.length} viable assignments`);
  }
  const output = {
    status,
    run_id: runId,
    assignments_total: assignmentsInput.length,
    assignments_passed: passing.length,
    assignments_viable: viable.length,
    ...(selectionLimit != null ? { assignments_limit: selectionLimit } : {}),
    assignments: passing,
    results: rows,
    warnings,
  };
  await writeJsonFile(path.join(runDir(runId), 'preflight.json'), output);
  if (!passing.length) {
    await writeEmptyManifest(runId, input, assignmentsInput);
  }
  return output;
}

function preflightAssignmentLimit(input) {
  const explicit = Math.floor(metric(input.assignment_limit ?? input.max_assignments, 0));
  if (explicit > 0) return explicit;
  return String(input.depth || '').toLowerCase() === 'quick' ? 3 : null;
}

async function preflightOne(assignment, input) {
  const runId = input.run_id || input.runId;
  if (runId && Array.isArray(assignment.mcp_servers_required) && assignment.mcp_servers_required.length) {
    await writeMcpManifest(runId, assignment);
  }
  if (input.offline || input.dry_run) {
    return {
      assignment,
      passed: true,
      skipped: true,
      plausible: null,
      total: null,
      notes: ['offline/dry_run preflight skipped'],
    };
  }
  if (assignment.profile === 'domain-availability') {
    return inspectDomainAvailabilityPreflight(assignment, input);
  }
  let result;
  if (assignment.search_kind === 'web') {
    result = await inspectWebQuery(assignment, input);
  } else if (assignment.search_kind === 'repo') {
    result = await inspectRepoQuery(assignment);
  } else {
    result = await inspectCodeQuery(assignment);
  }
  return { assignment, ...result };
}

async function writeMcpManifest(runId, assignment) {
  const servers = assignment.mcp_servers_required || [];
  const manifest = {
    run_id: runId,
    scout_id: assignment.scout_id,
    profile: assignment.profile,
    generated_at: new Date().toISOString(),
    mcp_servers_required: servers,
    expected_tools: servers.flatMap((server) => server.expected_tools || []),
    assignment: {
      search_kind: assignment.search_kind,
      query: assignment.query,
      candidate_lens: assignment.candidate_lens || null,
      primary_tld: assignment.primary_tld || null,
      secondary_tlds: assignment.secondary_tlds || [],
      language: assignment.language || null,
      audience: assignment.audience || null,
    },
  };
  const file = path.join(runDir(runId), 'mcp', `${assignment.scout_id || 'scout'}.json`);
  await writeJsonFile(file, manifest);
}

function inspectDomainAvailabilityPreflight(assignment) {
  const servers = assignment.mcp_servers_required || [];
  const health = servers.map((server) => ({
    id: server.id,
    command: server.command,
    command_available: commandAvailable(server.command),
    configured: mcpServerConfigured(server.id),
    expected_tools: server.expected_tools || [],
  }));
  const warnings = [];
  for (const server of health) {
    if (!server.command_available) warnings.push(`${server.id}: command not found (${server.command})`);
    if (!server.configured) warnings.push(`${server.id}: not present in Codex/Claude MCP config`);
  }
  if (!assignment.primary_tld || !/^\.[a-z]{2,12}$/.test(assignment.primary_tld)) {
    warnings.push('primary TLD missing or invalid');
  }
  const assignmentWithHealth = {
    ...assignment,
    mcp_health: health,
    mcp_fallback_allowed: warnings.length > 0,
    ...(warnings.length ? { mcp_warnings: warnings } : {}),
  };
  return {
    assignment: assignmentWithHealth,
    passed: true,
    plausible: health.some((server) => server.command_available && server.configured) ? 1 : 0,
    total: Math.max(health.length, 1),
    top_hits: health.map((server) => ({
      status: server.command_available && server.configured ? 'READY' : 'FALLBACK',
      name: server.id,
      description: server.command_available
        ? `${server.command} available; ${server.configured ? 'MCP configured' : 'MCP config missing'}`
        : `${server.command} not found`,
      reasons: server.expected_tools.map((tool) => `expected tool: ${tool}`),
    })),
    warnings,
    notes: [
      `domain preflight: ${assignment.primary_tld} primary, ${(assignment.secondary_tlds || []).join(', ') || 'no secondary TLDs'}`,
      warnings.length
        ? 'MCP not fully ready; scouts must use WebFetch fallback and low-confidence availability fields.'
        : 'MCP declared and locally configured.',
    ],
  };
}

function commandAvailable(command) {
  if (!command) return false;
  if (command.includes('/')) {
    return spawnSync('/bin/sh', ['-lc', `[ -x ${shellQuote(command)} ]`], { stdio: 'ignore' }).status === 0;
  }
  return spawnSync('/bin/sh', ['-lc', `command -v ${shellQuote(command)} >/dev/null 2>&1`], { stdio: 'ignore' }).status === 0;
}

function mcpServerConfigured(serverId) {
  if (!serverId) return false;
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const candidates = [
    path.join(codexHome, 'config.toml'),
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(ROOT, '.mcp.json'),
  ];
  return candidates.some((file) => {
    try {
      return fsSync.readFileSync(file, 'utf8').includes(serverId);
    } catch {
      return false;
    }
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function repairAssignment(assignment) {
  const words = keywords(assignment.query).slice(0, 2).join(' ');
  if (!words) return null;
  if (assignment.search_kind === 'web') {
    // Web repair: drop the site: restrictor and search broadly. If
    // there's no restrictor, append the profile's anchor word.
    const stripped = assignment.query.replace(/site:\S+\s*/gi, '').trim();
    const anchor = assignment.profile === 'regulatory-source' ? 'official'
      : assignment.profile === 'design-system-page' ? 'design system'
      : assignment.profile === 'gov-pattern' ? 'government'
      : 'pattern';
    const repaired = stripped ? `${stripped} ${anchor}` : `${words} ${anchor}`;
    return { ...assignment, query: repaired.trim(), site: null, repaired: true };
  }
  if (assignment.search_kind === 'repo') {
    return { ...assignment, query: `${words} repair`, repaired: true };
  }
  return { ...assignment, query: `${words} "why"`, repaired: true };
}

async function inspectRepoQuery(assignment) {
  const hits = await searchTool(assignment.query, {
    backend: 'github',
    search_kind: 'repo',
    limit: 10,
    stale: Boolean(assignment.stale || assignment.profile === 'buried-treasure'),
  });
  const rows = hits.map((hit, index) => {
    const fullName = hit.repo || '';
    const description = hit.evidence?.description || '';
    const readme = index < 5 ? fetchReadme(fullName) : '';
    const label = `${fullName}\n${description}`;
    const assessment = assess(`${label}\n${readme}`, label, assignment.query);
    return {
      status: assessment.plausible ? 'PLAUSIBLE' : 'NOISE',
      name: fullName,
      url: hit.url,
      description: brief(description),
      reasons: assessment.reasons,
    };
  });
  return summarizePreflight(rows);
}

async function inspectCodeQuery(assignment) {
  const hits = await searchTool(assignment.query, {
    backend: 'github',
    search_kind: 'code',
    limit: 10,
  });
  const rows = hits.map((hit) => {
    const repo = hit.repo || 'unknown/repo';
    const fragments = (hit.evidence?.text_matches || []).join('\n');
    const assessment = assess(
      `${repo}\n${hit.path || ''}\n${fragments}`,
      `${repo}\n${hit.path || ''}`,
      assignment.query,
    );
    return {
      status: assessment.plausible ? 'PLAUSIBLE' : 'NOISE',
      name: `${repo}:${hit.path || ''}`,
      description: brief(fragments),
      reasons: assessment.reasons,
    };
  });
  return summarizePreflight(rows);
}

function summarizePreflight(rows) {
  const plausible = rows.filter((row) => row.status === 'PLAUSIBLE').length;
  return {
    passed: plausible >= 2,
    plausible,
    total: rows.length,
    top_hits: rows.slice(0, 5),
  };
}

async function inspectWebQuery(assignment, input = {}) {
  const hits = await searchTool(assignment.query, {
    backend: 'web',
    limit: 10,
    fetch_pages: false,
    timeoutMs: Number(input.web_preflight_timeout_ms ?? 180_000),
    mockResults: assignment.mock_results || input.mock_web_results,
  });
  const site = assignment.site
    ? String(assignment.site).toLowerCase()
    : null;
  const rows = hits.map((hit) => {
    const url = String(hit.url || '').toLowerCase();
    const excerpt = hit.evidence?.excerpt || '';
    const text = `${hit.title || ''}\n${url}\n${excerpt}`;
    const assessment = assessWebHit({
      text,
      url,
      excerpt,
      title: hit.title || '',
      query: assignment.query,
      site,
      profile: assignment.profile,
    });
    return {
      status: assessment.plausible ? 'PLAUSIBLE' : 'NOISE',
      name: hit.title || hit.url || '(no title)',
      url: hit.url || null,
      description: brief(excerpt),
      reasons: assessment.reasons,
    };
  });
  return summarizePreflight(rows);
}

function assessWebHit({ text, url, excerpt, title, query, site, profile }) {
  const lower = text.toLowerCase();
  const reasons = [];
  // 1) Hard rejects — obvious web junk we don't want to dispatch a
  //    scout against.
  const junkPatterns = [
    [/\b(404|not found|page not found|server error)\b/i, 'broken page'],
    [/\b(login required|sign in to view|members only)\b/i, 'gated content'],
    [/\b(pinterest|instagram|tiktok|facebook reels)\b/i, 'social media thumbnail'],
  ];
  for (const [re, label] of junkPatterns) {
    if (re.test(text)) {
      return {
        plausible: false,
        reasons: [`reject: ${label}`],
      };
    }
  }
  // 2) When a `site:` restrictor was set, the URL must actually live on
  //    that domain. Web search engines sometimes return adjacent results
  //    even with a `site:` filter; we enforce it.
  if (site && url && !url.includes(site)) {
    return {
      plausible: false,
      reasons: [`reject: site ${site} not matched by ${url || '<no url>'}`],
    };
  }
  if (site && url) reasons.push(`site anchor: ${site}`);
  // 3) Topic anchor — at least one keyword from the query must appear
  //    in the title/excerpt/url. Drops the `site:` operator before
  //    deriving keywords so the anchor isn't trivially satisfied by the
  //    restrictor itself.
  const cleanedQuery = query.replace(/site:\S+/gi, '').trim();
  const tokens = keywords(cleanedQuery);
  const matched = tokens.filter((t) => lower.includes(t));
  const needed = tokens.length >= 2 ? 1 : 0; // single-keyword queries auto-pass
  if (matched.length < needed) {
    return {
      plausible: false,
      reasons: [`weak topic anchor: ${matched.join(', ') || 'none'}`],
    };
  }
  reasons.push(`topic anchor: ${matched.join(', ') || 'inferred'}`);
  // 4) Profile-specific gates. Cheap heuristics; the scout itself
  //    applies the real taste.
  if (profile === 'regulatory-source'
    && !/\b(gov|government|official|regulation|directive|article|paragraph|act\b|law|standard|iso)\b/i.test(text)) {
    reasons.push('weak regulatory signal');
  }
  if (profile === 'design-system-page'
    && !/\b(design system|component|pattern|guideline|do and don|do\/don|principle|usage)\b/i.test(text)) {
    reasons.push('weak design-system signal');
  }
  if (profile === 'gov-pattern' && !site
    && !/\b(borger|virk|sundhed|skat|digst|gov\.|government|public sector|borgerservice|kommune|ministry)\b/i.test(text)) {
    reasons.push('weak gov signal');
  }
  // Soft signals don't downgrade plausibility on their own; they record
  // a note the human can use when triaging the preflight log.
  return { plausible: true, reasons };
}

function fetchReadme(fullName) {
  if (!fullName || !fullName.includes('/')) return '';
  const result = spawnSync(
    'gh',
    ['api', '-H', 'Accept: application/vnd.github.raw', `/repos/${fullName}/readme`],
    { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  return result.status === 0 ? result.stdout.slice(0, 6000) : '';
}

function assess(text, labelText = text, query = '') {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const label = labelText.replace(/\s+/g, ' ').trim();
  const rejects = [
    [/\b(?:awesome|curated|resources?|collection|tutorial|course|notes?|notebook|book|interview|leetcode|roadmap|cheatsheet|slides?|demo|examples?|starter|boilerplate|template|papers?|coursework|assignment)\b|resource list|list of/i, 'collection/tutorial/course/demo shape'],
    [/bitcoin|ethereum|crypto|blockchain|fpga miner|miner\b|mining rig/i, 'crypto/mining false positive'],
    [/(课程|资料|笔记|教程|面经|合集|路线|学习|秋招|演讲稿|课程资料)/u, 'course/notes/interview-prep shape'],
  ];
  const hardReject = rejects.find(([pattern]) => pattern.test(label));
  const categories = {
    signal: /signal|observation|event log|event|log|trace|telemetry|behavior|click|issue|ticket|feedback|error|incident|metric|workflow|sensor|audit|design|pattern|principle|prompt|skill|vulnerabilit|secret|sbom|sarif|cve|dependency|finding|provenance|attestation|scanner|sast|supply chain/i,
    interpretation: /interpret|detect|classif|diagnos|infer|analy[sz]|discover|predict|score|scan|scanner|validate|validation|quality|rule|why|principle|decision|tradeoff|risk|policy|compliance|threat|exploit/i,
    action: /decision|action|adapt|remediat|repair|fix|restart|rollback|runbook|route|trigger|automate|rollout|clean|recommend|resolve|apply|use|report|alert|block|enforce|verify|sign|attest|triage/i,
    memory: /learn|memory|remember|history|outcome|feedback loop|closed loop|improve|train|preference|knowledge|state|policy|accepted|rejected|iteration|principles|baseline|inventory|bill of materials|provenance/i,
  };
  const matched = Object.entries(categories)
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([name]) => name);
  const anchor = hasTopicAnchor(normalized, query);
  const plausible = !hardReject && anchor.ok && matched.length >= 2;
  if (hardReject) {
    return { plausible: false, reasons: [`reject: ${hardReject[1]}`, `evidence: ${matched.join(', ') || 'none'}`] };
  }
  return {
    plausible,
    reasons: [
      anchor.ok ? `topic anchor: ${anchor.hits.join(', ')}` : `weak topic anchor: ${anchor.hits.join(', ') || 'none'}`,
      `mechanism evidence: ${matched.join(', ') || 'none'}`,
    ],
  };
}

function hasTopicAnchor(text, query) {
  const foldedText = text.toLowerCase();
  const tokens = keywords(query).filter((token) => !['when', 'anti-pattern', 'principles', 'design', 'why'].includes(token));
  if (!tokens.length) return { ok: true, hits: [] };
  const hits = tokens.filter((token) => foldedText.includes(token));
  const needed = tokens.length >= 2 ? 2 : 1;
  return { ok: hits.length >= needed, hits };
}

function brief(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

async function writeEmptyManifest(runId, input, assignments) {
  const manifest = {
    timestamp: runId,
    version: 'v3',
    backend: input.backend || null,
    topic: input.topic || null,
    depth: input.depth || null,
    preset: input.preset || null,
    search_backend: input.search_backend || null,
    profiles_used: [...new Set(assignments.map((a) => a.profile).filter(Boolean))],
    wave1_hunters: 0,
    wave2_hunters: 0,
    wave2_graph_walkers: 0,
    wave2_skipped: true,
    candidates_promoted: 0,
    gems_kept: 0,
    gems_borderline: 0,
    gems_duplicate: 0,
    synthesis_written: false,
    queries: assignments.map((a) => ({ ...a, promotions: 0 })),
    gems: [],
  };
  await writeJsonFile(path.join(runDir(runId), 'manifest.json'), manifest);
}

async function recordRunStart(input) {
  const runId = requireRunId(input);
  await fs.mkdir(runDir(runId), { recursive: true });
  const topic = input.topic || null;
  const backend = input.backend || null;
  dbExec(`
    INSERT OR IGNORE INTO runs (id, started_at, backend, topic)
    VALUES (${sq(runId)}, datetime('now'), ${sq(backend)}, ${sq(topic)});
    UPDATE runs SET
      backend = COALESCE(${sq(backend)}, backend),
      topic = COALESCE(${sq(topic)}, topic)
    WHERE id = ${sq(runId)};
  `);
  return { status: 'ok', run_id: runId, backend, topic };
}

async function markPhase(input) {
  const runId = requireRunId(input);
  const phase = input.phase;
  const status = input.status || 'done';
  if (!VALID_PHASES.has(phase)) throw new Error(`invalid phase: ${phase}`);
  if (!['started', 'done'].includes(status)) throw new Error(`invalid status: ${status}`);
  const dir = runDir(runId);
  await fs.mkdir(dir, { recursive: true });
  const stateFile = path.join(dir, 'state.json');
  const now = new Date().toISOString();
  const state = (await readJsonFile(stateFile, null)) || {
    run_id: runId,
    phase: 'setup',
    wave1_complete: false,
    wave2_refined_complete: false,
    wave2_walkers_complete: false,
    wave3_complete: false,
    final_eval_complete: false,
    synthesis_complete: false,
    updated_at: now,
  };
  state.phase = phase;
  state.updated_at = now;
  if (status === 'done') state[`${phase}_complete`] = true;
  await writeJsonFile(stateFile, state);
  await appendLine(path.join(dir, 'progress.log'), `${now} [phase-${status === 'done' ? 'done' : 'start'}] ${phase}`);
  if (phase === 'synthesis' && status === 'done') {
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = (await readJsonFile(manifestPath, null)) || (await baseManifest(runId));
    manifest.synthesis_written = Boolean(await safeRead(path.join(dir, 'synthesis.md')));
    await writeJsonFile(manifestPath, manifest);
  }
  return { status: 'ok', run_id: runId, phase, phase_status: status };
}

async function recordScoutReturn(input) {
  const runId = requireRunId(input);
  const scoutId = input.scout_id || input.scoutId;
  const wave = input.wave;
  const searchKind = input.search_kind || input.searchKind;
  const query = input.query || '';
  if (!scoutId) throw new Error('scout_id required');
  if (!wave) throw new Error('wave required');
  if (!searchKind) throw new Error('search_kind required');
  const dir = runDir(runId);
  await fs.mkdir(path.join(dir, 'scouts'), { recursive: true });
  const logPath = path.join(dir, 'candidates.ndjson');
  const progressPath = path.join(dir, 'progress.log');
  const existing = await readCandidateLines(logPath);
  if (existing.some((row) => row.scout_id === scoutId && row.wave === wave)) {
    return {
      status: 'already_recorded',
      run_id: runId,
      scout_id: scoutId,
      wave,
      candidate_count: existingCandidateCount(existing, scoutId, wave),
      output_path: path.join('digest', 'runs', runId, 'scouts', `${scoutId}.json`),
    };
  }

  const scoutOut = path.join(dir, 'scouts', `${scoutId}.json`);
  const now = new Date().toISOString();
  const scoutName = await scoutNameFor(dir, scoutId);
  const raw = await safeRead(scoutOut);
  let row;
  let progressKind;
  let candidateCount = 0;
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      candidateCount = Array.isArray(parsed) ? parsed.length : 0;
      row = {
        scout_id: scoutId,
        scout_name: scoutName,
        wave,
        query,
        search_kind: searchKind,
        completed_at: now,
        payload: parsed,
      };
      progressKind = 'scout-done';
    } catch {
      row = {
        scout_id: scoutId,
        scout_name: scoutName,
        wave,
        query,
        search_kind: searchKind,
        completed_at: now,
        error: 'non-JSON scout output',
        raw_text: raw,
      };
      progressKind = 'scout-malformed';
    }
  } else {
    row = {
      scout_id: scoutId,
      scout_name: scoutName,
      wave,
      query,
      search_kind: searchKind,
      completed_at: now,
      error: 'no scout output file',
    };
    progressKind = 'scout-missing';
  }
  await appendLine(logPath, JSON.stringify(row));
  await appendLine(progressPath, `${now} [${progressKind}] ${scoutId} wave=${wave} candidates=${candidateCount}`);
  return {
    status: row.error ? 'recorded_error' : 'recorded',
    run_id: runId,
    scout_id: scoutId,
    wave,
    candidate_count: candidateCount,
    output_path: path.join('digest', 'runs', runId, 'scouts', `${scoutId}.json`),
  };
}

async function readCandidateLines(logPath) {
  const raw = await safeRead(logPath);
  if (!raw) return [];
  return raw.split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function existingCandidateCount(rows, scoutId, wave) {
  const row = rows.find((r) => r.scout_id === scoutId && r.wave === wave);
  return Array.isArray(row?.payload) ? row.payload.length : 0;
}

async function scoutNameFor(dir, scoutId) {
  const scouts = await readJsonFile(path.join(dir, 'scouts.json'), null);
  return scouts?.by_label?.[scoutId] || '';
}

async function appendLine(file, line) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${line}\n`);
}

async function recordGem(input) {
  const runId = requireRunId(input);
  const rankInput = input.rank || input.id;
  if (!rankInput) throw new Error('rank required');
  const rank = String(rankInput).padStart(3, '0');
  const dir = runDir(runId);
  const markerFile = path.join(dir, 'recorded-gems', `${rank}.json`);
  const existingMarker = await readJsonFile(markerFile, null);
  if (existingMarker) return { ...existingMarker, status: 'already_recorded' };
  const pendingPath = input.pending_file
    ? path.resolve(ROOT, input.pending_file)
    : path.join(dir, 'pending-gems', `${rank}.json`);
  const pending = await readJsonFile(pendingPath, null);
  if (!pending) throw new Error(`pending gem missing: ${path.relative(ROOT, pendingPath)}`);
  const gem = normalizePendingGem(pending, rank);
  const sourceKey = sourceKeyForGem(gem);
  if (!sourceKey) throw new Error('pending gem missing source key');
  const confidence = Number.isFinite(Number(gem.meta.confidence)) ? Number(gem.meta.confidence) : 0;
  const inserted = dbQuery(`
    INSERT OR IGNORE INTO gems (
      source_key, title, url, tier, language, flavor, ecosystem, domain,
      best_confidence, best_run, first_seen, last_seen, seen_count
    ) VALUES (
      ${sq(sourceKey)}, ${sq(gem.meta.title)}, ${sq(gem.meta.source?.url)}, ${sq(gem.meta.tier)},
      ${sq(gem.meta.language)}, ${sq(gem.meta.flavor)}, ${sq(gem.meta.ecosystem)}, ${sq(gem.meta.domain)},
      ${confidence}, ${sq(runId)}, ${sq(runId)}, ${sq(runId)}, 1
    );
    SELECT changes() AS changed;
  `)[0]?.changed === 1;

  let result;
  if (inserted) {
    const gemDir = path.join(dir, 'gems', rank);
    await fs.mkdir(gemDir, { recursive: true });
    await writeJsonFile(path.join(gemDir, 'meta.json'), gem.meta);
    await fs.writeFile(path.join(gemDir, 'content.md'), gem.content);
    await fs.writeFile(path.join(gemDir, 'notes.md'), gem.notes);
    const manifest = await updateManifestForGem(runId, gem.meta, false);
    const row = dbQuery(`SELECT id FROM gems WHERE source_key = ${sq(sourceKey)};`)[0];
    // 'untriaged' means "leave it in the review inbox": the review query
    // COALESCEs a missing status row to 'untriaged', and the gem_status CHECK
    // only allows shortlist/approved/rejected — so we deliberately write no row.
    if (row?.id != null && input.status !== 'untriaged') {
      const now = new Date().toISOString();
      dbExec(`
        INSERT INTO gem_status (gem_id, run_id, status, changed_at, note)
        VALUES (${Number(row.id)}, ${sq(runId)}, ${sq(input.status || 'shortlist')}, ${sq(now)}, NULL)
        ON CONFLICT(gem_id, run_id) DO UPDATE SET
          status = excluded.status,
          changed_at = excluded.changed_at,
          note = excluded.note;
      `);
    }
    result = {
      status: 'new',
      run_id: runId,
      source_key: sourceKey,
      gem_id: row?.id ?? null,
      manifest_count: manifest.gems.length,
    };
  } else {
    dbExec(`
      UPDATE gems SET
        last_seen = ${sq(runId)},
        seen_count = seen_count + 1,
        best_confidence = MAX(COALESCE(best_confidence, 0), ${confidence}),
        best_run = CASE
          WHEN ${confidence} > COALESCE(best_confidence, 0) THEN ${sq(runId)}
          ELSE best_run
        END
      WHERE source_key = ${sq(sourceKey)};
    `);
    const manifest = await updateManifestForGem(runId, gem.meta, true);
    result = {
      status: 'duplicate',
      run_id: runId,
      source_key: sourceKey,
      gem_id: null,
      manifest_count: manifest.gems.length,
    };
  }
  await writeJsonFile(markerFile, result);
  return result;
}

// Deterministic gem promotion (Codex C5 / CL11). The model-driven final-eval
// step is brittle — it has hand-rolled an inline script that broke, leaving a
// run "completed" with 0 recorded gems despite dozens of good scout finds (run
// 2026-06-05-110412). This turns candidates.ndjson into real gems through the
// same recordGem path, so manifest.gems[] + findings.db are populated and the
// finds land in the review inbox (status=untriaged) for triage. Idempotent:
// recordGem dedupes by source_key and a per-rank marker.
async function promoteCandidates(input) {
  const runId = requireRunId(input);
  const dir = runDir(runId);
  const rows = await readCandidateLines(path.join(dir, 'candidates.ndjson'));
  const seen = new Set();
  const flat = [];
  for (const row of rows) {
    for (const c of Array.isArray(row?.payload) ? row.payload : []) {
      const url = c.url || (c.repo ? `https://github.com/${c.repo}` : null);
      if (!url) continue;
      const key = String(url).toLowerCase().replace(/\/+$/, '');
      if (seen.has(key)) continue;
      seen.add(key);
      flat.push({ ...c, url, scout_id: row.scout_id, query: row.query, search_kind: c.search_kind || row.search_kind || null });
    }
  }
  // Best finds first, so a --limit keeps the strongest.
  flat.sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0));
  const minConfidence = Number(input.min_confidence ?? input.minConfidence ?? 0);
  const keepThreshold = Number(input.keep_threshold ?? input.keepThreshold ?? 0.6);
  const limit = Number(input.limit) > 0 ? Number(input.limit) : flat.length;
  const chosen = flat.filter((c) => (Number(c.confidence) || 0) >= minConfidence).slice(0, limit);

  let promoted = 0;
  let duplicates = 0;
  let rankN = 1;
  for (const c of chosen) {
    const rank = String(rankN++).padStart(3, '0');
    const conf = Number(c.confidence);
    const pending = {
      meta: {
        rank: Number(rank),
        verdict: Number.isFinite(conf) && conf < keepThreshold ? 'BORDERLINE' : 'KEEP',
        title: c.title || c.repo || '(untitled)',
        summary: c.summary || '',
        confidence: Number.isFinite(conf) ? conf : 0,
        tier: c.tier || null,
        language: c.language || null,
        flavor: c.flavor || null,
        ecosystem: c.ecosystem || null,
        profile: c.profile || null,
        search_kind: c.search_kind || null,
        source: { repo: c.repo || null, path: c.path || null, url: c.url },
      },
      content: c.raw_content || c.summary || '',
      notes: `Auto-promoted from candidates.ndjson — scout ${c.scout_id || '?'}, query "${c.query || ''}". Not human-curated; triage in the inbox.`,
    };
    await writeJsonFile(path.join(dir, 'pending-gems', `${rank}.json`), pending);
    const res = await recordGem({ run_id: runId, rank, status: 'untriaged' });
    if (res.status === 'new') promoted += 1;
    else if (res.status === 'duplicate') duplicates += 1;
  }

  // recordGem already refreshed manifest.gems[] + gems_kept/borderline; set the
  // promoted-candidate count so the run no longer reads as "0 gems".
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = await readJsonFile(manifestPath, null);
  if (manifest) {
    manifest.candidates_promoted = Math.max(manifest.candidates_promoted || 0, promoted + duplicates);
    await writeJsonFile(manifestPath, manifest);
    dbExec(`UPDATE runs SET candidates_promoted = ${promoted + duplicates}, gems_kept = ${manifest.gems_kept || 0}, gems_borderline = ${manifest.gems_borderline || 0} WHERE id = ${sq(runId)};`);
  }
  return {
    status: 'ok',
    run_id: runId,
    total_candidates: flat.length,
    promoted,
    duplicates,
    gems_kept: manifest?.gems_kept ?? null,
    gems_borderline: manifest?.gems_borderline ?? null,
  };
}

function normalizePendingGem(pending, rank) {
  const metaInput = pending.meta || pending;
  const source = metaInput.source || pending.source || {};
  const rankNum = Number.parseInt(metaInput.rank || rank, 10);
  const id = String(metaInput.id || rank).padStart(3, '0');
  const domainName = canonicalizeDomain(
    metaInput.ascii_domain
    || metaInput.domain
    || metaInput.display_domain
    || (metaInput.profile === 'domain-availability' ? metaInput.title : ''),
  );
  const isDomainAvailability = metaInput.profile === 'domain-availability' || Boolean(domainName);
  const sourceUrl = source.url
    || pending.url
    || (isDomainAvailability && domainName
      ? `mcp://mcp-domain-availability/check_domain/${domainName}`
      : null);
  const isWeb = isDomainAvailability
    || source.backend === 'web'
    || (!source.repo && (source.url || source.canonical_url));
  const url = sourceUrl;
  const canonical = source.canonical_url
    || (url && isWeb ? canonicalizeUrl(url) : null);
  const meta = {
    id,
    rank: Number.isFinite(rankNum) ? rankNum : Number.parseInt(rank, 10),
    verdict: metaInput.verdict || pending.verdict || 'KEEP',
    title: metaInput.title || pending.title || '(untitled)',
    summary: metaInput.summary || pending.summary || '',
    confidence: Number(metaInput.confidence ?? pending.confidence ?? 0),
    tier: metaInput.tier || pending.tier || null,
    language: metaInput.language || pending.language || null,
    flavor: metaInput.flavor || pending.flavor || null,
    domain: isDomainAvailability ? domainName : (metaInput.domain || pending.domain || null),
    display_domain: metaInput.display_domain || pending.display_domain || (isDomainAvailability ? metaInput.domain || domainName : null),
    ascii_domain: metaInput.ascii_domain || pending.ascii_domain || (domainName || null),
    primary_tld: metaInput.primary_tld || pending.primary_tld || null,
    secondary_tlds: metaInput.secondary_tlds || pending.secondary_tlds || [],
    lens: metaInput.lens || metaInput.candidate_lens || pending.lens || null,
    tlds: metaInput.tlds || pending.tlds || null,
    trademark_flags: metaInput.trademark_flags || pending.trademark_flags || [],
    brand_collision_flags: metaInput.brand_collision_flags || pending.brand_collision_flags || [],
    audience_fit_note: metaInput.audience_fit_note || pending.audience_fit_note || '',
    ecosystem: metaInput.ecosystem || pending.ecosystem || null,
    profile: metaInput.profile || pending.profile || null,
    search_kind: metaInput.search_kind || pending.search_kind || null,
    source: isWeb
      ? {
          backend: 'web',
          url,
          canonical_url: canonical || (url ? canonicalizeUrl(url) : null),
          title: source.title || metaInput.title || pending.title || null,
          favicon: source.favicon || null,
          screenshot_path: source.screenshot_path || null,
          fetched_at: source.fetched_at || null,
        }
      : {
          backend: 'github',
          repo: source.repo || pending.repo || null,
          path: source.path || pending.path || '.repo',
          url,
        },
  };
  return {
    meta,
    content: String(pending.content_md ?? pending.content ?? ''),
    notes: String(pending.notes_md ?? pending.notes ?? ''),
  };
}

function sourceKeyForGem(gem) {
  return deriveSourceKey(gem.meta);
}

async function updateManifestForGem(runId, meta, duplicate) {
  const manifestPath = path.join(runDir(runId), 'manifest.json');
  const manifest = (await readJsonFile(manifestPath, null)) || (await baseManifest(runId));
  manifest.gems ||= [];
  manifest.queries ||= [];
  manifest.profiles_used ||= [];
  if (meta.profile && !manifest.profiles_used.includes(meta.profile)) {
    manifest.profiles_used.push(meta.profile);
  }
  if (duplicate) {
    manifest.gems_duplicate = (manifest.gems_duplicate || 0) + 1;
  } else if (!manifest.gems.some((g) => g.id === meta.id)) {
    manifest.gems.push({
      id: meta.id,
      source_key: sourceKeyForMeta(meta),
      rank: meta.rank,
      title: meta.title,
      verdict: meta.verdict,
      tier: meta.tier,
      flavor: meta.flavor,
      profile: meta.profile,
      url: meta.source?.url,
    });
  }
  manifest.gems_kept = manifest.gems.filter((g) => g.verdict === 'KEEP').length;
  manifest.gems_borderline = manifest.gems.filter((g) => g.verdict === 'BORDERLINE').length;
  await writeJsonFile(manifestPath, manifest);
  return manifest;
}

async function baseManifest(runId) {
  const assignments = await readJsonFile(path.join(runDir(runId), 'assignments.json'), {});
  const runRow = dbQuery(`SELECT backend, topic FROM runs WHERE id = ${sq(runId)};`)[0] || {};
  return {
    timestamp: runId,
    version: 'v3',
    backend: runRow.backend || assignments.backend || null,
    topic: runRow.topic || assignments.topic || null,
    depth: assignments.depth || null,
    preset: assignments.preset || null,
    search_backend: assignments.search_backend || null,
    profiles_used: assignments.profiles_used || [],
    wave1_hunters: 0,
    wave2_hunters: 0,
    wave2_graph_walkers: 0,
    wave2_skipped: false,
    candidates_promoted: 0,
    gems_kept: 0,
    gems_borderline: 0,
    gems_duplicate: 0,
    synthesis_written: false,
    queries: (assignments.assignments || []).map((a) => ({ ...a, promotions: 0 })),
    gems: [],
  };
}

async function buildSynthesisPacket(input) {
  const runId = requireRunId(input);
  const manifest = await readJsonFile(path.join(runDir(runId), 'manifest.json'), null);
  if (!manifest) throw new Error(`manifest missing for ${runId}`);
  const gems = [];
  for (const gemRow of manifest.gems || []) {
    const gemDir = path.join(runDir(runId), 'gems', gemRow.id);
    const meta = await readJsonFile(path.join(gemDir, 'meta.json'), {});
    const notes = (await safeRead(path.join(gemDir, 'notes.md'))) || '';
    gems.push({
      id: gemRow.id,
      rank: gemRow.rank,
      title: meta.title || gemRow.title,
      summary: meta.summary || '',
      source: meta.source || {},
      tier: meta.tier || gemRow.tier || null,
      flavor: meta.flavor || gemRow.flavor || null,
      profile: meta.profile || gemRow.profile || null,
      where_to_use: sectionText(notes, "Where you'd use it"),
      other_places: sectionText(notes, 'Other places this idea could go'),
      caveat: sectionText(notes, 'Where this could disappoint'),
    });
  }
  const packet = {
    status: 'ok',
    run_id: runId,
    topic: manifest.topic || null,
    profiles_used: manifest.profiles_used || [],
    gems,
  };
  await writeJsonFile(path.join(runDir(runId), 'synthesis-packet.json'), packet);
  return packet;
}

function sectionText(markdown, heading) {
  if (!markdown) return '';
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^## ${escaped}\\s*\\n([\\s\\S]*?)(?=\\n## |\\n# |$)`, 'm');
  const match = re.exec(markdown);
  return match ? match[1].trim().slice(0, 1200) : '';
}

async function finalizeRun(input) {
  const runId = requireRunId(input);
  const dir = runDir(runId);
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = (await readJsonFile(manifestPath, null)) || (await baseManifest(runId));
  const assignments = await readJsonFile(path.join(dir, 'assignments.json'), {});
  const candidateRows = await readCandidateLines(path.join(dir, 'candidates.ndjson'));
  const inferredHunters = candidateRows.length;
  const inferredCandidates = candidateRows.reduce((sum, row) => (
    sum + (Array.isArray(row?.payload) ? row.payload.length : 0)
  ), 0);
  const huntersSpawned = metric(input.hunters_spawned ?? input.huntersSpawned, manifest.hunters_spawned ?? inferredHunters);
  const candidatesPromoted = metric(input.candidates_promoted ?? input.candidatesPromoted, manifest.candidates_promoted ?? inferredCandidates);
  const kept = metric(input.gems_kept ?? input.gemsKept, manifest.gems_kept ?? 0);
  const borderline = metric(input.gems_borderline ?? input.gemsBorderline, manifest.gems_borderline ?? 0);
  const duplicate = metric(input.gems_duplicate ?? input.gemsDuplicate, manifest.gems_duplicate ?? 0);
  manifest.hunters_spawned = huntersSpawned;
  manifest.wave1_hunters = metric(input.wave1_hunters ?? input.wave1Hunters, candidateRows.filter((row) => row.wave === '1').length);
  manifest.wave2_hunters = metric(input.wave2_hunters ?? input.wave2Hunters, candidateRows.filter((row) => row.wave === '2-refined').length);
  manifest.wave2_graph_walkers = metric(
    input.wave2_graph_walkers ?? input.wave2GraphWalkers,
    candidateRows.filter((row) => row.wave === '2-walk').length,
  );
  manifest.candidates_promoted = candidatesPromoted;
  manifest.gems_kept = kept;
  manifest.gems_borderline = borderline;
  manifest.gems_duplicate = duplicate;
  normalizeManifestFromAssignments(manifest, assignments, candidateRows);
  if (input.nickname) manifest.nickname = String(input.nickname);
  await writeJsonFile(manifestPath, manifest);
  dbExec(`
    UPDATE runs SET
      finished_at = datetime('now'),
      nickname = COALESCE(${sq(input.nickname || null)}, nickname),
      hunters_spawned = ${huntersSpawned},
      candidates_promoted = ${candidatesPromoted},
      gems_kept = ${kept},
      gems_borderline = ${borderline},
      gems_duplicate = ${duplicate}
    WHERE id = ${sq(runId)};
  `);
  return {
    status: 'ok',
    run_id: runId,
    candidates_promoted: candidatesPromoted,
    gems_kept: kept,
    gems_borderline: borderline,
    gems_duplicate: duplicate,
  };
}

function normalizeManifestFromAssignments(manifest, assignments = {}, candidateRows = []) {
  if (!assignments || typeof assignments !== 'object') assignments = {};
  manifest.backend ||= assignments.backend || null;
  manifest.topic ||= assignments.topic || null;
  manifest.depth ||= assignments.depth || null;
  manifest.preset ||= assignments.preset || null;
  manifest.search_backend ||= assignments.search_backend || null;
  if (!Array.isArray(manifest.profiles_used) || !manifest.profiles_used.length) {
    manifest.profiles_used = Array.isArray(assignments.profiles_used)
      ? assignments.profiles_used
      : [];
  }
  if ((!Array.isArray(manifest.queries) || !manifest.queries.length) && Array.isArray(assignments.assignments)) {
    manifest.queries = assignments.assignments.map((a) => ({ ...a, promotions: 0 }));
  }

  const countsByScout = new Map();
  const errorsByScout = new Map();
  for (const row of candidateRows || []) {
    const scoutId = row?.scout_id || null;
    if (!scoutId) continue;
    const count = Array.isArray(row.payload)
      ? row.payload.filter((item) => item && typeof item === 'object').length
      : 0;
    countsByScout.set(scoutId, count);
    if (row.error) errorsByScout.set(scoutId, row.error);
  }
  if (Array.isArray(manifest.queries)) {
    manifest.queries = manifest.queries.map((query) => {
      if (!query?.scout_id) return query;
      const scoutId = query.scout_id;
      return {
        ...query,
        ...(countsByScout.has(scoutId) ? { candidates_returned: countsByScout.get(scoutId) } : {}),
        ...(errorsByScout.has(scoutId) ? { scout_error: errorsByScout.get(scoutId) } : {}),
      };
    });
  }
  return manifest;
}

function sourceKeyForMeta(meta) {
  return deriveSourceKey(meta);
}

function metric(value, fallback = 0) {
  const parsed = Number(value);
  if (Number.isFinite(parsed)) return parsed;
  const fallbackParsed = Number(fallback);
  return Number.isFinite(fallbackParsed) ? fallbackParsed : 0;
}

if (process.env.REPO_HUNTER_TOOL_SELFTEST === '1') {
  process.stderr.write(`root=${ROOT}${os.EOL}`);
}
