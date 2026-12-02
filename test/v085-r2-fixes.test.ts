// test/v085-r2-fixes.test.ts —— R2 审查修复（9 项）的驱动级验证
//
// 覆盖（对应审查编号；对照组 = 还原旧行为的工作树副本，同断言必须失败，证据见修复报告）：
//   S2-1（A 组）：forEach glob 0 命中 → ok 占位项 + zero-hit 行（不再误判 batch-all-failed）；
//   S2-2（B 组）：tf-batch 派发异常 → 逐广告 callId 闭合（repair id = 广告 id，不留未解调用）；
//   S3-1（C 组）：批次台账 opStatus 聚合 = 任一 item failed → failed（不被最后一个 item 覆盖）；
//   S2-3（D 组）：sessionCwd ≠ projectDir 下写族落定仍使预取缓存失效（写序不破，不变量 2）；
//   S3-2（E 组）：任务边界清空预取/去重状态（fingerprints 跨任务去重消失 = 不再指向旧任务；
//     旧任务 deferred hits 不泄漏进新任务首请求）；
//   S3-3（F 组）：预取有界读——超大文件预取不失控，≤maxCharsPerFile 逐字节等价（回归守卫，
//     行为保持型修复：新旧副本同断言，资源面上限差异不可黑盒观测，见修复报告）；
//   S3-4（G 组）：inline 后续波台账字节不变（无 phase 字段）；drain 后续波透传为防御路径
//     （R1 S3-7 同口径：真实场景不可达，修复保一致性），见修复报告；
//   S3-5（H 组）：不发请求的收束装配（maxSteps 撞墙 blocked 收束）不白烧观测状态——
//     跨回合续跑时未注入的观测块照常注入（旧行为：块被丢弃且状态已消费，永不注入）；
//   S3-6（I 组）：forEach 子目录 op 的预取候选源归一到 projectDir 根（sessionCwd ≠
//     projectDir 时不再错根落空）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, DEFAULT_TOOL_MAPPING, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const usage = (inputTokens: number): Chunk => ({ type: 'usage', usage: { inputTokens, outputTokens: 0 } }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
const sayWithUsage = (t: string, inputTokens: number): readonly Chunk[] => [text(`${t}\n`), usage(inputTokens), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  ledger: LedgerRecord[];
  /** 宿主 read 类工具实际执行的相对路径 */
  executedReads: string[];
  /** 广告的 tool-call id 序列 */
  advertised: string[];
  /** repairToolCall 收到的 callId 序列 */
  repairs: string[];
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  script: Script;
  files: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  /** 会话工作目录 = root 下相对子目录（≠ projectDir 时工具相对路径按它解析；宿主 mock 同基准） */
  sessionCwdRel?: string;
  /** executeTools 抛出的错误（S2-2） */
  executeError?: Error;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v085-r2fix-'));
  for (const [rel, content] of Object.entries(opts.files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const sessionCwd = opts.sessionCwdRel !== undefined ? join(root, opts.sessionCwdRel) : undefined;
  const toolRoot = sessionCwd ?? root;
  const prompts: string[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const advertised: string[] = [];
  const repairs: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      prompts.push(
        options.messages
          .filter((m) => m.role !== 'system')
          .map((m) => m.content.map((b) => b.text ?? '').join(''))
          .join('\n'),
      );
      const source = opts.script(call);
      call += 1;
      return normalizeStreamShim(toAsync(source) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      if (opts.executeError !== undefined) throw opts.executeError;
      await Promise.resolve();
      return {
        results: input.calls.map((c) => {
          const args = JSON.parse(c.arguments) as Record<string, unknown>;
          if (c.name === 'read') {
            const rel = String(args['file_path'] ?? '');
            executedReads.push(rel);
            try {
              const full = readFileSync(join(toolRoot, rel), 'utf8');
              const offset = typeof args['offset'] === 'number' ? args['offset'] : 1;
              const limit = typeof args['limit'] === 'number' ? args['limit'] : Number.MAX_SAFE_INTEGER;
              const lines = full.replace(/\n$/, '').split('\n');
              const slice = lines.slice(offset - 1, offset - 1 + limit);
              return { callId: c.id, result: { content: [{ type: 'text', text: slice.join('\n') }], isError: false } };
            } catch (error) {
              return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
            }
          }
          if (c.name === 'write') {
            writeFileSync(join(toolRoot, String(args['file_path'] ?? '')), String(args['content'] ?? ''), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: `written ${String(args['file_path'] ?? '')}` }], isError: false } };
          }
          return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
        }),
      };
    },
    events: {
      turnStart: () => undefined,
      stepStart: () => undefined,
      stepEnd: () => undefined,
      turnEnd: () => undefined,
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => undefined,
      advertiseToolCalls: (_turn, _step, calls) => {
        for (const c of calls) advertised.push(c.id);
      },
      repairToolCall: (_turn, _step, callId) => {
        repairs.push(callId);
      },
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
  if (sessionCwd !== undefined) driver.setSessionCwd(sessionCwd);
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  const h: Harness = { driver, prompts, ledger, executedReads, advertised, repairs, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  return h;
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const prefetchLedger = (h: Harness): Array<Record<string, unknown>> => ledgerOf(h, 'plugin:tf-agent/prefetch');

/** 找到包含指定块头行起头的整块文本（到下一个 [tf-stream: 块头或结尾）。 */
function blockIn(prompt: string, headerPrefix: string): string | null {
  const at = prompt.indexOf(headerPrefix);
  if (at === -1) return null;
  const next = prompt.indexOf('\n[tf-stream:', at + 1);
  return next === -1 ? prompt.slice(at) : prompt.slice(at, next + 1);
}

// ---------------------------------------------------------------------------
// S2-1：forEach glob 0 命中被误判全批失败
// ---------------------------------------------------------------------------

describe('R2 修复 S2-1：forEach 0 命中是 ok 占位（不再 batch-all-failed）', () => {
  it('A1. 单 op 0 命中 → 无 [tf-stream:error]、块含 zero-hit 行、批次 ok', async () => {
    const h = makeHarness({
      task: '空命中演练：展开不存在的 txt。',
      files: {},
      script: (call) => {
        if (call === 0) return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"*.txt"}}]}</tf-batch>');
        return say('<tf-final id="f1" summary="空命中演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batchBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b1')).find((b) => b !== null);
      assert.ok(batchBlock !== null, '批次观测块必须进请求（0 命中不是失败）');
      assert.ok(batchBlock!.includes('op=0 tool=tf-read target=*.txt status=ok zero-hit'), 'zero-hit 行进块');
      assert.ok(batchBlock!.includes('（glob 未命中任何文件）'));
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:error')), '0 命中不得产生结构化错误块');
      const cmdLedger = ledgerOf(h, 'plugin:tf-agent/command').find((d) => d['cmdId'] === 'b1');
      assert.equal(cmdLedger?.['status'], 'ok', '批次台账 status=ok');
      assert.equal(cmdLedger?.['ok'], 1, 'okCount 计入占位项');
    } finally {
      h.cleanup();
    }
  });

  it('A2. 混合批（0 命中 op + 正常 op）→ ok=2，两段都在块内，无错误块', async () => {
    const h = makeHarness({
      task: '混合批演练：空命中加正常读。',
      files: { 'a.txt': 'AAA-CONTENT\n' },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"*.missing"}},{"tool":"tf-read","path":"a.txt"}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="混合批演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batchBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b1')).find((b) => b !== null);
      assert.ok(batchBlock !== null);
      assert.ok(batchBlock!.includes('op=0 tool=tf-read target=*.missing status=ok zero-hit'));
      assert.ok(batchBlock!.includes('op=1 tool=tf-read target=a.txt status=ok'));
      assert.ok(batchBlock!.includes('ops=2 ok=2'), 'okCount=2（占位项计入）');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:error')));
      assert.deepEqual(h.executedReads, ['a.txt'], '占位项不派发宿主工具');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-2：tf-batch 异常修复 id 与广告 id 不一致
// ---------------------------------------------------------------------------

describe('R2 修复 S2-2：批次派发异常逐广告 callId 闭合', () => {
  it('B1. executeTools 抛 abort 错误 → 每个广告 callId 都有 repair 记录（不含裸 cmd.id）', async () => {
    const h = makeHarness({
      task: '批次异常演练：两个只读 op。',
      files: { 'a.txt': 'AAA\n', 'b.txt': 'BBB\n' },
      executeError: Object.assign(new Error('aborted: 模拟回合取消'), { name: 'AbortError' }),
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"a.txt"},{"tool":"tf-read","path":"b.txt"}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="批次异常演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.deepEqual(h.advertised, ['b1#op0#0', 'b1#op1#1'], '广告 = 逐 op callId');
      assert.deepEqual(h.repairs, ['b1#op0#0', 'b1#op1#1'],
        'repair 必须逐广告 callId 闭合（广告 id = 修复 id，不留未解调用）');
      assert.ok(!h.repairs.includes('b1'), '不得再用裸 cmd.id 闭合');
      // 失败可见（不变量 3）：全失败 → 结构化错误块进下一请求
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error id=b1')).find((b) => b !== null);
      assert.ok(errorBlock !== null, '批全失败必须有 [tf-stream:error]');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-1：批次台账 opStatus 被最后一个 item 覆盖
// ---------------------------------------------------------------------------

describe('R2 修复 S3-1：opStatus 聚合 = 任一 item failed → failed', () => {
  it('C1. forEach 混合成败（failed 在前）→ 台账 opStatus=failed', async () => {
    const h = makeHarness({
      task: '混合成败演练：展开根目录。',
      files: { '.env': 'DB_PASSWORD=supersecret\n', 'a.txt': 'PLAIN-CONTENT\n' },
      script: (call) => {
        if (call === 0) return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"*"}}]}</tf-batch>');
        return say('<tf-final id="f1" summary="混合成败演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const cmdLedger = ledgerOf(h, 'plugin:tf-agent/command').find((d) => d['cmdId'] === 'b1');
      assert.ok(cmdLedger !== undefined);
      const opStatus = cmdLedger!['opStatus'] as Array<{ op: number; status: string }>;
      assert.ok(opStatus !== undefined && opStatus.length === 1, '台账含 opStatus');
      assert.equal(opStatus[0]!.status, 'failed',
        'op0 内任一 item failed（.env 拒读在前、a.txt ok 在后）→ opStatus=failed（不被 ok 覆盖）');
      // 批次本身仍有成功项 → ok（聚合块与批次状态不受影响）
      assert.equal(cmdLedger!['status'], 'ok');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-3：预取失效基准与工具解析根不一致（sessionCwd ≠ projectDir）
// ---------------------------------------------------------------------------

describe('R2 修复 S2-3：sessionCwd ≠ projectDir 下写后预取失效', () => {
  it('D1. 预取 sub/b.ts 后写同文件 → invalidated 台账 + 读到新内容', async () => {
    const h = makeHarness({
      task: '会话目录演练：读 a、改写 b、再读 b。',
      files: {
        'sub/a.ts': "import { b } from './b';\nexport const a = (): string => b();\n",
        'sub/b.ts': 'B-OLD\n',
      },
      sessionCwdRel: 'sub',
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.ts" id="r1"/>');
        if (call === 1) return say('<tf-write path="b.ts" id="w1">B-NEW-FROM-WRITE</tf-write>');
        if (call === 2) return say('<tf-read path="b.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="会话目录演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 预取确实存入了（候选源归一到 projectDir 根 → sub/b.ts）
      const batch = prefetchLedger(h).find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined && batch['stored'] === 1, '预取必须存入 1 个候选（sessionCwd 子目录）');
      assert.ok((batch!['paths'] as string[]).includes('sub/b.ts'), '缓存键 = projectDir 相对');
      // 写落定 → 失效（写路径按工具解析根 resolve，键按 projectDir 根 resolve，绝对路径相等）
      const invalidated = prefetchLedger(h).find((d) => d['event'] === 'invalidated') as Record<string, unknown> | undefined;
      assert.ok(invalidated !== undefined, '写后必须有 invalidated 台账（旧基准两侧都用 projectDir → 漏失效）');
      assert.equal(invalidated!['path'], 'sub/b.ts');
      assert.equal(invalidated!['reason'], 'written');
      // 兜底：写后的读取走真实执行，读到新内容（写序不破）
      assert.ok(h.executedReads.includes('b.ts'), '写后的读取真实执行');
      assert.ok(h.prompts.some((p) => p.includes('B-NEW-FROM-WRITE')), '读到写入后的新内容');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-2：预取/去重状态缺任务边界清理
// ---------------------------------------------------------------------------

describe('R2 修复 S3-2：任务边界清空预取/去重状态', () => {
  it('E1. 任务一同内容批次注入后，任务二同内容新批次 → 全文注入（不再 dedup 指向旧任务）', async () => {
    const h = makeHarness({
      task: '任务一：批次读 f。',
      files: { 'f.txt': 'F-CONTENT-V1\n' },
      script: (call) => {
        if (call === 0) return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"f.txt"}]}</tf-batch>');
        if (call === 1) return say('<tf-final id="f1" summary="任务一完成"/>');
        // 任务二：新 id、同内容（文件未变）
        if (call === 2) return say('<tf-batch id="b2">{"ops":[{"tool":"tf-read","path":"f.txt"}]}</tf-batch>');
        return say('<tf-final id="f2" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'completed');
      h.driver.pushUserTask('任务二：再次批次读 f（内容未变）。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const fullBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b2 ops=')).find((b) => b !== null);
      assert.ok(fullBlock !== null,
        '任务二的同内容批次必须全文注入（fingerprints 已随任务边界清空）');
      assert.ok(!h.prompts.some((p) => p.includes('dedup=b1')),
        '不得出现指向旧任务批次 b1 的 dedup 引用块');
    } finally {
      h.cleanup();
    }
  });

  it('E2. 任务一 final-only 档 deferred 的 hits 不泄漏进任务二首请求（无旧指针块）', async () => {
    const h = makeHarness({
      task: '预算泄漏演练：读 index，预算击穿后读 helper（命中）。任务二另行读。',
      files: { ...{ 'src/index.ts': "import { helper } from './helper';\n", 'src/helper.ts': 'HELPER-1\n' }, 'src/other.txt': 'OTHER-1\n' },
      config: { speculativePrefetch: { enabled: true }, budgetTokens: 50 },
      script: (call) => {
        if (call === 0) return sayWithUsage('<tf-read path="src/index.ts" id="r1"/>', 950); // 请求 2 → final-only
        if (call === 1) return sayWithUsage('<tf-read path="src/helper.ts" id="r2"/>', 10); // final-only 档命中（零注入）
        if (call === 2) return say('<tf-final id="f1" summary="任务一完成"/>'); // 收束 → hits 留置
        if (call === 3) return say('<tf-read path="src/other.txt" id="r3"/>'); // 任务二：normal 档重入发送
        return say('<tf-final id="f2" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'completed');
      assert.ok(prefetchLedger(h).some((d) => d['event'] === 'hit'), '任务一确实命中预取');
      // 任务边界：pushUserTask 清空 hits（R2 S3-2：旧任务指针块 = 泄漏）
      h.driver.pushUserTask('任务二：读 other 后收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const pointer = h.prompts.find((p) => p.includes('[tf-stream:prefetch hits='));
      assert.ok(pointer === undefined,
        '任务二不得出现旧任务的 deferred 指针块（pushUserTask 已清空 #prefetchHits）');
      assert.ok(!prefetchLedger(h).some((d) => d['event'] === 'pointer'), '无指针注入台账');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-3：预取 readFileSync 全量读超大文件（有界读；行为保持型）
// ---------------------------------------------------------------------------

describe('R2 修复 S3-3：预取有界读（超大文件行为等价）', () => {
  it('F1. 超大文件预取 → 缓存正文 = maxCharsPerFile 截断，命中读取头部完好', async () => {
    const bigLines: string[] = [];
    for (let i = 0; i < 5000; i += 1) bigLines.push(`BIGLINE-${String(i).padStart(4, '0')}`);
    const big = `${bigLines.join('\n')}\n`; // ≈ 65k 字符 >> maxCharsPerFile=2000
    const h = makeHarness({
      task: '大文件预取演练：读 index 后读 big。',
      files: {
        'src/index.ts': "import { big } from './big';\n",
        'src/big.ts': big,
      },
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="src/big.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="大文件预取演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const hit = prefetchLedger(h).find((d) => d['event'] === 'hit') as Record<string, unknown> | undefined;
      assert.ok(hit !== undefined, '超大文件预取仍被命中（有界读不破坏缓存）');
      assert.equal(hit!['path'], 'src/big.ts');
      assert.equal(hit!['chars'], 2000, '缓存正文按 maxCharsPerFile 截断（与旧行为逐字节等价）');
      // 行为保持：截断是头部保留——首行完好，尾部是截断边界
      const readBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation handle=')).find((b) => b !== null && b!.includes('BIGLINE-0000'));
      assert.ok(readBlock !== null, '命中读取注入的头部内容完好（≤maxChars 部分逐字节不变）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-4：.finally 补派发波 phase 恒 'inline'（inline 波台账字节不变；drain 透传为防御路径）
// ---------------------------------------------------------------------------

describe('R2 修复 S3-4：后续波 phase 来源透传（inline 波字节不变）', () => {
  it('G1. maxParallel=1 的三个独立读 → 三个后续波，台账均无 phase 字段（inline 保持现状字节）', async () => {
    const h = makeHarness({
      task: '并发演练：三个独立读。',
      files: { 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'C\n' },
      config: { maxParallelToolCalls: 1 },
      script: (call) => {
        if (call === 0) {
          return say('<tf-read path="a.txt" id="r1"/><tf-read path="b.txt" id="r2"/><tf-read path="c.txt" id="r3"/>');
        }
        return say('<tf-final id="f1" summary="并发演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batches = ledgerOf(h, 'plugin:tf-agent/batch');
      assert.ok(batches.length >= 3, `并发上限 1 → ≥3 个派发波，实际 ${batches.length}`);
      for (const b of batches) {
        assert.ok(!('phase' in b), 'inline 波（含 finally 补派发的后续波）台账不带 phase 字段（字节不变）');
      }
      assert.deepEqual(h.executedReads.sort(), ['a.txt', 'b.txt', 'c.txt']);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-5：不发请求的收束装配白烧注入状态
// ---------------------------------------------------------------------------

describe('R2 修复 S3-5：收束装配不白烧观测状态（跨回合续跑可注入）', () => {
  // 场景：maxSteps=2 的回合在第 3 步撞墙且 closeOut 名额已用 → blocked 收束，此时本步
  // 刚执行的 c.txt 观测在装配结果里但块被丢弃（不发请求）。旧行为：装配已把该观测标记
  // 为"已投递"→ 跨回合续跑永不注入；新行为：状态未消费 → 任务二首装配注入该观测块。
  it('H1. blocked 收束丢弃观测块但不消费状态；任务二首装配注入该观测块', async () => {
    const h = makeHarness({
      task: '步限演练：逐步读 a、b、c。',
      files: { 'a.txt': 'AAA-CONTENT\n', 'b.txt': 'BBB-CONTENT\n', 'c.txt': 'CCC-CONTENT\n' },
      config: { maxSteps: 2 },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>'); // 第 2 步撞墙 → closeOut 一次
        if (call === 2) return say('<tf-read path="c.txt" id="r3"/>'); // closeOut 名额已用 → blocked 收束
        if (call === 3) return say('<tf-final id="f1" summary="任务二完成"/>'); // 任务二首装配：注入 c 观测 → 重入
        return say('<tf-final id="f2" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'blocked', '回合以 blocked 收束（maxSteps 撞墙 + closeOut 用尽）');
      // b.txt 观测已在 closeOut 发送装配注入；c.txt 观测在收束装配里被丢弃（不发请求）
      assert.ok(h.prompts.some((p) => p.includes('BBB-CONTENT')), 'closeOut 发送的 b.txt 观测正常注入');
      assert.ok(!h.prompts.some((p) => p.includes('CCC-CONTENT')), 'blocked 收束不发送（c.txt 观测未进请求）');
      // 任务二续跑：装配不消费状态 → c.txt 观测照常注入（结果可见）
      h.driver.pushUserTask('任务二：续跑收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const obsBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation handle=obs:read:r3@v1')).find((b) => b !== null && b!.includes('CCC-CONTENT'));
      assert.ok(obsBlock != null, '任务二必须注入任务一被收束装配丢弃前的观测块（S3-5）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-6：forEach 子目录场景 batchReadSources 错根
// ---------------------------------------------------------------------------

describe('R2 修复 S3-6：forEach 子目录预取候选源归一到 projectDir 根', () => {
  it('I1. sessionCwd=sub，forEach 展开子目录文件 → 候选按 sub/ 前缀解析并存入', async () => {
    const h = makeHarness({
      task: '子目录批次演练。',
      files: {
        'sub/src/a.txt': "import './b';\n",
        'sub/src/b.ts': 'B-CONTENT\n',
      },
      sessionCwdRel: 'sub',
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"src/*.txt"}}]}</tf-batch>');
        return say('<tf-final id="f1" summary="子目录批次演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batch = prefetchLedger(h).find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined, '预取批次台账存在');
      assert.equal(batch!['stored'], 1, '候选必须存入 1 个（旧行为把 src/a.txt 当 projectDir 相对 → 候选错根落空）');
      assert.ok((batch!['paths'] as string[]).includes('sub/src/b.ts'), '候选 = projectDir 相对的 sub/src/b.ts');
    } finally {
      h.cleanup();
    }
  });
});

// 防止未用导入告警（DEFAULT_TOOL_MAPPING 在自定义映射场景由使用者扩展）
void DEFAULT_TOOL_MAPPING;
