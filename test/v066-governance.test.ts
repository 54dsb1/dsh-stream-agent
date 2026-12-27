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
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver } from '../src/entry/loop.ts';
import type { DriverPorts, StreamDriverConfig, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import { archiveCompactionBlocks, recoverArchive, recoverHistoryDocument, recoverSessionHistory, readCompactionCheckpointFile } from '../src/entry/compaction-runtime.ts';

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
  onRequest?: (driver: SingleStreamDriver, index: number) => void;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-'));
  for (const [name, content] of Object.entries(opts.files ?? {})) writeFileSync(join(root, name), content, 'utf8');
  const wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }> = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wireRequests.length, opts.streams.length - 1);
      wireRequests.push({ ...options, contentTexts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')) });
      opts.onRequest?.(driver, idx);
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
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    effectElision: false,
    stateDigest: false,
    observeBudgetTokens: 0,
    maxReadChars: 0,
    peekIndex: false,
    resultStore: { enabled: false },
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

it('WAL 同回合多次提交互不覆盖，恢复仅包含同会话，检查点按 UTF-8 字节计数', () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-wal-v070-'));
  try {
    const write = (sessionId: string, content: string) => archiveCompactionBlocks({
      projectDir: root, dir: 'archive', sessionId, turn: 1,
      entries: [{ role: 'user', content }], summaryHash: 'summary',
    });
    const first = write('same-session', '甲🙂');
    const second = write('same-session', '乙🙂');
    const other = write('other-session', '其他会话');
    assert.ok(first.ok && second.ok && other.ok);
    assert.notEqual(first.path, second.path);
    assert.equal(readCompactionCheckpointFile(root, first.checkpointPath).record?.offset, first.bytes);
    assert.ok(first.bytes > '甲🙂'.length);
    const index = recoverSessionHistory(root, 'archive', 'same-session');
    assert.deepEqual(new Set(index.map((doc) => doc.text)), new Set(['甲🙂', '乙🙂']));
    assert.equal(new Set(index.map((doc) => doc.handle)).size, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('WAL 恢复已写完但缺检查点的归档，并隔离同名净化结果', () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-wal-recover-'));
  try {
    const write = (sessionId: string) => archiveCompactionBlocks({
      projectDir: root, dir: 'archive', sessionId, turn: 2, resumable: true,
      entries: [{ role: 'user', content: '独立会话证据🙂' }], summaryHash: 'summary',
    });
    const first = write('会话:A');
    const other = write('会话/A');
    assert.ok(first.ok && other.ok);
    assert.notEqual(first.path, other.path);
    unlinkSync(join(root, first.checkpointPath));
    assert.deepEqual(recoverSessionHistory(root, 'archive', '会话:A'), []);
    assert.equal(write('会话:A').path, first.path);
    const [doc] = recoverSessionHistory(root, 'archive', '会话:A');
    assert.ok(doc);
    assert.equal(recoverHistoryDocument(root, 'archive', '会话:A', doc.handle)?.text, doc.text);
    assert.equal(recoverHistoryDocument(root, 'archive', '会话/A', doc.handle), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('归档观测被索引淘汰后仍能按原观测句柄按会话回读', () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-wal-evicted-'));
  try {
    const handle = 'obs:bash:early@v1';
    const content = `[tf-stream:observation handle=${handle} key=test]\n早期诊断`;
    const entries = [{ role: 'user', content }, ...Array.from({ length: 512 }, (_, index) => ({
      role: 'assistant', content: `后续记录 ${index}`,
    }))];
    const archive = archiveCompactionBlocks({ projectDir: root, dir: 'archive', sessionId: 'owner', turn: 1, entries, summaryHash: 's' });
    assert.ok(archive.ok);
    assert.equal(recoverSessionHistory(root, 'archive', 'owner').some((doc) => doc.handle === handle), false);
    assert.equal(recoverHistoryDocument(root, 'archive', 'owner', handle)?.text, content);
    assert.equal(recoverHistoryDocument(root, 'archive', 'other', handle), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('明确引用旧诊断时在首个模型请求携带匹配摘录与行号', async () => {
  const h = makeHarness({ task: '继续上次 `DIAG_REPEAT_11` 的排查。', streams: [finalStream()], config: BASE_COMPACT });
  h.driver.setIdentity('focused-recall', 'test');
  try {
    const archive = archiveCompactionBlocks({
      projectDir: h.root, dir: '.dsh-stream-agent/compaction', sessionId: 'focused-recall', turn: 1, summaryHash: 's',
      entries: [
        { role: 'user', content: 'ERROR DIAG_REPEAT_12 unrelated' },
        { role: 'user', content: 'header\nERROR DIAG_REPEAT_11 checkpoint timed out\nfooter' },
      ],
    });
    assert.ok(archive.ok);
    await h.driver.runTurn();
    assert.equal(h.wireRequests.length, 1);
    const evidence = h.wireRequests[0]!.contentTexts.find((item) => item.startsWith('[tf-stream:history-evidence]'));
    assert.match(evidence ?? '', /L2.*DIAG_REPEAT_11 checkpoint timed out/s);
    assert.doesNotMatch(evidence ?? '', /DIAG_REPEAT_12/);
  } finally { h.cleanup(); }
});

it('溢出后构不出更小请求时，终止同载荷重试', async () => {
  const overflow = { type: 'finish', reason: { kind: 'error', code: 'context_length_exceeded', message: 'maximum context length exceeded' } };
  const h = makeHarness({ task: '给出一句结论。', streams: [[overflow]], config: { ...BASE_COMPACT, surfaceCompaction: false } });
  try {
    await h.driver.runTurn();
    assert.equal(h.wireRequests.length, 1);
    assert.ok(ledgerOf(h, 'plugin:tf-agent/fault').some((item) => item.fault === 'context-overflow-no-shrink'));
  } finally { h.cleanup(); }
});

it('未发送的大观测先归档再压缩，保持已发送前缀与原始请求数', async () => {
  const reads = [blockStart, { type: 'text-delta', index: 0,
    text: '<tf-read path="f-a.txt" id="r-a"/>\n<tf-read path="f-b.txt" id="r-b"/>\n' }, stop];
  const h = makeHarness({
    task: '检查日志并报告故障。',
    files: {
      'f-a.txt': hugeFile('a').replace('filler line 160', 'ERROR DIAG_PENDING_160').slice(0, 20_000),
      'f-b.txt': hugeFile('b').slice(0, 20_000),
    },
    streams: [reads, finalStream()],
    config: { ...BASE_COMPACT, readFeedbackBudgetPerRequest: 0, readFeedbackLimit: 0,
      mergeBatchFeedback: false, compactionGovernance: { maskMinTokens: 100 } },
  });
  try {
    await h.driver.runTurn();
    assert.equal(h.wireRequests.length, 2);
    const [first, second] = h.wireRequests;
    assert.deepEqual(second!.contentTexts.slice(0, first!.contentTexts.length), first!.contentTexts);
    const mask = ledgerOf(h, 'plugin:tf-agent/compaction').find((item) => item.event === 'pending-observation-mask');
    assert.ok(mask, '应零换基压缩尚未发出的观测');
    assert.ok(Number(mask.estimatedAfter) < Number(mask.estimatedBefore) / 2);
    assert.match(second!.contentTexts.join('\n'), /DIAG_PENDING_160/);
    assert.ok(ledgerOf(h, 'plugin:tf-agent/cache').every((item) => item.cause !== 'compaction'));
  } finally { h.cleanup(); }
});

it('多次整块压缩始终保留用户追加指令，并从已压缩的大输出提取中部诊断', async () => {
  const steer = '后续必须保留 ABI_VER_17 字段。';
  const files = Object.fromEntries('abcdef'.split('').map((id) => [
    `f-${id}.txt`, hugeFile(id).replace('filler line 160', 'ERROR DIAG_117 on line 160'),
  ]));
  const h = makeHarness({
    task: '检查日志并报告可复现的失败。', files,
    streams: [...'abcdef'.split('').map(readStream), finalStream()],
    config: { ...BASE_COMPACT, maxInputTokens: 25_000, keepRecent: 1,
      compactionGovernance: { stage1Mask: false, netBenefitGate: false } },
    onRequest: (driver, index) => { if (index === 0) driver.pushSteer(steer); },
  });
  try {
    await h.driver.runTurn();
    const compacted = h.wireRequests.filter((request) => request.contentTexts.some((text) => /^\[tf-stream:summary\]/m.test(text)));
    assert.ok(compacted.length >= 2);
    for (const request of compacted) {
      assert.ok(request.contentTexts.some((text) => text.startsWith(`[tf-stream:steer]\n${steer}`)));
    }
    const summary = compacted.at(-1)!.contentTexts.filter((text) => /^\[tf-stream:summary\]/m.test(text)).join('\n');
    assert.match(summary, /DIAG_117/);
    assert.equal(summary.match(/\[tf-stream:summary\]/g)?.length, 1);
  } finally { h.cleanup(); }
});

it('超预算的首次读取只投递诊断和预览，未投递的中间行仍能按句柄取回', async () => {
  const target = 'EXACT_LINE_161';
  const text = hugeFile('a').replace('filler line 160', 'ERROR DIAG_117 on line 160').replace('filler line 161', target);
  const peek = [blockStart, { type: 'text-delta', index: 0,
    text: '<tf-peek handle="obs:read:r-a@v1" from_line="161" to_line="161" id="p1"/>\n' }, stop];
  const h = makeHarness({
    task: '从日志中取回指定行。', files: { 'f-a.txt': text },
    streams: [readStream('a'), peek, finalStream()],
    config: { ...BASE_COMPACT, assemblyPolicy: 'plan', maxInputTokens: 10_000 },
  });
  try {
    await h.driver.runTurn();
    const first = h.wireRequests[1]!.contentTexts.join('\n');
    const next = h.wireRequests[2]!.contentTexts.join('\n');
    assert.match(first, /DIAG_117/);
    assert.ok(!first.includes(target));
    assert.ok(next.includes(target));
    assert.ok(ledgerOf(h, 'plugin:tf-agent/cache').some((row) => row['cause'] === 'oversized-read-preview'));
  } finally { h.cleanup(); }
});

describe('v0.6.6 P0：窗口 / 地板 / 掩码 / WAL', () => {
  it('P0-6：配置阈值高于模型窗口 → 收敛到 window 并落一条告警（不静默）', async () => {
    const h = makeHarness({
      task: '窗口收敛演练。',
      streams: [finalStream()],
      config: { ...BASE_COMPACT, model: 'deepseek-v4.1-flash', maxInputTokens: 1_200_000, surfaceCompaction: true },
    });
    try {
      await h.driver.runTurn();
      const status = h.driver.runtimeStatus();
      assert.equal(status.governance.window.window, 1_000_000);
      assert.equal(status.governance.window.maxInput, 1_000_000);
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
      // The replay checks the real trigger even if no head blocks were dropped.
      for (const event of masked) {
        assert.equal(event['mode'], 'fixed');
        assert.equal(event['basedOn'], 'estimate');
        assert.equal(event['highWater'], 0.75);
        assert.equal(event['lowWater'], 0.5);
        assert.equal(event['targetTokens'], 20_000);
        assert.equal(event['estimated'], event['estimatedBefore']);
      }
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
      const after = h.wireRequests.filter((r) => r.contentTexts.some((t) => t.includes('[tf-stream:summary]')));
      assert.ok(after.length > 0, '确实发生了整块压缩');
      for (const request of after) {
        assert.ok(request.contentTexts.includes('压缩演练。\n- 必须保留 ULID 字段，不得改写为自增 ID。'));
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

describe('v0.6.6 P0-1 水位观测（不依赖压缩开关）', () => {
  it('maxInputTokens=0（不压缩）也逐请求采样，并每 10 个样本落 context 台账', async () => {
    const files: Record<string, string> = {};
    const streams: Array<Array<unknown>> = [];
    for (let i = 0; i < 11; i += 1) {
      files[`f-s${i}.txt`] = `file ${i}\n${'x'.repeat(200)}`;
      streams.push([
        blockStart,
        { type: 'usage', usage: { inputTokens: 1000 + i * 100, outputTokens: 50, cacheReadTokens: 500 } },
        { type: 'text-delta', index: 0, text: `继续。\n<tf-read path="f-s${i}.txt" id="r-s${i}"/>\n` },
        stop,
      ]);
    }
    streams.push(finalStream('已读完 11 个文件，无未完成项。'));
    const h = makeHarness({
      task: '连续读取 11 个文件并收尾。',
      streams,
      files,
      config: { maxInputTokens: 0, surfaceCompaction: false, requireFinal: true, maxSteps: 24 },
    });
    try {
      await h.driver.runTurn();
      const ctx = ledgerOf(h, 'plugin:tf-agent/context');
      assert.ok(ctx.length >= 1, `未落 context 台账：${JSON.stringify(ctx)}`);
      assert.ok(Number(ctx[0]!['samples']) >= 10, `samples 不足：${ctx[0]!['samples']}`);
      assert.equal(ctx[0]!['maxInput'], 0);
      const water = h.driver.runtimeStatus().governance.water;
      assert.ok(water.samples >= 10, `runtimeStatus 水位样本不足：${water.samples}`);
      assert.ok(water.mean > 0 && water.p95 >= water.mean, `mean/p95 异常：${JSON.stringify(water)}`);
    } finally { h.cleanup(); }
  });
});
