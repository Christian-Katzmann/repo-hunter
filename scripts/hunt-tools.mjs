#!/usr/bin/env node

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = process.env.REPO_HUNTER_ROOT
  ? path.resolve(process.env.REPO_HUNTER_ROOT)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIGEST = path.join(ROOT, 'digest', 'runs');
const DB_PATH = process.env.REPO_HUNTER_DB || path.join(ROOT, 'state', 'findings.db');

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
  },
  'buried-treasure': {
    gem_def:
      'Gem shape: old or stalled repo with a useful idea that was too costly to execute before, but could now be revived by an AI-assisted builder. Accept signals: ambitious README, real workflow pain, stale pushedAt, incomplete but valuable architecture.',
    mode: 'repo',
  },
  library: {
    gem_def:
      'Gem shape: reusable library or engine with a strong technical point of view. Accept signals: why/design/principles sections, explicit tradeoffs, opinionated defaults, clear comparison to alternatives.',
    mode: 'mixed',
  },
  pattern: {
    gem_def:
      'Gem shape: distinctive product, UI, UX, or implementation move embedded in real code. Accept signals: design decision notes, named tricks, production context, why-this-choice explanations.',
    mode: 'code',
  },
};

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
        'memory-packet',
        'preflight-assignments',
        'record-run-start',
        'mark-phase',
        'record-scout-return',
        'record-gem',
        'build-synthesis-packet',
        'finalize-run',
      ],
    });
    return;
  }
  const input = await readInput(process.argv.slice(3));
  const handlers = {
    'compile-assignments': compileAssignments,
    'memory-packet': memoryPacket,
    'preflight-assignments': preflightAssignments,
    'record-run-start': recordRunStart,
    'mark-phase': markPhase,
    'record-scout-return': recordScoutReturn,
    'record-gem': recordGem,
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
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--input') {
      return JSON.parse(args[++i] || '{}');
    }
    if (arg === '--input-file') {
      return JSON.parse(await fs.readFile(args[++i], 'utf8'));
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
    }
  }
  if (!Object.keys(input).length && !process.stdin.isTTY) {
    const raw = await readStdin();
    if (raw.trim()) return JSON.parse(raw);
  }
  return input;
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
  const topic = cleanTopic(input.topic || 'skills-hunt');
  const parsed = parseProfileOverride(topic);
  const normalizedTopic = parsed.topic || 'skills-hunt';
  const profiles = parsed.profiles?.length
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

function parseProfileOverride(topic) {
  const match = /^PROFILE=([a-z,-]+):\s*([\s\S]*)$/i.exec(topic);
  if (!match) return { topic, profiles: null };
  const profiles = match[1]
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => PROFILE_DEFS[p])
    .slice(0, 2);
  if (profiles.includes('pattern') && profiles.includes('buried-treasure')) {
    return { topic: match[2].trim(), profiles: ['pattern'] };
  }
  return { topic: match[2].trim(), profiles: profiles.length ? profiles : ['skills'] };
}

function classifyProfiles(topic) {
  const t = topic.toLowerCase();
  const profiles = [];
  if (/\b(old|abandoned|forgotten|stale|dormant|unmaintained|revive|resurrect|buried)\b/.test(t)) {
    profiles.push('buried-treasure');
  }
  if (/\b(library|libraries|framework|engine|sdk|runtime|package|toolkit)\b/.test(t)) {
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

function summarizeTopic(topic) {
  return String(topic)
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, 260);
}

function keywords(topic) {
  const stop = new Set([
    'about', 'across', 'after', 'agent', 'agents', 'also', 'and', 'any', 'are',
    'around', 'because', 'being', 'code', 'could', 'docs', 'does', 'find',
    'for', 'from', 'github', 'have', 'into', 'looking', 'not', 'repo', 'repos',
    'repositories', 'search', 'should', 'that', 'the', 'their', 'them', 'these',
    'this', 'tool', 'tools', 'use', 'user', 'when', 'where', 'with', 'work',
  ]);
  const seen = new Set();
  return String(topic)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((token) => token.length >= 3 && !stop.has(token))
    .filter((token) => {
      if (seen.has(token)) return false;
      seen.add(token);
      return true;
    })
    .slice(0, 8);
}

function buildAssignmentsForTopic(topic, profiles) {
  const base = keywords(topic);
  const seed = base.slice(0, 3).join(' ') || summarizeTopic(topic).split(/\s+/).slice(0, 3).join(' ');
  const primary = profiles[0] || 'skills';
  const has = (profile) => profiles.includes(profile);
  let shapes;
  if (has('library') && has('buried-treasure')) {
    shapes = [
      ['code', `${seed} "design principles"`, 'library', 'T1', 'en', 'stance'],
      ['code', `${seed} "why we built"`, 'library', 'T1', 'en', 'why'],
      ['code', `${seed} "when not to use"`, 'library', 'T4', 'en', 'tradeoff'],
      ['repo', `${base.slice(0, 2).join(' ')} framework`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${base.slice(0, 2).join(' ')} automation`, 'buried-treasure', 'T2', 'zh', 'stale'],
    ];
  } else if (has('library')) {
    shapes = [
      ['code', `${seed} "design principles"`, 'library', 'T1', 'en', 'stance'],
      ['code', `${seed} "why we built"`, 'library', 'T1', 'en', 'why'],
      ['code', `${seed} "when not to use"`, 'library', 'T4', 'en', 'tradeoff'],
      ['repo', `${base.slice(0, 2).join(' ')} library`, 'library', 'T3', 'en', 'active'],
      ['repo', `${base.slice(0, 2).join(' ')} framework`, 'library', 'T2', 'ja', 'active'],
    ];
  } else if (has('buried-treasure')) {
    shapes = [
      ['repo', `${base.slice(0, 2).join(' ')} automation`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${base.slice(0, 2).join(' ')} framework`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${base.slice(0, 2).join(' ')} repair`, 'buried-treasure', 'T3', 'en', 'stale'],
      ['repo', `${base.slice(0, 2).join(' ')} workflow`, 'buried-treasure', 'T4', 'en', 'stale'],
      ['repo', `${base.slice(0, 2).join(' ')} platform`, 'buried-treasure', 'T2', 'zh', 'stale'],
    ];
  } else if (has('pattern')) {
    shapes = [
      ['code', `${seed} "design decision"`, 'pattern', 'T1', 'en', 'decision'],
      ['code', `${seed} "why we chose"`, 'pattern', 'T1', 'en', 'why'],
      ['code', `${seed} "the trick is"`, 'pattern', 'T3', 'en', 'implementation'],
      ['code', `${base.slice(0, 2).join(' ')} 設計`, 'pattern', 'T2', 'zh', 'any'],
      ['code', `${base.slice(0, 2).join(' ')} 使う`, 'pattern', 'T2', 'ja', 'any'],
    ];
  } else {
    shapes = [
      ['code', `${seed} "when not to use"`, primary, 'T1', 'en', 'thinking'],
      ['code', `${seed} "anti-pattern"`, primary, 'T4', 'en', 'thinking'],
      ['code', `${seed} "principles"`, primary, 'T3', 'en', 'meta'],
      ['code', `${base.slice(0, 2).join(' ')} 適用場景`, primary, 'T2', 'zh', 'any'],
      ['code', `${base.slice(0, 2).join(' ')} 使う`, primary, 'T2', 'ja', 'any'],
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
      result = await preflightOne(assignment, input);
      if (!result.passed && !input.offline && !input.dry_run) {
        const repair = repairAssignment(assignment);
        if (repair) {
          const repaired = await preflightOne(repair, input);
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
  const passing = rows.filter((row) => row.passed).map((row) => row.assignment);
  const status = passing.length ? 'ok' : 'no_viable_assignments';
  const output = {
    status,
    run_id: runId,
    assignments_total: assignmentsInput.length,
    assignments_passed: passing.length,
    assignments: passing,
    results: rows,
  };
  await writeJsonFile(path.join(runDir(runId), 'preflight.json'), output);
  if (!passing.length) {
    await writeEmptyManifest(runId, input, assignmentsInput);
  }
  return output;
}

async function preflightOne(assignment, input) {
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
  const result = assignment.search_kind === 'repo'
    ? inspectRepoQuery(assignment)
    : inspectCodeQuery(assignment);
  return { assignment, ...result };
}

function repairAssignment(assignment) {
  const words = keywords(assignment.query).slice(0, 2).join(' ');
  if (!words) return null;
  if (assignment.search_kind === 'repo') {
    return { ...assignment, query: `${words} repair`, repaired: true };
  }
  return { ...assignment, query: `${words} "why"`, repaired: true };
}

function inspectRepoQuery(assignment) {
  const args = [
    'search',
    'repos',
    assignment.query,
    '--stars',
    '>=25',
    '--include-forks=false',
    '--match',
    'name,description,readme',
    '--sort',
    'stars',
    '--order',
    'desc',
    '--json',
    'fullName,description,stargazersCount,createdAt,updatedAt,pushedAt,isArchived,language,url',
    '--limit',
    '10',
  ];
  if (assignment.stale || assignment.profile === 'buried-treasure') {
    args.splice(3, 0, '--updated', '<2021-01-01');
  }
  const hits = ghJson(args);
  const rows = hits.map((hit, index) => {
    const readme = index < 5 ? fetchReadme(hit.fullName) : '';
    const label = `${hit.fullName}\n${hit.description || ''}`;
    const assessment = assess(`${label}\n${readme}`, label, assignment.query);
    return {
      status: assessment.plausible ? 'PLAUSIBLE' : 'NOISE',
      name: hit.fullName,
      url: hit.url,
      description: brief(hit.description),
      reasons: assessment.reasons,
    };
  });
  return summarizePreflight(rows);
}

function inspectCodeQuery(assignment) {
  const hits = ghJson([
    'search',
    'code',
    assignment.query,
    '--json',
    'repository,path,textMatches',
    '--limit',
    '10',
  ]);
  const rows = hits.map((hit) => {
    const repo = hit.repository?.fullName || hit.repository?.nameWithOwner || hit.repository?.name || 'unknown/repo';
    const fragments = (hit.textMatches || [])
      .map((match) => match.fragment || '')
      .filter(Boolean)
      .join('\n');
    const assessment = assess(`${repo}\n${hit.path || ''}\n${fragments}`, `${repo}\n${hit.path || ''}`, assignment.query);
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
    signal: /signal|observation|event log|event|log|trace|telemetry|behavior|click|issue|ticket|feedback|error|incident|metric|workflow|sensor|audit|design|pattern|principle|prompt|skill/i,
    interpretation: /interpret|detect|classif|diagnos|infer|analy[sz]|discover|predict|score|validate|validation|quality|rule|why|principle|decision|tradeoff/i,
    action: /decision|action|adapt|remediat|repair|fix|restart|rollback|runbook|route|trigger|automate|rollout|clean|recommend|resolve|apply|use/i,
    memory: /learn|memory|remember|history|outcome|feedback loop|closed loop|improve|train|preference|knowledge|state|policy|accepted|rejected|iteration|principles/i,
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
  if (!sourceKey) throw new Error('pending gem missing source repo/path');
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
    if (row?.id != null) {
      const now = new Date().toISOString();
      dbExec(`
        INSERT INTO gem_status (gem_id, run_id, status, changed_at, note)
        VALUES (${Number(row.id)}, ${sq(runId)}, 'shortlist', ${sq(now)}, NULL)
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

function normalizePendingGem(pending, rank) {
  const metaInput = pending.meta || pending;
  const source = metaInput.source || pending.source || {};
  const rankNum = Number.parseInt(metaInput.rank || rank, 10);
  const id = String(metaInput.id || rank).padStart(3, '0');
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
    domain: metaInput.domain || pending.domain || null,
    ecosystem: metaInput.ecosystem || pending.ecosystem || null,
    profile: metaInput.profile || pending.profile || null,
    search_kind: metaInput.search_kind || pending.search_kind || null,
    source: {
      repo: source.repo || pending.repo || null,
      path: source.path || pending.path || '.repo',
      url: source.url || pending.url || null,
    },
  };
  return {
    meta,
    content: String(pending.content_md ?? pending.content ?? ''),
    notes: String(pending.notes_md ?? pending.notes ?? ''),
  };
}

function sourceKeyForGem(gem) {
  const repo = gem.meta.source?.repo;
  const sourcePath = gem.meta.source?.path || '.repo';
  return repo ? `${repo}:${sourcePath}` : null;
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

function sourceKeyForMeta(meta) {
  const repo = meta.source?.repo;
  const sourcePath = meta.source?.path || '.repo';
  return repo ? `${repo}:${sourcePath}` : null;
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
