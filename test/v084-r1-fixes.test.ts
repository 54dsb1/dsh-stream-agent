// test/v084-r1-fixes.test.ts —— R1 审查修复（11 项）的驱动级验证
//
// 覆盖（对应审查编号；对照组 = 还原旧行为的工作树副本，同断言必须失败，证据见修复报告）：
//   S1-1（A 组）：tf-batch 批内 tf-read op（单 op 与 forEach 展开文件）过 isSecretPath 拒读闸；
//   S2-2（B 组）：写族成功落定 → 预取缓存同路径条目失效（写序不破，不变量 2）；
//   S2-3（C 组）：范围读（offset/limit）不走预取，按真实执行返回行段；
//   S2-4（D 组）：forEach 展开走 toolMapping（自定义映射宿主不再被硬编码 read 绕过）；
//   S2-5（E 组）：tf-batch 预取源 = 批内成功 tf-read op 的真实路径（此前恒零候选死路径）；
//   S2-6/S3-9（F 组）：非 normal 档不消耗预取窗口（deferred 台账），不发请求的装配
//     不白烧窗口；deferred 的 hits 留到下一次 normal 发送装配注入指针块；
//   S3-8（G 组）：tf-batch 同内容重声明 → 注入面压成引用块（dedup=<首注入批次>）；
//     内容真变（哈希不同）→ 照常全文；
//   S3-10：见 test/kernel/result-lifecycle.test.ts 的 E3/E4（key 含 `]` 不截断）。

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
  /** 宿主收到的工具调用名（S2-4：forEach 必须出现自定义映射名） */
  callNames: string[];
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  script: Script;
  files: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v084-r1fix-'));
  for (const [rel, content] of Object.entries(opts.files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const callNames: string[] = [];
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
      await Promise.resolve();
      return {
        results: input.calls.map((c) => {
          callNames.push(c.name);
          const args = JSON.parse(c.arguments) as Record<string, unknown>;
          if (c.name === 'read' || c.name === 'custom-read') {
            const rel = String(args['file_path'] ?? '');
            executedReads.push(rel);
            try {
              const full = readFileSync(join(root, rel), 'utf8');
              // 行范围透传（与宿主 read 的 offset/limit 语义一致：1 基 offset + 行数 limit）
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
            writeFileSync(join(root, String(args['file_path'] ?? '')), String(args['content'] ?? ''), 'utf8');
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
  return { driver, prompts, ledger, executedReads, callNames, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const FILES = {
  'src/index.ts': "import { helper } from './helper';\nexport const main = (): string => helper();\n",
  'src/helper.ts': 'HELPER-LINE-1\nHELPER-LINE-2\n',
};

const prefetchLedger = (h: Harness): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').map((r) => r.data as Record<string, unknown>);

/** 找到包含指定块头行起头的整块文本（到下一个 [tf-stream: 块头或结尾）。 */
function blockIn(prompt: string, headerPrefix: string): string | null {
  const at = prompt.indexOf(headerPrefix);
  if (at === -1) return null;
  const next = prompt.indexOf('\n[tf-stream:', at + 1);
  return next === -1 ? prompt.slice(at) : prompt.slice(at, next + 1);
}

// ---------------------------------------------------------------------------
// S1-1：批内 tf-read 绕过密钥路径拒读
// ---------------------------------------------------------------------------

describe('R1 修复 S1-1：tf-batch 批内 tf-read 密钥路径拒读', () => {
  it('A1. 批内单 op 读 .env → 该 op failed 带拒读原因，其余 op 照常，无密钥值泄漏', async () => {
    const h = makeHarness({
      task: '批量演练：核对配置与源码。',
      files: { ...FILES, '.env': 'DB_PASSWORD=supersecret\n' },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":".env"},{"tool":"tf-read","path":"src/index.ts"}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="批量演练完成：密钥拒读生效"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batchBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b1')).find((b) => b !== null);
      assert.ok(batchBlock !== null, '批次观测块必须进请求');
      assert.ok(batchBlock.includes('op=0 tool=tf-read target=.env status=failed'), '密钥 op 必须失败');
      assert.ok(batchBlock.includes('拒绝读取疑似密钥文件'), '失败原因 = 顶层同款拒读文案');
      assert.ok(batchBlock.includes('op=1 tool=tf-read target=src/index.ts status=ok'), '其余 op 照常成功');
      assert.ok(!h.prompts.some((p) => p.includes('supersecret')), '密钥值零泄漏');
      assert.ok(!h.executedReads.includes('.env'), '密钥文件不得派发宿主工具');
    } finally {
      h.cleanup();
    }
  });

  it('A2. forEach 展开命中 .env → 该文件项 failed 带拒读原因，其余文件照常', async () => {
    const h = makeHarness({
      task: 'forEach 演练：展开根目录。',
      files: { '.env': 'DB_PASSWORD=supersecret\n', 'a.txt': 'PLAIN-CONTENT\n' },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"*"}}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="forEach 演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batchBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b1')).find((b) => b !== null);
      assert.ok(batchBlock !== null);
      assert.ok(batchBlock.includes('target=.env status=failed'), 'forEach 展开出的密钥文件必须失败');
      assert.ok(batchBlock.includes('拒绝读取疑似密钥文件'));
      assert.ok(batchBlock.includes('target=a.txt status=ok'), '其余文件照常');
      assert.ok(!h.prompts.some((p) => p.includes('supersecret')));
      assert.ok(!h.executedReads.includes('.env'));
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-2：预取缓存不随写失效（不变量 2）
// ---------------------------------------------------------------------------

describe('R1 修复 S2-2：写族落定使预取缓存失效', () => {
  it('B1. 预取命中前先写同文件 → 该读取走真实执行，读到新内容（写序不破）', async () => {
    const h = makeHarness({
      task: '写序演练：读 index、改写 helper、再读 helper。',
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-write path="src/helper.ts" id="w1">NEW-CONTENT-FROM-WRITE</tf-write>');
        if (call === 2) return say('<tf-read path="src/helper.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="写序演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 写之后对同路径的读取不得取自预取缓存（预取内容是写前快照）
      assert.ok(h.executedReads.includes('src/helper.ts'),
        '写后的读取必须真实执行（预取缓存已随写失效）');
      assert.ok(h.prompts.some((p) => p.includes('NEW-CONTENT-FROM-WRITE')), '读到的是写入后的新内容');
      const records = prefetchLedger(h);
      const invalidated = records.find((d) => d['event'] === 'invalidated') as Record<string, unknown> | undefined;
      assert.ok(invalidated !== undefined, '写落定必须落 invalidated 台账');
      assert.equal(invalidated['reason'], 'written');
      assert.equal(invalidated['path'], 'src/helper.ts');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-3：#consumePrefetch 忽略 offset/limit
// ---------------------------------------------------------------------------

describe('R1 修复 S2-3：范围读不走预取', () => {
  it('C1. 声明 offset/limit 的读取命中预取缓存 → 照常执行，行段正确', async () => {
    const h = makeHarness({
      task: '范围读演练：读 index 后按行段读 helper。',
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="src/helper.ts" id="r2" offset="2" limit="1"/>');
        return say('<tf-final id="f1" summary="范围读演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.executedReads.includes('src/helper.ts'), '范围读必须真实执行（预取快照是全文，无法表达行段）');
      assert.ok(h.prompts.some((p) => p.includes('HELPER-LINE-2')), '行段结果正确（第 2 行）');
      assert.ok(!h.prompts.some((p) => p.includes('HELPER-LINE-1')), '行段之外的行不出现（未被全文冒充）');
      const hits = prefetchLedger(h).filter((d) => d['event'] === 'hit');
      assert.equal(hits.length, 0, '范围读不得消费预取（hit 台账为空）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-4：forEach 展开硬编码 read 绕过 toolMapping
// ---------------------------------------------------------------------------

describe('R1 修复 S2-4：forEach 展开走 toolMapping', () => {
  it('D1. 自定义映射宿主：forEach 展开的每个文件走映射后的工具名', async () => {
    const h = makeHarness({
      task: '自定义映射演练：forEach 覆盖两个文件。',
      files: { 'src/a.txt': 'AAA-CONTENT\n', 'src/b.txt': 'BBB-CONTENT\n' },
      config: {
        toolMapping: {
          toToolCall: (cmd) => cmd.name === 'tf-read'
            ? { name: 'custom-read', arguments: { file_path: cmd.attrs['path'] ?? '' } }
            : DEFAULT_TOOL_MAPPING.toToolCall(cmd),
        },
      },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"src/*.txt"}}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="自定义映射演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.callNames.includes('custom-read'), 'forEach 展开必须经 toolMapping（自定义工具名）');
      assert.ok(!h.callNames.includes('read'), '不得再硬编码 read 绕过映射');
      assert.ok(h.prompts.some((p) => p.includes('AAA-CONTENT') && p.includes('BBB-CONTENT')), '两个文件内容照常回灌');
    } finally {
      h.cleanup();
    }
  });

  it('D2. 映射拒绝 tf-read（toToolCall → null）→ 逐项 no-tool-mapping 失败，不静默', async () => {
    const h = makeHarness({
      task: '映射拒绝演练：forEach 无映射。',
      files: { 'src/a.txt': 'AAA-CONTENT\n' },
      config: {
        toolMapping: { toToolCall: (cmd) => (cmd.name === 'tf-read' ? null : DEFAULT_TOOL_MAPPING.toToolCall(cmd)) },
      },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","forEach":{"glob":"src/*.txt"}}]}</tf-batch>');
        }
        return say('<tf-final id="f1" summary="映射拒绝演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.prompts.some((p) => p.includes('no-tool-mapping:tf-read')), '映射失败必须可见（逐项 inline）');
      assert.equal(h.executedReads.length, 0, '无映射不派发');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-5：tf-batch 作为预取源是死路径
// ---------------------------------------------------------------------------

describe('R1 修复 S2-5：tf-batch 批内成功 tf-read op 作预取候选源', () => {
  it('E1. tf-batch 读含 import 的文件 → 预取产出候选；下一声明的读取被缓存服务', async () => {
    const h = makeHarness({
      task: '批次预取演练：批次读 index 后读 helper。',
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) {
          return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"src/index.ts"}]}</tf-batch>');
        }
        if (call === 1) return say('<tf-read path="src/helper.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="批次预取演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const records = prefetchLedger(h);
      const batch = records.find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined, '预取批次必须落台账');
      assert.equal(batch['stored'], 1, 'tf-batch 预取源必须产出候选（修前恒 0：src.path 为空死路径）');
      // 门控命中：helper.ts 的读取被缓存服务——宿主只执行过批次内的 index.ts
      assert.deepEqual(h.executedReads, ['src/index.ts'], '门控命中的读取不再走宿主工具');
      assert.ok(h.prompts.some((p) => p.includes('HELPER-LINE-1')), '预取内容经标准观测块回灌');
      assert.ok(records.some((d) => d['event'] === 'hit'), '命中台账在位');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-6 / S3-9：预取窗口被非 normal 档 / 不发请求的装配白烧
// ---------------------------------------------------------------------------

describe('R1 修复 S2-6/S3-9：预取窗口不在非 normal 档与收束装配白烧', () => {
  // R2 S3-2 口径修订：pushUserTask 现已清空 #prefetchHits 并落 dropped task-boundary 台账
  //（跨任务旧 hits 指针块 = 泄漏）。预算档位单调不回落 → deferred hits 不再有跨任务
  // normal 交付点，S2-6 的"同任务下一次 normal 发送装配"交付形态随之收敛为"任务边界
  // 如实落台账丢弃"；本用例验证：非 normal 档零指针注入、收束装配不清窗口、任务边界
  // 落台账丢弃、新任务零旧指针块。跨任务泄漏专测见 test/v085-r2-fixes.test.ts E2。
  it('F1. high-only 档命中 → 无指针块 + 台账 deferred；收束装配不清 hits；任务边界落台账丢弃', async () => {
    const h = makeHarness({
      task: '预算档演练：读 index 后读 helper。',
      files: FILES,
      config: { speculativePrefetch: { enabled: true }, budgetTokens: 1_000 },
      script: (call) => {
        if (call === 0) return sayWithUsage('<tf-read path="src/index.ts" id="r1"/>', 800); // 请求 2 前 spent=830 → high-only
        if (call === 1) return sayWithUsage('<tf-read path="src/helper.ts" id="r2"/>', 50); // high-only 档命中
        if (call === 2) return say('<tf-final id="f1" summary="任务一完成：helper 已核对。"/>'); // 收束装配（不发请求）
        if (call === 3) return say('<tf-read path="src/helper.ts" id="r3"/>'); // 任务二 normal
        return say('<tf-final id="f2" summary="任务二完成：预算已重置。"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'completed');
      const records1 = prefetchLedger(h);
      assert.ok(records1.some((d) => d['event'] === 'deferred' && d['reason'] === 'level'),
        'high-only 档的装配必须落 deferred 台账（窗口留置）');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:prefetch')), '非 normal 档零指针块注入');
      assert.deepEqual(h.executedReads, ['src/index.ts'], 'high-only 档的读取仍被预取服务（不执行宿主工具）');
      // S3-9：任务一以 final 收束（最后的装配不发请求）——hits 不被白烧
      assert.ok(!records1.some((d) => d['event'] === 'drop'), '窗口未被消耗（无 drop；S3-9：收束装配不清 hits）');
      // R2 S3-2：任务边界如实落台账丢弃 deferred hits（不再跨任务滞留/泄漏）
      h.driver.pushUserTask('任务二：预算已重置，再核对一次 helper。');
      assert.ok(prefetchLedger(h).some((d) => d['event'] === 'dropped' && d['reason'] === 'task-boundary'),
        '任务边界必须落 dropped task-boundary 台账');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:prefetch')),
        '任务二不得出现旧任务的指针块（S3-2：跨任务泄漏已修）');
      assert.deepEqual(h.executedReads, ['src/index.ts', 'src/helper.ts'],
        '任务二的 helper 读取正常执行（旧 hits 已在任务边界如实丢弃）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-8：tf-batch 无去重（同内容重声明整块重注入）
// ---------------------------------------------------------------------------

describe('R1 修复 S3-8：tf-batch 同内容重声明压成引用块', () => {
  it('G1. 同内容两次声明 → 第二次注入为 dedup 引用块；改文件后再声明 → 照常全文', async () => {
    const h = makeHarness({
      task: '批次去重演练：读 a.txt 两次，改写后再读一次。',
      files: { 'a.txt': 'V1\n' },
      script: (call) => {
        if (call === 0) return say('<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"a.txt"}]}</tf-batch>');
        if (call === 1) return say('<tf-batch id="b2">{"ops":[{"tool":"tf-read","path":"a.txt"}]}</tf-batch>');
        if (call === 2) return say('<tf-write path="a.txt" id="w1">V2</tf-write>');
        if (call === 3) return say('<tf-batch id="b3">{"ops":[{"tool":"tf-read","path":"a.txt"}]}</tf-batch>');
        return say('<tf-final id="f1" summary="批次去重演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // b1：首注入 = 全文
      const b1Block = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b1 ops=')).find((b) => b !== null);
      assert.ok(b1Block !== null && b1Block.includes('V1'), '首声明全文注入');
      // b2：同内容重声明 → 引用块（不重灌全文；命令照常执行）
      const b2Line = h.prompts.map((p) => /\[tf-stream:observation batch=b2[^\n]*/.exec(p)?.[0] ?? null).find((s) => s !== null && s !== undefined);
      assert.ok(b2Line !== null, 'b2 批次块必须出现在请求中');
      assert.ok(b2Line!.includes('dedup=b1'), '引用块指涉首注入批次 b1');
      assert.ok(b2Line!.includes('tf-peek'), '引用块带取回指引');
      assert.ok(!b2Line!.includes('V1'), '引用块不重灌正文');
      assert.ok(!b2Line!.includes('status=ok'), '引用块不携带投影正文');
      // b3：内容已变（V2）→ 哈希不同 → 照常全文
      const b3Block = h.prompts.map((p) => blockIn(p, '[tf-stream:observation batch=b3 ops=')).find((b) => b !== null);
      assert.ok(b3Block !== null && b3Block.includes('V2'), '内容真变后照常全文注入');
      assert.ok(!b3Block!.includes('dedup='), '内容变化不进 dedup 引用块');
    } finally {
      h.cleanup();
    }
  });
});
