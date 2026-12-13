// test/v066-governance.test.ts —— v0.6.6 上下文治理（roadmap P0/P1/P2）集成回归
//
// 覆盖：
//   P0-1 指标（水位/地板台账）   P0-2 token 地板
//   P0-3 大观测退役               P0-4 Stage-1 掩码（零模型、不生成摘要）
//   P0-5 要求保留审计 Pin         P0-6 有效窗口收敛
//   P0-7 WAL 归档 + 检查点        P1-2 净收益闸
//   P1-3 tf-history 回查 + 行号读 P2-1/P2-2 语义检查点 + 两层摘要
//   P2-5 单所有者检测
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver } from '../src/entry/loop.ts';
import type { DriverPorts, StreamDriverConfig, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import { recoverArchive, readCompactionCheckpointFile } from '../src/entry/compaction-runtime.ts';

const stop = { type: 'finish', reason: { kind: 'stop' } };
const blockStart = { type: 'block-start', index: 0, blockType: 'text' };

function contentExecutor(files: Record<string, string>): (input: ToolBatchInputLike) => Promise<ToolBatchResultLike> {
  return async (input) => ({
    results: input.calls.map((c) => {
      const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
      if (c.name === 'read') {
        return { callId: c.id, result: { content: [{ type: 'text', text: files[String(args['file_path'] ?? '')] ?? '(missing)' }], isError: false } };
      }
      return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
    }),
  });
}

function bigFile(name: string): string {
  return Array.from({ length: 120 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding`).join('\n');
}

function hugeFile(name: string): string {
  return Array.from({ length: 400 }, (_, i) => `filler line ${i + 1} of ${name} — ${'p'.repeat(90)}`).join(String.fromCharCode(10));
}

function readStream(id: string) {
  return [blockStart, { type: 'text-delta', index: 0, text: `继续。\n<tf-read path="f-${id}.txt" id="r-${id}"/>\n` }, stop];
}

function finalStream(summary = '完成。') {
  return [blockStart, { type: 'text-delta', index: 0, text: `<tf-final id="f9" summary="${summary}"/>\n` }, stop];
}

interface Harness {
  driver: SingleStreamDriver;
  root: string;
  wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }>;
  ledger: Array<{ type: string; data: Record<string, unknown> }>;
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  streams: Array<Array<unknown>>;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  semanticCheckpoint?: DriverPorts['semanticCheckpoint'];
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-'));
  const wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }> = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wireRequests.length, opts.streams.length - 1);
      wireRequests.push({ ...options, contentTexts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')) });
      return (async function* () { for (const c of opts.streams[idx]!) yield c as never; })();
    },
    executeTools: contentExecutor(opts.files ?? {}),
    onToolSettled: () => {},
    ...(opts.semanticCheckpoint === undefined ? {} : { semanticCheckpoint: opts.semanticCheckpoint }),
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock-scenario',
    projectDir: root,
    streamIdleTimeoutMs: 30_000,
    maxSteps: 16,
    requireFinal: true,
    effectElision: false,
    stateDigest: false,
    observeBudgetTokens: 0,
    ...opts.config,
  };
  const driver = new SingleStreamDriver(ports, config);
  const ledger: Array<{ type: string; data: Record<string, unknown> }> = [];
  driver.attachLedger({ record: (type, data) => ledger.push({ type, data: data as Record<string, unknown> }) });
  driver.pushUserTask(opts.task);
  return { driver, root, wireRequests, ledger, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function ledgerOf(h: Harness, type: string): Array<Record<string, unknown>> {
  return h.ledger.filter((r) => r.type === type).map((r) => r.data);
}

const BASE_COMPACT: Partial<StreamDriverConfig> = {
  maxInputTokens: 9_000,
  compaction: { highWater: 0.7, lowWater: 0.3 },
  compactAggressiveness: 'balanced',
  keepRecent: 2,
  maxSummaryChars: 4_000,
  surfaceCompaction: true,
};

describe('v0.6.6 P0：窗口 / 地板 / 掩码 / WAL', () => {
  it('P0-6：配置阈值高于模型窗口 → 收敛到 window 并落一条告警（不静默）', async () => {
    const h = makeHarness({
      task: '窗口收敛演练。',
      streams: [finalStream()],
      config: { ...BASE_COMPACT, model: 'deepseek-v4.1-flash', maxInputTokens: 200_000, surfaceCompaction: true },
    });
    try {
      await h.driver.runTurn();
      const status = h.driver.runtimeStatus();
      assert.equal(status.governance.window.window, 128_000);
      assert.equal(status.governance.window.maxInput, 128_000);
      const faults = ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'compaction-window-clamped');
      assert.equal(faults.length, 1, '窗口收敛告警一次');
    } finally { h.cleanup(); }
  });

  it('P2-5：检测到宿主/其它压缩接管 → 拒绝压缩并落故障台账', async () => {
    const h = makeHarness({
      task: '所有者冲突演练。',
      streams: [readStream('a'), readStream('b'), readStream('c'), finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') },
      config: { ...BASE_COMPACT, compactionGovernance: { owner: { hostBasic: true } } },
    });
    try {
      await h.driver.runTurn();
      const faults = ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'compaction-owner-conflict');
      assert.equal(faults.length, 1);
      assert.ok(!h.wireRequests.some((r) => r.contentTexts.some((t) => t.includes('[tf-stream:summary]'))), '不双压：无摘要');
    } finally { h.cleanup(); }
  });

  it('P0-4：大观测先走 Stage-1 零模型掩码（省字符、不生成摘要、原文句柄保留）', async () => {
    const h = makeHarness({
      task: '掩码演练。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), finalStream()],
      files: { 'f-a.txt': hugeFile('a'), 'f-b.txt': hugeFile('b'), 'f-c.txt': hugeFile('c'), 'f-d.txt': hugeFile('d') },
      config: {
        ...BASE_COMPACT,
        maxInputTokens: 40_000,
        compaction: { highWater: 0.75, lowWater: 0.5 },
        compactionGovernance: { stage1Mask: true, netBenefitGate: false },
      },
    });
    try {
      await h.driver.runTurn();
      const masked = ledgerOf(h, 'plugin:tf-agent/compaction').filter((d) => d['event'] === 'stage1-mask');
      assert.ok(masked.length > 0, `应有 stage1-mask 事件：${JSON.stringify(ledgerOf(h, 'plugin:tf-agent/compaction'))}`);
      assert.ok(Number(masked[0]!['savedChars']) > 0, '掩码确实省字符');
      const joined = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(joined.includes('[retired tool-result') || joined.includes('[masked tool-result'), '历史里出现退役/掩码占位行');
    } finally { h.cleanup(); }
  });

  it('P0-7/P2-3：压缩前写 WAL 归档 + 检查点；校准后可恢复条目', async () => {
    const h = makeHarness({
      task: '归档演练。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c'), 'f-d.txt': bigFile('d') },
      config: { ...BASE_COMPACT, compactionGovernance: { stage1Mask: false } },
    });
    try {
      await h.driver.runTurn();
      const dir = join(h.root, '.dsh-stream-agent', 'compaction');
      const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
      assert.ok(files.length > 0, `应有归档文件：${files.join(',')}`);
      const ckptFiles = readdirSync(dir).filter((f) => f.endsWith('.checkpoint.json'));
      assert.ok(ckptFiles.length > 0, '应有检查点');
      const read = readCompactionCheckpointFile(h.root, `${'.dsh-stream-agent/compaction'}/${ckptFiles[0]!}`);
      assert.ok(read.record !== null, JSON.stringify(read));
      const recovered = recoverArchive(h.root, read.record!.archivePath);
      assert.ok(recovered.entries.length > 0, '归档可恢复');
      assert.equal(recovered.skipped, 0, 'sha256 全量校验通过');
    } finally { h.cleanup(); }
  });
});

describe('v0.6.6 P0/P1：要求保留 / tf-history', () => {
  it('P0-5：压缩后缺失的约束原样 Pin 到摘要头部', async () => {
    const h = makeHarness({
      task: '压缩演练。\n- 必须保留 ULID 字段，不得改写为自增 ID。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c'), 'f-d.txt': bigFile('d') },
      config: { ...BASE_COMPACT, compactionGovernance: { stage1Mask: false, netBenefitGate: false } },
    });
    try {
      await h.driver.runTurn();
      const pins = ledgerOf(h, 'plugin:tf-agent/compaction').filter((d) => d['event'] === 'requirement-pin');
      const joined = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      // 验收口径（roadmap P0-5）：压缩后约束仍在摘要/Pin 中；缺失则必须由 Pin 补回。
      assert.ok(joined.includes('ULID'), '约束原文在压缩后的上下文里');
      if (pins.length > 0) {
        assert.ok(joined.includes('[tf-stream:pinned]'), 'Pin 块进入后续请求');
      } else {
        assert.ok(joined.includes('[tf-stream:summary]') && joined.includes('ULID'), '摘要自身保留了约束');
      }
    } finally { h.cleanup(); }
  });

  it('P1-3：tf-history 按关键词找回已压缩块，并按 [L#] 行号读原文', async () => {
    const historyStream = [
      blockStart,
      { type: 'text-delta', index: 0, text: '查历史。\n<tf-history queries="filler line" id="h1"/>\n' },
      stop,
    ];
    const h = makeHarness({
      task: '历史回查演练。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), historyStream, finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c'), 'f-d.txt': bigFile('d') },
      config: { ...BASE_COMPACT, compactionGovernance: { stage1Mask: true } },
    });
    try {
      await h.driver.runTurn();
      const joined = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(joined.includes('[tf-history'), '历史检索有结果');
      assert.ok(joined.includes('handle='), '命中带 handle');
      assert.ok(/\[L\d+\]/.test(joined), '命中带 [L#] 行号');
      assert.ok(joined.includes('filler line'), '片段含关键词');
    } finally { h.cleanup(); }
  });
});

describe('v0.6.6 P2：语义检查点 / 两层摘要', () => {
  it('P2-1/P2-2：注入端口 + 开启后，语义层进摘要且与台账交叉校验', async () => {
    let called = 0;
    const h = makeHarness({
      task: '语义检查点演练。\n- 必须保留 ULID 字段。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c'), 'f-d.txt': bigFile('d') },
      config: {
        ...BASE_COMPACT,
        compactionGovernance: { stage1Mask: false, netBenefitGate: false, semanticCheckpoint: true },
      },
      semanticCheckpoint: async () => {
        called += 1;
        return JSON.stringify({
          facts: ['必须保留 ULID 字段'],
          decisions: ['沿用既有 schema'],
          invariants: ['不得改写为自增 ID'],
          failed_attempts: [],
          open_items: [],
        });
      },
    });
    try {
      await h.driver.runTurn();
      assert.equal(called, 1, '低频：每 3 次压缩最多 1 次模型调用');
      const accepted = ledgerOf(h, 'plugin:tf-agent/compaction').filter((d) => d['event'] === 'semantic-checkpoint');
      assert.ok(accepted.some((d) => d['accepted'] === true), JSON.stringify(accepted));
      const joined = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(joined.includes('[tf-stream:semantic]'), '两层摘要的语义层在场');
      assert.ok(joined.includes('[tf-stream:activity]'), '确定性日志层在场');
    } finally { h.cleanup(); }
  });

  it('P2-1：语义层幻觉（与台账无交集）→ 拒绝并回落确定性摘要', async () => {
    const h = makeHarness({
      task: '语义幻觉演练。\n- 必须保留 ULID 字段。',
      streams: [readStream('a'), readStream('b'), readStream('c'), readStream('d'), finalStream()],
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c'), 'f-d.txt': bigFile('d') },
      config: {
        ...BASE_COMPACT,
        compactionGovernance: { stage1Mask: false, netBenefitGate: false, semanticCheckpoint: true },
      },
      semanticCheckpoint: async () => JSON.stringify({
        facts: ['仓库用 Python 编写'],
        decisions: [], invariants: [], failed_attempts: [], open_items: [],
      }),
    });
    try {
      await h.driver.runTurn();
      const rows = ledgerOf(h, 'plugin:tf-agent/compaction').filter((d) => d['event'] === 'semantic-checkpoint');
      assert.ok(rows.some((d) => d['accepted'] === false), JSON.stringify(rows));
      const joined = h.wireRequests.map((r) => r.contentTexts.join('\n')).join('\n');
      assert.ok(!joined.includes('[tf-stream:semantic]'), '幻觉语义层不得进入摘要');
      assert.ok(joined.includes('[tf-stream:summary]'), '回落确定性摘要');
    } finally { h.cleanup(); }
  });
});
