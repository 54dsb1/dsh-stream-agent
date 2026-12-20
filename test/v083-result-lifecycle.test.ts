// test/v083-result-lifecycle.test.ts —— 0.5.4（P7b）：结果生命周期分层
//
// 覆盖（plan §3-P7b 验收 + 对照组纪律）：
//   1. 压缩边界后，存活过阈值的冷结果在历史中只留指针行（cold=1），tf-peek 仍可取回
//      原文（obs store 原文未动）；未压缩请求的历史逐字节不变（B2）；
//   2. 对照组：同一剧本在"还原旧行为"（lifecycle 关）副本上，同一压缩边界后历史仍
//      保留完整预览 → B1 的"只留指针"断言在对照组上失败；
//   3. 与既有压缩共存：摘要 / 句柄化 / context-rebased 照常；降冷落台账可复核。
//
// 场景（确定性）：三个大文件连续读 —— 压缩 #1（触发于 req3 装配）时 obs:r1 存活在
// 保留区（dropCount 只够丢更旧的小块）→ 降冷；对照组同边界 r1 仍带全预览。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
  wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }>;
  ledger: LedgerRecord[];
  cleanup: () => void;
}

/** 带内容回灌的执行器：read 返回预置大内容（逼高上下文体积，与 v050 压缩测试同口径）。 */
function contentExecutor(files: Record<string, string>): (input: ToolBatchInputLike) => Promise<ToolBatchResultLike> {
  return async (input) => ({
    results: input.calls.map((c) => {
      const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
      if (c.name === 'read') {
        const content = files[String(args['file_path'] ?? '')] ?? '(missing)';
        return { callId: c.id, result: { content: [{ type: 'text', text: content }], isError: false } };
      }
      return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
    }),
  });
}

function makeHarness(opts: { task: string; streams: Array<Array<unknown>>; files?: Record<string, string>; config?: Partial<StreamDriverConfig> }): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-p7b-lifecycle-'));
  const wireRequests: Array<StreamRequestOptions & { contentTexts: string[] }> = [];
  const ledger: LedgerRecord[] = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wireRequests.length, opts.streams.length - 1);
      wireRequests.push({ ...options, contentTexts: options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')) });
      return normalizeStreamShim((async function* () { for (const c of opts.streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: contentExecutor(opts.files ?? {}),
    onToolSettled: () => {},
  };
  const config: StreamDriverConfig = { provider: 'mock', model: 'mock-scenario', streamIdleTimeoutMs: 30_000, maxSteps: 16, requireFinal: true, systemPrompt: 'Compact test prompt.', invariants: '', ...opts.config };
  const driver = new SingleStreamDriver(ports, config);
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return { driver, wireRequests, ledger, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

/** 大文件（约 14k 字符/个；两个回灌后即触顶）。 */
function bigFile(name: string): string {
  return Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding padding`).join('\n');
}

const FILES = { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') };

/** 剧本：r1 读 a → r2 读 b（压缩 #1）→ r3 读 c（压缩 #2）→ peek r1 → final。 */
const STREAMS = [
  say('<tf-read path="f-a.txt" id="r1"/>'),
  say('<tf-read path="f-b.txt" id="r2"/>'),
  say('<tf-read path="f-c.txt" id="r3"/>'),
  say('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="2" id="p1"/>'),
  say('<tf-final id="f9" summary="生命周期演练完成"/>'),
];

const COMPACT_CONFIG: Partial<StreamDriverConfig> = {
  maxInputTokens: 7_500,
  // v0.6.6：本组考既有生命周期口径（冷行/预览逐字节），关闭新治理层（Stage-1 掩码/退役/
  // 净收益闸会改变默认路径；新层另有 v066-governance 用例覆盖）。
  compactionGovernance: false,
  // 0.5.4 调整批次：本组考既有生命周期口径，显式沿用旧水位（0.7 触发 / 0.56 目标）；默认已改 0.75/0.25。
  compaction: { highWater: 0.7, lowWater: 0.56 },
  compactAggressiveness: 'balanced',
  // keepRecent=3：压缩 #1 的可丢额（旧小块）不足以丢 obs:r1 → r1 存活保留区 → 走降冷路径
  keepRecent: 3,
  maxSummaryChars: 4_000,
  surfaceCompaction: true,
  effectElision: false,
  stateDigest: false,
  observeBudgetTokens: 0,
};

describe('P7b 结果生命周期分层', () => {

  it('B1. 压缩边界后：存活过阈值的冷结果在历史中只留指针行；tf-peek 仍可取回原文', async () => {
    const h = makeHarness({
      task: '生命周期演练：连续读三个大文件，回看第一个，收尾。',
      streams: STREAMS,
      files: FILES,
      config: { ...COMPACT_CONFIG, resultLifecycle: { enabled: true, coldAfterCompactions: 1 } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.wireRequests.length >= 5, `请求序列形态（实测 ${h.wireRequests.length}）`);
      // 压缩 #1 发生在 req3（idx2）装配：obs:r1 存活保留区 → 降冷
      const req3 = h.wireRequests[2]!.contentTexts.join('\n');
      assert.ok(req3.includes('[tf-stream:summary]'), '压缩 #1 已触发（摘要存在）');
      assert.ok(req3.includes('[tf-stream:context-rebased]'), '计划性换基照常（与既有压缩共存）');
      const coldLine = /\[cleared tool-result handle=obs:read:r1@v1[^\]]*\][^\n]*/.exec(req3);
      assert.ok(coldLine !== null, `清除占位行存在于 req3 历史（H2-⑧ 协议化格式）`);
      assert.ok(coldLine![0]!.includes('key=f-a.txt'), '占位行保留 key');
      assert.ok(coldLine![0]!.includes('tf-peek handle="obs:read:r1@v1"'), '占位行带 tf-peek 取回指引');
      assert.ok(!req3.includes('filler line 111 of a'), '冷块的 a 文件正文已从历史移除（只留指针）');
      // 之后的请求恒不含 a 的正文（冷行幂等，无字节抖动）
      for (const req of h.wireRequests.slice(3)) {
        assert.ok(!req.contentTexts.join('\n').includes('filler line 111 of a'), 'a 正文不再回到历史');
      }
      // 原文未动：tf-peek 回灌的原文照常可取（req5 尾部的 peek 响应）
      const peekReq = h.wireRequests.find((r) => r.contentTexts.some((t) => t.includes('[tf-stream:peek handle=obs:read:r1@v1')));
      assert.ok(peekReq !== undefined, 'tf-peek 成功');
      assert.ok(peekReq!.contentTexts.some((t) => t.includes('filler line 1 of a')), 'tf-peek 取回原文（obs store 未动）');
      // 降冷落台账（静默改写 ≠ 不可复核）
      const coldLedger = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'result-lifecycle-cold');
      assert.ok(coldLedger.length >= 1, '降冷必须落台账');
      assert.ok((coldLedger[0]!['coldBlocks'] as number) >= 1);
      assert.ok((coldLedger[0]!['savedChars'] as number) > 0);
      assert.ok(JSON.stringify(coldLedger[0]!['handles']).includes('obs:read:r1@v1'));
    } finally {
      h.cleanup();
    }
  });

  it('B2. 未压缩请求的历史逐字节不变（lifecycle 开 + 不触发压缩 ≡ 关，逐字节）', async () => {
    const run = async (lifecycle: boolean): Promise<string[]> => {
      const h = makeHarness({
        task: '生命周期演练：读两个大文件（不触顶），然后收尾。',
        streams: [STREAMS[0]!, STREAMS[1]!, STREAMS[4]!],
        files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b') },
        config: lifecycle
          ? { maxInputTokens: 0, surfaceCompaction: true, keepRecent: 1, effectElision: false, stateDigest: false, observeBudgetTokens: 0, resultLifecycle: { enabled: true, coldAfterCompactions: 1 } }
          : { maxInputTokens: 0, surfaceCompaction: true, keepRecent: 1, effectElision: false, stateDigest: false, observeBudgetTokens: 0 },
      });
      try {
        await h.driver.runTurn();
        return h.wireRequests.map((r) => r.contentTexts.join('\n'));
      } finally {
        h.cleanup();
      }
    };
    const on = await run(true);
    const off = await run(false);
    assert.deepEqual(on, off, '未压缩 → 分层零代码路径，请求序列逐字节一致');
    assert.ok(on.some((t) => t.includes('filler line 111 of a')), '热块正文原样保留');
    assert.ok(!on.some((t) => t.includes('cold=1')), '无压缩边界 → 无冷行');
  });

  it('B3. 对照组：lifecycle 关（旧行为）副本上，同一压缩边界后历史仍保留完整预览——B1 的"只留指针"断言在此失败', async () => {
    const h = makeHarness({
      task: '生命周期演练：连续读三个大文件，回看第一个，收尾。',
      streams: STREAMS,
      files: FILES,
      config: COMPACT_CONFIG,
    });
    try {
      await h.driver.runTurn();
      // 同一压缩边界（req3 装配）后：obs:r1 在对照组仍是热块——完整预览保留在历史里
      const req3 = h.wireRequests[2]!.contentTexts.join('\n');
      assert.ok(req3.includes('[tf-stream:summary]'), '对照组压缩同样触发（同剧本同配置）');
      assert.ok(req3.includes('filler line 111 of a'), '旧行为：存活块的完整预览保留在历史里（B1 的降冷断言在此副本上失败）');
      assert.ok(!req3.includes('cold=1'), '旧行为无冷行');
      const coldLedger = h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'result-lifecycle-cold');
      assert.equal(coldLedger.length, 0, '对照组零降冷台账');
    } finally {
      h.cleanup();
    }
  });
});
