// test/v063-repeat-observation.test.ts —— v0.6.3（R45 成本轮）内容级重复观测去重
//
// 背景（smoke12 真机证据）：lb2 的 context.txt（2562 行 / 150KB）被模型连续 9 次无参 tf-read；
// smoke12 全程 32 次工具调用里 9 条结果逐字节重复（占结果字符 83%），该题 thinking 97k 字符
// / 输出 24k tokens = 301% lean；smoke11 同题 108%。同一段正文重复进上下文不改变任何事实。
//
// 去重口径：内容指纹（sha256 前 16 位）在**任务内**只回灌一次；重复观测只发一行指针
// （首发请求号 / 首发句柄 / 行数与字符数），模型要局部再看就按 handle 走 tf-peek。
// 只登记"整段正文真的进了上下文"的形态（预览 / 索引 / 截断不登记）；压缩、段边界、任务边界清账。
//
// 说明：读取面本来就有一条 span 账本通道（同路径同句柄 → [unchanged] 一行）。本机制是
// **内容身份**通道，覆盖 span 账本覆盖不到的情形：非读取类成段结果（bash / grep 输出）、
// 换句柄后的同正文、幂等重发回灌。两条通道的不变量相同：整段正文只注入一次。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } } as Chunk);
const say = (t: string): readonly Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: `${t}\n` } as Chunk, stop()];

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  driver: SingleStreamDriver;
  wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }>;
  ledger: LedgerRecord[];
  sandboxDir: string;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  streams: Array<Array<unknown>>;
  files: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  /** bash 步骤的旁路副作用（模拟文件被改写）；返回值 = 命令输出。 */
  onBash?: (sandboxDir: string) => string;
}

function makeHarness(opts: HarnessOpts): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-repeat-obs-'));
  for (const [name, content] of Object.entries(opts.files)) writeFileSync(join(sandboxDir, name), content, 'utf8');
  const wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }> = [];
  const ledger: LedgerRecord[] = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wireRequests.length, opts.streams.length - 1);
      wireRequests.push({
        ...options,
        contentTexts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')),
      });
      return normalizeStreamShim((async function* () { for (const c of opts.streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'read') {
          // 从沙箱实际读盘：R2 要在命令之间改写文件，静态 map 会看不到新内容。
          const rel = String(args['file_path'] ?? '');
          let content = '(missing)';
          try {
            content = readFileSync(join(sandboxDir, rel), 'utf8');
          } catch {
            content = '(missing)';
          }
          return { callId: c.id, result: { content: [{ type: 'text', text: content }], isError: false } };
        }
        if (c.name === 'bash' || c.name === 'pwsh' || c.name === 'sh') {
          const text = opts.onBash?.(sandboxDir) ?? 'ok';
          return { callId: c.id, result: { content: [{ type: 'text', text }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
    }),
    onToolSettled: () => {},
  };
  const config: StreamDriverConfig = {
    provider: 'mock', model: 'mock-repeat', streamIdleTimeoutMs: 30_000,
    maxSteps: 16, requireFinal: true, projectDir: sandboxDir,
    ...opts.config,
  };
  const driver = new SingleStreamDriver(ports, config);
  driver.attachLedger({ record: (type, data) => ledger.push({ type, data }) });
  driver.pushUserTask(opts.task);
  return { driver, wireRequests, ledger, sandboxDir, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

const MARK = 'UNIQUE-TAIL-MARKER-7788';
const bigFile = (): string => `HEAD\n${'q'.repeat(24_000)}\n${MARK}`;

/** 全部线格式请求拼接（按请求边界分隔）。 */
function allWire(h: Harness): string {
  return h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n===\n');
}

/** 最后一个请求里出现的次数——历史单调追加，重复注入会在末尾再出现一次。 */
function countInLast(h: Harness, needle: string): number {
  const last = h.wireRequests[h.wireRequests.length - 1]!.contentTexts.join('\n');
  return last.split(needle).length - 1;
}

// ---------------------------------------------------------------- R1 重复整读

test('R1. 同一文件重复读取 → 正文只注入一次，第二次只给去重提示', async () => {
  const h = makeHarness({
    task: '重复读取演练。',
    files: { 'context.txt': bigFile() },
    streams: [
      say('读文件。\n<tf-read path="context.txt" id="r1"/>'),
      say('再读一遍。\n<tf-read path="context.txt" id="r2"/>'),
      say('<tf-final id="f1" summary="完成：重复读取已去重，答案原文 42。"/>'),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const wire = allWire(h);
    // 读取面有两条去重通道：同路径同句柄的 span 账本（[unchanged]）+ v0.6.3 的内容指纹。
    // 两者任一命中都满足同一不变量：整段正文只注入一次。
    assert.ok(wire.includes('[unchanged]') || wire.includes('同一段正文已在 req#'), '重复读取必须给去重提示（不得静默重灌）');
    assert.equal(countInLast(h, MARK), 1, `末请求里正文只能有一份（实际 ${countInLast(h, MARK)} 份）`);
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------- R2 内容变化 → 照常回灌

test('R2. 文件被改写后再读 → 内容指纹变了，照常完整回灌（去重不得掩盖新内容）', async () => {
  const NEW_MARK = 'REWRITTEN-TAIL-MARKER-9900';
  const h = makeHarness({
    task: '改写后重读演练。',
    files: { 'context.txt': bigFile() },
    onBash: (dir) => {
      writeFileSync(join(dir, 'context.txt'), `${'r'.repeat(24_000)}\n${NEW_MARK}`, 'utf8');
      return 'rewritten';
    },
    streams: [
      say('读文件。\n<tf-read path="context.txt" id="r1"/>'),
      say('改一下。\n<tf-bash id="b1" cmd="rewrite"/>'),
      say('再读。\n<tf-read path="context.txt" id="r2"/>'),
      say('<tf-final id="f1" summary="完成：改写后的内容已回灌，答案原文 42。"/>'),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const wire = allWire(h);
    assert.ok(wire.includes(NEW_MARK), '改写后的内容必须完整回灌');
    assert.ok(!wire.includes('同一段正文已在 req#'), '内容变了不该走内容级去重');
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------- R3 小结果不去重

test('R3. 小于阈值的小结果重复出现照常注入（指针换噪声不划算）', async () => {
  const h = makeHarness({
    task: '小结果重复演练。',
    files: { 'a.txt': 'tiny' },
    onBash: () => 'No matches found',
    streams: [
      say('<tf-bash id="b1" cmd="grep-x"/>'),
      say('<tf-bash id="b2" cmd="grep-y"/>'),
      say('<tf-final id="f1" summary="完成：小结果照常，答案原文 42。"/>'),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(countInLast(h, 'No matches found') >= 2, `小结果两次都要注入，末请求实际 ${countInLast(h, 'No matches found')} 份`);
    assert.ok(!allWire(h).includes('同一段正文已在 req#'), '小结果不得触发去重指针');
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------- R5 非读取类结果去重

test('R5. 非读取类成段结果重复（bash 同输出）→ 第二次只发指针，正文不重复占上下文', async () => {
  const BIGOUT = `noise\n${'x'.repeat(3000)}\nTAILBIG-5150`;
  const h = makeHarness({
    task: '重复命令输出演练。',
    files: { 'a.txt': 'tiny' },
    onBash: () => BIGOUT,
    streams: [
      say('<tf-bash id="b1" cmd="run-one"/>'),
      say('<tf-bash id="b2" cmd="run-two"/>'),
      say('<tf-final id="f1" summary="完成：重复输出已去重，答案原文 42。"/>'),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(allWire(h).includes('同一段正文已在 req#'), '重复的成段输出应给去重指针');
    assert.equal(countInLast(h, 'TAILBIG-5150'), 1, `正文只能有一份（实际 ${countInLast(h, 'TAILBIG-5150')} 份）`);
    const cache = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache').map((r) => r.data as Record<string, unknown>);
    assert.ok(cache.some((d) => d['cause'] === 'repeat-observation'), '去重必须记账（不静默）');
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------- R4 指针可取回

test('R4. 去重后按句柄 tf-peek 仍可取回正文（句柄不被记账污染）', async () => {
  const h = makeHarness({
    task: '去重后取回演练。',
    files: { 'context.txt': bigFile() },
    streams: [
      say('读文件。\n<tf-read path="context.txt" id="r1"/>'),
      say('再读一遍。\n<tf-read path="context.txt" id="r2"/>'),
      say('取头部行段。\n<tf-peek handle="obs:read:r2@v1" from_line="1" to_line="2"/>'),
      say('<tf-final id="f1" summary="完成：句柄可取回，答案原文 42。"/>'),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(allWire(h).includes('HEAD'), '重复读取的句柄必须仍能取回正文（不得被记成已投递）');
  } finally { h.cleanup(); }
});
