# dsh-stream-agent

**New in v0.7.5**　Clarifies task-defined stage boundaries and normal `tf-yield` handoffs in the single-stream prompt; defers proactive compaction while reasoning/truncated continuation is in progress; adds TPS, TTFT, context window and cumulative usage to the desktop control page; falls back to unique non-empty tool-call ids for blank ids; keeps plugin receipts and write-body history templates out of persisted assistant prose and live text frames.

**New in v0.7.4**　Streambash 2.1.1 fixes text filtering, in-place editing, child process paths, timeout limits and output truncation. The single-stream system prompt and continuation protocol were tightened against repeated reasoning without adding thinking budgets or truncation.

**New in v0.7.3**　Fixes the desktop takeover missing `systemPrompt` inject authorization (issue #2), and resumes existing session turn numbering so stored logs stay valid. The default input context window is 1,000,000 tokens. Mode A on deepseek-v4.1-flash keeps the full 24,576-token default during initial work and repairs. A verification request may use 5,120 tokens, a helper run or recovery from a silent stall 8,192, and a wrap-up 4,096 or 3,072. Explicit `limits.maxTokens` and `limits.thinkingBudget` take precedence, including zero. `reasoningTarget` is guidance. `requestedMaxTokens` is the combined output ceiling. See `budgetPhase`, `budgetReason` and `budgetReduced` in the request ledger. A passing test summary can prompt a concise wrap-up. All checks still run. Set `adaptiveProgress: false` to disable adaptive budgeting and verification hints. Set `dependencyRecall: false` to omit links between observed source files during compaction. Includes [Streambash 2.1.1](./docs/streambash.md) on Windows.

![ci](https://github.com/54dsb1/dsh-stream-agent/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/54dsb1/dsh-stream-agent)

[简体中文](./README.md) · English

**A single-stream heart for DeepSeek Harness.** Instead of turn-by-turn tool calls, the plugin runs
one model stream per request: the model writes every command in that stream, commands dispatch as
soon as they close, and independent commands run in parallel. Tool results are handle-first — the
model asks for the exact line range only when needed. Context is append-only until a planned rebase;
compaction, segmentation and channel switches reset the cache explicitly and are accounted for.

| Item | Value |
| --- | --- |
| Version | `0.7.5` (protocol spec v1.7.0, see [PROTOCOL-v1.md](./PROTOCOL-v1.md)) |
| npm | [`@hugesb/dsh-stream-agent`](https://www.npmjs.com/package/@hugesb/dsh-stream-agent) |
| Host | DeepSeek Harness ≥ `0.2.2-rc.1` (includes `0.3.0-alpha.1` / `0.3.0-rc.2`; SessionData architecture and Cordis 4.2 supported) |
| Runtime | Node ≥ 22.18 (native type stripping, zero npm dependencies) |
| License | Apache-2.0 (third-party notices in [NOTICE](./NOTICE)) |
| Build | `dist/` 60 files |
| Unit tests | 1470 cases / 1469 passed (1 environmental skip for host validation) |

---

## Quick start

**Supported form: install into a dedicated profile.** The plugin only accepts `stream` /
`stream-headless`; installing into `web` / `desktop` is rejected up front, and bypassing that check
fails loudly with `E_DOUBLE_LOOP` — no silent coexistence.

```bash
# 1) Install from npm (the target profile must already exist)
dsh plugin add @hugesb/dsh-stream-agent --profile stream

# 2) Startup proof: stderr shows TAKEOVER-ACTIVE … profile=stream
dsh --profile stream

# 3) Uninstall: the bundle disappears and the host loop is restored atomically
dsh plugin remove @hugesb/dsh-stream-agent --profile stream
```

The repository also ships `profiles/stream` (with a preset bundle) and `profiles/stream-headless`
templates; see [profiles/stream/README.md](./profiles/stream/README.md) for the `file:` workflow.

Takeover note: the `stream-agent` entry mirrors the host built-in `agent-loop` required inject set
(including `systemPrompt` / `sessionProjections`). On 0.3.0+ hosts, `sessionData` is authorized at
runtime through `ctx.inject(['sessionData'], …)` only when the service exists; 0.2.x hosts without
it are not blocked.
Optional install/uninstall drill: `node scripts/install-cycle.mjs --dsh dsh --profile stream --rounds 10`.

**Zero-install trial** (`--patch` overlays temporarily; nothing is written to the profile):

```bash
export DEEPSEEK_API_KEY=sk-...
cd <this package root>
dsh --profile headless --patch ./patches/takeover.yml headless "create hello.txt in the current directory, write one line, read it back"
dsh-stream-agent bar          # adjust limits first with `u`
```

---

## How it works

Two orthogonal axes (execution channel × context tier) drive the internals, but the control surface
exposes just three **working modes** (the axes remain available as explicit assembly config):

| | `modeA` Minimal | `modeB` Review | `modeC` PTC-compat |
| --- | --- | --- | --- |
| Model entry | `tf-*` commands (`minimal` protocol) | `tf-*` commands (full protocol) | a single `run_code` program (or restricted `tf-code`) |
| Review / acceptance | off (no `tf-final`, no re-entry nudges) | v0.6.3 behavior (`tf-plan` + `accepts` + final gate) | no acceptance gate |
| Context governance | handles / dedupe / compaction / write-body replay kept | same, more conservative compaction | same |
| Best for | cost-sensitive tasks with explicit deliverables | step-by-step verification work | multi-step data work, batch jobs |

A mode pins its structural semantics — `channel` / `tier` / `finalCheck` / `review` /
`protocolLevel` / `enablePlan`. Numeric settings stay overridable: `compactionHighPercent` /
`compactionLowPercent` take precedence over the mode's default watermarks, and other limits apply
as usual. `review:false` is part of modeA's semantics.

Code-channel (`modeC`) source selection is explicit-first: `codeChannelSource: 'preset' | 'bridge'`
pins it; with `'auto'` the plugin probes the host PTC preset surface, then `ctx.ptcRuntime`. Probing
is lazy and live — a preset mounted later can still be picked up. If neither source exists, the
plugin **refuses the code channel and falls back to standard** (never silently degrades). The
`bridge` source supports one-shot `sandbox_permissions` escalation paired with `justification`,
approved by the host.

**Context governance** (shared by both channels):

- **Handle-first observations.** Large results return a handle plus summary; `tf-peek` fetches line
  ranges, symbols or query matches, with candidates on a miss.
- **Span-ledger dedup.** Already-delivered line ranges are not re-injected (`[unchanged]`); new
  ranges deliver only the delta.
- **Deterministic compaction.** Feedback-driven watermarks by default (`feedback`, learned from
  provider `usage`), or explicit `fixed` watermarks. Compaction drops only the oldest blocks needed
  to reach the low watermark, summarizes them, handle-izes originals and performs a planned rebase.
  If the projection would not shrink, it skips and records `compaction-no-progress`.
- **Write-body replay.** Files the model wrote and inline script bodies are replayed verbatim into
  history so the next step does not re-read or rewrite “what did I write?”. Per-file and per-step
  caps apply; over-cap text is truncated with an explicit pointer to `tf-read`.
- **Per-observation cap.** Optional `observationMaxChars` hard-caps the injected size of each tool
  result (including projected text). Over-cap bodies keep head/tail; the full text stays available
  via handle or stored file.
- **Structured step digests.** Each step commits a factual one-line digest; empty-prose steps commit
  a neutral ACK instead of a system-receipt template the model could imitate.
- **Delivery and verification.** `tf-plan` acceptance items, premature-`tf-final` intercept,
  write-receipt re-entry, deliverable-file reminders and `taskState` (constraints, acceptance items,
  file versions, failure evidence). If a step wrote a read-only `check*/test*/verify*` script that
  was not run, the plugin may execute it once and inject the real output; if the script contains
  write/delete/subprocess markers, it skips and falls back to the receipt.
- **Result projection.** Failed bash/code runs project the failing assertions and key frames;
  grep/glob project matching lines; originals stay behind handles. Projection is adaptive and falls
  back to the existing cap when it would not pay off.
- **Prefix assertions.** Committed prefixes are byte-checked at the wire boundary; planned rebases
  are recorded and reset the cache explicitly.

**Compaction watermarks**:

| Mode | Trigger | High watermark | Low watermark |
| --- | --- | --- | --- |
| `feedback` (default) | `usage` occupancy ≥ learned high, or provider reports overflow | measured occupancy + 10 points (≤95%); falls back below the overflow point | occupancy of the first request after compaction |
| `fixed` (explicit keys) | estimated input ≥ `highWater × maxInputTokens` | user config | user config |

Without `usage` feedback (e.g. `streamUsage=0`), feedback mode compacts only at the 95% safety net
to avoid hard overflow. All watermark decisions require `maxInputTokens > 0`; without it the plugin
does no budget compaction.

**Wire transport** (assembled per request; defaults follow the thinkflow factory preset and can be
overridden at any time):

| Setting | limits key | Default | Behavior |
| --- | --- | --- | --- |
| Output budget | `maxTokens` | `0` | `>0` sends `max_tokens`; `0` delegates to the provider |
| Thinking budget | `thinkingBudget` | `0` | `>0` sends `thinking.budget_tokens` (≥1024 applies) |
| Thinking mode | `thinkingMode` | `disabled` | `enabled`/provider type sends `thinking`; `enabled` defaults effort to `high` |
| Stream usage | `streamUsage` | `0` | `1` sends `stream_options.include_usage`; also feeds feedback watermarks |
| Connect retry | `maxRetries` / `retryBackoffMs` | `2` / `1000` | connect failures only; mid-stream errors are not retried |

If native tools are declared in the surface, requests carry `tools` + `tool_choice: 'auto'`;
otherwise neither is sent. Transport values are assembled before every request from the effective
limits, so panel / `limits --set` / config changes apply to the next request.

**Reasoning replay** (`reasoningStrategy`):

- `provider-required` (default): assistant messages keep the host source (including provider replay
  state).
- `drop-stale`: keeps the source shell but strips replayState — reasoning/replay state is never sent
  back; each request is stateless.

**Reasoning channel boundary.** `reasoning-delta` is display-only and never parsed or executed. If a
real command appears in reasoning, the plugin records one recoverable
`protocol-error:reasoning-channel` and injects one correction into the next request; nothing runs in
that channel.

---

## Configuration

**Default numeric surface = thinkflow-aligned layer**: `keepRecent=30` / `maxSummaryChars=16000` /
`maxReadChars=200000` / `maxReentries=8`, plus the five transport keys. **`maxSteps` is never
preset** — the plugin does not decide how many rounds are “enough”; unset means unlimited, and any
explicit key overrides the default layer item by item.

### Behavior switches

`contextFold` (on by default), `finalCheck` (on by default; disabled in channel B), `contextRaw`
(off by default; forces compaction/folding/dedup/truncation off). Entry points: terminal `f` / `v` /
`x`, `dsh-stream-agent fold|final|raw on|off|toggle`, assembly config, desktop page.

### Governance switches

- `requireDeliveryFileMutation`: only real file mutations satisfy delivery.
- `writeReceiptReentry`: write-only, undelivered steps get a receipt and re-entry (on by default).
- `taskState`: structured task state on every re-entry (on by default when `finalCheck:false`).
- `resultProjection`: result projection (on by default when `finalCheck:false`).
- `observationMaxChars`: hard per-observation injection cap (default 0 = unlimited).
- `budgetDiscipline`: optional budget reminder (off by default; advisory only, never blocks commands).

### Experimental switches (off by default)

`contentIdentity` / `speculativePrefetch` / `resultLifecycle` / `toolIndexing` / `branchPrewrite` /
`codeLoop` / `propheticFinal` / `verifyScript` / `mergeBatchFeedback`; `noteLog` defaults to `auto`
(the durable note block turns on after the first compaction).

### User limits

```bash
dsh-stream-agent limits                                   # list all keys + defaults + effective values
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --replace codeMaxWallMs=120000    # replace a whole group
dsh-stream-agent limits --reset
STREAM_AGENT_LIMITS="maxTokens=8192;keepRecent=50" dsh ...   # one-off, not persisted
```

Groups: budget (`maxSteps` / `maxInputTokens` / `observeBudgetTokens`), retrieval
(`peekBudgetChars` / `maxReadChars` / `readFeedbackLimit` / `toolResultChars` / `nativeResultLimit`
…), compaction (`keepRecent` / `maxSummaryChars` / `segmentMaxChars` …), rebase/re-entry
(`maxRebasesPerTurn` / `maxReentries` / `stallReentries` …), execution (`maxParallelToolCalls` …),
transport (`maxTokens` / `thinkingBudget` / `streamUsage` / `maxRetries` / `retryBackoffMs`), code
(`codeMaxSubcalls` / `codeMaxOutputBytes` / `codeMaxWallMs`). Sources, lowest → highest:
`control.json` < `STREAM_AGENT_LIMITS` < assembly `config.limits`, then `limitsByChannel` /
`limitsByTier`. **Limits and channels never overwrite each other.**

“Unlimited” does not mean endless retries: convergence relies on an information-surface criterion —
a rejection reason already surfaced, with zero new successful commands since, is not injected again
and the step closes as `blocked`. New work re-enables the reminder.

---

## Command reference

The syntax authority is `src/kernel/parser.ts` (`COMMAND_NAMES`); closed-loop semantics are in
[docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md).

| Command | Purpose | Result |
| --- | --- | --- |
| `tf-write` | write a file (body = content) | success is ledger-only; failures inject `[tf-stream:error]` |
| `tf-read` | read a file (`offset`/`limit`; projection attrs) | first/changed reads inject fully; projections inject only the declared shape |
| `tf-edit` | exact replacement (`OLD`/`NEW`) | ledger-only; match failures are structured errors |
| `tf-append` | append (optional `anchor`) | ledger-only |
| `tf-grep` | content search, matching lines only | injects on first/change; handle-ized when large |
| `tf-glob` | file-name search, paths only | same as grep |
| `tf-bash` | run a command (Windows → `streambash`, a self-contained POSIX shell; POSIX → `bash`) | output is reflowed fully (deduped to one line when unchanged) |
| `tf-peek` | fetch by handle (line range / symbol / `offset` / `query`) | injected on demand; candidates on miss |
| `tf-history` | search archived/retired context (BM25F; `queries` keywords, or `handle` + `from_line/to_line` for `[L#]` ranges) | hits injected as `[tf-history hits=N]`; zero-model, deterministic |
| `tf-plan` | declare/revise plan and acceptance items | driver-side state; requests get diffs only |
| `tf-final` | finish (`summary` carries the answer) | premature if acceptance items are unverified |
| `tf-code` | programmatic tool calls (off on the standard channel; main entry for `modeC`) | full value within quota; skeleton + handle beyond |
| `tf-ask` | blocking question | answer injected fully |
| `tf-skill` | load a skill | skill text injected fully |
| `tf-call` | generic host-tool call (`name`, JSON body) | family-specific (read inject, write receipt) |
| `tf-changes` | change receipt catalog | injected fully |
| `tf-diff` | snapshot diff of one receipt | injected fully |
| `tf-revert` | guarded rollback (`change` + `expected`) | restores before-content; conflicts are structured |
| `tf-batch` | declarative batch (N read ops → one call) | projected per-op block |
| `tf-verify` | content-addressed check (`path` vs `sha`, needs `contentIdentity`) | one match/mismatch line |
| `tf-mv` | move/rename | ledger-only |
| `tf-rm` | delete file/directory | ledger-only |
| `tf-mkdir` | create directory | ledger-only |
| `tf-stat` | path facts | full JSON |
| `tf-yield` | yield the turn without finishing | reported as blocked, never completed |

Shared attributes: `id` (auto-numbered), `depends_on` (cycles fail loudly), `accepts` (acceptance
link). Two protocol rules: **do not read a file you just wrote** and **do not use `tf-bash` for
searching**. Successful `tf-write` / `tf-edit` / `tf-append` register rollback-able change receipts.

Protocol tiers `full` / `lean` / `minimal` can be switched in the assembly config or CLI; preview
and per-section stats:

```bash
dsh-stream-agent protocol --stats-only
dsh-stream-agent protocol --level minimal --no-plan
```

---

## Control surface

Three entry points share one `<stateDir>/control.json` (atomic writes; a corrupt file warns and
falls back to defaults without blocking load):

- **Terminal bar**: `dsh-stream-agent bar` — three-mode switch, `u` limits,
  `f`/`v`/`x` toggles, `l` language, `?` guide, `r` reset, `q` quit.
- **CLI**: `mode a|b|c` / `channel` / `tier` / `fold` / `final` / `raw` / `lang` / `limits` /
  `intents` / `protocol` / `status --json` / `help`.
- **Desktop page**: three mode cards; parameters and switches collapsed by default with hints
  behind click-to-open "Details" links; limits editor includes compaction high/low watermarks,
  plus runtime status, host preset roster (read-only) and language switch.

**Explicit assembly config always wins over panel choices.**

**Windows shell.** This plugin ships `streambash`, a self-contained POSIX shell (see
[docs/streambash.md](./docs/streambash.md)). It needs no Git for Windows, MSYS or Node: the shell
parses/expands/executes in-process, ships `ls`/`cat`/`grep`/`find`/`sed`/… as builtins, and only
delegates syntax it does not implement to Git Bash when one happens to be installed. When it is
registered, `tf-bash` routes to it by default and the stream preset disables `tool-pwsh`, so the
model never writes PowerShell syntax.
`shellTool: 'bash' | 'pwsh' | 'streambash' | 'cmd'` forces a choice; an explicit `toolMapping` is
untouched.

**Security.** Sensitive files (`.env` / `*.pem` / `*.key`, etc.) are denied by default with a
structured failure; model-visible outputs are redacted before registration (secret assignments →
`[REDACTED]`). Mutating commands log intent before writing (fsync); resuming after a hard kill with
intent-but-no-receipt yields a `blocked` turn that `intents --ack` closes. `tf-code` shell bindings
are fail-closed by default and must be explicitly allowed; even then command tokens pass the secret
path check.

---

## Design boundary: intelligence-neutral

The plugin does not alter weights or sampling parameters, does not set a thinking budget
(`maxTokens` / `thinkingBudget` default to `0`, delegated to the provider), and does not inject
"think less / skip reasoning" instructions. It never reads, rewrites or replays the reasoning
channel — `reasoning-delta` is display-only, and commands appearing in reasoning are not executed.
What it changes is context representation and command dispatch: trimmed or handle-ized tool
results stay retrievable via `tf-peek` / `tf-read`, compaction only touches old message history,
and delivery reminders are one-shot factual notices that can be ignored and never block commands.

The full checklist (reviewable code boundaries and opt-in-only settings) is in
[docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md).

---

## Known limits

| Area | Fact |
| --- | --- |
| Execution | In code-channel `preset` mode the plugin does not execute code; the code channel has no acceptance gate; one-shot escalation is optional and off by default; sandboxing covers file effects only (`partial` on Windows) |
| Transport | `max_tokens` / `stream_options` / `thinking` pass through the host `llm.stream`; the host writes recognized fields to the HTTP body and ignores the rest. The plugin never talks HTTP directly |
| Watermarks | Feedback mode depends on provider `usage`; without it (and with `streamUsage=0`) only the safety net compacts. Set `streamUsage=1` and keep `maxInputTokens > 0` |
| Semantics | `tf-plan` acceptance items live in memory (re-declare on resume); protocol tiers freeze at construction (new session to change); no diff stats (use `tf-bash git diff --stat`) |
| Delivery | Mode A reminds once about missing named artifacts and can use one task-level recovery after a reasoning-only stop. Missing artifacts can result in a blocked turn. |
| Display | Live frames carry reasoning only; prose appears once the step is persisted |

Convergence, recovery and long-session semantics:
[docs/limitations.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limitations.md).

---

## Documentation

| Doc | Contents |
| --- | --- |
| [PROTOCOL-v1.md](./PROTOCOL-v1.md) | Protocol spec (commands / attributes / optional sections) |
| [docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md) | Syntax and closed-loop semantics |
| [docs/limits.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limits.md) | Full limit table, sources, watermarks, convergence |
| [docs/architecture.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/architecture.md) | Layers and assembly (zero-IO kernel / sidecar order) |
| [docs/channel-matrix.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/channel-matrix.md) | Channel × tier capability matrix |
| [docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md) | Design boundary: why the plugin does not change model intelligence |
| [docs/limitations.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limitations.md) | Long-form limitations |
| [docs/testing-playbook.md](./docs/testing-playbook.md) | Test playbook and handoff guide (local tests / bench / accounting / red lines / SOP) |
| [profiles/stream/README.md](./profiles/stream/README.md) | Dedicated profile install / uninstall / rollback |
| [CONTRIBUTING.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/CONTRIBUTING.md) | Contribution rules |

## License

Apache-2.0. Third-party attribution and derivation notices are in [NOTICE](./NOTICE).

## Acknowledgements

Derived from [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow) (MIT, Copyright (c) 2026
Mu Xueqingze): the `tf-*` command-family semantics, parser, compaction/retrieval strategy and the
single-stream “monotonic prefix + dispatch-on-close” skeleton are ported from thinkflow (Python →
TypeScript semantic rewrite; module-by-module list in
[docs/porting-matrix.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/porting-matrix.md)).
The thinkflow factory preset is the direct source of this plugin's default numeric and wire-transport
surface; dual-channel support, the control surface, feedback-driven watermarks and the added context
governance are original to this plugin. Full attribution is in [NOTICE](./NOTICE).

The 110 evaluation tasks come from **larrye135's dsh-bench**; thanks for collecting and publishing
them. Every pass-rate and cost figure in this README was measured on that task set.
