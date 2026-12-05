// test/v087-h1-batch1.test.ts —— 0.5.4-P8 批次一（H1-①②③④）驱动级验证
//
// 对照组纪律：关键断言在旧行为副本（HEAD 511db94 worktree）上验证会失败，证据见实现报告。
//   H1-① 投机依赖解析升级（A 组）：import 链多跳（深度 ≤2，BFS 先近后远，总量 ≤4 硬上限
//         不变）——a.ts→b.ts→c.ts 两步声明的读取全部被缓存服务（executeTools 零读执行）；
//         写 c.ts 后读 c.ts 照常执行（写失效对多跳条目生效）；开关关 = 逐字节现状。
//   H1-② tf-code 程序化执行内环（B 组）：codeLoop 开启后程序用 ctx.read 在沙箱内循环取
//         a→b→c 依赖链（插件账本 1 条 command、子调用只记 dispatch 台账、协议带内环段）；
//         写族禁入（结构化拒绝可见）；总量超限 → 结构化失败（程序吞错也照判）；
//         return 值 head 40 行投影；开关关 = 逐字节现状（无内环段、无 ctx 命名空间）。
//   H1-③ 预言式收尾·形态 A（C 组）：run 类运行谓词收束期代跑——通过即 1 请求收敛
//         （现状：barrier 跑测试→下一请求 final = 2 边界）；失败不收敛、证据回灌；
//         非白名单命令 tf-plan 即刻结构化拒绝。
//   H1-④ 瞬时失败重试墙（D 组）：EBUSY 两次后成功 → 无失败边界、dispatch 台账 2 条
//         retry（退避 200/800）；3 次全失败 → 照常失败边界；写命令失败不重试直接过边界；
//         开关关 = 零重试路径。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { createCodeExecutor } from '../src/entry/ptc-bridge.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import type { CodeExecutor, PtcRunResultLike, PtcDispatchEvent } from '../src/entry/ptc-bridge.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  driver: SingleStreamDriver;
  root: string;
  prompts: string[];
  /** 系统消息（协议文本在这里——协议段断言用） */
  systemPrompts: string[];
  ledger: LedgerRecord[];
  /** 宿主 read 工具实际执行的相对路径（含重复执行；命中预取不执行） */
  executedReads: string[];
  /** 宿主写工具实际执行的相对路径 */
  executedWrites: string[];
  /** 宿主 bash/pwsh 工具实际执行的命令 */
  executedBash: string[];
  /** 宿主工具执行端口（tf-code 内环执行器经此回调，与声明命令同一通道） */
  executeTools: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  script: Script;
  files: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  /** 宿主 read 工具按路径的失败注入（返回错误正文 = isError；null = 成功） */
  readFailure?: (rel: string, attempt: number) => string | null;
  /** 宿主 write 工具的失败注入（返回错误正文 = isError；null = 成功） */
  writeFailure?: (rel: string, attempt: number) => string | null;
  /** 宿主 bash 工具按命令的失败注入（返回错误正文 = isError；null = 成功） */
  bashFailure?: (command: string, attempt: number) => string | null;
  /** 宿主 bash 工具返回正文（缺省 ok 行 + __TF_EXIT=0 标记） */
  bashOutput?: (command: string) => string;
  /** tf-code 执行器（缺省 = 无代码通道） */
  executeCode?: CodeExecutor;
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v087-h1-'));
  for (const [rel, content] of Object.entries(opts.files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const systemPrompts: string[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const executedWrites: string[] = [];
  const executedBash: string[] = [];
  const attemptCounters = new Map<string, number>();
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    return {
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        const attemptOf = (key: string): number => {
          const next = (attemptCounters.get(key) ?? 0) + 1;
          attemptCounters.set(key, next);
          return next;
        };
        if (c.name === 'read') {
          const rel = String(args['file_path'] ?? args['path'] ?? '');
          const attempt = attemptOf(`read:${rel}`);
          const failure = opts.readFailure?.(rel, attempt) ?? null;
          if (failure !== null) {
            return { callId: c.id, result: { content: [{ type: 'text', text: failure }], isError: true } };
          }
          executedReads.push(rel);
          try {
            return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, rel), 'utf8') }], isError: false } };
          } catch (error) {
            return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
          }
        }
        if (c.name === 'write') {
          const rel = String(args['file_path'] ?? '');
          const attempt = attemptOf(`write:${rel}`);
          const failure = opts.writeFailure?.(rel, attempt) ?? null;
          if (failure !== null) {
            return { callId: c.id, result: { content: [{ type: 'text', text: failure }], isError: true } };
          }
          executedWrites.push(rel);
          const file = join(root, rel);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, String(args['content'] ?? ''), 'utf8');
          return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
        }
        if (c.name === 'bash' || c.name === 'pwsh') {
          const command = String(args['command'] ?? '');
          const attempt = attemptOf(`bash:${command}`);
          const failure = opts.bashFailure?.(command, attempt) ?? null;
          if (failure !== null) {
            return { callId: c.id, result: { content: [{ type: 'text', text: failure }], isError: true } };
          }
          executedBash.push(command);
          // P8-r1（S2-12③）：默认回显**本次 nonce** 的退出码标记（固定 `__TF_EXIT=` 已不计入
          // 证据——fail-closed）。从命令文本里提取 nonce，模拟真实 shell 回显。
          const nonceMatch = /__TF_EXIT_([0-9a-f]+)=/.exec(command);
          const defaultOut = nonceMatch === null
            ? `ok:bash ${command}\n__TF_EXIT=0`
            : `ok:bash ${command}\n__TF_EXIT_${nonceMatch[1]}=0`;
          const out = opts.bashOutput !== undefined ? opts.bashOutput(command) : defaultOut;
          return { callId: c.id, result: { content: [{ type: 'text', text: out }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    };
  };
  const ports: DriverPorts = {
    stream: (options) => {
      systemPrompts.push(
        options.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content.map((b) => b.text ?? '').join(''))
          .join('\n'),
      );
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
    executeTools,
    ...(opts.executeCode !== undefined ? { executeCode: opts.executeCode } : {}),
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
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  const h: Harness = {
    driver, root, prompts, systemPrompts, ledger, executedReads, executedWrites, executedBash, executeTools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
  return h;
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);

/** 找到包含指定块头行起头的整块文本（到下一个 [tf-stream: 块头或结尾）。 */
function blockIn(prompt: string, headerPrefix: string): string | null {
  const at = prompt.indexOf(headerPrefix);
  if (at === -1) return null;
  const next = prompt.indexOf('\n[tf-stream:', at + 1);
  return next === -1 ? prompt.slice(at) : prompt.slice(at, next + 1);
}

// ---------------------------------------------------------------------------
// H1-①：投机依赖解析升级（多跳 import 链）
// ---------------------------------------------------------------------------

describe('P8 H1-①：多跳 import 链预取（深度 ≤2，总量 ≤4 硬上限不变）', () => {
  it('A1. a.ts→b.ts→c.ts：两步声明的读取全部被缓存服务（零宿主读执行）', async () => {
    const h = makeHarness({
      task: '链式演练：读 a，然后读 b 和 c，收尾。',
      files: {
        'a.ts': "import './b';\n",
        'b.ts': "import './c';\n",
        'c.ts': 'C-CONTENT\n',
      },
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.ts" id="r2"/><tf-read path="c.ts" id="r3"/>');
        // 两步声明：b 与 c 都是模型"下一步高概率读取"，且 c 是第二跳（a→b→c）
        return say('<tf-final id="f1" summary="链式演练完成：a b c 已读"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 关键断言（对照组红点：旧行为只预取一跳，c.ts 必须真实执行）
      assert.ok(!h.executedReads.includes('b.ts'), '第一跳 b.ts 命中预取缓存（不执行宿主读）');
      assert.ok(!h.executedReads.includes('c.ts'), '第二跳 c.ts 命中预取缓存（不执行宿主读）');
      assert.deepEqual(h.executedReads, ['a.ts'], '只有源读取真实执行');
      assert.ok(h.prompts.some((p) => p.includes('C-CONTENT')), '第二跳内容注入（门控命中）');
      assert.ok(h.prompts.some((p) => p.includes('[tf-stream:prefetch hits=2]')), '指针块注入（P7a 现状口径）');
      // 台账：一次 batch 预取，两条路径 + 逐路径跳深（口径只增不改）
      const batch = ledgerOf(h, 'plugin:tf-agent/prefetch').find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined && batch['stored'] === 2, '预取恰存 2 条（≤4 硬上限内）');
      assert.deepEqual(batch!['paths'], ['b.ts', 'c.ts'], '广度优先：第一跳先于第二跳');
      assert.deepEqual(batch!['hops'], [1, 2], '逐路径跳深 1/2（深度 ≤2）');
      assert.equal(ledgerOf(h, 'plugin:tf-agent/prefetch').filter((d) => d['event'] === 'hit').length, 2, '两次门控命中台账');
    } finally {
      h.cleanup();
    }
  });

  it('A2. 写 c.ts 后读 c.ts 照常执行（写失效对多跳条目生效，写序不破）', async () => {
    const h = makeHarness({
      task: '失效演练：读 a，改写 c，再读 c，收尾。',
      files: {
        'a.ts': "import './b';\n",
        'b.ts': "import './c';\n",
        'c.ts': 'C-OLD\n',
      },
      config: { speculativePrefetch: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.ts" id="r1"/>');
        if (call === 1) return say('<tf-write path="c.ts" id="w1">C-NEW</tf-write><tf-read path="c.ts" id="r2"/>');
        return say('<tf-final id="f1" summary="失效演练完成：c 已改写并读回"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 预取确实存了第二跳 c.ts
      const batch = ledgerOf(h, 'plugin:tf-agent/prefetch').find((d) => d['event'] === 'batch') as Record<string, unknown>;
      assert.ok(batch !== undefined && (batch['paths'] as string[]).includes('c.ts'), '第二跳 c.ts 已入投机缓存');
      // 写失效（不变量 2）：写成功落定 → 同路径条目删除 → 声明的读真实执行
      const invalidated = ledgerOf(h, 'plugin:tf-agent/prefetch').find((d) => d['event'] === 'invalidated') as Record<string, unknown> | undefined;
      assert.ok(invalidated !== undefined && invalidated['path'] === 'c.ts', '写失效台账（多跳条目同样生效）');
      assert.ok(h.executedReads.includes('c.ts'), '写后的读取照常执行（不命中预取）');
      assert.ok(h.prompts.some((p) => p.includes('C-NEW')), '读到写入后的新内容');
      assert.ok(!h.prompts.some((p) => p.includes('C-OLD')), '旧预取内容不冒充写后事实');
    } finally {
      h.cleanup();
    }
  });

  it('A3. 开关关 = 逐字节现状（零预取路径，读取全部真实执行）', async () => {
    const h = makeHarness({
      task: '回退演练：读 a，然后读 b 和 c，收尾。',
      files: {
        'a.ts': "import './b';\n",
        'b.ts': "import './c';\n",
        'c.ts': 'C-CONTENT\n',
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.ts" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.ts" id="r2"/><tf-read path="c.ts" id="r3"/>');
        return say('<tf-final id="f1" summary="回退演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.deepEqual(h.executedReads, ['a.ts', 'b.ts', 'c.ts'], '关闭时全部真实执行');
      assert.equal(ledgerOf(h, 'plugin:tf-agent/prefetch').length, 0, '零预取台账');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// H1-②：tf-code 程序化执行内环（codeLoop）
// ---------------------------------------------------------------------------

/** 最小 PtcRuntime mock：resolve 透传 spec；run 用程序体 + bindings 直接执行（async 函数体）；
 *  console.log 捕获进 logs（宿主 PtcRunResult.logs 同构）。 */
function makeMockRuntime(): { runtime: Parameters<typeof createCodeExecutor>[0]; dispatchEvents: PtcDispatchEvent[] } {
  const dispatchEvents: PtcDispatchEvent[] = [];
  const runtime = {
    resolve: (request: unknown) => request,
    async run(spec: { program: string; bindings: ReadonlyArray<{ global: string; functions: Record<string, (args: unknown) => Promise<unknown>> }> }): Promise<PtcRunResultLike> {
      const ns = new Map<string, Record<string, (args: unknown) => Promise<unknown>>>();
      for (const b of spec.bindings) ns.set(b.global, b.functions);
      const fn = new Function('ctx', 'tools', `"use strict"; return (async () => {\n${spec.program}\n})();`);
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => { logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
      try {
        const value = await fn(ns.get('ctx') ?? undefined, ns.get('tools') ?? undefined);
        return { value, logs, error: null, sandbox: null };
      } catch (error) {
        return { value: undefined, logs, error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) }, sandbox: null };
      } finally {
        console.log = origLog;
      }
    },
    language: 'typescript',
    programFormat: 'function-body',
  } as unknown as Parameters<typeof createCodeExecutor>[0];
  return { runtime, dispatchEvents };
}

const LOOP_ON = { enabled: true, maxCalls: 200, maxReadChars: 500_000, headLines: 40, allowWrite: false };

describe('P8 H1-②：tf-code 内环（codeLoop；实验特性 opt-in）', () => {
  it('B1. a→b→c 依赖链在一段 tf-code 内完成：2 请求、账本 1 条 command、协议带内环段', async () => {
    const { runtime } = makeMockRuntime();
    // 迟绑定：执行器在 runTurn 时才被调用，那时 harness（及其 executeTools）已存在——
    // 内环子调用与声明命令走**同一**宿主执行通道（写序/脱敏/并发上限复用）。
    let harnessExecute: ((input: ToolBatchInputLike) => Promise<ToolBatchResultLike>) | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harnessExecute!(input),
      codeLoop: () => LOOP_ON,
    });
    const h = makeHarness({
      task: '内环演练：用 tf-code 内环把 a→b→c 依赖链接住，收尾。',
      files: {
        'a.ts': "import './b';\n",
        'b.ts': "import './c';\n",
        'c.ts': 'C-CONTENT\n',
      },
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="读取 a→b→c 依赖链">',
            "const a = String(await ctx.read('a.ts'));",
            "const next = a.includes('b') ? 'b.ts' : 'x.ts';",
            'const b = String(await ctx.read(next));',
            "const c = String(await ctx.read('c.ts'));",
            "return { chain: [a.length, b.length, c.length], cHit: c.includes('C-CONTENT') };",
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f1" summary="内环演练完成：依赖链在程序内接住"/>');
      },
    });
    harnessExecute = h.executeTools;
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.equal(h.prompts.length, 2, '请求数 2（程序 + 反馈）');
      // 内环聚合：三次读取都发生（程序内依赖链），但都走内环子调用通道
      assert.ok(h.executedReads.includes('a.ts') && h.executedReads.includes('b.ts') && h.executedReads.includes('c.ts'),
        '依赖链三次读取全部执行（内环复用同一 executeTools）');
      // 账本 = wire：tf-code 记 1 条 command；内环子调用不另记 command（对照：现状里
      // 三条独立 tf-read = 3 条 command）
      const cmdLedger = ledgerOf(h, 'plugin:tf-agent/command');
      assert.equal(cmdLedger.filter((d) => d['name'] === 'tf-code').length, 1, 'tf-code 恰 1 条 command 台账');
      assert.equal(cmdLedger.filter((d) => d['name'] === 'tf-read').length, 0, '内环子调用不产生 tf-read command 台账');
      // 注入面：返回值 JSON 完整进请求（head 40 内）
      assert.ok(h.prompts.some((p) => p.includes('"cHit":true')), '程序 return 值注入（投影结果进上下文）');
      // 协议带内环段（codeLoop 开启且代码通道可用；协议在系统消息里）
      assert.ok(h.systemPrompts.some((p) => p.includes('tf-code 内环')), '协议声明内环 API（codeLoop 开启时）');
    } finally {
      h.cleanup();
    }
  });

  it('B2. 写族默认禁止进内环：ctx.write 结构化拒绝且失败可见', async () => {
    const { runtime } = makeMockRuntime();
    let harnessExecute: ((input: ToolBatchInputLike) => Promise<ToolBatchResultLike>) | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harnessExecute!(input),
      codeLoop: () => LOOP_ON,
    });
    const h = makeHarness({
      task: '内环写禁演练：程序里调 ctx.write，收尾。',
      files: { 'a.ts': 'A\n' },
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="尝试内环写">',
            "await ctx.write('x.txt', 'nope');",
            'return "should not reach";',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f1" summary="内环写禁演练：写被拒后重收尾"/>');
      },
    });
    harnessExecute = h.executeTools;
    try {
      await h.driver.runTurn();
      // 写族零执行（禁入在绑定面）；结构化拒绝可见（不变量 3：写必须模型亲声明）
      assert.equal(h.executedWrites.length, 0, '写族零执行（禁入在绑定面）');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('codeLoop-disallowed'), '结构化拒绝可见（写必须模型亲声明）');
      assert.ok(h.systemPrompts.some((p) => p.includes('tf-code 内环')), '内环段在协议里');
      assert.ok(h.executedReads.length === 0, '无读取执行');
    } finally {
      h.cleanup();
    }
  });

  it('B3. 内环总步数超限 → 结构化失败（程序吞错也照判，不变量 3）', async () => {
    const { runtime } = makeMockRuntime();
    let harnessExecute: ((input: ToolBatchInputLike) => Promise<ToolBatchResultLike>) | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harnessExecute!(input),
      codeLoop: () => ({ ...LOOP_ON, maxCalls: 2 }),
    });
    const h = makeHarness({
      task: '内环配额演练：程序内三次读取并吞错，收尾。',
      files: { 'a.ts': 'A\n' },
      config: { enableCode: true, codeLoop: { enabled: true, maxCalls: 2 } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="超限并吞错">',
            'try {',
            "  await ctx.read('a.ts');",
            "  await ctx.read('a.ts');",
            "  await ctx.read('a.ts');",
            '} catch (e) { /* 吞掉配额错误 */ }',
            'return "caught";',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f1" summary="内环配额演练：超限失败回灌后重收尾"/>');
      },
    });
    harnessExecute = h.executeTools;
    try {
      await h.driver.runTurn();
      // 程序内部吞掉了 codeLoop-quota 错误，收束期照样结构化终止（与 K5 配额同口径）
      assert.equal(h.executedReads.length, 2, '第 3 次调用在配额闸被拒（仅 2 次真实执行）');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('quota-exceeded') && errorBlock.includes('calls>2'),
        '结构化失败可见（quota-exceeded + 超限项）');
    } finally {
      h.cleanup();
    }
  });

  it('B4. codeLoop 开启：return 值超 head 40 行 → 注入只回投影结果（原文在句柄）', async () => {
    const { runtime } = makeMockRuntime();
    let harnessExecute: ((input: ToolBatchInputLike) => Promise<ToolBatchResultLike>) | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harnessExecute!(input),
      codeLoop: () => LOOP_ON,
    });
    const h = makeHarness({
      task: '投影演练：程序返回 60 行文本，收尾。',
      files: {},
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="60 行日志">',
            'for (let i = 0; i < 60; i++) console.log(`LINE-${String(i + 1).padStart(2, "0")}`);',
            'return "done";',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f1" summary="投影演练：投影结果已回，原文按需取回"/>');
      },
    });
    harnessExecute = h.executeTools;
    try {
      await h.driver.runTurn();
      const obsBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:observation')).find((b) => b !== null) ?? null;
      assert.ok(obsBlock !== null, '内环程序结果以观测块注入');
      // headLines=40：inject 首行是 `logs:`，故保留 LINE-01..LINE-39 + 投影说明行
      assert.ok(obsBlock!.includes('LINE-39'), 'head 窗口内保留');
      assert.ok(!obsBlock!.includes('LINE-40'), '窗口外行不进请求');
      assert.ok(obsBlock!.includes('内环投影'), '投影说明行（超出 head 40 行截断）');
    } finally {
      h.cleanup();
    }
  });

  it('B5. 开关关 = 逐字节现状：协议无内环段、程序内无 ctx 命名空间、失败照常结构化', async () => {
    const { runtime } = makeMockRuntime();
    let harnessExecute: ((input: ToolBatchInputLike) => Promise<ToolBatchResultLike>) | undefined;
    // 注意：codeLoop 未配置（默认关）——执行器零内环路径
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harnessExecute!(input),
    });
    const h = makeHarness({
      task: '回退演练：tf-code 里引用 ctx，收尾。',
      files: { 'a.ts': 'A\n' },
      config: { enableCode: true },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="默认关：ctx 不存在">',
            "const a = String(await ctx.read('a.ts'));",
            'return a.length;',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f1" summary="回退演练：程序失败回灌后重收尾"/>');
      },
    });
    harnessExecute = h.executeTools;
    try {
      await h.driver.runTurn();
      assert.ok(!h.systemPrompts.some((p) => p.includes('tf-code 内环')), '协议无内环段（默认关零注入）');
      assert.equal(h.executedReads.length, 0, '无内环通道 → 无读取执行');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null, '程序失败结构化可见（现状路径）');
      // 写绑定仍在（现状语义不破：tools.write 固定绑定保留）——由内核 v120 系列守护
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// H1-③：预言式收尾·形态 A（run 类运行谓词）
// ---------------------------------------------------------------------------

describe('P8 H1-③：run 类运行谓词收束期代跑', () => {
  it('C1. 声明 run 谓词且代跑通过 → 收束期代跑，省掉 barrier 跑测试边界（现状同脚本 blocked）', async () => {
    const h = makeHarness({
      task: '预言收尾演练：声明测试谓词后直接 final。',
      files: {},
      config: { propheticFinal: { enabled: true } },
      script: (call) => {
        if (call === 0) return say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>');
        return say('<tf-final id="f1" summary="预言收尾演练完成：测试代跑通过，结论 npm test exit 0"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', '代跑通过 → 正常收敛');
      // 对照：现状（无 run 谓词）同一脚本 = plan → diff 重入 → final 因验收 open 被拒 →
      // 模型必须 barrier 跑测试再 final = 3+ 请求；新路径 = 2 请求（plan diff 反馈 + final）。
      assert.equal(h.prompts.length, 2, '请求数 2（plan diff 反馈 + final；现状 3+）');
      assert.equal(h.executedBash.length, 1, '收束期代跑恰好一次（经宿主 shell 通道）');
      // S2-12③：标记名带每次随机 nonce（不再是无 nonce 的 `__TF_EXIT=`）。
      // 0.6.0 审查：命令形态随宿主 shell 平台变化（Windows PowerShell / POSIX），两者都接受。
      assert.match(
        h.executedBash[0]!,
        process.platform === 'win32'
          ? /^npm test; Write-Output "__TF_EXIT_[0-9a-f]+=\$LASTEXITCODE"$/
          : /^npm test; echo "__TF_EXIT_[0-9a-f]+=\$\?"$/,
        '标记带随机 nonce',
      );
      // S2-11：mapped.arguments 补 cwd=projectDir（此处由宿主 harness 忽略，但命令形态不变）。
      // 验收证据：机器谓词通过台账
      const verified = ledgerOf(h, 'plugin:tf-agent/plan').find((d) => d['verified'] === 'c1') as Record<string, unknown> | undefined;
      assert.ok(verified !== undefined && verified['by'] === 'run-predicate', 'run 谓词 verified 台账');
    } finally {
      h.cleanup();
    }
  });

  it('C2. 代跑失败 → final 不收敛、证据回灌（退出码 + 输出尾）、下一请求可见', async () => {
    const h = makeHarness({
      task: '预言收尾演练：声明测试谓词但测试失败。',
      files: {},
      config: { propheticFinal: { enabled: true }, maxSteps: 2 },
      bashOutput: () => 'TEST FAILED\n2 failing\n__TF_EXIT=1',
      script: (call) => {
        if (call === 0) {
          return say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan><tf-final id="f1" summary="预言收尾演练完成"/>');
        }
        return say('<tf-final id="f2" summary="测试仍在失败，如实写明未完成项：测试 2 例失败待修"/>');
      },
    });
    try {
      await h.driver.runTurn();
      // 证据回灌：premature-final 文案带谓词与失败事实（代跑失败真实回灌，不变量 5）
      const evidence = h.prompts.find((p) => p.includes('run(npm test, exit=0)'));
      assert.ok(evidence !== undefined, '谓词身份进下一请求');
      assert.ok(evidence!.includes('TEST FAILED') || evidence!.includes('exit 1'), '失败证据（退出码/输出尾）进下一请求');
      // 台账：run-predicate-failed
      const rejected = ledgerOf(h, 'plugin:tf-agent/plan').find((d) => d['rejected'] === 'c1') as Record<string, unknown> | undefined;
      assert.ok(rejected !== undefined && rejected['reason'] === 'run-predicate-failed', '失败台账');
      assert.ok(h.executedBash.length >= 1, '代跑至少一次（验收项未验证时后续收束会再评估）');
    } finally {
      h.cleanup();
    }
  });

  it('C3. 非白名单命令 → tf-plan 即刻结构化拒绝（写命令进不了收束期代跑）', async () => {
    const h = makeHarness({
      task: '白名单演练：声明删除命令为验收谓词。',
      files: {},
      config: { propheticFinal: { enabled: true } },
      script: (call) => {
        if (call === 0) {
          return say('<tf-plan id="p1">\n- [c1] 清理完成 :: run(rm -rf dist, exit=0)\n</tf-plan>');
        }
        return say('<tf-final id="f2" summary="白名单演练：谓词被拒后如实收尾：清理未验证"/>');
      },
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.executedBash, [], '零代跑执行（fail-fast 在声明时）');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('run-predicate-rejected'), '结构化拒绝可见');
      assert.ok(errorBlock!.includes('不在白名单'), '拒绝原因可执行');
    } finally {
      h.cleanup();
    }
  });

  it('C4. 开关关 = 逐字节现状：:: run(...) 后缀不剥离、谓词不解析、计划不通过', async () => {
    const h = makeHarness({
      task: '回退演练：声明 run 谓词但开关关。',
      files: {},
      script: (call) => {
        if (call === 0) {
          return say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan><tf-final id="f1" summary="回退演练"/>');
        }
        return say('<tf-final id="f2" summary="回退演练：验收项未验证，如实收尾"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.notEqual(reason.kind, 'completed', '现状：谓词不解析 → 验收项 open → final 不收敛');
      assert.deepEqual(h.executedBash, [], '现状：零代跑');
      // 请求文本与现状一致：验收项原文（含 :: run 后缀）进 tf-plan 注入块
      assert.ok(h.prompts.some((p) => p.includes(':: run(npm test, exit=0)')), '后缀不剥离（逐字节现状）');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// H1-④：瞬时失败重试墙
// ---------------------------------------------------------------------------

describe('P8 H1-④：波内受限重试（transientRetry）', () => {
  it('D1. EBUSY 两次后成功 → 无失败边界、dispatch 台账 2 条 retry、结果正常', async () => {
    const h = makeHarness({
      task: '重试演练：读一个被锁两次的文件，收尾。',
      files: { 'lock.txt': 'UNLOCKED-CONTENT\n' },
      config: { maxSteps: 2 },
      readFailure: (rel, attempt) => (rel === 'lock.txt' && attempt <= 2 ? 'EBUSY: resource busy or locked, unlink' : null),
      script: (call) => {
        if (call === 0) return say('<tf-read path="lock.txt" id="r1"/><tf-final id="f1" summary="重试演练完成：读到 UNLOCKED-CONTENT"/>');
        return say('<tf-final id="f2" summary="重试演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', '两次重试后成功 → 正常收敛（无失败边界）');
      assert.equal(h.executedReads.filter((r) => r === 'lock.txt').length, 1, '成功读取恰好一次（重试的是失败尝试）');
      // 台账：每次重试一条 plugin:tf-agent/dispatch（retry 字段口径）
      const retries = ledgerOf(h, 'plugin:tf-agent/dispatch').filter((d) => d['phase'] === 'retry');
      assert.equal(retries.length, 2, '台账记 2 次重试');
      assert.deepEqual(retries.map((d) => d['attempt']), [1, 2]);
      assert.deepEqual(retries.map((d) => d['delayMs']), [200, 800], '退避 200/800ms');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:error')), '瞬时失败不进错误通道（只持续失败过边界）');
    } finally {
      h.cleanup();
    }
  });

  it('D2. 3 次全失败 → 照常失败边界（持续失败才过边界）', async () => {
    const h = makeHarness({
      task: '重试耗尽演练：读一个永远被锁的文件。',
      files: {},
      config: { maxSteps: 2 },
      readFailure: () => 'EBUSY: resource busy or locked, unlink',
      script: (call) => {
        if (call === 0) return say('<tf-read path="missing.txt" id="r1"/>');
        return say('<tf-final id="f2" summary="文件持续被锁无法读取，如实写明未完成项：EBUSY 持续失败"/>');
      },
    });
    try {
      await h.driver.runTurn();
      // 持续失败才过边界：最终失败结构化可见（不变量 3）
      const retries = ledgerOf(h, 'plugin:tf-agent/dispatch').filter((d) => d['phase'] === 'retry');
      assert.equal(retries.length, 2, '恰好 2 次波内重试（N=2 上限）');
      assert.equal(h.executedReads.length, 0, '零成功读取');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('EBUSY'), '最终失败照常结构化可见');
    } finally {
      h.cleanup();
    }
  });

  it('D3. 写命令失败 → 不重试直接过边界（防副作用翻倍）', async () => {
    const h = makeHarness({
      task: '写不重试演练：写一个永远被锁的路径。',
      files: {},
      config: { maxSteps: 2 },
      writeFailure: () => 'EBUSY: resource busy or locked, rename',
      script: (call) => {
        if (call === 0) return say('<tf-write path="out.txt" id="w1">DATA</tf-write>');
        return say('<tf-final id="f2" summary="写入持续失败（EBUSY），如实写明未完成项：out.txt 未落盘"/>');
      },
    });
    try {
      await h.driver.runTurn();
      // 写失败照常过边界（结构化可见）；写族零重试（副作用翻倍风险）
      const retries = ledgerOf(h, 'plugin:tf-agent/dispatch').filter((d) => d['phase'] === 'retry');
      assert.equal(retries.length, 0, '写族零重试（副作用翻倍风险）');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('EBUSY'), '写失败直接结构化可见');
    } finally {
      h.cleanup();
    }
  });

  it('D4. tf-bash：无 retry 属性不重试；显式 retry="2" 才波内重试', async () => {
    const h = makeHarness({
      task: 'bash 重试演练：跑一条被锁两次的命令，收尾。',
      files: {},
      config: { maxSteps: 2 },
      bashFailure: (command, attempt) => (command.includes('flaky') && attempt <= 2 ? 'EBUSY: resource busy or locked' : null),
      script: (call) => {
        if (call === 0) return say('<tf-bash cmd="flaky-check" id="b1" retry="2"/><tf-final id="f1" summary="bash 重试演练完成：flaky-check 通过"/>');
        return say('<tf-final id="f2" summary="bash 重试演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', '显式 retry="2" + 瞬时失败 → 两次重试后成功');
      const retries = ledgerOf(h, 'plugin:tf-agent/dispatch').filter((d) => d['phase'] === 'retry');
      assert.equal(retries.length, 2, 'bash 仅显式声明才重试（台账 2 条）');
      assert.deepEqual(retries.map((d) => d['delayMs']), [200, 800], '退避 200/800ms');
      assert.equal(h.executedBash.filter((c) => c.includes('flaky-check')).length, 1, '成功执行恰好一次（重试的是失败尝试）');
    } finally {
      h.cleanup();
    }
  });

  it('D5. 开关关 = 零重试路径（逐字节现状：瞬时失败直接过边界）', async () => {
    const h = makeHarness({
      task: '回退演练：读一个被锁两次的文件（重试关）。',
      files: { 'lock.txt': 'UNLOCKED-CONTENT\n' },
      config: { maxSteps: 2, transientRetry: { enabled: false } },
      readFailure: (rel, attempt) => (rel === 'lock.txt' && attempt <= 2 ? 'EBUSY: resource busy or locked, unlink' : null),
      script: (call) => {
        if (call === 0) return say('<tf-read path="lock.txt" id="r1"/>');
        return say('<tf-final id="f2" summary="回退演练：读取失败，如实写明未完成项"/>');
      },
    });
    try {
      await h.driver.runTurn();
      // 开关关：首次失败即过边界（现状），零重试路径
      assert.equal(ledgerOf(h, 'plugin:tf-agent/dispatch').filter((d) => d['phase'] === 'retry').length, 0, '零重试台账');
      const errorBlock = h.prompts.map((p) => blockIn(p, '[tf-stream:error')).find((b) => b !== null) ?? null;
      assert.ok(errorBlock !== null && errorBlock.includes('EBUSY'), '现状失败面逐字节');
    } finally {
      h.cleanup();
    }
  });
});
