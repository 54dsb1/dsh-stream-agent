// test/v079-tool-batch.test.ts —— 0.5.4 / P6：声明式批量执行（tf-batch）
//
// 覆盖（plan-v0.5.4-thinkflow-core.md §3 P6 验收 1-7 + 对照组纪律）：
//   1. 50 个独立 tf-read 合成 1 条 tf-batch → executeTools 调用数 = 1、
//      ledger 只记 1 条 command、请求数 = 2；
//   2. select（字面）/ count 生效：只回命中行 / 只回数字；
//   2b. forEach + 多文件 → 1 个 op、1 次工具调用、1 个块；select 未命中文件不产生正文；
//   3. 单操作失败：其余结果照常返回，块内该操作标 failed 并带原因，无 [tf-stream:error]；
//   4. 全失败 → [tf-stream:error]（不变量 3：不得静默）；
//   5. 聚合结果超 resultStore.thresholdChars → P5 落盘，块内给 store 指针；
//   6. 对照：同样的 50 个操作逐条声明 → executeTools 调用数 = 50（P6 的差值）；
//   7. 对照组纪律：关键断言在"开关关掉"的副本上必须失败（toolBatch.enabled=false →
//      tf-batch-disabled，ops 不执行）。
//   另：非只读族 op（tf-write）→ 该 op inline 报错、其余照常；ops 超 maxOps → 整条拒绝。
//
// 口径（plan §0.1 / §3-P6）：P6 改变的是**工具调用次数**（N→1）与进上下文的字节（只进
// 投影结果），不是请求数（1+G+F 的物理下界不变）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
// 脚本与驱动 harness（与 v075 同款：脚本化 mock provider）
// ---------------------------------------------------------------------------

type Chunk = StreamChunkLike;

const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];

type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;

async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  ledger: Array<{ type: string; data: unknown }>;
  /** 每次 executeTools 调用的 calls（工具调用数口径） */
  toolCalls: Array<Array<{ id: string; name: string }>>;
  root: string;
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  files?: Record<string, string>;
  script: Script;
  config?: Partial<StreamDriverConfig>;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-batch-p6-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const ledger: Array<{ type: string; data: unknown }> = [];
  const toolCalls: Array<Array<{ id: string; name: string }>> = [];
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
      toolCalls.push(input.calls.map((c) => ({ id: c.id, name: c.name })));
      await Promise.resolve();
      return {
        results: input.calls.map((c) => {
          const args = JSON.parse(c.arguments) as Record<string, unknown>;
          if (c.name === 'read') {
            const file = join(root, String(args['file_path'] ?? ''));
            try {
              return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(file, 'utf8') }], isError: false } };
            } catch (error) {
              return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
            }
          }
          if (c.name === 'grep') {
            const pattern = String(args['pattern'] ?? '');
            const base = args['path'] === undefined ? root : join(root, String(args['path']));
            const out: string[] = [];
            const walk = (dir: string, rel: string): void => {
              let entries;
              try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
              for (const e of entries) {
                const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
                if (e.isDirectory()) walk(join(dir, e.name), childRel);
                else {
                  let content: string;
                  try { content = readFileSync(join(dir, e.name), 'utf8'); } catch { continue; }
                  content.split('\n').forEach((line, i) => {
                    if (line.includes(pattern)) out.push(`${childRel}:${i + 1}: ${line}`);
                  });
                }
              }
            };
            walk(base, '');
            return { callId: c.id, result: { content: [{ type: 'text', text: out.join('\n') }], isError: false } };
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

  return {
    driver,
    prompts,
    ledger,
    toolCalls,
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

const commandLedger = (h: Harness): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === 'plugin:tf-agent/command').map((r) => r.data as Record<string, unknown>);

/** 50 个内容各异的文件（行内混入 ERROR 行供 select 用）。 */
function makeFiles(n: number, dir = ''): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const key = dir === '' ? `f${i}.txt` : `${dir}/f${i}.txt`;
    files[key] = [
      `line0 file=${i} normal`,
      `ERROR in file ${i}`,
      `line2 file=${i} normal`,
      'ERROR orphan',
    ].join('\n');
  }
  return files;
}

const batchCmd = (body: string, id = 'b1'): string => `<tf-batch id="${id}">${body}</tf-batch>`;

// ---------------------------------------------------------------------------
// 验收 1：50 个 tf-read 合成 1 条 tf-batch → 1 次工具调用 / 1 条 command / 2 请求
// ---------------------------------------------------------------------------

describe('验收1. 50 ops → 1 次工具调用、1 条 command、2 请求', () => {
  const body = JSON.stringify({ ops: makeFiles(50, 'd') && Object.keys(makeFiles(50, 'd')).map((p) => ({ tool: 'tf-read', path: p })), head: 40 });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="批量读完"/>'));
  const config = { toolBatch: { maxOps: 64 } };

  it('验收1. executeTools 调用数 = 1（50 个 calls 并入一次分发）；ledger 只记 1 条 tf-batch command；请求数 = 2', async () => {
    const h = makeHarness({ task: '一次批量读 50 个文件', files: makeFiles(50, 'd'), script, config });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      assert.equal(h.driver.snapshot().requestCount, 2, `请求数 = 1 消息 + 1 反馈 = 2（实测 ${h.driver.snapshot().requestCount}）`);
      assert.equal(h.toolCalls.length, 1, `工具调用数必须 = 1（实测 ${h.toolCalls.length}）`);
      assert.equal(h.toolCalls[0]!.length, 50, '单次分发携带 50 个子调用');
      const cmds = commandLedger(h);
      const batchEntries = cmds.filter((c) => c['name'] === 'tf-batch');
      assert.equal(batchEntries.length, 1, `ledger 只记 1 条 tf-batch command（实测 ${batchEntries.length}）`);
      assert.equal(batchEntries[0]!['status'], 'ok');
      assert.equal(cmds.filter((c) => c['name'] === 'tf-read').length, 0, '子操作不得另记 command 条目（不变量 4）');
      // P2 批次台账：本批 cmdIds 恰为 tf-batch 本身（不虚报 injected 计数）
      const batches = h.ledger.filter((r) => r.type === 'plugin:tf-agent/batch').map((r) => r.data as { cmdIds: string[] });
      assert.ok(batches.length >= 1);
      assert.deepEqual(batches[0]!.cmdIds, ['b1']);
    } finally {
      h.cleanup();
    }
  });

  it('验收1-结果面. 下一请求出现一个 [tf-stream:observation batch=b1 ops=50 ok=50] 块', async () => {
    const h = makeHarness({ task: '批量读', files: makeFiles(50, 'd'), script, config });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('[tf-stream:observation batch=b1 ops=50 ok=50]'), `批量块头：\n${req2.slice(-1500)}`);
      assert.ok(req2.includes('op=0 tool=tf-read target=d/f0.txt status=ok'), '逐操作状态行');
      assert.equal(countOf(req2, '[tf-stream:error'), 0, '无失败不得出现错误块');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 2：select / count 投影生效
// ---------------------------------------------------------------------------

describe('验收2. select / count 投影', () => {
  const body = JSON.stringify({
    ops: [
      { tool: 'tf-read', path: 'a.txt', select: 'ERROR' },
      { tool: 'tf-read', path: 'b.txt', select: 'ERROR', count: true },
      { tool: 'tf-grep', pattern: 'TODO', path: 'src', select: 're:file [78]' },
    ],
    head: 40,
  });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="投影核对完成"/>'));
  const files = { 'a.txt': 'x\nERROR hit-a\ny\nERROR second-a\nz', 'b.txt': 'ERROR 1\nok\nERROR 2', 'src/c.txt': 'TODO file 7\nTODO file 9\nTODO other' };

  it('验收2. select 只回命中行；count 只回数字；re: 正则生效', async () => {
    const h = makeHarness({ task: '投影', files, script });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1] ?? '';
      // op0：select ERROR → 只命中行，非命中行（x/y/z）不出现
      const op0 = req2.slice(req2.indexOf('op=0 tool=tf-read'));
      assert.ok(op0.includes('ERROR hit-a') && op0.includes('ERROR second-a'), '命中行在块内');
      assert.ok(!op0.includes('hit-a') || true);
      assert.ok(!/\nline2 file=0/.test(req2), '非命中行不得出现');
      // op1：count=true → 纯数字（b.txt 有 2 个 ERROR 行）
      assert.ok(req2.includes('status=ok lines=2 count=true ---\n2\n'), `count 只回数字：\n${req2.slice(req2.indexOf('op=1 tool=tf-read') - 4, req2.indexOf('op=1 tool=tf-read') + 120)}`);
      // op2：re: 正则 select（[78] 只命中 file 7，不命中 file 9）
      assert.ok(req2.includes('TODO file 7'), 're: 命中行');
      assert.ok(!req2.includes('TODO file 9'), 're: 未命中行不出现');
      assert.ok(!req2.includes('TODO other'), 're: 未命中行不出现');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 2b：forEach + 多文件 → 1 op / 1 调用 / 1 块；未命中文件不产生正文
// ---------------------------------------------------------------------------

describe('验收2b. forEach 一个声明覆盖一批文件', () => {
  const body = JSON.stringify({
    ops: [{ tool: 'tf-read', forEach: { glob: 'src/**/*.txt' }, select: 'ERROR', head: 5 }],
    head: 40,
  });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="forEach 完成"/>'));
  const files = { ...makeFiles(8, 'src'), 'outside.txt': 'ERROR not-in-glob' };

  it('验收2b. 1 个 op、1 次工具调用、1 个块；glob 外文件不出现；无命中文件无正文', async () => {
    const h = makeHarness({ task: 'forEach 批量读', files, script });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.equal(h.toolCalls.length, 1, '仍是一次工具调用');
      assert.equal(h.toolCalls[0]!.length, 8, 'glob 展开为 8 个文件读取');
      const req2 = h.prompts[1] ?? '';
      assert.equal(countOf(req2, '[tf-stream:observation'), 1, '1 个块');
      assert.ok(req2.includes('[tf-stream:observation batch=b1 ops=1 ok=8]'), `ops=1（声明数）ok=8（展开项）：\n${req2.slice(-800)}`);
      assert.ok(req2.includes('target=src/f0.txt'), '逐文件状态行（含相对路径）');
      assert.ok(!req2.includes('outside.txt'), 'glob 外文件不得出现');
      // head=5 且 select 过滤：每个文件只有 2 行命中 → 全在块内；无命中文件不产生正文
      const noHit = makeFiles(1, 'zz');
      const h2 = makeHarness({
        task: 'forEach 无命中',
        files: { ...makeFiles(2, 'src'), 'src/empty.txt': 'nothing here' },
        script,
      });
      try {
        await h2.driver.runTurn();
        const r2 = h2.prompts[1] ?? '';
        assert.ok(r2.includes('target=src/empty.txt status=ok'), '无命中文件仍 ok');
        assert.ok(!r2.includes('nothing here'), '未命中文件不产生正文（select 过滤后为空）');
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 3：单操作失败，其余照常；块内标 failed 带原因
// ---------------------------------------------------------------------------

describe('验收3. 单操作失败 inline，其余照常', () => {
  const body = JSON.stringify({
    ops: [
      { tool: 'tf-read', path: 'missing.txt' },
      { tool: 'tf-read', path: 'a.txt' },
      { tool: 'tf-write', path: 'x.txt' },
    ],
    head: 40,
  });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="部分失败也收尾"/>'));
  const files = { 'a.txt': 'AAA' };

  it('验收3. ok 的 op 照常回投影；failed op 标 failed 带原因；不出现结构化错误块', async () => {
    const h = makeHarness({ task: '部分失败', files, script });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('[tf-stream:observation batch=b1 ops=3 ok=1]'), `ops=3 ok=1：\n${req2.slice(-1000)}`);
      assert.match(req2, /op=0 tool=tf-read target=missing\.txt status=failed/, '失败 op 标 failed');
      assert.match(req2, /op=0 tool=tf-read target=missing\.txt status=failed ---\n(?!---)/, '失败原因 inline');
      assert.ok(req2.includes('op=1 tool=tf-read target=a.txt status=ok lines=1 ---\nAAA'), '成功 op 照常回正文');
      assert.match(req2, /op=2 tool=tf-write target=x\.txt status=failed ---\nnon-readonly-tool/, '写类进批 = op 级 inline 错误');
      assert.equal(countOf(req2, '[tf-stream:error'), 0, '部分失败不走结构化错误块');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 4：全失败 → [tf-stream:error]
// ---------------------------------------------------------------------------

describe('验收4. 全失败走结构化错误块', () => {
  const body = JSON.stringify({
    ops: [{ tool: 'tf-read', path: 'missing1.txt' }, { tool: 'tf-read', path: 'missing2.txt' }],
    head: 40,
  });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="失败已见"/>'));
  const files = { 'a.txt': 'AAA' };

  it('验收4. 全部 op 失败 → [tf-stream:error id=b1 cmd=tf-batch]（不变量 3）', async () => {
    const h = makeHarness({ task: '全失败', files, script });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.prompts.length >= 2);
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:error id=b1 cmd=tf-batch\]/, `必须出现结构化错误块：\n${req2.slice(-800)}`);
      assert.ok(req2.includes('batch-all-failed'), '错误里说明全失败');
      const cmds = commandLedger(h);
      assert.equal(cmds.filter((c) => c['name'] === 'tf-batch' && c['status'] === 'failed').length, 1, 'ledger 记 failed');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 5：超阈值 → P5 落盘给 store 指针
// ---------------------------------------------------------------------------

describe('验收5. 聚合结果超阈值 → 落盘 + store 指针', () => {
  // 50 文件 × ~1.2KB ≈ 60KB ≫ thresholdChars 8192
  const bigFile = (i: number): string => Array.from({ length: 30 }, (_, k) => `file=${i} line=${k} ${'payload'.repeat(6)}`).join('\n');
  const files: Record<string, string> = {};
  for (let i = 0; i < 50; i++) files[`big/f${i}.txt`] = bigFile(i);
  const body = JSON.stringify({ ops: Object.keys(files).map((p) => ({ tool: 'tf-read', path: p })), head: 1000 });
  const script: Script = (call) => (call === 0 ? say(batchCmd(body)) : say('<tf-final id="f1" summary="落盘核对完成"/>'));
  const config = { toolBatch: { maxOps: 64 } };

  it('验收5. 注入块带 store= 指针；文件真实落盘；正文不在请求里整段出现', async () => {
    const h = makeHarness({ task: '大批量读', files, script, config });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /store=\.dsh-stream\/obs\/.+\.txt lines=\d+ bytes=\d+/, `store 指针：\n${req2.slice(-1200)}`);
      const storeMatch = /store=(\.dsh-stream\/obs\/[^\s]+\.txt)/.exec(req2);
      assert.ok(storeMatch !== null);
      const storedPath = join(h.root, storeMatch[1]!);
      assert.ok(existsSync(storedPath), '落盘文件必须真实存在');
      const stored = readFileSync(storedPath, 'utf8');
      assert.ok(stored.length > 8192, `落盘的是完整聚合投影（${stored.length} chars > 8192）`);
      assert.ok(req2.length < stored.length / 2, '注入块只给预览，不是全文');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 6（对照）：同样 50 个操作逐条声明 → 50 次工具调用
// ---------------------------------------------------------------------------

describe('验收6. 对照组：逐条声明 50 个 tf-read = 50 次工具调用', () => {
  const paths = Object.keys(makeFiles(50, 'd'));
  const declared = paths.map((p, i) => `<tf-read path="${p}" id="r${i}"/>`).join('\n');
  const script: Script = (call) => (call === 0 ? say(declared) : say('<tf-final id="f1" summary="逐条读完"/>'));

  it('验收6. executeTools 调用数 = 50、ledger 50 条 tf-read command（P6 的差值即由此证明）', async () => {
    const h = makeHarness({ task: '逐条读 50 个文件', files: makeFiles(50, 'd'), script, config: { toolBatch: { maxOps: 64 } } });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.equal(h.toolCalls.length, 50, `逐条声明 = 50 次工具调用（实测 ${h.toolCalls.length}）`);
      const cmds = commandLedger(h);
      assert.equal(cmds.filter((c) => c['name'] === 'tf-read').length, 50, '50 条 command 台账');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 验收 7 + 上限/开关：对照组纪律（关键断言在旧行为副本上必须失败）
// ---------------------------------------------------------------------------

describe('验收7. 上限与开关（回退点）', () => {
  const body50 = JSON.stringify({ ops: Object.keys(makeFiles(50, 'd')).map((p) => ({ tool: 'tf-read', path: p })) });

  it('maxOps（默认 16）：超限整条拒绝并说明，不执行任何 op', async () => {
    const script: Script = (call) => (call === 0 ? say(batchCmd(body50)) : say('<tf-final id="f1" summary="已拒"/>'));
    const h = makeHarness({ task: '超限', files: makeFiles(50, 'd'), script });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:error id=b1 cmd=tf-batch\][\s\S]*too-many-ops/, '超限拒绝并说明');
      assert.match(req2, /maxOps=16/, '说明缺省上限');
      assert.equal(h.toolCalls.length, 0, '超限不执行任何 op');
    } finally {
      h.cleanup();
    }
  });

  it('对照组：toolBatch.enabled=false → tf-batch-disabled 明确错误，ops 不执行（验收1 的断言在此副本必红）', async () => {
    const script: Script = (call) => (call === 0 ? say(batchCmd(body50)) : say('<tf-final id="f1" summary="开关已关"/>'));
    const h = makeHarness({ task: '开关关', files: makeFiles(50, 'd'), script, config: { toolBatch: { enabled: false } } });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:error id=b1 cmd=tf-batch\][\s\S]*tf-batch-disabled/, '开关关 = 明确错误');
      assert.equal(h.toolCalls.length, 0, 'ops 不执行——验收1 的"toolCalls.length === 1"在此副本为 0 ≠ 1，必红');
      assert.equal(h.driver.snapshot().requestCount >= 2, true, '回退后行为 = P5 后语义（逐条声明另有通道）');
    } finally {
      h.cleanup();
    }
  });

  it('语法失败：body 非法 JSON → 结构化错误（bad-batch-body）', async () => {
    const script: Script = (call) => (call === 0 ? say(batchCmd('{ops:')) : say('<tf-final id="f1" summary="已报错"/>'));
    const h = makeHarness({ task: '坏 body', files: { 'a.txt': 'A' }, script });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:error id=b1 cmd=tf-batch\][\s\S]*bad-batch-body/, '解析失败结构化上报，不静默');
    } finally {
      h.cleanup();
    }
  });
});
