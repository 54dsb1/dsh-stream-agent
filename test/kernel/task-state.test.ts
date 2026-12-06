// test/kernel/task-state.test.ts —— 结构化任务状态块（0.6.2 第二轮归因）
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTaskState } from '../../src/kernel/task-state.ts';

test('空输入 → null（不制造空块）', () => {
  assert.equal(renderTaskState({}), null);
  assert.equal(renderTaskState({ constraints: [], accepts: [], files: [], changes: [], failures: [] }), null);
});

test('五类事实按固定顺序渲染，且确定性（同输入同字节）', () => {
  const input = {
    constraints: [{ text: '必须保留 I4 的日期格式' }, { text: '不要改 Sheet1 名称' }],
    accepts: [{ id: 'a1', text: 'output.xlsx 存在' }],
    files: [{ path: 'output.xlsx', version: '3', sha: 'abc123', handle: 'file:output.xlsx@v3' }],
    changes: [{ path: 'output.xlsx', op: 'write', diff: '+2B', receipt: 'chg1' }],
    failures: [{ cmdId: 'b2', tool: 'tf-bash', summary: 'ParserError: &&' }],
  };
  const a = renderTaskState(input)!;
  const b = renderTaskState(input)!;
  assert.equal(a, b, '确定性');
  const order = ['约束:', '待验收:', '文件:', '变更:', '失败:'];
  const positions = order.map((k) => a.indexOf(k));
  assert.ok(positions.every((p) => p >= 0), a);
  assert.deepEqual([...positions].sort((x, y) => x - y), positions, '固定顺序');
  assert.ok(a.startsWith('[tf-stream:task-state]'));
  assert.match(a, /handle=file:output\.xlsx@v3/);
  assert.match(a, /change=chg1/);
});

test('有界：条目数与总字符都受上限约束', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ text: `约束 ${i} ${'x'.repeat(300)}` }));
  const block = renderTaskState({ constraints: many, maxChars: 500 })!;
  assert.ok(block.length <= 500, `实际 ${block.length}`);
  assert.match(block, /状态块超过 500 字符/);
});
