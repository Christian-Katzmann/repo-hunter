#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = join(root, 'design/trailer/.frames');
const output = join(root, 'design/trailer/trailer.mp4');

const W = 1920;
const H = 1080;
const secondsPerSlide = 8;
const fps = 24;

function commandExists(cmd) {
  try {
    execFileSync('sh', ['-lc', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

function esc(s) {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function imageData(rel) {
  const file = join(root, rel);
  return `data:image/png;base64,${readFileSync(file).toString('base64')}`;
}

function textLines(lines, x, y, size, cls, gap = Math.round(size * 1.32)) {
  return lines
    .map((line, i) => `<text class="${cls}" x="${x}" y="${y + i * gap}">${esc(line)}</text>`)
    .join('\n');
}

function slide({
  eyebrow,
  title,
  body,
  screenshot,
  note,
  index,
}) {
  const img = imageData(screenshot);
  const progress = [0, 1, 2, 3, 4]
    .map((_, i) => {
      const x = 756 + i * 64;
      const fill = i <= index ? '#c4a06c' : '#3a3a44';
      return `<circle cx="${x}" cy="958" r="6" fill="${fill}"/>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <style>
      .bg { fill: #0d0d0e; }
      .panel { fill: #111114; stroke: #2a2a30; stroke-width: 2; }
      .frame { fill: none; stroke: #2a2a30; stroke-width: 2; }
      .eyebrow { fill: #c4a06c; font-family: Courier; font-size: 25px; font-weight: 700; letter-spacing: 1px; }
      .title { fill: #e8e8ed; font-family: Arial; font-size: 58px; font-weight: 700; }
      .body { fill: #a8a8b2; font-family: Arial; font-size: 34px; }
      .note { fill: #888892; font-family: Courier; font-size: 24px; }
      .brand { fill: #e8e8ed; font-family: Courier; font-size: 30px; font-weight: 700; }
    </style>
    <clipPath id="screenClip"><rect x="610" y="118" width="1180" height="664" rx="18"/></clipPath>
  </defs>
  <rect class="bg" width="${W}" height="${H}"/>
  <text class="brand" x="104" y="96">repo-hunter</text>
  <rect class="panel" x="80" y="136" width="448" height="644" rx="26"/>
  ${textLines([eyebrow], 120, 198, 25, 'eyebrow')}
  ${textLines(title, 120, 286, 58, 'title', 70)}
  ${textLines(body, 120, 506, 34, 'body', 48)}
  <rect class="frame" x="610" y="118" width="1180" height="664" rx="18"/>
  <image href="${img}" x="610" y="118" width="1180" height="664" preserveAspectRatio="xMidYMid slice" clip-path="url(#screenClip)"/>
  <text class="note" x="610" y="846">${esc(note)}</text>
  ${progress}
</svg>`;
}

const slides = [
  {
    eyebrow: 'BOUNDED RESEARCH',
    title: ['Start with', 'a bounded', 'question.'],
    body: ['Set the topic, backend,', 'and soft budget before', 'the scouts start.'],
    screenshot: 'design/screenshots/02-run-synthesis.png',
    note: 'A hunt starts as a bounded local run, not a cloud search session.',
  },
  {
    eyebrow: 'LOCAL RUNS',
    title: ['Scouts do', 'the long', 'search.'],
    body: ['Claude or Codex explores', 'deeply while the runner', 'keeps a visible cap.'],
    screenshot: 'design/screenshots/01-runs-overview.png',
    note: 'A hunt is a run with settings, logs, artifacts, and a clear stopping point.',
  },
  {
    eyebrow: 'FOLDER AS API',
    title: ['Evidence', 'stays on', 'disk.'],
    body: ['Each run writes a digest', 'folder that tools and', 'humans can inspect.'],
    screenshot: 'design/trailer/.frames/repo-hunter-loop.png',
    note: 'The folder is the API; SQLite is only the cross-run memory.',
  },
  {
    eyebrow: 'TRIAGE SURFACE',
    title: ['Read gems,', 'not raw', 'exhaust.'],
    body: ['Synthesis, notes, and', 'repurpose maps turn', 'findings into next actions.'],
    screenshot: 'design/screenshots/03-gems-repurpose.png',
    note: 'The viewer makes the curated first pass browseable and revisitable.',
  },
  {
    eyebrow: 'LOCAL MEMORY',
    title: ['The next', 'hunt starts', 'smarter.'],
    body: ['Approved and rejected', 'gems shape future runs', 'without a hosted service.'],
    screenshot: 'design/screenshots/02-run-synthesis.png',
    note: 'Repo Hunter optimizes for a durable research trail, not one more answer.',
  },
];

mkdirSync(outDir, { recursive: true });

const magick = commandExists('magick') ? 'magick' : commandExists('convert') ? 'convert' : null;
if (!magick) {
  throw new Error('ImageMagick is required: install magick or convert.');
}
if (!commandExists('ffmpeg')) {
  throw new Error('ffmpeg is required.');
}

const diagramSvg = join(root, 'design/diagrams/repo-hunter-loop.svg');
const diagramPng = join(outDir, 'repo-hunter-loop.png');
run(magick, [diagramSvg, diagramPng]);

const videos = [];
for (const [i, spec] of slides.entries()) {
  const svgPath = join(outDir, `slide-${i + 1}.svg`);
  const pngPath = join(outDir, `slide-${i + 1}.png`);
  const mp4Path = join(outDir, `slide-${i + 1}.mp4`);
  writeFileSync(svgPath, slide({ ...spec, index: i }));
  run(magick, [svgPath, pngPath]);
  run('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-loop',
    '1',
    '-i',
    pngPath,
    '-vf',
    `zoompan=z='min(zoom+0.00018,1.035)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${secondsPerSlide * fps}:s=${W}x${H}:fps=${fps},format=yuv420p`,
    '-frames:v',
    String(secondsPerSlide * fps),
    '-r',
    String(fps),
    '-an',
    mp4Path,
  ]);
  videos.push(mp4Path);
}

const listPath = join(outDir, 'videos.txt');
writeFileSync(listPath, videos.map((v) => `file '${v.replaceAll("'", "'\\''")}'`).join('\n') + '\n');

run('ffmpeg', [
  '-y',
  '-hide_banner',
  '-loglevel',
  'error',
  '-f',
  'concat',
  '-safe',
  '0',
  '-i',
  listPath,
  '-c',
  'copy',
  output,
]);

rmSync(outDir, { recursive: true, force: true });
console.log(`Wrote ${output}`);
