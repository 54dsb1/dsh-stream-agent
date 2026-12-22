import test from 'node:test';
import assert from 'node:assert/strict';
import {SingleStreamDriver} from '../src/entry/loop.ts';

const task = '必须先验证，再写 output.xlsx、solution.py 并提交，格式 JSON，以换行结尾。';
const read = (id: number) => '<tf-read id="r'+id+'" path="input.txt"/>';
const final = '<tf-final id="end" summary="42"/>';
async function play(steps: (string | null | Error | {kind:string; text?:string})[], config = {}, prompt = task) {
  const calls:any[] = [], tools:any[] = [], answers:string[] = [];
  const driver = new SingleStreamDriver({
    async *stream(o) {
      const current = steps[calls.length];
      calls.push(o);
      if (current instanceof Error) throw current;
      if (typeof current === 'string') yield {type:'text-delta',index:0,text:current};
      if (current && typeof current === 'object' && current.text) yield {type:'text-delta',index:0,text:current.text};
      if (current === null) yield {type:'reasoning-delta',index:0,text:'considering'};
      yield {type:'finish',reason: current && typeof current==='object' ? current : {kind:'stop'}};
    },
    async executeTools(i) {
      tools.push(...i.calls);
      return {results:i.calls.map(()=>({result:{content:'observed-42'}}))};
    },
    events:{turnStart(){},turnEnd(){},stepStart(){},stepEnd(){},finalAnswer(_t,_s,text){answers.push(text)}},
  } as any,{provider:'mock', model:'deepseek', ...config});
  driver.pushUserTask(prompt);
  assert.equal(driver.effectiveLimits().maxInputTokens,1_000_000);
  const end=await driver.runTurn();
  const faults=driver.snapshot().records.filter(r=>r.kind==='fault').map(r=>r.fault);
  assert.ok(calls.length<=steps.length, 'unexpected extra request '+JSON.stringify(faults));
  return {calls, tools, answers, faults, end};
}

test('ordinary prose stops immediately in every mode despite file and format keywords',async()=>{
  for(const mode of ['a','b','c']) {
    const x=await play(['OK'],{mode, requireFinal:true, finalCheck:true});
    assert.equal(x.end.kind,'completed');
    assert.deepEqual(x.answers,['OK']);
    assert.equal(x.tools.length,0);
    assert.doesNotMatch(JSON.stringify(x.calls[0].messages),/tf-stream:(?:delivery-check|task-state)|必须以 tf-final|强制收束/);
  }
});
test('command with prose and same-ID replay both return to the model',async()=>{
  const x=await play(['note '+read(1), read(1), 'answer']);
  assert.equal(x.calls.length,3);
  assert.equal(x.tools.length,1);
  assert.match(JSON.stringify(x.calls[1].messages),/observed-42/);
  assert.deepEqual(x.answers,['answer']);
});
test('more than 40 consecutive tool steps without delivery or token gates',async()=>{
  const x=await play([...Array.from({length:48},(_,i)=>read(i)), 'done'],{
    budgetTokens:1, observeBudgetTokens:1, budgetDiscipline:1,budgetDisciplineEnforce:1,
  });
  assert.equal(x.calls.length,49);
  assert.equal(x.tools.length,48);
  assert.ok(x.calls.every(c=> c.maxTokens===undefined && !c.thinking?.budgetTokens));
  assert.equal(x.end.kind,'completed');
});
test('explicit maxSteps prevents the next request, without forcing a final step',async()=>{
  const x=await play([read(1),read(2)],{maxSteps:2});
  assert.equal(x.end.kind,'blocked');
  assert.match(x.end.detail,/maxSteps/);
  assert.deepEqual(x.answers,['本回合已中止。']);
});
test('a plan is a checklist and does not execute predicates or hold a final',async()=>{
  const x=await play(['<tf-plan id="p">- [one] optional :: run(npm test)</tf-plan>'+final],{enablePlan:true});
  assert.deepEqual(x.answers,['42']);
  assert.equal(x.tools.length,0);
  assert.equal(x.end.kind,'completed');
});
test('explicit final stops even after a command',async()=>{
  const x=await play([read(1)+final]);
  assert.deepEqual(x.answers,['42']);
  assert.equal(x.tools.length,1);
});
test('no automatic script, newline or verification, write gets a result step',async()=>{
  const x=await play(['<tf-write path="check.py" id="w">print(1)</tf-write>', 'OK']);
  assert.equal(x.calls.length,2);
  assert.equal(x.tools.length,1);
  assert.equal(JSON.parse(x.tools[0].arguments).content, 'print(1)');
  assert.deepEqual(x.answers,['OK']);
});
test('interruption recovery is once per turn including across successful steps',async()=>{
  for (const kind of ['error','aborted']) {
    const good=await play([{kind}, 'recovered']);
    assert.equal(good.end.kind,'completed');
    assert.equal(good.calls.length,2);
    const bad=await play([{kind},read(1),{kind}]);
    assert.equal(bad.end.kind,kind);
    assert.ok(bad.faults.includes('stream-error-exhausted'));
    assert.deepEqual(bad.answers,['本回合已中止。']);
  }
  const throws=await play([new Error('lost'),new Error('lost')]);
  assert.equal(throws.end.kind,'error');
  assert.equal(throws.calls.length,2);
});
test('repeated invoke drift gets three corrections then a recorded stop',async()=>{
  for(const tag of ['<invoke name="tf-unknown"><parameter name="q">x</parameter></invoke>',
    '<｜DSML｜invoke name="unknown"><｜DSML｜parameter name="q">x</｜DSML｜parameter></｜DSML｜invoke>']) {
    const x=await play([tag,tag,tag,tag]);
    assert.equal(x.calls.length,4,JSON.stringify(x.faults));
    assert.equal(x.end.kind,'blocked');
    assert.equal(x.faults.filter(f=>f==='invoke-prose-continue').length,3);
    assert.ok(x.faults.includes('invoke-format-exhausted'));
    assert.equal(x.tools.length,0);
  }
});
test('thinking-only reprompt carries no delivery or final format instructions',async()=>{
  const x=await play([null,'answer']);
  assert.equal(x.calls.length,2);
  assert.match(JSON.stringify(x.calls[1].messages.at(-1)),/只有思考/);
  assert.doesNotMatch(JSON.stringify(x.calls[1].messages.at(-1)),/tf-final|交付|验收|产物/);
});

test('same id keeps replaying without dispatching the tool twice', async () => {
  const x = await play([...Array(12).fill(read(1)), 'OK']);
  assert.equal(x.calls.length, 13);
  assert.equal(x.tools.length, 1);
  assert.equal(x.end.kind, 'completed');
});
test('explicit stall limit stops unproductive replays', async () => {
  const x = await play(Array(10).fill(read(1)), {stallReentries: 2});
  assert.equal(x.end.kind, 'blocked');
  assert.ok(x.calls.length < 10);
});
test('plain text stays opaque even when it resembles a budget directive', async () => {
  const x = await play([read(1), read(2), 'OK'], {}, '[tf-budget: maxSteps=1, maxInputTokens=500] 必须写入 output.xlsx');
  assert.equal(x.calls.length, 3);
  assert.deepEqual(x.answers, ['OK']);
});
test('the legacy reentry option never caps productive commands', async () => {
  const steps = Array.from({length: 12}, (_, i) => '<tf-write path="file' + i + '.txt" id="w' + i + '">data</tf-write>');
  const x = await play([...steps, 'OK'], {maxReentries: 1});
  assert.equal(x.tools.length, steps.length);
  assert.equal(x.end.kind, 'completed');
});
test('malformed invoke may be corrected then answered in prose', async () => {
  const x = await play(['intro <invoke name="bad"></invoke>', 'corrected']);
  assert.equal(x.calls.length, 2);
  assert.deepEqual(x.answers, ['corrected']);
});
test('many commands in one response are all dispatched', async () => {
  const x = await play([Array.from({length: 100}, (_, i) => read(i)).join('\n'), 'OK']);
  assert.equal(x.tools.length, 100);
  assert.equal(x.calls.length, 2);
});

test('fenced invoke examples are ordinary text, even when indented', async () => {
  const sample = '示例\n  ~~~xml\n<invoke name="example"></invoke>\n  ~~~';
  const x = await play([sample]);
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.answers, [sample]);
  assert.equal(x.tools.length, 0);
});
test('an interrupted marker cannot replace the answer from a recovered request', async () => {
  const x = await play([{ kind: 'error', text: read(1) + final }, 'new answer']);
  assert.equal(x.end.kind, 'completed');
  assert.equal(x.tools.length, 1);
  assert.deepEqual(x.answers, ['new answer']);
});
test('an explicit end without a summary preserves the current prose', async () => {
  const x = await play(['plain answer\n<tf-final id="end"/>']);
  assert.deepEqual(x.answers, ['plain answer']);
  assert.equal(x.calls.length, 1);
});
test('an unfinished DSML invoke shares the correction limit with native drift', async () => {
  const tag = '<｜｜DSML｜｜ invoke name="unknown">';
  const x = await play([tag, '<invoke name="bad"/>', tag, tag]);
  assert.equal(x.calls.length, 4);
  assert.equal(x.end.kind, 'blocked');
  assert.equal(x.faults.filter(f => f === 'invoke-prose-continue').length, 3);
  assert.ok(x.faults.includes('invoke-format-exhausted'));
});

test('parenthetical action narration gets one continuation and does not end the turn', async () => {
  const x = await play(['（运行分析脚本，核对结果。）', 'OK']);
  assert.equal(x.calls.length, 2);
  assert.ok(x.faults.includes('intent-only-continue'));
  assert.deepEqual(x.answers, ['OK']);
});

test('format correction budget is consecutive and resets after real progress', async () => {
  const bad = '<invoke name="bad"></invoke>';
  const x = await play([bad, read(1), bad, read(2), bad, read(3), bad, 'done']);
  assert.equal(x.end.kind, 'completed');
  assert.equal(x.tools.length, 3);
  assert.ok(!x.faults.includes('invoke-format-exhausted'));
  assert.equal(x.faults.filter((f) => f === 'invoke-prose-continue').length, 4);
});

test('forged user observation echo is treated as protocol echo, not an answer', async () => {
  for (const forged of [
    'user[句柄目录增量 O3：只追加，历史目录见上文]\n+ obs:bash:b1@v1',
    '[句柄目录增量 O3：只追加，历史目录见上文]\n+ obs:bash:b1@v1',
  ]) {
    const x = await play([forged, 'OK']);
    assert.equal(x.calls.length, 2);
    assert.ok(x.faults.includes('protocol-echo'), JSON.stringify(x.faults));
    assert.deepEqual(x.answers, ['OK']);
  }
});

test('duplicate id with different content is reported and not replayed as success', async () => {
  const x = await play([
    '<tf-write path="a.py" id="w1">old-body</tf-write>',
    `retry
<tf-write path="a.py" id="w1">new-body</tf-write>`,
    'done',
  ]);
  assert.equal(x.calls.length, 3);
  assert.equal(x.tools.length, 1);
  assert.equal(x.end.kind, 'completed');
  const last = JSON.stringify(x.calls[2].messages);
  assert.match(last, /同 id 已被不同内容占用/);
  assert.match(last, /w1 tf-write a\.py → rejected/);
  assert.equal(last.split('old-body').length - 1, 1, 'rejected step must not re-commit the old body');
});

test('malformed DSML invoke with attributes triggers protocol correction instead of completing', async () => {
  const bad = '<｜DSML｜ invoke name="tf-bash cmd="python .tf-tmp/probe3.py 2>&1 | head -c 8000" id="b4"/</｜DSML｜ parameter>\n</｜DSML｜ inv';
  const x = await play([bad, 'OK']);
  assert.equal(x.calls.length, 2);
  assert.ok(x.faults.includes('invoke-prose-continue'), JSON.stringify(x.faults));
  assert.equal(x.end.kind, 'completed');
  assert.equal(x.tools.length, 0);
});

test('opt: old action wrappers cannot leak payload into answers or dispatch nested calls', async () => {
  for (const bad of [
    '<tf-action>"w_dump3" tf-write ".tf-tmp/dump3.py">\nprint(0)</tf-write></tf-action>',
    '<tf-action id="cmd9" command=\'tf-bash\'>bash -lc "echo test"</tf-action>',
    '<tf-action>"wt" tf-write "temp.py"\n"bt" tf-bash "python temp.py"</tf-action>',
    '<tf-action id="w6">tf-write path="demo.js"\n（等待工具结果）</tf-action>',
    '<tf-action><tf-bash cmd="pwd"/></tf-action>',
    '<tf-action><tf-action>one</tf-action><tf-bash cmd="pwd"/>',
  ]) {
    const x = await play([bad, read(1), 'answer'], { mode:'a' });
    assert.equal(x.end.kind,'completed');
    assert.deepEqual(x.answers,['answer']);
    assert.equal(x.tools.length,1);
    assert.ok(x.faults.includes('invoke-prose-continue'));
    assert.doesNotMatch(JSON.stringify(x.calls[1].messages),/w_dump3|tf-action|temp\.py|等待工具结果/);
  }
  const sample = '~~~xml\n<tf-action>example</tf-action>\n~~~';
  assert.deepEqual((await play([sample])).answers,[sample]);
});

test('opt: bad DSML write parameters are not empty successful turns', async () => {
  for (const part of [
    '<parameter name="id">a</parameter>',
    '<parameter name="path">a</parameter>',
    '<parameter name="path">a</parameter><parameter name="content">x</parameter><parameter name="body">y</parameter>',
    '<parameter name="path">a</parameter><parameter name="content">partial',
  ]) {
    const bad = '<｜DSML｜ invoke name="tf-write">'+part+'</｜DSML｜ invoke>';
    const x = await play([bad, 'recovered'], {mode:'a'});
    assert.equal(x.tools.length,0);
    assert.equal(x.calls.length,2);
    assert.deepEqual(x.answers,['recovered']);
    assert.ok(x.faults.includes('invoke-prose-continue'));
  }
});

test('opt: repeated malformed action wrappers have bounded recovery', async () => {
  const x = await play(Array(4).fill('<tf-action>not a tool</tf-action>'), {mode:'a'});
  assert.equal(x.end.kind,'blocked');
  assert.equal(x.calls.length,4);
  assert.ok(x.faults.includes('invoke-format-exhausted'));
  assert.equal(x.tools.length,0);
});

test('opt: model-visible call history round-trips with the same id and no duplicate mutation', async () => {
  const write = '<tf-write path="probe.py" id="w1">\nprint(42)\n</tf-write>';
  const call = '<tf-bash cmd="echo &quot;a&amp;b&quot;" id="b1" depends_on="w1"/>';
  for (const content of [write,call.replace(' depends_on="w1"','')]) {
    const x = await play([content, 'answer'],{mode:'a'});
    const ms = x.calls[1].messages;
    assert.doesNotMatch(JSON.stringify(ms),/tf-action|tf-stream:input|已执行上一步命令/);
    const history = ms.filter((m:any)=>m.role==='assistant').flatMap((m:any)=>m.content.map((b:any)=>b.text));
    assert.deepEqual(history,[content]);
    const y = await play([content,history[0],'answer'],{mode:'a'});
    assert.equal(y.tools.length,1);
    assert.deepEqual(y.answers,['answer']);
  }
});

test('opt: long or omitted writes never appear as clipped commands in assistant history',async()=>{
  for (const policy of ['full','receipt']) {
    const body = 'LARGE-INPUT'.repeat(1000);
    const x = await play(['<tf-write path="large-file" id="w1">'+body+'</tf-write>','answer'],
      {mode:'a',selfReadFeedback:policy});
    const ms = x.calls[1].messages;
    assert.doesNotMatch(JSON.stringify(ms.filter((m:any)=>m.role==='assistant')),/tf-write|LARGE-INPUT/);
    assert.equal(JSON.stringify(ms).includes('LARGE-INPUT'),policy==='full');
  }
});
