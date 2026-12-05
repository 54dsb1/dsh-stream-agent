// test/kernel/v088-h2-pure.test.ts —— 0.5.4-P8 批次二（impl-h2）纯函数半边
//
// 覆盖：
//   H2-⑤ tool-batch where / aggregate（文法、静态验证、投影次序 lines→where→select→head→aggregate）；
//   H2-⑥ content-identity（配置归一 / sha 归一 / 回执与 verify 行 / 内容状态块）；
//   H2-⑦ tool-index（阈值判定 / revealed 子集保序 / 索引行纯内容函数）；
//   H2-⑩ parser tf-on（嵌套段提取 / tf-code 剥离 / 兄弟段 'on' 事件 / 非法形态现状语义）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TfStreamParser } from '../../src/kernel/parser.ts';
import type { ParserEvent } from '../../src/kernel/parser.ts';
import {
  applyAggregate,
  normalizeProjectionOptions,
  parseWhereExpr,
  projectOutput,
  projectionSpecFromAttrs,
} from '../../src/kernel/tool-batch.ts';
import {
  CONTENT_IDENTITY_DEFAULTS,
  normalizeContentIdentityOptions,
  normalizeSha16,
  renderContentStateBlock,
  renderReceiptUnchangedLine,
  renderVerifyLine,
} from '../../src/kernel/content-identity.ts';
import {
  TOOL_INDEX_DEFAULTS,
  normalizeToolIndexOptions,
  planToolIndex,
  renderToolIndexLine,
} from '../../src/kernel/tool-index.ts';

// ---------------------------------------------------------------- H2-⑤ where 表达式

describe('H2-⑤ where 表达式（静态验证，无循环无赋值无任意代码）', () => {
  it('W1. 三种原子与 && / || 组合全部可解析并正确求值', () => {
    const w = parseWhereExpr('line.contains("ERROR") && line.startsWith("[E") || line.matches(re:^WARN\\d)');
    assert.ok(w.ok);
    assert.equal(w.test('[E1] ERROR boom'), true);
    assert.equal(w.test('WARN2 late'), true);
    assert.equal(w.test('info all good'), false);
    const and = parseWhereExpr("line.contains(a) and line.contains(b)");
    assert.ok(and.ok);
    assert.equal(and.test('abc'), true);
    assert.equal(and.test('ad'), false, '只含 a 不含 b → and 为假');
  });

  it('W2. 非法形态一律结构化拒绝（括号组合 / 赋值 / 分号 / 未知函数 / 空表达式）', () => {
    for (const bad of [
      '',
      'x = 1',
      'line.contains("a"); line.contains("b")',
      '(line.contains("a")) && line.contains("b")',
      'line.replace("a","b") == "b"',
      'while (true) {}',
      'line.contains(',
      '&& line.contains("a")',
      'line.contains("a") &&',
      'line.contains("a") && && line.contains("b")',
      'line.matches("no-prefix")',
      'line.contains("")',
    ]) {
      const w = parseWhereExpr(bad);
      assert.equal(w.ok, false, `非法表达式必须拒绝: ${bad}`);
    }
  });

  it('W3. 非法 re: 正则 = 结构化错误（不静默放行）', () => {
    // S3-9：扫描器现在按括号深度跳过 `re:` 原子内部的括号，所以"括号不配对"会先报
    // 结构性错误；正则语法错误用括号平衡但源非法的形态覆盖。
    const w = parseWhereExpr('line.matches(re:[unclosed)');
    assert.equal(w.ok, false);
    assert.ok((w as { error: string }).error.includes('bad-where-regex'));
    const unbalanced = parseWhereExpr('line.matches(re:([unclosed)');
    assert.equal(unbalanced.ok, false, '括号不配对同样是结构化错误（不静默放行）');
  });
});

describe('H2-⑤ aggregate 聚合输出与投影次序', () => {
  const TEXT = 'alpha 1\nbeta 2\nalpha 3\ngamma 4\nalpha 5';

  it('G1. aggregate=count（别名）/ join / csv / json 全形态', () => {
    assert.equal(applyAggregate(['a', 'b'], 'count').text, '2');
    assert.equal(applyAggregate(['a', 'b'], 'join:|').text, 'a|b');
    assert.equal(applyAggregate(['a', 'b'], 'join:').text, 'ab');
    assert.equal(applyAggregate(['a"b', 'c'], 'csv').text, '"a""b"\n"c"');
    assert.equal(applyAggregate(['a', 'b'], 'json').text, '["a","b"]');
    const bad = applyAggregate(['a'], 'nope');
    assert.ok('error' in bad, '非法 aggregate 结构化拒绝');
  });

  it('G2. 投影次序固定 lines → where → select → head → aggregate（P7c 后扩展）', () => {
    // where 先收窄（只留含 alpha 的行），select 再过滤（含数字 3/5），head 截 1，aggregate 聚合
    const r = projectOutput(TEXT, { where: 'line.contains(alpha)', select: 'alpha 5', head: 1, aggregate: 'json' }, 40);
    assert.ok(!('error' in r));
    assert.equal(r.text, '["alpha 5"]');
    assert.equal(r.matched, 1);
    // count 属性优先于 aggregate（count=true 直接返回计数）
    const c = projectOutput(TEXT, { where: 'line.contains(alpha)', count: true }, 40);
    assert.ok(!('error' in c));
    assert.equal(c.text, '3');
  });

  it('G3. 属性面：where 非法 → 结构化 error（不静默）；aggregate 合法进规格', () => {
    const bad = projectionSpecFromAttrs({ where: 'x = 1' }, true);
    assert.ok(bad.error !== null && bad.error.includes('bad-where-expr'));
    const ok = projectionSpecFromAttrs({ where: 'line.contains(E)', aggregate: 'csv' }, true);
    assert.equal(ok.error, null);
    assert.equal(ok.spec?.where, 'line.contains(E)');
    assert.equal(ok.spec?.aggregate, 'csv');
    // 开关关 = 属性忽略（含 where/aggregate——逐字节现状回退点）
    const off = projectionSpecFromAttrs({ where: 'line.contains(E)', aggregate: 'csv' }, false);
    assert.equal(off.spec, null);
    assert.equal(off.error, null);
    assert.equal(normalizeProjectionOptions(undefined).options.enabled, true);
  });

  it('G4. tf-batch op 的 where 解析期验证：非法表达式整条拒绝', async () => {
    const { parseBatchBody } = await import('../../src/kernel/tool-batch.ts');
    const bad = parseBatchBody('{"ops":[{"tool":"tf-read","path":"a.ts","where":"for(;;){}"}]}');
    assert.equal(bad.ok, false);
    assert.ok(bad.ok === false && bad.error.includes('bad-where-expr'));
    const ok = parseBatchBody('{"ops":[{"tool":"tf-read","path":"a.ts","where":"line.contains(E)","aggregate":"count"}]}');
    assert.ok(ok.ok);
  });
});

// ---------------------------------------------------------------- H2-⑥ 内容寻址

describe('H2-⑥ 内容寻址纯函数', () => {
  it('C1. 配置归一：0.6.0 默认关（成本审计）；false/true 直接生效；非法形态回默认并告警', () => {
    assert.deepEqual(normalizeContentIdentityOptions(undefined).options, CONTENT_IDENTITY_DEFAULTS);
    assert.equal(CONTENT_IDENTITY_DEFAULTS.enabled, false, '0.6.0：哈希预测默认关（见 docs/cost-benefit-hash-prediction.md）');
    assert.equal(normalizeContentIdentityOptions(false).options.enabled, false);
    assert.equal(normalizeContentIdentityOptions(true).options.enabled, true);
    const bad = normalizeContentIdentityOptions({ enabled: 'yes' });
    assert.equal(bad.options.enabled, false);
    assert.ok(bad.warnings.length > 0);
  });

  it('C2. sha16 归一：16-hex（大小写归一）；非法 = null', () => {
    assert.equal(normalizeSha16('A1B2C3D4E5F60718'), 'a1b2c3d4e5f60718');
    assert.equal(normalizeSha16('abc'), null);
    assert.equal(normalizeSha16('zzzzzzzzzzzzzzzz'), null);
    assert.equal(normalizeSha16('a1b2c3d4e5f6071'), null);
  });

  it('C3. 回执与 verify 行：一行、零正文；tf-verify 两态', () => {
    const receipt = renderReceiptUnchangedLine('a1b2c3d4e5f60718');
    assert.ok(receipt.startsWith('[tf-stream:receipt] unchanged sha=a1b2c3d4e5f60718'));
    assert.ok(!receipt.includes('\n'), '回执一行');
    const match = renderVerifyLine('src/app.ts', 'a1b2c3d4e5f60718', true);
    const miss = renderVerifyLine('src/app.ts', 'a1b2c3d4e5f60718', false);
    assert.ok(match.includes('match sha=') && !match.includes('mismatch'));
    assert.ok(miss.includes('mismatch sha='));
    assert.ok(!match.includes('\n') && !miss.includes('\n'));
  });

  it('C4. 内容状态块：每路径一行、上限 64 行；空条目 = null（不产生块）', () => {
    assert.equal(renderContentStateBlock([]), null);
    const many = Array.from({ length: 70 }, (_, i) => ({ path: `f${i}.ts`, sha: '0123456789abcdef', handle: `obs:read:c${i}@v1` }));
    const block = renderContentStateBlock(many);
    assert.ok(block !== null);
    const lines = block.split('\n').filter((l) => l.startsWith('path='));
    assert.equal(lines.length, 64, '上限 64 行（最近优先截断）');
    assert.ok(lines[0]!.includes('path=f0.ts'), '最近优先');
    const one = renderContentStateBlock([{ path: 'src/app.ts', sha: 'a1b2c3d4e5f60718', handle: 'obs:read:r1@v1' }]);
    assert.ok(one !== null && one.includes('[tf-stream:content-state]'));
    assert.ok(one!.includes('path=src/app.ts sha=a1b2c3d4e5f60718 handle=obs:read:r1@v1'));
  });
});

// ---------------------------------------------------------------- H2-⑦ 工具定义按需展开

describe('H2-⑦ 工具定义按需展开（planToolIndex）', () => {
  const makeSchemas = (n: number): Array<{ name: string; description: string; parameters: object }> =>
    Array.from({ length: n }, (_, i) => ({ name: `tool_${i}`, description: `工具 ${i} 的说明文字 padding padding padding`, parameters: { a: { type: 'string' } } }));

  it('T1. 默认关 = full（零代码路径）', () => {
    assert.equal(planToolIndex(makeSchemas(30), [], { ...TOOL_INDEX_DEFAULTS, enabled: false }).mode, 'full');
    assert.equal(planToolIndex([], [], { ...TOOL_INDEX_DEFAULTS, enabled: true }).mode, 'full');
  });

  it('T2. 低于阈值（字符与条数都未超）= full', () => {
    const plan = planToolIndex(makeSchemas(5), [], { enabled: true, maxChars: 10000, maxDefs: 15 });
    assert.equal(plan.mode, 'full');
  });

  it('T3. 超阈值 → deferred 子集 = 未声明工具；revealed 完整 schema 保序进入请求', () => {
    const schemas = makeSchemas(20);
    const plan = planToolIndex(schemas, ['tool_3', 'tool_17'], { enabled: true, maxChars: 10, maxDefs: 15 });
    assert.equal(plan.mode, 'index');
    if (plan.mode !== 'index') return;
    assert.deepEqual(plan.schemas.map((s) => s.name), ['tool_3', 'tool_17'], '只进已声明工具，原始顺序保持（prompt cache 安全）');
    assert.equal(plan.deferredNames.length, 18);
    assert.ok(plan.indexLine.includes('tf-call') && plan.indexLine.includes('tool_0'));
  });

  it('T4. 全部被声明使用 → full；索引行是纯内容函数', () => {
    const schemas = makeSchemas(20);
    const all = schemas.map((s) => s.name);
    assert.equal(planToolIndex(schemas, all, { enabled: true, maxChars: 10, maxDefs: 15 }).mode, 'full');
    const a = renderToolIndexLine(['x', 'y']);
    const b = renderToolIndexLine(['x', 'y']);
    assert.equal(a, b);
  });

  it('T5. 配置归一：默认 disabled；非法值回默认并告警', () => {
    const d = normalizeToolIndexOptions(undefined);
    assert.equal(d.options.enabled, false);
    assert.deepEqual(d.warnings, []);
    const on = normalizeToolIndexOptions({ enabled: true, maxChars: 500, maxDefs: 3 });
    assert.deepEqual(on.options, { enabled: true, maxChars: 500, maxDefs: 3 });
    const bad = normalizeToolIndexOptions({ enabled: 'yes', maxChars: -1 });
    assert.equal(bad.options.enabled, false);
    assert.ok(bad.warnings.length > 0);
  });
});

// ---------------------------------------------------------------- H2-⑩ parser tf-on

function eventsOf(text: string): ParserEvent[] {
  const p = new TfStreamParser();
  return [...p.feed(text), ...p.end()];
}

describe('H2-⑩ parser tf-on 分支段', () => {
  it('P1. 嵌套形态：tf-bash 配对体内嵌 tf-on → cmd.on 提取，正文语义干净', () => {
    const events = eventsOf('<tf-bash cmd="npm test" id="b1"><tf-on expect="re:All tests passed"><tf-write path="CHANGELOG.md" id="w1">内容</tf-write></tf-on></tf-bash>');
    const cmds = events.filter((e): e is Extract<ParserEvent, { type: 'command' }> => e.type === 'command');
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0]!.command.name, 'tf-bash');
    assert.ok(cmds[0]!.command.on !== undefined);
    assert.equal(cmds[0]!.command.on!.expect, 're:All tests passed');
    assert.ok(cmds[0]!.command.on!.body.includes('tf-write path="CHANGELOG.md"'));
    // 无 unexpected-body malformed（分支段不算普通正文）
    assert.equal(events.some((e) => e.type === 'malformed'), false, 'tf-on 段不产生 malformed');
  });

  it('P2. tf-code 程序体内嵌 tf-on → on 提取且 body 剥离分支段', () => {
    const events = eventsOf('<tf-code id="c1">console.log(1)\n<tf-on expect="OK"><tf-write path="x.txt" id="w1">hi</tf-write></tf-on>\nconsole.log(2)</tf-code>');
    const cmd = events.find((e): e is Extract<ParserEvent, { type: 'command' }> => e.type === 'command')!.command;
    assert.equal(cmd.name, 'tf-code');
    assert.ok(cmd.on !== undefined);
    assert.ok(cmd.on!.body.includes('tf-write'));
    assert.ok(!cmd.body!.includes('tf-on'), '分支段从程序体剥离');
    assert.ok(cmd.body!.includes('console.log(1)') && cmd.body!.includes('console.log(2)'), '程序体其余部分保留');
  });

  it('P3. 兄弟形态：自闭合 tf-bash 之后的 tf-on 段 → on 事件附 afterId', () => {
    const events = eventsOf('<tf-bash cmd="npm test" id="b1"/><tf-on expect="passed"><tf-write path="ok.md" id="w1">x</tf-write></tf-on>');
    const on = events.find((e): e is Extract<ParserEvent, { type: 'on' }> => e.type === 'on');
    assert.ok(on !== undefined, '兄弟段发 on 事件');
    assert.equal(on!.afterId, 'b1');
    assert.equal(on!.expect, 'passed');
  });

  it('P4. 非法/孤儿形态：缺 expect → malformed；无 barrier 前导 → afterId=null', () => {
    const bad = eventsOf('<tf-bash cmd="x" id="b1"><tf-on>无 expect</tf-on></tf-bash>');
    assert.equal(bad.some((e) => e.type === 'malformed'), true, '缺 expect = malformed（命令本体照发）');
    assert.equal(bad.filter((e) => e.type === 'command').length, 1);
    const orphan = eventsOf('prose first\n<tf-on expect="x"><tf-write path="a.txt" id="w1">y</tf-write></tf-on>');
    const onEv = orphan.find((e): e is Extract<ParserEvent, { type: 'on' }> => e.type === 'on');
    assert.ok(onEv !== null && onEv !== undefined);
    assert.equal(onEv!.afterId, null, '无前导 barrier 命令 = 孤儿段（调用方只记账不执行）');
  });

  it('P5. 现状回归：tf-bash 普通误配对正文仍是 unexpected-body；无 tf-on 时字节不变', () => {
    const events = eventsOf('<tf-bash cmd="x" id="b1">普通误配对正文</tf-bash>');
    assert.equal(events.some((e) => e.type === 'malformed' && e.reason === 'unexpected-body'), true);
    assert.equal(events.filter((e) => e.type === 'command').length, 1);
    // 未闭合 tf-on（兄弟段）→ malformed，不作为 prose 泄漏
    const unclosed = eventsOf('<tf-bash cmd="x" id="b1"/><tf-on expect="p">abc');
    assert.equal(unclosed.some((e) => e.type === 'malformed' && e.reason === 'unclosed-tf-on'), true);
  });

  it('P6. tf-verify 命令解析（path + sha 必需；blocking 归类）', async () => {
    const { toolFlowOf } = await import('../../src/kernel/tool-flow.ts');
    const events = eventsOf('<tf-verify path="src/app.ts" sha="a1b2c3d4e5f60718" id="v1"/>');
    const cmd = events.find((e): e is Extract<ParserEvent, { type: 'command' }> => e.type === 'command')!.command;
    assert.equal(cmd.name, 'tf-verify');
    assert.equal(cmd.attrs['path'], 'src/app.ts');
    assert.equal(cmd.attrs['sha'], 'a1b2c3d4e5f60718');
    assert.equal(toolFlowOf('tf-verify'), 'blocking');
    // 缺 sha → missing-attribute 结构化失败
    const missing = eventsOf('<tf-verify path="a.ts" id="v2"/>');
    assert.equal(missing.some((e) => e.type === 'malformed' && e.reason.includes('missing-attribute:sha')), true);
  });
});
