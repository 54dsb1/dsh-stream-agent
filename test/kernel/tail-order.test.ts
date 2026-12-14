// test/kernel/tail-order.test.ts —— 0.5.4（P7d）：缓存感知装配的纯函数半边
//
// 覆盖（plan §3-P7d）：
//   1. 层判定是纯内容函数：同一 content 永远同一层号（会话内装配顺序恒定的前提）；
//   2. 三层「稳定 → 易变」：观测/回执（0）→ 取回/结果/计划（1）→ 错误/交互（2）；
//   3. 稳定排序：同层内保持注入相对顺序（不改变块语义、不重排同层）；
//   4. 块对象原样透传（不复制、不改写 content）；
//   5. 对照组纪律：旧行为（v0.4.0 二分 = durable 前置、组内保序）在"层 1 注入序在层 0 之前"
//      的输入上**不会**重排——P7d 的层内排序断言在该副本上必须失败（对照见最后一组）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  orderTailBlocksForCache,
  tailBlockTier,
  durableTierPrefixes,
  TAIL_TIER_OBSERVATION,
  TAIL_TIER_RESULT,
  TAIL_TIER_VOLATILE,
} from '../../src/kernel/tail-order.ts';

const block = (content: string): { role: 'user'; content: string } => ({ role: 'user', content });
const contents = (blocks: readonly { content: string }[]): string[] => blocks.map((b) => b.content);

describe('tailBlockTier：层判定（纯内容函数）', () => {
  it('层 0 = 批次观测 / 合并块 / 自写回验回执', () => {
    assert.equal(tailBlockTier('[tf-stream:observation handle=obs:read:r1@v1 key=k]\n正文'), TAIL_TIER_OBSERVATION);
    assert.equal(tailBlockTier('[tf-stream:observation batch=b1 ops=3 ok=2]\n---'), TAIL_TIER_OBSERVATION, 'tf-batch 批量块（P6）');
    assert.equal(tailBlockTier('[tf-stream:observation handle=obs:read:r2@v1 key=k]\n[unchanged]'), TAIL_TIER_OBSERVATION);
    assert.equal(tailBlockTier('[tf-stream:receipt handle=obs:read:w1@v1 path=a.ts lines=3 sha256=abc receipt=1]'), TAIL_TIER_OBSERVATION);
  });

  it('层 1 = 取回与结果面（peek / tool-result / replay / plan）', () => {
    assert.equal(tailBlockTier('[tf-stream:peek handle=obs:read:r1@v1 lines=1-2]\n正文'), TAIL_TIER_RESULT);
    assert.equal(tailBlockTier('[tf-stream:tool-result callId=c1 tool=web_search] ok'), TAIL_TIER_RESULT);
    assert.equal(tailBlockTier('[tf-stream:replay id=r1 name=tf-read handle=obs:read:r1@v1]'), TAIL_TIER_RESULT);
    assert.equal(tailBlockTier('[tf-stream:plan rev=2] + [a1] 项'), TAIL_TIER_RESULT);
  });

  it('层 2 = 错误 / 交互块（最易变；未知块头一律最易变）', () => {
    assert.equal(tailBlockTier('[tf-stream:error id=r1 cmd=tf-read] 失败原因'), TAIL_TIER_VOLATILE);
    assert.equal(tailBlockTier('[tf-stream:nudge] 请输出 tf-final'), TAIL_TIER_VOLATILE);
    assert.equal(tailBlockTier('[tf-stream:closeout attempt=1] 进入收束阶段。'), TAIL_TIER_VOLATILE);
    assert.equal(tailBlockTier('[tf-stream:degraded] 预算已进入 final-only 档'), TAIL_TIER_VOLATILE);
    assert.equal(tailBlockTier('状态摘要：3 ok / 1 failed'), TAIL_TIER_VOLATILE, 'digest 行（无块头）');
    assert.equal(tailBlockTier('[tf-stream:changes id=ch1]\n（变更回执目录）'), TAIL_TIER_VOLATILE, 'changes/diff 结果块不是 durable 前缀（现状口径）');
    assert.equal(tailBlockTier(''), TAIL_TIER_VOLATILE);
  });

  it('确定性：同一 content 重复判定恒同层（会话内规则恒定的前提）', () => {
    const c = '[tf-stream:observation handle=h key=k]\n正文';
    const first = tailBlockTier(c);
    for (let i = 0; i < 10; i++) assert.equal(tailBlockTier(c), first);
  });
});

describe('orderTailBlocksForCache：稳定 → 易变排序', () => {
  it('三层排序：观测 → 取回/结果 → 错误/交互', () => {
    const out = orderTailBlocksForCache([
      block('[tf-stream:error id=x cmd=tf-read] 失败'),
      block('[tf-stream:observation handle=o1 key=k]\nA'),
      block('[tf-stream:peek handle=o2 lines=1-2]\nB'),
      block('[tf-stream:observation handle=o3 key=k]\nC'),
      block('[tf-stream:nudge] nudge'),
    ]);
    assert.deepEqual(contents(out), [
      '[tf-stream:observation handle=o1 key=k]\nA',
      '[tf-stream:observation handle=o3 key=k]\nC',
      '[tf-stream:peek handle=o2 lines=1-2]\nB',
      '[tf-stream:error id=x cmd=tf-read] 失败',
      '[tf-stream:nudge] nudge',
    ]);
  });

  it('稳定排序：同层保持注入相对顺序（不得重排同层块）', () => {
    const out = orderTailBlocksForCache([
      block('[tf-stream:observation handle=o1 key=k]\n第一条'),
      block('[tf-stream:observation handle=o2 key=k]\n第二条'),
      block('[tf-stream:error id=x cmd=tf-read] e1'),
      block('[tf-stream:error id=y cmd=tf-bash] e2'),
    ]);
    assert.deepEqual(contents(out), [
      '[tf-stream:observation handle=o1 key=k]\n第一条',
      '[tf-stream:observation handle=o2 key=k]\n第二条',
      '[tf-stream:error id=x cmd=tf-read] e1',
      '[tf-stream:error id=y cmd=tf-bash] e2',
    ]);
  });

  it('durable 前置性：任何输入下全部层 0/1 都在全部层 2 之前（转正不破前缀的前提）', () => {
    const mixed = [
      block('[tf-stream:error id=x] e'),
      block('[tf-stream:plan rev=1] p'),
      block('[tf-stream:nudge] n'),
      block('[tf-stream:receipt handle=h receipt=1] r'),
      block('[tf-stream:observation handle=o key=k]\no'),
      block('digest'),
      block('[tf-stream:peek handle=o lines=1]\npk'),
      block('[tf-stream:tool-result callId=c tool=t] tr'),
      block('[tf-stream:replay id=r name=tf-read] rp'),
    ];
    const tiers = contents(orderTailBlocksForCache(mixed)).map(tailBlockTier);
    assert.deepEqual(tiers, [...tiers].sort((a, b) => a - b), '层号单调不降');
    const firstVolatile = tiers.indexOf(TAIL_TIER_VOLATILE);
    assert.ok(tiers.slice(0, firstVolatile).every((t) => t < TAIL_TIER_VOLATILE), 'durable 全部在 transient 之前');
  });

  it('空数组与单块：恒等（不产生块）', () => {
    assert.deepEqual(contents(orderTailBlocksForCache([])), []);
    const single = [block('[tf-stream:error id=x] e')];
    assert.deepEqual(contents(orderTailBlocksForCache(single)), ['[tf-stream:error id=x] e']);
  });

  it('块对象原样透传：同一引用、content 逐字节不变', () => {
    const b1 = block('[tf-stream:observation handle=o key=k]\n正文');
    const b2 = block('[tf-stream:error id=x] e');
    const out = orderTailBlocksForCache([b2, b1]);
    assert.ok(out.includes(b1) && out.includes(b2), '对象引用不变');
    assert.equal(out.find((b) => b === b1)!.content, '[tf-stream:observation handle=o key=k]\n正文');
  });
});

describe('durableTierPrefixes：与 loop.ts DURABLE_TAIL_PREFIXES 的漂移闸输入', () => {
  it('压缩观测与原观测都属于可转正的事实块', () => {
    assert.deepEqual([...durableTierPrefixes()].sort(), [
      '[masked tool-result',
      '[retired tool-result',
      '[tf-stream:history ',
      '[tf-stream:observation',
      '[tf-stream:peek',
      '[tf-stream:plan',
      '[tf-stream:receipt',
      '[tf-stream:replay',
      '[tf-stream:tool-result',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 对照组纪律：关键新断言（层内排序）在"还原旧行为"的副本上必须失败。
// 旧行为 = v0.4.0 二分（durable 前置、组内保持注入相对顺序）——对"层 1 先注入、
// 层 0 后注入"的输入不重排。P7d 开启时的排序断言在该副本上为假（最后一组证明）。
// ---------------------------------------------------------------------------

/** 旧行为副本：v0.4.0 二分的精确复刻（loop.ts 回退分支同式）。 */
function legacyTwoWayPartition(blocks: readonly { content: string }[]): { content: string }[] {
  const isDurable = (b: { content: string }): boolean => durableTierPrefixes().some((p) => b.content.startsWith(p));
  return [...blocks.filter(isDurable), ...blocks.filter((b) => !isDurable(b))];
}

describe('对照组：层内排序断言在旧行为副本上必须失败', () => {
  it('层 1 先注入、层 0 后注入：旧二分不重排（新断言"层 0 在层 1 前"在此副本为假）', () => {
    const peek = block('[tf-stream:peek handle=o lines=1-2]\nB');
    const batch = block('[tf-stream:observation batch=b1 ops=1 ok=1]\n---');
    const legacy = legacyTwoWayPartition([peek, batch]);
    assert.deepEqual(contents(legacy), [peek.content, batch.content], '旧二分：注入相对顺序保持（层 1 在前）');
    // P7d 开启时的关键断言（层 0 先于层 1）在该副本上必须为假：
    const onOrder = contents(orderTailBlocksForCache([peek, batch]));
    assert.notDeepEqual(onOrder, contents(legacy), '开与关必须产生不同序列（若相同则 P7d 未生效）');
    assert.equal(onOrder[0] === batch.content, true, '开启：层 0（批量观测）先于层 1（peek）');
  });
});
