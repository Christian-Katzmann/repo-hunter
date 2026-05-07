# Repo Hunter

An overnight agent swarm that hunts GitHub for *opinionated, leveraged,
expertise-codifying* workflows — gems — and curates a digest you can browse in
the morning.

## What it does

You start a hunt (from the dock app, or from `claude "$(cat orchestrator/hunt.md)"`).
A Sonnet planner reads your existing skills as a calibration set, then
dispatches Haiku hunters across GitHub. They run sequentially through code
search (rate-limit aware), drill into promising repos via the contents API,
and apply judgment-based filtering for the gem profile. A Sonnet evaluator
confirms each find. Graph-walkers extend from hits to author-adjacent and
sibling-skill territory. An Opus synthesizer writes a final pass naming
cross-gem meta-patterns. A SQLite state DB gives the system memory across
runs — every gem you've seen, every vote you've cast, persisted.

The default hunt looks for **agent skills** specifically (Claude Code, Codex,
Qwen Code, Gemini, Cursor rules, persona files, character cards — whatever
encodes a workflow with intent and leverage). The first run typically lands
6–15 gems plus a synthesis pass identifying the meta-patterns connecting them.

## What it doesn't do

It doesn't search by keyword and dump results. The whole architecture exists
because skills *deserving of attention* are needles in a haystack of generic
helpers — the agents apply taste judgment to filter, not regex.

## Hunting other things

The system is generic. The hunt accepts an arbitrary topic via the `+ new run`
button: "Rust async patterns", "RAG eval methodologies", "browser automation
libraries", "AI news this week", whatever. The orchestrator generates fresh
queries from the topic across the same tier × language matrix.

The default skill-hunt is the use case the system was designed around and the
calibration files are tuned to. Topic-driven hunts work but inherit the same
gem-profile bias (opinionated, leveraged, codified-expertise) — they reward
**workflows with stance** over passive information dumps.

## Why no separate "hunter modes"

Tempting to build "Skill Hunter / News Hunter / Patterns Hunter" as separate
modes. Resisting on purpose. The topic field already enables the breadth, and
splitting into modes invites scope creep. If a specific recurring use emerges
that warrants its own preset (saved topic + tuned queries + custom calibration),
it can be added then. Until then: one hunter, one good app, focused.

## Running

```bash
# launch the dock app, then use + new run
open "$HOME/Desktop/MyApps/Repo Hunter.app"

# or start the viewer alone (no hunt), then use + new run
node viewer/server.mjs   # → http://localhost:5050
```

Start hunts from the viewer whenever possible. That path applies the $10
budget cap and writes the running-hunt marker used by the desktop quit dialog.
The direct terminal launcher is a recovery path only.

## Layout

```
repo-hunter/
├── orchestrator/         # the agent system (prompts + master hunt.md)
│   ├── hunt.md           # master prompt, parameterizable via topic/depth/preset
│   └── start-nightly.sh  # caffeinate + claude launcher
├── state/                # cross-run memory
│   ├── findings.db       # SQLite: gems, feedback, runs, bucket assignments
│   └── init.sh           # schema setup, idempotent
├── digest/runs/<TS>/     # one folder per run, written by the orchestrator
│   ├── manifest.json
│   ├── synthesis.md      # Opus pass
│   └── gems/<NNN>/       # meta.json + content.md + notes.md
├── viewer/               # local dock app — server + static UI
├── scripts/              # appify desktop-build/install/quit + wrapper.swift
└── docs/
    ├── desktop-launcher.md
    └── desktop-launcher.appify-report.md
```

## Status

v3 architecture: two-pass adaptive hunt with graph-walking, sequential wave-1
to respect code-search rate limits, graph-walkers in parallel for cross-author
discovery, Opus synthesizer for cross-gem meta-pattern extraction, persistent
SQLite state with shortlist/approved/rejected buckets for triaging findings.
