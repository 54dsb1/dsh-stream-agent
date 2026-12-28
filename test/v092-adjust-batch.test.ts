// test/v092-adjust-batch.test.ts —— 0.5.4 调整批次（R3 后 R4 前，用户 2026-12-03 裁决六项）
//
// 覆盖（每条断言在调整前行为上红/灰，实现见 src/kernel/governor.ts + src/entry/loop.ts）：
//   ① 压缩区间 `compaction: { highWater: 0.75, lowWater: 0.25 }` 用户可配——归一（非法回默认
//      + 告警）、shouldCompact 触发/目标口径、E2E 默认水位压缩入账（highWater/lowWater 如实）；
//   ② 迟滞武装：低水位/高水位两个重新武装口，迟滞带内解除武装；单次无进展不停摆
//      （S2-2a 场景压缩 ≥3 次且至少一次真实缩小）；
//   ③ 无进展护栏：droppable=0 与 投影不变小 两条台账路径；
//   ④ L1 笔记 auto（默认）：短任务零税（协议无 notes 段、零捕获）；首次压缩边界后协议段
//      与捕获自动开；显式 true/false/标量 'auto' 语义分野；
//   ⑤ 形态 B 分支体 ≤500 字符：>500 → 结构化拒绝零执行；=500 → 照常执行；
//   ⑥ expect_sha ≥2KB 门控：<2048 字节 → 属性被忽略（全文照给 + 台账）；2048（边界）→
//      匹配 → 一行回执；
//   ⑦ 协议段三条新要点（≤3 裸命令 / 分支体 ≤500 / expect_sha ≥2KB）full 与 lean 都在。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { composeProtocolText } from '../src/kernel/protocol.ts';
import {
  DEFAULT_COMPACTION_WATERMARKS,
  FIXED_COMPACTION_WATERMARKS,
  compactionArmed,
  compactionArmedRatio,
  createCompactionFeedback,
  feedbackCalibration,
  feedbackEffectiveWatermarks,
  markCompactionPerformed,
  normalizeCompactionWatermarks,
  observeCompactionUsage,
  shouldCompact,
  shouldCompactByFeedback,
} from '../src/kernel/governor.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
const usage = (inputTokens: number): Chunk => ({ type: 'usage', usage: { inputTokens, outputTokens: 8 } }) as Chunk;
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
  executeTools: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  script: Script;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v092-'));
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
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    return {
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'read') {
          const rel = String(args['file_path'] ?? args['path'] ?? '');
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
          return { callId: c.id, result: { content: [{ type: 'text', text: 'All tests passed\n120 tests, 0 fail\n__TF_EXIT=0' }], isError: false } };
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
    // v0.6.6：本组钉住 0.5.4 的无进展护栏口径（净收益闸会提前跳过边际 rebase；
    // 新治理层的默认路径由 v066-governance 覆盖）。
    compactionGovernance: false,
    ...opts.config,
  });
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, root, prompts, systemPrompts, ledger, executedReads, executedWrites, executeTools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const allPrompts = (h: Harness): string => h.prompts.join('\n');
const allSystems = (h: Harness): string => h.systemPrompts.join('\n');

const bigFile = (name: string): string =>
  Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding padding`).join('\n');

// ---------------------------------------------------------------------------
// ① 压缩区间：归一 + 判定口径
// ---------------------------------------------------------------------------

describe('调整① 压缩区间归一 normalizeCompactionWatermarks', () => {
  it('a. 缺省 → feedback 0.45/0.20，无告警', () => {
    const n = normalizeCompactionWatermarks(undefined);
    assert.deepEqual(n.options, { mode: 'feedback', highWater: 0.45, lowWater: 0.2 });
    assert.deepEqual(n.options, DEFAULT_COMPACTION_WATERMARKS);
    assert.equal(n.warnings.length, 0);
  });

  it('b. 显式水位键且未写 mode → fixed（旧配置逐字节兼容）', () => {
    const n = normalizeCompactionWatermarks({ highWater: 0.9, lowWater: 0.4 });
    assert.deepEqual(n.options, { mode: 'fixed', highWater: 0.9, lowWater: 0.4 });
    assert.equal(n.warnings.length, 0);
  });

  it('c. 非法（非数 / 越界 / low ≥ high / 非对象）→ 回默认 + 告警（不静默改语义，也不拒载）', () => {
    for (const raw of ['x', 42, null, [1]]) {
      const n = normalizeCompactionWatermarks(raw);
      assert.deepEqual(n.options, DEFAULT_COMPACTION_WATERMARKS, `非法值回 feedback 默认：${JSON.stringify(raw)}`);
      assert.ok(n.warnings.length >= 1, `非法值必须告警：${JSON.stringify(raw)}`);
    }
    // 显式水位键（含非法值）→ mode 推断为 fixed，回 fixed 默认区间。
    for (const raw of [{ highWater: 1.2 }, { lowWater: 0 }, { highWater: 0.3, lowWater: 0.8 }, { highWater: Number.NaN }]) {
      const n = normalizeCompactionWatermarks(raw);
      assert.deepEqual(n.options, FIXED_COMPACTION_WATERMARKS, `非法水位回 fixed 默认：${JSON.stringify(raw)}`);
      assert.ok(n.warnings.length >= 1, `非法值必须告警：${JSON.stringify(raw)}`);
    }
  });
});

describe('调整① shouldCompact 水位语义', () => {
  it('a. 配了 compaction → 触发 = highWater，目标 = lowWater × maxInputTokens', () => {
    const d = shouldCompact(8_000, {
      maxInputTokens: 10_000, maxSteps: 0, aggressiveness: 'conservative',
      compaction: { highWater: 0.75, lowWater: 0.25 },
    });
    assert.equal(d.compact, true, '8000 ≥ 0.75×10000 → 触发');
    assert.equal(d.triggerRatio, 0.75);
    assert.equal(d.targetTokens, 2_500);
    assert.equal(d.highWater, 0.75);
    assert.equal(d.lowWater, 0.25);
  });

  it('b. 未配 compaction → 沿用 aggressiveness 旧口径（兼容面不破）', () => {
    const d = shouldCompact(7_100, { maxInputTokens: 10_000, maxSteps: 0, aggressiveness: 'balanced' });
    assert.equal(d.compact, true, 'balanced 触发 0.7 → 7100 ≥ 7000');
    assert.equal(d.triggerRatio, 0.7);
    assert.equal(d.targetTokens, 5_599, '旧目标 = 阈值 × 0.8（浮点 0.7×0.8=0.5599… 向下取整）');
    assert.ok(Math.abs(d.lowWater - 0.56) < 1e-9, 'lowWater = 旧口径（浮点近似 0.56）');
    assert.equal(d.highWater, 0.7);
  });
});

describe('0.6.0 模型反馈驱动水位（feedback）', () => {
  const limits = {
    maxInputTokens: 10_000, maxSteps: 0, aggressiveness: 'balanced' as const,
    compaction: { mode: 'feedback' as const, highWater: 0.95, lowWater: 0.25 },
  };

  it('F1. 显式 feedback 高水位 95%，无 usage 时按该值触发', () => {
    const empty = createCompactionFeedback();
    assert.equal(shouldCompactByFeedback(empty, 7_500, limits).compact, false);
    assert.equal(shouldCompactByFeedback(empty, 9_400, limits).compact, false);
    const d = shouldCompactByFeedback(empty, 9_600, limits);
    assert.equal(d.compact, true);
    assert.equal(d.basedOn, 'estimate');
    assert.equal(d.highWater, 0.95);
  });

  it('F2. usage 反馈学习高水位：实测 60% → 高水位 70%；预计占用越线才压（校准参与判定）', () => {
    const s = observeCompactionUsage(createCompactionFeedback(), {
      promptTokens: 6_000, estimatedTokens: 5_000, maxInputTokens: 10_000, overflow: false,
      watermarks: limits.compaction,
    });
    assert.equal(s.samples, 1);
    assert.equal(s.lastRatio, 0.6);
    assert.equal(s.highWater, 0.7);
    assert.equal(feedbackCalibration(s), 1.2, '校准 = 实测 6000 / 估算 5000');
    // 预计占用 = 估算 × 1.2：5000 → 60%（< 70%）不压；6000 → 72%（≥ 70%）压。
    assert.equal(shouldCompactByFeedback(s, 5_000, limits).compact, false);
    assert.equal(shouldCompactByFeedback(s, 6_000, limits).compact, true);
    // 再收一个 71% 样本 → 高水位抬到 81%（71% + 10 个点余量）。
    const s2 = observeCompactionUsage(s, {
      promptTokens: 7_100, estimatedTokens: 7_000, maxInputTokens: 10_000, overflow: false,
      watermarks: limits.compaction,
    });
    assert.equal(s2.highWater, 0.81);
    assert.equal(shouldCompactByFeedback(s2, 8_100, limits).compact, true);
  });

  it('F3. 溢出（硬信号）→ overflowPending 立即压；压缩后清旗标并等低水位反馈', () => {
    const s = observeCompactionUsage(createCompactionFeedback(), {
      promptTokens: 9_800, estimatedTokens: 9_000, maxInputTokens: 10_000, overflow: true,
      watermarks: limits.compaction,
    });
    assert.equal(s.overflowPending, true);
    assert.equal(s.highWater, 0.93, '高水位回退到溢出点之下（0.98 - 0.05）');
    const d = shouldCompactByFeedback(s, 100, limits);
    assert.equal(d.compact, true);
    assert.equal(d.basedOn, 'overflow');
    const after = markCompactionPerformed(s);
    assert.equal(after.overflowPending, false);
    assert.equal(after.awaitingPostCompaction, true);
    // 压缩后首个 usage 尚未回来：lastRatio 是压缩前陈旧值，不得据此再压。
    assert.equal(shouldCompactByFeedback(after, 2_000, limits).compact, false, '压缩后不因陈旧实测连续 rebase');
    const learned = observeCompactionUsage(after, {
      promptTokens: 3_000, estimatedTokens: 2_800, maxInputTokens: 10_000, overflow: false,
      watermarks: limits.compaction,
    });
    assert.equal(learned.awaitingPostCompaction, false);
    assert.equal(learned.lowWater, 0.3, '低水位 = 压缩后实际占用率（模型反馈）');
    // 生效低水位受配置上限（0.25）封顶：学习值 0.3 不越过用户配置下限语义。
    assert.equal(feedbackEffectiveWatermarks(learned, limits.compaction).lowWater, 0.25);
  });

  it('F5. E2E 供应商报告溢出 → 下一次装配立即压缩，台账 basedOn=overflow', async () => {
    const bigFile = (name: string): string => Array.from({ length: 200 }, (_, i) => `filler ${i + 1} of ${name} padding padding padding`).join('\n');
    const h = makeHarness({
      task: '溢出反馈演练：读两个大文件后供应商报告上下文溢出。',
      files: { 'a.txt': bigFile('a'), 'b.txt': bigFile('b'), 'c.txt': bigFile('c') },
      config: {
        maxInputTokens: 8_000, keepRecent: 1, maxSummaryChars: 4_000,
        surfaceCompaction: true, effectElision: false, stateDigest: false,
        noteLog: { enabled: false }, observeBudgetTokens: 0,
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>');
        if (call === 2) {
          return [
            usage(7_900),
            { type: 'finish', reason: { kind: 'error', message: 'maximum context length exceeded', code: 'context_length_exceeded' } } as Chunk,
          ];
        }
        if (call === 3) return say('<tf-read path="c.txt" id="r3"/>');
        return say('<tf-final id="f9" summary="溢出反馈演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const faults = ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'context-overflow-feedback');
      assert.ok(faults.length >= 1, `溢出反馈入账：${JSON.stringify(faults)}`);
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache')
        .filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined);
      assert.ok(compactions.length >= 1, '溢出后确实发生压缩（不是只在下一任务）');
      assert.ok(compactions.some((d) => d['basedOn'] === 'overflow'), '台账 basedOn=overflow（硬信号）');
      assert.ok(compactions.every((d) => Number(d['lowWater']) < Number(d['highWater'])), '水位关系成立');
    } finally { h.cleanup(); }
  });

  it('F4. 校准系数 = 实测 / 估算（0.5–2 夹逼）；迟滞比率版', () => {
    const s = observeCompactionUsage(createCompactionFeedback(), {
      promptTokens: 5_000, estimatedTokens: 4_000, maxInputTokens: 10_000, overflow: false,
      watermarks: limits.compaction,
    });
    assert.equal(feedbackCalibration(s), 1.25);
    assert.equal(compactionArmedRatio(0.2, { mode: 'feedback', highWater: 0.7, lowWater: 0.25 }), true);
    assert.equal(compactionArmedRatio(0.5, { mode: 'feedback', highWater: 0.7, lowWater: 0.25 }), false);
    assert.equal(compactionArmedRatio(0.7, { mode: 'feedback', highWater: 0.7, lowWater: 0.25 }), true);
  });
});

describe('调整② compactionArmed 迟滞（两个重新武装口）', () => {
  const wm = { highWater: 0.75, lowWater: 0.25 };
  it('a. ≤ 低水位（达成目标）→ 武装', () => {
    assert.equal(compactionArmed(2_400, 10_000, wm), true);
  });
  it('b. 迟滞带内（低 ~ 高之间）→ 解除武装', () => {
    assert.equal(compactionArmed(5_000, 10_000, wm), false);
    assert.equal(compactionArmed(7_000, 10_000, wm), false);
  });
  it('c. ≥ 高水位（攒够一段新内容）→ 重新武装（部分成功的压缩不会永久卡死）', () => {
    assert.equal(compactionArmed(7_500, 10_000, wm), true);
    assert.equal(compactionArmed(9_000, 10_000, wm), true);
  });
  it('d. maxInputTokens=0 → 恒武装（无上限仅观测）', () => {
    assert.equal(compactionArmed(9_999, 0, wm), true);
  });
});

describe('调整①/② E2E：默认水位压缩入账 + 单次无进展不停摆', () => {
  it('a. 默认 compaction（feedback）→ 台账带 mode/basedOn/学习水位，且至少一次真实缩小', async () => {
    const h = makeHarness({
      task: '默认水位压缩演练：连续读三个大文件后收尾。',
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') },
      config: {
        maxInputTokens: 7_500, keepRecent: 3, maxSummaryChars: 4_000,
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
      },
      script: (call) => {
        if (call === 0) return say('<tf-read id="r1" path="f-a.txt"/>');
        if (call === 1) return say('<tf-read id="r2" path="f-b.txt"/>');
        if (call === 2) return say('<tf-read id="r3" path="f-c.txt"/>');
        return say('<tf-final id="f9" summary="压缩计数演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined);
      assert.ok(compactions.length >= 1, '前置：确实发生压缩');
      assert.ok(compactions.every((d) => d['mode'] === 'feedback'), '台账如实带 mode=feedback');
      assert.ok(compactions.every((d) => typeof d['basedOn'] === 'string'), '台账如实带判定依据（overflow/feedback/estimate）');
      assert.ok(
        compactions.every((d) => Number(d['lowWater']) > 0 && Number(d['lowWater']) < Number(d['highWater'])),
        '台账水位满足 0 < low < high（学习值或安全网）',
      );
      assert.ok(
        compactions.some((d) => Number(d['estimatedAfter']) < Number(d['estimatedBefore'])),
        '至少一次压缩后估算真实下降（压缩后缓存命中不降的汇报证据）',
      );
    } finally { h.cleanup(); }
  });

  it('b. 单次 ratio≈1 的边际 rebase 不停摆 → 后续压缩继续发生（S2-2a 场景回归）', async () => {
    const FILES = { 'f-a.txt': bigFile('a') };
    const prose = `说明段落 ${'padding '.repeat(450)}`;
    const h = makeHarness({
      task: '边际 rebase 演练：读一次大文件后连续产正文，收尾。',
      files: FILES,
      config: {
        // 固定协议占用，避免生产提示词的长度变化移动小窗口的压缩边界。
        protocolText: 'pad '.repeat(1580),
        maxInputTokens: 7_500, compactAggressiveness: 'balanced',
        compaction: { highWater: 0.7, lowWater: 0.56 },
        keepRecent: 3, maxSummaryChars: 4_000,
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
        noteLog: { enabled: false },
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="f-a.txt" id="r1"/>');
        if (call < 7) return say(prose + '<tf-peek handle="obs:read:r1@v1" id="p' + call + '" from_line="1" to_line="1"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined);
      // 观测到的确定性序列：首次压缩 ratio≈1.02（边际无进展），第二次压缩照常发生且真实缩小。
      // 断言钉的是"单次无进展不停摆"语义本身：无进展后必须有后续压缩、且后续压缩买到真实缩小。
      assert.ok(compactions.length >= 2, `无进展后仍有后续压缩（实际 ${compactions.length} 次）`);
      const first = compactions[0]!;
      assert.ok(Number(first['estimatedAfter']) >= Number(first['estimatedBefore']), '前置：首次压缩确属无进展（ratio ≥ 1，正是旧实现会永久停摆的情形）');
      assert.ok(
        compactions.some((d) => Number(d['estimatedAfter']) < Number(d['estimatedBefore'])),
        '后续压缩买到真实缩小（不停摆的证明）',
      );
    } finally { h.cleanup(); }
  });
});

describe('调整③ 无进展护栏两条台账路径', () => {
  // 注意：maxInputTokens 受任务预算下限保护（须 ≥ 3×前缀估算，0.6.2 第五轮前缀 ≈2.5k →
  // 下限 ≈7.5k），场景用 7500；highWater 降到 0.70 保持原触发点 5250。
  it('a. 可压缩块为 0 → compaction-skipped 记录 + compaction-no-progress 台账（reason=no-droppable-blocks，不 rebase）', async () => {
    const h = makeHarness({
      task: '无进展护栏演练：两个大观测推高估算，但 keepRecent 覆盖全部块。',
      files: { 'a.txt': bigFile('a'), 'b.txt': bigFile('b') },
      config: {
        maxInputTokens: 7_500, keepRecent: 50, maxSummaryChars: 4_000,
        // 本用例考 fixed 口径的护栏；feedback 水位会让触发点随反馈漂移，显式钉死。
        compaction: { mode: 'fixed', highWater: 0.70, lowWater: 0.25 },
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const faults = ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'compaction-no-progress');
      assert.ok(faults.some((d) => d['reason'] === 'no-droppable-blocks'), `无进展台账在：${JSON.stringify(faults)}`);
      assert.equal(faults.length, 1, '本任务只落一条（不每请求刷）');
      assert.equal(ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined).length, 0, '没有 rebase 发生');
    } finally { h.cleanup(); }
  });

  it('b. 投影不变小 → 不 rebase（compaction-skipped + reason=projection-not-smaller）', async () => {
    const h = makeHarness({
      task: '投影护栏演练：三个大观测触顶，但保留块 + 摘要行不比现状小。',
      files: { 'a.txt': bigFile('a'), 'b.txt': bigFile('b'), 'c.txt': bigFile('c') },
      config: {
        // 固定协议占用，避免生产提示词的长度变化移动小窗口的压缩边界。
        protocolText: 'pad '.repeat(1650),
        maxInputTokens: 7_500, keepRecent: 1, maxSummaryChars: 16_000,
        compaction: { mode: 'fixed', highWater: 0.59, lowWater: 0.25 },
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
      },
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-read path="b.txt" id="r2"/>');
        if (call === 2) return say('<tf-read path="c.txt" id="r3"/>');
        return say('<tf-final id="f9" summary="done"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const skipped = ledgerOf(h, 'plugin:tf-agent/fault').filter((d) => d['fault'] === 'compaction-no-progress' && d['reason'] === 'projection-not-smaller');
      assert.ok(skipped.length >= 1, '投影不变小 → 台账可复核（不静默 rebase）');
      assert.ok(skipped.every((d) => Number(d['projected']) >= Number(d['estimated'])), 'projected ≥ estimated 如实入账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// ④ L1 笔记 auto（默认）
// ---------------------------------------------------------------------------

describe('调整④ L1 笔记 auto：短任务零税 / 首次压缩后自动开', () => {
  it('a. 短任务（从未压缩）→ 协议无 notes 段、零捕获、零台账（默认与显式 auto 一致）', async () => {
    for (const noteLog of [undefined, 'auto' as const]) {
      const h = makeHarness({
        task: '短任务零税演练。',
        files: { 'a.txt': 'A\n' },
        ...(noteLog === undefined ? {} : { config: { noteLog } as Partial<StreamDriverConfig> }),
        script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
      });
      try {
        await h.driver.runTurn();
        assert.ok(!allSystems(h).includes('## 顺带笔记'), `${noteLog ?? '默认'}：协议无 notes 段`);
        assert.equal(ledgerOf(h, 'plugin:tf-agent/note').length, 0, `${noteLog ?? '默认'}：零笔记台账`);
      } finally { h.cleanup(); }
    }
  });

  it('b. 首次压缩边界后 → 协议段出现（下一请求起）+ 后续笔记照常捕获', async () => {
    const h = makeHarness({
      task: 'L1 auto 演练：连续读大文件，压缩后记一条笔记，收尾。',
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') },
      config: {
        maxInputTokens: 7_500, keepRecent: 3, maxSummaryChars: 4_000,
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
      },
      script: (call) => {
        if (call === 0) return say('<tf-read id="r1" path="f-a.txt"/>');
        if (call === 1) return say('<tf-read id="r2" path="f-b.txt"/>');
        if (call === 2) return say('<tf-read id="r3" path="f-c.txt"/>');
        if (call === 3) return say('读完了。\n[note: 关键事实：三个文件各 200 行]');
        return say('<tf-final id="f9" summary="L1 auto 演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined);
      assert.ok(compactions.length >= 1, '前置：确实发生压缩');
      assert.ok(allSystems(h).includes('## 顺带笔记'), '首次压缩边界后协议段自动开');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/note').some((d) => typeof d['text'] === 'string' && String(d['text']).includes('关键事实')), '压缩后笔记照常捕获');
      const autoOn = ledgerOf(h, 'plugin:tf-agent/note').filter((d) => d['event'] === 'auto-section-on');
      assert.ok(autoOn.length === 1, `auto 开启只落一次台账（实际 ${autoOn.length}）`);
      assert.equal(Number(autoOn[0]?.['compactionCount']), 1, '开启时刻 = 首次压缩边界');
    } finally { h.cleanup(); }
  });

  it('c. 显式 true = 首次请求即开（既有语义）；显式 false = 全程关', async () => {
    const on = makeHarness({
      task: '显式开启演练。',
      files: { 'a.txt': 'A\n' },
      config: { noteLog: true },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    const off = makeHarness({
      task: '显式关闭演练。',
      files: { 'a.txt': 'A\n' },
      config: { noteLog: false },
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await on.driver.runTurn();
      await off.driver.runTurn();
      assert.ok(on.systemPrompts[0]!.includes('## 顺带笔记'), 'true → 首次请求即有段');
      assert.ok(!allSystems(off).includes('## 顺带笔记'), 'false → 全程无段');
    } finally { on.cleanup(); off.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// ⑤ 形态 B 分支体 ≤500 字符
// ---------------------------------------------------------------------------

describe('调整⑤ 形态 B 分支体 ≤500 字符', () => {
  // 前缀 `<tf-write path="ok.md" id="w1">`（31 字符）+ 后缀 `</tf-write>`（11 字符）；
  // filler 按目标分支体长度动态反推，不依赖手数字符。
  const BRANCH_OVERHEAD = '<tf-write path="ok.md" id="w1">'.length + '</tf-write>'.length;
  const branchOf = (targetChars: number): string =>
    `<tf-write path="ok.md" id="w1">${'y'.repeat(targetChars - BRANCH_OVERHEAD)}</tf-write>`;

  it('a. 分支体恰 500 字符 → 照常执行（命中 expect → 写真实发生）', async () => {
    const h = makeHarness({
      task: '分支体边界演练（=500）。',
      config: { branchPrewrite: { enabled: true } },
      script: (call) => (call === 0
        ? say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed">${branchOf(500)}</tf-on></tf-bash>`)
        : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.executedWrites.includes('ok.md'), '≤500 → 分支写真实执行');
      assert.ok(h.ledger.some((r) => r.type === 'plugin:tf-agent/command' && (r.data as Record<string, unknown>)['kind'] === 'tf-on-run'), 'tf-on-run 台账');
    } finally { h.cleanup(); }
  });

  it('b. 分支体 501 字符 → 结构化拒绝 branch-body-too-large：零执行、错误可见、台账如实', async () => {
    const h = makeHarness({
      task: '分支体超限演练（=501）。',
      config: { branchPrewrite: { enabled: true } },
      script: (call) => (call === 0
        ? say(`<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed">${branchOf(501)}</tf-on></tf-bash>`)
        : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.executedWrites.length, 0, '超限 → 零执行（不部分执行）');
      assert.ok(allPrompts(h).includes('branch-body-too-large'), '结构化拒绝进上下文（模型可见）');
      assert.ok(allPrompts(h).includes('501'), '拒绝信息带实际字符数');
      const refused = ledgerOf(h, 'plugin:tf-agent/command').filter((d) => d['kind'] === 'tf-on-refused');
      assert.ok(refused.length >= 1, '拒绝落台账');
      assert.equal(refused[0]?.['reason'], 'body-too-large');
      assert.equal(Number(refused[0]?.['chars']), 501);
      assert.equal(Number(refused[0]?.['max']), 500);
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// ⑥ expect_sha ≥2KB 门控
// ---------------------------------------------------------------------------

describe('调整⑥ expect_sha ≥2KB 门控', () => {
  it('a. <2048 字节 → 属性被忽略：全文照给 + expect-sha-skipped-too-small 台账、无回执行', async () => {
    const body = 'A'.repeat(2_047);
    const h = makeHarness({
      task: '小文件门控演练。',
      files: { 'small.txt': body },
      config: { contentIdentity: { enabled: true } },
      script: (call) => (call === 0
        ? say(`<tf-read path="small.txt" id="r1" expect_sha="${sha16(body)}"/>`)
        : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(allPrompts(h).includes('AAAA'), '小文件 → 全文照给（门控忽略属性）');
      assert.ok(!allPrompts(h).includes('[tf-stream:receipt] unchanged'), '无一行回执');
      const skipped = ledgerOf(h, 'plugin:tf-agent/command').filter((d) => d['kind'] === 'expect-sha-skipped-too-small');
      assert.equal(skipped.length, 1, '门控台账恰一条');
      assert.equal(Number(skipped[0]?.['bytes']), 2_047);
      assert.equal(Number(skipped[0]?.['minBytes']), 2_048);
    } finally { h.cleanup(); }
  });

  it('b. 恰 2048 字节（边界）→ 门控放行：匹配 → 一行回执零正文', async () => {
    const body = 'A'.repeat(2_048);
    const h = makeHarness({
      task: '门控边界演练。',
      files: { 'edge.txt': body },
      config: { contentIdentity: { enabled: true } },
      script: (call) => (call === 0
        ? say(`<tf-read path="edge.txt" id="r1" expect_sha="${sha16(body)}"/>`)
        : say('<tf-final id="f9" summary="done"/>')),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('[tf-stream:receipt] unchanged sha='), '边界值（≥2048）→ 匹配回执');
      assert.ok(!req2.includes('AAAA'), '零正文');
      assert.ok(ledgerOf(h, 'plugin:tf-agent/command').some((d) => d['kind'] === 'unchanged-sha'), 'unchanged-sha 台账');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// ⑦ 协议段三条新要点
// ---------------------------------------------------------------------------

describe('调整⑦ 协议段新增三条要点（≤3 裸命令 / 分支体 ≤500 / expect_sha ≥2KB）', () => {
  it('full 与 lean 都带三条要点（措辞分档）；minimal 不追加（关键语义不减原则）', () => {
    const full = composeProtocolText();
    const lean = composeProtocolText({ level: 'lean' });
    for(const text of [full,lean]) { assert.ok(text.includes('tf-batch')); assert.doesNotMatch(text,/同批声明更短|≤3 个操作/); }
    for (const t of [full, lean]) {
      assert.ok(t.includes('分支体 ≤500 字符'), '形态 B 分支体限长要点在');
      assert.ok(t.includes('仅对 ≥2KB 内容有效'), 'expect_sha 大小门控要点在');
    }
    const minimal = composeProtocolText({ level: 'minimal' });
    assert.ok(!minimal.includes('≤3 个操作'), 'minimal 不含 flow 追加要点');
  });
});

describe('百万窗口的压缩触发', () => {
  const limits = { maxInputTokens: 1_000_000, maxSteps: 0, aggressiveness: 'balanced' as const };
  const sample = (state: ReturnType<typeof createCompactionFeedback>, size: number, measured = true) =>
    observeCompactionUsage(state, {
      promptTokens: measured ? size : null, estimatedTokens: size, maxInputTokens: 1_000_000, overflow: false,
    });

  it('固定与动态默认在 450k 触发，目标 200k，显式关闭仍有效', () => {
    const fixed = { ...limits, compaction: normalizeCompactionWatermarks({ mode: 'fixed' }).options };
    const state = createCompactionFeedback();
    for (const decision of [
      (n: number) => shouldCompactByFeedback(state, n, limits),
      (n: number) => shouldCompact(n, fixed),
    ]) {
      assert.equal(decision(449_999).compact, false);
      assert.equal(decision(450_000).compact, true);
      assert.equal(decision(450_000).targetTokens, 200_000);
    }
    assert.equal(shouldCompactByFeedback(state, 999_999, { ...limits, maxInputTokens: 0 }).compact, false);
  });

  it('连续 8 次大请求才提前触发，有无 usage 均有效，压缩后重新计数', () => {
    for (const measured of [true, false]) {
      let state = createCompactionFeedback();
      for (let i = 0; i < 7; i++) state = sample(state, 360_000, measured);
      assert.equal(shouldCompactByFeedback(state, 449_999, limits).compact, false);
      state = sample(state, 360_000, measured);
      assert.equal(state.samples, measured ? 8 : 0);
      assert.equal(shouldCompactByFeedback(state, 359_999, limits).compact, false);
      const d = shouldCompactByFeedback(state, 360_000, limits);
      assert.equal(d.compact, true);
      assert.equal(d.targetTokens, 180_000);
      const reset = markCompactionPerformed(state);
      assert.equal(reset.sustainedRequests, 0);
      assert.equal(shouldCompactByFeedback(reset, 449_999, limits).compact, false);
    }
  });

  it('中途回落、窗口变更与溢出分别重置连续计数，实测校准仍参与下一请求判定', () => {
    let state = createCompactionFeedback();
    for (let i = 0; i < 7; i++) state = sample(state, 405_000);
    assert.equal(sample(state, 359_999).sustainedRequests, 0);
    const changed = observeCompactionUsage(state, {
      promptTokens: 210_000, estimatedTokens: 175_000, maxInputTokens: 500_000, overflow: false,
    });
    assert.equal(changed.sustainedRequests, 1);
    assert.equal(shouldCompactByFeedback(changed, 210_000, { ...limits, maxInputTokens: 500_000 }).compact, true);
    const overflow = observeCompactionUsage(state, {
      promptTokens: null, estimatedTokens: 425_000, maxInputTokens: 1_000_000, overflow: true,
    });
    assert.equal(overflow.sustainedRequests, 0);
    assert.equal(shouldCompactByFeedback(overflow, 120_000, limits).basedOn, 'overflow');
  });

  it('自定义动态阈值按比例提前，固定模式不受连续请求影响', () => {
    for (const mode of ['fixed', 'feedback'] as const) {
      const compaction = { mode, highWater: 0.35, lowWater: 0.12 };
      let state = createCompactionFeedback();
      for (let i = 0; i < 10; i++) {
        state = observeCompactionUsage(state, {
          promptTokens: 285_000, estimatedTokens: 285_000, maxInputTokens: 1_000_000, overflow: false,
          watermarks: compaction,
        });
      }
      assert.equal(feedbackEffectiveWatermarks(state, compaction).highWater, mode === 'fixed' ? 0.35 : 0.28);
      assert.equal(shouldCompact(285_000, { ...limits, compaction }).compact, false);
    }
    assert.equal(normalizeCompactionWatermarks({ highWater: 0.15 }).options.highWater, 0.15);
    assert.equal(normalizeCompactionWatermarks({ lowWater: 0.55 }).options.lowWater, 0.55);
  });
});
