// test/kernel/history-index.test.ts —— P1-3 BM25F 回查回归
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildHistoryIndex,
  historyHitRate,
  historyLineRef,
  readHistoryLines,
  searchHistory,
  tokenizeHistory,
  type HistoryDoc,
} from '../../src/kernel/history-index.ts';

const docs: HistoryDoc[] = [
  {
    handle: 'obs:read:c1@v1',
    tool: 'tf-bash',
    target: 'npm test',
    turn: 3,
    text: 'FAIL src/app.test.ts\nAssertionError: expected 3 to be 4\n  at runTest (src/app.test.ts:12:5)\nstack trace line',
  },
  {
    handle: 'obs:read:c2@v1',
    tool: 'tf-read',
    target: 'src/config.ts',
    turn: 4,
    text: 'export const databaseUrl = process.env.DATABASE_URL;\nexport const retries = 3;',
  },
  {
    handle: 'obs:read:c3@v1',
    tool: 'tf-grep',
    target: '数据库连接超时',
    turn: 5,
    text: 'src/db.ts:42: 数据库连接超时，请检查 DATABASE_URL 与网络\nsrc/db.ts:50: 重试三次后失败',
  },
];

test('tokenizeHistory：ASCII 词 + CJK 单字/双字', () => {
  const tokens = tokenizeHistory('npm test 数据库连接超时');
  assert.ok(tokens.includes('npm'));
  assert.ok(tokens.includes('test'));
  assert.ok(tokens.includes('数'));
  assert.ok(tokens.includes('数据'));
  assert.ok(tokens.includes('连接'));
});

test('searchHistory：英文报错可回查，target 权重更高', () => {
  const index = buildHistoryIndex(docs);
  const hits = searchHistory(index, ['AssertionError expected 3']);
  assert.ok(hits.length > 0);
  assert.equal(hits[0]!.handle, 'obs:read:c1@v1');
  assert.match(hits[0]!.snippet, /AssertionError/);

  const byTarget = searchHistory(index, ['config.ts']);
  assert.equal(byTarget[0]!.handle, 'obs:read:c2@v1');
});

test('searchHistory：中文查询（不知道句柄）能找回旧报错', () => {
  const index = buildHistoryIndex(docs);
  const hits = searchHistory(index, ['数据库连接超时']);
  assert.equal(hits[0]!.handle, 'obs:read:c3@v1');
  assert.match(hits[0]!.snippet, /数据库连接超时/);
  assert.ok(hits[0]!.line >= 1);
});

test('searchHistory：queries[] 多查询取最大分，chronological 按 turn', () => {
  const index = buildHistoryIndex(docs);
  const multi = searchHistory(index, ['DATABASE_URL', 'AssertionError'], { limit: 5 });
  const handles = multi.map((h) => h.handle);
  assert.ok(handles.includes('obs:read:c1@v1'));
  assert.ok(handles.includes('obs:read:c2@v1'));

  const chrono = searchHistory(index, ['DATABASE_URL'], { chronological: true, limit: 5 });
  assert.deepEqual(chrono.map((h) => h.handle), ['obs:read:c2@v1', 'obs:read:c3@v1']);
});

test('searchHistory：limit 生效、无命中返回空', () => {
  const index = buildHistoryIndex(docs);
  assert.equal(searchHistory(index, ['DATABASE_URL'], { limit: 1 }).length, 1);
  assert.deepEqual(searchHistory(index, ['zzzz-not-there']), []);
  assert.deepEqual(searchHistory(buildHistoryIndex([]), ['x']), []);
});

test('readHistoryLines：[L#] 行号闭区间/越界收敛/反向区间', () => {
  const doc = docs[0]!;
  const read = readHistoryLines(doc, 1, 2);
  assert.equal(read.from, 1);
  assert.equal(read.to, 2);
  assert.match(read.text, /FAIL src\/app\.test\.ts/);
  assert.match(read.text, /AssertionError/);
  assert.equal(read.totalLines, doc.text.split('\n').length);

  const reverse = readHistoryLines(doc, 2, 1);
  assert.equal(reverse.from, 1);
  assert.equal(reverse.to, 2);

  const clamped = readHistoryLines(doc, 99, 120);
  assert.equal(clamped.from, clamped.totalLines);
  assert.equal(clamped.to, clamped.totalLines);

  assert.equal(historyLineRef('h', 3, 5), '[L3-5] handle=h');
});

test('historyHitRate：命中率口径', () => {
  const index = buildHistoryIndex(docs);
  const hits = searchHistory(index, ['AssertionError']);
  assert.equal(historyHitRate(hits, ['obs:read:c1@v1']), 1);
  assert.equal(historyHitRate(hits, ['obs:read:c1@v1', 'obs:read:c3@v1']), 0.5);
  assert.equal(historyHitRate([], []), 1);
});

test('chronological selects by relevance first and cites the strongest evidence line', () => {
  const index = buildHistoryIndex([
    { handle: 'old', turn: 1, text: 'error on startup' },
    { handle: 'specific', turn: 2, text: `error on startup\n${'progress line\n'.repeat(20)}İ ERROR_991` },
  ]);
  const [hit] = searchHistory(index, ['error ERROR_991'], { chronological: true, limit: 1 });
  assert.equal(hit?.handle, 'specific');
  assert.equal(hit?.line, 22);
  assert.match(hit!.snippet, /ERROR_991/);
});

test('history paging continues an oversized line at a UTF-16 boundary', () => {
  const doc = { handle: 'long', text: 'abc🙂xyz\nsecond\nthird' };
  const first = readHistoryLines(doc, 1, 3, { maxLines: 2, maxChars: 4 });
  assert.equal(first.text, 'abc');
  assert.deepEqual([first.nextLine, first.nextColumn], [1, 4]);
  const second = readHistoryLines(doc, first.nextLine!, 3, { maxLines: 1, maxChars: 6, fromColumn: first.nextColumn });
  assert.equal(second.text, '🙂xyz');
  assert.deepEqual([second.nextLine, second.nextColumn], [2, undefined]);
});
