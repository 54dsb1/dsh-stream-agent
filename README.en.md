# dsh-stream-agent

![ci](https://github.com/54dsb1/dsh-stream-agent/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/54dsb1/dsh-stream-agent)

[简体中文](./README.md) · English

**A single-stream heart for DeepSeek Harness.** The plugin changes when the model sees what and
when it is interrupted: one request can carry every command, commands are dispatched as soon as
they close, independent commands run in parallel, tool results return handles by default, and the
context is append-only until a planned rebase — compaction, segment switches and channel switches
explicitly reset the cache and are ledgered.

| Item | Value |
| --- | --- |
| Version | `0.6.2` (protocol spec v1.6.0, see [PROTOCOL-v1.md](./PROTOCOL-v1.md)) |
| npm | [`@hugesb/dsh-stream-agent`](https://www.npmjs.com/package/@hugesb/dsh-stream-agent) |
| Host | DeepSeek Harness ≥ `0.2.2-rc.1` (type anchor / runtime tested on rc.3) |
| Runtime | Node ≥ 22.18 (native type stripping, zero npm dependencies) |
| Tests | 1,101 cases / 1,100 passed / 0 failed / 1 intentional skip (zero API) |
| Build | `dist/` 52 files (committed; patches reference `../dist/`) |
| License | Apache-2.0 (third-party notices in [NOTICE](./NOTICE)) |

## Design highlights

1. **Model-side feedback decides compaction watermarks.** The static `highWater` does not
   trigger compaction. The driver learns the high watermark from every response's `usage`
   (actual prompt tokens), learns the low watermark from the first request after a compaction,
   and compacts immediately when the provider explicitly reports a context overflow (backing
   the high watermark off below the overflow point). Without `usage` feedback, only a 95%
   safety net compacts. **Prerequisite: `maxInputTokens > 0`** — it is the denominator of the
   fill ratio; when unset (the default) the driver performs no budget compaction and watermarks
   are observation-only. Explicit `highWater`/`lowWater` without `mode` uses `fixed` semantics.
2. **Built-in hash prediction is off by default.** The recurring cost of `contentIdentity`
   (`expect_sha` / `tf-verify` / content-state blocks at compaction boundaries) exceeds its
   benefit in common usage; see [docs/cost-benefit-hash-prediction.md](./docs/cost-benefit-hash-prediction.md).
   Enable it explicitly for long sessions that repeatedly confirm the same files are unchanged.
   The span-ledger dedup (hash-based, no extra injection) is unaffected and stays on.
3. **The control panel makes defaults explicit.** All 30 limits keys show
   "user value · default · effective" in the desktop page and `dsh-stream-agent limits`;
   the input placeholder is the default value. The runtime section shows the compaction
   watermarks (mode / high / low / samples / overflows / pending).

The full feature table and the audit of which features are token/tool-call negative-gain in
common usage: [docs/features-and-cost-audit.md](./docs/features-and-cost-audit.md).

---

## Quick start

**Recommended: install into the dedicated profile** (the plugin only allows `stream` /
`stream-headless`; installing into `web` / `desktop` is rejected by the preflight, and bypassing
it fails with a named `E_DOUBLE_LOOP` — no silent coexistence):

```bash
# 1) copy the template into the host profiles directory
cp -r profiles/stream ~/.dsh/profiles/stream
# 2) template `link:` deps point at the pre-copy location — rewrite to absolute `file:` and install
cd ~/.dsh/profiles/stream
npm pkg set "dependencies.@hugesb/dsh-stream-agent=file:<absolute repo path>"
npm pkg set "dependencies.@hugesb/dsh-stream-agent-preset-stream=file:<absolute repo path>/preset/stream"
npm install
# 3) back in the repo, run the read-only preflight
cd <absolute repo path>
node scripts/install-check.mjs --profile ~/.dsh/profiles/stream --dry-run
# 4) self-proof: stderr shows TAKEOVER-ACTIVE … profile=stream
dsh --profile stream
# 5) uninstall: the bundle layer disappears, host loop restored atomically
dsh plugin remove @hugesb/dsh-stream-agent --profile stream
```

> npm install: `dsh plugin add @hugesb/dsh-stream-agent --profile stream` (the target profile must
> already exist). `@hugesb/dsh-stream-agent-preset-stream` is still a private in-repo subpackage
> and is not published separately — wire it with the `file:` path above for the `stream` template;
> the headless variant does not use the preset.

Use `profiles/stream-headless` for the headless entry (no preset bundle). Optional install cycle:
`node scripts/install-cycle.mjs --dsh dsh --profile stream --rounds 10`.

**Zero-install trial** (`--patch` overlays temporarily; no profile changes, gone when the command
ends; verifies takeover + protocol + single-stream execution only):

```bash
export DEEPSEEK_API_KEY=sk-...            # the only required credential
cd <package root>
dsh --profile headless --patch ./patches/takeover.yml headless "create hello.txt here, write hello, read it back"
dsh-stream-agent bar                      # tune limits first: press u to edit
```

**Benchmarks** (four arms = L0 native / L1 PTC-only / L2 this plugin·A / L3 this plugin·B;
missing credentials → `exit 3`, no verdict):

```bash
node eval/tools/four-arm-real.mjs --plan                    # dry-run: print commands, zero requests
DEEPSEEK_API_KEY=... node eval/tools/four-arm-real.mjs --stamp 2026-12-05
```

---

## How it works

Two orthogonal axes: the **execution channel** decides how commands run; the **context tier**
only supplies reference numbers.

| | Standard channel `standard` (A) | PTC-compat channel `code` (B) |
| --- | --- | --- |
| Model entry | `tf-*` commands (XML tags) | a single `run_code` program (or restricted `tf-code`) |
| Executor | plugin driver: parse → dispatch → map host tools | `preset` source: host PTC; `bridge` source: plugin narrow bridge |
| Protocol | 8 base sections (full = 4,632 chars measured) | `preset` 0 chars; `bridge` 222 + 117 chars |
| Acceptance gate | yes (`tf-plan` + `accepts` receipts + premature-final interception) | none (normal stream termination = done) |
| Best for | daily read/write/edit/search, verifiable tasks | multi-step data processing, batch jobs, writing programs |

**B-mode source detection is explicit**: `codeChannelSource: 'preset' | 'bridge'` pins it;
`'auto'` probes the host PTC preset surface first, then `ctx.ptcRuntime`. Detection is lazy and
live (re-evaluated on session creation/channel switch); if neither source exists the plugin
**refuses to enter B and falls back to A** (no silent downgrade). The `bridge` source supports
one-shot `sandbox_permissions` escalation (paired with `justification`, host-approved per run).

**Context governance** (shared by both channels): observation handles (large results return a
handle + summary; `tf-peek` retrieves details), span-ledger dedup, line-anchor index,
deterministic compaction, effect elision, planned rebase, byte-exact prefix assertions.

**Compaction watermarks**:

| Mode | Trigger | High watermark | Low watermark |
| --- | --- | --- | --- |
| `feedback` (default) | model-side feedback: `usage` actual fill ≥ learned high, or provider reports context overflow | observed fill + 10 points (cap 95%); backs off below the overflow point | actual fill of the first request after compaction |
| `fixed` (explicit keys) | estimated input ≥ `highWater × maxInputTokens` | user value | user value |

Without `usage` feedback (e.g. `streamUsage=0`), feedback mode compacts only at the 95% safety
net to avoid a hard overflow. All watermark decisions require `maxInputTokens > 0` (the fill
ratio denominator); when unset, no budget compaction happens. Compaction still drops only the
minimum old blocks needed to reach
the low watermark, folds them into a deterministic summary, turns originals into handles, and
records a planned rebase. If the projected result would not shrink (summary + rebase cost ≥
dropped blocks), compaction is skipped and `compaction-no-progress` is ledgered.

**Wire transport** (thinkflow-aligned defaults, always editable):

| Setting | limits key | Default | Behaviour |
| --- | --- | --- | --- |
| Output budget | `maxTokens` | `0` | `>0` sends `max_tokens`; `0` delegates to the provider |
| Thinking budget | `thinkingBudget` | `0` | `>0` sends `thinking.budget_tokens` (effective ≥1024) |
| Thinking mode | `thinkingMode` (assembly) | `disabled` | `enabled`/provider type sends `thinking`; effort defaults to `high` |
| Stream usage | `streamUsage` | `0` | `1` sends `stream_options: {include_usage: true}`; also the feedback source |
| Setup retries | `maxRetries` / `retryBackoffMs` | `2` / `1000` | retries connection setup only (not mid-stream failures) |

Native tools declared in the surface → the request carries `tools` + `tool_choice: 'auto'`;
otherwise neither is sent. Transport values are assembled per request from the effective limits,
so panel / `limits --set` / assembly config changes apply on the next request.

**Reasoning replay** (`reasoningStrategy`): `provider-required` (default) keeps the assistant
source as the host provided it; `drop-stale` keeps the source shell but strips `replayState`
(no reasoning/replay state is ever sent back; stateless per request).

**Thinking-channel boundary**: `reasoning-delta` is display-only and never parsed/executed. If
`<tf-` appears in reasoning, the plugin records a recoverable
`protocol-error:reasoning-channel` and injects one correction into the next request.

**Security**: default secret protection refuses 14 classes of sensitive files (`.env` / `*.pem` /
`*.key` …) with structured `[secret]` failures; `config.json` is no longer refused by default since
0.6.2 (it is a common input for multi-step tasks; credentials remain covered by `.env*` /
`config.local.json` / `credentials.json` / `secrets.*` and content-level redaction); model-visible output is redacted before it is
recorded. Mutating commands write an intent (fsync) before touching the workspace; resume with
"intent but no receipt" marks the turn `blocked` until `intents --ack`. `tf-code`
shell bindings are fail-closed (`codeLoop.allowShell: true` required); write bindings likewise
require `codeLoop.allowWrite: true`.

---

## Configuration

**Default numeric face = thinkflow-aligned layer**: `keepRecent=30` / `maxSummaryChars=16000` /
`maxReadChars=200000` / `maxReentries=8` plus the five transport keys above. **No round cap is
ever preset** (`maxSteps` unset = unlimited; `0` = explicitly unlimited); explicit user keys
override the default layer item by item.

### Three behaviour switches

`contextFold` (default on) / `finalCheck` (default on; inert in the PTC-compat channel) /
`contextRaw` (default off; when on, compaction/elision/dedup/truncation are all off, budget
limits still apply). Entry points: terminal keys `f` / `v` / `x`,
`dsh-stream-agent fold|final|raw on|off|toggle`, assembly config, desktop page.

**Delivery file gate**: `requireDeliveryFileMutation: true` (default `false`) counts read-only
progress separately; only a successful `tf-write` / `tf-edit` / `tf-append` / `tf-revert` or a
write-family `tf-call` satisfies delivery.

**Write-then-continue and artifact-first**: with `finalCheck: false`, when a stream ends with
successful writes and the turn is not delivered yet (no final, named artifacts not on disk), the
driver injects one `[tf-stream:receipt]` and continues once per turn — "wrote the file and said
what I will do next" also counts as undelivered. `writeReceiptReentry: false` opts out. The system
prompt for this mode also requires writing to the requested artifact path — prose cannot replace it.

**Windows shell**: with `shellTool: auto` (default), `tf-bash` routes to the host's `bash` only
when its tool definition is clearly a POSIX implementation (Git Bash etc.); otherwise it uses
`pwsh` — the host may map the name `bash` to a pwsh executor. The real dialect is detected from
tool output and dialect errors are corrected on the **first occurrence in each turn**; the
`finalCheck: false` no-final prompt also states the PowerShell equivalents (including writing
complex Python to a `.py` file first). `shellTool: 'bash' | 'pwsh'` forces either. An explicit
`toolMapping` disables this rewrite.

**Artifact reminder**: when the task names output files with an output intent but those paths were
not produced this turn (write-path basename match plus on-disk mtime, so script-generated outputs
count), one `[tf-stream:delivery-check]` is injected before completion and the turn continues
(once per task; pure Q&A tasks are not affected).

**Reasoning-only guard**: a step with no commands, no prose and no delivery but reasoning content
gets one `[tf-stream:continue]` and continues (once per turn) — ending a stream while planning is
no longer treated as completed.

**Structured task state** (`taskState: 'auto' | true | false`, auto = on with `finalCheck:false`):
every continuation request carries `[tf-stream:task-state]` — user hard constraints, open
acceptance items, file versions (path + sha + handle), change receipts (path/op/diffstat/receipt
id) and unresolved failure evidence. Detailed completed-step history stays in the result store and
is retrieved by handle; file versions plus the existing PE-3 stale guard invalidate old snippets.

**Tool-result projection** (`resultProjection`, auto = on with `finalCheck:false`): bash/code test
failures project failed assertions and key stack frames, grep/glob project matching lines, and the
full text remains available by handle. Projection is chosen only when `(S−P)×reuse > P+S+requestCost`
(an extra retrieval that triggers a model request includes that request's input/output); otherwise
the existing cap applies. Overridable per field: `thresholdChars` / `maxLines` / `expectedReuse` /
`requestCostChars`.

### Experimental switches (default off, opt-in)

| Switch | Purpose | Default |
| --- | --- | --- |
| `contentIdentity` | `expect_sha` / `tf-verify` / content-state blocks (hash prediction) | **off** (cost audit) |
| `speculativePrefetch` | prefetch import targets after batch reads | off |
| `resultLifecycle` | cool down old result blocks to cleared placeholders | off |
| `toolIndexing` | expand only used schemas for large tool surfaces | off |
| `branchPrewrite` | `tf-on` branch prewrite (form B) | off |
| `codeLoop` | restricted in-program tool loop for `tf-code` | off |
| `propheticFinal` | run-predicate verification (`run(...)`) | off |
| `verifyScript` | run a workspace verification script before delivery | off |
| `mergeBatchFeedback` | merge same-family successful batch blocks | off |
| `noteLog` | incidental notes / durable note blocks | `auto` (after first compaction) |

### User limits (30 keys)

```bash
dsh-stream-agent limits                                   # all 30 keys + default + effective
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --replace codeMaxWallMs=120000    # replace the whole set
dsh-stream-agent limits --reset
STREAM_AGENT_LIMITS="maxTokens=8192;keepRecent=50" dsh ...   # one-shot, not persisted
```

Groups (full table in [docs/limits.md](docs/limits.md)):

| Group | Keys (unset behaviour) |
| --- | --- |
| Budget | `maxSteps` / `maxInputTokens` (compaction trigger) / `observeBudgetTokens` (observe only) |
| Retrieval | `peekBudgetChars` / `peekAnchorEvery` (default 200) / `maxReadChars` / `readFeedbackLimit` / `readFeedbackBudgetPerRequest` / `codeValueInjectLimit` / `nativeResultLimit` / `toolResultChars` (default 8192) |
| Compaction | `keepRecent` / `maxSummaryChars` / `segmentMaxChars` (unset = no segment drop) / `effectElisionKeepRecent` |
| Rebase/re-entry | `maxRebasesPerTurn` / `maxRebasesPerSession` (`0` = forbidden) / `maxReentries` / `stallReentries` / `closeOutRequests` |
| Execution | `maxParallelToolCalls` (default 3, scheduling constant) / `maxParallelBindings` |
| Transport | `maxTokens` / `thinkingBudget` / `streamUsage` (0=off, 1=on) / `maxRetries` / `retryBackoffMs` |
| Code | `codeMaxSubcalls` / `codeMaxOutputBytes` / `codeMaxWallMs` |

Three sources (low → high): `control.json` < `STREAM_AGENT_LIMITS` < assembly `config.limits`;
then `limitsByChannel` / `limitsByTier` and runtime `setLimits()`.
**Changing limits does not wipe the channel; changing the channel does not wipe limits.**

"No cap" does not mean infinite looping: convergence uses information-surface criteria (the same
rejection reason with zero new productive commands stops re-injection; each wall reason is closed
out once). "Unlimited" gives you the count; the plugin keeps "never say the same sentence twice".

---

## Commands: 24 commands

The syntax authority is `src/kernel/parser.ts` (`COMMAND_NAMES`); semantics in
[docs/protocol.md](docs/protocol.md).

| Command | Purpose | Result |
| --- | --- | --- |
| `tf-write` | write a file (body = raw content) | success ledger only; failure injects `[tf-stream:error]` |
| `tf-read` | read a file (`offset`/`limit`; projections `select`/`head`/`count`) | full injection first/on change; projected shape only when attributes are present |
| `tf-edit` | exact replacement (`OLD`/`NEW`) | success ledger only; mismatch is a structured error, never fuzzy |
| `tf-append` | append only (optional `anchor`) | success ledger only |
| `tf-grep` | content search, matching lines only (with line numbers) | full first/on change; oversized → handle |
| `tf-glob` | filename search, paths only | same |
| `tf-bash` | run a command (Windows → `pwsh`) | success ledger only; use `tf-peek` for output |
| `tf-peek` | retrieve by handle (lines / symbol / `offset` / `query`; projections) | on demand; top-3 candidates on miss |
| `tf-plan` | declare/revise plan and acceptance items (`- [id] text`) | state lives in the driver; requests carry diffs only |
| `tf-final` | close out (`summary` carries the answer) | premature when acceptance items are open; stream-tail prose can deliver in the same turn |
| `tf-code` | programmatic tool calls (off by default in A; main entry in B) | values up to caps; oversized → skeleton + handle |
| `tf-ask` | blocking question (`q` required) | full answer injected |
| `tf-skill` | load a skill (`name` = skill name) | skill text injected |
| `tf-call` | generic host tool call (`name` + JSON body) | read-family injects, write-family receipts |
| `tf-changes` | change receipt catalog (optional `path` filter) | full result (id/status/revertible/expected hash) |
| `tf-diff` | snapshot diff for a receipt (`change` = id) | full result |
| `tf-revert` | guarded rollback (`change` + `expected`) | restores before-content; undo receipt; structured conflict |
| `tf-batch` | declarative batch (`{"ops":[...],"head":N}`; N reads → 1 call) | per-op projections in one observation block; oversized → pointer |
| `tf-verify` | content-addressed check (`path` sha256-16 vs `sha`; requires `contentIdentity.enabled: true`) | one match/mismatch line, no body |
| `tf-mv` | move/rename (`from`/`to`; `overwrite="true"` to replace) | success ledger only; existing target is a structured error |
| `tf-rm` | remove a file (`path`; `recursive="true"` for dirs, `force="true"` if absent) | success ledger only |
| `tf-mkdir` | create a directory (`path`; recursive by default, `recursive="false"` for one level) | success ledger only |
| `tf-stat` | path facts (`path`) | full JSON (exists/type/size/mtimeMs) |
| `tf-yield` | yield the turn (`summary`/`reason`): turn ends but the task is not complete | reported as blocked/yielded, never completed; next turn continues |

Common attributes: `id`, `depends_on` (cycles fail by name), `accepts`.
Two protocol rules: **do not read files you just wrote**, **do not use `tf-bash` for search**.
Successful `tf-write` / `tf-edit` / `tf-append` automatically register revertible change receipts.

**Protocol injection cost** (measured source chars): `full` 4,632 → `lean` 3,508 →
`minimal` 1,748 → `minimal` without the plan section 1,463. Preview with
`dsh-stream-agent protocol --stats-only`.

---

## Control plane

Three entry points share one `<stateDir>/control.json` (atomic writes; a corrupt file warns and
falls back to defaults, never blocks loading):

- **Terminal bar**: `dsh-stream-agent bar` — `1-5` channel/tier, `c`/`t` quick switch,
  `u` edit limits, `f`/`v`/`x` switches, `l` language, `?` guide, `r` reset, `q` quit.
- **CLI**: `channel` / `tier` / `fold` / `final` / `raw` / `lang` / `limits` / `intents` /
  `protocol` / `status --json` / `help`.
- **Desktop control page**: takeover status, channel/source, effective params, channel/tier cards,
  **a 30-key editor showing user/default/effective values (placeholder = default, transport group
  included)**, switches (PTC-compat acceptance gate greyed out), **compaction watermarks
  (mode/high/low/samples/overflows/pending)**, read-only host preset roster, zh/en toggle.
  Writes go through the runtime back to the loop; concurrent windows get a 409 conflict prompt;
  assembly-locked controls are disabled; degraded to read-only when not taken over.

**Explicit assembly config always beats panel choices.**

---

## Quality gate

```bash
npm test          # zero API; node --test with native TS stripping
npm run build     # dist/ 50 files + full smoke imports
npm run check     # 7 assembly/doc consistency checks
npm run gate -- --offline   # offline release gate (G1–G3)
npm run release:dry         # release dry-run
```

The build is **pure type stripping** (no type-check): undeclared variables only fail at runtime.
Re-run `npm run build` after editing `src/` (`dist/` is committed and referenced by patches; CI
asserts src ↔ dist sync).

**Release flow**: `node scripts/release.mjs` is the single publisher — build → tests → consistency
check → write version (syncs `src/version.ts` and both READMEs) → commit → tag → release gate →
`npm publish --access public` (prereleases use the `alpha` dist-tag) → push. Pushing a `v*` tag
triggers `.github/workflows/release.yml`, which re-runs the offline checks and creates the GitHub
Release (it does **not** publish to npm again, avoiding double publishes). Dry-run:
`npm run release:dry`. Real-machine gates G5/G6 must still be backfilled in
`eval/GATE-<version>.md` before publishing; `--stamp <batch>` forwards the evaluation batch to the gate.

---

## Evaluation

Full 110-task run on `dsh-bench-v1-public` (DSH 0.2.2-rc.1 headless · `deepseek-v4.1-flash` ·
reasoning=high · standard channel · `finalCheck=false` · 4-way concurrency · 60s idle watchdog):

| Metric | Result |
|---|---:|
| Accuracy | **93/110 (84.5%)** |
| Coding / long-horizon / office / knowledge | 29/38 · 28/33 · 23/25 · 13/14 |
| Cost per task (DeepSeek peak list price, notional) | **¥0.227** |

Against the DSH standard mode (84.1%): **on par and slightly above**. Costs are notional
token-based estimates (subscription route, not billed per token); per-task data and failure
attribution follow the evaluation batch. Tasks whose prompt/hidden tests are contradictory
or whose gold labels are wrong are outside what the plugin can fix.

---

## Known boundaries

| Area | Fact |
| --- | --- |
| Evidence | Four-arm benchmark / R3 dual-arm / real-machine five scenarios are not backfilled here; no "saves X%" claims |
| Execution | In B `preset` source the plugin does not execute code; B has no acceptance gate; one-shot escalation appears only in optional v14 (off by default); sandbox covers file effects only, Windows tier is `partial` |
| Transport | `max_tokens` / `stream_options` / `thinking` pass through host `llm.stream`; the plugin assembles the request, it does not talk HTTP |
| Watermarks | feedback mode depends on model-side `usage`; if the adapter does not report usage and `streamUsage=0`, only the 95% safety net applies. Set `streamUsage=1` for full feedback; `maxInputTokens > 0` is also required (unset = no budget compaction) |
| Semantics | `tf-plan` acceptance items are in-memory (declare again after resume); protocol level is frozen at construction (new session to change); no `tf-python` / diff stats (use `tf-bash python3` / `git diff --stat`) |
| Wording | Two stable prefix sentences differ from actual behaviour (self-read receipt vs full re-injection; `tf-final` required vs same-turn delivery) — changing them breaks prefix assertions and golden samples, so it is deferred to a protocol version bump |
| Display | Live frames carry reasoning only; prose appears once the step is persisted |

See [docs/limitations.md](docs/limitations.md) for convergence, recovery and long-session notes.

---

## Docs

| Doc | Content |
| --- | --- |
| [PROTOCOL-v1.md](PROTOCOL-v1.md) | protocol spec |
| [docs/protocol.md](docs/protocol.md) | syntax and closed-loop semantics |
| [docs/limits.md](docs/limits.md) | 30-key table, sources, compaction watermarks, convergence |
| [docs/features-and-cost-audit.md](docs/features-and-cost-audit.md) | **feature table + token/tool-call negative-gain audit** |
| [docs/cost-benefit-hash-prediction.md](docs/cost-benefit-hash-prediction.md) | **why hash prediction is off by default** |
| [docs/channel-matrix.md](docs/channel-matrix.md) | channel × tier matrix |
| [docs/porting-matrix.md](docs/porting-matrix.md) | thinkflow porting matrix |
| [docs/architecture.md](docs/architecture.md) | layering and assembly |
| [docs/limitations.md](docs/limitations.md) | long list of limitations |
| [profiles/stream/README.md](profiles/stream/README.md) | install / uninstall / rollback |
| [CONTRIBUTING.md](CONTRIBUTING.md) | contribution rules |

## License

Apache-2.0. Third-party attribution and derivation notices are in [NOTICE](./NOTICE).

## Participation boundaries per mode

**Standard channel (A, `standard`)**: assembles every request (protocol, tool surface, block
order, byte-exact prefix assertion); parses/dispatches commands and maps host tools; context
governance (dedup, index, compaction, effect elision, peek, planned rebase); acceptance
(`tf-plan` + `accepts` + premature-final interception); wire transport fields; reasoning replay
policy; fallback delivery and ledgers; per-request metrics plus model-feedback watermarks.

**PTC-compat channel (B, preset source)**: the model entry is the host `run_code`; the plugin
yields execution and keeps assembly (0 protocol chars, sandbox fully host-owned, no acceptance
gate). It still drives the single stream and message assembly, context governance, wire fields,
reasoning policy, fallback delivery/ledgers, and per-request metrics. The plugin never parses,
executes or touches the code itself.

**PTC-compat channel (bridge source)**: narrow bridge for hosts exposing only `ctx.ptcRuntime`;
protocol 222 + 117 chars; executes restricted `tf-code` under `codeMaxSubcalls` /
`codeMaxOutputBytes` / `codeMaxWallMs`; supports one-shot `sandbox_permissions` escalation.

**Control plane (shared, not conversation content)**: terminal bar / CLI / desktop page only
read and write control state — channel, tier (reference only), language, 30 limits keys, three
behaviour switches, compaction watermarks (read-only display) — persisted through `control.json`
and merged with assembly config / env / file. The plugin never injects control-plane text into
the conversation.

## Acknowledgements

Derived from [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow) (MIT, Copyright (c) 2026
沐雪清泽): the `tf-*` command family, parser, compaction/retrieval strategies and the single-stream
"monotonic prefix + dispatch on closure" skeleton are ported from thinkflow (Python → TypeScript
semantic rewrite; module-by-module list in [docs/porting-matrix.md](docs/porting-matrix.md)).

The thinkflow factory preset is the direct source of this plugin's default numeric and wire
transport faces (`keepRecent=30`, `maxSummaryChars=16000`, `maxReadChars=200000`,
`maxReentries=8`, plus `max_tokens` / `thinking.budget_tokens` /
`stream_options.include_usage` / setup retries). Dual channels, the control plane, model-feedback
watermarks and the context-governance extensions are this plugin's own work.
