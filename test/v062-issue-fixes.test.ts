// test/v062-issue-fixes.test.ts —— 110 题归因（ISSUES-FOR-DEV.md）修复回归
//
// 覆盖：
//   ISSUE-2 写后回执与其它纠错块并存（不再被 injections.blocks.length 一票否决）
//   ISSUE-3 任务点名产物文件、本回合零文件写入 → 收束前提醒一次并续跑
//   ISSUE-4 DSML/原生特殊 token 归一化：ASCII/无引号属性可改写回命令；
//            DSML 包裹的 tf 闭合标签归一为 stray-close-tag；纯包装只记 debug note
//   ISSUE-5 config.json 不再被默认密钥模式误杀（见 v060-security.test.ts S1-1）
//   ISSUE-6 状态根目录优先落在 $DSH_HOME/stream-agent

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike, StreamDriverConfig } from '../src/entry/loop.ts';
import { createMockModel } from '../src/entry/mock-provider.ts';
import type { Scenario } from '../src/entry/mock-provider.ts';
import { TfStreamParser } from '../src/kernel/parser.ts';
import { resolveStateDir } from '../src/entry/json-persistence.ts';

function harness(opts: {
  scenarios: Scenario[];
  requests: StreamRequestOptions[];
  ledger?: { type: string; data: unknown }[];
  execute?: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  config?: Partial<StreamDriverConfig>;
  stream?: (options: StreamRequestOptions) => AsyncIterable<unknown>;
}): { driver: SingleStreamDriver; answers: string[] } {
  const model = createMockModel({ scenarios: opts.scenarios, provider: 'mock' });
  const answers: string[] = [];
  const execute = opts.execute ?? (async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } })),
  }));
  const ports: DriverPorts = {
    stream: (options: StreamRequestOptions) => {
      opts.requests.push(options);
      return opts.stream !== undefined
        ? normalizeStreamShim(opts.stream(options))
        : normalizeStreamShim(model.adapter.stream({
            provider: options.provider,
            model: options.model,
            messages: options.messages,
            signal: options.signal,
          }));
    },
    executeTools: async (input) => execute(input),
    onToolSettled: () => model.notifyToolResult(),
    events: {
      turnStart: () => {},
      stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {},
      turnEnd: () => {},
      toolLog: () => undefined,
      finalAnswer: (_turn, _step, text) => { answers.push(text); },
    },
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock-scenario',
    streamIdleTimeoutMs: 30_000,
    ...opts.config,
  };
  const driver = new SingleStreamDriver(ports, config);
  if (opts.ledger !== undefined) {
    const sink = opts.ledger;
    driver.attachLedger({ record: (type, data) => { sink.push({ type, data }); } });
  }
  return { driver, answers };
}

const fast = { charsPerChunk: 0, delayMs: 0 } as const;
const text = (t: string): unknown => ({ type: 'text-delta', index: 0, text: t });
const stop = (): unknown => ({ type: 'finish', reason: { kind: 'stop' } });

/** 请求 messages 的纯文本（断言注入块是否出现在下一请求）。 */
function requestText(options: StreamRequestOptions): string {
  const messages = options.messages as readonly { content?: unknown }[];
  return messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    return '';
  }).join('\n');
}

// ================================================================ ISSUE-2

test('ISSUE-2 写后回执不因本步有纠错块而失效（两者并存）', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, writeReceiptReentry: true, maxReentries: 4 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        // 同一步：成功写文件 + 一个**未解析过**的孤立闭合标签（会挂纠错块）。
        yield text('<tf-write path="run_steps.py" id="w1">print(1)</tf-write>\n');
        yield text('</tf-read>\n');
        yield stop();
        return;
      }
      yield text('脚本已运行，结果 1。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('long-chain-write-receipt');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.ok(requests.length >= 2, `写后未交付必须续跑（实际 ${requests.length} 次请求）`);
  const second = requestText(requests[1]!);
  assert.ok(second.includes('[tf-stream:receipt]'), '回执必须注入（即使同一步有纠错块）');
  assert.ok(second.includes('[tf-stream:error cmd=protocol]'), '纠错块与回执并存，不是二选一');
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'write-receipt-reentry'));
});

// ================================================================ ISSUE-3

test('ISSUE-3 任务点名产物文件、零文件写入 → 收束前提醒一次并续跑', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 4 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        // 第一步：有生产性进展（读）→ full 观测本身就会重入一次。
        yield text('<tf-read path="input.txt" id="r1"/>\n');
        yield stop();
        return;
      }
      if (n === 2) {
        // 第二步：只写正文、零命令、零文件——这正是旧实现"提前收工"的形态。
        yield text('合计是 42。\n');
        yield stop();
        return;
      }
      yield text('<tf-write path="result.csv" id="w1">42\n</tf-write>\n');
      yield text('已写入 result.csv。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('Compute the total and save it to result.csv');
  const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(requests.length, 4, `提醒后续跑 + 写入命令步再静默续接一次（实际 ${requests.length}）`);
  assert.ok(requestText(requests[2]!).includes('[tf-stream:delivery-check]'), '提醒必须出现在下一次请求');
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'delivery-file-reminder'));
});

test('ISSUE-3 纯问答任务（无产物路径）不触发交付文件提醒', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 4 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-read path="input.txt" id="r1"/>\n');
        yield stop();
        return;
      }
      yield text('答案是 42。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('Read input.txt and tell me the total value.');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.equal(requests.length, 2, '只在 full 观测后的正常续跑，不因交付检查多烧请求');
  assert.ok(!h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'delivery-file-reminder'));
});

// ================================================================ ISSUE-1

test('ISSUE-1 no-final 模式（评测臂）：win32 稳定前缀写明 shell 方言事实', async () => {
  if (process.platform !== 'win32') return;
  const requests: StreamRequestOptions[] = [];
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 2 },
    stream: async function* () {
      yield text('直接回答。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('shell-dialect-note');
  await h.driver.runTurn();
  assert.ok(requestText(requests[0]!).includes('宿主 shell 是 PowerShell'), '首个请求必须带方言事实');
  assert.ok(requestText(requests[0]!).includes('python3'), '给出可执行的替代写法');
});

test('ISSUE-1 方言纠错按回合重置：每个回合首次方言错误都纠正一次', async () => {
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests: [],
    config: { finalCheck: false, maxReentries: 4 },
    execute: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: {
          content: [{ type: 'text', text: "ParserError: The token '&&' is not a valid statement separator" }],
          isError: true,
        },
      })),
    }),
    stream: async function* () {
      n += 1;
      // 每个回合：先踩一次方言错误，再直接交付（第二个请求）。
      if (n % 2 === 1) {
        yield text(`<tf-bash cmd="ls -la && python3 a.py" id="b${n}"/>\n`);
        yield text('继续。\n');
        yield stop();
        return;
      }
      yield text('本回合完成。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('turn-one');
  await h.driver.runTurn();
  h.driver.pushUserTask('turn-two');
  await h.driver.runTurn();
  const guidance = h.driver.snapshot().records.filter(
    (r) => r.kind === 'fault' && (r as { fault?: string }).fault === 'shell-dialect-guidance',
  );
  assert.equal(guidance.length, 2, `每回合首次方言错误各纠正一次（实际 ${guidance.length}）`);
});

// ================================================================ ISSUE-4

test('ISSUE-4 ASCII DSML + 无引号属性 → 归一化后仍产出命令', () => {
  const p = new TfStreamParser();
  const events = p.feed('<|DSML| invoke name=tf-read path="a.txt" id=r1/>');
  const cmds = events.filter((e) => e.type === 'command') as { command: { name: string; id: string; attrs: Record<string, string> } }[];
  assert.equal(cmds.length, 1, JSON.stringify(events));
  assert.equal(cmds[0]!.command.name, 'tf-read');
  assert.equal(cmds[0]!.command.id, 'r1');
  assert.equal(cmds[0]!.command.attrs['path'], 'a.txt');
  assert.ok(!events.some((e) => e.type === 'malformed'), '合法 invoke 不应记 malformed');
});

test('ISSUE-4 属性归一化不破坏引号内的等号/空格', () => {
  const p = new TfStreamParser();
  const events = p.feed('<|DSML| invoke name="tf-bash" cmd="echo a=b c" id=b1/>');
  const cmds = events.filter((e) => e.type === 'command') as { command: { attrs: Record<string, string>; id: string } }[];
  assert.equal(cmds.length, 1, JSON.stringify(events));
  assert.equal(cmds[0]!.command.attrs['cmd'], 'echo a=b c');
  assert.equal(cmds[0]!.command.id, 'b1');
});

test('ISSUE-4 DSML 包裹的命令闭合标签归一为 stray-close-tag（不是笼统 dsml-wrapper）', () => {
  const p = new TfStreamParser();
  const events = p.feed('<tf-write path="a.txt" id="w1">x</tf-write></｜｜DSML｜｜-write>');
  const malformed = events.filter((e) => e.type === 'malformed') as { reason: string }[];
  assert.ok(malformed.some((m) => m.reason === 'stray-close-tag:tf-write'), JSON.stringify(malformed));
  assert.ok(!malformed.some((m) => m.reason === 'dsml-wrapper'), '闭合标签不应再算 dsml-wrapper');
});

test('ISSUE-4 纯包装行（calls/invoke/parameter）降级为 debug note，不污染 fault 计数', async () => {
  const requests: StreamRequestOptions[] = [];
  const ledger: { type: string; data: unknown }[] = [];
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    ledger,
    config: { finalCheck: false, maxReentries: 2 },
    stream: async function* () {
      yield text('<｜｜DSML｜｜ calls>\n');
      yield text('<tf-final id="f1" summary="done"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('dsml-wrapper-benign');
  await h.driver.runTurn();
  const snap = h.driver.snapshot();
  // snapshot 仍保留 malformed 事实（可排障），但账本层面已不再算 fault。
  assert.ok(snap.records.some((r) => r.kind === 'malformed' && r.reason === 'dsml-wrapper'));
  assert.ok(ledger.some((e) => e.type === 'plugin:tf-agent/note'
    && (e.data as { note?: string }).note === 'dsml-wrapper-ignored'), '纯包装应记 debug note');
  assert.ok(!ledger.some((e) => e.type === 'plugin:tf-agent/fault'
    && (e.data as { fault?: string }).fault === 'malformed-command'), '纯包装不应计 fault');
});

// ================================================================ ISSUE-6

test('ISSUE-6 状态根目录：STREAM_AGENT_STATE_DIR → $DSH_HOME/stream-agent → 主目录', () => {
  const prevState = process.env.STREAM_AGENT_STATE_DIR;
  const prevHome = process.env.DSH_HOME;
  const work = mkdtempSync(join(tmpdir(), 'tf-state-dir-'));
  try {
    process.env.STREAM_AGENT_STATE_DIR = work;
    assert.equal(resolveStateDir(), work);
    delete process.env.STREAM_AGENT_STATE_DIR;
    process.env.DSH_HOME = work;
    assert.equal(resolveStateDir(), join(work, 'stream-agent'));
    process.env.STREAM_AGENT_STATE_DIR = join(work, 'explicit');
    assert.equal(resolveStateDir(), join(work, 'explicit'), 'env 显式指定压过 DSH_HOME');
  } finally {
    if (prevState === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = prevState;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
});

// ================================================================ 第二轮归因（R2）

const reasoning = (t: string): unknown => ({ type: 'reasoning-delta', index: 0, text: t });

test('R2-1 写了 helper 但没写点名产物 → 交付提醒仍触发（不看任意 mutation）', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 6 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-write path="inspect.py" id="w1">print(1)</tf-write>\n');
        yield text('我改用脚本文件来处理。\n');
        yield stop();
        return;
      }
      if (n === 2) {
        yield text('处理完成。\n');
        yield stop();
        return;
      }
      yield text('<tf-write path="output.xlsx" id="w2">x</tf-write>\n');
      yield text('已写入 output.xlsx。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('Read input.xlsx and save the result to output.xlsx');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'delivery-file-reminder'),
    '点名产物未落地必须提醒（即使已经写过 helper）');
  assert.ok(requests.some((r) => requestText(r).includes('[tf-stream:delivery-check]')));
});

test('R2-2 写文件 + 一句正文不再让回执失效（prose 不是门）', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 4 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-write path="a.py" id="w1">print(1)</tf-write>\n');
        yield text('PowerShell 的引号处理把内联 Python 弄坏了，我改用脚本文件。\n');
        yield stop();
        return;
      }
      yield text('完成。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('run something');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.equal(requests.length, 2, `写后必须续跑一次（实际 ${requests.length}）`);
  assert.ok(requestText(requests[1]!).includes('[tf-stream:receipt]'), '回执不得被正文挡住');
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'write-receipt-reentry'));
});

test('R2-3 reasoning-only 收束 → 一次 continue nudge', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, maxReentries: 6 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-read path="input.txt" id="r1"/>\n');
        yield stop();
        return;
      }
      if (n === 2) {
        yield reasoning('我在规划：先解压 xlsx，再正则替换 C4:C23。');
        yield stop();
        return;
      }
      yield text('答案是 42。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('Read input.txt and compute the answer');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.ok(requests.some((r) => requestText(r).includes('[tf-stream:continue]')), '必须注入继续指令');
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'reasoning-only-continue'));
});

test('Change 1 结构化任务状态块：约束/待验收/变更/失败都进下一请求', async () => {
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, taskState: true, maxReentries: 6 },
    execute: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => (c.name === 'bash' || c.name === 'pwsh'
        ? { callId: c.id, result: { content: [{ type: 'text', text: 'boom' }], isError: true } }
        : { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } })),
    }),
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-plan id="p1">\n- [a1] 输出 output.csv\n</tf-plan>\n');
        yield text('<tf-write path="helper.py" id="w1">print(1)</tf-write>\n');
        yield text('<tf-bash cmd="python helper.py" id="b1"/>\n');
        yield stop();
        return;
      }
      yield text('完成。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('必须保留原格式；把结果写入 output.csv');
  await h.driver.runTurn();
  const next = requests[1]!;
  const block = requestText(next);
  assert.match(block, /\[tf-stream:task-state\]/);
  assert.match(block, /约束: .*必须保留原格式/);
  assert.match(block, /待验收: a1=/);
  assert.match(block, /变更: write helper\.py/);
  assert.match(block, /失败: b1 tf-bash/);
});

test('Change 2 大结果投影：失败断言/关键栈保留，原文按句柄取回', async () => {
  const requests: StreamRequestOptions[] = [];
  const big = [
    'running 20 tests',
    ...Array.from({ length: 120 }, (_, i) => `log line ${i} ${'x'.repeat(40)}`),
    'AssertionError: expected 3 to equal 4',
    '    at Object.<anonymous> (/w/a.test.js:12:9)',
    'FAILED a.test.js',
  ].join('\n');
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: {
      finalCheck: false,
      resultProjection: { enabled: true, thresholdChars: 200, maxLines: 20, expectedReuse: 4, requestCostChars: 0 },
      maxReentries: 4,
    },
    execute: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: big }], isError: false } })),
    }),
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-bash cmd="npm test" id="b1"/>\n');
        yield stop();
        return;
      }
      yield text('完成。\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('run the tests and fix failures');
  await h.driver.runTurn();
  const block = requestText(requests[1]!);
  assert.match(block, /\[tf-stream:projection tool=tf-bash/);
  assert.match(block, /AssertionError: expected 3 to equal 4/);
  assert.match(block, /a\.test\.js:12:9/);
  assert.match(block, /tf-peek handle="/);
});

// ================================================================ R2-6 / 流错误护栏

const streamError = (code: string, message = code): unknown => ({
  type: 'finish',
  reason: { kind: 'error', message, code },
});

test('R2-6 交付提醒只在停止动作的步触发，且有新写入落地时重置预算', async () => {
  // 0.6.2（第七轮）语义变更：提醒触发面 = finalSeen 或「本步零命令且本回合已有生产性产出」。
  // 有命令的步（如读表）不提醒；提醒预算在本步有新的写入落地时重置为 0。
  const requests: StreamRequestOptions[] = [];
  let n = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests,
    config: { finalCheck: false, writeReceiptReentry: true, stallReentries: 0, maxReentries: 8 },
    stream: async function* () {
      n += 1;
      if (n === 1) {
        // 有命令的步：读取本身会因 observation 续接，不得消耗交付提醒预算。
        yield text('<tf-read path="input.csv" id="r1"/>\n');
        yield stop();
        return;
      }
      if (n === 2) {
        // 停止动作（零命令）+ 本回合已有生产性产出 → 第 1 次提醒。
        yield text('还差输出文件。\n');
        yield stop();
        return;
      }
      if (n === 3) {
        // 新的写入落地 → 预算重置；纯写步由写后回执续接（不是交付提醒）。
        yield text('<tf-write path="inspect.py" id="w1">print(1)</tf-write>\n');
        yield stop();
        return;
      }
      if (n === 4) {
        // 再次停止动作：预算已重置 → 仍记为「第 1 次」提醒。
        yield text('继续。\n');
        yield stop();
        return;
      }
      yield text('<tf-write path="output.csv" id="w2">42\n</tf-write>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('Compute the total and save it to output.csv');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(requests.length, 6, `2 次提醒 + 中间写入重置 + 产物写入命令步静默续接（实际 ${requests.length}）`);
  assert.ok(requestText(requests[2]!).includes('[tf-stream:delivery-check]'), '零命令步第一次提醒');
  assert.ok(requestText(requests[4]!).includes('[tf-stream:delivery-check]'), '写入落盘后预算重置，仍可再次提醒');
  const reminders = h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === 'delivery-file-reminder');
  assert.equal(reminders.length, 2, '两次提醒');
  assert.ok(reminders.every((r) => String(r.detail ?? '').includes('第 1 次')), '写入落盘后提醒计数重置为 1');
});

test('流错误：UNSUPPORTED_REASONING_EFFORT 不可重试 → 立即终止（1 次请求）', async () => {
  let calls = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests: [],
    config: { finalCheck: false },
    stream: async function* () {
      calls += 1;
      yield streamError('UNSUPPORTED_REASONING_EFFORT', 'model wb does not declare reasoningEfforts');
    },
  });
  h.driver.pushUserTask('do something');
  const reason = await h.driver.runTurn();
  assert.equal(calls, 1, '同一请求重试必然重演，不得重入');
  assert.equal(reason.kind, 'error');
  assert.equal(reason.kind === 'error' ? reason.error.code : '', 'UNSUPPORTED_REASONING_EFFORT');
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'stream-fatal'));
});

test('流错误：连续 3 次 provider 错误 → 终止回合并上报（不空转）', async () => {
  let calls = 0;
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    requests: [],
    // finalCheck:false 正是旧实现无界空转的形态（没有 missing-final nudge / 收敛护栏）。
    config: { finalCheck: false },
    stream: async function* () {
      calls += 1;
      yield streamError('PROVIDER_UNAVAILABLE', 'upstream 503');
    },
  });
  h.driver.pushUserTask('do something');
  const reason = await h.driver.runTurn();
  assert.equal(calls, 3, `连续 3 次即应终止，实际 ${calls} 次`);
  assert.equal(reason.kind, 'error');
  assert.match(reason.kind === 'error' ? reason.error.message : '', /连续 3 次流错误/);
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'stream-error-exhausted'));
});
