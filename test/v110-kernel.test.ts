// test/v110-kernel.test.ts —— v1.1.0（1.2 / 1.3 / 2.3 / 4.1）内核纯函数与状态机断言
import test from 'node:test';
import assert from 'node:assert/strict';
import { RevisionGuard, coversRange } from '../src/kernel/changes.ts';
import { ObservationLedger } from '../src/kernel/obs.ts';
import { parsePlanItems, planActiveDuplicates } from '../src/entry/loop.ts';
import { composeProtocolText } from '../src/kernel/protocol.ts';
import { readFileSync } from 'node:fs';

// ---- 1.3 单个 in_progress ----
test('B1. parsePlanItems：> [id] 活动项唯一，重复被忽略；planActiveDuplicates 告警', () => {
  const body = '说明\n- [a1] 第一项\n> [a1]\n- [a2] 第二项\n> [a2]';
  const items = parsePlanItems(body);
  assert.equal(items.length, 2);
  assert.equal(items.find((i) => i.id === 'a1')?.active, true);
  assert.equal(items.find((i) => i.id === 'a2')?.active, undefined);
  assert.equal(planActiveDuplicates(body), 1);
  assert.equal(planActiveDuplicates('- [a1] 无活动项'), 0);
});

// ---- 2.3 字符级 offset / query 取回 ----
test('C1. recallText：offset 字符级 + query 字面续搜 + continuation', () => {
  const obs = new ObservationLedger();
  obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'abcdefghij', callId: 'c1' });
  const handle = obs.directoryDelta(0).added[0]?.handle ?? '';
  assert.ok(handle !== '');
  const byOffset = obs.recallText(handle, { offset: 3, limit: 4 });
  assert.equal(byOffset?.text, 'defg');
  assert.equal(byOffset?.start, 3);
  assert.equal(byOffset?.continuation, 'next offset=7');
  // 上游 recall.py:63：命中回退 min(200, limit//4)=2 字符 → 'efghij'；续搜锚点 = 命中+len(query)=4+2=6。
  const byQuery = obs.recallText(handle, { query: 'gh', limit: 10 });
  assert.equal(byQuery?.text, 'efghij');
  assert.match(byQuery?.continuation ?? '', /next offset=8/); // 'gh' 命中于 index 6，6+len=8
  assert.equal(obs.recallText(handle, { query: 'zzz' }), null);
  assert.equal(obs.recallText(handle, { query: 'gh', offset: 100 }), null, 'offset 越界拒绝');
  assert.equal(obs.recallText('unknown', { offset: 0 }), null);
});

test('C2. recallText：负 offset/预算耗尽 fail-closed + peek 度量接线（审查修正回归）', () => {
  const obs = new ObservationLedger();
  obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'abcdefghij', callId: 'c1' });
  const handle = obs.directoryDelta(0).added[0]?.handle ?? '';
  assert.equal(obs.recallText(handle, { offset: -1 }), null);
  const exhausted = obs.recallText(handle, { offset: 0, limit: 0 });
  assert.equal(exhausted?.text, '');
  const before = obs.peekMetrics().peekRequests;
  obs.recallText(handle, { offset: 0, limit: 3 });
  assert.equal(obs.peekMetrics().peekRequests, before + 1);
});

// ---- 4.1 文件版本冲突守卫 ----
test('D1. coversRange 区间合并覆盖判定', () => {
  assert.equal(coversRange([{ start: 1, end: 10 }, { start: 20, end: 30 }], 5, 8), true);
  assert.equal(coversRange([{ start: 1, end: 10 }], 15, 20), false);
});

test('D2. RevisionGuard：未读拒绝 / 版本变化拒绝 / 全文读放行 / 范围外拒绝', () => {
  const guard = new RevisionGuard();
  const facts = { revision: (_p: string) => 'rev1' };
  assert.equal(guard.guardEdit('a.txt', facts, { exactEdit: true }).verdict, 'deny');
  guard.observeRead('a.txt', 'rev1'); // 全文读
  assert.equal(guard.guardEdit('a.txt', facts, { exactEdit: true, targetRange: { start: 5, end: 9 } }).verdict, 'allow');
  const changed = { revision: (_p: string) => 'rev2' };
  const conflict = guard.guardEdit('a.txt', changed, { exactEdit: true });
  assert.equal(conflict.verdict, 'deny');
  assert.equal(conflict.verdict === 'deny' ? conflict.reason : '', 'revision_conflict');

  const rangeGuard = new RevisionGuard();
  rangeGuard.observeRead('b.txt', 'rev1', { start: 1, end: 10 });
  const outOfRange = rangeGuard.guardEdit('b.txt', facts, { exactEdit: true, targetRange: { start: 20, end: 25 } });
  assert.equal(outOfRange.verdict, 'deny');
  assert.equal(outOfRange.verdict === 'deny' ? outOfRange.reason : '', 'read_required');
  rangeGuard.noteWrite('b.txt', 'rev2');
  // 审查修正回归：范围读写后仍是范围读，不得升级为全文读授权。
  const escalated = rangeGuard.guardEdit('b.txt', { revision: () => 'rev2' }, { exactEdit: true });
  assert.equal(escalated.verdict, 'deny'); // 无 targetRange 且非全文读 → read_required
  // 全文读保持：已有同版本全文读时，范围读不得降级授权。
  const keepFull = new RevisionGuard();
  keepFull.observeRead('c.txt', 'rev1');
  keepFull.observeRead('c.txt', 'rev1', { start: 1, end: 5 });
  assert.equal(keepFull.guardEdit('c.txt', facts, { exactEdit: true, targetRange: { start: 50, end: 60 } }).verdict, 'allow');
});

// ---- 模型可见协议段（再评估修正回归）----
test('E1. v11 段默认不进协议（金样逐字节不变），显式开启后四项新语法可见', () => {
  const golden = readFileSync(new URL('./golden/v040-protocol.txt', import.meta.url), 'utf8');
  assert.equal(composeProtocolText(), golden, '缺省组装必须与金样逐字节一致（缓存零回归）');
  const enabled = composeProtocolText({ sections: { v11: true } });
  assert.match(enabled, /offset="N" query="字面串"/, '字符级取回可见');
  assert.doesNotMatch(enabled, /exists\(path|sha256\(path/);
  assert.match(enabled, /> \[id\]/, '活动项可见');
  assert.match(enabled, /revision_conflict[\s\S]*read_required/, '版本守卫可见');
  assert.equal(enabled.length > golden.length, true);
});

test('活动项只描述当前清单状态', () => {
  assert.deepEqual(parsePlanItems('- [a] example :: run(echo test)\n> [a]'), [{id:'a',text:'example :: run(echo test)',active:true}]);
});
