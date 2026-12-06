// test/v061-audit-regressions.test.ts —— 0.6.1 三轮审计回归（纯函数层）
//
// 覆盖第一轮审计确认并修复的形态：
//   - parser：CRLF 围栏闭合 / 围栏开启行跨 chunk / `<tf-on` 跨 chunk / tf-on 超限后不回 ground
//   - final：负数值答案不被占位词表误杀
//   - regex-budget：CRLF 文本的行尾锚点
//   - render：短动态值（lang:'en'）不误判为写入稳定前缀

import test from 'node:test';
import assert from 'node:assert/strict';

import { TfStreamParser } from '../src/kernel/parser.ts';
import { checkFinalSummary } from '../src/kernel/final.ts';
import { testTextBudgeted } from '../src/kernel/regex-budget.ts';
import { ContextRenderer } from '../src/kernel/render.ts';

function commands(events: ReturnType<TfStreamParser['feed']>): string[] {
  return events.filter((e): e is Extract<typeof e, { type: 'command' }> => e.type === 'command').map((e) => e.command.id);
}

test('parser：CRLF 围栏闭合后，围栏外的命令正常执行', () => {
  const p = new TfStreamParser();
  const events = [
    ...p.feed('```\r\n<tf-write path="example.txt" id="inside">demo</tf-write>\r\n```\r\n'),
    ...p.feed('<tf-write path="real.txt" id="outside">real</tf-write>'),
    ...p.end(),
  ];
  assert.deepEqual(commands(events), ['outside'], '围栏内的示例命令不得执行');
  assert.ok(events.some((e) => e.type === 'text' && e.text.includes('example.txt')), '围栏原文应作为正文保留');
});

test('parser：围栏开启行恰好落在 chunk 末尾（无换行）也能开启围栏', () => {
  const p = new TfStreamParser();
  const first = p.feed('prose before\n```');
  const second = p.feed('\n<tf-write path="leak.txt" id="leak">x</tf-write>\n```\n');
  const rest = p.end();
  assert.deepEqual(commands([...first, ...second, ...rest]), [], '围栏内命令必须 0 执行');
});

test('parser：<tf-on 被拆在 chunk 边界时仍进入分支吞噬，不把分支体当普通命令', () => {
  for (const branchPrewrite of [true, false]) {
    const p = new TfStreamParser({ branchPrewrite });
    const events = [
      ...p.feed('before'),
      ...p.feed('<tf-o'),
      ...p.feed('n expect="ok">'),
      ...p.feed('<tf-write path="conditional.txt" id="branch">x</tf-write></tf-on>'),
      ...p.end(),
    ];
    assert.deepEqual(commands(events), [], `branchPrewrite=${branchPrewrite}：分支体不得被当普通命令执行`);
    assert.ok(
      events.some((e) => e.type === 'malformed' && e.reason === 'tf-on-disabled') === !branchPrewrite,
      `branchPrewrite=${branchPrewrite}：关闭时应结构化记账`,
    );
  }
});

test('parser：tf-on 超限后持续吞到闭合，不回 ground 泄漏分支体', () => {
  const p = new TfStreamParser({ branchPrewrite: false });
  const huge = 'x'.repeat(9000);
  const events = [
    ...p.feed(`<tf-on expect="e">${huge}<tf-write path="leak.txt" id="leak">x</tf-write></tf-on>`),
    ...p.feed('<tf-write path="after.txt" id="after">y</tf-write>'),
    ...p.end(),
  ];
  assert.deepEqual(commands(events), ['after'], '超限分支体不得泄漏为命令；闭合后的命令照常执行');
  assert.ok(events.some((e) => e.type === 'malformed' && e.reason === 'tf-on-too-large'));
});

test('final：负数值是合法短答案，不被占位词表误杀', () => {
  assert.equal(checkFinalSummary('-1'), null);
  assert.equal(checkFinalSummary('-42'), null);
  assert.equal(checkFinalSummary('—5'), null);
  // 纯破折号/问号仍是占位
  assert.equal(checkFinalSummary('---')?.kind, 'placeholder');
  assert.equal(checkFinalSummary('pending')?.kind, 'placeholder');
  assert.equal(checkFinalSummary('-')?.kind, 'placeholder');
});

test('regex-budget：CRLF 文本的行尾锚点与 LF 一致', () => {
  assert.equal(testTextBudgeted('ERROR\r\nOK\r\n', 'ERROR$').ok, true);
  const crlf = testTextBudgeted('ERROR\r\nOK\r\n', 'ERROR$');
  assert.equal(crlf.ok && crlf.hit, true);
});

test('render：短动态值不会因出现在英文提示里被误判为写入稳定前缀', () => {
  const renderer = new ContextRenderer({
    system: 'You are a single-stream agent. Keep context stable.',
    protocol: 'tf-write / tf-read',
    toolSchemas: '{}',
    invariants: 'no inference without evidence',
  });
  assert.doesNotThrow(() => renderer.freezeDynamics({ lang: 'en' }, 'volatile-tail'));
  const withWorkspace = new ContextRenderer({
    system: 'Working directory: /workspace/project. Keep context stable.',
    protocol: 'tf-write / tf-read',
    toolSchemas: '{}',
    invariants: 'no inference without evidence',
  });
  assert.throws(
    () => withWorkspace.freezeDynamics({ dir: '/workspace/project' }, 'volatile-tail'),
    /DynamicInPrefixError|动态字段/,
  );
});
