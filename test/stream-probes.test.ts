import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ExperimentBook, StepEvidence } from '../src/kernel/experiments.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import { probeBindings, StreamProbes } from '../src/entry/turn/stream-probes.ts';
import type { StreamRequestOptions } from '../src/entry/stream-contracts.ts';

const sdk = '\ntools.read: (args: {}) => Promise<string>\ntools.glob: (args: {}) => Promise<string>';
const tool = { name: 'run_code', description: 'program', parameters: { type: 'object', properties: {} } };

test('only complete, explicit, scoped read directives run, even with arbitrary chunking', () => {
  const probes = new StreamProbes(probeBindings(sdk), 4, 3);
  const seen: string[] = [];
  const lines = [
    'I want to run tools.read', '@dsh.bash["ls"]!', 'Example:', '@dsh.read["example"]!',
    '~~~', '@dsh.read["fence"]!', '~~~', 'request', ' @dsh.read["indented"]!',
    '@dsh.read["no"]! ignore', '@dsh.grep["not declared"]!', '@dsh.read[".env"]!',
    '@dsh.read["../bad"]!', '@dsh.read["C:/bad"]!', '@dsh.read["x",-1]!', '@dsh.read["x",true]!',
    '@dsh.read["x",{}]!', '@dsh.read["y"]', '@dsh.read["' + 'a'.repeat(4096) + '"]!',
    '@dsh.read["path"]!', '@dsh.read["path",1,100]!', '@dsh.glob["**/*.ts"]!', '@dsh.read["partial',
  ];
  for (const char of lines.join('\r\n')) probes.feed(0, char, cmd => seen.push(cmd.id));
  probes.feed(1, '"]!\n', cmd => seen.push(cmd.id));
  probes.close();
  probes.feed(1, '@dsh.read["later"]!\n', cmd => seen.push(cmd.id));
  assert.deepEqual(seen, ['probe-4-3-1','probe-4-3-2']);
  assert.deepEqual(probeBindings('Example tools.read'), []);
});

test('probe arguments remain serialized data and cannot become a second expression', () => {
  const probes = new StreamProbes(['read'], 1, 1);
  const path = 'file"}));tools.write({}); //';
  const expected = 'inspect(await tools.read(' + JSON.stringify({file_path:path,offset:1,limit:100}) + '))';
  const got: string[] = [];
  probes.feed(0, '@dsh.read' + JSON.stringify([path]) + '!\n', cmd => got.push(JSON.parse(cmd.body!).code));
  assert.deepEqual(got,[expected]);
});

for (const mode of ['mixed', 'only', 'disabled', 'error', 'cancel', 'last-line', 'rewritten']) test('stream read-ahead ' + mode, async t => {
  const requests: StreamRequestOptions[] = [];
  const order: string[] = [];
  const release = Promise.withResolvers<void>();
  const agent = { session: { id: 'one' } };
  const step = {};
  const driver = new SingleStreamDriver({
    toolsService: { getAll() { return [tool]; } },
    programStep: async () => ({ sdk, step, prompt: sdk, tools: [tool], context: '' }),
    async *stream(options) {
      requests.push(options);
      if (requests.length > 1 || mode === 'disabled') {
        yield {type:'reasoning-delta', index:0, text:mode === 'disabled' ? '@dsh.read["file"]!\n' : 'done'};
        yield {type:'text-delta', index:1, text:'done'};
        yield {type:'finish', reason:{kind:'stop'}};
        return;
      }
      const first = '@dsh.read["one"]!\n';
      const second = '@dsh.glob["*.ts"]!' + (['last-line','rewritten'].includes(mode) ? '' : '\n');
      yield { type:'reasoning-delta', index:0, text:first };
      await setImmediate();
      order.push('more reasoning');
      yield { type:'reasoning-delta', index:0, text:second };
      yield { type:'block-end', index:0, block:{type:'reasoning', text:mode==='rewritten' ? first+'redacted' : first+second} };
      if (mode === 'cancel') driver.cancel('user');
      release.resolve();
      await setImmediate();
      if (mode === 'mixed') {
        yield {type:'block-end', index:1, block:{type:'tool-call',name:'run_code',id:'normal',arguments:'{"code":"action()","description":"act"}'}};
        yield {type:'finish', reason:{kind:'tool-calls'}};
      } else if (mode === 'error') {
        yield {type:'finish',reason:{kind:'error',code:'EMPTY_RESPONSE',message:'empty response'}};
      } else yield {type:'finish',reason:{kind:'stop'}};
    },
    async executeTools(batch) {
      const call = batch.calls[0]!;
      assert.equal(batch.toolStep,step);
      assert.equal(batch.agent,agent);
      order.push(call.id);
      if (order.length === 1) await release.promise;
      const error = call.id.endsWith('-2');
      return {results:[{callId:call.id,result:{content:error?'unavailable':call.id==='normal'?'ordinary':'early-data', isError:error}}]};
    },
  }, {mode:'a', model:'deepseek-v4.1-flash', provider:'offline', ...(mode==='disabled'?{}:{streamProbes:true}),
    limits:{maxSteps:3,maxInputTokens:1_000_000}});
  t.after(()=>driver.dispose());
  driver.setAgent(agent);
  driver.pushUserTask('find the file');
  const end = await driver.runTurn();
  if (mode==='disabled') {
    assert.equal(requests.length,1);
    assert.doesNotMatch(JSON.stringify(requests[0].messages),/@dsh.read/);
    assert.deepEqual(order,[]);
    return;
  }
  if (mode==='cancel') {
    assert.equal(end.kind,'aborted');
    assert.equal(requests.length,1);
    assert.deepEqual(order,['probe-1-1-1','more reasoning']);
    return;
  }
  if (mode==='rewritten') {
    assert.equal(end.kind,'completed');
    assert.deepEqual(order,['probe-1-1-1','more reasoning']);
    return;
  }
  assert.equal(end.kind,'completed');
  assert.equal(requests.length,2);
  assert.deepEqual(order,['probe-1-1-1','more reasoning','probe-1-1-2',...(mode==='mixed'?['normal']:[])]);
  const history=requests[1]!.messages;
  const groups=history.filter(m=>JSON.stringify(m).includes('observation read-ahead'));
  assert.equal(groups.length,1);
  assert.match(JSON.stringify(groups[0]),/early-data.*unavailable/);
  assert.equal(JSON.stringify(history).split('early-data').length,2);
  assert.equal(history.filter(m=>m.role==='tool').length,mode==='mixed'?1:0);
});

test('PTC timing evidence needs an actual program, timer and numeric observation',()=>{
  const evidence=new StepEvidence();
  evidence.program('inspect(await tools.read({file_path:"perf_counter"}))','3.14','a');
  evidence.program('await tools.pwsh({command:"Measure-Command { dir }"})','error','b');
  assert.equal(evidence.profile,false);
  evidence.program('await tools.pwsh({command:"Measure-Command { dir }"})','elapsed 0.234','c');
  assert.equal(evidence.profile,true);
  assert.equal(evidence.timing,null);
});

test('timer script hints require both a known script and a matching observed run',()=>{
  const book = new ExperimentBook();
  const code = 'inspect(await tools.pwsh({command:"python trial.py"}))';
  const output = 'elapsed 1.25';
  const timer = 'import time\ns=time.perf_counter()\nprint(time.perf_counter()-s)';
  assert.equal(book.scriptMeasurement(code,output),false);
  book.noteScript('trial.py',timer);
  assert.equal(book.scriptMeasurement(code,'no result'),false);
  assert.equal(book.scriptMeasurement(code.replace('trial.py','other.py'),output),false);
  assert.equal(book.scriptMeasurement(code,'Traceback (most recent call last)\n1.21'),false);
  assert.equal(book.scriptMeasurement(code,output),true);
  assert.equal(book.scriptMeasurement('inspect(await tools.streambash({"command":"python trial.py"}))',output),true);
  book.noteScript('trial.py','print(12.5)');
  assert.equal(book.scriptMeasurement(code,output),false);
});

test('read-ahead needs a confirmed line and measures only subsequent reasoning deltas', () => {
  const p = new StreamProbes(['read'], 1, 1);
  const ids: string[] = [];
  const receive = (cmd: { id: string }) => ids.push(cmd.id);
  p.feed(0, '@dsh.read["file"]!', receive);
  p.endBlock(1, receive);
  assert.equal(p.size, 0);
  p.endBlock(0, receive);
  p.endBlock(0, receive);
  assert.equal(p.overlap.laterReasoningChars, 0);
  p.feed(1, 'more', receive);
  p.endBlock(1, receive);
  assert.equal(p.overlap.laterReasoningChars, 4);
  p.feed(2, '@dsh.read["x"]!', receive);
  p.close();
  p.endBlock(2, receive);
  assert.deepEqual(ids, ['probe-1-1-1']);
});

test('adaptive inventory only recognizes a complete affirmative sentence on step one',()=>{
  for (const text of ['Let me inspect the current directory.\n','List files. ', '先查看当前目录。', 'I will check the workspace.\n']) {
    const p=new StreamProbes(['glob'],1,1,true);
    const seen:string[]=[];
    for (const ch of text+'List files.\n') p.feed(0,ch,c=>seen.push(JSON.parse(c.body!).code));
    assert.deepEqual(seen,['inspect(await tools.glob({"pattern":"*","path":"."}))']);
    assert.equal(p.overlap.inventory,1);
    assert.ok(p.overlap.laterReasoningChars>0);
  }
  for (const text of ['Do not list files.','List files.txt','List files in ../.','Example:\nList files.',
    '~~~\nList files.\n~~~','List files?','Read config.py.','Do not inspect the workspace and run this.','ls -la',
    'async read({"file_path":".env"})','async read({"file_path":"../x"})','async read({"file_path":"x","limit":5000})',
    'async grep({"pattern":"x","path":"/tmp"})','async read({"file_path":"x","permissions":"all"})',
    'async read({"file_path":"x"}); run_code({})','async streambash({"command":"pwd"})']) {
    const p=new StreamProbes(['read','grep','glob'],1,1,true);
    p.feed(0,text+'\n',()=>assert.fail(text));
  }
  for (const p of [new StreamProbes(['glob'],1,2,true),new StreamProbes(['read'],1,1,true),new StreamProbes(['glob'],1,1)]) {
    p.feed(0,'List files.\n',()=>assert.fail('outside scope'));
  }
});

test('matching a scheduled lookup requires identical typed arguments and a successful command',()=>{
  const p=new StreamProbes(['read','grep','glob'],1,1,true);
  const ids:string[]=[];
  const raw='{"file_path":"file.txt","limit":30}';
  p.feed(0,'async read('+raw+')\nasync read('+raw+')\nasync grep({"pattern":"found"})\n',c=>ids.push(c.id));
  assert.equal(ids.length,2);
  const records=new Map([[ids[0]!,{status:'failed'}]]);
  assert.equal(p.claim('read',raw,records),undefined);
  records.set(ids[0]!,{status:'ok'});
  assert.equal(p.claim('read','{"file_path":"file.txt"}',records),undefined);
  assert.equal(p.claim('read','{"limit":30,"file_path":"file.txt"}',records),ids[0]);
  assert.equal(p.claim('read',raw,records),undefined);
  assert.doesNotMatch(p.feedback(records),/file\.txt/);
});

for (const mode of ['same','changed','answer','mixed']) test('adaptive native overlap '+mode,async t=>{
  const requests:StreamRequestOptions[]=[];
  const seen:string[]=[];
  const early=Promise.withResolvers<void>();
  const projection={prompt:'functions',tools:[{...tool,name:'read'},tool]};
  const driver=new SingleStreamDriver({
    toolsService:{getAll:()=>[tool]},
    programStep:async()=>({sdk,step:{},prompt:sdk,tools:[tool],projection,context:''}),
    async *stream(options){
      requests.push(options);
      if(requests.length===1){
        const text=mode==='same'||mode==='changed'?'async read({"file_path":"a.txt"})\n':'List files.\n';
        yield {type:'reasoning-delta',index:0,text};
        await setImmediate();
        assert.equal(seen.length,1);
        yield {type:'reasoning-delta',index:0,text:'more'};
        yield {type:'block-end',index:0,block:{type:'reasoning',text:text+'more'}};
        early.resolve();
        if(mode!=='answer'){
          yield {type:'block-end',index:1,block:{type:'tool-call',name:'read',id:'call_real',
            arguments:JSON.stringify({file_path:mode==='changed'?'b.txt':'a.txt'})}};
          yield {type:'finish',reason:{kind:'tool-calls'}};
          return;
        }
      }
      yield {type:'text-delta',index:1,text:'done'};
      yield {type:'finish',reason:{kind:'stop'}};
    },
    async executeTools(batch){
      const call=batch.calls[0]!;
      seen.push(call.id);
      if(seen.length===1)await early.promise;
      return {results:[{callId:call.id,result:{content:call.id==='call_real'?'second-data':'early-data'}}]};
    },
  },{mode:'a', model:'deepseek-v4.1-flash', provider:'offline',streamProbes:'adaptive',
      limits:{maxSteps:3,maxInputTokens:1_000_000}});
  t.after(()=>driver.dispose());
  driver.setAgent({session:{id:'test'}});
  driver.pushUserTask('check');
  const end=await driver.runTurn();
  assert.equal(end.kind,'completed');
  assert.equal(requests.length,mode==='answer'?1:2);
  assert.deepEqual(seen,mode==='same'||mode==='answer'?['probe-1-1-1']:['probe-1-1-1','call_real']);
  if(mode==='answer')return;
  const messages=requests[1]!.messages;
  const result=messages.filter(m=>m.role==='tool');
  assert.equal(result.length,1);
  assert.match(JSON.stringify(result),/call_real/);
  assert.match(JSON.stringify(result),mode==='same'?/early-data/:/second-data/);
  assert.equal(JSON.stringify(messages).split('early-data').length,2);
  assert.equal(messages.filter(m=>JSON.stringify(m).includes('observation read-ahead')).length,mode==='same'?0:1);
});

test('a compound clause can only schedule the fixed inventory, never the rest of the sentence',()=>{
  const p=new StreamProbes(['read','grep','glob'],1,1,true);
  const calls:string[]=[];
  p.feed(0,'inspect the workspace and run this.\n',c=>calls.push(JSON.parse(c.body!).code));
  assert.deepEqual(calls,['inspect(await tools.glob({"pattern":"*","path":"."}))']);
});

test('compound workspace requests can start before the following clause',()=>{
  for (const line of ['Let me start by inspecting the current directory and ', 'First, list files, then ', '先查看当前目录，']) {
    const p=new StreamProbes(['glob'],1,1,true), seen:string[]=[];
    for(const ch of line) p.feed(0,ch,c=>seen.push(c.id));
    assert.deepEqual(seen,['probe-1-1-1']);
    p.feed(0,'other independent work',()=>assert.fail());
    assert.equal(p.overlap.compound,1);
    assert.equal(p.overlap.atNative,0);
    assert.ok(p.overlap.laterContentChars>0);
  }
});

test('only a punctuated inventory can be completed at a native transition',()=>{
  for(const text of ['List files.','List files','List files in ../secret and ','async read({"file_path":"x"})',
      '@dsh.read["x"]!', 'Do not list files and ', 'List files.json and ']){
    const p=new StreamProbes(['glob','read'],1,1,true);
    const seen:string[]=[];
    p.feed(0,text,c=>seen.push(c.id));
    assert.equal(seen.length,0);
    p.beforeNative(c=>seen.push(c.id));
    p.beforeNative(()=>assert.fail('duplicate dispatch'));
    p.endBlock(0,()=>assert.fail('late confirmation'));
    assert.equal(seen.length,text==='List files.'?1:0);
    assert.equal(p.overlap.atNative,seen.length);
    assert.equal(p.overlap.laterContentChars,0);
  }
});
