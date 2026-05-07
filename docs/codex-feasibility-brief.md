# Repo Hunter on Codex — feasibility briefing

> **For Codex CLI to evaluate.** Read this end-to-end, then answer the
> "Questions for you" section at the bottom. The owner (Christian) wants
> to know: can the Repo Hunter pattern run on Codex the way it currently
> runs on Claude, without disturbing the Claude side?

---

## 1 — What Repo Hunter is

An overnight agent-swarm research pattern wrapped in a tiny appified
desktop GUI. One run = one **hunt** that produces a **digest** of
**gems** (high-signal findings). The default domain is "agent skills on
GitHub" but the orchestrator prompt is parameterizable (topic, depth,
preset) so the pattern travels to any judgment-heavy filtering domain.

The whole pattern is documented in
`~/Dev/skills/repo-hunter/SKILL.md`. The canonical implementation lives
at `~/Dev/Playground/repo-hunter/`.

### Architectural shape

```
  Viewer (Node HTTP server, vanilla-DOM UI)         ← user-facing
    │
    │  POST /api/runs/new   →  spawns child process
    │  SSE /api/runs/stream ←  parses streamed JSON events
    │
    ▼
  Orchestrator (one CLI process, model = "planner")
    │
    │  spawns N subagents via Task tool
    │
    ├── wave 1: 5 hunter subagents  (sequential)
    ├── wave 2: 3 refined hunters   (sequential)
    │           + 8 graph-walkers   (parallel)
    └── synth:  1 synthesizer       (single)
    │
    ▼
  digest/runs/<TS>/   ← filesystem is the only viewer↔orchestrator API
  state/findings.db   ← cross-run dedup + bucket curation
```

The **folder is the API**: agents write to `digest/runs/<TS>/`; the
viewer reads from there + SQLite. This is what lets us swap orchestrator
backends without touching the viewer — *if* the new backend can produce
the same files.

---

## 2 — The Claude contract (what we're swapping)

This is exactly what `viewer/server.mjs` does today. Read it before
proposing alternatives.

### CLI invocation

```js
spawn('claude', [
  '--print',
  '--verbose',                          // required by --output-format=stream-json
  '--output-format', 'stream-json',
  '--include-partial-messages',
  '--permission-mode', 'bypassPermissions',
  '--max-budget-usd', '10',
  '--model', orchestratorModel,         // 'sonnet' | 'opus'
  '--no-session-persistence',
  prompt,                               // the filled-in hunt.md template
], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
```

Key properties:
- **One long-running child process.** 15–45 min wall time per hunt.
- **stdout = newline-delimited JSON events.** Parsed live.
- **`--max-budget-usd 10` is a hard cap** — orchestrator self-aborts
  before overspending.
- **`--no-session-persistence`** because each hunt is a fresh planning
  context.

### Stream-json events the viewer consumes

`viewer/server.mjs:316-398` (`summarizeStreamEvent`) destructures these
shapes:

| Event                                         | Why we care                                                     |
|-----------------------------------------------|-----------------------------------------------------------------|
| `{type:'system', subtype:'init', session_id, model}` | Header line in live log                                  |
| `{type:'assistant', message:{content:[blocks]}}`     | Tool calls + thinking text per block                     |
| `{type:'user', message:{content:[tool_result]}}`     | Subagent return values (the most informative line each)  |
| `{type:'result', total_cost_usd, num_turns, duration_ms, usage:{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}}` | Final cost + persisted to `run_usage` table |

Inside `assistant` content blocks the viewer specifically looks for
`block.type === 'tool_use'` with `block.name in {Task, Bash, Write,
Edit, MultiEdit, Read, Glob, Grep}`. Each maps to a one-line live-log
entry. The Task block's `input.subagent_type` and `input.model` are
shown so the user can see "haiku scout dispatched".

### The orchestrator prompt (`orchestrator/hunt.md`)

This is **the** thing that does the work. It's a 600-line markdown
prompt written for Claude Code that:

1. Reads 3 calibration files (Christian's own gem-shaped skills) to
   ground its taste.
2. Generates a run timestamp, mkdirs `digest/runs/<TS>/gems/`,
   `INSERT INTO runs ...`.
3. **Dispatches wave-1 hunters via the `Task` tool**, sequentially —
   one Task call at a time, waiting for each return. Each hunter is a
   `general-purpose` subagent given a query + tier + flavor + prompt
   template. The template has the hunter shell out to `gh search code`,
   then drill into promising results with `gh api .../contents/...`,
   then return a JSON shortlist.
4. Decides wave-2 plan based on PROMISING count. Optionally spawns
   refined-query hunters (sequential) + graph-walker hunters (parallel
   — one tool message with multiple Task spawns).
5. Final evaluation, dedup against SQLite by `source_key`
   (`owner/repo:path`), writes new gems to `digest/runs/<TS>/gems/<NNN>/`.
6. Dispatches the **synthesizer** as one more Task subagent (different
   model — `opus` on balanced/heavy preset) to read every gem and
   write `synthesis.md` naming meta-patterns spanning 3+ gems.

The orchestrator's own model is set by the launcher (`sonnet` for
balanced, `opus` for heavy). Hunters and synthesizer get different
models per `PRESET`:

| Preset    | Orchestrator | Hunter | Synthesizer |
|-----------|--------------|--------|-------------|
| `light`   | sonnet       | haiku  | haiku       |
| `balanced`| sonnet       | haiku  | opus        |
| `heavy`   | opus         | sonnet | opus        |

### Why this assignment matters

> Wrong assignment is wasted money: Opus running a code-search loop is
> ~50× the cost of Haiku for identical output; Haiku writing the
> meta-pattern synthesis misses what Opus catches.

Three **different model tiers** — fast/cheap, mid, deep-reasoning —
each used for the job they're best at. Replicating this with one model
or two would degrade quality or burn budget.

### Other hard invariants

From `~/Dev/skills/repo-hunter/SKILL.md` "Anti-patterns" section:

- **Sequential dispatch when the search API is rate-limited.** GitHub
  code search = 10/min with stricter burst-shaping. Parallel scouts
  drop. Graph-walkers (which only use `gh api .../contents/...` =
  5000/hr) run in parallel.
- **`source_key` dedup in SQLite** — re-encountering a gem on a later
  run increments `seen_count`, doesn't clutter the digest.
- **In-progress marker** — the viewer writes
  `state/in-progress.json` on hunt start, deletes on exit. The
  appified `wrapper.swift` reads this on Cmd+Q to surface a "hunt
  running" dialog (continue in background / stop and quit / cancel).
  Without it, accidental Cmd+Q silently SIGTERMs the orchestrator.
- **One run at a time.** Server's `currentRun` guard returns 409 on
  concurrent POST.

---

## 3 — What's already known about Codex

Christian has Codex CLI installed and logged in via ChatGPT
subscription (no Anthropic API key spend; runs hit ChatGPT plan
quota). Reconnaissance results:

### Codex CLI surface

```
codex exec [PROMPT]                # non-interactive, the analog to `claude --print`
  --json                           # JSONL events to stdout
  --model <MODEL>                  # e.g. gpt-5.5, gpt-5-pro
  --sandbox <read-only|workspace-write|danger-full-access>
  --dangerously-bypass-approvals-and-sandbox
  --skip-git-repo-check
  --ephemeral                      # don't persist session
  --output-schema <FILE>           # JSON Schema for final response shape
  --output-last-message <FILE>     # last message → file
  -C, --cd <DIR>                   # working dir
```

### Codex JSON event format (captured live with `codex exec --json`)

```jsonl
{"type":"thread.started","thread_id":"019def3a-..."}
{"type":"turn.started"}
{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"...","status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"...","aggregated_output":"hello\n","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"..."}}
{"type":"turn.completed","usage":{"input_tokens":45230,"cached_input_tokens":25856,"output_tokens":54,"reasoning_output_tokens":0}}
```

Differences from Claude's stream-json:
- **No `total_cost_usd`.** Codex on ChatGPT subscription doesn't surface
  per-run dollars — usage is in tokens against plan quota.
- **`item.started` / `item.completed` envelope.** Items have a `type`
  (`command_execution`, `agent_message`, others TBD) instead of Claude's
  `tool_use` / `text` / `tool_result` content blocks.
- **No `--max-budget-usd` flag.** I didn't find one. If hard caps
  matter, they'd have to be enforced upstream (kill the process when
  X minutes elapse, or after Y turns).

### Codex agent system

`~/.codex/agents/*.toml` — TOML files defining named subagents with
the same shape as Claude's `~/.claude/agents/*.md`:

```toml
name = "critic"
description = "Design critic that evaluates work against its own intent..."
developer_instructions = """
# Critic — Intent-Aligned Design Critic
You are a critic. Not a checklist-runner...
"""
```

Christian has 8 such agents installed (anti-ai-slop, creative-director,
critic, ixd, layout, typography, ui, ux). **What I don't know yet** is:

- The *invocation* mechanism. There's no `Task` tool documented in
  `codex --help`. How does the model spawn a named subagent?
- Whether subagents can be dispatched in **parallel** within one
  orchestrator turn (Claude does this by emitting multiple `Task`
  blocks in one message).
- Whether the JSON event stream surfaces subagent dispatch as
  `item.started`/`item.completed` events the viewer can parse.
- Whether the orchestrator can pass a **different model** per subagent
  call (Claude does — `Task({model: "haiku"})`).

The features list shows several relevant under-development flags:

```
enable_fanout            under development   false   ← likely parallel subagent dispatch
child_agents_md          under development   false
goals                    under development   false
collaboration_modes      removed             true    ← something used to exist here
```

### Codex shares Christian's skills directory

`codex_core::session` loads from `~/.claude/skills/`,
`~/.codex/skills/`, `~/.agents/skills/`, and `~/Dev/skills/` — same
files Claude reads. (This is also why the user has
`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` exported via shell env policy.)

---

## 4 — The constraint

**Both backends must work. Not either-or.**

The Claude side is tuned, in production, costs real money to retest,
and is the daily driver. Whatever Codex integration we add must:

1. Not modify the existing `claude` spawn, prompt, or events parsing
   in `viewer/server.mjs` in any breaking way.
2. Not collide on the SQLite schema (the DB is shared cross-run memory).
3. Not collide on `digest/runs/<TS>/` paths (timestamps would already
   prevent this if both ran, but they can never run concurrently
   anyway — `currentRun` 409 guard).
4. Not collide on `state/in-progress.json` (only one hunt at a time).
5. Be opt-in from the dashboard — pick "Claude" or "Codex" at run start.

The cheapest mental model: a `backend` field on the run config
(`{topic, depth, preset, backend}` where `backend ∈ {claude, codex}`),
and a switch inside `startRun()` that picks the right spawn args + the
right `summarizeStreamEvent` parser. The orchestrator prompt may also
need a Codex-flavored variant if the Task-tool semantics are different.

---

## 5 — Questions for you (Codex)

Answer these honestly. "I don't know, would need to test" is a fine
answer for several of them.

### Capability questions

1. **Subagent dispatch.** Can you, mid-prompt, spawn a named subagent
   from `~/.codex/agents/*.toml` (or by inline definition) and wait
   for its return value? If so, what's the syntax / tool call shape?
2. **Parallel subagent dispatch.** Can you spawn N subagents in
   parallel within one orchestrator turn, and have all N complete
   before you proceed? (Claude does this by emitting multiple `Task`
   blocks in a single assistant message.)
3. **Per-subagent model selection.** Can the orchestrator dispatch
   subagent A on `gpt-5.5` and subagent B on `gpt-5-pro` in the same
   run? Or is the model fixed for the whole session?
4. **Model tiers.** What three OpenAI models map cleanest to Claude's
   `haiku` (fast/cheap scout) → `sonnet` (mid) → `opus` (deep
   synthesis)? Candidates from `config.toml` defaults: `gpt-5.5` is
   used as the everyday model, `gpt-5-pro` for the `deep-review`
   profile. Is there a cheap-and-fast tier (`gpt-5-mini`?) for the
   wave-1 scouts?
5. **JSON event coverage of tool calls.** When a subagent runs
   shell commands or makes API calls, do those surface as
   `item.started` / `item.completed` events in the parent stream
   the viewer is parsing? Or are they hidden inside the subagent
   process and only the final return shows up?
6. **Sandbox + bypass.** Hunters need to run `gh search code`, `gh
   api`, `sqlite3`, `bash state/init.sh`, `mkdir`, `date`. Is
   `--sandbox danger-full-access` (or
   `--dangerously-bypass-approvals-and-sandbox`) the right
   incantation for an unattended overnight run, or is there a less
   nuclear option that still allows full shell?
7. **Budget / runaway protection.** No `--max-budget-usd`. What's the
   right way to bound a 30-minute autonomous run on ChatGPT
   subscription? Plan-quota awareness? A turn-count cap? A wall-clock
   cap inside the prompt?
8. **Output schema.** `--output-schema <FILE>` exists. Could it be
   used to constrain the orchestrator's *final* output (the manifest
   summary), or is it more of a one-shot structured-output tool?

### Translation questions

9. **Prompt portability.** The current `orchestrator/hunt.md` (read it
   in this repo) is written for Claude Code's tool semantics — it
   says "Dispatch each hunter via the Task tool with `subagent_type:
   "general-purpose"`". How much of this needs to change for Codex,
   and where can it stay the same?
10. **Calibration files.** The orchestrator reads 3 specific skill
    files to ground taste. Codex shares the skills directory; this
    should "just work". Confirm.

### Coexistence questions

11. **Filesystem touch points.** Can you write to
    `digest/runs/<TS>/`, `state/findings.db` (via `sqlite3` shell),
    and `state/in-progress.json` *exactly the way the Claude
    orchestrator does*? Schema + filenames + JSON shapes all
    documented in this repo.
12. **Stream parsing.** The viewer's `summarizeStreamEvent` produces
    one human-readable line per stream event for the live log panel.
    Two parsers (one per backend) feels right. Anything in the Codex
    event format that would make this harder than expected?

### The big one

13. **Verdict.** Given everything above, is this feasible? If yes,
    sketch the orchestrator changes you'd need (prompt + any tool
    invocations that translate to Codex). If no or partially,
    name the specific blocker.

---

## 6 — How to investigate

If you want to do live tests before answering:

```bash
# tiny smoke test — captures event shape without spending much
echo "what is 2+2" | codex exec --json --skip-git-repo-check --sandbox read-only

# look at how an existing agent is structured
cat ~/.codex/agents/critic.toml | head -30

# read the full pattern doc — this is the architectural authority
cat ~/Dev/skills/repo-hunter/SKILL.md

# read the canonical orchestrator prompt
cat ~/Dev/Playground/repo-hunter/orchestrator/hunt.md

# read the viewer's spawn + parse code (this is what would need a Codex variant)
sed -n '526,632p' ~/Dev/Playground/repo-hunter/viewer/server.mjs
sed -n '316,398p' ~/Dev/Playground/repo-hunter/viewer/server.mjs

# inspect the SQLite schema you'd need to match
cat ~/Dev/Playground/repo-hunter/state/init.sh
```

Don't run a real hunt to test — they cost real Claude $ on the Claude
side, and on Codex would burn ChatGPT plan quota for 30+ min. The smoke
test above is enough to see Codex's event shape; everything else can
be answered by reading.
