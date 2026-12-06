// test/v061-kernel-regressions.test.ts —— 0.6.1 内核安全/正确性回归（第二轮审计）
//
// 覆盖：Windows ADS 密钥绕过、URL/Authorization 脱敏、结果文件碰撞、glob 线性匹配语义、
// 风险正则短行拒绝、跨 span 去重、范围读授权塌缩失效。

import test from 'node:test';
import assert from 'node:assert/strict';

import { isSecretPath, redactSecrets } from '../src/kernel/security.ts';
import { storeFileName } from '../src/kernel/result-store.ts';
import { globMatch, globToRegExp } from '../src/kernel/tool-batch.ts';
import { testTextBudgeted } from '../src/kernel/regex-budget.ts';
import { ObservationLedger } from '../src/kernel/obs.ts';
import { RevisionGuard } from '../src/kernel/changes.ts';
import { TfStreamParser } from '../src/kernel/parser.ts';

test('密钥闸：Windows 备用数据流后缀不能绕过', { skip: process.platform !== 'win32' }, () => {
  assert.equal(isSecretPath('.env::$DATA'), true);
  assert.equal(isSecretPath('C:\\work\\id_rsa::$DATA'), true);
  assert.equal(isSecretPath('secrets.json. '), true);
});

test('脱敏：URL userinfo 与 Authorization 头', () => {
  const redacted = redactSecrets('db=postgres://user:pw@host/db\nAuthorization: Bearer sk-abc\nPRIVATE_KEY="-----BEGIN"');
  assert.ok(!redacted.includes('user:pw'), redacted);
  assert.ok(!redacted.includes('sk-abc'), redacted);
  assert.ok(!redacted.includes('-----BEGIN'), redacted);
});

test('结果落盘文件名：大小写/长前缀不同句柄不得碰撞', () => {
  assert.notEqual(storeFileName('obs:read:A@v1'), storeFileName('obs:read:a@v1'));
  const long = 'obs:read:' + 'x'.repeat(200);
  assert.notEqual(storeFileName(`${long}A`), storeFileName(`${long}B`));
  assert.ok(storeFileName('obs:read:r1@v1').endsWith('.txt'));
});

test('globMatch 与 globToRegExp 语义一致，且多 ** 不做正则回溯', () => {
  const cases: Array<[string, string, boolean]> = [
    ['src/**/*.ts', 'src/a.ts', true],
    ['src/**/*.ts', 'src/a/b/c.ts', true],
    ['src/**/*.ts', 'src/a/b/c.js', false],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['**a**aZ', 'xxaxxaZ', true],
    ['a.b', 'a.b', true],
    ['a.b', 'axb', false],
  ];
  for (const [pattern, path, expected] of cases) {
    assert.equal(globMatch(pattern, path), expected, `${pattern} vs ${path}`);
    assert.equal(globToRegExp(pattern).test(path), expected, `regex ${pattern} vs ${path}`);
  }
  const started = Date.now();
  globMatch(`${'**a'.repeat(13)}Z`, 'a'.repeat(26));
  assert.ok(Date.now() - started < 200, '多 ** 模式必须在线性预算内返回');
});

test('风险正则：24 字符输入在求值前结构化拒绝', () => {
  const r = testTextBudgeted('a'.repeat(24), '(a|a)+b');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /regex-budget-exceeded/);
});

test('span 账本：相邻两段拼满请求区间 → unchanged', () => {
  const ledger = new ObservationLedger();
  const result = ledger.observe({ tool: 'tf-read', ok: true, key: 'a.ts', content: '1\n2\n3\n4\n5\n6\n7\n8\n9\n10', callId: 'r1' });
  assert.notEqual(result.handle, null);
  ledger.recordDelivered(result.handle!, 1, 5, 1);
  ledger.recordDelivered(result.handle!, 6, 10, 2);
  const peek = ledger.peekWithLedger(result.handle!, 1, 10, 3);
  assert.equal(peek?.kind, 'unchanged');
});

test('范围读授权：编辑后区间全部塌缩必须失效（不得升级为全文授权）', () => {
  const guard = new RevisionGuard();
  guard.observeRead('f.txt', 'rev1', { start: 5, end: 6 });
  // 写入把 5-6 行替换为长度 0 的内容 → 区间塌缩
  guard.noteWrite('f.txt', 'rev2', { start: 5, end: 6, newLength: 0 });
  const verdict = guard.guardEdit('f.txt', { revision: () => 'rev2' }, { exactEdit: true, targetRange: { start: 5, end: 5 } });
  assert.equal(verdict.verdict, 'deny');
  if (verdict.verdict === 'deny') assert.equal(verdict.reason, 'read_required');
});

test('范围读授权：整文件写入不得被范围读放行（预取截断快照同理）', () => {
  const guard = new RevisionGuard();
  guard.observeRead('big.ts', 'rev1', { start: 1, end: 40 });
  const verdict = guard.guardEdit('big.ts', { revision: () => 'rev1' }, { exactEdit: false });
  assert.equal(verdict.verdict, 'deny', '只有头部 40 行观察时 tf-write 整文件必须拒绝');
  if (verdict.verdict === 'deny') assert.equal(verdict.reason, 'read_required');
  // 全文读（ranges 空）仍然放行整文件写入
  const full = new RevisionGuard();
  full.observeRead('big.ts', 'rev1');
  assert.equal(full.guardEdit('big.ts', { revision: () => 'rev1' }, { exactEdit: false }).verdict, 'allow');
});

test('DSML ASCII 变体（<dsml_invoke …>）按命令解析，不落 prose', () => {
  const parser = new TfStreamParser();
  const events = [
    ...parser.feed('<dsml_invoke name="tf-read" path="a.txt" id="r1"/>\n'),
    ...parser.end(),
  ];
  const cmd = events.find((e) => e.type === 'command');
  assert.ok(cmd !== undefined, 'ASCII DSML invoke 必须产出命令');
  if (cmd?.type === 'command') {
    assert.equal(cmd.command.name, 'tf-read');
    assert.equal(cmd.command.attrs['path'], 'a.txt');
  }
  assert.ok(!events.some((e) => e.type === 'text' && e.text.includes('dsml_invoke')), '包装标签不得落进正文');
});

test('tf-on 丢弃态：跨 chunk 闭合恢复正文，end 不重复报超限', () => {
  const parser = new TfStreamParser({ branchPrewrite: true });
  const events = [
    ...parser.feed('<tf-on expect="ok">'),
    ...parser.feed('x'.repeat(9_000)),
    ...parser.feed('</tf-'),
    ...parser.feed('on>\n普通正文\n'),
  ];
  const tooLarge = events.filter((e) => e.type === 'malformed' && e.reason === 'tf-on-too-large');
  assert.equal(tooLarge.length, 1, '超限只记一次');
  assert.ok(events.some((e) => e.type === 'text' && e.text.includes('普通正文')), '闭合跨 chunk 后恢复正文');

  const unterminated = new TfStreamParser({ branchPrewrite: true });
  const second = [
    ...unterminated.feed('<tf-on expect="ok">'),
    ...unterminated.feed('y'.repeat(9_000)),
    ...unterminated.end(),
  ];
  assert.equal(
    second.filter((e) => e.type === 'malformed' && e.reason === 'unclosed-tf-on').length,
    0,
    '已按超限记账的丢弃态，流终止不得再报 unclosed-tf-on',
  );
});
