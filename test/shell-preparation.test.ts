import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { programCalls } from '../src/entry/session/program-step.ts';
import { ShellPreparation } from '../src/entry/session/shell-preparation.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import type { StreamRequestOptions } from '../src/entry/stream-contracts.ts';

const tool = { name:'run_code', description:'program', parameters:{type:'object',properties:{}} };
const tools = ['read','streambash','write','run_code'].map(name=>({...tool,name}));
const sdk = '\ntools.read: (args: {}) => Promise<string>\ntools.streambash: (args: {}) => Promise<string>';
const call = {index:1,id:'shell1',name:'streambash',arguments:JSON.stringify({command:'printf "x:y" > new.txt'})};

test('shell preparation reuses the exact validated arguments only for the captured step',()=>{
  const stage = new ShellPreparation(tools);
  stage.prepare({...call, arguments:'{"command":"echo }'});
  assert.equal(stage.summary(100),undefined);
  stage.prepare(call);
  for (const delta of [{id:'new'}, {name:'read'}, {arguments:call.arguments+' '}, {index:2}]) {
    assert.equal(stage.reuse({...call,...delta},tools),undefined);
  }
  assert.equal(stage.reuse(call,[...tools]),undefined);
  assert.equal(programCalls([call],[],stage),null);
  const write={name:'write',arguments:'{"file_path":"script","content":"ok"}',id:'write1',index:0};
  assert.deepEqual(programCalls([write,call],tools,stage),programCalls([write,call],tools));
  assert.equal(stage.summary(performance.now())?.reused,1);
  assert.doesNotMatch(JSON.stringify(stage.summary(performance.now())),/printf|new\.txt|shell1/);
});

test('DSH may compact JSON separators without changing a byte inside the shell script',()=>{
  const raw = { ...call, arguments:'{"command": "echo a  b"}' };
  const stage=new ShellPreparation(tools);
  stage.prepare(raw);
  const compact={...call,arguments:'{"command":"echo a  b"}'};
  assert.equal(stage.reuse({...call,arguments:'{"command":"echo a b"}'},tools),undefined);
  assert.equal(stage.reuse({...call,arguments:'{"command":"echo a  b","command":"echo a  b"}'},tools),undefined);
  assert.deepEqual(programCalls([compact],tools,stage),programCalls([compact],tools));
  assert.equal(stage.summary(performance.now())?.reused,1);
});

test('ambiguous shortcuts never reach the final program even after a clean initial fragment',()=>{
  const stage = new ShellPreparation(tools);
  stage.prepare(call);
  for(const raw of ['{"command":"ls","command":"pwd"}','{"command":"ls","comm\\u0061nd":"pwd"}',
    '{"command":"ls","extra":true}','{"command":""}','{"command":"\\u0000"}','[]','null','{}','']) {
    assert.equal(programCalls([{...call,arguments:raw}],tools,stage),null);
  }
  assert.equal(programCalls([call,{...call,index:2}],tools,stage),null);
  const big={...call,arguments:JSON.stringify({command:'echo '+'"x":\\'.repeat(45000)})};
  const limited=new ShellPreparation(tools);
  limited.prepare(big);
  assert.equal(limited.summary(999),undefined);
  assert.ok(programCalls([big],tools,limited));
  for(let i=0;i<17;i++)limited.prepare({...call,arguments:'{"command":"}'});
  limited.prepare(call);
  assert.equal(limited.summary(999),undefined);
  assert.ok(programCalls([call],tools,limited));
});

for (const mode of ['normal','corrected','invalid','error','cancel','truncated','big','denied','other']) {
  test('streaming shell waits for final approval of the batch: '+mode,async t=>{
    const dir = mkdtempSync(join(tmpdir(),'dsh-prep-'));
    const wire:StreamRequestOptions[]=[];
    const executed:string[]=[];
    const notes:Array<Record<string,unknown>>=[];
    let premature=false,open=false;
    const driver=new SingleStreamDriver({
      toolsService:{getAll:()=>[tool]},
      programStep:async()=>({sdk,step:{},prompt:sdk,tools:[tool],projection:{prompt:'functions',tools},context:''}),
      async *stream(options) {
        wire.push(options);
        const i=wire.length;
        if(i>(mode==='big'?2:1)){
          yield {type:'text-delta',index:0,text:'done'};
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        open=true;
        const {index,name}=call,id='command'+i;
        const raw=i===1?call.arguments:'{"command":"ls"}';
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:raw.slice(0,-1)};
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:'}'};
        await setImmediate();
        const args=mode==='corrected'?'{"command":"pwd"}':raw;
        yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:args}};
        if(mode==='invalid')yield {type:'block-end',index:2,block:{type:'tool-call',name:'read',id:'bad',arguments:'{}'}};
        if(mode==='cancel') driver.cancel('test');
        await setImmediate();
        open=false;
        yield {type:'finish',reason:mode==='error'?{kind:'error',code:'SERVER'}:mode==='truncated'?{kind:'max-tokens'}:{kind:'tool-calls'}};
      },
      async executeTools(batch) {
        premature ||= open;
        const c=batch.calls[0]!;
        executed.push(JSON.parse(c.arguments).code);
        const content=mode==='big'?'visible '+c.id+'\n'+('result line\n'.repeat(950)):'result';
        return {results:[{callId:c.id,result:{content,isError:mode==='denied'}}]};
      },
    },{projectDir:dir,mode:'a',provider:'offline',model:'deepseek-v4.1-flash',streamProbes:mode==='other'?false:'native',limits:{maxSteps:4,maxInputTokens:1_000_000}});
    t.after(()=>{driver.dispose();rmSync(dir,{recursive:true,force:true})});
    driver.setAgent({session:{id:'offline'}});
    driver.attachLedger({record:(_,data)=>notes.push(data as Record<string,unknown>)});
    driver.pushUserTask('use shell');
    await driver.runTurn();
    assert.equal(premature,false);
    const staged=notes.filter(d=>d.note==='shell-preparation');
    if(['invalid','error','cancel','truncated'].includes(mode)){
      assert.deepEqual(executed,[]);
      assert.ok(!staged.some(d=>d.accepted));
      return;
    }
    assert.equal(executed.length,mode==='big'?2:1);
    if(mode==='other')assert.equal(staged.length,0);
    else {
      assert.equal(staged[0]?.accepted,true);
      assert.equal(staged[0]?.reused,mode==='corrected'?0:1);
    }
    if(mode==='corrected')assert.deepEqual(executed,['inspect(await tools.streambash({"command":"pwd"}))']);
    if(mode==='denied')assert.ok(wire[1]?.messages.some(m=>m.role==='tool'&&m.isError));
    if(mode==='big'){
      assert.equal(notes.filter(d=>d.cause==='tool-result-stored').length,2);
      assert.equal(notes.filter(d=>d.note==='large-observation-context').length,1);
      assert.match(JSON.stringify(wire[2]?.messages),/筛选或聚合/);
    }
  });
}
