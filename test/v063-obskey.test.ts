// test/v063-obskey.test.ts —— v0.6.3 成本轮：观测句柄 key 绑定命令目标
//
// 真机来源（long-lb2，smoke5）：同一 "Samuelson" 检索被重复发 10 次，模型自述
// "I can't confirm which result corresponds to which pattern"——旧 observationKey
// 只认 path/cmd/handle，tf-grep 全部退化成 key="tf-grep"，历史里无法把结果与
// pattern 对应。修复后 key 必须带 pattern/query。

import test from 'node:test';
import assert from 'node:assert/strict';
import { observationKey } from '../src/entry/loop.ts';
import type { TfCommand, TfCommandName } from '../src/kernel/parser.ts';

function cmd(name: TfCommandName, attrs: Record<string, string>): TfCommand {
  return { name, id: 'x', attrs, depends_on: [], seq: 1 };
}

test('tf-grep：key 绑定 pattern（不再是统一的 tf-grep）', () => {
  assert.equal(observationKey(cmd('tf-grep', { pattern: 'Samuelson' })), 'Samuelson');
  assert.equal(observationKey(cmd('tf-grep', { pattern: 'internal valid' })), 'internal valid');
  assert.notEqual(
    observationKey(cmd('tf-grep', { pattern: 'Samuelson' })),
    observationKey(cmd('tf-grep', { pattern: 'internal valid' })),
  );
});

test('tf-glob / tf-peek / tf-read / tf-bash：既有 key 口径不变', () => {
  assert.equal(observationKey(cmd('tf-glob', { pattern: '**/*.ts' })), '**/*.ts');
  assert.equal(observationKey(cmd('tf-read', { path: 'a.txt' })), 'a.txt');
  assert.equal(observationKey(cmd('tf-peek', { handle: 'obs:read:r1@v2' })), 'obs:read:r1@v2');
  assert.equal(observationKey(cmd('tf-bash', { cmd: 'python t.py' })), 'python t.py');
});

test('query 属性同样进入 key（tf-grep query= 形态）', () => {
  assert.equal(observationKey(cmd('tf-grep', { query: 'needle' })), 'needle');
});
