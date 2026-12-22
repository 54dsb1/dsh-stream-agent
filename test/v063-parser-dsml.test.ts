// test/v063-parser-dsml.test.ts —— v0.6.3 成本轮：DSML invoke 内的裸 <parameter> 解析
//
// 真机来源（office-ssb-55085 step3，官网 deepseek-v4.1-flash）：
//   <｜｜DSML｜｜ invoke name="tf-peek">
//   <parameter name="handle">obs:bash:b1@v1</parameter>
//   <parameter name="from_line">1</parameter>
//   <parameter name="to_line">10</parameter>
//   <parameter name="id">p1</parameter>
//   </tf-peek>
//
// 旧 tokenizer 只把带 `｜`/`dsml_` 前缀的标签当 DSML 标签，裸 <parameter> 被当正文累积：
//   - peek 缺 handle → malformed `dsml-invoke:missing-attribute:handle`（peek 通道实际不可用）
//   - 参数文本被算进正文 → `unexpected-body`
//   - `</tf-peek>` 在块外 → 又一次 `stray-close-tag:tf-peek`
// 模型因此放弃 peek、改写脚本重跑（该题成本 374% lean 的直接起点）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TfStreamParser, type ParserEvent, type TfCommand } from '../src/kernel/parser.ts';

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

const PEEK_BLOCK = [
  '<｜｜DSML｜｜ invoke name="tf-peek">\n',
  '<parameter name="handle">obs:bash:b1@v1</parameter>\n',
  '<parameter name="from_line">1</parameter>\n',
  '<parameter name="to_line">10</parameter>\n',
  '<parameter name="id">p1</parameter>\n',
  '</tf-peek>\n',
];

test('真机形态：裸 <parameter> + </tf-peek> 收尾 → peek 命令可用且无 malformed', () => {
  const events = feedAll(new TfStreamParser(), PEEK_BLOCK);
  assert.deepEqual(reasonsOf(events), [], `不得再产生 malformed：${JSON.stringify(reasonsOf(events))}`);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'tf-peek');
  assert.equal(cmds[0].attrs['handle'], 'obs:bash:b1@v1');
  assert.equal(cmds[0].attrs['from_line'], '1');
  assert.equal(cmds[0].attrs['to_line'], '10');
  assert.equal(cmds[0].id, 'p1');
});

test('逐 delta 分片喂入同样成立（流式边界不吞参数）', () => {
  const deltas = PEEK_BLOCK.flatMap((line) => {
    const out: string[] = [];
    for (let i = 0; i < line.length; i += 7) out.push(line.slice(i, i + 7));
    return out;
  });
  const events = feedAll(new TfStreamParser(), deltas);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].attrs['handle'], 'obs:bash:b1@v1');
});

test('DSML invoke 以 </invoke> 收尾的裸 parameter 同样解析', () => {
  const events = feedAll(new TfStreamParser(), [
    '<｜｜DSML｜｜ invoke name="tf-peek">\n',
    '<parameter name="handle">obs:read:r1@v2</parameter>\n',
    '<parameter name="from_line">3</parameter>\n',
    '</｜｜DSML｜｜ invoke>\n',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'tf-peek');
  assert.equal(cmds[0].attrs['handle'], 'obs:read:r1@v2');
  assert.equal(cmds[0].attrs['from_line'], '3');
});

test('tf-write 正文只剥离开标签后的一个换行（342\\n 不再变成 \\n342\\n）', () => {
  const events = feedAll(new TfStreamParser(), [
    '<tf-write path="a.txt" id="w1">\n342\n</tf-write>\n',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds[0].body, '342\n');
});

test('两个前导换行只剥一个（模型仍可写前导空行）', () => {
  const events = feedAll(new TfStreamParser(), [
    '<tf-write path="a.txt" id="w1">\n\nkeep</tf-write>\n',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  assert.equal(commandsOf(events)[0].body, '\nkeep');
});

test('tf-edit / tf-append 同样只剥一个前导换行', () => {
  const events = feedAll(new TfStreamParser(), [
    '<tf-edit path="a.txt" id="e1">\nOLD\n---\nNEW\n</tf-edit>\n',
    '<tf-append path="a.txt" id="a1">\nline\n</tf-append>\n',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds[0].body, 'OLD\n---\nNEW\n');
  assert.equal(cmds[1].body, 'line\n');
});

test('正文类命令的裸 content parameter 仍按 body 语义进入 write', () => {
  const events = feedAll(new TfStreamParser(), [
    '<｜｜DSML｜｜ invoke name="tf-write">\n',
    '<parameter name="path">a.txt</parameter>\n',
    '<parameter name="id">w1</parameter>\n',
    '<parameter name="content">hello\nworld</parameter>\n',
    '</tf-write>\n',
  ]);
  assert.deepEqual(reasonsOf(events), []);
  const cmds = commandsOf(events);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].name, 'tf-write');
  assert.equal(cmds[0].attrs['path'], 'a.txt');
  assert.equal(cmds[0].body, 'hello\nworld');
});

test('R54-F：命令名认不出的 invoke 整块吞掉，parameter 值不得泄漏为正文', () => {
  // 真机 lb2 第 1 步：<｜｜DSML｜｜ invoke name="tf-bash cmd"> + 裸 <parameter name="cmd">…
  // 旧实现只在 commandName 合法时进块缓冲 → 开标签丢弃后参数值成为普通正文（命令 0 执行）。
  const events = feedAll(new TfStreamParser(), [
    '<｜｜DSML｜｜ invoke name="tf-bash cmd" string="true">\n',
    '<parameter name="cmd">echo should-not-leak</parameter>\n',
    '<parameter name="id">b1</parameter>\n',
    '</invoke>\n',
  ]);
  assert.equal(commandsOf(events).length, 0, '认不出命令名时不得执行任何命令');
  const text = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('');
  assert.ok(!text.includes('should-not-leak'), `参数值不得作为正文泄漏：${JSON.stringify(text)}`);
  assert.ok(reasonsOf(events).length >= 1, '整块丢弃要记账（不静默）');
});

test('full110: recover exactly one complete bash body including heredoc and dependencies',()=>{
  const shell="python - <<'PY'\nprint(2 < 3)\nPY";
  for(const close of ['</｜DSML｜ invoke>','</tf-bash>']){
    const t='<｜DSML｜ invoke name="tf-bash cmd" id="b6" depends_on="w1,w2">\n'+shell+'\n'+close;
    for(const parts of [[t],Array.from(t)]){
      const events=feedAll(new TfStreamParser(),parts);
      const cmds=commandsOf(events);
      assert.equal(cmds.length,1); assert.equal(cmds[0].attrs.cmd,shell);
      assert.deepEqual(cmds[0].depends_on,['w1','w2']);
      assert.deepEqual(reasonsOf(events),[]);
    }
  }
});
test('full110: ambiguous, truncated and nested raw shell aliases are never dispatched',()=>{
  const start='<｜DSML｜ invoke name="tf-bash cmd" id="b1">';
  const end='</｜DSML｜ invoke>';
  for (const raw of [start+'echo a',start+end,start+'<parameter name="cmd">echo a</parameter>'+end,
    start+'echo a<tf-write path="x">z</tf-write>'+end,start+'echo a</｜｜DSML｜｜ invoke>',
    start.replace(' id="b1"','')+'echo a'+end,start.replace(' id="b1"',' id="b1" cmd="echo b"')+'echo a'+end]){
    assert.equal(commandsOf(feedAll(new TfStreamParser(),Array.from(raw))).length,0,raw);
  }
});
test('full110: malformed DSML opening name must not turn a redirection fd into an argument',()=>{
  const cmd='which python python3 py 2>/dev/null; python -V 2>&1';
  const src='<｜DSML｜ invoke name="tf-bash cmd="'+cmd+'" id="b6"/>';
  for(const parts of [[src],Array.from(src)]){
    const c=commandsOf(feedAll(new TfStreamParser(),parts));assert.equal(c.length,1);
    assert.equal(c[0].attrs.cmd,cmd); assert.equal(c[0].id,'b6');
  }
  assert.equal(commandsOf(feedAll(new TfStreamParser(),[src.slice(0,src.indexOf('>')+1)])).length,0);
});
test('header scan keeps embedded quotes and > inside quoted cmd values',()=>{
  const raw = `<tf-bash cmd="node -e "import('./x.js').then(m=>m)" 2>&1" id="b1"/>`;
  const c = commandsOf(feedAll(new TfStreamParser(), Array.from(raw)));
  assert.equal(c.length, 1);
  assert.equal(c[0].attrs.cmd, `node -e "import('./x.js').then(m=>m)" 2>&1`);
});
test('full110: parser leaves assignments inside python payload and quoted redirections intact',()=>{
  const cmd="python -c \\\"import sys;d=open('ab');print(d)\\\"";
  for(const raw of ['<｜DSML｜ invoke name="tf-bash" id="b1" cmd="'+cmd+'"/>','<tf-bash id="b1" cmd="'+cmd+'"/>']){
    const c=commandsOf(feedAll(new TfStreamParser(),Array.from(raw)));assert.equal(c[0].attrs.cmd,cmd);
  }
  const c=commandsOf(feedAll(new TfStreamParser(),Array.from("<tf-bash cmd='echo x > out' id='b1'/>")));
  assert.equal(c[0].attrs.cmd,'echo x > out');
});

test('i2: accept complete DSML string calls and host parameter names inside tf invokes', () => {
  const close = '</｜DSML｜ invoke>';
  const cases = [
    ['<｜DSML｜ invoke name="tf-bash cmd" string="true">\necho ok\n', 'cmd', 'echo ok'],
    ['<｜DSML｜ invoke name="tf-bash"><parameter name="command">echo ok</parameter>', 'cmd', 'echo ok'],
    ['<｜DSML｜ invoke name="tf-read"><parameter name="file_path">src/a.ts</parameter>', 'path', 'src/a.ts'],
  ] as const;
  for (const [head, attr, value] of cases) {
    for (const parts of [[head + close],Array.from(head + close)]) {
      const events = feedAll(new TfStreamParser(), parts);
      assert.deepEqual(reasonsOf(events), []);
      const commands = commandsOf(events);
      assert.equal(commands.length, 1);
      assert.equal(commands[0]!.attrs[attr], value);
    }
    assert.equal(commandsOf(feedAll(new TfStreamParser(), [head])).length, 0);
  }
});
test('i2: malformed DSML, mixed arguments and fenced examples stay inert', () => {
  const str = '<｜DSML｜ invoke name="tf-bash cmd" string="true">';
  const close = '</｜DSML｜ invoke>';
  const param = '<parameter name="command">echo ok</parameter>';
  for (const raw of [str+'echo a</tf-bash>', str+param+close, str+'echo a</｜｜DSML｜｜ invoke>',
    '<｜DSML｜ invoke name="tf-bash" cmd="echo b">'+param+close,
    '<｜DSML｜ invoke name="tf-bash">'+param+param+close,
    '<｜DSML｜ invoke name="tf-bash" cwd="elsewhere">'+param+close,
    '~~~xml\n'+str+'echo a'+close+'\n~~~\n']) {
    assert.equal(commandsOf(feedAll(new TfStreamParser(), Array.from(raw))).length, 0, raw);
  }
});

test('opt: paired DSML host write preserves a single explicit payload under chunk splits', () => {
  const tag = '<｜DSML｜ invoke name="tf-write"><parameter name="file_path">demo.py</parameter>'
    + '<parameter name="content">print(42)</parameter></｜DSML｜ invoke>';
  for (const parts of [[tag], Array.from(tag)]) {
    const events = feedAll(new TfStreamParser(), parts);
    assert.deepEqual(reasonsOf(events),[]);
    assert.equal(commandsOf(events).length,1);
    assert.equal(commandsOf(events)[0]!.body,'print(42)');
    assert.equal(commandsOf(events)[0]!.attrs.path,'demo.py');
  }
});
test('opt: broken history wrappers in a fragmented stream cannot execute embedded tags', () => {
  const tag = '<tf-action id="w"><tf-action>nested</tf-action>abc<tf-write path="x">bad</tf-write></tf-action>';
  const events = feedAll(new TfStreamParser(), Array.from(tag+'<tf-read path="x"/>'));
  assert.deepEqual(reasonsOf(events),['invalid-action-wrapper']);
  assert.deepEqual(commandsOf(events).map(c=>c.name),['tf-read']);
  assert.equal(events.filter(e=>e.type==='text').length,0);
});
