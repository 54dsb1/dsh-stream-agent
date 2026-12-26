import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import applyLoop, { SingleStreamDriver, type StreamRequestOptions } from '../src/entry/loop.ts';
import { resolveControlState, writePersistedControl } from '../src/entry/control-state.ts';
import { WorkspaceFiles } from '../src/entry/workspace-files.ts';
import { StreamRecovery } from '../src/entry/stream-recovery.ts';
import { TimingWindow, isTimingProbe } from '../src/kernel/progress.ts';

const model = 'deepseek-v4.1-flash';
const overlay = {mode: 'a', channel: 'standard', tier: 'standard', maxParallelToolCalls: 3,
  observationMaxChars: 8000, maxInputTokens: 1_000_000, compactionMode: 'fixed' as const,
  compactionHighWater: 0.35, compactionLowWater: 0.20,
  compactionGovernance: {enabled: true, modelWindows: {[model]: 1_000_000}}};
function temp(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-routing-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  return root;
}

test('mode owns both axes in the same layer, independent higher layers can override', t => {
  const dir = temp(t);
  const warnings: string[] = [];
  for (const [mode,channel,tier] of [['a','standard','light'],['B','standard','standard'],['c','code','standard']]) {
    const s = resolveControlState({mode,channel:'standard',tier:'deep'},dir,m=>warnings.push(m));
    assert.deepEqual([s.mode,s.channel,s.tier,s.channelSource,s.tierSource],[mode.toLowerCase(),channel,tier,'config','config']);
  }
  assert.equal(warnings.filter(m=>m.includes('channel/tier')).length,3);
  writePersistedControl({mode:'a',channel:'standard',tier:'light',lang:'en'},dir);
  assert.equal(resolveControlState({tier:'deep'},dir).mode,undefined);
  assert.equal(resolveControlState({mode:'balanced'},dir).mode,undefined);
  assert.equal(resolveControlState({lang:'zh'},dir).mode,'a');
  const old = process.env.STREAM_AGENT_MODE;
  try {
    process.env.STREAM_AGENT_MODE = 'b';
    assert.equal(resolveControlState({tier:'light'},dir).mode,undefined);
    assert.equal(resolveControlState(overlay,dir).mode,'a');
  } finally {
    if (old === undefined) delete process.env.STREAM_AGENT_MODE;
    else process.env.STREAM_AGENT_MODE = old;
  }
});

for (const [label,config] of [['old overlay',overlay], ['fresh profile',{}]] as const) {
  test(label+' uses the six R4 functions through the actual entry, with isolated model sources', async t => {
    const root = temp(t);
    const calls: StreamRequestOptions[] = [];
    const events = new Map<string,any[]>();
    let controls: any;
    const ctx = {
      llm: {async *stream(o: StreamRequestOptions) {
        calls.push(o);
        yield {type:'text-delta',index:0,text:'OK'};
        yield {type:'finish',reason:{kind:'stop'}};
      }},
      agents:{setFactory(){return ()=>{};}},
      sessions:{prepare(id:string) {
        const log: any[] = [];
        events.set(id,log);
        return {id,header:{id},append(type:string,data:unknown) {
          const event={type,data,seq:log.length};log.push(event);return event;
        },snapshotEvents:(from=0)=>log.slice(from)};
      }},
      tools:{execute:async()=>({results:[]})},
      logger:{warn(){}},
      provide(name:string,service:unknown){if (name==='streamAgentRuntime') controls=service;},
    };
    const h = applyLoop(ctx as never, {...config,stateDir:root,projectDir:root,shellTool:'streambash',persistFallback:false});
    t.after(()=>h.dispose());
    const make = async (id:string, selectedModel = model) => {
      const session = await h.factory.createAgent(ctx,{sessionId:id,agentOptions:{provider:id,model:selectedModel,reasoningEffort:'high'}});
      if (id !== 'alternate') t.after(()=>session.dispose());
      return session;
    };
    const a=(await make('p1')).agent, b=(await make('p2')).agent;
    for (const agent of [a,b]) agent.followup({role:'user',content:[{type:'text',text:'hello'}]});
    await Promise.all([a.whenIdle(),b.whenIdle()]);
    assert.equal(calls.length,2);
    for(const c of calls) {
      assert.deepEqual(c.tools?.map(v=>v.name),['read_file','write_file','edit_file','shell','grep','peek']);
      assert.equal(c.reasoningEffort,'high');
      assert.equal(c.maxTokens,undefined);
      assert.match(JSON.stringify(c.messages[0]),/Prefer a simple working approach early/);
      const event = events.get(c.provider)!.find(e=>e.type==='assistant/message');
      assert.equal(event.data.message.source.provider,c.provider);
    }
    const s = controls.status();
    assert.deepEqual([s.mode,s.tier,s.runtime.mode,s.runtime.transport,s.runtime.transportReason],['a','light','a','functions','auto-v4']);
    assert.equal(s.effective.maxInputTokens,1_000_000);
    if ('tier' in config) {
      assert.equal(s.runtime.compaction.highWater,0.35);
      assert.equal(controls.setMode('b').ok,false);
    } else {
      const alternate = await make('alternate','another-model');
      assert.equal(controls.status().runtime.transport,'tf-text');
      await alternate.dispose();
      assert.equal(controls.status().runtime.transport,'functions');
      assert.equal(controls.status().mode,'a');
      assert.equal(controls.setMode('b').ok,true);
      assert.equal(controls.status().runtime.mode,'a');
      await make('p3');
      assert.equal(controls.status().runtime.transport,'tf-text');
    }
  });
}

test('model changes select a matching prompt and schemas without carrying private replay across routes',async t=>{
  const root=temp(t);
  const requests:StreamRequestOptions[]=[];
  const driver=new SingleStreamDriver({
    async *stream(options) {requests.push(options);yield {type:'text-delta',text:'answer',index:0};yield {type:'finish',reason:{kind:'stop'}};},
    async executeTools(){return {results:[]};}
  },{...overlay,provider:'one',model,projectDir:root});
  t.after(()=>driver.dispose());
  for(const [provider,next,native] of [['one',model,true],['two',model,true],['three','other',false],['four',model,true]] as const){
    driver.applySelection({provider,model:next});
    driver.pushUserTask('question');
    assert.equal((await driver.runTurn()).kind,'completed');
    const req=requests.at(-1)!;
    assert.equal(req.provider,provider);
    assert.equal(req.tools?.length===6,native);
    assert.equal(JSON.stringify(req.messages[0]).includes('Use the provided functions'),native);
    assert.equal(driver.runtimeStatus().transport,native?'functions':'tf-text');
  }
  assert.equal(requests.length,4);
});

test('one recovery per turn separates transient servers, unsupported function schemas and fatal errors',()=>{
  for(const [code,status] of [['RATE_LIMIT',429],['SERVER',502],['UNKNOWN',503]] as const) {
    const r=new StreamRecovery();
    const finish={kind:'error' as const,failure:{code,status,message:'proxy upstream error'}};
    const m=r.interrupt(finish,true);
    assert.ok(m.retry && m.temporary && !m.rejectedTools);
    assert.equal(r.interrupt(finish,true).fault,'stream-error-exhausted');
  }
  assert.equal(new StreamRecovery().interrupt({kind:'error',failure:{code:'OTHER',status:401,message:'unauthorized'}},true).retry,false);
  assert.equal(new StreamRecovery().interrupt({kind:'error',code:'UNSUPPORTED_TOOLS'},true).rejectedTools,true);
  assert.equal(new StreamRecovery().interrupt({kind:'error',code:'UNSUPPORTED_TOOLS'},false).retry,false);
});

test('profiling advice requires repeated, successful numeric measurements and substantial reasoning',()=>{
  const cmd = "python - <<'PY'\nimport time\nt = time.perf_counter()\nprint(time.perf_counter() - t)\nPY";
  assert.equal(isTimingProbe(cmd,'0.02'),true);
  assert.equal(isTimingProbe(cmd,'no timing'),false);
  assert.equal(isTimingProbe('echo 0.02','0.02'),false);
  assert.equal(isTimingProbe("echo 'python -m timeit 0.02'",'0.02'),false);
  assert.equal(isTimingProbe('python -c "import time;print(time.time())"','0.02'),false);
  assert.equal(isTimingProbe('python -m timeit 1+1','0.02 usec per loop'),true);
  const a=new TimingWindow(), b=new TimingWindow();
  for(let i=0;i<20;i++) {
    assert.equal(!!a.observe(null,true,4096),i===3);
    assert.equal(b.observe(null,true,50),null);
  }
});

test('failed file replacement preserves both the original and the destination directory',t=>{
  const root=temp(t);
  const files=new WorkspaceFiles(root,false);
  writeFileSync(join(root,'a'),'new');
  mkdirSync(join(root,'b'));
  writeFileSync(join(root,'b','old'),'old');
  const cmd={id:'m',seq:1,name:'tf-mv' as const,attrs:{from:'a',to:'b',overwrite:'true'},depends_on:[]};
  assert.ok(files.localFsPrimitive(cmd).isError);
  assert.equal(readFileSync(join(root,'b','old'),'utf8'),'old');
  assert.equal(readFileSync(join(root,'a'),'utf8'),'new');
  cmd.attrs.to='b/old';
  assert.equal(files.localFsPrimitive(cmd).isError,undefined);
  assert.equal(readFileSync(join(root,'b','old'),'utf8'),'new');
});
