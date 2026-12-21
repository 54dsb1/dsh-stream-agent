import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { composeProtocolText } from '../src/kernel/protocol.ts';

const snapshots = {
  full: '8aa9cb76b32cd82caaeb0c02e9efae37be7225adb3a952644a261fe16db6744d',
  lean: '292bd88c041bf1ab3fc96f87dfceff964381402a3cf5ce7b4424e08f5cfe853e',
  minimal: 'c2b084a7b2c509534dedb6891d938559c0cfcd8df47bb04cf53871bc8cf2031a',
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
