// test/v065-modea-script.test.ts —— 0.6.5 失败归因后的回归集
//
// 证据来源（v0.6.4 全量 110 的 26 道失败题，三个子代理只读审查）：
//   - office-self-organize-0 / office-ssb-41-47：modeA 写脚本后直接 completed，脚本从未运行；
//   - code-lcb-abc390_f：modeA 的 read_required 旁路只记 note、不改 verdict，首写仍被拒；
//   - 3733 / paasio / pov：`python -c` 落盘到 .tf-py 后 sys.path[0] 变了，本地模块 import 失败；
//   - long-needle-chain-L-0：模型把插件自己落史的 STEP_DIGEST_ACK 抄回当最终答案；
//   - long-chain-12-1：任一产物落地就触发"产物已落地，请直接结束"。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim, isPluginDigestProse } from '../src/entry/loop.ts';
import type {
  DriverPorts, StreamChunkLike, StreamDriverConfig, StreamRequestOptions,
  ToolBatchInputLike, ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

interface HarnessOptions {
  config?: Partial<StreamDriverConfig>;
  steps: Chunk[][];
  withRevisionFacts?: boolean;
  onCall?: (name: string, args: Record<string, unknown>) => void;
}

function harness(opts: HarnessOptions) {
  const root = mkdtempSync(join(tmpdir(), 'tf-v065-'));
  const requests: StreamRequestOptions[] = [];
  const calls: string[] = [];
  let n = 0;
  const revisionOf = (path: string): string | null => {
    try {
      return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    } catch {
      return null;
    }
  };
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = opts.steps[Math.min(n++, opts.steps.length - 1)]!;
      return normalizeStreamShim((async function* () { for (const c of chunks) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        calls.push(c.name);
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.arguments || '{}') as Record<string, unknown>; } catch { args = {}; }
        opts.onCall?.(c.name, args);
        if (c.name === 'write' || c.name === 'append') {
          const target = String(args['file_path'] ?? args['path'] ?? '');
          const body = String(args['content'] ?? args['text'] ?? '');
          if (target !== '') {
            mkdirSync(dirname(join(root, target)), { recursive: true });
            writeFileSync(join(root, target), body, 'utf8');
          }
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } };
      }),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: () => undefined,
      advertiseToolCalls: () => undefined,
    },
    ...(opts.withRevisionFacts === true ? { revisionFacts: { revision: revisionOf } } : {}),
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-065', projectDir: root,
    stallReentries: 0, maxReentries: 40, ...opts.config,
  });
  driver.setIdentity('s-065', 't');
  driver.setAgent({ session: { id: 's-065', header: { id: 's-065' }, append() { return { seq: 1 }; } }, id: 'a' });
  return {
    driver, requests, calls, root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    return '';
  }).join('\n');
}

test('V065-4 modeA：未读的已存在文件整文件覆盖被放行（read_required 旁路真正生效）', async () => {
  const h = harness({
    config: { mode: 'a' },
    withRevisionFacts: true,
    steps: [
      [text('<tf-write path="solution.py" id="w1">print("fixed")\n</tf-write>\n'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    writeFileSync(join(h.root, 'solution.py'), 'print("broken")\n', 'utf8');
    h.driver.pushUserTask('修复 solution.py 里的问题');
    const reason = await h.driver.runTurn();
    const statuses = h.driver.snapshot().records
      .filter((r) => r.kind === 'command')
      .map((r) => `${r.id}:${r.status}`);
    assert.ok(statuses.includes('w1:ok'), `首写不得被 read_required 拒掉：${statuses.join(',')}`);
    assert.equal(readFileSync(join(h.root, 'solution.py'), 'utf8'), 'print("fixed")\n');
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    assert.ok(!faults.some((r) => r.fault === 'revision-conflict'));
    assert.ok(reason.kind === 'completed' || reason.kind === 'blocked');
  } finally { h.cleanup(); }
});

test('V065-7 inline python 落盘脚本带 sys.path 引导（本地模块可 import）', async () => {
  let materialized: string | null = null;
  const h = harness({
    config: { mode: 'a', shellTool: 'pwsh' },
    steps: [
      [text('<tf-bash cmd="python -c &quot;import solution&quot;" id="b1"/>\n'), stop()],
      [text('完成'), stop()],
    ],
    onCall: (name, args) => {
      void name;
      const command = String(args['command'] ?? '');
      const m = /\.tf-py[\\/](inline-[\w.-]+\.py)/.exec(command);
      if (m !== null) materialized = m[0];
    },
  });
  try {
    h.driver.pushUserTask('跑一段内联 python 检查 solution 模块');
    await h.driver.runTurn();
    assert.ok(materialized !== null, 'python -c 应被落盘到 .tf-py');
    const source = readFileSync(join(h.root, materialized!), 'utf8');
    assert.match(source, /_tf_sys\.path\.insert\(0, "/, '落盘脚本应把任务根放进 sys.path');
    assert.match(source, /import solution/, '原始代码必须保留');
  } finally { h.cleanup(); }
});

test('V065-9 正文是 <invoke> 伪工具调用 → 纠错续接（命令不得被静默丢弃）', async () => {
  const h = harness({
    config: { mode: 'a' },
    steps: [
      [text('<invoke name="tf-bash"><parameter name="cmd">python -c &quot;print(1)&quot;</parameter></invoke>\n'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('把结果写入 ANSWER.txt');
    await h.driver.runTurn();
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    assert.equal(faults.filter((r) => r.fault === 'invoke-prose-continue').length, 1, '伪工具调用必须被识别');
    assert.ok(h.requests.length >= 2, '应注入纠错并续跑');
    assert.match(requestText(h.requests[1]!), /请用 tf-\* 标签/);
  } finally { h.cleanup(); }
});

test('V065-10 只回插件 ACK 的空步 → 续接一次，不得当完成', async () => {
  const h = harness({
    config: { mode: 'a' },
    steps: [
      [text('<tf-write path="a.py" id="w1">print(1)</tf-write>\n'
        + '<tf-bash cmd="python a.py" id="b1"/>\n'), stop()],
      [text('（已执行上一步命令，结果见随后的工具回执。）'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('把当前目录的文件整理成一份清单，输出到 ANSWER.txt');
    await h.driver.runTurn();
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    // v0.7.2：modeA 默认 3 次交付提醒；预算用尽后按评测形态 completed + 兜底交付收束。
    assert.equal(faults.filter(r=>r.fault==='protocol-echo').length,1);
    assert.equal(faults.filter((r) => r.fault === 'empty-step-continue').length, 0, '不重复注入通用续接');
    assert.ok(h.requests.length >= 3, `应多续一次（实际 ${h.requests.length} 请求）`);
  } finally { h.cleanup(); }
});

test('V065-14 modeA：纯思考触发通用续行', async () => {
  const h = harness({
    config: { mode: 'a' },
    steps: [
      // 第 1 步：写了辅助脚本（工作区文件），点名产物未落地 → 第 1 次交付提醒。
      [text('<tf-write path="build.py" id="w1">print(1)</tf-write>\n'), stop()],
      // 第 2 步：只有思考、零命令零正文——v0.6.6 复测里 41-47 的第 6 步就是这一形态。
      [{ type: 'reasoning-delta', index: 0, text: '我已经想清楚了，就这样结束。' } as Chunk, stop()],
      // 第 3 步：模型被提醒后给出正文。
      [text('无法生成产物，如实说明未完成项。'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('把当前目录的文件整理成一份清单，输出到 ANSWER.txt');
    await h.driver.runTurn();
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    assert.equal(faults.filter(r=>r.fault==='reasoning-only-continue').length, 1);
    assert.equal(h.requests.length, 3);
  } finally { h.cleanup(); }
});

test('V065-11 带字节摘要的 ACK 与写正文回史块也不算正文', () => {
  assert.equal(isPluginDigestProse('（已执行上一步命令；probe4.py 872 字节 · 末字节 0x0A（LF）。结果见随后的工具回执。）'), true);
  assert.equal(isPluginDigestProse('（本步的写入/代码内容（原样回史，供后续修改或重跑；不必 tf-read 回看）：\n--- a.py ---\nprint(1)'), true);
  assert.equal(isPluginDigestProse('（本步的代码/写入内容已完整保留在下方工具调用里；来源：本回合的写入/编辑/命令正文。）'), true);
  assert.equal(isPluginDigestProse('真正的答案：342'), false);
});

test('V065-12 新建空文件不依赖文件名或任务关键词', async () => {
  const h = harness({
    config: { mode: 'a' },
    steps: [
      [text('<tf-write path=".tf-tmp/build.py" id="w1">\n</tf-write>\n'
        + '<tf-write path="ANSWER.txt" id="w2"/>\n'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('把最终答案写入 ANSWER.txt');
    await h.driver.runTurn();
    const recs = h.driver.snapshot().records.filter((r) => r.kind === 'command');
    const status = new Map(recs.map((r) => [String(r.id), String(r.status)]));
    assert.equal(status.get('w1'), 'ok');
    assert.equal(status.get('w2'), 'ok');
  } finally { h.cleanup(); }
});

test('V065-13 复述带载荷写回执但本步零写入 → 纠错续接', async () => {
  const h = harness({
    config: { mode: 'a' },
    steps: [
      [text('<tf-write path="a.py" id="w1">print(1)</tf-write>\n'
        + '<tf-bash cmd="python a.py" id="b1"/>\n'), stop()],
      [text('（已执行上一步命令；probe4.py 872 字节 · 末字节 0x0A（LF）。结果见随后的工具回执。）'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('分析数据并把结果写到 output.txt');
    await h.driver.runTurn();
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    assert.equal(faults.filter((r) => r.fault === 'fake-write-receipt').length, 1, '伪造写回执必须被识别');
    assert.ok(h.requests.length >= 3, `应纠错续跑（实际 ${h.requests.length} 请求）`);
  } finally { h.cleanup(); }
});

test('V065-8 插件自造 ACK 不算交付正文', () => {
  assert.equal(isPluginDigestProse('（已执行上一步命令，结果见随后的工具回执。）'), true);
  assert.equal(isPluginDigestProse('（已执行上一步命令）\n（已执行上一步命令，结果见随后的工具回执）'), true);
  assert.equal(isPluginDigestProse('答案是 42'), false);
  assert.equal(isPluginDigestProse('（已执行上一步命令，结果见随后的工具回执。）\n答案 342'), false);
  assert.equal(isPluginDigestProse(''), false);
});

test('V072-1 .tf-tmp 标准库同名脚本写入即警告，普通脚本与根目录同名不误报', async () => {
  const h = harness({
    config: { mode: 'a', maxSteps: 4 },
    steps: [
      [text('<tf-write path=".tf-tmp/inspect.py" id="w1">print(1)</tf-write>\n'
        + '<tf-write path=".tf-tmp/build.py" id="w2">print(2)</tf-write>\n'
        + '<tf-write path="inspect.py" id="w3">print(3)</tf-write>\n'), stop()],
      [text('<tf-write path="ANSWER.txt" id="w4">42</tf-write>\n'), stop()],
      [text('完成'), stop()],
    ],
  });
  try {
    h.driver.pushUserTask('把结果写入 ANSWER.txt');
    const reason = await h.driver.runTurn();
    assert.ok(reason.kind === 'completed' || reason.kind === 'blocked', JSON.stringify(reason));
    const shadows = h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === 'script-name-stdlib-shadow');
    assert.equal(shadows.length, 1, `只有 .tf-tmp/inspect.py 应触发：${JSON.stringify(shadows)}`);
    assert.match(String(shadows[0]!.detail), /\.tf-tmp\/inspect\.py/);
    assert.ok(h.requests.length >= 2, `应把警告带回模型（实际 ${h.requests.length} 请求）`);
    assert.match(requestText(h.requests[1]!), /命名警告/);
    assert.match(requestText(h.requests[1]!), /标准库模块 inspect/);
  } finally { h.cleanup(); }
});
