import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import { archiveCompactionBlocks } from '../src/entry/compaction-runtime.ts';
import { RunDiagnostics } from '../src/entry/driver/diagnostics.ts';
import { ExperimentBook, StepEvidence, isTimingProbe, shellTimings } from '../src/kernel/experiments.ts';
import { parseFunctions, FUNCTION_TOOLS, HISTORY_TOOLS, FUNCTION_SYSTEM } from '../src/kernel/function-tools.ts';
import { nativeShellNote } from '../src/entry/stream-prompts.ts';

const tool = (id: string, args: object, name = 'history') => ({ id, name, arguments: JSON.stringify(args), index: 0 });
const wall = '[stderr]\r\nreal\t0m3.500s\r\n';

test('single, POSIX and concurrent wall measurements retain all real samples once per step', () => {
  const cmd = 'time python go.py';
  const step = new StepEvidence();
  step.add(cmd, wall);
  step.add('time -p node a', '[stderr]\nreal 0.21\nuser 0.02');
  step.add('printf sample', wall);
  step.add('python -c "import time; print(time.time()-time.time())"', '0.002');
  assert.deepEqual(step.timing, { low: .21, high: 3.5, count: 2 });
  assert.equal(step.profile, true);
  assert.equal(shellTimings(cmd, 'real\t1m3.124s\n'), null);
  assert.equal(shellTimings(cmd, wall+'streambash: missing\n'), null);
  assert.equal(shellTimings(cmd, wall+'[exit code: 1]'), null);
  assert.equal(shellTimings(cmd, '[stderr]\nreal\t0m0.000s'), null);
  assert.equal(isTimingProbe('echo "import time; time.time(); time.time()"', '0.123'), false);
  assert.equal(isTimingProbe('python -c "import time;print(time.time())"', '10.45'), false);
  assert.equal(isTimingProbe('python -m timeit x', 'Traceback (most recent call last):\n3.4'), false);
  assert.doesNotMatch(FUNCTION_SYSTEM + nativeShellNote('streambash', 'win32'), /time keyword|measurements|benchmark/i);
});

test('one slow sample after extensive reasoning is qualified, ordinary observations stay silent', () => {
  const b = new ExperimentBook();
  const s = { timing: null, profile: false, reasoning: 15000, changed: false };
  assert.equal(b.observe(s), undefined);
  const observation = b.observe({ ...s, reasoning: 0, timing: shellTimings('time node app',wall) });
  assert.match(observation!.text, /3.500s.*启动/);
  for (let i=0; i<35; i++) assert.equal(b.observe({ ...s, profile: true }), undefined);
  const snapshot = b.snapshot();
  assert.equal(snapshot.measuredSteps, 36);
  assert.equal(snapshot.recent.length, 24);
  assert.equal(snapshot.omitted, 12);
  snapshot.recent[0]!.step = 999;
  assert.notEqual(b.snapshot().recent[0]!.step, 999);
});

test('repeated shell evidence expires and an observed mutation starts a new epoch', () => {
  const b = new ExperimentBook();
  const s = { timing: null, profile: false, reasoning: 0, changed: false, keys: new Set(['raw-key']) };
  b.observe(s); b.observe(s);
  b.observe({ ...s, changed: true });
  assert.equal(b.observe(s), undefined);
  for (let i=0;i<8;i++) b.observe({ ...s, keys: undefined });
  assert.equal(b.observe(s), undefined);
  assert.equal(b.observe(s), undefined);
  assert.match(b.observe(s)!.text, /13、14、15/);
  assert.equal(b.observe(s), undefined);
  assert.equal(b.snapshot().repeatedSteps, 4);
  assert.doesNotMatch(JSON.stringify(b.snapshot()), /raw-key/);
});

test('turn diagnostics separate startup from requests, retries, preparation and stream first content', () => {
  const d = new RunDiagnostics();
  d.intake(5); d.begin(7, 1000);
  d.surface(3); d.prepare(6); d.request(1010);
  const first = d.openBatch(1010);
  const second = d.openBatch(1040);
  first(1090); second(1110);
  d.stream(100); d.request(1400); d.surface(8); d.prepare(12);
  d.content(1500); d.content(1800); d.end(1900); d.end(2000);
  const snap = d.snapshot();
  assert.equal(snap.toolActiveMs, 100);
  assert.equal(snap.toolBatches, 2);
  assert.deepEqual([snap.turn,snap.intakeMs,snap.surfaceMs,snap.prepareMs,snap.firstRequestMs,snap.firstContentMs,snap.wallMs],
    [7,5,3,6,10,500,900]);
  d.begin(8, 2050); d.end(2055);
  assert.equal(d.snapshot().firstRequestMs, null);
  assert.equal(d.snapshot().firstContentMs, null);
  assert.equal(d.snapshot().intakeMs, 0);
});

test('history schema is opt-in and accepts one unambiguous bounded route', () => {
  assert.equal(FUNCTION_TOOLS.length, 6);
  assert.equal(HISTORY_TOOLS.length, 7);
  const q = tool('h', { query:'name', chronological:false, limit: 3 });
  assert.equal(parseFunctions([q]), null);
  assert.deepEqual(parseFunctions([q],true)?.[0]?.cmd.attrs, {query:'name',chronological:'false',limit:'3'});
  for (const payload of [{},{query:'a',handle:'b'},{handle:'b',limit:1},{query:'x',from_line:3},
    {query:'x',chronological:'false'},{handle:'b',from_line:0},{handle:'b',from_line:5,to_line:2},
    {handle:'b',from_col:1.5},{query:'x'.repeat(2001)},{handle:'y',path:'/unrelated'}]) {
    assert.equal(parseFunctions([tool('h',payload)],true), null, JSON.stringify(payload));
  }
});

function setup(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-v085-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  return root;
}

function archive(projectDir:string, sessionId:string) {
  const a = archiveCompactionBlocks({ projectDir, dir:'.dsh-stream-agent/compaction', sessionId, turn:1,
    entries:[{role:'user', content:'alphaNeedle812\narchived body\n'+'x'.repeat(8500)+'pageEnd791'}], summaryHash:'a' });
  assert.equal(a.ok,true);
  return { handle:'archive:'+basename(a.path,'.jsonl')+':0', path:join(projectDir,a.path) };
}

async function play(projectDir:string, steps: ReturnType<typeof tool>[][], sessionId='desk',
  options:{history?:boolean;mode?:'a'|'b';fail?:boolean;out?:string}={}) {
  const calls:any[] = [], events:any[] = [], dispatched:string[] = [];
  const driver = new SingleStreamDriver({
    async *stream(o) {
      const current = steps[calls.length];
      calls.push(o);
      if (current) {
        for (const [index, call] of current.entries())
          yield {type:'block-end', index, block:{...call,type:'tool-call'}};
        yield {type:'finish', reason:{kind:'tool-calls'}};
      } else {
        yield {type:'text-delta',index:0,text:'OK'};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    },
    async executeTools({calls}) {
      dispatched.push(...calls.map(c=>c.id));
      return { results:calls.map(c=>({callId:c.id,result:{content:options.out??'same observed value',isError:!!options.fail}})) };
    },
  },{ model:'deepseek-v4.1-flash',provider:'offline',mode:options.mode??'a',reasoningEffort:'high',
    projectDir, shellTool:'streambash',maxInputTokens:1_000_000,maxSteps:12,
    ...(options.history===false?{compactionGovernance:{history:false}}:{}) });
  driver.attachLedger({ record:(type,data)=>events.push({type,data}) });
  driver.setIdentity(sessionId,'current');
  try {
    driver.pushUserTask('Compare previous observations.');
    const end = await driver.runTurn();
    assert.equal(end.kind,'completed');
    return {calls,events,dispatched,profile:driver.snapshot().diagnostics};
  } finally { await driver.dispose(); }
}

test('native search, exact range and long-line continuation use paired tool results, no host execution',async t=>{
  const dir=setup(t);
  const {handle}=archive(dir,'desk');
  const x = await play(dir, [[tool('h1',{query:'alphaNeedle812'})],
    [tool('h2',{handle,from_line:2,to_line:2})],[tool('h3',{handle,from_line:3})],
    [tool('h4',{handle,from_line:3,from_col:5901})]]);
  assert.equal(x.calls.length,5);
  assert.equal(x.dispatched.length,0);
  assert.equal(x.calls[0].tools.at(-1).name,'history');
  const messages = x.calls.at(-1).messages;
  const results = messages.filter((m:any)=>m.role==='tool');
  assert.deepEqual(results.map((m:any)=>m.toolCallId),['h1','h2','h3','h4']);
  const output = results.map((m:any)=>m.content[0].text);
  assert.ok(output[0].includes(handle));
  assert.match(output[1],/archived body/);
  assert.doesNotMatch(output[1],/alphaNeedle812/);
  assert.match(output[2],/Next history .*from_col/);
  assert.match(output[3],/pageEnd791/);
  assert.doesNotMatch(JSON.stringify(messages),/<tf-history |tf-stream:history id=/);
  assert.ok(x.profile.firstRequestMs !== null && x.profile.firstContentMs! >= x.profile.firstRequestMs);
  assert.deepEqual(x.events.find(e=>e.data?.steps)?.data.diagnostics,x.profile);
});

test('fresh sessions, disabled history and unrelated or incomplete checkpoints keep the six-tool prompt',async t=>{
  const dir=setup(t);
  const n=async(id:string,history=true)=>(await play(dir,[],id,{history})).calls[0].tools.length;
  assert.equal(await n('desk'),6);
  const doc=archive(dir,'desk');
  assert.equal(await n('other'),6);
  assert.equal(await n('desk',false),6);
  const foreign=archive(dir,'other');
  const x=await play(dir,[[tool('h',{handle:foreign.handle})]]);
  const result=x.calls.at(-1).messages.find((m:any)=>m.role==='tool');
  assert.equal(result.isError,true);
  assert.doesNotMatch(result.content[0].text,/archived body/);
  appendFileSync(doc.path,'torn');
  assert.equal(await n('desk'),6);
});

test('three identical shell observations stay executable, produce one hint, and do not persist bodies',async t=>{
  const dir=setup(t);
  const steps=Array.from({length:5},(_,i)=>[tool('s'+i,{command:'echo sampleToken123'},'shell')]);
  const x=await play(dir,steps);
  assert.equal(x.calls.length,6);
  assert.equal(x.dispatched.length,5);
  assert.equal(x.profile.experiments.repeatedSteps,4);
  assert.doesNotMatch(JSON.stringify(x.profile),/sampleToken123|same observed/);
  assert.equal(x.events.filter(e=>e.data.note==='repeated-observation-context').length,1);
  const failed=await play(dir,steps,'desk',{fail:true});
  assert.equal(failed.profile.experiments.repeatedSteps,0);
});

test('measured batches count as one step, use fresh samples and never force an extra request', async t=>{
  const dir=setup(t);
  const steps=Array.from({length:4},(_,i)=>[tool('s'+i,{command:'time python input'+i},'shell'),
    tool('r'+i,{command:'time python helper'+i},'shell')]);
  const x=await play(dir,steps,'desk',{out:wall});
  assert.equal(x.dispatched.length,8);
  assert.equal(x.calls.length,5);
  assert.equal(x.profile.experiments.measuredSteps,4);
  assert.equal(x.profile.experiments.recent[0]!.wall?.count,2);
  assert.equal(x.events.filter(e=>e.data.note==='repeated-timing-context').length,1);
  const y=await play(dir,steps,'desk',{out:wall,fail:true});
  assert.equal(y.profile.experiments.measuredSteps,0);
});

test('a retry without first content or Retry-After retains both DSH ledger events', async t=>{
  const dir=setup(t);
  let attempt=0;
  const events:{type:string;data:any}[]=[];
  const driver=new SingleStreamDriver({
    async *stream(){
      if (++attempt===1) {
        yield {type:'finish',reason:{kind:'error',failure:{code:'RATE_LIMIT',message:'429 slow down',status:429}}};
        return;
      }
      yield {type:'text-delta',index:0,text:'OK'};
      yield {type:'finish',reason:{kind:'stop'}};
    },
    async executeTools(){return {results:[]};}
  },{model:'deepseek-v4.1-flash',provider:'offline',mode:'a',projectDir:dir,
     maxInputTokens:1_000_000,limits:{retryBackoffMs:0}});
  t.after(()=>driver.dispose());
  driver.attachLedger({record:(type,data)=>events.push({type,data})});
  driver.pushUserTask('Hello');
  assert.equal((await driver.runTurn()).kind,'completed');
  assert.equal(attempt,2);
  const steps=events.filter(e=>e.type==='plugin:tf-agent/step'&&e.data.step);
  assert.deepEqual(steps.map(e=>e.data.finish),['error','stop']);
  assert.ok(!Object.hasOwn(steps[0]!.data,'firstContentMs'));
  const fault=events.find(e=>e.type==='plugin:tf-agent/fault'&&e.data.code==='RATE_LIMIT');
  assert.equal(fault?.data.status,429);
  assert.ok(!Object.hasOwn(fault!.data,'retryAfter'));
  assert.deepEqual(events,JSON.parse(JSON.stringify(events)));
});
