// test/v075-batch.test.ts —— 0.5.4 / P2：流内重叠与批次可观测性
//
// 覆盖（对应 plan-v0.5.4-thinkflow-core.md §3 P2 的六条验收）：
//   1. 一条消息 3 个独立 tf-read → 1 请求、3 次 executeTools 调用（并发），batch 台账 maxParallel ≥ 2；
//   2. **重叠证据**：脚本化流在吐出命令后延迟 50ms 再 finish；断言首个工具开始时间 < 流结束时间
//     （证明工具与生成重叠，而不是"消息结束后才跑"）；
//   3. mergeBatchFeedback=false（默认）→ 3 个独立观测块，块形态逐字节等于 P1；
//   4. mergeBatchFeedback=true → 1 个合并块，含 3 个 handle 与一条统一的 tf-peek 指引；
//   5. 同消息"先写后读"：读看到新内容（隐式写序不破，合并开启时同样成立）；
//   6. 对照组：T4 的断言在"开关关掉"的副本上必须失败（开关是唯一变量）。
//
// 口径说明：
//  - "批次"= 派发波（在途命令从 0 → 1 开波，回到 0 闭波）——流内逐条解析时同一段里的命令由多次
//    #dispatchReady 陆续进入同一在途窗口，语义上就是"同一批"。
//  - `maxParallel` 取**实测**峰值（同时 in-flight 数），不是配置值 maxParallelToolCalls。
//  - 工具开始时间由 executeTools 端口在入口处打点（生产零成本：不打点就不测）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

// ---------------------------------------------------------------------------
// 脚本与驱动 harness
// ---------------------------------------------------------------------------

type Chunk = StreamChunkLike;

const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];

type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;

async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface BatchRecord {
  batchId: string;
  turn: number;
  step: number;
  cmdIds: string[];
  dispatchedAtMs: number;
  settledAtMs: number;
  maxParallel: number;
  waitedMs: number;
}

interface Harness {
  driver: SingleStreamDriver;
  /** 每次请求的**非 system** 消息文本（任务 + 追加区 + 易变尾） */
  prompts: string[];
  /** `plugin:tf-agent/*` 台账（attachLedger 端口） */
  ledger: Array<{ type: string; data: unknown }>;
  batches: () => BatchRecord[];
  /** 每次 executeTools 调用的入口时间戳（ms） */
  toolStarts: number[];
  /** 每次流的结束时间戳（ms；生成器吐完所有 chunk 之后） */
  streamEnds: number[];
  /** executeTools 实测并发峰值 */
  toolPeak: () => number;
  root: string;
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  files?: Record<string, string>;
  script: Script;
  config?: Partial<StreamDriverConfig>;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-batch-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const ledger: Array<{ type: string; data: unknown }> = [];
  const toolStarts: number[] = [];
  const streamEnds: number[] = [];
  let active = 0;
  let peak = 0;
  let call = 0;

  const ports: DriverPorts = {
    stream: (options) => {
      // 只记非 system 消息：协议文本本身含 `[tf-stream:observation` 字样，算进来断言就失真了。
      prompts.push(
        options.messages
          .filter((m) => m.role !== 'system')
          .map((m) => m.content.map((b) => b.text ?? '').join(''))
          .join('\n'),
      );
      const source = opts.script(call);
      call += 1;
      const wrapped = (async function* () {
        yield* toAsync(source);
        streamEnds.push(Date.now());
      })();
      return normalizeStreamShim(wrapped as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      toolStarts.push(Date.now());
      active += 1;
      peak = Math.max(peak, active);
      try {
        // 真实 await（让出微任务）：并发峰值才可测——同步返回会让"并派发"退化成伪并发。
        await Promise.resolve();
        return {
          results: input.calls.map((c) => {
            const args = JSON.parse(c.arguments) as Record<string, unknown>;
            const rel = String(args['file_path'] ?? '');
            const file = join(root, rel);
            try {
              if (c.name === 'write') {
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, String(args['content'] ?? ''), 'utf8');
                return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
              }
              if (c.name === 'read') {
                return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(file, 'utf8') }], isError: false } };
              }
            } catch (error) {
              return {
                callId: c.id,
                result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true },
              };
            }
            return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
          }),
        };
      } finally {
        active -= 1;
      }
    },
    events: {
      turnStart: () => undefined,
      stepStart: () => undefined,
      stepEnd: () => undefined,
      turnEnd: () => undefined,
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => undefined,
    },
  };

  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    streamIdleTimeoutMs: 30_000,
    ...opts.config,
  });
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);

  return {
    driver,
    prompts,
    ledger,
    batches: () => ledger.filter((r) => r.type === 'plugin:tf-agent/batch').map((r) => r.data as BatchRecord),
    toolStarts,
    streamEnds,
    toolPeak: () => peak,
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function countOf(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    n += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

/** 三个只读文件（内容各不相同，便于断言"分别注入"）。 */
const THREE_FILES = { 'a.txt': 'AAA', 'b.txt': 'BBB', 'c.txt': 'CCC' } as const;
const threeReads = (ids: readonly string[]): string =>
  ids.map((id, i) => `<tf-read path="${['a.txt', 'b.txt', 'c.txt'][i]}" id="${id}"/>`).join('\n');

// ---------------------------------------------------------------------------
// T1. 一条消息 3 个 tf-read → 1 请求 / 3 次执行 / batch 台账 maxParallel ≥ 2
// ---------------------------------------------------------------------------

describe('T1. 批次台账：同批 3 个只读命令', () => {
  it('T1. 3 个 tf-read + tf-final → 1 请求、3 次 executeTools、maxParallel ≥ 2', async () => {
    const h = makeHarness({
      task: '一次读三个文件',
      files: { ...THREE_FILES },
      script: () => say(`${threeReads(['r1', 'r2', 'r3'])}\n<tf-final id="f1" summary="三个文件都读了"/>`),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 口径（实测，与计划 §3 P2 验收 1 的措辞对齐方式见报告）：
      //   请求 1 = 3 条读的**同一次派发**（并发 3，"1 次往返拿三个文件"）；
      //   请求 2 = 0.5.3 既有的"full 观测 → 重入一次"（P2 删除该重入属于 §5.2 明确的不优化项）。
      // 串行实现会退化成 4 次请求（每条读一次往返 + 收尾），这里钉住"不退化"。
      assert.equal(h.driver.snapshot().requestCount, 2, '3 条同批读只允许 1 次派发往返 + 1 次观测重入');
      assert.ok(h.driver.snapshot().requestCount < 4, '不得退化为"每条命令一次往返"');
      assert.equal(h.toolStarts.length, 3, '3 条命令 → 3 次 executeTools 调用');
      assert.ok(h.toolPeak() >= 2, `executeTools 实测并发峰值必须 ≥ 2，实际 ${h.toolPeak()}`);
      assert.equal(h.streamEnds.length >= 1, true);
      // 3 次执行都发生**第一个请求的这段流里**（同一次派发，不是分批往返）
      assert.ok(
        h.toolStarts.every((t) => t < h.streamEnds[0]!),
        '三条命令必须在首个请求的流内就全部开跑',
      );

      const batches = h.batches();
      assert.equal(batches.length, 1, `3 条命令应只落 1 条批次台账，实际 ${batches.length}`);
      const batch = batches[0]!;
      assert.match(batch.batchId, /^b\d+-\d+-\d+$/, 'batchId 必须形如 b<turn>-<step>-<n>（单调）');
      assert.deepEqual(batch.cmdIds, ['r1', 'r2', 'r3'], '台账 cmdIds 必须按派发序如实登记');
      assert.ok(batch.maxParallel >= 2, `批次 maxParallel 必须是实测峰值（≥2），实际 ${batch.maxParallel}`);
      assert.ok(batch.dispatchedAtMs <= batch.settledAtMs, 'dispatchedAtMs 不得晚于 settledAtMs');
      assert.equal(batch.waitedMs, batch.settledAtMs - batch.dispatchedAtMs, 'waitedMs 必须可复算');

      // 台账与事实一致：三条命令都是 ok
      const cmds = h.driver.snapshot().records.filter((r) => r.kind === 'command') as Array<{ id?: string; status?: string }>;
      for (const id of ['r1', 'r2', 'r3']) {
        assert.ok(cmds.some((r) => r.id === id && r.status === 'ok'), `ledger:${id} 必须记 ok`);
      }
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// T2. 重叠证据：首个工具开始时间 < 流结束时间
// ---------------------------------------------------------------------------

describe('T2. 流内重叠（工具与生成并行）', () => {
  it('T2. 命令吐完后流仍延迟 50ms → 工具在流结束**前**已开始执行', async () => {
    const script: Script = (call) => {
      if (call !== 0) return say('<tf-final id="f1" summary="读完了"/>');
      // 关键：命令先到，finish 后到（模拟模型还在继续生成，工具已经开跑）。
      return (async function* () {
        yield text(`${threeReads(['r1', 'r2', 'r3'])}\n`);
        await new Promise((resolve) => setTimeout(resolve, 50));
        yield stop();
      })();
    };
    const h = makeHarness({ task: '读三个文件（流还在吐）', files: { ...THREE_FILES }, script });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.toolStarts.length >= 1, '至少一次工具执行');
      assert.equal(h.streamEnds.length >= 1, true, '必须记录到流结束时间');
      const firstToolStart = h.toolStarts[0]!;
      const streamEnd = h.streamEnds[0]!;
      assert.ok(
        firstToolStart < streamEnd,
        `首个工具必须早于流结束（重叠）；toolStart=${firstToolStart} streamEnd=${streamEnd}`,
      );
      assert.ok(
        streamEnd - firstToolStart >= 40,
        `重叠窗口应覆盖那段 50ms 延迟（≥40ms），实际 ${streamEnd - firstToolStart}ms`,
      );
      // 反面对照口径：若实现退化为"消息结束后才跑工具"，firstToolStart 必然 ≥ streamEnd
      assert.notEqual(firstToolStart >= streamEnd, true);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// T3. mergeBatchFeedback=false（默认）：3 个独立观测块，逐字节 = P1 形态
// ---------------------------------------------------------------------------

describe('T3. 默认关闭合并：逐条观测块（逐字节 = P1）', () => {
  it('T3. 3 条 read → 3 个独立 [tf-stream:observation] 块，各带自己的 peek 指引', async () => {
    const h = makeHarness({
      task: '读三个文件，然后收尾',
      files: { ...THREE_FILES },
      script: (call) => (call === 0 ? say(threeReads(['r1', 'r2', 'r3'])) : say('<tf-final id="f1" summary="读完了"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.prompts.length >= 2, '无 final 的首段流必须重入一次（观测在下一请求注入）');
      const req2 = h.prompts[1]!;

      assert.equal(countOf(req2, '[tf-stream:observation'), 3, `默认必须逐条发 3 块：\n${req2.slice(-1500)}`);
      assert.equal(countOf(req2, '[tf-stream:observation batch='), 0, '默认不得出现任何合并块（batch= 块头）');
      // 逐字节：P1 的块形态 = 块头(handle+key) + 正文 + 自己的 peek 指引
      for (const [id, path, body] of [['r1', 'a.txt', 'AAA'], ['r2', 'b.txt', 'BBB'], ['r3', 'c.txt', 'CCC']] as const) {
        const handle = `obs:read:${id}@v1`;
        const expected = `[tf-stream:observation handle=${handle} key=${path}]\n${body}\n（细节用 tf-peek handle="${handle}" from_line=.. to_line=.. 取回）`;
        assert.ok(req2.includes(expected), `块必须与 P1 形态逐字节一致；缺：\n${expected}\n实际尾部：\n${req2.slice(-1500)}`);
      }
      assert.equal(countOf(req2, '（细节用 tf-peek handle="'), 3, '每条观测各带一条 peek 指引');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// T4. mergeBatchFeedback=true：1 个合并块（3 handle + 统一 peek 指引）
// ---------------------------------------------------------------------------

describe('T4. 开启合并：同批同族合成一块', () => {
  const script: Script = (call) =>
    (call === 0 ? say(threeReads(['r1', 'r2', 'r3'])) : say('<tf-final id="f1" summary="读完了"/>'));

  it('T4. 3 条 read → 1 个 [tf-stream:observation batch=…] 块，含 3 个 handle 与统一 peek 指引', async () => {
    const h = makeHarness({
      task: '读三个文件，然后收尾',
      files: { ...THREE_FILES },
      script,
      config: { mergeBatchFeedback: true },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1]!;

      assert.equal(countOf(req2, '[tf-stream:observation'), 1, `开启合并后只能有 1 个观测块：\n${req2.slice(-2000)}`);
      assert.ok(req2.includes('[tf-stream:observation batch='), '合并块块头必须带 batch=<id>');
      assert.ok(/\[tf-stream:observation batch=b\d+-\d+-\d+ family=read count=3\]/.test(req2), `块头必须标 family 与 count：\n${req2.slice(-800)}`);
      for (const [id, path, body] of [['r1', 'a.txt', 'AAA'], ['r2', 'b.txt', 'BBB'], ['r3', 'c.txt', 'CCC']] as const) {
        const handle = `obs:read:${id}@v1`;
        assert.ok(req2.includes(`--- handle=${handle} key=${path} ---`), `合并块内必须逐条保留 handle/key：${handle}`);
        assert.ok(req2.includes(body), `合并块内必须保留该条正文：${body}`);
      }
      assert.equal(countOf(req2, '（细节用 tf-peek handle="'), 1, '合并块只带一条统一 peek 指引');
      assert.ok(req2.includes('（细节用 tf-peek handle="<上列任一句柄>"'), '统一指引措辞必须可读');
      // 反向对照：T3 的逐条形态在这里必须缺席（两条断言互斥——开关没接线时必红其中之一）
      assert.ok(!req2.includes('[tf-stream:observation handle=obs:read:r1@v1 key=a.txt]\nAAA'), '合并开启时不得出现逐条块');
    } finally {
      h.cleanup();
    }
  });

  it('T4-对照组. 同一脚本关掉开关 → T4 的断言必红（3 块、无 batch 块头）', async () => {
    const h = makeHarness({
      task: '读三个文件，然后收尾',
      files: { ...THREE_FILES },
      script,
      config: { mergeBatchFeedback: false },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1]!;
      const blocks = countOf(req2, '[tf-stream:observation');
      const hasMerged = req2.includes('[tf-stream:observation batch=');
      // T4 的两条核心断言在这里必须不成立 —— 否则说明合并根本没接线（开关无效）
      assert.notEqual(blocks, 1, `开关关掉后不得只剩 1 块（实际 ${blocks}）`);
      assert.notEqual(hasMerged, true, '开关关掉后不得出现合并块头');
      assert.equal(blocks, 3);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// T5. 同消息"先写后读"：读看到新内容（隐式写序不破；合并开启同样成立）
// ---------------------------------------------------------------------------

describe('T5. 写序：先写后读读到新内容', () => {
  it('T5. 同一段流里 tf-write 后紧接 tf-read → 读的观测是新内容', async () => {
    const h = makeHarness({
      task: '先写再读回来',
      files: { 'a.txt': 'OLD' },
      config: { mergeBatchFeedback: true },
      script: (call) => (call === 0
        ? say('<tf-write path="a.txt" id="w1">V2-CONTENT</tf-write>\n<tf-read path="a.txt" id="r1"/>')
        : say('<tf-final id="f1" summary="读到 V2-CONTENT"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.equal(readFileSync(join(h.root, 'a.txt'), 'utf8'), 'V2-CONTENT', '写入必须真的发生');
      assert.ok(h.prompts.length >= 2, '首段流无 final 必须重入一次');
      const req2 = h.prompts[1]!;
      assert.ok(req2.includes('V2-CONTENT'), `读的观测必须是**新**内容（写序不破）：\n${req2.slice(-1200)}`);
      assert.match(req2, /\[tf-stream:observation handle=obs:read:r1@v\d+ key=a\.txt\]/, '读观测块必须在下一请求可见');
      // 写是 delayed：成功不回执（P1 语义；合并不改变这一点）
      assert.ok(!req2.includes('[tf-stream:observation handle=obs:write'), `写回执不得出现：\n${req2.slice(-1200)}`);
      // 批次台账：写与读**不**在同一批（读被写序挡到写落定之后才派发）——如实登记，不自欺
      const batches = h.batches();
      assert.ok(batches.length >= 2, `写与读必须是两个派发波，实际 ${batches.length}`);
      assert.deepEqual(batches[0]!.cmdIds, ['w1']);
      assert.deepEqual(batches[1]!.cmdIds, ['r1']);
    } finally {
      h.cleanup();
    }
  });
});
