# DSH Stream Agent

[中文](./README.md) · [Quick start](#quick-start) · [Control panel](#control-bar) · [Context settings](./docs/limits.md) · [StreamBash](./docs/streambash.md) · [Changelog](./CHANGELOG.md)

Run tools as the model streams its response in DeepSeek Harness. The agent sends observations back on the next request, keeps handles for large results and archives older turns for retrieval. The model can finish with a plain answer. Task lists and `tf-final` are optional.

| Component | Requirement |
| --- | --- |
| Version | `0.8.7` |
| DeepSeek Harness | `>=0.2.2-rc.1` |
| Node.js | `>=22.18` |

![Stream Agent control panel showing context usage, compression thresholds and modes](./docs/control-page.en.png)

*Preview with simulated session data.*

## Quick start

Reopen the original session after upgrading to 0.8.7. The plugin checks for stale registrations left by earlier upgrades so DSH can restore the saved history. If the tool context is still inactive, restart DSH once. Keep the existing session history.

Configure a model and credentials in DSH. Use a dedicated `stream` profile. If it already exists, run the commands below. For a new profile, see the [web template](./profiles/stream/README.md) or [headless template](./profiles/stream-headless/).

```sh
dsh plugin add @hugesb/dsh-stream-agent --profile stream
dsh --profile stream
```

This installs the published npm release. Look for `TAKEOVER-ACTIVE` in the startup log. Try asking the model to list the immediate subdirectories in alphabetical order, then inspect the request in the control panel.

**Try a local build** from a built checkout or an extracted `.tgz`. In the package directory containing `dist/`, run the following command with a configured `headless` profile. The patch applies to this invocation only. The profile determines which tools are available.

```sh
dsh --profile headless --patch ./patches/takeover.yml headless "List the immediate subdirectories in alphabetical order"
```

<a id="control-bar"></a>

**Upgrading from 0.8.3 or earlier**  If the market keeps waiting for an idle agent, save your work and close sessions still using the old plugin before retrying. In 0.8.4 the market can claim idle agents for maintenance. New prompts wait in the queue until maintenance ends.

## Control panel

Open **Stream Agent** in the DSH sidebar. Compare current usage with the orange trigger line and the compression target. The overview also shows time to first token, generation speed, request count and cache hit rate. The meter shows a local estimate until the current request reports input usage, including cache reads and writes. After the last session closes, it labels the last recorded reading.

On desktop clients with a session event feed, the **Reasoning** preview above the input stays visible while tools run. Expand it to review prior blocks in loaded turns. The panel stays open across tool calls and reads only blocks already saved in that session.

| Mode | When to use it | Behavior |
| --- | --- | --- |
| A · Minimal | Everyday tasks, search and small edits | Short tool guide. DeepSeek V4 uses native functions by default |
| B · Review | Multi-file edits and revision checks | Full protocol, file version checks and more context after compression |
| C · PTC | Combining tool calls in code | Calls host tools through `run_code` and requires the PTC runtime |

Start a new session after switching modes. Mode A exposes `read_file`, `write_file`, `edit_file`, `shell`, `grep` and `peek`. A fresh DeepSeek V4 session uses A automatically when no mode, channel, tier or custom protocol has been selected. Saved settings are respected. When an archive is available and history is enabled, the model also gets `history`. Search with `query`, or read a `handle` with optional `from_line`, `to_line` and `from_col`.

In the runtime panel, check **Tool protocol** and **Protocol selection**. The values `functions` and `auto-v4` indicate automatic native routing for V4. In a legacy configuration, `mode: a` takes precedence over `tier: standard` in the same layer and selects `standard / light`. Remove `mode` to configure the axes independently. Set `functionTools: false` to use the text protocol.

In native mode, `<tf-*>` examples in explanations stay visible as text. For compatibility, the plugin accepts a reply consisting entirely of complete legacy commands when the model stops normally without a native call. In text mode, put examples in inline code or fenced blocks.

Native results are paired by call ID. The command appears once in the call. Use `peek` with a handle to retrieve omitted output. Windows StreamBash uses POSIX syntax. Prefer `python` for Python 3 there.

Transient rate limits and server errors share a single recovery attempt per turn, preserving function history. Gateway retries are staggered and can be cancelled. An explicit rejection of tool support can switch the current turn to text. Private reasoning state stays with the original provider and model.

Search settings, edit several fields and save together. Drafts survive tab switches. A conflict warning appears if another window changes the same field. Reset clears custom limits. Change locked settings at their source.

### Terminal controls

```sh
dsh-stream-agent bar
dsh-stream-agent status --json
dsh-stream-agent mode a
dsh-stream-agent limits --set compactionHighPercent=45,compactionLowPercent=18
dsh-stream-agent limits --reset
```

Run individual commands as needed. The last one clears all limit overrides. If the CLI is outside your PATH, run `node ./dist/entry/control-bar-cli.js status --json` from the package root. The standalone CLI reads `control.json`. Set `STREAM_AGENT_STATE_DIR` to choose its directory. Use the desktop panel for live session metrics.

## Long conversations

The native window stays at **1,000,000 tokens**. Compression normally starts around 450,000 tokens. The initial target is 200,000 in modes A and C and 225,000 in mode B. After eight consecutive inputs of at least 360,000 tokens, feedback mode can compact to 180,000 or less if the next request is also expected to reach 360,000. Recent messages and complete tool call groups can push the result above the target.

To compress earlier and retain feedback mode, set it explicitly in the plugin configuration. Entering percentages through the panel or CLI selects fixed thresholds when no mode is specified.

```yaml
compactionMode: feedback
compactionHighWater: 0.42
compactionLowWater: 0.18
```

Ask the model to search archived history by keyword or retrieve a specific range by handle. Raw context disables folding and deduplication and can increase the cost of long sessions. See [settings and precedence](./docs/limits.md).

## Startup and execution

Open **Details** to see agent startup, time to the first request and first model content, model streaming, and tool activity. Concurrent tool intervals count once. Tool activity may overlap the model stream.

Mode A records timing experiments and repeated observations. Local wall time can include process startup, imports and system load. Feedback uses observed results without launching benchmarks, skipping commands or limiting generation.

Run `node scripts/profile-run.mjs <path>` from the extracted package to inspect a `session.v4.jsonl.zstd` file, a single-turn `STREAM_LOOP_EVAL_DUMP` JSON file or a benchmark directory containing `attempts_*.jsonl`. This local reader emits metrics and experiment types without sending data to a model.

## Tool reference

Windows builds include StreamBash 2.3.0. It runs common `.sh` scripts and supports `set -euo pipefail`, `grep -C`, `find -printf`, `sed -i` and `xargs -0`. The background host and CLI share one shell implementation. Native features include arrays, integer declarations, directory stacks, common ERR and EXIT traps, extended globs, namerefs and process substitution in both directions. `tee >(command)` can stream binary data to multiple consumers. Keep Git Bash for interactive job control and unsupported GNU options. StreamBash follows the DSH session policy. Read-only sessions can run read commands. A working directory change grants no extra write access. Confined calls fail if the sandbox is unavailable. The standalone CLI runs with the caller’s permissions. See [shell behavior and permissions](./docs/streambash.md).

<details>
<summary>Show all 25 commands in the text protocol</summary>

Availability depends on the selected mode, enabled features and host permissions. See the [protocol reference](./PROTOCOL-v1.md).

| Command | Purpose |
| --- | --- |
| `tf-read` | Read file ranges with optional projections |
| `tf-grep` | Find matching lines |
| `tf-glob` | Find paths by pattern |
| `tf-stat` | Inspect path metadata |
| `tf-write` | Write a file |
| `tf-edit` | Replace exact text |
| `tf-append` | Append text with an optional anchor |
| `tf-mkdir` | Create directories |
| `tf-mv` | Move or rename paths |
| `tf-rm` | Remove files or directories |
| `tf-bash` | Run a shell command |
| `tf-code` | Call tools programmatically |
| `tf-call` | Invoke a host tool with JSON arguments |
| `tf-batch` | Group read-only operations |
| `tf-peek` | Retrieve part of a result by handle |
| `tf-history` | Search or read archived history |
| `tf-verify` | Compare a file hash with content identity enabled |
| `tf-changes` | List recorded changes |
| `tf-diff` | Compare snapshots for a change |
| `tf-revert` | Revert a change after checking the current revision |
| `tf-ask` | Ask the user and wait for a reply |
| `tf-skill` | Load skill instructions |
| `tf-plan` | Create or update an optional task list |
| `tf-final` | End explicitly with an optional answer |
| `tf-yield` | End the turn for compatibility with older clients |

</details>

## Troubleshooting and removal

- **Missing takeover marker.** Confirm the active profile loads the plugin. Use the temporary patch separately from an installed copy.
- **Different settings in the CLI and panel.** Check that both use the same `DSH_HOME` or `STREAM_AGENT_STATE_DIR` and look for explicit host overrides.
- **A settings conflict appears.** Another process saved a change. Refresh the panel and reapply the fields you still want to change.
- **Several processes use the same local directory.** Keep `.stream-agent.lock.sqlite` in place. The plugin uses it to coordinate writers on the same machine. Data stays in JSON and JSONL files. Leave `.dsh-tmp` and `.dsh-undo` files in place for recovery.
- **Remove the plugin** with `dsh plugin remove @hugesb/dsh-stream-agent --profile stream` and restart that profile.

## Development

Run these commands in the source checkout. Host integration tests need access to the local DSH modules.

```sh
npm run build
npm test
npm run check
node scripts/replay.mjs . --functions --long
```

Build output in `dist/` 152 files. Windows regression suite (0.8.7) · 1569 cases / 1569 passed. All 9 rollback switch checks passed. The unchanged StreamBash binaries previously matched Git Bash on all 432 differential cases. The long replay uses synthetic streams. Accuracy and cost require live runs.

The [maintenance guide](./docs/architecture.md) describes the driver modules, configuration precedence, local transaction boundaries, crash recovery and offline comparisons.

When [filing an issue](https://github.com/54dsb1/dsh-stream-agent/issues), include your DSH version, operating system, mode and minimal reproduction. Remove credentials and private content first.

## License and credits

[Apache-2.0](./LICENSE) · [Third-party notices](./NOTICE). Derived from [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow), MIT, Copyright (c) 2026 沐雪清泽. Thanks to larrye135 for the dsh-bench evaluation suite.
