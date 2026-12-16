// test/kernel/projection.test.ts —— 工具结果确定性投影 + 自适应保留（0.6.2 第二轮归因）
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectToolResult, DEFAULT_RESULT_PROJECTION_POLICY } from '../../src/kernel/projection.ts';

const policy = { ...DEFAULT_RESULT_PROJECTION_POLICY, thresholdChars: 100, maxLines: 20, expectedReuse: 4, requestCostChars: 0 };

test('低于阈值 / 无句柄 → 不投影（走既有裁剪面）', () => {
  const short = projectToolResult({ tool: 'tf-bash', ok: true, text: 'ok', handle: 'h', policy });
  assert.equal(short.projected, false);
  assert.equal(short.reason, 'below-threshold');
  const noHandle = projectToolResult({ tool: 'tf-bash', ok: true, text: 'x'.repeat(500), policy });
  assert.equal(noHandle.projected, false);
  assert.equal(noHandle.reason, 'no-handle');
});

test('测试失败：投影保留失败断言与关键栈，原文可 peek', () => {
  const text = [
    'running 12 tests',
    'test a ... ok',
    ...Array.from({ length: 80 }, (_, i) => `log line ${i} ${'x'.repeat(40)}`),
    'AssertionError: expected 3 to equal 4',
    '    at Object.<anonymous> (/w/a.test.js:12:9)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
    'FAILED a.test.js',
  ].join('\n');
  const out = projectToolResult({ tool: 'tf-bash', ok: false, text, handle: 'obs:bash:b1@v1', policy });
  assert.equal(out.projected, true, out.reason);
  assert.match(out.text, /AssertionError: expected 3 to equal 4/);
  assert.match(out.text, /a\.test\.js:12:9/);
  assert.match(out.text, /tf-peek handle="obs:bash:b1@v1"/);
  assert.ok(out.text.length < text.length / 2);
});

test('搜索结果：保留 file:line 命中行，不保留无关长日志', () => {
  const hits = Array.from({ length: 30 }, (_, i) => `src/a.ts:${i + 1}: hit ${i}`);
  const text = [...hits, ...Array.from({ length: 200 }, (_, i) => `noise ${i} ${'y'.repeat(30)}`)].join('\n');
  const out = projectToolResult({ tool: 'tf-grep', ok: true, text, handle: 'obs:grep:g1@v1', policy });
  assert.equal(out.projected, true, out.reason);
  assert.match(out.text, /src\/a\.ts:1: hit 0/);
  assert.ok(!out.text.includes('noise 0 '));
});

test('自适应规则：预计省下的量不覆盖索引+取回成本 → 不投影', () => {
  const text = `${'a'.repeat(900)}\n${'b'.repeat(100)}`; // 1000 字符，投影后仍接近原文（无失败/搜索形态）
  const cheap = projectToolResult({
    tool: 'tf-bash', ok: true, text, handle: 'h',
    policy: { ...policy, expectedReuse: 1, requestCostChars: 100_000 },
  });
  assert.equal(cheap.projected, false);
  assert.match(cheap.reason, /not-worth-it/);
});

test('用户算例：8000 字符、预计再发 4 次、投影 500 字符、一次取回 → 投影', () => {
  const text = [
    ...Array.from({ length: 200 }, (_, i) => `log ${i} ${'z'.repeat(30)}`),
    'AssertionError: boom',
  ].join('\n');
  const out = projectToolResult({
    tool: 'tf-bash', ok: false, text, handle: 'h',
    policy: { ...policy, expectedReuse: 4, requestCostChars: 0, maxLines: 10 },
  });
  assert.equal(out.projected, true, out.reason);
  assert.ok(out.savedChars > 0);
});

test('a compiler failure in the middle survives result projection',()=>{
 const text='info\n'.repeat(1500)+'main.ts(37,8): error TS2322: mismatch\n'+'noise\n'.repeat(1500);
 const out=projectToolResult({tool:'tf-bash',ok:false,text,handle:'h',policy});
 assert.match(out.text,/kind=test-failures/);
 assert.match(out.text,/main.ts\(37,8\): error TS2322/);
});
