import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { composeProtocolText } from '../src/kernel/protocol.ts';

const snapshots = {
  full: '0ffe9524298702a1c06d0bffcffccd21fea9f747a46b22eb37f85c55ca89ca9e',
  lean: '090d0ba1e093203f9fedc3cf93b67a0534a4b592355f1311fb0586b2f4c6c2d8',
  minimal: '963e60d7f52bc3cfcd6c6941ad57c8d9ed3b8639d9e21b1d4551f380a8208dd0',
};
for (const level of ['full', 'lean', 'minimal'] as const) {
  test(level + ' keeps the protocol stable and completion optional', () => {
    const text = composeProtocolText({level});
    assert.equal(createHash('sha256').update(text).digest('hex'), snapshots[level]);
    assert.match(text, /可选结束标记 <tf-final/);
    assert.match(text, /普通正文/);
    assert.match(text, /可选任务清单/);
    assert.doesNotMatch(text, /tf-yield|验收|交付|收束|收尾|未验证|必须写|批处理与边界/);
    assert.doesNotMatch(composeProtocolText({level, enablePlan:false}), /tf-plan/);
    const extra = composeProtocolText({level, sections:{flow:true, v11:true}});
    assert.match(extra, /tf-batch/);
    assert.doesNotMatch(extra, /run_output_contains|验收|接受条件|≤3 个操作|必须单独/);
  });
}
