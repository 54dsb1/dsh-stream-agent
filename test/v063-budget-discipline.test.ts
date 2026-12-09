// test/v063-budget-discipline.test.ts —— v0.6.3（R48）协议层预算纪律（默认关）
//
// 背景：五轮 10 题冒烟显示成本由**请求数**主导（我方 123 请求 vs lean 97），而插件现有的
// budget-observe 只写 warn/台账、模型看不到（"观测告警不改变执行行为"，D7）。本机制是
// 一个**默认关**的开关：开启后任务级花费达 observeBudgetTokens × ratio 时注入一次收尾事实
//（"已花 N tokens，剩余只够一两次请求：有答案就 final，否则只做一次能直接产出答案的动作"）。
// 为什么默认关：收尾纪律必然以正确率换成本，需先在目标题集上量出"省多少 / 错多少"。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } } as Chunk);
const usage = (input: number, output: number): Chunk => ({ type: 'usage', usage: { inputTokens: input, outputTokens: output } } as Chunk);
const say = (t: string): readonly Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: `${t}\n` } as Chunk, stop()];

interface Harness { driver: SingleStreamDriver; wire: string[]; cleanup: () => void }

function makeHarness(streams: Array<Array<unknown>>, config: Partial<StreamDriverConfig>): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-budget-'));
  const wire: string[] = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wire.length, streams.length - 1);
      wire.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n===\n'));
      return normalizeStreamShim((async function* () { for (const c of streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } })),
    }),
    onToolSettled: () => {},
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-budget', streamIdleTimeoutMs: 30_000,
    maxSteps: 16, requireFinal: true, projectDir: sandboxDir,
    ...config,
  } as StreamDriverConfig);
  driver.pushUserTask('预算纪律演练。');
  return { driver, wire, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

const threeSteps = [
  [blockStart, { type: 'text-delta', index: 0, text: '第一步。\n<tf-bash id="b1" cmd="echo a"/>' }, usage(400, 400), stop()],
  [blockStart, { type: 'text-delta', index: 0, text: '第二步。\n<tf-bash id="b2" cmd="echo b"/>' }, usage(400, 400), stop()],
  say('<tf-final id="f1" summary="完成：预算纪律演练，答案原文 42。"/>'),
];

test('D1. 默认关：即使远超阈值也不注入（D7 语义不变）', async () => {
  const h = makeHarness(threeSteps as never, { observeBudgetTokens: 100 });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.wire.join('\n').includes('[tf-stream:budget'), '默认关不得改变执行行为');
  } finally { h.cleanup(); }
});

test('D2. 开启后达阈值注入一次收尾事实，且只注入一次', async () => {
  const h = makeHarness(threeSteps as never, {
    observeBudgetTokens: 100,
    budgetDiscipline: { enabled: true, ratio: 0.9 },
  } as Partial<StreamDriverConfig>);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const all = h.wire.join('\n');
    assert.ok(all.includes('[tf-stream:budget spent='), `应注入预算事实：${all.slice(-600)}`);
    assert.ok(all.includes('tf-final'), '必须给出收尾路径');
    assert.equal(all.split('[tf-stream:budget spent=').length - 1, 1, '软提示每任务只注入一次');
  } finally { h.cleanup(); }
});

test('D3. 未达阈值不注入（阈值语义真实生效）', async () => {
  const h = makeHarness(threeSteps as never, {
    observeBudgetTokens: 100_000,
    budgetDiscipline: { enabled: true, ratio: 0.9 },
  } as Partial<StreamDriverConfig>);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.wire.join('\n').includes('[tf-stream:budget'), '未达阈值不得注入');
  } finally { h.cleanup(); }
});

test('D4. 标量形态 budgetDiscipline: 1 也能开启（宿主只保留标量键，R49 实测）', async () => {
  const h = makeHarness(threeSteps as never, {
    observeBudgetTokens: 100,
    budgetDiscipline: 1,
    budgetDisciplineRatio: 0.9,
  } as unknown as Partial<StreamDriverConfig>);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.wire.join('\n').includes('[tf-stream:budget spent='), '标量开关必须生效');
  } finally { h.cleanup(); }
});

test('D5. 长尾：超过硬边界（2×ratio×cap）再注入一次硬收尾指令', async () => {
  // 每步 800 花费：cap=100、ratio=0.9 -> 软 90 / 硬 180。第 1 步后软提示，第 2 步后硬边界。
  const h = makeHarness([
    [blockStart, { type: 'text-delta', index: 0, text: '第一步。\n<tf-bash id="b1" cmd="echo a"/>' }, usage(400, 400), stop()],
    [blockStart, { type: 'text-delta', index: 0, text: '第二步。\n<tf-bash id="b2" cmd="echo b"/>' }, usage(400, 400), stop()],
    [blockStart, { type: 'text-delta', index: 0, text: '第三步。\n<tf-bash id="b3" cmd="echo c"/>' }, usage(400, 400), stop()],
    say('<tf-final id="f1" summary="完成：硬边界演练，答案原文 42。"/>'),
  ] as never, {
    observeBudgetTokens: 100,
    budgetDiscipline: 1,
    budgetDisciplineRatio: 0.9,
  } as unknown as Partial<StreamDriverConfig>);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const all = h.wire.join('\n');
    assert.ok(all.includes('[tf-stream:budget spent='), '软提示必须出现');
    assert.ok(all.includes('[tf-stream:budget-hard spent='), '超硬边界必须再给一次硬收尾指令');
  } finally { h.cleanup(); }
});

test('D6. 硬闸：硬边界之后拒绝非 tf-final 命令（不执行），只放行 tf-final', async () => {
  // cap=100 ratio=0.9 -> 软 90 / 硬 180。第 3 步后进硬阶段；第 4 步的命令必须被拒。
  const streams = [
    [blockStart, { type: 'text-delta', index: 0, text: '第一步。' }, usage(400, 400), stop()],
    [blockStart, { type: 'text-delta', index: 0, text: '第二步。' }, usage(400, 400), stop()],
    [blockStart, { type: 'text-delta', index: 0, text: '第三步。' }, usage(400, 400), stop()],
    [blockStart, { type: 'text-delta', index: 0, text: '还想干活。\n<tf-bash id="b9" cmd="echo late"/>' }, usage(10, 10), stop()],
    say('<tf-final id="f1" summary="完成：硬闸放行 final，答案原文 42。"/>'),
  ];
  const h = makeHarness(streams as never, {
    observeBudgetTokens: 100,
    budgetDiscipline: 1,
    budgetDisciplineRatio: 0.9,
    budgetDisciplineEnforce: 1,
  } as unknown as Partial<StreamDriverConfig>);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const all = h.wire.join('\n');
    assert.ok(all.includes('预算硬闸'), '被拒命令必须可见（结构化错误，不静默）');
    assert.ok(!all.includes('bash:ok'), '被拒命令不得执行');
  } finally { h.cleanup(); }
});
