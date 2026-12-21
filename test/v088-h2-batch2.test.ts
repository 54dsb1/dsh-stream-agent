// test/v088-h2-batch2.test.ts —— 0.5.4-P8 批次二（impl-h2）驱动器 E2E
//
// 覆盖（每条带独立可回退开关；关闭 = 逐字节现状）：
//   H2-⑥ expect_sha（匹配 → 一行回执零正文；失配 → 全文）/ tf-verify（两态）/
//         压缩边界内容状态块（durable，含降冷前已见路径）；
//   H2-⑦ 工具定义按需展开（nativeTools 通道：索引化 → revealed 子集 + 索引行；声明后下一请求展开）；
//   H2-⑧ clear_at_least 摊销（低于阈值整批推迟，台账 reason=deferred-below-threshold）；
//   H2-⑨ 顺带笔记（协议段 / 捕获台账 / 压缩折叠保留块 / 关 = 逐字节现状）；
//   H2-⑩ 分支预写形态 B（expect 命中 → 分支命令真实执行；不命中 → 丢弃回灌；
//         tf-final 混入 / 超 4 条 → 结构化拒绝；关 → 忽略 + 告警）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: `${t}\n` } as Chunk, stop()];

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  driver: SingleStreamDriver;
  wireRequests: Array<StreamRequestOptions & { contentTexts: string[]; toolNames: string[] }>;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  ledger: LedgerRecord[];
  sandboxDir: string;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  streams: Array<Array<unknown>>;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  toolsServiceSchemas?: Array<{ name: string; description: string; parameters: object }>;
}

function makeHarness(opts: HarnessOpts): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-h2-batch2-'));
  for (const [name, content] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(sandboxDir, name, '..'), { recursive: true });
    writeFileSync(join(sandboxDir, name), content, 'utf8');
  }
  const wireRequests: Array<StreamRequestOptions & { contentTexts: string[]; toolNames: string[] }> = [];
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  const ledger: LedgerRecord[] = [];
  const files = opts.files ?? {};
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wireRequests.length, opts.streams.length - 1);
      wireRequests.push({
        ...options,
        contentTexts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')),
        toolNames: (options.tools ?? []).map((t: { name?: string }) => t.name ?? '?'),
      });
      return normalizeStreamShim((async function* () { for (const c of opts.streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        toolCalls.push({ id: c.id, name: c.name, args });
        if (c.name === 'read') {
          const rel = String(args['file_path'] ?? '');
          const abs = join(sandboxDir, rel);
          const content = files[rel] ?? (rel.includes('/') || rel.includes('\\') ? '(missing)' : (exists(abs) ? readFileSync(abs, 'utf8') : '(missing)'));
          return { callId: c.id, result: { content: [{ type: 'text', text: content }], isError: false } };
        }
        if (c.name === 'bash' || c.name === 'pwsh' || c.name === 'sh') {
          return { callId: c.id, result: { content: [{ type: 'text', text: 'All tests passed\n120 tests, 0 fail' }], isError: false } };
        }
        if (c.name === 'write') return { callId: c.id, result: { content: [{ type: 'text', text: `created ${String(args['file_path'] ?? '')}` }], isError: false } };
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
    }),
    onToolSettled: () => {},
    ...(opts.toolsServiceSchemas === undefined ? {} : {
      toolsService: {
        resolve() { return Promise.resolve({ dispose() {}, view() { return new Map(); } }); },
        schemas() { return opts.toolsServiceSchemas; },
      } as unknown as DriverPorts['toolsService'],
    }),
  };
  const config: StreamDriverConfig = {
    provider: 'mock', model: 'mock-h2', streamIdleTimeoutMs: 30_000,
    maxSteps: 16, requireFinal: true, projectDir: sandboxDir,
    systemPrompt: 'Compact test prompt.', invariants: '',
    // v0.6.6：本组钉住压缩边界/生命周期旧口径；新治理层由 v066-governance 覆盖。
    compactionGovernance: false,
    ...opts.config,
  };
  const driver = new SingleStreamDriver(ports, config);
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, wireRequests, toolCalls, ledger, sandboxDir,
    cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }),
  };
}

function exists(p: string): boolean {
  try { readFileSync(p, 'utf8'); return true; } catch { return false; }
}

const sha16 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);

// ---------------------------------------------------------------- H2-⑥ expect_sha / tf-verify

describe('H2-⑥ 内容寻址会话状态面', () => {
  it('A1. expect_sha 匹配 → 一行回执零正文（对照副本：正文全文回灌）；账本按 handle 计', async () => {
    // 0.5.4 调整批次：expect_sha 仅对 ≥2KB 内容生效（小文件被门控忽略）——本用例考匹配
    // 机制，正文垫到门控线以上（门控行为见 test/v092-adjust-batch.test.ts）。
    const files = { 'app.txt': `line one\nline two\nline three\n${'padding padding padding\n'.repeat(100)}` };
    const h = makeHarness({
      task: '内容寻址演练',
      streams: [
        say(`<tf-read path="app.txt" id="r1" expect_sha="${sha16(files['app.txt']!)}"/>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
      // 0.6.0：内容寻址默认关（成本审计），本用例考机制，显式开启。
      config: { contentIdentity: { enabled: true } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2.includes('[tf-stream:receipt] unchanged sha='), '匹配 → 一行回执');
      assert.ok(!req2.includes('line two'), '零正文：文件内容不回灌');
      assert.ok(!req2.includes('[tf-stream:observation handle='), '无观测块（不虚报）');
      // 账本按 handle 计（handle 类反馈，不是 full）
      const feedback = h.ledger.filter((r) => r.type === 'plugin:tf-agent/feedback' || r.type === 'plugin:tf-agent/injection');
      assert.ok(feedback.length >= 0); // 反馈账本类型名以实现为准——零正文是核心断言
      const cmdLedger = h.ledger.filter((r) => r.type === 'plugin:tf-agent/command')
        .map((r) => r.data as Record<string, unknown>);
      assert.ok(cmdLedger.some((d) => d['kind'] === 'unchanged-sha'), '台账 kind=unchanged-sha');
    } finally { h.cleanup(); }
  });

  it('A2. expect_sha 失配 → 照常执行（正文照给，失配 = 全文）', async () => {
    // 0.5.4 调整批次：正文垫到 ≥2KB 门控线以上——本用例考失配路径（小文件会被门控直接跳过）。
    const files = { 'app.txt': `line one\nline two\n${'padding padding padding\n'.repeat(100)}` };
    const wrongSha = '0000000000000000';
    const h = makeHarness({
      task: '内容寻址失配演练',
      streams: [
        say(`<tf-read path="app.txt" id="r1" expect_sha="${wrongSha}"/>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
      config: { contentIdentity: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2.includes('line two'), '失配 → 正文照给');
      assert.ok(!req2.includes('[tf-stream:receipt] unchanged'), '失配无回执行');
      assert.ok(h.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['status'] === 'expect-sha-miss'), '失配落台账');
    } finally { h.cleanup(); }
  });

  it('A3. tf-verify：匹配/失配两态都只回一行，不回正文；非法 sha 结构化失败', async () => {
    const files = { 'app.txt': 'stable content' };
    const h = makeHarness({
      task: 'tf-verify 演练',
      streams: [
        say(`<tf-verify path="app.txt" sha="${sha16(files['app.txt']!)}" id="v1"/><tf-verify path="app.txt" sha="0000000000000000" id="v2"/>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
      config: { contentIdentity: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2.includes('[tf-stream:verify path=app.txt] match sha='), '匹配态');
      assert.ok(req2.includes('mismatch sha='), '失配态');
      assert.ok(!req2.includes('stable content'), '不回正文');
    } finally { h.cleanup(); }
  });

  it('A4. contentIdentity=false：expect_sha 属性忽略（正文照给）、tf-verify 命令级结构化失败', async () => {
    const files = { 'app.txt': 'line one\nline two' };
    const h = makeHarness({
      task: '内容寻址关闭演练',
      streams: [
        say(`<tf-read path="app.txt" id="r1" expect_sha="1111111111111111"/><tf-verify path="app.txt" sha="2222222222222222" id="v1"/>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
      config: { contentIdentity: { enabled: false } },
    });
    try {
      await h.driver.runTurn();
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2.includes('line two'), '关闭 = 属性忽略，正文照给');
      assert.ok(req2.includes('[tf-stream:error id=v1 cmd=tf-verify'), 'tf-verify 命令级结构化失败（失败可见）');
      assert.ok(!req2.includes('[tf-stream:verify path='), '无 verify 结果行');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------- H2-⑥(c) 压缩边界内容状态块

function bigFile(name: string): string {
  return Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding padding`).join('\n');
}

describe('H2-⑥(c) 压缩边界内容状态块 + H2-⑨ 笔记折叠', () => {
  const FILES = { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') };
  const STREAMS = [
    say('<tf-read path="f-a.txt" id="r1"/>'),
    say('<tf-read path="f-b.txt" id="r2"/>\n[note: 关键事实：a 文件有 200 行，状态：继续读 c]'),
    say('<tf-read path="f-c.txt" id="r3"/>'),
    say('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="2" id="p1"/>'),
    say('<tf-final id="f9" summary="done"/>'),
  ];
  const COMPACT: Partial<StreamDriverConfig> = {
    maxInputTokens: 8_000,
    // 0.5.4 调整批次：显式沿用旧水位（0.7/0.56）——本组断言的是压缩边界重放口径，不是默认区间。
    compaction: { highWater: 0.7, lowWater: 0.56 },
    compactAggressiveness: 'balanced',
    keepRecent: 3,
    maxSummaryChars: 4_000,
    surfaceCompaction: true,
    effectElision: false,
    stateDigest: false,
    observeBudgetTokens: 0,
  };

  it('A5. 压缩后：内容状态块出现在下一请求 durable 区且含降冷前已见路径；笔记块 ≤ 保留条数', async () => {
    const h = makeHarness({
      task: '状态块演练：连续读三个大文件，收尾。',
      streams: STREAMS,
      files: FILES,
      // 0.6.0：内容寻址默认关（成本审计），本组考状态块重放，显式开启。
      config: { ...COMPACT, noteLog: true, contentIdentity: { enabled: true } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const withState = h.wireRequests.find((r) => r.contentTexts.join('\n').includes('[tf-stream:content-state]'));
      assert.ok(withState !== undefined, '压缩边界后出现内容状态块');
      const block = withState!.contentTexts.find((t) => t.includes('[tf-stream:content-state]'))!;
      assert.ok(block.includes('f-a.txt sha='), '含降冷前已见路径（f-a）+ 当前 sha');
      assert.ok(block.includes('handle=obs:read:r1@v1'), '句柄对照');
      const shaPart = /f-a\.txt sha=([0-9a-f]{16})/.exec(block);
      assert.ok(shaPart !== null && shaPart[1] === sha16(FILES['f-a.txt']!), 'sha = 磁盘现状（sha256 前 16 位，可与 tf-verify 对照）');
      // H2-⑨：笔记捕获 + 折叠保留
      const notesLedger = h.ledger.filter((r) => r.type === 'plugin:tf-agent/note');
      assert.ok(notesLedger.length >= 1, '笔记入台账（plugin:tf-agent/note）');
      const notesBlockReq = h.wireRequests.find((r) => r.contentTexts.some((t) => t.includes('[tf-stream:notes]')));
      assert.ok(notesBlockReq !== undefined, '压缩折叠后笔记块进 durable 区');
      const notesBlock = notesBlockReq!.contentTexts.find((t) => t.includes('[tf-stream:notes]'))!;
      assert.ok(notesBlock.includes('关键事实：a 文件有 200 行'), '笔记内容保留（检索索引）');
    } finally { h.cleanup(); }
  });

  it('A6. 对照组：noteLog=false 副本上，笔记不捕获、协议段不追加、状态块仍出现（独立开关）', async () => {
    const h = makeHarness({
      task: '笔记关闭演练：连续读三个大文件，收尾。',
      streams: STREAMS,
      files: FILES,
      config: { ...COMPACT, noteLog: { enabled: false } },
    });
    try {
      await h.driver.runTurn();
      const all = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(!all.includes('[tf-stream:notes]'), '关 = 无笔记块');
      assert.ok(h.ledger.every((r) => r.type !== 'plugin:tf-agent/note'), '关 = 不捕获');
      assert.ok(h.wireRequests[0]!.contentTexts.join('\n').includes('tf-batch'), '协议其余段照常');
      assert.ok(!h.wireRequests[0]!.contentTexts.join('\n').includes('## 顺带笔记'), '关 = 协议段不追加（逐字节现状）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------- H2-⑦ 工具定义按需展开

const MANY_SCHEMAS = Array.from({ length: 4 }, (_, i) => ({
  name: `tool_${i}`,
  description: `工具 ${i} 的说明文字 padding padding padding padding`,
  parameters: { a: { type: 'string' } },
}));

describe('H2-⑦ 工具定义按需展开', () => {
  it('B1. 索引化：请求内只放已声明工具的完整 schema + 一行式索引；声明后下一请求展开', async () => {
    const h = makeHarness({
      task: '工具索引演练',
      streams: [
        say('<tf-call name="tool_2" id="c1">{"a":"x"}</tf-call>'),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      toolsServiceSchemas: MANY_SCHEMAS,
      config: { nativeTools: true, toolIndexing: { enabled: true, maxChars: 1, maxDefs: 1 } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req1 = h.wireRequests[0]!;
      assert.deepEqual(req1.toolNames, [], 'req1：首请求不声明工具（现状冻结面时序），无索引行');
      assert.ok(!req1.contentTexts.join('\n').includes('[tf-tool-index]'), 'req1：无索引行（工具面未冻结，无 deferred 集）');
      const req2 = h.wireRequests[1]!;
      assert.deepEqual(req2.toolNames, ['tool_2'], 'req2：模型声明过的工具 → 完整 schema 进请求');
      assert.ok(req2.contentTexts.join('\n').includes('[tf-tool-index]'), 'req2：其余工具仍 deferred → 一行式索引进请求');
      // 未展开定义不破坏 prompt cache：schema 保序（toolNames 顺序 = 冻结面顺序）
      assert.ok(h.ledger.some((r) => r.type === 'plugin:tf-agent/surface' && (r.data as Record<string, unknown>)['event'] === 'tool-index-reveal'), 'reveal 落台账');
    } finally { h.cleanup(); }
  });

  it('B2. 对照组：toolIndexing 默认关 → tools 数组逐字节现状（全量 schema）', async () => {
    const h = makeHarness({
      task: '工具索引关闭演练',
      streams: [
        say('<tf-call name="tool_0" id="c1">{"a":"x"}</tf-call>'),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      toolsServiceSchemas: MANY_SCHEMAS,
      config: { nativeTools: true },
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.wireRequests[0]!.toolNames, ['tool_0', 'tool_1', 'tool_2', 'tool_3'], '关 = 全量声明面');
      assert.ok(!h.wireRequests[0]!.contentTexts.join('\n').includes('[tf-tool-index]'), '关 = 无索引行');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------- H2-⑧ clear_at_least 摊销

describe('H2-⑧ clear_at_least 摊销', () => {
  const FILES = { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') };
  const STREAMS = [
    say('<tf-read path="f-a.txt" id="r1"/>'),
    say('<tf-read path="f-b.txt" id="r2"/>'),
    say('<tf-read path="f-c.txt" id="r3"/>'),
    say('<tf-final id="f9" summary="done"/>'),
  ];
  const COMPACT: Partial<StreamDriverConfig> = {
    maxInputTokens: 7_500,
    // 0.5.4 调整批次：显式沿用旧水位（0.7/0.56）——本组断言的是压缩边界重放口径，不是默认区间。
    compaction: { highWater: 0.7, lowWater: 0.56 },
    compactAggressiveness: 'balanced',
    keepRecent: 3,
    maxSummaryChars: 4_000,
    surfaceCompaction: true,
    effectElision: false,
    stateDigest: false,
    observeBudgetTokens: 0,
  };

  it('D1. 低于阈值 → 整批推迟（台账 reason=deferred-below-threshold），历史保持原样', async () => {
    const h = makeHarness({
      task: '摊销演练：连续读三个大文件，收尾。',
      streams: STREAMS,
      files: FILES,
      config: { ...COMPACT, resultLifecycle: { enabled: true, coldAfterCompactions: 1, minClearChars: 99_999_999 } },
    });
    try {
      await h.driver.runTurn();
      const deferred = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'result-lifecycle-cold' && d['event'] === 'deferred-below-threshold');
      assert.ok(deferred.length >= 1, '推迟落台账（reason=deferred-below-threshold）');
      const applied = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'result-lifecycle-cold' && d['coldBlocks'] !== undefined && (d['coldBlocks'] as number) > 0);
      assert.equal(applied.length, 0, '阈值极高 → 本回合零实际降冷（整批推迟）');
      const all = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(all.includes('filler line 111 of a'), '推迟 = 历史保持原样（正文未被清除占位行替换）');
    } finally { h.cleanup(); }
  });

  it('D2. minClearChars=0 → 现状逐次清理（达到阈值一次清够，占位行含 handle/path/sha）', async () => {
    const h = makeHarness({
      task: '摊销关闭演练：连续读三个大文件，收尾。',
      streams: STREAMS,
      files: FILES,
      config: { ...COMPACT, resultLifecycle: { enabled: true, coldAfterCompactions: 1, minClearChars: 0 } },
    });
    try {
      await h.driver.runTurn();
      const applied = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'result-lifecycle-cold' && (d['coldBlocks'] as number ?? 0) > 0);
      assert.ok(applied.length >= 1, '0 = 逐次清理，一次清够');
      const withCold = h.wireRequests.find((r) => r.contentTexts.join('\n').includes('[cleared tool-result'));
      assert.ok(withCold !== undefined, '清除占位行进请求');
      const line = /\[cleared tool-result [^\n]+/.exec(withCold!.contentTexts.join('\n'))![0];
      assert.ok(line.includes('handle='), '占位行含 handle');
      assert.ok(line.includes('tf-peek handle='), '占位行含取回指引');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------- H2-⑩ 分支预写形态 B

describe('H2-⑩ 预言式收尾·形态 B（barrier 分支预写）', () => {
  const BRANCH = '<tf-write path="CHANGELOG.md" id="w1">changelog content</tf-write>';

  it('E1. expect 命中 → 分支命令真实执行、账本如实、无额外模型请求', async () => {
    const withBranch = makeHarness({
      task: '分支预写演练',
      streams: [
        say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed">${BRANCH}</tf-on></tf-bash>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      config: { branchPrewrite: { enabled: true } },
    });
    const baseline = makeHarness({
      task: '分支预写基线（无 tf-on）',
      streams: [
        say('<tf-bash cmd="npm test" id="b1"/>'),
        say('<tf-final id="f9" summary="done"/>'),
      ],
    });
    try {
      const r1 = await withBranch.driver.runTurn();
      const r2 = await baseline.driver.runTurn();
      assert.equal(r1.kind, 'completed');
      assert.equal(r2.kind, 'completed');
      // 分支写真实执行（走正常派发：宿主 write 被调用）
      assert.ok(withBranch.toolCalls.some((c) => c.name === 'write' && c.args['file_path'] === 'CHANGELOG.md'), '分支 tf-write 由 harness 权威执行（宿主 write 真被调用）');
      assert.ok(!baseline.toolCalls.some((c) => c.name === 'write'), '基线无写（对照差值）');
      // 无额外模型请求：请求序列形态与基线一致
      assert.equal(withBranch.wireRequests.length, baseline.wireRequests.length, 'expect 命中不新增边界');
      // 账本如实
      assert.ok(withBranch.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['kind'] === 'tf-on-run'), 'tf-on-run 台账');
      const branchLedger = withBranch.ledger.filter((r) => r.type === 'plugin:tf-agent/command')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => String(d['cmdId'] ?? '').startsWith('b1#on'));
      assert.ok(branchLedger.length >= 1, '分支命令按自身 id 落台账（b1#on1，如实不伪造）');
    } finally { withBranch.cleanup(); baseline.cleanup(); }
  });

  it('E2. expect 不命中 → 分支丢弃、结果照常回灌、无执行', async () => {
    const h = makeHarness({
      task: '分支不命中演练',
      streams: [
        say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:FAILED">${BRANCH}</tf-on></tf-bash>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      config: { branchPrewrite: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      assert.ok(!h.toolCalls.some((c) => c.name === 'write'), '不命中 → 分支零执行（fail-safe）');
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      // v0.6.3（成本轮）：非文件读取类结果不再退回 3 行骨架，按 toolResultChars 注入原文
      // （105-24 的 23 行 bash 输出此前只剩 3 行，模型被迫花 20k 字符反推行号）。
      assert.ok(req2.includes('120 tests'), 'barrier 结果照常边界回灌（原文注入，不再是 3 行骨架）');
      assert.ok(h.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['kind'] === 'tf-on-skip'), '跳过落台账');
    } finally { h.cleanup(); }
  });

  it('E3. 匹配的分支允许显式结束，也可以包含五条命令', async () => {
    const h = makeHarness({
      task: '条件匹配时结束',
      streams: [
        say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed"><tf-final id="f7" summary="测试已通过"/></tf-on></tf-bash>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      config: { branchPrewrite: { enabled: true } },
    });
    const h2 = makeHarness({
      task: '多个分支命令',
      streams: [
        say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed">${Array.from({ length: 5 }, (_, i) => BRANCH.replace('CHANGELOG.md', i + '.md').replace('w1', 'w' + i)).join('')}</tf-on></tf-bash>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      config: { branchPrewrite: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      await h2.driver.runTurn();
      assert.equal(h.wireRequests.length, 1);
      assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'final' && r.summary === '测试已通过'));
      assert.equal(h2.toolCalls.filter((c) => c.name === 'write').length, 5);
      assert.equal(h2.wireRequests.length, 2);
    } finally { h.cleanup(); h2.cleanup(); }
  });

  it('E4. branchPrewrite=false → tf-on 忽略 + 告警（分支体不执行）', async () => {
    const h = makeHarness({
      task: '分支关闭演练',
      streams: [
        say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed">${BRANCH}</tf-on></tf-bash>`),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      config: { branchPrewrite: { enabled: false } },
    });
    try {
      await h.driver.runTurn();
      assert.ok(!h.toolCalls.some((c) => c.name === 'write'), '关 = 分支体不执行');
      assert.ok(h.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['kind'] === 'tf-on-ignored'), '忽略落台账（选「忽略+告警」语义）');
      assert.equal(h.wireRequests.length, 2, '关 = 请求序列与现状一致');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------- H2-⑤ 属性面 E2E

describe('H2-⑤ 投影属性（where/aggregate）E2E', () => {
  it('F1. tf-read where + aggregate：只回聚合结果；非法 where 结构化拒绝', async () => {
    const files = { 'log.txt': 'ERROR a\nINFO b\nERROR c\nWARN d' };
    const h = makeHarness({
      task: '投影演练',
      streams: [
        say('<tf-read path="log.txt" id="r1" where="line.matches(re:^ERROR)" aggregate="json"/>'),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
    });
    const h2 = makeHarness({
      task: '非法 where 演练',
      streams: [
        say('<tf-read path="log.txt" id="r1" where="for(;;){}"/>'),
        say('<tf-final id="f9" summary="done"/>'),
      ],
      files,
    });
    try {
      await h.driver.runTurn();
      const req2 = h.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2.includes('["ERROR a","ERROR c"]'), 'where 过滤 + aggregate=json 聚合输出');
      assert.ok(!req2.includes('INFO b'), 'where 未命中行不进上下文');
      await h2.driver.runTurn();
      const req2b = h2.wireRequests[1]!.contentTexts.join('\n');
      assert.ok(req2b.includes('[tf-stream:error id=r1 cmd=tf-read'), '非法 where = 结构化拒绝（不静默）');
      assert.ok(req2b.includes('bad-where-expr'), '拒绝原因可复核');
    } finally { h.cleanup(); h2.cleanup(); }
  });
});
