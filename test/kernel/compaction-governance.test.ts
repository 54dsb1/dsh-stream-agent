// test/kernel/compaction-governance.test.ts —— v0.6.6 上下文治理纯函数回归
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CompactionLedger,
  RereadTracker,
  advanceCheckpoint,
  auditRequirementRetention,
  chooseCutStrategy,
  compactionNetBenefitGate,
  composeGovernanceSnapshot,
  decodeCompactionCheckpoint,
  detectCompactionOwner,
  encodeCompactionCheckpoint,
  inferModelWindow,
  mergeCheckpointWithLedger,
  paginate,
  parseObservationHead,
  parseSemanticCheckpoint,
  pinnedRequirementsBlock,
  planObservationMasking,
  planTokenFloor,
  renderTwoLayerSummary,
  resolveEffectiveWindow,
  stripReasoning,
  summarizableText,
  summarizeContextWater,
  type CompactionCheckpointRecord,
  type SemanticCheckpoint,
} from '../../src/kernel/compaction-governance.ts';

const obs = (handle: string, body: string): string =>
  `[tf-stream:observation handle=${handle} key=tf-bash:cmd bytes=${body.length}]\n${body}\n（细节用 tf-peek handle="${handle}" 取回）`;

test('summarizeContextWater：mean/P95/floor/last，空序列安全', () => {
  const s = summarizeContextWater([1000, 2000, 3000, 4000, 5000], [2000, 2500]);
  assert.equal(s.samples, 5);
  assert.equal(s.mean, 3000);
  assert.equal(s.p95, 5000);
  assert.equal(s.floor, 2000);
  assert.equal(s.last, 5000);
  assert.deepEqual(summarizeContextWater([]), { samples: 0, mean: 0, p95: 0, floor: 0, last: 0 });
  // 非法样本被忽略
  assert.equal(summarizeContextWater([100, Number.NaN, -5]).samples, 1);
});

test('planTokenFloor：预算 = clamp(0.5×low×max, 8k, 32k)，条数上限生效', () => {
  const plan = planTokenFloor({
    messageTokens: [500, 500, 500, 500, 500, 500],
    keepRecentMessages: 3,
    lowWater: 0.25,
    maxInputTokens: 128_000,
  });
  assert.equal(plan.budgetTokens, 16_000); // 0.5×0.25×128k
  assert.equal(plan.floorMessages, 3); // keepRecent 限制
  assert.equal(plan.floorTokens, 1500);

  const small = planTokenFloor({ messageTokens: [10_000, 10_000, 10_000], keepRecentMessages: 30, lowWater: 0.1, maxInputTokens: 20_000 });
  assert.equal(small.budgetTokens, 8_192); // 0.5×0.1×20k=1000 → 抬到 8k
  assert.equal(small.clampedByMin, true);
  // 最新一条即使超预算也保留（否则地板为 0）
  assert.equal(small.floorMessages >= 1, true);

  const capped = planTokenFloor({ messageTokens: [1000, 1000], keepRecentMessages: 30, lowWater: 0.5, maxInputTokens: 400_000 });
  assert.equal(capped.budgetTokens, 32_768); // 上限 32k
});

test('planObservationMasking：旧大观测掩码/退役，保留首尾行与句柄', () => {
  const body = Array.from({ length: 400 }, (_, i) => `line-${i}-${'x'.repeat(60)}`).join('\n');
  const recent = obs('obs:read:new@v1', body);
  const oldLarge = obs('obs:read:old@v1', body);
  const small = obs('obs:read:small@v1', 'tiny');
  const plan = planObservationMasking([
    { content: small, blocksAgo: 10 },
    { content: oldLarge, blocksAgo: 9, referenced: true },
    { content: recent, blocksAgo: 0 },
  ]);
  assert.equal(plan.rewrites[0], null); // 小块不动
  assert.equal(plan.rewrites[2], null); // 最新块不动
  const replaced = plan.rewrites[1]!;
  assert.ok(replaced.startsWith('[retired tool-result'));
  assert.match(replaced, /handle=obs:read:old@v1/);
  assert.match(replaced, /line-0-/);
  assert.match(replaced, /line-399-/);
  assert.ok(replaced.length < oldLarge.length);
  assert.equal(plan.retiredBlocks, 1);
  assert.ok(plan.savedChars > 0);

  // 幂等：已退役块不再改写
  const again = planObservationMasking([{ content: replaced, blocksAgo: 20 }]);
  assert.equal(again.rewrites[0], null);

  // 未被引用且未过 N 块 → 只按掩码处理（还是改写，但标记 masked）
  const masked = planObservationMasking([{ content: obs('obs:read:mid@v1', body), blocksAgo: 2 }]);
  assert.match(masked.rewrites[0]!, /^\[masked tool-result/);
});

test('parseObservationHead：解析 handle/key/bytes', () => {
  const parsed = parseObservationHead(obs('obs:read:x@v2', 'abc'));
  assert.equal(parsed?.handle, 'obs:read:x@v2');
  assert.equal(parsed?.key, 'tf-bash:cmd');
  assert.equal(parsed?.bytes, 3);
  assert.equal(parseObservationHead('plain text'), null);
});

test('auditRequirementRetention：文本/id 命中，缺失原样 Pin', () => {
  const reqs = [
    { id: 'a1', kind: 'accept' as const, text: '输出必须包含 ULID' },
    { id: 'c2', kind: 'constraint' as const, text: '不得修改生产配置' },
    { id: 'p3', kind: 'plan' as const, text: '补齐单元测试' },
  ];
  const audit = auditRequirementRetention('[tf-stream:summary]\n- c2 不得修改生产配置\n- 交付 p3', reqs);
  assert.deepEqual(audit.present.sort(), ['c2', 'p3']);
  assert.deepEqual(audit.missing.map((m) => m.id), ['a1']);
  const pin = pinnedRequirementsBlock(audit.missing)!;
  assert.match(pin, /\[tf-stream:pinned\]/);
  assert.match(pin, /输出必须包含 ULID/);
  assert.equal(pinnedRequirementsBlock([]), null);
});

test('resolveEffectiveWindow：模型窗口收敛配置并告警，回退与未知模型', () => {
  assert.equal(inferModelWindow('deepseek-v4.1-flash'), 1_000_000);
  assert.equal(inferModelWindow('claude-sonnet-4'), 200_000);
  assert.equal(inferModelWindow('unknown-model'), 0);

  const clamped = resolveEffectiveWindow({ model: 'deepseek-v4', configuredMaxInput: 1_200_000, highWater: 0.9 });
  assert.equal(clamped.window, 1_000_000);
  assert.equal(clamped.maxInput, 1_000_000);
  assert.equal(clamped.highWaterTokens, Math.floor(1_000_000 * 0.9));
  assert.match(clamped.warning!, /高于模型窗口/);

  const fallback = resolveEffectiveWindow({ model: 'mystery', configuredMaxInput: 50_000, highWater: 0.8, fallbackWindow: 64_000 });
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.maxInput, 50_000);

  const unlimited = resolveEffectiveWindow({ configuredMaxInput: 0, highWater: 0.8 });
  assert.equal(unlimited.source, 'unlimited');
  assert.equal(unlimited.maxInput, 0);
});

test('chooseCutStrategy：剩余步数决定头删与尾退，负收益跳过', () => {
  const head = { strategy: 'head-drop' as const, savedTokens: 10_000, rewriteTokens: 9_000 };
  const tail = { strategy: 'tail-retire' as const, savedTokens: 4_000, rewriteTokens: 200 };
  const near = chooseCutStrategy([head, tail], { remainingSteps: 1 });
  assert.equal(near.strategy, 'tail-retire'); // 1×10k−2k < 1×4k−200
  const far = chooseCutStrategy([head, tail], { remainingSteps: 20 });
  assert.equal(far.strategy, 'head-drop');
  assert.equal(far.reason, 'chosen', '20×10k−2k > 20×4k−200');
  const none = chooseCutStrategy([{ strategy: 'head-drop', savedTokens: 100, rewriteTokens: 1_000 }], { remainingSteps: 1 });
  assert.equal(none.strategy, null);
  assert.equal(none.reason, 'no-positive');
});

test('compactionNetBenefitGate：仍高于高水位/收益过小都跳过', () => {
  assert.equal(compactionNetBenefitGate({ estimated: 100_000, projectedAfter: 40_000, highWaterTokens: 90_000 }).compact, true);
  const above = compactionNetBenefitGate({ estimated: 100_000, projectedAfter: 95_000, highWaterTokens: 90_000 });
  assert.equal(above.compact, false);
  assert.equal(above.reason, 'projected-above-high');
  assert.equal(compactionNetBenefitGate({ estimated: 100_000, projectedAfter: 99_999, highWaterTokens: 120_000 }).reason, 'gain-too-small');
});

test('RereadTracker / CompactionLedger：重读率与决策账', () => {
  const tracker = new RereadTracker();
  assert.equal(tracker.record('tf-read|a.ts|1-10'), false);
  assert.equal(tracker.record('tf-read|a.ts|1-10'), true);
  assert.equal(tracker.record('tf-read|b.ts|1-10'), false);
  assert.deepEqual(tracker.snapshot(), { total: 3, repeats: 1, rate: 0.3333 });
  tracker.reset();
  assert.equal(tracker.snapshot().total, 0);

  const ledger = new CompactionLedger();
  ledger.record({ strategy: 'head-drop', estimatedBefore: 100_000, estimatedAfter: 40_000, savedTokens: 60_000, rewriteTokens: 5_000, summaryTokens: 2_000, floorTokens: 20_000, cacheHitDelta: 0.1, at: '2026-12-13T00:00:00Z' });
  ledger.record({ strategy: 'stage1-mask', estimatedBefore: 50_000, estimatedAfter: 30_000, savedTokens: 20_000, rewriteTokens: 1_000, summaryTokens: 0, floorTokens: 18_000, cacheHitDelta: null, at: '2026-12-13T00:01:00Z' });
  const s = ledger.summary();
  assert.equal(s.events, 2);
  assert.equal(s.savedTokens, 80_000);
  assert.equal(s.rewriteTokens, 6_000);
  assert.equal(s.netTokens, 74_000);
  assert.equal(s.lastFloorTokens, 18_000);
  assert.equal(s.lastCacheHitDelta, 0.1);
  assert.deepEqual(s.byStrategy, { 'head-drop': 1, 'stage1-mask': 1 });
});

test('stripReasoning：默认剔除思考段，工具/答案保留', () => {
  const text = '答案 <reasoning>秘密推理</reasoning> 正文 [thinking]另一个[/thinking] 命令 ls -la';
  assert.equal(stripReasoning(text), '答案  正文  命令 ls -la');
  assert.equal(summarizableText({ content: text, reasoning: '不该出现' }), '答案  正文  命令 ls -la');
  assert.equal(summarizableText({ content: text }, { includeReasoning: true }), text);
});

test('parseSemanticCheckpoint：严格 schema，坏 JSON/缺字段/超长都拒绝', () => {
  const good = parseSemanticCheckpoint('```json\n{"facts":["f1"],"decisions":[],"invariants":["i1"],"failed_attempts":[],"open_items":["a1"]}\n```');
  assert.ok(good.checkpoint !== null);
  assert.deepEqual(good.checkpoint!.facts, ['f1']);

  assert.equal(parseSemanticCheckpoint('{bad').checkpoint, null);
  assert.equal(parseSemanticCheckpoint('{"facts":[]}').checkpoint, null);
  assert.match(parseSemanticCheckpoint('{"facts":[1],"decisions":[],"invariants":[],"failed_attempts":[],"open_items":[]}').error!, /非字符串/);
  const huge = 'x'.repeat(600);
  assert.match(parseSemanticCheckpoint(JSON.stringify({ facts: [huge], decisions: [], invariants: [], failed_attempts: [], open_items: [] })).error!, /超过/);
});

test('mergeCheckpointWithLedger：补台账 open 项，幻觉/冲突回落', () => {
  const cp: SemanticCheckpoint = { facts: ['仓库是 TypeScript'], decisions: [], invariants: ['不改生产配置'], failed_attempts: [], open_items: [] };
  const merged = mergeCheckpointWithLedger(cp, { facts: ['TypeScript'], openPlanIds: ['a1', 'a2'] });
  assert.equal(merged.accepted, true);
  assert.ok(merged.checkpoint.open_items.some((x) => x.includes('a1')));

  const hallucinated = mergeCheckpointWithLedger(cp, { facts: ['Python'], openPlanIds: [] });
  assert.equal(hallucinated.accepted, false);
  assert.match(hallucinated.conflict!, /无交集/);

  const claimed = mergeCheckpointWithLedger(
    { ...cp, decisions: ['a1 完成'] },
    { facts: ['TypeScript'], openPlanIds: ['a1'] },
  );
  assert.equal(claimed.accepted, false);
  assert.match(claimed.conflict!, /仍 open/);
});

test('renderTwoLayerSummary：语义层在前、日志层在后、上限生效', () => {
  const text = renderTwoLayerSummary({
    semantic: { facts: ['f1'], decisions: ['d1'], invariants: ['i1'], failed_attempts: [], open_items: ['a1'] },
    activityLines: ['- tool tf-read foo.ts ok 120B', '- user 继续'],
    maxSummaryChars: 4_000,
  });
  assert.match(text, /\[tf-stream:semantic\]/);
  assert.match(text, /\[tf-stream:activity\]/);
  assert.ok(text.indexOf('[tf-stream:semantic]') < text.indexOf('[tf-stream:activity]'));
  const capped = renderTwoLayerSummary({ activityLines: ['x'.repeat(500)], maxSummaryChars: 100 });
  assert.ok(capped.length <= 100);
});

test('断点续压：encode/decode/advance/paginate', () => {
  const record: CompactionCheckpointRecord = {
    version: 1, turn: 7, processed: 10, total: 40, offset: 1_000, summaryHash: 'abc', archivePath: 'archive.jsonl', updatedAt: '2026-12-13T00:00:00Z',
  };
  const text = encodeCompactionCheckpoint(record);
  assert.deepEqual(decodeCompactionCheckpoint(text).record, record);
  assert.equal(decodeCompactionCheckpoint('nope').record, null);
  assert.equal(decodeCompactionCheckpoint('{"version":2}').record, null);

  const next = advanceCheckpoint(record, { processed: 20, offset: 2_500, summaryHash: 'def', updatedAt: '2026-12-13T00:05:00Z' });
  assert.equal(next.processed, 20);
  assert.equal(next.offset, 2_500);
  // 不得倒退
  const back = advanceCheckpoint(next, { processed: 5, offset: 10, summaryHash: 'x', updatedAt: 't' });
  assert.equal(back.processed, 20);
  assert.equal(back.offset, 2_500);

  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 1), [3, 4]);
  assert.deepEqual(paginate([1, 2, 3], 2, 9), []);
});

test('detectCompactionOwner：外部接管即拒绝（不双压）', () => {
  assert.equal(detectCompactionOwner({}).refuse, false);
  assert.equal(detectCompactionOwner({ hostBasic: true }).owner, 'host');
  assert.equal(detectCompactionOwner({ hostBasic: true }).refuse, true);
  assert.equal(detectCompactionOwner({ weave: true }).refuse, true);
  const other = detectCompactionOwner({ other: 'LiveCompact' });
  assert.equal(other.owner, 'other');
  assert.match(other.detail, /LiveCompact/);
});

test('composeGovernanceSnapshot：窗口/地板/水位一次取数', () => {
  const snap = composeGovernanceSnapshot({
    samples: [50_000, 80_000, 60_000],
    floorSamples: [50_000],
    model: 'deepseek-v4',
    configuredMaxInput: 1_200_000,
    highWater: 0.9,
    lowWater: 0.25,
    keepRecentMessages: 30,
    messageTokens: [1_000, 1_000, 1_000],
  });
  assert.equal(snap.window.maxInput, 1_000_000);
  assert.equal(snap.window.highWaterTokens, Math.floor(1_000_000 * 0.9));
  assert.equal(snap.floor.budgetTokens, 32_768);
  assert.equal(snap.water.floor, 50_000);
});
