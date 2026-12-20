// test/v090-p8r2-fixes.test.ts —— P8 审查第二轮修复（2S1 + 6S2 + 11S3 + ReDoS 残留）
//
// 覆盖（每条一个独立可回退面；对照组证据见实现报告——在 HEAD c5be6cf 副本上跑本文件，
// 下列断言逐条失败）：
//   S1-1 shell 绑定默认 fail-closed（code-loop-shell-disabled / 台账 code-loop-secret-shell）；
//        allowShell=true 放行普通命令、拒绝含密钥路径的命令串；
//   S1-2 tf-code 失败路径脱敏（程序 print 密钥再 throw → 错误块无明文）；
//   S2-1 run 谓词不被文件谓词循环误评（零 acceptance-predicate-failed）；
//   S2-2 barrier 成功 → run 谓词缓存失效（tf-bash 改动后必须重跑）；
//   S2-3 正则行截断加哨兵（`foo$` 不误命中截断行）+ ReDoS 风险源输入上限；
//   S2-4 分支预写异常不改判 barrier 结论（fault 台账在位）；
//   S2-5 分支写继承 barrier 序位（同流后声明的读读到写后内容）；
//   S2-6 tf-call 写族 / 内环写 → 预取与 sha 缓存失效（写后读真实执行）；
//   S3-1 原生 tool_call 成功也 reveal（toolIndexing 开时不撤回 schema）；
//   S3-2 冷行 sha 取磁盘（与状态块同源）；
//   S3-3 minClearChars 推迟有上限（超限强制清理）；
//   S3-4 run 谓词参数剥引号（解析层，见 v087 R1）；
//   S3-6 forEach items 总数上限（op 级结构化拒绝）；
//   S3-7 段边界接降冷（lifecycle 时钟推进，台账可复核）；
//   S3-8 contentIdentityEntries 惰性 + fileBindings 上限；
//   S3-9 分支体字面量 `<tf-on` 不被误拒；S3-11 `re:` 空源结构化拒绝；
//   S3-10 分支 expect 用未截断原文（codeLoop head 截断不影响匹配）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { createCodeExecutor } from '../src/entry/ptc-bridge.ts';
import { isSecretPath } from '../src/kernel/security.ts';
import { ObservationLedger } from '../src/kernel/obs.ts';
import { testTextBudgeted } from '../src/kernel/regex-budget.ts';
import { parseAcceptancePredicate } from '../src/kernel/delivery.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import type { CodeExecutor, PtcRunResultLike } from '../src/entry/ptc-bridge.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}
const sha16 = (body: string): string => createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);

interface LedgerRecord { type: string; data: unknown }
interface WireRequest { texts: string[]; tools: unknown; toolChoice: unknown }

interface Harness {
  driver: SingleStreamDriver;
  root: string;
  prompts: string[];
  wireRequests: WireRequest[];
  ledger: LedgerRecord[];
  executedReads: string[];
  executedWrites: string[];
  executedBash: string[];
  bashArgs: Record<string, unknown>[];
  order: string[];
  executeTools: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  script: Script;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  toolsServiceSchemas?: Array<{ name: string; description: string; parameters?: unknown }>;
  executeCode?: CodeExecutor;
  bashOutput?: (command: string) => string;
  obs?: ObservationLedger;
  deliveryFacts?: { stat(path: string): { exists: boolean; bytes?: number; sha256?: string; text?: string } | null };
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v090-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const wireRequests: WireRequest[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const executedWrites: string[] = [];
  const executedBash: string[] = [];
  const bashArgs: Record<string, unknown>[] = [];
  const order: string[] = [];
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    return {
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'read') {
          const rel = String(args['file_path'] ?? args['path'] ?? '');
          order.push(`read:${rel}`);
          try {
            const content = readFileSync(join(root, rel), 'utf8');
            executedReads.push(rel);
            return { callId: c.id, result: { content: [{ type: 'text', text: content }], isError: false } };
          } catch (error) {
            return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
          }
        }
        if (c.name === 'write') {
          const rel = String(args['file_path'] ?? '');
          order.push(`write:${rel}`);
          executedWrites.push(rel);
          const file = join(root, rel);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, String(args['content'] ?? ''), 'utf8');
          return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
        }
        if (c.name === 'bash' || c.name === 'pwsh') {
          const command = String(args['command'] ?? '');
          bashArgs.push(args);
          executedBash.push(command);
          order.push(`bash:${command}`);
          const out = opts.bashOutput !== undefined ? opts.bashOutput(command) : `ok:bash ${command}\n__TF_EXIT=0`;
          return { callId: c.id, result: { content: [{ type: 'text', text: out }], isError: false } };
        }
        if (c.name === 'web_search') {
          order.push('web_search');
          return { callId: c.id, result: { content: [{ type: 'text', text: 'search result' }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    };
  };
  const ports: DriverPorts = {
    stream: (options) => {
      const joined = options.messages.filter((m) => m.role !== 'system')
        .map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n');
      prompts.push(joined);
      wireRequests.push({
        texts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')),
        tools: (options as { tools?: unknown }).tools,
        toolChoice: (options as { toolChoice?: unknown }).toolChoice,
      });
      const source = opts.script(call);
      call += 1;
      return normalizeStreamShim(toAsync(source) as never) as AsyncIterable<Chunk>;
    },
    executeTools,
    ...(opts.executeCode === undefined ? {} : { executeCode: opts.executeCode }),
    ...(opts.deliveryFacts === undefined ? {} : { deliveryFacts: opts.deliveryFacts }),
    ...(opts.toolsServiceSchemas === undefined ? {} : {
      toolsService: {
        resolve() { return Promise.resolve({ dispose() {}, view() { return new Map(); } }); },
        schemas() { return opts.toolsServiceSchemas; },
      } as unknown as DriverPorts['toolsService'],
    }),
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
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
    // v0.6.6：本组钉住压缩边界/生命周期旧口径；新治理层默认路径由 v066-governance 覆盖。
    compactionGovernance: false,
    ...opts.config,
  }, undefined, opts.obs);
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, root, prompts, wireRequests, ledger,
    executedReads, executedWrites, executedBash, bashArgs, order, executeTools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const allPrompts = (h: Harness): string => h.prompts.join('\n');
const RUN_CFG = { propheticFinal: { enabled: true }, finalCheck: true, enablePlan: true };

/** 最小 PtcRuntime mock（捕获程序体并执行，与 v089 同构）。 */
function makeMockRuntime(): { runtime: Parameters<typeof createCodeExecutor>[0]; programs: string[] } {
  const programs: string[] = [];
  const runtime = {
    resolve: (request: unknown) => request,
    async run(spec: { program: string; bindings: ReadonlyArray<{ global: string; functions: Record<string, (args: unknown) => Promise<unknown>> }> }): Promise<PtcRunResultLike> {
      programs.push(spec.program);
      const ns = new Map<string, Record<string, (args: unknown) => Promise<unknown>>>();
      for (const b of spec.bindings) ns.set(b.global, b.functions);
      const fn = new Function('ctx', 'tools', `"use strict"; return (async () => {\n${spec.program}\n})();`);
      try {
        const value = await fn(ns.get('ctx') ?? undefined, ns.get('tools') ?? undefined);
        return { value, logs: [], error: null, sandbox: null };
      } catch (error) {
        return { value: undefined, logs: [], error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) }, sandbox: null };
      }
    },
    language: 'typescript',
    programFormat: 'function-body',
  } as unknown as Parameters<typeof createCodeExecutor>[0];
  return { runtime, programs };
}

const LOOP_ON = { enabled: true, maxCalls: 200, maxReadChars: 500_000, headLines: 40, allowWrite: false, allowShell: false };

// ---------------------------------------------------------------------------
// S1-1：shell 绑定密钥闸（默认 fail-closed / allowShell 显式放行 + 命令串检测）
// ---------------------------------------------------------------------------

describe('S1-1 shell 绑定默认 fail-closed + allowShell 命令串密钥检测', () => {
  const FILES = { '.env': 'SECRET_TOKEN=VALUE-LEAK\n' };
  const SHELL_PROGRAM = "return String(await tools.pwsh({ command: 'type .env' }));";

  function setup(loopCfg: typeof LOOP_ON, allowSensitive = false): {
    h: Harness; policies: Array<{ kind: string; name: string; path: string }>;
  } {
    const { runtime } = makeMockRuntime();
    const policies: Array<{ kind: string; name: string; path: string }> = [];
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => loopCfg,
      isSecretPath,
      allowSensitivePaths: () => allowSensitive,
      onCodeLoopPolicy: (event) => {
        policies.push(event);
        harness!.driver.writeCodeLoopPolicy(event);
      },
    });
    const h = makeHarness({
      task: 'shell 密钥闸演练。',
      files: FILES,
      config: { enableCode: true, codeLoop: { enabled: loopCfg.enabled, allowShell: loopCfg.allowShell } },
      executeCode: executor,
      script: (call) => (call === 0
        ? say(`<tf-code id="c1" description="shell 探测">${SHELL_PROGRAM}</tf-code>`)
        : say('<tf-final id="f9" summary="shell 闸演练完成"/>')),
    });
    harness = h;
    return { h, policies };
  }

  it('S1-1a. 默认（allowShell=false）→ code-loop-shell-disabled、零执行、台账', async () => {
    const { h, policies } = setup(LOOP_ON);
    try {
      await h.driver.runTurn();
      assert.equal(h.executedBash.length, 0, 'shell 零执行');
      assert.ok(!allPrompts(h).includes('VALUE-LEAK'), '密钥正文不进上下文');
      assert.ok(allPrompts(h).includes('code-loop-shell-disabled'), '结构化拒绝可见');
      assert.ok(policies.some((e) => e.kind === 'code-loop-secret-shell' && e.name === 'pwsh'), '策略台账带 name');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/fault').some((d) => d['fault'] === 'code-loop-secret-shell'), '台账可复核');
    } finally { h.cleanup(); }
  });

  it('S1-1b. allowShell=true + 密钥路径命令 → 拒绝（台账带命中路径）', async () => {
    const { h, policies } = setup({ ...LOOP_ON, allowShell: true });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedBash.length, 0, '含 .env 的 shell 命令零执行');
      assert.ok(!allPrompts(h).includes('VALUE-LEAK'), '密钥正文不进上下文');
      assert.ok(allPrompts(h).includes('code-loop-shell-disabled'), '拒绝原因可见');
      assert.ok(policies.some((e) => e.kind === 'code-loop-secret-shell' && e.path === '.env'), '台账带命中路径');
    } finally { h.cleanup(); }
  });

  it('S1-1c. allowShell=true + 普通命令 → 放行（宿主 shell 真执行）', async () => {
    const { runtime } = makeMockRuntime();
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => ({ ...LOOP_ON, allowShell: true }),
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: () => undefined,
    });
    const h = makeHarness({
      task: 'shell 放行演练。',
      config: { enableCode: true, codeLoop: { enabled: true, allowShell: true } },
      executeCode: executor,
      script: (call) => (call === 0
        ? say('<tf-code id="c1" description="普通 shell">return String(await tools.pwsh({ command: \'echo hi\' }));</tf-code>')
        : say('<tf-final id="f9" summary="shell 放行演练完成"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      assert.ok(h.executedBash.includes('echo hi'), '普通命令放行（宿主 pwsh 真被调用）');
      assert.ok(allPrompts(h).includes('ok:bash echo hi'), '程序拿到 shell 结果');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S1-2：tf-code 失败路径脱敏
// ---------------------------------------------------------------------------

describe('S1-2 tf-code 失败路径脱敏（不变量 6）', () => {
  it('S1-2a. 程序 print 密钥再 throw → 错误块无明文', async () => {
    const { runtime } = makeMockRuntime();
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => LOOP_ON,
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: () => undefined,
    });
    const h = makeHarness({
      task: '失败脱敏演练。',
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => (call === 0
        ? say('<tf-code id="c1" description="print 密钥后失败">console.log("SECRET_TOKEN=VALUE-LEAK"); throw new Error("API_KEY=abc-123 leaked");</tf-code>')
        : say('<tf-final id="f9" summary="失败脱敏演练完成"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      const errorBlock = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:error'))).find((b) => b.includes('kind=exception')) ?? '';
      assert.ok(errorBlock.includes('[tf-stream:error'), '错误块可见（不变量 3）');
      assert.ok(!errorBlock.includes('VALUE-LEAK'), '日志里的密钥值不进错误块');
      assert.ok(!errorBlock.includes('abc-123'), '异常消息里的密钥值不进错误块');
      assert.ok(errorBlock.includes('[REDACTED]'), '脱敏标记在位');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-1：run 谓词不被文件谓词循环误评
// ---------------------------------------------------------------------------

describe('S2-1 run 谓词只由代跑段评估（零 predicate-failed 误账）', () => {
  it('S2-1a. run 谓词场景零 acceptance-predicate-failed', async () => {
    const h = makeHarness({
      task: 'run 谓词误评演练。',
      config: RUN_CFG,
      // 文件谓词面在位（否则 HEAD 的误评循环根本不跑，对照不红）。
      deliveryFacts: { stat: () => null },
      bashOutput: (command) => {
        const m = /__TF_EXIT_([0-9a-f]+)=/.exec(command);
        return m === null ? 'ok\n__TF_EXIT=0' : `ok\n__TF_EXIT_${m[1]}=0`;
      },
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="run 谓词演练完成"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const planRecords = ledgerOf(h, 'plugin:tf-agent/plan');
      assert.equal(planRecords.filter((d) => d['reason'] === 'predicate-failed').length, 0, '零 predicate-failed 误账（不再对 run 谓词调 evaluatePredicate）');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/plan').some((d) => d['verified'] === 'c1' && d['by'] === 'run-predicate'), '代跑通过 → verified');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-2：barrier 成功 → run 谓词缓存失效
// ---------------------------------------------------------------------------

describe('S2-2 barrier 成功 → run 谓词缓存失效（必须重跑）', () => {
  it('S2-2a. 代跑失败 → tf-bash 改动 → 再收尾必须重跑代跑（不复用旧结论）', async () => {
    let predicateRuns = 0;
    const h = makeHarness({
      task: '缓存失效演练。',
      config: RUN_CFG,
      bashOutput: (command) => {
        if (command.includes('__TF_EXIT_')) {
          predicateRuns += 1;
          const m = /__TF_EXIT_([0-9a-f]+)=/.exec(command);
          const marker = m === null ? '__TF_EXIT' : `__TF_EXIT_${m[1]}`;
          // 第一次代跑失败，tf-bash 之后第二次通过。
          return predicateRuns === 1 ? `FAILED\n${marker}=1` : `All tests passed\n${marker}=0`;
        }
        return 'modified code\n__TF_EXIT=0';
      },
      script: (call) => {
        if (call === 0) return say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>');
        if (call === 1) return say('<tf-final id="f1" summary="第一次收尾（应被代跑失败拒绝）"/>');
        if (call === 2) return say('<tf-bash cmd="npm test" id="b1"/>');
        return say('<tf-final id="f3" summary="缓存失效演练完成"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', `应最终收敛：${JSON.stringify(reason)}`);
      assert.equal(predicateRuns, 2, `barrier 成功后代跑必须重跑（实际 ${predicateRuns} 次）`);
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-3 + ReDoS 残留：正则截断哨兵 / 风险源输入上限
// ---------------------------------------------------------------------------

describe('S2-3 正则行截断哨兵 + ReDoS 风险源输入上限', () => {
  it('S2-3a. 超长行中段的 foo + `foo$` → 不命中；行尾真命中仍命中', () => {
    const long = `${'x'.repeat(1500)}foo${'y'.repeat(600)}`;
    const mid = testTextBudgeted(long, 'foo$');
    assert.equal(mid.ok, true);
    assert.equal(mid.ok === true && mid.hit, false, '截断后 `foo$` 不成立（哨兵 \u0000 使 $ 不匹配）');
    const tail = testTextBudgeted('bar foo', 'foo$');
    assert.equal(tail.ok === true && tail.hit, true, '行尾真命中仍命中');
  });

  it('S2-3b. 风险源（alternation 量化组）+ 300 字符输入 → 结构化拒绝（不等于静默 miss）', () => {
    const risky = testTextBudgeted('a'.repeat(300), '(a|a)+$');
    assert.equal(risky.ok, false, '风险源超长输入结构化拒绝');
    assert.ok(risky.ok === false && risky.reason.includes('regex-budget-exceeded'), '错误信息说明原因');
    const shortOk = testTextBudgeted('foobar', '(foo|bar)+');
    assert.equal(shortOk.ok === true && shortOk.hit, true, '短输入仍可用（不误拒整个风险源）');
  });
});

// ---------------------------------------------------------------------------
// S2-4：分支预写异常不改判 barrier 结论
// ---------------------------------------------------------------------------

describe('S2-4 分支预写异常隔离（barrier 仍 ok）', () => {
  it('S2-4a. 预写内部抛错 → barrier 仍 ok、fault 台账在位、零执行分支体', async () => {
    const obs = new ObservationLedger();
    const original = obs.contentOf.bind(obs);
    let fired = false;
    obs.contentOf = (handle: string) => {
      const value = original(handle);
      // 只在**第一次**（分支预写）抛错；后续装配读同一句柄不得再炸（否则测不到隔离）。
      if (!fired && value !== null && value.includes('All tests passed')) {
        fired = true;
        throw new Error('injected-prewrite-boom');
      }
      return value;
    };
    const h = makeHarness({
      task: '预写异常演练。',
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      obs,
      script: (call) => (call === 0
        ? say('<tf-bash cmd="npm test" id="b1"><tf-on expect="All tests passed"><tf-write path="BRANCH.md" id="w1">x</tf-write></tf-on></tf-bash>')
        : say('<tf-final id="f9" summary="预写异常演练完成"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', '回合照常收敛');
      const b1 = ledgerOf(h, 'plugin:tf-agent/command').filter((d) => d['cmdId'] === 'b1' && d['status'] === 'ok');
      assert.ok(b1.length >= 1, 'barrier 结论仍是 ok（不被预写异常改判 failed）');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/fault').some((d) => d['fault'] === 'branch-prewrite-error'), '预写异常落 fault 台账');
      // 分支体未执行（异常发生在 expect 判定前）
      assert.ok(!h.executedWrites.includes('BRANCH.md'), '分支体零执行');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-5：分支写继承 barrier 序位（同流后声明的读必须读到写后内容）
// ---------------------------------------------------------------------------

describe('S2-5 分支写与同流读的写序', () => {
  it('S2-5a. barrier+tf-on 分支写 → 同流 tf-read 读到写后内容', async () => {
    const h = makeHarness({
      task: '同流写序演练。',
      files: { 'out.txt': 'OLD-CONTENT\n' },
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => (call === 0
        ? say('<tf-bash cmd="npm test" id="b1"><tf-on expect="All tests passed"><tf-write path="out.txt" id="w1">NEW-CONTENT</tf-write></tf-on></tf-bash>'
          + '<tf-read path="out.txt" id="r1"/>')
        : say('<tf-final id="f9" summary="同流写序演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      const writeAt = h.order.indexOf('write:out.txt');
      const readAt = h.order.indexOf('read:out.txt');
      assert.ok(writeAt !== -1, '分支写真实执行');
      assert.ok(readAt !== -1, '读真实执行');
      assert.ok(writeAt < readAt, `读必须在写之后（实际顺序 ${h.order.join(' → ')}）`);
      const req2 = h.wireRequests[1]?.texts.join('\n') ?? '';
      assert.ok(req2.includes('NEW-CONTENT'), '读结果 = 写后内容');
      assert.ok(!req2.includes('OLD-CONTENT'), '不注入旧内容');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-6：tf-call 写族 → 预取失效（写后读真实执行）
// ---------------------------------------------------------------------------

describe('S2-6 tf-call 写族 → 预取缓存失效', () => {
  it('S2-6a. 预取 helper.ts → tf-call write 改写 → 再读必须真实执行并读到新内容', async () => {
    const h = makeHarness({
      task: 'tf-call 写后读演练。',
      files: {
        'src/index.ts': "import { helper } from './helper';\nexport const main = (): string => helper();\n",
        'src/helper.ts': 'OLD-HELPER\n',
      },
      config: { speculativePrefetch: { enabled: true } },
      toolsServiceSchemas: [{ name: 'write', description: '写文件' }],
      script: (call) => {
        if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
        // 同一请求内：先写（blocking）→ 依赖它的读。HEAD 上这次读会命中预取快照（旧文）。
        if (call === 1) {
          return say('<tf-call name="write" id="c1">{"file_path":"src/helper.ts","content":"NEW-HELPER"}</tf-call>'
            + '<tf-read path="src/helper.ts" id="r2" depends_on="c1"/>');
        }
        return say('<tf-final id="f9" summary="tf-call 写后读演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.executedWrites.includes('src/helper.ts'), 'tf-call 写真实执行');
      assert.ok(h.executedReads.includes('src/helper.ts'), '写后读真实执行（未命中过期预取快照）');
      const joined = allPrompts(h);
      assert.ok(joined.includes('NEW-HELPER'), '注入写后内容');
      assert.ok(!joined.includes('OLD-HELPER'), '不注入预取的旧内容');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-1：原生 tool_call 成功也 reveal
// ---------------------------------------------------------------------------

describe('S3-1 原生 tool_call 成功 → 工具 schema 不撤回', () => {
  it('S3-1a. 原生 web_search 成功后下一请求 tools 仍含完整 schema', async () => {
    const schemas = [
      { name: 'read', description: '读文件' },
      { name: 'web_search', description: '搜索' },
      { name: 'write', description: '写文件' },
    ];
    const h = makeHarness({
      task: '原生 reveal 演练。',
      config: { nativeTools: true, toolIndexing: { enabled: true } },
      toolsServiceSchemas: schemas,
      script: (call) => {
        if (call === 0) {
          const args = JSON.stringify({ query: 'x' });
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '先搜一下。\n' } as Chunk;
            yield { type: 'tool-call-delta', index: 1, id: 'n1', name: 'web_search', argumentsDelta: args } as Chunk;
            yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'n1', name: 'web_search', arguments: args } } as Chunk;
            yield { type: 'finish', reason: { kind: 'tool-calls' } } as Chunk;
          })();
        }
        return say('<tf-final id="f9" summary="原生 reveal 演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const tools = h.wireRequests[1]?.tools as Array<{ name?: string }> | undefined;
      assert.ok(tools !== undefined, '第二请求仍带 tools');
      assert.ok(tools!.some((t) => t.name === 'web_search'), '原生用过的工具 schema 不被撤回');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/surface').some((d) => d['event'] === 'tool-index-reveal' && d['name'] === 'web_search'), 'reveal 台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-2：冷行 sha 与状态块同源（磁盘 sha）
// ---------------------------------------------------------------------------

describe('S3-2 冷行 sha 取磁盘 sha（不拿旧正文指纹冒充）', () => {
  const big = Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} — padding padding padding padding padding padding`).join('\n');
  const COMPACT = {
    // v0.6.6：协议前缀 +tf-history 后最小预算升至 ~7.6k；7.2k 会触发 task-budget-floor。
    maxInputTokens: 8_000,
    // 0.5.4 调整批次：显式沿用旧水位（0.7/0.56）。
    compaction: { highWater: 0.7, lowWater: 0.56 },
    compactAggressiveness: 'balanced' as const,
    keepRecent: 3,
    maxSummaryChars: 4_000,
    surfaceCompaction: true,
    effectElision: false,
    stateDigest: false,
    observeBudgetTokens: 0,
    resultLifecycle: { enabled: true, coldAfterCompactions: 1 },
  };

  it('S3-2a. 外部改写后冷行 sha = 磁盘现状（非句柄旧文指纹）', async () => {
    const consoleLines = [
      // turn 内：读 a（大）→ 读 b（大，触发压缩 → a 降冷）
    ];
    void consoleLines;
    const h = makeHarness({
      task: '冷行 sha 演练。',
      files: { 'a.txt': big, 'b.txt': big },
      config: COMPACT,
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) {
          // 外部改写 a.txt（与句柄正文不同、与登记时 mtime 无关）——冷行必须给出磁盘现状 sha。
          writeFileSync(join(h.root, 'a.txt'), 'EXTERNAL-CONTENT\n', 'utf8');
          return say('<tf-read path="b.txt" id="r2"/>');
        }
        return say('<tf-final id="f9" summary="冷行 sha 演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const joined = allPrompts(h);
      const cold = /\[cleared tool-result[^\]]*\]/.exec(joined)?.[0] ?? '';
      assert.ok(cold.includes('sha='), `冷行应带 sha：${cold}`);
      assert.ok(cold.includes(sha16('EXTERNAL-CONTENT\n')), `冷行 sha = 磁盘现状（${cold}）`);
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-3：minClearChars 推迟有上限
// ---------------------------------------------------------------------------

describe('S3-3 minClearChars 连续推迟上限（超限强制清理）', () => {
  const big = (n: number): string => Array.from({ length: 200 }, (_, i) => `f${n} line ${i + 1} — padding padding padding padding padding padding`).join('\n');
  it('S3-3a. 连续推迟 3 次后强制清理（forced-after-deferrals 台账 + 冷行出现）', async () => {
    const h = makeHarness({
      task: '推迟上限演练。',
      files: { 'a.txt': big(1), 'b.txt': big(2), 'c.txt': big(3), 'd.txt': big(4) },
      config: {
        // v0.6.6：协议前缀 +tf-history 后最小预算升至 ~7.6k；7.2k 会触发 task-budget-floor。
    maxInputTokens: 8_000,
        compactAggressiveness: 'balanced',
        keepRecent: 3,
        maxSummaryChars: 4_000,
        surfaceCompaction: true,
        effectElision: false,
        stateDigest: false,
        observeBudgetTokens: 0,
        resultLifecycle: { enabled: true, coldAfterCompactions: 1, minClearChars: 1_000_000_000 },
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>');
        if (call === 2) return say('<tf-read path="c.txt" id="r3"/>');
        if (call === 3) return say('<tf-read path="d.txt" id="r4"/>');
        if (call === 4) return say('<tf-read path="a.txt" id="r5"/>');
        return say('<tf-final id="f9" summary="推迟上限演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const cache = ledgerOf(h, 'plugin:tf-agent/cache');
      const forced = cache.filter((d) => d['event'] === 'forced-after-deferrals');
      assert.ok(forced.length >= 1, `超过推迟上限必须强制清理（cache 台账：${JSON.stringify(cache.map((d) => d['event']))}）`);
      assert.ok(cache.filter((d) => d['event'] === 'deferred-below-threshold').length <= 3, '推迟次数有上限（≤3）');
      assert.ok(allPrompts(h).includes('[cleared tool-result'), '强制清理后冷行出现');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-4：run 谓词参数剥引号（解析层）
// ---------------------------------------------------------------------------

describe('S3-4 run / run_output_contains 参数剥引号', () => {
  it('S3-4a. run("npm test", exit=0) 与带引号 needle 均去引号', () => {
    const run = parseAcceptancePredicate('通过 :: run("npm test", exit=0)', { extended: true });
    assert.deepEqual(run.predicate, { kind: 'run', cmd: 'npm test', exit: 0 });
    const contains = parseAcceptancePredicate('日志 :: run_output_contains(npm test, "0 failures", exit=0)', { extended: true });
    assert.deepEqual(contains.predicate, { kind: 'run-output', cmd: 'npm test', needle: '0 failures', exit: 0 });
  });
});

// ---------------------------------------------------------------------------
// S3-6：forEach items 总数上限
// ---------------------------------------------------------------------------

describe('S3-6 tf-batch forEach items 总数上限', () => {
  it('S3-6a. 跨 op 累计超过 512 → op 级结构化拒绝（不部分执行超限 op）', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) files[`a${i}.txt`] = `A${i}`;
    for (let i = 0; i < 300; i++) files[`b${i}.txt`] = `B${i}`;
    const body = JSON.stringify({
      ops: [
        { tool: 'tf-read', forEach: { glob: 'a*.txt' } },
        { tool: 'tf-read', forEach: { glob: 'b*.txt' } },
      ],
    });
    const h = makeHarness({
      task: 'forEach 上限演练。',
      files,
      config: { toolBatch: { enabled: true, maxOps: 8, maxItems: 400 } },
      script: (call) => (call === 0
        ? say(`<tf-batch id="ba1">${body}</tf-batch>`)
        : say('<tf-final id="f9" summary="forEach 上限演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedReads.length, 300, `第一个 op 照常执行、第二个 op 整体拒绝（实际 ${h.executedReads.length}）`);
      const opStatus = (ledgerOf(h, 'plugin:tf-agent/command')[0]?.['opStatus'] ?? []) as Array<{ op: number; status: string }>;
      assert.ok(opStatus.some((o) => o.op === 1 && o.status === 'failed'), `第二个 op 落 op 级失败（${JSON.stringify(opStatus)}）`);
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-7：段边界接降冷（lifecycle 时钟推进）
// ---------------------------------------------------------------------------

describe('S3-7 段边界接降冷（lifecycle 时钟推进，台账可复核）', () => {
  const big = (n: number): string => Array.from({ length: 80 }, (_, i) => `t${n} line ${i + 1} — padding padding padding padding`).join('\n');
  it('S3-7a. 段边界触发 lifecycle（result-lifecycle-cold 台账 + compactionSeq 推进）', async () => {
    const h = makeHarness({
      task: '段边界降冷演练。',
      files: { 'a.txt': big(1), 'b.txt': big(2), 'c.txt': big(3), 'd.txt': big(4) },
      config: {
        segmentMaxChars: 3_000,
        keepRecent: 3,
        resultLifecycle: { enabled: true, coldAfterCompactions: 1 },
      },
      script: (call) => {
        const idx = Math.floor(call / 2);
        if (call % 2 === 0) return say(`<tf-read path="${['a.txt', 'b.txt', 'c.txt', 'd.txt'][idx % 4]}" id="r${idx + 1}"/>`);
        return say(`<tf-final id="f${idx + 1}" summary="turn ${idx + 1} 完成"/>`);
      },
    });
    try {
      // 多回合：段边界只在**回合开始**触发（每回合一个新任务 → #segmentKeepFrom 前移）。
      for (let i = 0; i < 4; i++) {
        if (i > 0) h.driver.pushUserTask(`段边界第 ${i + 1} 回合：读大文件。`);
        const reason = await h.driver.runTurn();
        assert.equal(reason.kind, 'completed', `turn${i + 1} 应收敛：${JSON.stringify(reason)}`);
      }
      const records = h.driver.snapshot().records;
      assert.ok(records.some((r) => r.kind === 'fault' && r.fault === 'segment-drop'), '段边界确实发生');
      const lifecycle = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'result-lifecycle-cold');
      assert.ok(lifecycle.length >= 1, '段边界跑过 lifecycle（此前只重置基线、不降冷）');
      assert.ok(lifecycle.some((d) => typeof d['compactionSeq'] === 'number'), 'compactionSeq 已推进（龄期时钟同源）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-8：obs contentIdentityEntries 惰性 + fileBindings 上限
// ---------------------------------------------------------------------------

describe('S3-8 obs 绑定表有界 + 状态块条目惰性', () => {
  it('S3-8a. 登记 600 个绑定 → 上限 512；entries 取最近 max 条且每路径取最后句柄', () => {
    const obs = new ObservationLedger();
    for (let i = 0; i < 600; i++) {
      obs.registerFileBinding(`obs:read:h${i}@v1`, { path: `f${i}.txt`, mtimeMs: i, size: i });
    }
    const entries = obs.contentIdentityEntries(5);
    assert.equal(entries.length, 5);
    assert.deepEqual(entries.map((e) => e.path), ['f599.txt', 'f598.txt', 'f597.txt', 'f596.txt', 'f595.txt'], '最近登记优先');
    // 同路径重登记 → 取最后句柄
    obs.registerFileBinding('obs:read:h599b@v1', { path: 'f599.txt', mtimeMs: 1, size: 1 });
    assert.equal(obs.contentIdentityEntries(1)[0]!.handle, 'obs:read:h599b@v1');
    // 上限：被淘汰的最旧绑定不再返回
    assert.ok(!obs.contentIdentityEntries(1000).some((e) => e.path === 'f0.txt'), '超上限的最旧绑定被淘汰（512 上限）');
  });
});

// ---------------------------------------------------------------------------
// S3-9 / S3-11：分支体字面量不误拒 / 空 re: 源结构化拒绝
// ---------------------------------------------------------------------------

describe('S3-9/S3-11 分支 expect 的解析面', () => {
  it('S3-9a. 分支体正文里的字面量 `<tf-on` 不被误判为嵌套（写照常执行）', async () => {
    const h = makeHarness({
      task: '字面量分支演练。',
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => (call === 0
        ? say('<tf-bash cmd="npm test" id="b1"><tf-on expect="All tests passed"><tf-write path="LIT.md" id="w1">literal <tf-on expect="x"> text</tf-write></tf-on></tf-bash>')
        : say('<tf-final id="f9" summary="字面量分支演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.executedWrites.includes('LIT.md'), '分支写执行（字面量不构成嵌套）');
      assert.ok(!allPrompts(h).includes('branch-nested-on'), '不误拒');
    } finally { h.cleanup(); }
  });

  it('S3-11a. expect="re:"（空源）→ 结构化拒绝、零执行', async () => {
    const h = makeHarness({
      task: '空正则演练。',
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => (call === 0
        ? say('<tf-bash cmd="npm test" id="b1"><tf-on expect="re:"><tf-write path="EMPTY.md" id="w1">x</tf-write></tf-on></tf-bash>')
        : say('<tf-final id="f9" summary="空正则演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(!h.executedWrites.includes('EMPTY.md'), '空 re: 源零执行');
      assert.ok(allPrompts(h).includes('branch-bad-expect-regex'), '结构化拒绝可见');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'tf-on-refused' && d['reason'] === 'bad-expect-regex'), '拒绝落台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-10：分支 expect 用未截断原文（codeLoop head 截断不影响匹配）
// ---------------------------------------------------------------------------

describe('S3-10 分支 expect 对截断输出仍按未截断原文匹配', () => {
  it('S3-10a. codeLoop headLines=1 时 expect 命中第三行 → 分支写执行', async () => {
    const { runtime } = makeMockRuntime();
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => ({ ...LOOP_ON, headLines: 1 }),
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: () => undefined,
    });
    const h = makeHarness({
      task: '截断 expect 演练。',
      config: { enableCode: true, codeLoop: { enabled: true, headLines: 1 }, branchPrewrite: { enabled: true } },
      executeCode: executor,
      script: (call) => (call === 0
        ? say([
          '<tf-code id="c1" description="三行返回值">',
          "return 'LINE1\\nLINE2\\nLINE3';",
          '<tf-on expect="LINE3">',
          '<tf-write path="TRUNC.md" id="w1">matched</tf-write>',
          '</tf-on>',
          '</tf-code>',
        ].join('\n'))
        : say('<tf-final id="f9" summary="截断 expect 演练完成"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      assert.ok(h.executedWrites.includes('TRUNC.md'), '按未截断原文命中 LINE3（注入面 head 截断不影响分支判定）');
    } finally { h.cleanup(); }
  });
});
