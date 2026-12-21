// test/v086-r3-fixes.test.ts —— R3 收口审查修复（7 项）的驱动级验证
//
// 覆盖（对应审查编号；对照组 = 旧行为副本 cb0c77d，关键断言必须失败，证据见修复报告）：
//   S2-A（A 组）：#collectIssues 不再「收集即上报」——新失败 + 撞 stepLimit + 收束期
//     同 key 已不可用 → ending break 不发请求；下一回合恢复后该失败块出现在请求中
//     （旧行为：装配期已登记 #reportedIssues，该失败本会话永不可见，不变量 3）；
//   S2-B（B 组）：#consumePrefetch 命中判定两侧 resolve 后比较（声明路径按工具解析根
//     sessionCwd resolve、缓存键按 projectDir 根 resolve）——sessionCwd ≠ projectDir 时
//     声明 path="a.ts" 不再假命中缓存键 'a.ts'（=projectDir/a.ts），照常执行读到
//     sessionCwd 下的真实内容（旧行为：把错文件当 tf-read 结果注入）；
//   S3-C：willSend=true 死代码删除——行为保持型（commit 延迟机制成为唯一路径），
//     无独立断言，由 H1（v085 S3-5）与全量回归守护；
//   S3-D（D 组）：#strayCloseNudge/#reasoningNudge 置 null 延迟进 commit——收束 break
//     时纠错块留到下一发送装配（旧行为：块被丢弃但纠错已被消费，永不注入）；
//   S3-E（E 组）：#receipts 会话级有界（200 条，超限淘汰最旧 + 台账）；unknown-receipt
//     文案与实际行为一致（「不存在或已被淘汰」）；
//   S3-F（F 组）：#resultStoreBlocks 只存小字段引用，块经落盘文件重读重渲染——
//     字节与首存一致 + tool-result-stored 台账不重复（行为保持型：字节面新旧等价）；
//   S3-G（G 组）：win32 大小写归一——写失效（G1）与命中消费（G2）两侧比较前统一
//     case 归一（posix 大小写敏感，跳过）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { renderStoredResult, RESULT_STORE_DEFAULTS } from '../src/kernel/result-store.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const reasoning = (t: string): Chunk => ({ type: 'reasoning-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  driver: SingleStreamDriver;
  /** 会话工作区根（projectDir） */
  root: string;
  prompts: string[];
  ledger: LedgerRecord[];
  /** 宿主 read 类工具实际执行的相对路径 */
  executedReads: string[];
  /** 宿主 bash 工具实际执行的命令 */
  executedBash: string[];
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  script: Script;
  files: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  /** 会话工作目录 = root 下相对子目录（≠ projectDir 时工具相对路径按它解析；宿主 mock 同基准） */
  sessionCwdRel?: string;
  /** 宿主 bash 工具的返回正文（S3-F） */
  bashOutput?: (command: string) => string;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v086-r3fix-'));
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
  const executedBash: string[] = [];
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
            const rel = String(args['file_path'] ?? '');
            const file = join(toolRoot, rel);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, String(args['content'] ?? ''), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
          }
          if (c.name === 'bash' || c.name === 'pwsh') {
            const command = String(args['command'] ?? '');
            executedBash.push(command);
            const out = opts.bashOutput !== undefined ? opts.bashOutput(command) : `ok:bash ${command}`;
            return { callId: c.id, result: { content: [{ type: 'text', text: out }], isError: false } };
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
      advertiseToolCalls: () => undefined,
      repairToolCall: () => undefined,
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
  const h: Harness = { driver, root, prompts, ledger, executedReads, executedBash, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  return h;
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const prefetchLedger = (h: Harness): Array<Record<string, unknown>> => ledgerOf(h, 'plugin:tf-agent/prefetch');
const cacheLedger = (h: Harness): Array<Record<string, unknown>> => ledgerOf(h, 'plugin:tf-agent/cache');

/** 找到包含指定块头行起头的整块文本（到下一个 [tf-stream: 块头或结尾）。 */
function blockIn(prompt: string, headerPrefix: string): string | null {
  const at = prompt.indexOf(headerPrefix);
  if (at === -1) return null;
  const next = prompt.indexOf('\n[tf-stream:', at + 1);
  return next === -1 ? prompt.slice(at) : prompt.slice(at, next + 1);
}

// ---------------------------------------------------------------------------
// S2-A：#collectIssues「收集即上报」漏掉延迟提交纪律
// ---------------------------------------------------------------------------

describe('R3 修复 S2-A：新失败撞墙收束不吞错误块（下一回合恢复后照常注入）', () => {
  // 场景：maxSteps=2。第 3 步（call2）声明一条失败读 + 撞 stepLimit + 收束期同 key
  // 已不可用（第 2 步已用掉 closeOut）→ ending break，不发请求。旧行为：装配收集时即
  // 登记 #reportedIssues → 该失败本会话永不可见（不变量 3）。新行为：登记随确认发送
  // 延迟 → 下一回合首个发送装配注入该失败块。
  it('A1. 收束 break 吞掉的失败块在任务二首装配注入', async () => {
    const h = makeHarness({
      task: '步限演练：逐步读 a、b，最后读一个不存在的文件。',
      files: { 'a.txt': 'AAA-CONTENT\n', 'b.txt': 'BBB-CONTENT\n' },
      config: { maxSteps: 2 },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>'); // 第 2 步撞墙 → closeOut 一次
        if (call === 2) return say('<tf-read path="missing.txt" id="r3"/>'); // 新失败 + 撞墙 + closeOut 已用 → ending
        if (call === 3) return say('继续处理。'); // 任务二：prose，重入发送（错误块随本装配 commit）
        return say('<tf-final id="f1" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'blocked', '回合以 blocked 收束（撞墙 + 收束期同 key 已不可用）');
      // 任务一的三个请求（r1/r2/closeOut）都不含该失败块（失败发生在最后一个流之后）
      const task1Prompts = h.prompts.slice(0, 3);
      assert.ok(!task1Prompts.some((p) => p.includes('[tf-stream:error id=r3')),
        '收束 break 不发送：失败块未进任何任务一请求');
      // 任务二续跑：#reportedIssues 未被装配消费 → 失败块照常注入（结果可见，不变量 3）
      h.driver.pushUserTask('任务二：续跑收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error id=r3')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null,
        '任务二必须注入任务一被收束装配吞掉的失败块（S2-A：登记随确认发送延迟）');
      assert.ok(errorBlock!.includes('cmd=tf-read'), '错误块带命令名');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2-B：#consumePrefetch 键比较缺根对齐（sessionCwd ≠ projectDir）
// ---------------------------------------------------------------------------

describe('R3 修复 S2-B：预取命中判定两侧 resolve 后比较（错根不再假命中）', () => {
  // 场景：sessionCwd=sub。模型读 sub/src/index.ts（import '../../a'）→ 预取候选归一到
  // projectDir 相对 'a.ts'（= projectDir/a.ts，内容 ROOT-A-CONTENT）。随后模型声明
  // <tf-read path="a.ts">（按工具解析根 = sub/a.ts，内容 SUB-A-CONTENT）。旧行为：
  // normalizePrefetchKey('a.ts') 假命中缓存键 'a.ts'，把 projectDir/a.ts 的内容冒充
  // tf-read 结果注入。新行为：两侧 resolve 后不等 → 照常执行，读到 sub/a.ts 真实内容。
  it('B1. sessionCwd=sub 下声明 a.ts 不假命中根上的 a.ts（真实执行）', async () => {
    const h = makeHarness({
      task: '会话目录演练：读 index 后读 a。',
      files: {
        'sub/src/index.ts': "import '../../a';\n",
        'a.ts': 'ROOT-A-CONTENT\n',
        'sub/a.ts': 'SUB-A-CONTENT\n',
      },
      sessionCwdRel: 'sub',
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="a.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="会话目录演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 预取确实存入：缓存键 'a.ts' = projectDir/a.ts（候选根对齐，R2 S3-6 语义）
      const batch = prefetchLedger(h).find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined && batch['stored'] === 1, '预取存入 1 个候选');
      assert.ok((batch!['paths'] as string[]).includes('a.ts'), '缓存键 = projectDir 相对 a.ts');
      // 声明的 a.ts（语义 sub/a.ts）不假命中 → 真实执行
      assert.ok(h.executedReads.includes('a.ts'), '声明的读取照常执行（旧行为：假命中不执行）');
      assert.ok(h.prompts.some((p) => p.includes('SUB-A-CONTENT')), '注入的是 sub/a.ts 的真实内容');
      assert.ok(!h.prompts.some((p) => p.includes('ROOT-A-CONTENT')),
        'projectDir/a.ts 的预取内容不得冒充本次 tf-read 结果（S2-B）');
      assert.ok(!prefetchLedger(h).some((d) => d['event'] === 'hit'), '无预取命中台账');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-D：#strayCloseNudge/#reasoningNudge 装配期置 null 未 stage
// ---------------------------------------------------------------------------

describe('R3 修复 S3-D：纠错块置空随确认发送延迟（收束 break 不吞纠错）', () => {
  it('D1. 畸形闭合纠错块在收束步被丢弃后，任务二首装配注入', async () => {
    const h = makeHarness({
      task: '步限演练：逐步读 a、b，最后输出一个孤立闭合标签。',
      files: { 'a.txt': 'AAA-CONTENT\n', 'b.txt': 'BBB-CONTENT\n' },
      config: { maxSteps: 2 },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>'); // closeOut 一次
        if (call === 2) return say('收尾。\n</tf-read>\n'); // 孤立闭合 → 纠错块挂起；ending break
        if (call === 3) return say('继续处理。'); // 任务二：纠错块随本装配 commit
        return say('<tf-final id="f1" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'blocked');
      assert.ok(!h.prompts.slice(0, 3).some((p) => p.includes('无效的协议闭合标签')),
        '收束 break 不发送：纠错块未进任何任务一请求');
      h.driver.pushUserTask('任务二：续跑收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const nudgeBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error cmd=protocol]')).find((b) => b !== null) ?? null;
      assert.ok(nudgeBlock !== null,
        '任务二必须注入任务一被收束装配吞掉的畸形闭合纠错块（S3-D：置空延迟进 commit）');
    } finally {
      h.cleanup();
    }
  });

  it('D2. 思考通道违规纠错块在收束步被丢弃后，任务二首装配注入', async () => {
    const h = makeHarness({
      task: '步限演练：逐步读 a、b，最后在思考通道里写命令。',
      files: { 'a.txt': 'AAA-CONTENT\n', 'b.txt': 'BBB-CONTENT\n' },
      config: { maxSteps: 3 },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>'); // closeOut 一次
        // 思考通道命中 <tf- → 一次性纠错块挂起；ending break
        if (call === 2) return [reasoning('<tf-read path="x.ts"/>'), text('在思考里写了命令。\n'), stop()];
        if (call === 3) return say('<tf-read path="a.txt" id="r4"/>'); // 任务二：纠错块随本装配 commit
        return say('<tf-final id="f1" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'blocked');
      assert.ok(!h.prompts.slice(0, 3).some((p) => p.includes('kind=protocol-error:reasoning-channel')),
        '收束 break 不发送：思考通道纠错块未进任何任务一请求');
      h.driver.pushUserTask('任务二：续跑收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const nudgeBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error kind=protocol-error:reasoning-channel]')).find((b) => b !== null) ?? null;
      assert.ok(nudgeBlock !== null,
        '任务二必须注入任务一被收束装配吞掉的思考通道纠错块（S3-D）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-E：#receipts 会话级有界 + unknown-receipt 文案一致
// ---------------------------------------------------------------------------

describe('R3 修复 S3-E：回执表 200 条上限（淘汰最旧 + 台账）与文案一致', () => {
  it('E1. 205 条回执 → 最旧 5 条被淘汰（台账）；receipt:1 取回给「不存在或已被淘汰」', async () => {
    const N = 205;
    let batch = '';
    for (let i = 1; i <= N; i += 1) {
      batch += `<tf-write path="f${i}.txt" id="w${i}">R${i}</tf-write><tf-read path="f${i}.txt" id="r${i}"/>`;
    }
    const h = makeHarness({
      task: '回执表演练：批量自写回验后取回最早与最晚的回执。',
      files: {},
      config: { selfReadFeedback: 'receipt' },
      script: (call) => {
        if (call === 0) return say(batch);
        if (call === 1) return say('<tf-peek handle="receipt:1" id="p1"/><tf-peek handle="receipt:205" id="p2"/>');
        return say('<tf-final id="f1" summary="回执表演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 淘汰台账：205 - 200 = 5 条最旧回执被淘汰
      const trimmed = cacheLedger(h).filter((d) => d['cause'] === 'receipt-table-trimmed');
      assert.equal(trimmed.length, 5, '超限淘汰 5 条最旧回执（旧行为：会话级无界，0 条）');
      assert.deepEqual(trimmed.map((d) => d['receipt']), [1, 2, 3, 4, 5], '淘汰的是最旧（插入序）的 5 条');
      // receipt:1 已被淘汰 → 取回给「不存在或已被淘汰」（文案与实际行为一致）
      const staleBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:peek handle=receipt:1 lines')).find((b) => b !== null) ?? null;
      assert.ok(staleBlock !== null, 'receipt:1 的取回块存在');
      assert.ok(staleBlock!.includes('不存在或已被淘汰'),
        'unknown-receipt 文案 = 不存在或已被淘汰（旧行为文案与实际行为不符）');
      // receipt:205 仍在表内 → 正常取回（命中路径有 command 台账 receipt=205；淘汰路径无台账）
      const cmdLedger = ledgerOf(h, 'plugin:tf-agent/command');
      const p2 = cmdLedger.find((d) => d['cmdId'] === 'p2');
      assert.ok(p2 !== undefined && p2['receipt'] === 205, '最晚回执 receipt:205 仍可取回（命中路径台账）');
      const p1 = cmdLedger.find((d) => d['cmdId'] === 'p1');
      assert.ok(p1 === undefined, '被淘汰的 receipt:1 走 unknown-receipt（无命中台账）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-F：#resultStoreBlocks 只存小字段引用（块经落盘文件重读重渲染，字节一致）
// ---------------------------------------------------------------------------

describe('R3 修复 S3-F：落盘块缓存改小字段引用（重渲染字节一致，台账不重复）', () => {
  const bigBash = (): string => {
    const lines: string[] = [];
    for (let i = 0; i < 800; i += 1) lines.push(`BASHOUT-${String(i).padStart(4, '0')}`);
    return lines.join('\n'); // ≈ 10.4k 字符 > resultStore.thresholdChars 8192
  };
  it('F1. 收束丢弃的落盘块在任务二首装配经文件重读重渲染（字节一致、不重复落盘）', async () => {
    const h = makeHarness({
      task: '步限演练：逐步读 a、b，最后跑一条大输出命令。',
      files: { 'a.txt': 'AAA-CONTENT\n', 'b.txt': 'BBB-CONTENT\n' },
      config: { maxSteps: 3 },
      bashOutput: () => bigBash(),
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>'); // closeOut 一次
        if (call === 2) return say('<tf-bash cmd="gen" id="x1"/>'); // 大输出落盘；ending break 丢弃块
        if (call === 3) return say('<tf-read path="a.txt" id="r4"/>'); // 任务二：缓存命中路径（文件重读重渲染）
        return say('<tf-final id="f1" summary="任务二完成"/>');
      },
    });
    try {
      const reason1 = await h.driver.runTurn();
      assert.equal(reason1.kind, 'blocked');
      // 任务一：落盘恰好一次（tool-result-stored 台账一条），块被收束丢弃
      const storedEvents = cacheLedger(h).filter((d) => d['cause'] === 'tool-result-stored');
      assert.equal(storedEvents.length, 1, '落盘恰好一次');
      assert.ok(!h.prompts.slice(0, 3).some((p) => p.includes('BASHOUT-0000')), '收束 break 不发送');
      // 任务二：同一句柄跨装配 → 小字段引用缓存命中 → 从落盘文件重读重渲染
      h.driver.pushUserTask('任务二：续跑收束。');
      const reason2 = await h.driver.runTurn();
      assert.equal(reason2.kind, 'completed');
      const storedBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation handle=obs:bash:')).find((b) => b !== null) ?? null;
      assert.ok(storedBlock !== null, '任务二注入落盘指针块');
      const header = /\[tf-stream:observation handle=(\S+) key=(\S+) store=(\S+) lines=(\d+) bytes=(\d+)\]/.exec(storedBlock!);
      assert.ok(header !== null, '块头含 store/lines/bytes 字段');
      const [, handle, key, store] = header!;
      // 字节一致断言：注入块与「同参数 + 落盘文件原文」的渲染逐字节相等（S3-F 的核心：
      // 缓存不再驻留整块，块字节经文件重读重渲染保持与首存一致）
      const fileText = readFileSync(join(h.root, store), 'utf8');
      const expected = renderStoredResult({
        handle,
        key,
        store,
        text: fileText,
        previewLines: RESULT_STORE_DEFAULTS.previewLines,
        previewChars: RESULT_STORE_DEFAULTS.previewChars,
      });
      assert.equal(storedBlock, expected, '重渲染块与首存逐字节一致');
      assert.ok(storedBlock!.includes('BASHOUT-0000'), '预览头部完好');
      // 台账不重复：缓存命中不再写盘/不再记 tool-result-stored
      const storedAfter = cacheLedger(h).filter((d) => d['cause'] === 'tool-result-stored');
      assert.equal(storedAfter.length, 1, '跨装配幂等：不重复落盘/台账');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3-G：win32 大小写归一（失效与命中两侧；posix 大小写敏感 → 跳过）
// ---------------------------------------------------------------------------

describe('R3 修复 S3-G：预取路径比较 win32 case 归一', () => {
  const win32Only = process.platform !== 'win32' ? 'posix 大小写敏感，路径等价不成立' : false;
  // G1（失效侧）：缓存键 'Sub/b.ts'（来自读 'Sub/index.ts' 的 import './b'），随后写
  // 'sub/b.ts'（小写目录）。win32 NTFS 同文件 → 必须失效；旧行为逐字符比较 → 漏失效。
  it('G1. 写路径与缓存键仅大小写不同 → 失效台账 + 读到新内容', { skip: win32Only }, async () => {
    const h = makeHarness({
      task: '大小写演练：读 index、改写 b、再读 b。',
      files: { 'Sub/index.ts': "import './b';\n", 'Sub/b.ts': 'B-OLD\n' },
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="Sub/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-write path="sub/b.ts" id="w1">B-NEW</tf-write>');
        if (call === 2) return say('<tf-read path="sub/b.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="大小写演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const batch = prefetchLedger(h).find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined && (batch['paths'] as string[]).includes('Sub/b.ts'),
        '预取缓存键保留声明大小写 Sub/b.ts');
      // S3-G 核心（对照组红点）：写 'sub/b.ts' 失效 'Sub/b.ts'（win32 case 归一后绝对路径相等）
      const invalidated = prefetchLedger(h).find((d) => d['event'] === 'invalidated') as Record<string, unknown> | undefined;
      assert.ok(invalidated !== undefined, '大小写不同的写必须失效预取缓存（旧行为：逐字符比较漏失效）');
      assert.equal(invalidated!['path'], 'Sub/b.ts');
      assert.equal(invalidated!['reason'], 'written');
      // 失效后的读取真实执行，读到写入后的新内容（写序不破）
      assert.ok(h.executedReads.includes('sub/b.ts'), '写后的读取真实执行');
      assert.ok(h.prompts.some((p) => p.includes('B-NEW')), '读到写入后的新内容');
    } finally {
      h.cleanup();
    }
  });

  // G2（命中侧）：缓存键 'Sub/b.ts'，声明读 'sub/b.ts'（仅大小写不同）。win32 同文件
  // → 命中（省一次执行）；旧行为 normalizePrefetchKey 字符串比较 → miss。
  it('G2. 声明读取与缓存键仅大小写不同 → 命中预取（不执行宿主工具）', { skip: win32Only }, async () => {
    const h = makeHarness({
      task: '大小写演练：读 index 后以小写路径读 b。',
      files: { 'Sub/index.ts': "import './b';\n", 'Sub/b.ts': 'B-OLD\n' },
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="Sub/index.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="sub/b.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="大小写演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const hit = prefetchLedger(h).find((d) => d['event'] === 'hit') as Record<string, unknown> | undefined;
      assert.ok(hit !== undefined, '大小写不同的声明读取命中预取缓存（旧行为：字符串比较 miss）');
      assert.equal(hit!['path'], 'Sub/b.ts');
      assert.ok(!h.executedReads.includes('sub/b.ts'), '命中读取不走宿主工具执行');
      assert.ok(h.prompts.some((p) => p.includes('B-OLD')), '注入的是预取缓存内容（同文件，win32）');
      assert.ok(h.prompts.some((p) => p.includes('[tf-stream:prefetch hits=1]')), '指针块注入');
    } finally {
      h.cleanup();
    }
  });
});
