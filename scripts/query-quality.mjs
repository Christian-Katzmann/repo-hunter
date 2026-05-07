#!/usr/bin/env node

import { spawnSync } from "node:child_process";

const USAGE = `Usage:
  node scripts/query-quality.mjs --repo "process mining" --repo "data cleaning repair"
  node scripts/query-quality.mjs --code '"remediation" "runbook"'

Options:
  --limit N      Top results to inspect per query. Default: 10.
  --no-readme   Do not fetch README text for repo-search hits.
  --strict      Exit non-zero when any query has fewer than 2 plausible hits.
`;

const args = process.argv.slice(2);
const jobs = [];
let limit = 10;
let fetchReadmes = true;
let strict = false;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  if (arg === "--repo" || arg === "--code") {
    const query = args[i + 1];
    if (!query) {
      fail(`Missing query after ${arg}`);
    }
    jobs.push({ kind: arg.slice(2), query });
    i += 1;
    continue;
  }
  if (arg === "--limit") {
    const value = Number.parseInt(args[i + 1], 10);
    if (!Number.isFinite(value) || value < 1 || value > 30) {
      fail("--limit must be an integer between 1 and 30");
    }
    limit = value;
    i += 1;
    continue;
  }
  if (arg === "--no-readme") {
    fetchReadmes = false;
    continue;
  }
  if (arg === "--strict") {
    strict = true;
    continue;
  }
  fail(`Unknown argument: ${arg}`);
}

if (jobs.length === 0) {
  console.log(USAGE);
  process.exit(0);
}

let failed = false;
for (const job of jobs) {
  let result;
  try {
    result = job.kind === "repo" ? inspectRepoQuery(job.query) : inspectCodeQuery(job.query);
  } catch (error) {
    console.log(`\n[ERROR] ${job.kind} query: ${job.query}`);
    console.log(error.message);
    failed = true;
    continue;
  }
  printResult(result);
  if (result.plausible < 2) {
    failed = true;
  }
}

if (strict && failed) {
  process.exit(1);
}

function inspectRepoQuery(query) {
  const hits = ghJson([
    "search",
    "repos",
    query,
    "--updated",
    "<2021-01-01",
    "--stars",
    ">=25",
    "--include-forks=false",
    "--match",
    "name,description,readme",
    "--sort",
    "stars",
    "--order",
    "desc",
    "--json",
    "fullName,description,stargazersCount,createdAt,updatedAt,pushedAt,isArchived,language,url",
    "--limit",
    String(limit),
  ]);

  const rows = hits.map((hit) => {
    const readme = fetchReadmes ? fetchReadme(hit.fullName) : "";
    const labelText = `${hit.fullName}\n${hit.description || ""}`;
    const assessment = assess(`${labelText}\n${readme}`, labelText, query);
    return {
      status: assessment.plausible ? "PLAUSIBLE" : "NOISE",
      name: hit.fullName,
      stars: hit.stargazersCount ?? 0,
      pushedAt: hit.pushedAt || hit.updatedAt || "",
      description: hit.description || "",
      reasons: assessment.reasons,
    };
  });

  return summarize("repo", query, rows);
}

function inspectCodeQuery(query) {
  const hits = ghJson([
    "search",
    "code",
    query,
    "--json",
    "repository,path,textMatches",
    "--limit",
    String(limit),
  ]);

  const rows = hits.map((hit) => {
    const repo = hit.repository?.fullName || hit.repository?.nameWithOwner || hit.repository?.name || "unknown/repo";
    const fragments = (hit.textMatches || [])
      .map((match) => match.fragment || "")
      .filter(Boolean)
      .join("\n");
    const assessment = assess(`${repo}\n${hit.path || ""}\n${fragments}`, `${repo}\n${hit.path || ""}`, query);
    return {
      status: assessment.plausible ? "PLAUSIBLE" : "NOISE",
      name: `${repo}:${hit.path || ""}`,
      stars: null,
      pushedAt: "",
      description: brief(fragments),
      reasons: assessment.reasons,
    };
  });

  return summarize("code", query, rows);
}

function summarize(kind, query, rows) {
  const plausible = rows.filter((row) => row.status === "PLAUSIBLE").length;
  return {
    kind,
    query,
    plausible,
    total: rows.length,
    passed: plausible >= 2,
    rows,
  };
}

function printResult(result) {
  const verdict = result.passed ? "PASS" : "FAIL";
  console.log(`\n[${verdict}] ${result.kind} query: ${result.query}`);
  console.log(`plausible hits: ${result.plausible}/${result.total}`);
  result.rows.forEach((row, index) => {
    const stars = row.stars == null ? "" : ` (${row.stars} stars)`;
    const pushed = row.pushedAt ? ` pushed ${row.pushedAt.slice(0, 10)}` : "";
    console.log(`${String(index + 1).padStart(2, " ")}. ${row.status} ${row.name}${stars}${pushed}`);
    console.log(`    ${row.reasons.join("; ")}`);
    if (row.description) {
      console.log(`    ${brief(row.description)}`);
    }
  });
}

function assess(text, labelText = text, query = "") {
  const normalized = text.replace(/\s+/g, " ").trim();
  const label = labelText.replace(/\s+/g, " ").trim();
  const rejects = [
    [/\b(?:awesome|curated|resources?|collection|tutorial|course|notes?|notebook|book|interview|leetcode|roadmap|cheatsheet|slides?|qcon|demo|examples?|starter|boilerplate|template|literature|papers?|coursework|assignment)\b|resource list|list of/i, "collection/tutorial/course/demo shape"],
    [/bitcoin|ethereum|crypto|blockchain|fpga miner|miner\b|mining rig/i, "crypto/mining false positive"],
    [/(课程|资料|笔记|教程|面经|合集|路线|学习|秋招|演讲稿|课程资料)/u, "course/notes/interview-prep shape"],
  ];
  const hardReject = rejects.find(([pattern]) => pattern.test(label));

  const categories = {
    signal: /signal|observation|event log|event|log|trace|telemetry|behavior|click|issue|ticket|feedback|error|incident|metric|anomaly|workflow|process mining|sensor|audit/i,
    interpretation: /interpret|detect|classif|diagnos|infer|analy[sz]|mine|mining|discover|predict|score|model|validate|validation|conformance|bottleneck|drift|quality|rule/i,
    action: /decision|action|adapt|remediat|repair|fix|restart|rollback|runbook|interven|route|trigger|automate|rollout|self-heal|healing|clean|recommend|resolve|correct/i,
    memory: /learn|memory|remember|history|outcome|feedback loop|closed loop|improve|train|preference|knowledge|state|policy|accepted|rejected|iteration|continuous|imputation/i,
  };

  const matched = Object.entries(categories)
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([name]) => name);
  const hasActionOrMemory = matched.includes("action") || matched.includes("memory");
  const anchor = hasTopicAnchor(normalized, query);
  const plausible = !hardReject && anchor.ok && matched.length >= 2 && hasActionOrMemory;

  if (hardReject) {
    return { plausible: false, reasons: [`reject: ${hardReject[1]}`, `evidence: ${matched.join(", ") || "none"}`] };
  }
  if (!plausible) {
    return {
      plausible: false,
      reasons: [
        anchor.ok ? `topic anchor: ${anchor.hits.join(", ")}` : `weak topic anchor: ${anchor.hits.join(", ") || "none"}`,
        `weak mechanism evidence: ${matched.join(", ") || "none"}`,
        "needs at least 2 links including action or memory",
      ],
    };
  }
  return { plausible: true, reasons: [`topic anchor: ${anchor.hits.join(", ")}`, `evidence: ${matched.join(", ")}`] };
}

function hasTopicAnchor(text, query) {
  const foldedText = text.toLowerCase();
  const foldedQuery = query.toLowerCase().replace(/\s+/g, " ").trim();
  if (foldedQuery && foldedText.includes(foldedQuery)) {
    return { ok: true, hits: [foldedQuery] };
  }

  const stopwords = new Set([
    "and",
    "the",
    "for",
    "with",
    "system",
    "systems",
    "tool",
    "tools",
    "engine",
    "software",
    "platform",
  ]);
  const tokens = foldedQuery
    .split(/\s+/)
    .map((token) => token.replace(/[^\p{L}\p{N}_-]/gu, ""))
    .filter((token) => token.length >= 2 && !stopwords.has(token));
  if (tokens.length === 0) {
    return { ok: true, hits: [] };
  }

  const hits = tokens.filter((token) => foldedText.includes(token));
  const needed = tokens.length >= 2 ? 2 : 1;
  return { ok: hits.length >= needed, hits };
}

function fetchReadme(fullName) {
  if (!fullName || !fullName.includes("/")) {
    return "";
  }
  const result = spawnSync(
    "gh",
    ["api", "-H", "Accept: application/vnd.github.raw", `/repos/${fullName}/readme`],
    { encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024 },
  );
  if (result.status !== 0) {
    return "";
  }
  return result.stdout.slice(0, 6000);
}

function ghJson(ghArgs) {
  const result = spawnSync("gh", ghArgs, {
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `gh ${ghArgs.join(" ")} failed`);
  }
  try {
    return JSON.parse(result.stdout || "[]");
  } catch (error) {
    throw new Error(`GitHub CLI returned non-JSON output: ${error.message}`);
  }
}

function brief(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
