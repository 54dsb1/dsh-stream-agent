import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { NativeFeedback } from '../src/entry/native-feedback.ts';
import { programCalls } from '../src/entry/session/program-step.ts';
import { NativeRead } from '../src/entry/turn/native-read.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import type { StreamRequestOptions } from '../src/entry/stream-contracts.ts';

const tool = { name:'run_code', description:'program', parameters:{type:'object',properties:{}} };
const tools = ['read','grep','write','streambash','run_code'].map(name=>({...tool,name}));
const sdk = '\ntools.read: (args: {}) => Promise<string>\ntools.grep: (args: {}) => Promise<string>';
const path = '{"file_path":"file.txt","limit":30}';
const call = {id:'call_first',name:'read',index:1,arguments:path};

test('early reads require a scoped, declared projection, a real ID and complete bounded arguments',()=>{
  for (const input of [
    {...call,id:''},{...call,arguments:'{}'},{...call,arguments:path.slice(0,-1)},
    {...call,arguments:path+' !'},{...call,arguments:'{"file_path":"../bad"}'},
    {...call,arguments:'{"file_path":".env"}'}, {...call,arguments:'{"file_path":"C:/file"}'},
    {...call,arguments:'{"file_path":"x","limit":301}'},
    {...call,name:'run_code',arguments:'{"code":"inspect(await tools.read({}))"}'},
    {...call,name:'write',arguments:'{"file_path":"x","content":"secret"}'},
    {...call,name:'streambash',arguments:'{"command":"ls"}'},
    {...call,name:'grep',arguments:'{"pattern":"a","path":"../other"}'},
  ]) assert.equal(new NativeRead(sdk,tools).start(input,'delta'),undefined);
  assert.equal(new NativeRead('',tools).start(call,'delta'),undefined);
  assert.equal(new NativeRead(sdk,[tool]).start(call,'delta'),undefined);
  const read=new NativeRead(sdk,tools);
  assert.ok(read.start(call,'delta'));
  assert.equal(read.start(call,'block'),undefined);
  assert.ok(read.matches({...call,arguments:'{"limit":30,"file_path":"file.txt"}'}));
  assert.ok(!read.matches({...call,index:0}));
  assert.ok(!read.matches({...call,id:'call_second'}));
  assert.ok(!read.matches({...call,arguments:'{"file_path":"changed"}'}));
});

for(const mode of ['malformed-tail','tail-duplicate','tail-revised','delta','block','changed','denied','duplicate','error','write','grep','duplicate-id','truncated','cancel','empty-final','renamed','late-error']) {
  test('native argument streaming '+mode, async t=>{
    const requests:StreamRequestOptions[]=[];
    const invoked:string[]=[];
    let active=0,peak=0,partial=0,early=0;
    const release=Promise.withResolvers<void>();
    const first=mode==='grep'?{...call,name:'grep',arguments:'{"pattern":"hello","path":"."}'}:call;
    const driver=new SingleStreamDriver({
      toolsService:{getAll:()=>[tool]},
      programStep:async()=>({sdk,step:{},prompt:sdk,tools:[tool],projection:{prompt:'functions',tools},context:''}),
      async *stream(options) {
        requests.push(options);
        if(requests.length===1){
          yield {type:'reasoning-delta',index:0,text:'List files. \nasync read({"file_path":"x"})\n'};
          const {id,name}=first;
          if(mode!=='block') {
            for(const ch of first.arguments.slice(0,-1))
              yield {type:'tool-call-delta',index:1,id,name,argumentsDelta:ch};
            await setImmediate();
            partial=invoked.length;
            yield {type:'tool-call-delta',index:1,id,name,argumentsDelta:'}'};
          }
          await setImmediate();
          early=invoked.length;
          yield {type:'block-end',index:1,block:{type:'tool-call',id,name:mode==='renamed'?'streambash':name,arguments:mode==='tail-revised'?'{}':mode==='empty-final'?'':mode==='changed'?'{"file_path":"different.txt"}':first.arguments}};
          await setImmediate();
          if(mode==='cancel'){release.resolve();driver.cancel('test');}
          if(mode==='duplicate'||mode==='write'||mode==='duplicate-id'||mode==='changed') {
            const copy={type:'tool-call',id:mode==='duplicate-id'?id:'call_copy',name:'read',arguments:'{"limit":30,"file_path":"file.txt"}'};
            yield {type:'block-end',index:2,block:copy};
            yield {type:'block-end',index:3,block:{type:'tool-call',id:'call_write',name:'write',
              arguments:'{"file_path":"file.txt","content":"ok"}'}};
            if(mode==='write')yield {type:'block-end',index:4,block:{...copy,id:'call_after'}};
          }
          if (mode.startsWith('tail-') || mode==='malformed-tail') {
            yield {type:'block-end',index:2,block:{type:'tool-call',id:'call_write',name:'write',
              arguments:'{"file_path":"file.txt","content":"do not execute"}'}};
            yield {type:'block-end',index:3,block:{type:'tool-call',id:mode==='tail-duplicate'?id:'call_invalid',
              name:'read',arguments:'{"file_path":"private-tail","offset":0}'}};
          }
          if (mode === 'late-error') setImmediate().then(() => release.resolve());
          else release.resolve();
          yield {type:'finish',reason:mode==='error'||mode==='late-error'?{kind:'error',code:'TRANSPORT'}:mode==='truncated'?{kind:'max-tokens'}:{kind:'tool-calls'}};
          return;
        }
        yield {type:'text-delta',index:0,text:'done'};
        yield {type:'finish',reason:{kind:'stop'}};
      },
      async executeTools(batch){
        const cmd=batch.calls[0]!;
        invoked.push(cmd.id);
        active++;peak=Math.max(peak,active);
        await release.promise;
        active--;
        return {results:[{callId:cmd.id,result:{content:mode==='denied'?'permission denied':'data-for-'+cmd.id,isError:mode==='denied'}}]};
      },
    },{mode:'a',provider:'offline',model:'deepseek-v4.1-flash',streamProbes:'native',limits:{maxSteps:3,maxInputTokens:1_000_000}});
    t.after(()=>driver.dispose());
    driver.setAgent({session:{id:'test'}});
    driver.pushUserTask('look up');
    const result=await driver.runTurn();
    assert.equal(partial,0);
    assert.equal(early,mode==='block'?0:1);
    assert.equal(peak,1);
    assert.deepEqual(invoked,mode==='write'?['call_first','call_write','call_after']:mode==='duplicate'?['call_first','call_write']:['call_first']);
    if(mode==='cancel'){assert.equal(result.kind,'aborted');return}
    assert.equal(requests.length,2);
    assert.doesNotMatch(JSON.stringify(requests[0]!.messages),/Read-ahead during reasoning/);
    const messages=requests[1]!.messages;
    const returned=messages.filter(x=>x.role==='tool');
    if(mode==='malformed-tail') {
      assert.equal(result.kind,'completed');
      assert.equal(returned.length,0);
      const history=JSON.stringify(messages);
      assert.equal(history.split('data-for-call_first').length,2);
      assert.match(history,/missing action separately/);
      assert.doesNotMatch(history,/private-tail|do not execute|async read|replayState/);
      return;
    }
    if(['tail-revised','tail-duplicate','changed','error','duplicate-id','truncated','empty-final','renamed','late-error'].includes(mode)){
      assert.equal(returned.length,0);
      assert.doesNotMatch(JSON.stringify(messages),/data-for-call_first/);
      return;
    }
    assert.equal(result.kind,'completed');
    assert.deepEqual(returned.map(m=>(m as {toolCallId?:string}).toolCallId),
      mode==='write'?['call_first','call_copy','call_write','call_after']:mode==='duplicate'?['call_first','call_copy','call_write']:['call_first']);
    if(mode==='denied')assert.match(JSON.stringify(returned),/permission denied/);
    else assert.match(JSON.stringify(returned[0]),/data-for-call_first/);
    if(mode==='duplicate'||mode==='write')assert.match(JSON.stringify(returned[1]),/data-for-call_first/);
    if(mode==='write')assert.match(JSON.stringify(returned[3]),/data-for-call_after/);
  });
}

const fullSdk=sdk+'\ntools.glob: (args: {}) => Promise<string>';
const fullTools=[...tools,{...tool,name:'glob'}];
const program=(code:string)=>({...call,name:'run_code',arguments:JSON.stringify({code,description:'lookup'})});

test('one literal inspect is converted to data, no dynamic programs run early',()=>{
  for(const code of [
    "inspect(await tools.read({file_path:'file.txt',limit:30}));",
    ' inspect( await tools.read( { "file_path": "file.txt", limit: 30 } ) ) ',
  ]){
    const h=new NativeRead(fullSdk,fullTools);
    const first=h.start(program(code),'delta');
    assert.equal(JSON.parse(first!.cmd.body!).code,'inspect(await tools.read('+path+'))');
    assert.ok(h.matches(program(code)));
    assert.ok(!h.matches(program(code+'; inspect(1)')));
  }
  for (const inner of [
    "file_path:'../x'", "file_path:'.env'", "file_path:'file.txt',__proto__:1", "file_path:'a',file_path:'b'",
    "file_path:fn()", 'file_path:path', 'file_path:\x60a\x60', 'file_path:"x"+v', "file_path:'a',...other",
    "file_path:'a',offset:01", "file_path:'a',limit:4.5", "file_path:'x',getter:2"
  ]) assert.equal(new NativeRead(fullSdk,fullTools).start(program('inspect(await tools.read({'+inner+'}))'),'delta'),undefined);
  for (const code of [
    'inspect(await tools.glob({pattern:"*"})); inspect(2)', 'inspect(await tools.write({file_path:"x"}))',
    'if (false) inspect(await tools.read({file_path:"x"}))', 'inspect(await tools.read({file_path:"x"})); // ok',
    'inspect(await tools.read({file_path:"x"}).lines)', 'inspect(await tools.glob({pattern:"../*"}))'
  ])assert.equal(new NativeRead(fullSdk,fullTools).start(program(code),'delta'),undefined);
  const injected=new NativeRead(fullSdk,fullTools).start(program('inspect(await tools.read({file_path:"a\\u0022"}))'),'delta');
  assert.equal(injected,undefined);
});

test('a read prefix never queues behind a pending or failed PTC owner, or crosses a write',()=>{
  const h=new NativeRead(fullSdk,fullTools);
  const other={...call,id:'next',index:2,arguments:'{"file_path":"two.txt"}'};
  const write={...call,name:'write',id:'w',arguments:'{"file_path":"dest","content":"x"}',index:2};
  assert.ok(h.advance([call],'delta',()=>undefined));
  for(const s of ['pending','dispatched','failed','rejected'])
    assert.equal(h.advance([call,other],'delta',id=>id===call.id?s:undefined),undefined);
  assert.equal(h.advance([call,write,{...other,index:3}],'delta',id=>id===call.id?'ok':undefined),undefined);
  assert.deepEqual(h.advance([call,other],'delta',id=>id===call.id?'ok':undefined)?.cmd.depends_on,[call.id]);
  assert.ok(h.matchesBatch([call,other]));
  assert.ok(!h.matchesBatch([other]));
  assert.ok(!h.matchesBatch([call,{...other,arguments:path}]));
});

test('native prefix runs during generation and A B A uses two executions with three paired results',async t=>{
  const wire:StreamRequestOptions[]=[];
  const seen:string[]=[];
  let launched:string[]=[];
  const driver=new SingleStreamDriver({
    toolsService:{getAll:()=>[tool]},
    programStep:async()=>({sdk:fullSdk,step:{},prompt:fullSdk,tools:[tool],projection:{prompt:'functions',tools:fullTools},context:''}),
    async *stream(o) {
      wire.push(o);
      if(wire.length===1){
        for(const [i,c] of [program("inspect(await tools.read({file_path:'file.txt',limit:30}))"),
          {...call,name:'glob',id:'list',arguments:'{"pattern":"*.txt"}'},{...call,id:'copy'}].entries()){
          const {id,name,arguments:args}=c;
          yield {type:'tool-call-delta',index:i,id,name,argumentsDelta:args};
          await setImmediate();
          yield {type:'block-end',index:i,block:{type:'tool-call',id,name,arguments:args}};
        }
        launched=seen.slice();
        yield {type:'finish',reason:{kind:'tool-calls'}};
        return;
      }
      yield {type:'text-delta',index:0,text:'done'};
      yield {type:'finish',reason:{kind:'stop'}};
    },
    async executeTools({calls}){
      seen.push(calls[0]!.id);
      return {results:[{callId:calls[0]!.id,result:{content:'data-'+calls[0]!.id}}]};
    }
  },{mode:'a',provider:'offline',model:'deepseek-v4.1-flash',streamProbes:'native',limits:{maxSteps:3,maxInputTokens:1_000_000}});
  t.after(()=>driver.dispose());
  driver.setAgent({session:{id:'test'}});
  driver.pushUserTask('look up');
  assert.equal((await driver.runTurn()).kind,'completed');
  assert.deepEqual(launched,['call_first','list']);
  assert.deepEqual(seen,launched);
  const messages=wire[1]!.messages.filter(x=>x.role==='tool');
  assert.deepEqual(messages.map(x=>(x as {toolCallId?:string}).toolCallId),['call_first','list','copy']);
  assert.match(JSON.stringify(messages[2]),/data-call_first/);
});

test('fully qualified reads need an explicit host root, without modifying request paths',()=>{
  for(const [root,path,ok] of [
    ['D:\\project','D:/project/src/a.ts',true], ['D:/project','D:\\project\\a.ts',true],
    ['/work/repo','/work/repo/a',true], ['/work/repo','/work/repo2/a',false],
    ['/work/repo','/work/repo/../passwd',false], ['/work/repo','/work/repo/.env',false],
    ['D:/project','D:/project/.env',false], ['D:/project','D:/project/.. /other',false],
    ['D:/project','D:/project/./other',false], ['D:/project','D:/project/CON',false],
    ['D:/project','D:/project/data:stream',false],['D:/project','D:/project2/a',false],
    ['D:/project','\\\\server\\project\\file',false],['D:/project','E:/project/file',false],
    [undefined,'C:/cwd/file',false],
  ] as const){
    const r=new NativeRead(fullSdk,fullTools,root);
    const args=JSON.stringify({file_path:path});
    const early=r.start({...call,arguments:args},'delta');
    assert.equal(!!early,ok,path);
    if(early)assert.equal(JSON.parse(early.cmd.body!).code,'inspect(await tools.read('+args+'))');
  }
});

for(const mode of ['ready','abort','deny','closed'])test('native owner wakeup '+mode,async t=>{
  const seen:string[]=[];
  const release=Promise.withResolvers<void>();
  const requests:StreamRequestOptions[]=[];
  let beforeFinish:string[]=[];
  const driver=new SingleStreamDriver({
    toolsService:{getAll:()=>[tool]},
    programStep:async()=>({sdk,step:{},prompt:sdk,tools:[tool],projection:{prompt:'functions',tools},context:''}),
    async *stream(o){
      requests.push(o);
      if(requests.length===1){
        for(let i=0;i<3;i++){
          const args=JSON.stringify({file_path:'sample.txt',offset:1+i*20,limit:20});
          yield {type:'tool-call-delta',index:i,id:'read'+i,name:'read',argumentsDelta:args};
        }
        await setImmediate();
        if(mode==='abort')driver.cancel('test cancellation');
        if(mode==='closed'){
          setImmediate().then(()=>release.resolve());
        }else{
          release.resolve();
          for(let i=0;i<8&&seen.length<3;i++)await setImmediate();
        }
        beforeFinish=seen.slice();
        yield {type:'finish',reason:{kind:'tool-calls'}};
        return;
      }
      yield {type:'text-delta',index:0,text:'done'};
      yield {type:'finish',reason:{kind:'stop'}};
    },
    async executeTools({calls}){
      const id=calls[0]!.id;
      seen.push(id);
      if(id==='read0')await release.promise;
      return {results:[{callId:id,result:{content:mode==='deny'?'permission denied':id,isError:mode==='deny'}}]};
    },
  },{mode:'a',provider:'offline',model:'deepseek-v4.1-flash',streamProbes:'native',limits:{maxSteps:3,maxInputTokens:1_000_000}});
  t.after(()=>driver.dispose());
  driver.setAgent({session:{id:'test'}});
  driver.pushUserTask('look up');
  const result=await driver.runTurn();
  if(mode==='abort'){
    assert.equal(result.kind,'aborted');
    assert.deepEqual(seen,['read0']);
    return;
  }
  assert.equal(result.kind,'completed');
  assert.deepEqual(beforeFinish,mode==='ready'?['read0','read1','read2']:['read0']);
  assert.deepEqual(seen,mode==='deny'?['read0']:['read0','read1','read2']);
  assert.equal(requests[1]!.messages.filter(m=>m.role==='tool').length,3);
});

test('speculation requires unambiguous JSON and the host program description',()=>{
  const h=new NativeRead(fullSdk,fullTools);
  const code='inspect(await tools.read({file_path:"file.txt"}))';
  for (const raw of ['{"file_path":"one","file_path":"two"}','{"file_path":"one","file_\\u0070ath":"two"}'])
    assert.equal(h.start({...call,arguments:raw},'delta'),undefined);
  for(const raw of [JSON.stringify({code}),JSON.stringify({code,description:'   '}),
      '{"code":"a","code":'+JSON.stringify(code)+',"description":"lookup"}']) {
    assert.equal(h.start({...program(code),arguments:raw},'block'),undefined);
  }
  const early=h.start(program(code),'delta');
  assert.equal(JSON.parse(early!.cmd.body!).description,'lookup');
});

test('native search preserves include and workspace scope, without crossing the workspace',()=>{
  const run=(name:string,args:object)=>new NativeRead(fullSdk,fullTools,'D:/repo')
    .start({...call,name,arguments:JSON.stringify(args)},'delta');
  const args={pattern:'todo',path:'D:/repo/src',include:'*.ts'};
  const grep=run('grep',args);
  assert.equal(JSON.parse(grep!.cmd.body!).code,'inspect(await tools.grep('+JSON.stringify(args)+'))');
  assert.ok(run('glob',{pattern:'*.ts',path:'D:/repo/src'}));
  assert.equal(run('glob',args),undefined);
  for(const bad of [{path:'D:/repo2/src'},{path:'D:/repo/..'},{include:'../*.ts'},{include:'.env'}])
    assert.equal(run('grep',{...args,...bad}),undefined);
});

test('lead, overlap and time remaining are distinct, including early completion and interruption',()=>{
  const h=new NativeRead(fullSdk,fullTools);
  assert.ok(h.start(call,'delta'));
  const start=10;
  for (const [end,overlap,wait,settled] of [[20,10,0,1],[75,40,25,0],[50,40,0,1]] as const) {
    const data=h.summary(50,new Map([[call.id,{nativeInterval:{start,end}}]]))!;
    assert.deepEqual([data.leadMs,data.overlapMs,data.waitMs,data.settled],[40,overlap,wait,settled]);
    assert.equal(data.matched,0);
    assert.doesNotMatch(JSON.stringify(data),/file.txt|call_first/);
  }
  assert.equal(h.summary(50,new Map())!.overlapMs,0);
});

test('aliases reference only an earlier successful long result, retaining every error and ID',()=>{
  const calls=programCalls([call,{...call,id:'copy',index:2}],tools)!;
  const body='unique-visible-result '.repeat(110);
  for(const status of ['ok','failed']){
    const f=new NativeFeedback({calls,results:new Map([[call.id,body]]),blocks:[]},undefined,new Map([['copy',call.id]]));
    const result=f.finish(new Map([[call.id,{status}]]),new Map(),new Map(),{added:[],changed:[],stale:[]},[]).results;
    assert.equal(result.length,2);
    assert.equal(result[0]!.text,body);
    assert.equal(result[1]!.error,status!=='ok');
    if(status==='ok'){
      assert.match(result[1]!.text,/call_first/);
      assert.ok(result[1]!.text.length<100);
    }else assert.equal(result[1]!.text,body);
  }
});

for (const scenario of ['separate','consecutive','partial','disabled','limit','generic']) {
  test('projected gateway failure '+scenario, async t=>{
    const gateway={kind:'error',failure:{code:'SERVER',message:'502: RemoteDisconnected'}} as const;
    const requests:StreamRequestOptions[]=[];
    const ran:string[]=[];
    const driver=new SingleStreamDriver({
      toolsService:{getAll:()=>[tool]},
      programStep:async()=>({sdk,step:{},prompt:sdk,tools:[tool],projection:{prompt:'functions',tools},context:''}),
      async *stream(options) {
        requests.push(options);
        const n=requests.length;
        if(n===1||n===3||n===5||scenario==='consecutive') {
          if(n===3&&scenario==='partial')yield {type:'reasoning-delta',index:0,text:'pending'};
          yield {type:'usage',usage:{inputTokens:0,outputTokens:0}};
          yield {type:'finish',reason:n===3&&scenario==='generic'?{kind:'error',code:'EMPTY_RESPONSE'}:gateway};
        } else if(n===2||n===4&&scenario==='limit') {
          yield {type:'block-end',index:1,block:{type:'tool-call',id:'write_'+n,name:'write',arguments:'{"file_path":"x","content":"ok"}'}};
          yield {type:'finish',reason:{kind:'tool-calls'}};
        } else {
          yield {type:'text-delta',index:0,text:'ok'};
          yield {type:'finish',reason:{kind:'stop'}};
        }
      },
      async executeTools(batch){
        const id=batch.calls[0]!.id;
        ran.push(id);
        return {results:[{callId:id,result:{content:'written',isError:false}}]};
      }
    },{mode:'a',provider:'offline',model:'deepseek-v4.1-flash',streamProbes:'native',
      limits:{maxSteps:6,maxInputTokens:1_000_000,maxRetries:scenario==='disabled'?0:2,retryBackoffMs:0}});
    t.after(()=>driver.dispose());
    driver.setAgent({session:{id:'test'}});
    driver.pushUserTask('write');
    const result=await driver.runTurn();
    assert.equal(result.kind,scenario==='separate'?'completed':'error');
    const counts:Record<string,number>={disabled:1,consecutive:2,partial:3,generic:3,limit:5,separate:4};
    assert.equal(requests.length,counts[scenario]);
    assert.deepEqual(ran,scenario==='limit'?['write_2','write_4']:requests.length>=3?['write_2']:[]);
    if(scenario==='separate') {
      assert.deepEqual(requests[2]!.messages,requests[3]!.messages);
      assert.deepEqual(requests[2]!.tools,requests[3]!.tools);
    }
  });
}

for (const [statuses, limit, attempts, expected] of [
  [[429, 502], 2, 3, 'completed'],
  [[502, 429], 2, 3, 'completed'],
  [[429, 429], 2, 2, 'error'],
  [[502, 504], 2, 2, 'error'],
  [[429, 502, 429], 4, 3, 'error'],
  [[429, 502], 1, 2, 'error'],
  [[429], 0, 1, 'error'],
] as const) {
  test('native setup ' + statuses.join('/') + ' shares a limit of ' + limit, async t => {
    const requests: StreamRequestOptions[] = [];
    let writes = 0;
    const driver = new SingleStreamDriver({
      toolsService: { getAll: () => [tool] },
      programStep: async () => ({ sdk, step: {}, prompt: sdk, tools: [tool], projection: { prompt: 'functions', tools }, context: '' }),
      async *stream(options) {
        const n = requests.push(options);
        const status = statuses[n - 2];
        if (n === 1) {
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'write_once', name: 'write',
            arguments: '{"file_path":"x","content":"ok"}' } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
        } else if (status) {
          yield { type: 'finish', reason: { kind: 'error', failure: {
            code: status === 429 ? 'RATE_LIMIT' : 'SERVER', message: status + ': disconnected',
          } } };
        } else {
          yield { type: 'text-delta', index: 0, text: 'ok' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      },
      async executeTools(batch) {
        writes++;
        return { results: [{ callId: batch.calls[0]!.id, result: { content: 'written', isError: false } }] };
      },
    }, { mode: 'a', provider: 'offline', model: 'deepseek-v4.1-flash', streamProbes: 'native',
      limits: { maxSteps: 6, maxInputTokens: 1_000_000, maxRetries: limit, retryBackoffMs: 0 } });
    t.after(() => driver.dispose());
    driver.setAgent({ session: { id: 'test' } });
    driver.pushUserTask('write');
    assert.equal((await driver.runTurn()).kind, expected);
    assert.equal(writes, 1);
    assert.equal(requests.length, 1 + attempts);
    for (const attempt of requests.slice(2)) {
      assert.deepEqual(attempt.messages, requests[1]!.messages);
      assert.deepEqual(attempt.tools, requests[1]!.tools);
    }
  });
}
