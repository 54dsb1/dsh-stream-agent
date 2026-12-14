// test/v066-dsml-runaway.test.ts —— v0.6.6 P0：未闭合 DSML invoke 的流中止
//
// 真机来源（office-ssb-41-47 round2）：模型滑回原生 DSML invoke 形态且不写闭合标签，
// 插件等到 max-tokens 才截断续写 —— 单请求白烧 65,536 output（≈¥0.52），绝大多数内容
// 既不是可用命令也不是交付正文。
//
// 断言面（只读可观测面：records / ledger / 下一请求 prompts）：
//  - 未知 invoke 包装 > 8000 字符仍无闭合 → 本请求提前中止（阈值之后的 chunk 不再消费）；
//  - 只记一次 `dsml-runaway-abort`，不重复记 `truncated-command` / `output-truncated` / `stream-aborted`；
//  - 下一请求携带格式纠正（tf-* 标签写法），且不夹带 runaway 正文；
//  - 已知 tf-* 命令的 DSML 长正文（dsmlName !== null）不得中止（合法大写入不腰斩）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DSML_RUNAWAY_ABORT_CHARS,
  SingleStreamDriver,
  normalizeStreamShim,
} from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;

const text = (t: string): Chunk => ({ type: 'text-delta', index: 1, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const usage = (outputTokens: number): Chunk => ({
  type: 'usage',
  usage: { inputTokens: 1_000, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
}) as Chunk;

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  /** 每个请求实际被消费的 chunk 数（证明 runaway 后在阈值处断开，而不是读完整条流）。 */
  consumed: number[];
  ledger: Array<{ type: string; data: Record<string, unknown> }>;
  cleanup: () => void;
}

function makeHarness(
  root: string,
  responses: ReadonlyArray<readonly Chunk[]>,
  config: Partial<StreamDriverConfig> = {},
): Harness {
  const prompts: string[] = [];
  const consumed: number[] = [];
  const ledger: Array<{ type: string; data: Record<string, unknown> }> = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      prompts.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('')).join('\n'));
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      let seen = 0;
      consumed.push(0);
      const index = consumed.length - 1;
      async function* gen(): AsyncGenerator<Chunk, void, undefined> {
        for (const c of chunks) {
          seen += 1;
          consumed[index] = seen;
          yield c;
        }
      }
      return normalizeStreamShim(gen() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text' as const, text: `${c.name}:ok` }], isError: false },
      })),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {}, stepEnd: () => {}, turnEnd: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-v066-dsml-runaway',
    projectDir: root,
    requireFinal: true,
    finalCheck: false,
    writeReceiptReentry: false,
    autoRunCheckScript: false,
    maxReentries: 0,
    ...config,
  });
  driver.attachLedger({ record: (type: string, data: unknown) => {
    ledger.push({ type, data: data as Record<string, unknown> });
  } });
  return { driver, prompts, consumed, ledger, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function faultsOf(driver: SingleStreamDriver): string[] {
  const records = driver.snapshot().records as Array<{ kind: string; fault?: string }>;
  return records.filter((r) => r.kind === 'fault').map((r) => r.fault ?? '');
}

// 真机形态：未闭合的未知 invoke 包装（name 不是 tf-* 命令）——parser 进入 dsml 模式，
// dsmlName === null，正文全部缓冲到闭合为止。
function openUnknownInvoke(): string {
  return '<｜｜DSML｜｜ invoke name="streambash">\n<parameter name="cmd">';
}

test('未闭合未知 DSML invoke 超过阈值 → 中止本请求、只记一次 dsml-runaway-abort、下一请求带格式纠正', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-dsml-'));
  // 固定 12k 正文（不随阈值缩放：阈值被改大时本用例必须转红）；闭合标签永远不来。
  const body = 'echo hello; '.repeat(1_000);
  const h = makeHarness(root, [
    [
      text('先看一下文件。\n'),
      text(openUnknownInvoke() + body),
      // 阈值之后的 chunk：若没有提前中止，usage 会落记录。
      usage(99_999),
      stop(),
    ],
    [text('改用插件标签收尾。\n'), text('<tf-final id="f1" summary="已按 tf-* 标签重写并完成。"/>\n'), stop()],
  ]);
  try {
    h.driver.pushUserTask('探查并总结输入文件。');
    await h.driver.runTurn();

    const faults = faultsOf(h.driver);
    assert.equal(faults.filter((f) => f === 'dsml-runaway-abort').length, 1,
      `只记一次 dsml-runaway-abort：${JSON.stringify(faults)}`);
    assert.ok(!faults.includes('truncated-command'), `runaway 不重复记 truncated-command：${JSON.stringify(faults)}`);
    assert.ok(!faults.includes('output-truncated'), `runaway 不挂盲续写：${JSON.stringify(faults)}`);
    assert.ok(!faults.includes('stream-aborted'), `runaway 不重复记 stream-aborted：${JSON.stringify(faults)}`);

    const ledgerAborts = h.ledger.filter(
      (r) => r.data['fault'] === 'dsml-runaway-abort',
    );
    assert.equal(ledgerAborts.length, 1, `台账只记一次 runaway：${JSON.stringify(h.ledger)}`);
    assert.ok(Number(ledgerAborts[0]!.data['chars']) > DSML_RUNAWAY_ABORT_CHARS);
    assert.equal(Number(ledgerAborts[0]!.data['threshold']), DSML_RUNAWAY_ABORT_CHARS);

    // 提前中止：第一请求没有消费到阈值之后的 usage/stop。
    assert.ok(h.consumed[0]! < 4, `第一请求必须在 runaway chunk 后停止消费，实际消费 ${h.consumed[0]}`);
    const records = h.driver.snapshot().records as Array<{ kind: string; outputTokens?: number }>;
    assert.ok(!records.some((r) => r.kind === 'usage' && r.outputTokens === 99_999),
      '阈值之后的 usage 不得落记录（证明流已中断）');

    // 下一请求带格式纠正，且不夹带 runaway 正文。
    assert.equal(h.prompts.length, 2, `应重入一次：${h.prompts.length}`);
    const next = h.prompts[1] ?? '';
    assert.ok(next.includes('未闭合的 DSML invoke'), '下一请求必须带格式纠正');
    assert.ok(next.includes('<tf-bash'), '纠正必须点名 tf-* 标签写法');
    assert.ok(!next.includes('echo hello; echo hello;'), 'runaway 正文不得进入下一请求');
  } finally {
    h.cleanup();
  }
});

test('已知 tf-* 命令的 DSML 长正文（> 阈值）不中止——合法大写入不腰斩', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-dsml-known-'));
  const content = 'x'.repeat(DSML_RUNAWAY_ABORT_CHARS + 2_000);
  const h = makeHarness(root, [
    [
      text('写入大文件。\n'),
      text('<｜｜DSML｜｜ invoke name="tf-write">\n'
        + '<parameter name="path">big.txt</parameter>\n'
        + `<parameter name="content">${content}</parameter>\n`
        + '<parameter name="id">w1</parameter>\n'
        + '</｜｜DSML｜｜ invoke>\n'),
      stop(),
    ],
    [text('收尾。\n'), text('<tf-final id="f1" summary="大文件已写入。"/>\n'), stop()],
  ]);
  try {
    h.driver.pushUserTask('把大段内容写入 big.txt。');
    await h.driver.runTurn();

    const faults = faultsOf(h.driver);
    assert.ok(!faults.includes('dsml-runaway-abort'),
      `已知命令的长正文不得判 runaway：${JSON.stringify(faults)}`);
    const records = h.driver.snapshot().records as Array<{ kind: string; name?: string; status?: string }>;
    const wrote = records.filter((r) => r.kind === 'command' && r.name === 'tf-write');
    assert.ok(wrote.some((r) => r.status === 'ok'), `tf-write 应成功执行：${JSON.stringify(wrote)}`);
  } finally {
    h.cleanup();
  }
});

test('未闭合但未超阈值（正常小 DSML）→ 不中止，走既有截断续写路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-dsml-small-'));
  const h = makeHarness(root, [
    [
      text('小段原生调用。\n'),
      text(openUnknownInvoke() + 'ls -la'),
      stop(),
    ],
    [text('收尾。\n'), text('<tf-final id="f1" summary="已收尾。"/>\n'), stop()],
  ]);
  try {
    h.driver.pushUserTask('探查目录。');
    await h.driver.runTurn();
    const faults = faultsOf(h.driver);
    assert.ok(!faults.includes('dsml-runaway-abort'), `未超阈值不得中止：${JSON.stringify(faults)}`);
    assert.equal(h.consumed[0], 3, '小 DSML 应消费完整条流');
  } finally {
    h.cleanup();
  }
});
