import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TfStreamParser, type ParserEvent, type TfCommand } from '../src/kernel/parser.ts';

/**
 * v0.6.3：安全键的无引号属性值。
 *
 * 实测来源（dsh-bench office-ssb-55085 思考链）：模型写
 * `<tf-peek handle=obs:bash:b5@v1 from_line=1 to_line=107 id="p1"/>`，
 * handle 未加引号 → 旧 parseAttrs 只认 `key="..."` → bad-attribute-syntax。
 * 该题 36 次 malformed-command、70 处 `&lt;tf-`，fault 注入 + 重试最终诱发
 * 57k 字符伪造回执。修复：仅对无空格语义的安全键放宽，其余键仍必须带引号。
 */

function commandsOf(events: ParserEvent[]): TfCommand[] {
  return events.filter((e) => e.type === 'command').map((e) => (e as { command: TfCommand }).command);
}

function reasonsOf(events: ParserEvent[]): string[] {
  return events.filter((e) => e.type === 'malformed').map((e) => (e as { reason: string }).reason);
}

function feedAll(parser: TfStreamParser, deltas: string[]): ParserEvent[] {
  const out: ParserEvent[] = [];
  for (const d of deltas) out.push(...parser.feed(d));
  out.push(...parser.end());
  return out;
}

test('真机形态：handle/from_line/to_line 无引号 + id 有引号 → 正常解析（office-ssb-55085）', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, [
    '<tf-peek handle=obs:bash:b5@v1 from_line=1 to_line=107 id="p1"/>',
  ]);
  assert.deepEqual(reasonsOf(events), [], '不得再产生 malformed');
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'tf-peek');
  assert.equal(cmds[0].attrs['handle'], 'obs:bash:b5@v1');
  assert.equal(cmds[0].attrs['from_line'], '1');
  assert.equal(cmds[0].attrs['to_line'], '107');
  assert.equal(cmds[0].id, 'p1');
});

test('无引号值的分片喂入（思考链逐 delta）同样成立', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, [
    '<tf-peek handle=obs:bash:b5@v1 from_',
    'line=1 to_line=107 id="p1"',
    '/>',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].attrs['handle'], 'obs:bash:b5@v1');
  assert.equal(cmds[0].attrs['from_line'], '1');
  assert.equal(cmds[0].attrs['to_line'], '107');
  assert.equal(cmds[0].id, 'p1');
});

test('安全键全量：offset/limit/offset_chars/limit_chars/id 无引号均接受', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, ['<tf-peek handle=obs:read:r1@v1 offset=10 limit=20 offset_chars=100 limit_chars=200 id=p2/>']);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].attrs['handle'], 'obs:read:r1@v1');
  assert.equal(cmds[0].attrs['offset'], '10');
  assert.equal(cmds[0].attrs['limit'], '20');
  assert.equal(cmds[0].attrs['offset_chars'], '100');
  assert.equal(cmds[0].attrs['limit_chars'], '200');
  assert.equal(cmds[0].id, 'p2');
});

test('引号形态原行为不变（handle="obs:read:r1@v1" 照常解析）', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, ['<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="30" id="p1"/>']);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'tf-peek');
  assert.equal(cmds[0].attrs['handle'], 'obs:read:r1@v1');
  assert.equal(cmds[0].attrs['from_line'], '1');
  assert.equal(cmds[0].attrs['to_line'], '30');
  assert.equal(cmds[0].id, 'p1');
});

test('非安全键仍必须带引号：cmd=echo hi 报 bad-attribute-syntax（绝不截断执行）', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, ['<tf-bash cmd=echo hi id=b1/>']);
  const reasons = reasonsOf(events);
  assert.equal(reasons.length, 1);
  assert.ok(reasons[0].startsWith('bad-attribute-syntax'));
  assert.equal(commandsOf(events).length, 0, '半截命令不得进入可执行集合');
});

test('path/pattern 等非安全键无引号同样拒绝（原行为不变）', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, ['<tf-read path=a.ts/>', '<tf-grep pattern=foo/>']);
  const reasons = reasonsOf(events);
  assert.equal(reasons.length, 2);
  assert.ok(reasons.every((r) => r.startsWith('bad-attribute-syntax')));
  assert.equal(commandsOf(events).length, 0);
});

test('无引号值仍走 decodeXmlEntities（&quot;/&amp; 解码）', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, ['<tf-peek handle=obs:a&amp;b@v1 id=p&amp;q/>']);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].attrs['handle'], 'obs:a&b@v1');
  assert.equal(cmds[0].id, 'p&q');
});

test('完整思考链片段：正文 + 无引号 peek + 后续正文，prose 不被吞', () => {
  const p = new TfStreamParser();
  const events = feedAll(p, [
    '先看看输出。\n<tf-peek handle=obs:bash:b5@v1 from_line=1 to_line=107 id="p1"/>',
    '\n再看下一段。',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].attrs['handle'], 'obs:bash:b5@v1');
  const text = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('');
  assert.equal(text, '先看看输出。\n\n再看下一段。');
});

test('R54-B：cmd 外层单引号 + 内层 &quot; 实体 → 解码为可直接执行的 python -c 代码', () => {
  // 指引改为「python -c 的代码用外层单引号括起、Python 代码里的双引号写 &quot;」：
  // 属性解析只解码实体，单引号原样保留，代码里的双引号恢复成 "，不会被 shell 二次解析。
  const events = feedAll(new TfStreamParser(), [
    '<tf-bash id="b1" cmd="python -c \'print(&quot;x&quot;)\'"/>\n',
  ]);
  const cmds = commandsOf(events);
  assert.deepEqual(reasonsOf(events), []);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0]!.attrs['cmd'], `python -c 'print("x")'`);
});
