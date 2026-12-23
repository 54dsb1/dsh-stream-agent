import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { composeProtocolText } from '../src/kernel/protocol.ts';

const snapshots = {
  full: '2a2c7da85e77580acd3f9cadd796ac8579a8cada1682e74a8883192679b9ceb8',
  lean: 'a60792429df2337f4fa85d4a8020c3b2612a3eb2b02124f5dfcac3155ccbe0ce',
  minimal: '49318010ae163b57e4e79d63595a55e32201f78951e5cd83a12fb1419a342501',
};
for (const level of ['full', 'lean', 'minimal'] as const) {
  test(level + ' keeps the protocol stable and completion optional', () => {
    const text = composeProtocolText({level});
    assert.equal(createHash('sha256').update(text).digest('hex'), snapshots[level]);
    assert.match(text, /可选结束标记 <tf-final/);
    assert.match(text, /正文回答/);
    assert.match(text, /可选任务清单/);
    assert.doesNotMatch(text, /tf-yield|验收|交付|收束|收尾|未验证|必须写|批处理与边界/);
    assert.doesNotMatch(composeProtocolText({level, enablePlan:false}), /tf-plan/);
    const extra = composeProtocolText({level, sections:{flow:true, v11:true}});
    assert.match(extra, /tf-batch/);
    assert.doesNotMatch(extra, /run_output_contains|验收|接受条件|≤3 个操作|必须单独/);
  });
}
