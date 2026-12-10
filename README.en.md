# Collective Memory · dsh-anchor

Long-term cross-session memory for [DeepSeek Harness](https://github.com/deepseek-ai) agents, plus a thin execution guard.

The name is "anchor": memory anchors facts, the guard anchors behaviour.

```
303 tests / 302 pass / 0 fail / 1 skipped
11 memory tools · 5 guard rules · 10 categories · 20 tunable parameters
All data stays local, in one SQLite file
```

---

## Contents

- [The problem](#the-problem)
- [How it works](#how-it-works)
- [Strengths](#strengths)
- [Weaknesses](#weaknesses)
- [Features](#features)
- [Scenarios](#scenarios)
- [Who it is for](#who-it-is-for)
- [Install](#install)
- [Configuration](#configuration)
- [Data and migration](#data-and-migration)
- [FAQ](#faq)
- [Development](#development)
- [Limitations](#limitations)

---

## The problem

### Problem 1: every new session starts from zero

Yesterday you spent half an hour explaining that the database lives on drive D, that the app must be stopped before touching it, and that only one backup should be kept. Today it remembers none of it, and you explain again.

### Problem 2: the blunt fix decays

Many people put a `MEMORY.md` into context. Week one is fine. By month three it is two thousand lines:

- injected in full every turn, thousands of tokens
- most of it irrelevant to the current question
- nobody prunes it, so a path that was retired three months ago still sits there
- worse, **wrong entries persist** — you corrected it once, but the wrong sentence is still in the file and gets read again

### Problem 3: you cannot trace what it claims

It states confidently that "we confirmed X earlier", and you have no way to tell whether that came from a real agreement or from its own invention.

This plugin is built against those three: **fetch on demand, keep by value, size by task, trace back to the source.**

---

## How it works

### Two storage layers

| Table | Holds | Lifetime |
|---|---|---|
| `node` | distilled conclusions: facts, conventions, past mistakes | half-life decay per category, auto-archived when unused |
| `event` | raw session events (user text, assistant replies, tool results) | 90 days by default |
| `edge` | links between entries, used for graph-diffusion recall | follows nodes |
| `feedback` | human signals (useful / wrong / outdated) | long-lived |
| `recall` | what was injected, for stats and dedupe | follows nodes |
| `node_vec` | vector index (optional, empty when no model) | follows nodes |

**The key split**: entries and raw text live apart. Injection uses the distilled version to save tokens; `memory_expand` reopens the original words when you need to check.

Every `node` records `session#turn` on write — that is the anchor for tracing back.

### One recall, end to end

```
query
 ├─ tokenize → FTS5 lexical match (bm25, prefetch window = limit × 3, min 60)
 ├─ optional: vector encode → semantic neighbours → RRF fusion with lexical
 ├─ graph diffusion along edges, N hops (default 2), PageRank-style damping
 ├─ compute coverage (how much of the query this document covers)
 ├─ coverage filter: cut = min(0.3, topCoverage × 0.4), drop everything below
 ├─ cross-encoder rerank (optional, top 30 only)
 ├─ MMR dedupe (lambda 0.75, stops five paraphrases eating the budget)
 └─ layered budget: base / project / episode
```

**Why coverage and not score**: measured on one query, the genuinely relevant entry had coverage 0.97 while noise sat at 0.13–0.26 — but their **total scores overlapped** (0.38–0.45 in both groups). Score cannot separate them; coverage can.

### How one injection is decided

Not every turn gets the full store. The tier is resolved first:

```
turn 1                                  → LIGHT    2 entries / ~267 chars / no graph / no digest
≤9 turns + no tool use + short prompt   → LIGHT
tools ≥ longFromTools (10)              → DEEP     12 entries / digest every 6 turns / consolidate every 4
≥6 turns + ≥3 tools                     → DEEP
otherwise                               → STANDARD  8 entries / 3200 chars (identical to having this off)
```

Details:

- **Ratchets up, never down.** Once DEEP, `tierPinned` sticks. Tier flapping rewrites the injected text every turn and breaks prefix-cache reuse — more expensive than staying on the long tier.
- **DEEP needs a complexity signal.** Turn count alone is not enough. An earlier version classified "10 turns of pure Q&A" as a long task, loosened the budget, and injection volume rose 32% net.
- **Explicit-recall words override.** "before / last time / remember / continue" and friends raise the tier to at least STANDARD, so history you explicitly asked for is never dropped by the light tier.

### Memory lifecycle

```
write ──→ provisional ──3 injections or 'useful'──→ active
             │                                        │
             │                       feedback(wrong) ──→ archived
             │                       feedback(outdated) → archived
             └──── 7–540 days unused (per category) ──→ archived
```

Archiving is not deletion. The original stays, `memory_search` can include archived entries, and a `useful` signal revives one.

**Half-lives**: `env` 30d · `tool` 90d · `recipe` 90d · `incident` 180d · `project` 365d · `knowledge` 365d · `digest` 7d · `preference` and `decision` never expire.

### How categories are decided

The order is hard-coded, concrete to abstract:

```
kind=policy        → preference
kind=tool          → tool
tool-ish tags      → tool
kind=procedural    → recipe
'workflow' tag     → recipe
episodic + session → digest        ← "turn N: …" slices
short body with path markers → env
episodic + project → incident
decision keywords  → decision
project entity     → project
kind=semantic      → knowledge
otherwise          → note
```

**Known edge case**: this is heuristic and misclassifies at the boundary. One postmortem in my own store landed in `decision` purely because the body contained the word 结论.

---

## Strengths

**1. No manual curation.** Near-duplicate titles in the same category merge on write; unused entries fade on a half-life curve. A hand-maintained `MEMORY.md` only grows.

**2. Injection scales with the task.** 2 entries / 267 chars for short Q&A, 12 entries / 3200 chars for long tasks.

**3. Recall resists noise.** Measured:

```
query "BOM 导致插件静默不加载 工具 unknown tool"
  before: 45 candidates → 4 genuinely relevant, 41 matched generic words
  after:   1 candidate  → the relevant one (coverage 0.97)

"dsh-purge 补丁漂移 pattern 怎么修"   41 → 9
"用户偏好的备份纪律"                  38 → 6
```

No false drops.

**4. Wrong memories can be traced.** Every entry records `session#turn`; `memory_expand` reopens the exact turn. Not "say less" — "you can find where it came from".

**5. Wrong memories leave.** `feedback(wrong)` archives. The earlier implementation only lowered the weight without changing status, so a flagged entry was still injected 43 times.

**6. Optional parts degrade silently.**

```
vector recall (62 rewritten queries, real memory_search path)
  R@1   41.9% → 66.1%
  R@5   79.0% → 93.5%
  miss  8.1%  → 3.2%
  "no lexical overlap with the store" R@5  52.9% → 82.4%
  ~15 ms added per query
```

Model missing, directory absent, load failure → silent fallback to pure lexical. Main path unaffected.

**7. Every behaviour can be turned off.** Vectors, rerank, graph diffusion, deterministic lookup, epistemic labels, budget envelope, tiering, delta injection, each guard rule — all individually switchable, and turning one off is byte-equivalent to before (locked by regression tests).

---

## Weaknesses

**It costs tokens.** Even with tiering, a long-task session injects ~3200 chars per turn. Measured: a 515-entry store burned ~9600 tokens in a day, 176k cumulatively. Lower `taskProfile.deep.recallMaxNodes`, or turn `recall.enabled` off and use `memory_search` manually.

**It does not turn chat logs into knowledge.** What gets stored is a distilled conclusion. Write a stream of consciousness and you get one back.

**Categorisation is heuristic.** See above. Boundary cases misclassify and need occasional manual correction.

**The guard only covers shell.** The `write` / `edit` tools do not pass through it. Node-side writes carry no BOM, so that risk does not exist there, but "corrupt the patch" or "overwrite config" are not covered.

**The guard is bypassable.** It regex-matches command text; splitting across lines or moving the command into a script gets past it. It prevents slips, it is not access control.

**It cannot catch judgement errors.** "Quoting a sample as a measurement", "claiming all green without checking" — both really happened during development, and no guard helped.

**Source changes need a restart.** Config edits take effect through HMR; files under `lib/` require restarting the Harness.

**No cross-instance sync.** One agent, one local SQLite file, no cloud, no conflict resolution.

**Not small.** 113 files, ~950 KB, 34 modules under `lib/`.

---

## Features

### 11 tools

`memory_search` · `memory_remember` · `memory_expand` · `memory_timeline` · `memory_snapshot` · `memory_feedback` · `memory_forget` · `memory_consolidate` · `memory_stats` · `memory_import` · `memory_panel`

### Recall

FTS5 lexical + PageRank graph diffusion, optional local ONNX embeddings and cross-encoder reranking, MMR dedupe, layered budget, deterministic lookup (O(1) when a stored title is named explicitly).

### Forgetting

Half-life decay per category, auto-archive when unused, revivable via `useful`. Archiving is not deletion.

### Injection and tiering

Three tiers, incremental delivery (already-pushed lines do not occupy context twice; a full re-send follows compaction), epistemic labels (`|record` / `|hypothesis` so inferences are not injected as facts), budget envelope (refuses to install rather than silently truncating).

### Self-tuning

20 parameters adjustable through `tuning.json`, each with a hard range and step cap. **Explicit user config always wins**:

```
recall.weights.text        [0.35, 0.8]   step 0.06
recall.mmrLambda           [0.6, 0.9]    step 0.05
recall.minScore            [0.04, 0.16]  step 0.01
dedupe.threshold           [0.74, 0.9]   step 0.02
taskProfile.longFromTools  [8, 60]       step 4
taskProfile.deep.recallMaxNodes [8, 24]  step 2
… 20 total
```

### Execution guard

| Rule | Blocks | Why |
|---|---|---|
| `blockBomWrite` | `Set-Content -Encoding utf8` | Windows PowerShell 5.1 writes a UTF-8 BOM; `JSON.parse` then fails and a plugin can vanish without a trace |
| `blockRedirectJson` | `> foo.json` | PS 5.1 redirects default to UTF-16LE |
| `blockHostResources` | host `resources\app` edits | an official update wipes the directory, or the host fails to start |
| `blockHeredoc` | `<<EOF` / `<<'PY'` | PowerShell has no heredoc; the command is a syntax error |
| `blockWildcardDelete` | wildcard delete outside known workspaces | `Remove-Item $X\*` with an empty `$X` deletes the current directory |

Design choices: matched on command text, not tool name (the command-running tool differs per profile); wildcards attributed per command segment; every denial returns the correct alternative; internal errors fall through to allow.

---

## Scenarios

**Cross-session continuity** — Monday the agent hits two traps while fixing a plugin (a BOM write that made the plugin silently disappear, and discovering `tool-pwsh` was disabled). It stores both. Wednesday, a fresh session, you say "optimise that plugin" — it searches first, finds both, and avoids them without you repeating yourself.

**Long-task tracking** — a 40-turn refactor. Turn 1 is LIGHT (2 entries, cheap). By turn 6 tool usage pushes it to DEEP (12 entries + a progress snapshot every 6 turns). If context gets compacted, `memory_timeline` replays what happened per turn.

**Guard catches a BOM write** — the agent reaches for `Set-Content x.json -Value 1 -Encoding utf8`. The guard refuses and prints the three correct alternatives. It switches to the `write` tool; the failure never happens.

**Correcting a wrong memory** — the agent claims a tool does X; you say it does Y. Next search it calls `memory_feedback(id, 'wrong')`, the entry is archived immediately and stops being injected, and a corrected entry replaces it.

---

## Who it is for

- Long-running work with the same agent, tired of re-explaining context
- Many turns, heavy tool use — defaults are tuned for medium intensity; raise `longFromTools` if you average 15–20 calls per turn
- Windows / PowerShell work; those five guard rules were written for that environment
- Anyone who cares whether a claim can be traced back

**Not for**: one-off context inside a single session; multi-machine or multi-user sharing; expecting it to "get smarter by itself".

---

## Install

Requires DeepSeek Harness and Node ≥ 22.5 (`node:sqlite`, no native build).

```powershell
# Windows
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Profile desktop
```

```bash
# Linux / macOS
./install.sh --profile desktop
```

The installer:

1. Locates `DSH_HOME` (`$DSH_HOME` or `~/.dsh`) and the profile
2. Links the package into `<profile>/node_modules/@local/` — a **junction on Windows** (no admin rights, no developer mode), a symlink elsewhere
3. Inserts the entry at the top of `cordis.patch.yml`, backing it up first

**Restart the Harness afterwards.** First start creates `<DSH_HOME>/anchor/memory.db`.

The `- insert:` form matters: a bare `- id:` in a profile patch is an override and only modifies rows some bundle already inserted. A new plugin written that way is silently dropped — no error, just absent.

---

## Configuration

Minimal (the shipped `cordis.patch.yml` enables only what must be explicit):

```yaml
- id: anchor
  name: 'dsh-anchor'
  config:
    enabled: true
    epistemicLabel: { enabled: true, layers: [base] }
    budgetEnvelope: { enabled: true }
```

Common:

```yaml
- id: anchor
  config:
    dbPath: '/your/path/memory.db'   # defaults to <DSH_HOME>/anchor/
    recall:
      enabled: true                  # false = no auto-injection, manual search only
      maxNodes: 8
      briefing: true                 # give context on the first turn of a session
    taskProfile:
      enabled: true
      longFromTools: 30              # what counts as a long task (default 10)
      longFromTurn: 8
      deepMinTools: 6
    guard:
      enabled: true
      blockBomWrite: true
      blockRedirectJson: true
      blockHostResources: true
      blockHeredoc: true
      blockWildcardDelete: true
```

**What to change when something feels off:**

| Symptom | Change |
|---|---|
| Every turn classified as a long task, light tier never applies | raise `taskProfile.longFromTools` |
| Too many tokens | lower `taskProfile.deep.recallMaxNodes`, or disable `recall.digest` |
| Relevant memories not surfacing | raise `recall.maxNodes`, disable `taskProfile`, enable vector recall |
| Unrelated entries in results | lowering `recall.minScore` will not help — noise is filtered by coverage; adjust `MIN_COVERAGE` in `lib/tools.js` |
| Briefing too verbose | lower `recall.briefingChars` / `briefingNodes` |
| Consolidation too frequent | raise `consolidate.everyTurns`, lower `consolidate.maxCallsPerDay` |

---

## Data and migration

**Backup** — the whole store is one SQLite file:

```powershell
Copy-Item "$env:USERPROFILE\.dsh\anchor\memory.db" ".\memory-backup-$(Get-Date -f yyyyMMdd).db"
```

With WAL enabled, copy `memory.db-wal` and `memory.db-shm` too, or copy while the Harness is closed.

**Migrate** — install and start once on the new machine, close the Harness, overwrite `memory.db`, restart. The event layer comes along, so `memory_expand` keeps working.

**Clear** — delete `memory.db`; it is rebuilt on next start.

**Security** — everything is local, nothing is uploaded. Write paths run a redaction pass, but do not store passwords, keys or one-time tokens. The file itself is plaintext SQLite.

---

## FAQ

**How is this different from `session-search`?** The store holds **distilled conclusions** so the agent remembers what matters; `session-search` retrieves **raw session text** so you can check what was actually said. They complement each other, and every entry carries a `session#turn` pointer into the raw layer.

**Will it record secrets?** Write paths redact common patterns, but that is not a security boundary. Do not ask it to remember credentials.

**Why has the light tier never applied for me?** Default `longFromTools` is 10. If you average 15–20 tool calls per turn, DEEP triggers on turn 2. Raise it to ~30.

**Why did my config change do nothing?** Config goes through HMR. **Code under `lib/`** needs a Harness restart.

**Can several agents share one store?** Yes, but they share the same file. Scopes (`global` / `project` / `session`) isolate part of it; dedupe is global. There is no multi-instance sync.

**Why was this entry categorised oddly?** Heuristics. Pass `category` explicitly to `memory_remember` to override.

**Can the guard be used as a security boundary?** No. Split the command, put it in a script, or use another tool and it is bypassed. It prevents slips.

---

## Development

```
index.js          entry: wiring, lifecycle, guard hook
lib/
  contracts.js    pure constants
  config.js       config normalisation (pure, no I/O)
  db.js           SQLite layer
  scoring.js      scoring and forgetting math (pure)
  recall.js       recall pipeline
  hooks.js        host integration (6 event hooks, prompt section, tool registration)
  tools.js        the 11 tools
  capture.js      auto-capture (turn slices, tool failures, preferences)
  consolidate.js  merging
  categories.js   classification
  task-profile.js tiering (pure)
  tuning.js       self-tuning persistence and guards
  guard.js        execution guard (pure)
  importers/      session import from other platforms
bin/              check.mjs, mcp-server.mjs, migrate-scope.mjs, laya-audit.mjs
test/             41 files, 303 tests
```

```bash
node --test test/*.test.mjs     # run tests
node bin/check.mjs              # read-only self check
```

To also run the byte-equivalence comparison against a pre-change snapshot, point `MEMORY_TASKPROFILE_BASELINE` and `MEMORY_BASELINE_DIR` at an old copy.

---

## Limitations

- **The guard cannot catch judgement errors.** It only blocks deterministic technical actions.
- **Memory quality is bounded by write quality.**
- **No collaboration.** This is one agent's private memory.
- **Classification and scoring are heuristic.** Expect edge cases.

## License

MIT
