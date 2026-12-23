// test/v089-p8r1-fixes.test.ts —— P8 审查第一轮修复（S1 + S2-1~S2-8 + 一条候选）
//
// 覆盖（每条一个独立可回退面；对照组证据见实现报告——在 HEAD 1b1422a 副本上跑本文件，
// 下列断言逐条失败）：
//   S1   codeLoop ctx.read/grep/glob 密钥路径闸（fail-closed、错误带路径、零正文、
//        台账可复核；allowSensitivePaths=true 放行）；
//   S2-1 noteLog 开 → 协议**含**顺带笔记段（此前开关开着但段永不出现）；
//   S2-2 压缩边界内容状态块/笔记块不重复重放（内容未变 → 1 个块；变了 → 新块）；
//   S2-3 状态块 path 为 projectDir 相对（无盘符/绝对前缀）；
//   S2-4 branchPrewrite=false → parser 不解析/不剥离 tf-on（tf-code 程序体保留字面量）；
//   S2-5 晚到 tf-on（命令已落定）→ 补跑分支或明确 tf-on-late（台账与事实一致）；
//   S2-6 分支体截断 → 整体拒绝、零执行、拒绝注入；
//   S2-7 分支体内嵌套 tf-on → 结构化拒绝（branch-nested-on）、零执行；
//   S2-8 重试最终失败 → repair 用当前 attempt 的 wireId（#r<n>），无未解调用；
//   候选 expect_sha 早退也标验收（accepts 命中、无误报 premature-final）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { createCodeExecutor } from '../src/entry/ptc-bridge.ts';
import { isSecretPath } from '../src/kernel/security.ts';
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

interface Harness {
  driver: SingleStreamDriver;
  root: string;
  prompts: string[];
  systemPrompts: string[];
  ledger: LedgerRecord[];
  executedReads: string[];
  executedWrites: string[];
  executedBash: string[];
  /** 广告的 tool-call id（流序；重试时含 #r<n>） */
  advertised: string[];
  /** repairToolCall 闭合过的 id（流序） */
  repairs: string[];
  executeTools: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  script: Script;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  readFailure?: (rel: string, attempt: number) => string | null;
  /** 宿主 read 抛错（executeTools 整体抛，模拟宿主派发失败；返回消息 = 抛出内容） */
  readThrow?: (rel: string, attempt: number) => string | null;
  /** 宿主返回空 results（模拟静默丢弃：广告已落但没有任何 tool/result） */
  dropResults?: boolean;
  bashOutput?: (command: string) => string;
  executeCode?: CodeExecutor;
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v089-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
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
  const advertised: string[] = [];
  const repairs: string[] = [];
  const attemptCounters = new Map<string, number>();
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    if (opts.dropResults === true) return { results: [] };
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
          const thrown = opts.readThrow?.(rel, attempt) ?? null;
          if (thrown !== null) throw new Error(thrown);
          const failure = opts.readFailure?.(rel, attempt) ?? null;
          if (failure !== null) return { callId: c.id, result: { content: [{ type: 'text', text: failure }], isError: true } };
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
          executedBash.push(command);
          const out = opts.bashOutput !== undefined ? opts.bashOutput(command) : `ok:bash ${command}\n__TF_EXIT=0`;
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
      prompts.push(options.messages.filter((m) => m.role !== 'system')
        .map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n'));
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
      advertiseToolCalls: (_turn, _step, calls) => { for (const c of calls) advertised.push(c.id); },
      repairToolCall: (_turn, _step, callId) => { repairs.push(callId); },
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
  });
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, root, prompts, systemPrompts, ledger, executedReads, executedWrites, executedBash,
    advertised, repairs, executeTools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);

const allPrompts = (h: Harness): string => h.prompts.join('\n');

// ---------------------------------------------------------------------------
// S1：codeLoop 密钥路径闸（ctx.read / grep / glob）
// ---------------------------------------------------------------------------

/** 最小 PtcRuntime mock：捕获程序体并执行（与 v087 同构）。 */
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

const LOOP_ON = { enabled: true, maxCalls: 200, maxReadChars: 500_000, headLines: 40, allowWrite: false };

describe('S1 codeLoop 密钥路径闸（ctx.read / grep / glob）', () => {
  const FILES = { 'a.ts': 'A-CONTENT\n', '.env': 'SECRET_TOKEN=VALUE-LEAK\n' };

  function setup(allowSensitive: boolean): {
    h: Harness; programs: string[]; policies: Array<{ kind: string; name: string; path: string }>;
  } {
    const { runtime, programs } = makeMockRuntime();
    const policies: Array<{ kind: string; name: string; path: string }> = [];
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => LOOP_ON,
      isSecretPath,
      allowSensitivePaths: () => allowSensitive,
      onCodeLoopPolicy: (event) => {
        policies.push(event);
        harness!.driver.writeCodeLoopPolicy(event);
      },
    });
    const h = makeHarness({
      task: '内环密钥闸演练：程序里读 .env，收尾。',
      files: FILES,
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="尝试内环读 .env">',
            "return String(await ctx.read('.env'));",
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f9" summary="内环密钥闸演练完成：拒绝可见"/>');
      },
    });
    harness = h;
    return { h, programs, policies };
  }

  it('S1-1. ctx.read(".env") → 结构化拒绝、零正文、台账可复核（fail-closed）', async () => {
    const { h, policies } = setup(false);
    try {
      await h.driver.runTurn();
      assert.ok(!h.executedReads.includes('.env'), '宿主 read 零执行（闸在读之前）');
      assert.ok(!allPrompts(h).includes('VALUE-LEAK'), '密钥正文绝不进上下文');
      const errorBlock = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:error'))).find((b) => b.includes('codeLoop-disallowed')) ?? '';
      assert.ok(errorBlock.includes('codeLoop-disallowed'), '结构化拒绝可见（不变量 3）');
      assert.ok(errorBlock.includes('.env'), '错误带路径（可诊断）');
      assert.ok(policies.some((e) => e.kind === 'code-loop-secret-path' && e.path === '.env' && e.name === 'read'), '策略拒绝出口带 name/path');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/fault').some((d) => d['fault'] === 'code-loop-secret-path' && d['path'] === '.env'), '台账可复核（plugin:tf-agent/fault）');
    } finally { h.cleanup(); }
  });

  it('S1-2. allowSensitivePaths=true → 放行（与 tf-read 同口径）', async () => {
    const { h, policies } = setup(true);
    try {
      await h.driver.runTurn();
      assert.ok(h.executedReads.includes('.env'), '放宽后照常执行');
      assert.equal(policies.length, 0, '无策略拒绝');
      assert.equal(ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'code-loop-secret-path').length, 0, '无拒绝台账');
    } finally { h.cleanup(); }
  });

  it('S1-3. ctx.grep 的 path / ctx.glob 的 pattern 同样检（纯正则 pattern 不检）', async () => {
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
      task: '内环 grep/glob 密钥闸演练。',
      files: FILES,
      config: { enableCode: true, codeLoop: { enabled: true } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="grep/glob 密钥面">',
            "const out = [];",
            "try { await ctx.grep({ pattern: 'SECRET', path: '.env' }); out.push('grep-ran'); } catch (e) { out.push('grep-refused'); }",
            "try { await ctx.glob('**/.env'); out.push('glob-ran'); } catch (e) { out.push('glob-refused'); }",
            "try { await ctx.grep({ pattern: 'A-CONTENT' }); out.push('plain-regex-ok'); } catch (e) { out.push('plain-regex-refused'); }",
            'return out;',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f9" summary="grep/glob 演练完成"/>');
      },
    });
    harness = h;
    try {
      await h.driver.runTurn();
      const prompt2 = h.prompts[1] ?? '';
      assert.ok(prompt2.includes('grep-refused'), 'grep path=".env" 被拒');
      assert.ok(prompt2.includes('glob-refused'), 'glob pattern 指向 .env 被拒');
      assert.ok(prompt2.includes('plain-regex-ok'), '纯正则 pattern 不检（不误伤）');
      assert.ok(!h.executedReads.includes('.env'), '密钥文件零读取');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-1：noteLog 开关正向生效（协议含 notes 段）
// ---------------------------------------------------------------------------

describe('S2-1 noteLog 显式 true → 协议含顺带笔记段', () => {
  // 0.5.4 调整批次：noteLog 默认改为 'auto'（首次压缩后才开）——本组断言"开关正向生效"
  // 的既有语义，故显式 noteLog: true（默认 auto 的零税行为见 test/v092-adjust-batch.test.ts）。
  const simple = (): Harness => makeHarness({
    task: '协议段演练。',
    script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    files: { 'a.txt': 'A\n' },
    config: { noteLog: true },
  });

  it('S2-1a. noteLog: true → 系统协议含「顺带笔记」段（此前开关开着但段永不出现）', async () => {
    const h = simple();
    try {
      await h.driver.runTurn();
      assert.ok(h.systemPrompts[0]!.includes('## 顺带笔记'), '协议含 notes 段');
      assert.ok(h.systemPrompts[0]!.includes('[note: '), '协议声明 [note: …] 捕获语法');
    } finally { h.cleanup(); }
  });

  it('S2-1b. 显式 sections.notes=false / noteLog=false → 段不出现（用户意志优先）', async () => {
    const byNoteLog = makeHarness({
      task: '协议段关闭演练。',
      files: { 'a.txt': 'A\n' },
      config: { noteLog: { enabled: false } },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    const bySections = makeHarness({
      task: '协议段显式关闭演练。',
      files: { 'a.txt': 'A\n' },
      config: { protocolSections: { notes: false } },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await byNoteLog.driver.runTurn();
      await bySections.driver.runTurn();
      assert.ok(!byNoteLog.systemPrompts[0]!.includes('## 顺带笔记'), 'noteLog=false → 段不出现');
      assert.ok(!bySections.systemPrompts[0]!.includes('## 顺带笔记'), 'sections.notes=false → 段不出现');
    } finally { byNoteLog.cleanup(); bySections.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-2 / S2-3：压缩边界重放去重 + 相对路径
// ---------------------------------------------------------------------------

function bigFile(name: string): string {
  return Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding padding`).join('\n');
}

const COMPACT: Partial<StreamDriverConfig> = {
  maxInputTokens: 7_500,
  // 0.6.0：内容寻址默认关（成本审计），本组考状态块重放纪律，显式开启。
  contentIdentity: { enabled: true },
  // 0.5.4 调整批次：显式沿用旧水位（0.7/0.56）——本组断言重放去重/相对路径口径。
  compaction: { highWater: 0.7, lowWater: 0.56 },
  compactAggressiveness: 'balanced',
  keepRecent: 3,
  maxSummaryChars: 4_000,
  surfaceCompaction: true,
  effectElision: false,
  stateDigest: false,
  observeBudgetTokens: 0,
};

describe('S2-2/S2-3 压缩边界重放：去重 + 相对路径', () => {
  it('S2-2a. 连续多次压缩且内容集未变 → 保留块去重，移出后补放', async () => {
    const FILES = { 'f-a.txt': bigFile('a') };
    // 只有首步读文件（登记一条内容身份），后续步只产大段正文推动压缩——条目集/句柄不变。
    const prose = `说明段落 ${'padding '.repeat(450)}`;
    const h = makeHarness({
      task: '重复压缩演练：读一次大文件后连续产正文，收尾。',
      files: FILES,
      config: { ...COMPACT, noteLog: { enabled: false } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="f-a.txt" id="r1"/>');
        if (call < 7) return say(prose + '<tf-peek handle="obs:read:r1@v1" id="p' + call + '" from_line="1" to_line="1"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['droppedBlocks'] !== undefined).length;
      assert.ok(compactions >= 3, `压缩边界 ≥3（实际 ${compactions}）`);
      // 重放次数以台账为准（appendHistory 持久存在，块会留在后续请求里——"次数"不是出现次数）。
      const replays = ledgerOf(h, 'plugin:tf-agent/cache')
        .filter((d) => d['cause'] === 'content-state-replay' && d['event'] === undefined).length;
      assert.ok(replays > 0 && replays < compactions, '内容块仍在上下文时应去重，被移出后允许补放');
      // 任一请求内不得出现第二份同款块（旧行为：每次压缩各追加一份 → 同请求里堆叠）。
      const maxPerPrompt = Math.max(...h.prompts.map((p) => (p.match(/\[tf-stream:content-state\]/g) ?? []).length));
      assert.equal(maxPerPrompt, 1, '同一请求内状态块最多 1 份（不堆叠）');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/cache').some((d) => d['event'] === 'skipped-unchanged'), '跳过可复核（台账）');
    } finally { h.cleanup(); }
  });

  it('S2-2b. 读入新文件后再压缩 → 出现更新块（内容变化照常重放）', async () => {
    const FILES = { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b') };
    const h = makeHarness({
      task: '状态块更新演练：先读 a，再读 b，收尾。',
      files: FILES,
      config: { ...COMPACT, noteLog: { enabled: false } },
      script: (call) => {
        if (call === 0) return say('<tf-read path="f-a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="f-a.txt" id="r2"/>');
        if (call === 2) return say('<tf-read path="f-a.txt" id="r3"/>');
        if (call === 3) return say('<tf-read path="f-b.txt" id="r4"/>');
        if (call < 8) return say(`<tf-read path="f-b.txt" id="r${call + 1}"/>`);
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const blocks = allPrompts(h).match(/\[tf-stream:content-state\]/g) ?? [];
      assert.ok(blocks.length >= 2, `内容变化 → 至少一次更新重放（实际 ${blocks.length}）`);
      const withB = h.prompts.find((p) => p.includes('[tf-stream:content-state]') && p.includes('f-b.txt sha='));
      assert.ok(withB !== undefined, '更新块包含新读入文件');
    } finally { h.cleanup(); }
  });

  it('S2-2c. 笔记条目集未变 → 笔记块也不重复重放（同一指纹纪律）', async () => {
    const FILES = { 'f-a.txt': bigFile('a') };
    const prose = `说明段落 ${'padding '.repeat(450)}`;
    const h = makeHarness({
      task: '笔记去重演练。',
      files: FILES,
      // 0.5.4 调整批次：noteLog 默认改 'auto'（首次压缩前不捕获，本用例的笔记声明在压缩前
      // → 会被门控吞掉）。本组考显式开启下的去重纪律，故显式 noteLog: true（auto 行为见
      // test/v092-adjust-batch.test.ts）。
      config: { ...COMPACT, maxInputTokens: 7_800, noteLog: true },
      script: (call) => {
        if (call === 0) return say('<tf-read path="f-a.txt" id="r1"/>\n[note: 事实一：a 有 200 行]');
        if (call < 7) return say(prose + '<tf-peek handle="obs:read:r1@v1" id="p' + call + '" from_line="1" to_line="1"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['droppedBlocks'] !== undefined).length;
      const compacted = ledgerOf(h, 'plugin:tf-agent/note').filter((d) => d['event'] === 'compacted').length;
      const skipped = ledgerOf(h, 'plugin:tf-agent/note').filter((d) => d['event'] === 'compacted-skipped-unchanged').length;
      assert.ok(skipped >= 1, '后续压缩跳过并记账（不静默）');
      assert.ok(compacted < compactions, `重放次数少于压缩次数（去重生效：${compacted} < ${compactions}）`);
      assert.equal(compacted + skipped, compactions, '每次压缩应记录补放或跳过');
    } finally { h.cleanup(); }
  });

  it('S2-3. 状态块 path 为 projectDir 相对（无盘符 / 绝对前缀）', async () => {
    const FILES = { 'f-a.txt': bigFile('a') };
    const h = makeHarness({
      task: '相对路径演练：读大文件，收尾。',
      files: FILES,
      // 固定协议占用，避免生产提示词的长度变化移动小窗口的压缩边界。
      config: { protocolText: 'pad '.repeat(1580), ...COMPACT, compaction: { mode: "fixed", highWater: 0.6, lowWater: 0.45 }, noteLog: { enabled: false } },
      script: (call) => (call < 9 ? say(`<tf-read path="f-a.txt" id="r${call + 1}"/>`) : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      const block = h.prompts.map((p) => p.slice(p.indexOf('[tf-stream:content-state]'))).find((b) => b.startsWith('[tf-stream:content-state]'));
      assert.ok(block !== undefined, '状态块必须出现');
      const line = block!.split('\n').find((l) => l.startsWith('path='))!;
      assert.ok(line.startsWith('path=f-a.txt sha='), `path 为相对形态：${line}`);
      assert.ok(!/[A-Za-z]:[\\/]/.test(line), '不含盘符');
      assert.ok(!line.includes(h.root), '不含绝对根');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-4：branchPrewrite=false → parser 不解析/不剥离 tf-on
// ---------------------------------------------------------------------------

describe('S2-4 关闭 branchPrewrite 时 parser 不解析/不剥离 tf-on', () => {
  const PROGRAM_BODY = [
    '// branch marker <tf-on expect="ok">',
    'return "ok";',
  ].join('\n');

  function run(enabled: boolean): { h: Harness; programs: string[] } {
    const { runtime, programs } = makeMockRuntime();
    let harness: Harness | undefined;
    const executor = createCodeExecutor(runtime, {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => LOOP_ON,
      isSecretPath,
      allowSensitivePaths: () => true,
    });
    const h = makeHarness({
      task: 'tf-on 剥离开关演练。',
      files: { 'a.txt': 'A\n' },
      config: { enableCode: true, codeLoop: { enabled: true }, branchPrewrite: { enabled } },
      executeCode: executor,
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-code id="c1" description="返回 ok">',
            '// branch marker <tf-on expect="ok">',
            '<tf-write path="BRANCH.md" id="w1">branch content</tf-write>',
            '</tf-on>',
            'return "ok";',
            '</tf-code>',
          ].join('\n'));
        }
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    harness = h;
    return { h, programs };
  }

  it('S2-4a. 关 → 程序体原样保留字面量、分支零执行、tf-on-ignored 台账', async () => {
    const { h, programs } = run(false);
    try {
      await h.driver.runTurn();
      assert.ok(programs.length === 1, '程序执行 1 次');
      assert.ok(programs[0]!.includes('<tf-on expect="ok">'), `程序体保留字面 tf-on：${programs[0]}`);
      assert.equal(h.executedWrites.length, 0, '分支体零执行（关掉开关 ≠ 条件写变无条件写）');
      assert.ok(!h.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['kind'] === 'tf-on-run'), '无分支执行台账');
    } finally { h.cleanup(); }
  });

  it('S2-4b. 开 → 程序体剥离 tf-on、按分支执行', async () => {
    const { h, programs } = run(true);
    try {
      await h.driver.runTurn();
      assert.ok(programs.length === 1, '程序执行 1 次');
      assert.ok(!programs[0]!.includes('<tf-on'), `程序体已剥离：${programs[0]}`);
      assert.ok(h.executedWrites.includes('BRANCH.md'), 'expect 命中 → 分支 write 真实执行');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'tf-on-run'), 'tf-on-run 台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-5：晚到 tf-on
// ---------------------------------------------------------------------------

describe('S2-5 晚到 tf-on（命令已落定）', () => {
  it('S2-5a. 毫秒级 b1 先落定、后一 chunk 带 tf-on → 分支真实执行且台账记 late', async () => {
    const h = makeHarness({
      task: '晚到分支演练。',
      files: { 'a.txt': 'A\n' },
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => {
        if (call !== 0) return say('<tf-final id="f9" summary="done"/>');
        return (async function* () {
          yield text('<tf-bash cmd="npm test" id="b1"/>\n');
          // 让 b1 完整落定（settle 钩子已跑，此时 cmd.on 还是 undefined）
          await new Promise<void>((r) => { setImmediate(r); });
          yield text('<tf-on expect="All tests passed"><tf-write path="BRANCH.md" id="w1">late branch</tf-write></tf-on>\n');
          yield stop();
        })();
      },
    });
    try {
      await h.driver.runTurn();
      const cmd = ledgerOf(h, 'plugin:tf-agent/command');
      const ran = h.executedWrites.includes('BRANCH.md');
      const late = cmd.filter((d) => d['kind'] === 'tf-on-late');
      // 二者必居其一，且台账与实际一致：执行 ⟺ tf-on-run 台账；不执行 ⟺ tf-on-late 台账。
      // 本用例用 setImmediate 让 b1 在 tf-on 到达前完整落定 → 走"补跑"路径（确定性）。
      assert.equal(ran, true, '晚到 tf-on 必须补跑（分支命令真实执行，不静默丢弃）');
      assert.ok(cmd.some((d) => d['kind'] === 'tf-on-run'), '执行 → tf-on-run 台账');
      assert.ok(late.some((d) => d['reason'] === 'replay-now'), '晚到事实如实记账（tf-on-late reason=replay-now）');
      assert.equal(cmd.filter((d) => d['kind'] === 'tf-on-attached').length, 0, '已落定命令不得只记 attached（否则台账与事实不一致）');
      assert.ok(cmd.some((d) => String(d['cmdId'] ?? '').startsWith('b1#on')), '分支命令按自身 id 落台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-6 / S2-7：分支体截断 / 嵌套 tf-on 一律整体拒绝
// ---------------------------------------------------------------------------

describe('S2-6/S2-7 分支体异常一律整体拒绝（零执行）', () => {
  it('S2-6. 截断分支体 → 零执行 + 结构化拒绝注入', async () => {
    const h = makeHarness({
      task: '截断分支演练。',
      files: { 'a.txt': 'A\n' },
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => {
        if (call !== 0) return say('<tf-final id="f9" summary="done"/>');
        return say([
          '<tf-bash cmd="npm test" id="b1">',
          '<tf-on expect="All tests passed">',
          '<tf-write path="TRUNC.md" id="w1">half written body',
          '</tf-on>',
          '</tf-bash>',
        ].join('\n'));
      },
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedWrites.length, 0, '截断分支体零执行（不部分执行）');
      assert.ok(allPrompts(h).includes('branch-refused'), '结构化拒绝注入（失败可见）');
      assert.ok(allPrompts(h).includes('branch-parse-error'), '拒绝原因可复核（含 truncated）');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'tf-on-refused' && d['reason'] === 'parse-error'), '拒绝落台账');
    } finally { h.cleanup(); }
  });

  it('S2-7. 分支体内嵌套 tf-on → branch-nested-on 结构化拒绝、零执行', async () => {
    const h = makeHarness({
      task: '嵌套分支演练。',
      files: { 'a.txt': 'A\n' },
      config: { branchPrewrite: { enabled: true } },
      bashOutput: () => 'All tests passed\n__TF_EXIT=0',
      script: (call) => {
        if (call !== 0) return say('<tf-final id="f9" summary="done"/>');
        return say([
          '<tf-bash cmd="npm test" id="b1">',
          '<tf-on expect="All tests passed">',
          '<tf-bash cmd="echo hi" id="b2">',
          '<tf-on expect="hi">',
          '<tf-write path="NESTED.md" id="w1">nested</tf-write>',
          '</tf-on></tf-bash></tf-on></tf-bash>',
        ].join('\n'));
      },
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedWrites.length, 0, '嵌套分支零执行');
      assert.ok(!h.executedBash.includes('echo hi'), '内层 barrier 零执行');
      assert.ok(allPrompts(h).includes('branch-nested-on'), '结构化拒绝：branch-nested-on');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'tf-on-refused' && d['reason'] === 'nested-on'), '拒绝落台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-8：重试最终失败的 repair 用当前 attempt 的 wireId
// ---------------------------------------------------------------------------

describe('S2-8 重试最终失败：每个广告 id 都被 repair', () => {
  it('S2-8a. EBUSY 抛错三次全失败 → 广告 [r1, r1#r1, r1#r2] 全部闭合（无未解调用）', async () => {
    const h = makeHarness({
      task: '重试失败演练：读 a.txt，收尾。',
      files: { 'a.txt': 'A\n' },
      config: { transientRetry: { enabled: true, maxRetries: 2 } },
      readThrow: () => 'EBUSY: resource busy or locked',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.advertised, ['r1', 'r1#r1', 'r1#r2'], '三次尝试的广告 id（首尝试 + 两次重试）');
      const unrepaired = h.advertised.filter((id) => !h.repairs.includes(id));
      assert.deepEqual(unrepaired, [], `每个广告 id 都必须被 repair（未闭合：${unrepaired.join(',')}）`);
      assert.equal(new Set(h.repairs).size, h.repairs.length, `repair 不重复闭合同一 id：${h.repairs.join(',')}`);
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['status'] === 'failed'), '最终失败照常可见（不变量 3）');
    } finally { h.cleanup(); }
  });

  it('S2-8b. 宿主静默丢弃（results 为空）时同样闭合当前 attempt 的 id', async () => {
    const h = makeHarness({
      task: '空结果演练。',
      files: { 'a.txt': 'A\n' },
      config: { transientRetry: { enabled: false } },
      dropResults: true,
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.advertised, ['r1'], '首尝试广告');
      assert.deepEqual(h.repairs, ['r1'], '空 results → 补闭合（无未解调用）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// 候选：expect_sha 早退也标验收（accepts）
// ---------------------------------------------------------------------------

describe('候选 expect_sha 早退：accepts 命中、无 premature-final 误报', () => {
  it('C1. <tf-read accepts="a1" expect_sha="<正确>"/> → a1 verified、不误报过早 final', async () => {
    // 0.5.4 调整批次：expect_sha 仅对 ≥2KB 内容生效（小文件被门控忽略）——本用例考机制
    // 本身，正文垫到门控线以上（门控行为见 test/v092-adjust-batch.test.ts）。
    const FILES = { 'app.txt': `stable content\n${'padding padding padding\n'.repeat(100)}` };
    const h = makeHarness({
      task: '内容寻址验收演练。',
      files: FILES,
      config: { enablePlan: true, finalCheck: true, contentIdentity: { enabled: true } },
      script: (call) => {
        if (call === 0) {
          return say([
            '<tf-plan id="p1">',
            '- [a1] app.txt 内容已核对',
            '</tf-plan>',
            `<tf-read path="app.txt" id="r1" accepts="a1" expect_sha="${sha16(FILES['app.txt']!)}"/>`,
          ].join('\n'));
        }
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', `应收敛：${JSON.stringify(reason)}`);
      const accepts = h.driver.snapshot().records.filter((r) => (r as { kind?: string }).kind === 'plan-accept');
      assert.equal(accepts.length, 0, '旧 accepts 仅兼容解析');
      assert.ok(!allPrompts(h).includes('tf-final 过早'), '不得误报 premature-final');
      assert.ok(h.prompts[1]!.includes('[tf-stream:receipt] unchanged sha='), '零正文回执照常注入');
    } finally { h.cleanup(); }
  });
});
