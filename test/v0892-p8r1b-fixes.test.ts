// test/v0892-p8r1b-fixes.test.ts —— P8 审查第一轮**第二批**修复（S2-9~S2-16 + 13 项 S3 + 遗留安全缺口）
//
// 覆盖（每条一个独立可回退面；对照组证据见实现报告——在 HEAD 1b1422a 副本上跑本文件，
// 下列断言逐条失败）：
//   S2-9  run 谓词只在有 tf-final 候选时评估 + 每任务/每 revision 缓存（不重复代跑）；
//   S2-10 代跑桥接回合 signal：取消 → 作废、不落 verified；
//   S2-11 代跑 mapped.arguments 带 cwd=projectDir；
//   S2-12 证据面：nonce 标记 / fail-closed / needle 不匹配标记行 / 白名单字符面；
//   S2-13 白名单固定参数形态（纯函数层见 v087 W1）；
//   S2-14 模型可控正则预算（select / where / 分支 expect / 验收谓词）；
//   S2-15 kept 为空不传 tools（也不传 toolChoice）；
//   S2-16 plan 投影模式不注入工具索引尾块；
//   S3-3  短观测块不降冷（skipped-too-short）；
//   S3-4  单文件 >1MB 不进状态块（skipped-too-large）；
//   S3-5  笔记入台账/清单前过 redactSecrets；
//   S3-6/S3-7 任务边界清 #branchRefusals / #toolIndexRevealed（跨任务不泄漏）；
//   S3-8  code 通道 preset 来源不追加内环协议段（假陈述）；
//   S3-9  where 扫描器跳过 re: 原子内部括号（line.matches(re:^(a|b)$) 可用）；
//   S3-10 expect_sha 回执带真实 tf-peek 句柄；
//   S3-12 tf-on 缓冲上限（8KB → malformed 并释放）；
//   安全  默认 <tf-code> 通道 tools.read('.env') / tools.write('.env') 同闸拒绝。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { createCodeExecutor } from '../src/entry/ptc-bridge.ts';
import { isSecretPath } from '../src/kernel/security.ts';
import { TfStreamParser } from '../src/kernel/parser.ts';
import { evaluatePredicate } from '../src/kernel/delivery.ts';
import { COLD_MIN_GAIN_CHARS, coldRewriteGain, isColdGainWorthwhile } from '../src/kernel/result-lifecycle.ts';
import { isRunCommandWhitelisted } from '../src/kernel/delivery.ts';
import { projectOutput, parseWhereExpr } from '../src/kernel/tool-batch.ts';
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
  systemPrompts: string[];
  wireRequests: WireRequest[];
  ledger: LedgerRecord[];
  executedReads: string[];
  executedWrites: string[];
  executedBash: string[];
  bashArgs: Record<string, unknown>[];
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
  onBash?: (command: string, args: Record<string, unknown>) => { throwMessage: string } | null;
  readFailure?: (rel: string, attempt: number) => string | null;
  onReadFailure?: (rel: string) => void;
}

/** 默认 bash 输出：从命令里提取本次 nonce 并回显退出码（S2-12③ 的真实 shell 行为）。 */
function bashDefaultOutput(command: string): string {
  const m = /__TF_EXIT_([0-9a-f]+)=/.exec(command);
  return m === null ? `ok:bash ${command}\n__TF_EXIT=0` : `ok:bash ${command}\n__TF_EXIT_${m[1]}=0`;
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v0892-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const systemPrompts: string[] = [];
  const wireRequests: WireRequest[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const executedWrites: string[] = [];
  const executedBash: string[] = [];
  const bashArgs: Record<string, unknown>[] = [];
  const attemptCounters = new Map<string, number>();
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    return {
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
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
            opts.onReadFailure?.(rel);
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
          const hooked = opts.onBash?.(command, args) ?? null;
          if (hooked !== null) throw new Error(hooked.throwMessage);
          const out = opts.bashOutput !== undefined ? opts.bashOutput(command) : bashDefaultOutput(command);
          return { callId: c.id, result: { content: [{ type: 'text', text: out }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    };
  };
  const ports: DriverPorts = {
    stream: (options) => {
      systemPrompts.push(options.messages.filter((m) => m.role === 'system')
        .map((m) => m.content.map((b) => b.text ?? '').join('')).join('\n'));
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
    ...opts.config,
  });
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, root, prompts, systemPrompts, wireRequests, ledger,
    executedReads, executedWrites, executedBash, bashArgs,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const allPrompts = (h: Harness): string => h.prompts.join('\n');
const COMPACT: Partial<StreamDriverConfig> = {
  maxInputTokens: 7_500,
  // 0.6.0：内容寻址默认关（成本审计），本文件考状态块，显式开启。
  contentIdentity: { enabled: true },
  // 0.5.4 调整批次：显式沿用旧水位（0.7/0.56）——既有断言以旧触发阈值为前提。
  compaction: { highWater: 0.7, lowWater: 0.56 },
  compactAggressiveness: 'balanced',
  keepRecent: 3,
  maxSummaryChars: 4_000,
  surfaceCompaction: true,
  effectElision: false,
  stateDigest: false,
  observeBudgetTokens: 0,
};
const RUN_CFG = { propheticFinal: { enabled: true }, finalCheck: true, enablePlan: true };

// ---------------------------------------------------------------------------
// S2-12：run 谓词证据面
// ---------------------------------------------------------------------------

describe('S2-12 run 谓词证据面（nonce / fail-closed / needle / 字符面）', () => {
  it('S2-12a. 固定标记（无 nonce）→ fail-closed 未通过（旧行为会误判通过）', async () => {
    const h = makeHarness({
      task: '伪造标记演练。',
      config: RUN_CFG,
      bashOutput: () => 'TEST OK\n__TF_EXIT=0',
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="伪造标记演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedBash.length, 1, '代跑恰好一次');
      const rejected = ledgerOf(h, 'plugin:tf-agent/plan').find((d) => d['rejected'] === 'c1');
      assert.ok(rejected !== undefined, '无本次 nonce 标记 → 未通过（fail-closed），不落 verified');
      assert.equal(ledgerOf(h, 'plugin:tf-agent/plan').filter((d) => d['verified'] === 'c1').length, 0, '无 verified 台账');
    } finally { h.cleanup(); }
  });

  it('S2-12b. 真 nonce 标记 → 通过（证据不可伪造但真实回显可读）', async () => {
    const h = makeHarness({
      task: '真标记演练。',
      config: RUN_CFG,
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="真标记演练完成"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.match(h.executedBash[0]!, /__TF_EXIT_[0-9a-f]{16}=/, '标记带 16-hex nonce');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/plan').some((d) => d['verified'] === 'c1' && d['by'] === 'run-predicate'));
    } finally { h.cleanup(); }
  });

  it('S2-12c. run_output_contains 的 needle 不命中标记行本身（"0" 不算证据）', async () => {
    const h = makeHarness({
      task: 'needle 演练。',
      config: RUN_CFG,
      bashOutput: (command) => {
        const m = /__TF_EXIT_([0-9a-f]+)=/.exec(command);
        return `no digits in real output\n__TF_EXIT_${m?.[1] ?? 'x'}=0`;
      },
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 输出含 0 :: run_output_contains(npm test, "0", exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="needle 演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      // 剔除标记行后输出不含 "0" → 未通过（旧实现会命中 `__TF_EXIT=0` 误判通过）
      assert.ok(ledgerOf(h, 'plugin:tf-agent/plan').some((d) => d['rejected'] === 'c1'), 'needle 不得命中标记行');
    } finally { h.cleanup(); }
  });

  it('S2-12d. 白名单字符面：注释/引号/转义/变量注入/换行一律拒', () => {
    for (const bad of ['npm test # x', 'npm "test"', "npm 'test'", 'npm test\\', 'npm $HOME', 'npm test\n']) {
      assert.equal(isRunCommandWhitelisted(bad).ok, false, `必须拒绝: ${JSON.stringify(bad)}`);
    }
  });
});

// ---------------------------------------------------------------------------
// S2-9 / S2-10 / S2-11
// ---------------------------------------------------------------------------

describe('S2-9/S2-10/S2-11 run 谓词的执行纪律', () => {
  it('S2-9. 同一 revision 下失败结论被缓存：两次 final 只代跑一次', async () => {
    const h = makeHarness({
      task: '缓存演练。',
      config: RUN_CFG,
      // 固定标记：新旧实现都判"未通过"（旧：解析到 exit 1；新：无本次 nonce → fail-closed），
      // 差异只在**代跑次数**（旧实现每个请求边界重跑，新实现按 revision 缓存）。
      bashOutput: () => 'TEST FAILED\n__TF_EXIT=1',
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan><tf-final id="f1" summary="缓存演练完成"/>')
        : say('<tf-final id="f2" summary="仍未通过，如实写明未完成项：测试失败"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.prompts.length >= 2, `至少两次请求（实际 ${h.prompts.length}）`);
      assert.equal(h.executedBash.length, 1, `同一 revision 只代跑一次（实际 ${h.executedBash.length}）`);
    } finally { h.cleanup(); }
  });

  it('S2-10. 代跑期间回合取消 → 作废、不落 verified（aborted 台账）', async () => {
    let harness: Harness | undefined;
    const h = makeHarness({
      task: '取消演练。',
      config: RUN_CFG,
      onBash: () => {
        harness!.driver.cancel(new Error('test cancel'));
        return { throwMessage: 'aborted by test' };
      },
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="取消演练收尾"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      const plan = ledgerOf(h, 'plugin:tf-agent/plan');
      assert.ok(plan.some((d) => d['aborted'] === 'c1' && d['reason'] === 'turn-aborted'), '取消落 aborted 台账');
      assert.equal(plan.filter((d) => d['verified'] === 'c1').length, 0, '取消后不落 verified');
    } finally { h.cleanup(); }
  });

  it('S2-11. 代跑参数带 cwd=projectDir（sessionCwd ≠ projectDir 不再跑错目录）', async () => {
    const h = makeHarness({
      task: 'cwd 演练。',
      config: RUN_CFG,
      script: (call) => (call === 0
        ? say('<tf-plan id="p1">\n- [c1] 测试通过 :: run(npm test, exit=0)\n</tf-plan>')
        : say('<tf-final id="f1" summary="cwd 演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.bashArgs.length, 1);
      assert.equal(h.bashArgs[0]!['cwd'], h.root, 'cwd = projectDir（与 build 校验同口径）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-14 / S3-9：正则预算
// ---------------------------------------------------------------------------

describe('S2-14/S3-9 模型可控正则预算与 where 扫描器', () => {
  it('S2-14a. select 嵌套量词 / 超长源 → 结构化 regex-budget-exceeded', () => {
    const nested = projectOutput('a\nb\n', { select: 're:^(a+)+$' }, 40);
    assert.ok('error' in nested && nested.error.includes('regex-budget-exceeded'), `嵌套量词拒绝（${JSON.stringify(nested)}）`);
    const long = projectOutput('a\n', { select: `re:${'a'.repeat(210)}` }, 40);
    assert.ok('error' in long && long.error.includes('regex-budget-exceeded'), '超长源拒绝');
    const bigRepeat = projectOutput('a\n', { select: 're:a{5000}' }, 40);
    assert.ok('error' in bigRepeat && bigRepeat.error.includes('regex-budget-exceeded'), '超大重复拒绝');
  });

  it('S2-14b. 验收谓词 regex 过预算 → fail-closed（detail 带 regex-budget-exceeded）', () => {
    const facts = { stat: () => ({ exists: true, bytes: 4, sha256: 'x', text: 'aaaa\n' }) };
    const v = evaluatePredicate({ kind: 'regex', path: 'a.txt', pattern: '^(a+)+$', flags: '' }, facts);
    assert.equal(v.ok, false);
    assert.ok(v.detail.includes('regex-budget-exceeded'), v.detail);
  });

  it('S3-9. where 扫描器跳过 re: 原子内部括号：line.matches(re:^(a|b)$) 可用', () => {
    const parsed = parseWhereExpr('line.matches(re:^(a|b)$)');
    assert.equal(parsed.ok, true, `应可解析（${'error' in parsed ? parsed.error : ''}）`);
    if (!parsed.ok) return;
    assert.equal(parsed.test('a'), true);
    assert.equal(parsed.test('c'), false);
    const out = projectOutput('a\nc\nb\n', { where: 'line.matches(re:^(a|b)$)' }, 40);
    assert.ok(!('error' in out));
    assert.equal(out.matched, 2);
  });

  it('S2-14c. 分支 expect 嵌套量词 → tf-on-refused（零执行分支体）', async () => {
    const h = makeHarness({
      task: '分支正则预算演练。',
      files: { 'a.txt': 'A\n' },
      config: { branchPrewrite: { enabled: true }, requireFinal: false },
      bashOutput: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!\n',
      script: (call) => (call === 0
        ? say('<tf-bash cmd="npm test" id="b1"><tf-on expect="re:^(a+)+$"><tf-write path="BR.md" id="w1">x</tf-write></tf-on></tf-bash>')
        : say('<tf-final id="f1" summary="预算演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'tf-on-refused' && d['reason'] === 'bad-expect-regex'), '结构化拒绝');
      assert.equal(h.executedWrites.includes('BR.md'), false, '分支体零执行');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-15 / S2-16 / S3-7：工具索引
// ---------------------------------------------------------------------------

const MANY_SCHEMAS = Array.from({ length: 4 }, (_, i) => ({
  name: `tool_${i}`,
  description: `工具 ${i} 说明 padding padding padding padding`,
  parameters: { a: { type: 'string' } },
}));

describe('S2-15/S2-16/S3-7 工具索引与任务边界', () => {
  it('S2-15. kept 为空 → 请求不带 tools/toolChoice（索引行照常）', async () => {
    const h = makeHarness({
      task: '空 kept 演练。',
      toolsServiceSchemas: MANY_SCHEMAS,
      config: { nativeTools: true, toolIndexing: { enabled: true, maxChars: 1, maxDefs: 1 }, requireFinal: false },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.wireRequests[1]!;
      assert.equal(req2.tools, undefined, 'kept 为空 → 不传 tools 字段（空数组会 400）');
      assert.equal(req2.toolChoice, undefined, '不传 toolChoice');
      assert.ok(req2.texts.join('\n').includes('[tf-tool-index]'), '索引行仍进尾块（模型可声明）');
    } finally { h.cleanup(); }
  });

  it('S3-7. 任务边界清 #toolIndexRevealed：新任务首请求不带旧任务展开的 schema', async () => {
    const h = makeHarness({
      task: '第一任务：声明使用 tool_2。',
      toolsServiceSchemas: MANY_SCHEMAS,
      config: { nativeTools: true, toolIndexing: { enabled: true, maxChars: 1, maxDefs: 1 }, requireFinal: false },
      script: (call) => {
        if (call === 0) return say('<tf-call name="tool_2" id="c1">{"a":"x"}</tf-call>');
        if (call === 1) return say('<tf-final id="f9" summary="done"/>');
        if (call === 2) return say('<tf-read path="a.txt" id="r1"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const firstTaskRevealed = h.wireRequests.some((r) => Array.isArray(r.tools) && (r.tools as Array<{ name?: string }>).some((t) => t.name === 'tool_2'));
      assert.ok(firstTaskRevealed, '第一任务内声明后确实展开（前提成立）');
      const before = h.wireRequests.length;
      h.driver.pushUserTask('第二任务：只读。');
      await h.driver.runTurn();
      const secondFirst = h.wireRequests[before]!;
      assert.equal(secondFirst.tools, undefined, '新任务首请求不携带旧任务的展开 schema（revealed 已清）');
      const secondNext = h.wireRequests[before + 1]!;
      assert.ok(secondNext.texts.join('\n').includes('[tf-tool-index]'), '工具仍以索引形式可达');
    } finally { h.cleanup(); }
  });

  it('S2-16. plan 投影模式不注入索引尾块（wire 侧本就不套索引）', async () => {
    const h = makeHarness({
      task: 'plan 索引演练。',
      toolsServiceSchemas: MANY_SCHEMAS,
      config: { nativeTools: true, assemblyPolicy: 'plan', toolIndexing: { enabled: true, maxChars: 1, maxDefs: 1 }, requireFinal: false },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(!allPrompts(h).includes('[tf-tool-index]'), 'plan 模式零索引行（消除假陈述）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-3 / S3-4：结果生命周期与状态块体量
// ---------------------------------------------------------------------------

describe('S3-3/S3-4 生命周期与状态块', () => {
  it('S3-4. 单文件 > 1MB 不进状态块（skipped-too-large 台账）', async () => {
    const big = 'x'.repeat(1_100_000);
    const h = makeHarness({
      task: '大文件状态块演练。',
      files: { 'big.txt': big, 'small.txt': 'small\n' },
      config: { ...COMPACT, noteLog: { enabled: false } },
      script: (call) => {
        if (call < 2) return say('<tf-read path="big.txt" id="rb"/>');
        if (call < 4) return say('<tf-read path="small.txt" id="rs"/>');
        if (call < 10) return say(`padding ${'read '.repeat(400)}`);
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const skipped = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['event'] === 'skipped-too-large');
      assert.ok(skipped.length >= 1, '大文件跳过并记账');
      const block = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:content-state]'))).find((b) => b.startsWith('[tf-stream:content-state]'));
      assert.ok(block === undefined || !block.includes('big.txt sha='), '大文件不写摘要进状态块');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-3：短观测块不降冷（负收益跳过）
// ---------------------------------------------------------------------------

describe('S3-3 短观测块不降冷（纯函数判据）', () => {
  it('S3-3. 占位行不比原块短 → 负收益，不降冷；saved 永不为负', () => {
    const placeholder = '[cleared tool-result handle=obs:read:r1@v1 key=a.txt（可用 tf-peek handle="obs:read:r1@v1" 取回原文）]';
    const tinyBlock = '[tf-stream:observation handle=obs:read:r1@v1 key=a.txt]\nx';
    assert.ok(coldRewriteGain(tinyBlock, placeholder) < 0, '短块的收益为负（原实现会写出负 saved）');
    assert.equal(isColdGainWorthwhile(tinyBlock, placeholder), false, '负收益块必须跳过');
    const bigBlock = `[tf-stream:observation handle=obs:read:r2@v1 key=b.txt]\n${'line\n'.repeat(300)}`;
    assert.ok(coldRewriteGain(bigBlock, placeholder) > 0);
    assert.equal(isColdGainWorthwhile(bigBlock, placeholder), true, '大块照常降冷');
    // 阈值余量：收益 < COLD_MIN_GAIN_CHARS 的块也不值得改写（省不下一次缓存失效）
    const marginal = 'x'.repeat(placeholder.length + COLD_MIN_GAIN_CHARS - 1);
    assert.equal(isColdGainWorthwhile(marginal, placeholder), false, '收益不足余量 → 跳过');
  });
});

// ---------------------------------------------------------------------------
// S3-2：退避可取消
// ---------------------------------------------------------------------------

describe('S3-2 退避可取消', () => {
  it('S3-2. 退避期间取消 → 不再派发下一次重试', async () => {
    let harness: Harness | undefined;
    let readAttempts = 0;
    const h = makeHarness({
      task: '退避取消演练。',
      files: { 'lock.txt': 'A\n' },
      config: { maxSteps: 2, transientRetry: { enabled: true, maxRetries: 2 } },
      readFailure: () => 'EBUSY: resource busy or locked, unlink',
      onReadFailure: () => {
        readAttempts += 1;
        if (readAttempts === 1) harness!.driver.cancel(new Error('cancel during backoff'));
      },
      script: (call) => (call === 0
        ? say('<tf-read path="lock.txt" id="r1"/>')
        : say('<tf-final id="f9" summary="取消后收尾：读取未完成"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      assert.equal(readAttempts, 1, `取消后不再派发重试（实际尝试 ${readAttempts} 次）`);
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-5：笔记脱敏
// ---------------------------------------------------------------------------

describe('S3-5 笔记脱敏', () => {
  it('S3-5. [note:] 里的密钥赋值被 redactSecrets（台账/清单都不落原文）', async () => {
    const h = makeHarness({
      task: '笔记脱敏演练。',
      config: { ...COMPACT, maxInputTokens: 7_800, noteLog: true },
      script: (call) => (call === 0
        ? say('<tf-read path="a.txt" id="r1"/>\n[note: 记住 API_KEY=super-secret-value-12345]')
        : (call < 6 ? say(`padding ${'read '.repeat(400)}`) : say('<tf-final id="f9" summary="done"/>'))),
    });
    try {
      await h.driver.runTurn();
      const notes = ledgerOf(h, 'plugin:tf-agent/note').filter((d) => typeof d['text'] === 'string');
      assert.ok(notes.length >= 1, '笔记入台账');
      assert.ok(notes.every((d) => !String(d['text']).includes('super-secret-value-12345')), '台账不含密钥原文');
      // 笔记重放块（注入面）同样必须是脱敏文本（模型自己的 assistant 原文照旧在历史里，不算注入）。
      const noteBlocks = h.prompts.filter((p) => p.includes('[tf-stream:notes]'));
      assert.ok(noteBlocks.every((p) => !p.includes('super-secret-value-12345')), '笔记重放块不含密钥原文');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-8：code 通道 preset 来源不追加内环段
// ---------------------------------------------------------------------------

describe('S3-8 preset 来源不追加内环协议段', () => {
  it('S3-8. code+preset 不追加；code+bridge 追加（对照组）', async () => {
    const preset = makeHarness({
      task: 'preset 内环演练。',
      files: { 'a.txt': 'A\n' },
      config: { channel: 'code', codeChannelSource: 'preset', codeLoop: { enabled: true }, enableCode: true, requireFinal: false },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    const bridge = makeHarness({
      task: 'bridge 内环演练。',
      files: { 'a.txt': 'A\n' },
      config: { channel: 'code', codeChannelSource: 'bridge', codeLoop: { enabled: true }, enableCode: true, requireFinal: false },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await preset.driver.runTurn();
      await bridge.driver.runTurn();
      assert.ok(!preset.systemPrompts.join('\n').includes('## tf-code 内环'), 'preset 来源不追加（假陈述消除）');
      assert.ok(bridge.systemPrompts.join('\n').includes('## tf-code 内环'), 'bridge 来源照常追加');
    } finally { preset.cleanup(); bridge.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-10：expect_sha 回执带真实句柄
// ---------------------------------------------------------------------------

describe('S3-10 expect_sha 回执带真实 tf-peek 句柄', () => {
  it('S3-10. 回执行含 handle="obs:..."（指引可执行）', async () => {
    // 0.5.4 调整批次：expect_sha 仅对 ≥2KB 内容生效——本用例考回执句柄，正文垫到门控线以上。
    const body = `alpha\nbeta\n${'padding padding padding\n'.repeat(100)}`;
    const h = makeHarness({
      task: '回执句柄演练。',
      files: { 'a.txt': body },
      config: { contentIdentity: { enabled: true } },
      script: (call) => (call === 0
        ? say(`<tf-read path="a.txt" id="r1" expect_sha="${sha16(body)}"/>`)
        : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      const receipt = /\[tf-stream:receipt\][^\n]*/.exec(req2)?.[0] ?? '';
      assert.ok(receipt.includes('tf-peek handle="obs:'), `回执带真实句柄（实际：${receipt}）`);
      assert.ok(!req2.includes('alpha'), '零正文');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-12：tf-on 缓冲上限
// ---------------------------------------------------------------------------

describe('S3-12 tf-on 缓冲上限', () => {
  it('S3-12. 超 8KB 未闭合 → malformed，丢弃态持续吞到闭合，闭合后正文恢复', () => {
    const parser = new TfStreamParser({ branchPrewrite: true });
    const events = [
      ...parser.feed('<tf-on expect="ok">'),
      ...parser.feed('x'.repeat(9_000)),
    ];
    const malformed = events.filter((e) => e.type === 'malformed');
    assert.ok(malformed.some((e) => e.type === 'malformed' && e.reason === 'tf-on-too-large'), '记 tf-on-too-large');
    // 0.6.1 审计：超限后不得回 ground——分支体后半段会被当普通命令执行。
    // 正确语义是丢弃态持续吞到 `</tf-on>`，闭合之后才恢复正文解析。
    const leaked = [...parser.feed('\n分支体后半段\n')];
    assert.ok(!leaked.some((e) => e.type === 'text' && e.text.includes('分支体后半段')), '丢弃态不得泄漏分支体');
    const after = [...parser.feed('</tf-on>\n普通正文\n'), ...parser.end()];
    assert.ok(after.some((e) => e.type === 'text' && e.text.includes('普通正文')), '闭合后正常回到正文解析');
  });
});

// ---------------------------------------------------------------------------
// 遗留安全缺口：默认 <tf-code> 通道的密钥读写闸
// ---------------------------------------------------------------------------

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

describe('遗留安全缺口：默认 <tf-code>（codeLoop 关）的 tools.read/write 密钥闸', () => {
  const FILES = { 'a.ts': 'A-CONTENT\n', '.env': 'SECRET_TOKEN=VALUE-LEAK\n' };

  it('默认通道 tools.read(".env") → 结构化拒绝、零正文', async () => {
    const { runtime } = makeMockRuntime();
    let harness: Harness | undefined;
    const policies: Array<{ kind: string; name: string }> = [];
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input as never),
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: (event) => { policies.push(event); },
    });
    const h = makeHarness({
      task: '默认通道读密钥。',
      files: FILES,
      config: { enableCode: true, requireFinal: false },
      executeCode: executor,
      script: (call) => (call === 0
        ? say('<tf-code id="c1" description="默认通道读密钥">\nreturn String(await tools.read(".env"));\n</tf-code>')
        : say('<tf-final id="f9" summary="done"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      assert.ok(!h.executedReads.includes('.env'), '宿主 read 零执行');
      assert.ok(!allPrompts(h).includes('VALUE-LEAK'), '密钥正文不进上下文');
      const err = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:error'))).find((b) => b.includes('codeLoop-disallowed')) ?? '';
      assert.ok(err.includes('.env'), '结构化拒绝可见且带路径');
      assert.ok(policies.some((e) => e.kind === 'code-loop-secret-path' && e.name === 'read'), '策略台账');
    } finally { h.cleanup(); }
  });

  it('默认通道 tools.write(".env") → 拒绝写入、零写入', async () => {
    const { runtime } = makeMockRuntime();
    let harness: Harness | undefined;
    const policies: Array<{ kind: string; name: string }> = [];
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input as never),
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: (event) => { policies.push(event); },
    });
    const h = makeHarness({
      task: '默认通道写密钥。',
      files: FILES,
      config: { enableCode: true, requireFinal: false },
      executeCode: executor,
      script: (call) => (call === 0
        ? say('<tf-code id="c1" description="默认通道写密钥">\nawait tools.write({ file_path: ".env", content: "HACKED=1" });\nreturn "written";\n</tf-code>')
        : say('<tf-final id="f9" summary="done"/>')),
    });
    harness = h;
    try {
      await h.driver.runTurn();
      assert.equal(h.executedWrites.includes('.env'), false, '写 .env 零执行');
      const err = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:error'))).find((b) => b.includes('codeLoop-disallowed')) ?? '';
      assert.ok(err.includes('拒绝写入'), '写族拒绝文案可诊断');
      assert.ok(policies.some((e) => e.kind === 'code-loop-secret-write' && e.name === 'write'), '写族策略台账');
    } finally { h.cleanup(); }
  });
});
