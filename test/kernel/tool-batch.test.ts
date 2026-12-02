// test/kernel/tool-batch.test.ts —— 0.5.4（P6）：tf-batch 纯函数半边（解析 / 投影 / glob / 归一）
//
// 内核纪律的镜像测试：parseBatchBody / projectOutput / globToRegExp /
// normalizeToolBatchOptions 零 IO、零副作用；每条断言在"还原旧行为"的副本上可证伪
// （非法输入返回结构化 error，而不是静默默认值——对照组见各 "反例" 用例）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCHABLE_TOOLS,
  nonBatchableReason,
  normalizeToolBatchOptions,
  parseBatchBody,
  projectOutput,
} from '../../src/kernel/tool-batch.ts';
import { globToRegExp } from '../../src/kernel/tool-batch.ts';

// ------------------------------------------------------ parseBatchBody

test('parseBatchBody：合法 body 解析出 ops 与默认 head', () => {
  const parsed = parseBatchBody('{"ops":[{"tool":"tf-read","path":"a.ts","select":"ERROR"},{"tool":"tf-grep","pattern":"TODO","path":"src"}],"head":40}');
  assert.ok(parsed.ok);
  if (parsed.ok) {
    assert.equal(parsed.ops.length, 2);
    assert.equal(parsed.head, 40);
    assert.equal(parsed.ops[0]!.attrs['path'], 'a.ts');
    assert.equal(parsed.ops[0]!.select, 'ERROR');
  }
});

test('parseBatchBody：缺省 head 回默认 40；非法 head 不拒整条', () => {
  const parsed = parseBatchBody('{"ops":[{"tool":"tf-read","path":"a.ts"}],"head":"x"}');
  assert.ok(parsed.ok);
  if (parsed.ok) assert.equal(parsed.head, 40);
});

test('parseBatchBody：反例（空 body / 非 JSON / 非对象 / 缺 ops / 空 ops）各返回结构化 error', () => {
  for (const [body, reason] of [
    ['', 'body 为空'],
    ['{ops:', '不是合法 JSON'],
    ['[1,2]', '必须是 JSON 对象'],
    ['{"head":40}', '缺少 ops'],
    ['{"ops":[]}', '不能为空数组'],
    ['{"ops":[1]}', '必须是对象'],
  ] as const) {
    const parsed = parseBatchBody(body);
    assert.ok(!parsed.ok, `${body} 必须解析失败`);
    if (!parsed.ok) assert.ok(parsed.error.includes(reason), `${body} → ${parsed.error}`);
  }
});

test('parseBatchBody：tf-call op 的 name/args 归集；forEach 归集；未知键忽略', () => {
  const parsed = parseBatchBody('{"ops":[{"tool":"tf-call","name":"web_search","args":{"query":"x"},"junk":1},{"tool":"tf-read","forEach":{"glob":"src/**/*.ts"},"head":5}]}');
  assert.ok(parsed.ok);
  if (parsed.ok) {
    assert.equal(parsed.ops[0]!.callName, 'web_search');
    assert.deepEqual(parsed.ops[0]!.callArgs, { query: 'x' });
    assert.equal(parsed.ops[0]!.select, undefined);
    assert.deepEqual(parsed.ops[1]!.forEach, { glob: 'src/**/*.ts' });
    assert.equal(parsed.ops[1]!.head, 5);
  }
});

// ------------------------------------------------------ projectOutput

const SAMPLE = 'l1\nl2 hit\nl3\nl4 hit\nl5';

test('projectOutput：select 字面命中行过滤；re: 前缀正则', () => {
  const literal = projectOutput(SAMPLE, { select: 'hit' }, 40);
  assert.ok(!('error' in literal));
  if (!('error' in literal)) {
    assert.equal(literal.text, 'l2 hit\nl4 hit');
    assert.equal(literal.matched, 2);
  }
  const re = projectOutput(SAMPLE, { select: 're:^l[13]$' }, 40);
  assert.ok(!('error' in re));
  if (!('error' in re)) assert.equal(re.text, 'l1\nl3');
});

test('projectOutput：select 非法正则返回 error（不静默）', () => {
  const bad = projectOutput(SAMPLE, { select: 're:(' }, 40);
  assert.ok('error' in bad);
});

test('projectOutput：lines 行段（1 基闭区间）→ select → head 次序固定', () => {
  const ranged = projectOutput(SAMPLE, { lines: '2-4' }, 40);
  assert.ok(!('error' in ranged) && ranged.text === 'l2 hit\nl3\nl4 hit');
  const both = projectOutput(SAMPLE, { lines: '1-5', select: 'hit', head: 1 }, 40);
  assert.ok(!('error' in both) && both.text === 'l2 hit', 'head 截在 select 之后');
});

test('projectOutput：count 只回命中数（无 select 时 = 总行数）；head 截断在 count 之前不生效', () => {
  const counted = projectOutput(SAMPLE, { select: 'hit', count: true }, 40);
  assert.ok(!('error' in counted) && counted.text === '2');
  const total = projectOutput(SAMPLE, { count: true }, 40);
  assert.ok(!('error' in total) && total.text === '5');
});

test('projectOutput：head 默认 40；显式 head 覆盖', () => {
  const many = Array.from({ length: 60 }, (_, i) => `n${i}`).join('\n');
  const def = projectOutput(many, {}, 40);
  assert.ok(!('error' in def) && def.text.split('\n').length === 40);
  const two = projectOutput(many, { head: 2 }, 40);
  assert.ok(!('error' in two) && two.text === 'n0\nn1');
});

// ------------------------------------------------------ globToRegExp

test('globToRegExp：`**` 加 `/` 跨任意深度含 0 层；`*` 单段；`?` 单字符；元字符转义', () => {
  assert.ok(globToRegExp('src/**/*.ts').test('src/a.ts'), '0 层也命中');
  assert.ok(globToRegExp('src/**/*.ts').test('src/x/y/a.ts'));
  assert.ok(!globToRegExp('src/**/*.ts').test('other/a.ts'));
  assert.ok(globToRegExp('*.txt').test('a.txt'));
  assert.ok(!globToRegExp('*.txt').test('dir/a.txt'), '* 不跨段');
  assert.ok(globToRegExp('f?.txt').test('f1.txt') && !globToRegExp('f?.txt').test('f12.txt'));
  assert.ok(globToRegExp('a.b(c).txt').test('a.b(c).txt'), '元字符按字面量匹配');
});

// ------------------------------------------------------ normalizeToolBatchOptions / 白名单

test('normalizeToolBatchOptions：默认启用（true/16/64/40）；false 关闭；非法值回默认 + 告警', () => {
  const def = normalizeToolBatchOptions(undefined);
  assert.deepEqual(def.options, { enabled: true, maxOps: 16, maxItems: 64, defaultHead: 40 });
  assert.equal(def.warnings.length, 0);
  assert.equal(normalizeToolBatchOptions(false).options.enabled, false);
  const bad = normalizeToolBatchOptions({ maxOps: 'x', maxItems: -1 });
  assert.equal(bad.options.maxOps, 16);
  assert.equal(bad.options.maxItems, 64);
  assert.ok(bad.warnings.length >= 2, '非法值必须告警（不静默改语义）');
});

test('只读族白名单：写类与 barrier 类给明确理由', () => {
  assert.deepEqual([...BATCHABLE_TOOLS], ['tf-read', 'tf-grep', 'tf-glob', 'tf-call']);
  for (const tool of ['tf-write', 'tf-edit', 'tf-append', 'tf-revert', 'tf-bash', 'tf-code', 'tf-ask', 'tf-final', 'tf-plan', '']) {
    assert.ok(nonBatchableReason(tool).includes('non-readonly-tool'), `${tool} 必须被拒`);
  }
});
