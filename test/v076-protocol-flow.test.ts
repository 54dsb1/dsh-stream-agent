import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { composeProtocolText } from '../src/kernel/protocol.ts';

const snapshots = {
  full: 'f3d369abba4216e482adb1132a7191b32d208eae795a040c10faa1f954c2f315',
  lean: '5901f5381358aecf68ff113a172291565f8efec78f9ecc4ff6a4519f7cc3d4ec',
  minimal: 'fec4b464ce47fcc5b283a2b43b04e806d26971321fde111cfbe60e6e7962d3d4',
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
