import assert from 'node:assert/strict';
import { test } from 'node:test';
import { programActions, programWindow, recordProgram } from '../src/entry/commands/program-evidence.ts';
import { ExperimentBook, StepEvidence } from '../src/kernel/experiments.ts';
import { ReadPrefetch } from '../src/entry/context/read-prefetch.ts';

const id='call_a';
const call={type:'tool/call',data:{callId:id,turn:7,step:3,name:'run_code'}};
const result={type:'tool/result',data:{turn:7,step:3,message:{toolCallId:id}}};
const dispatch={type:'tool/ptc-dispatch',data:{rootCallId:id,parentCallId:id,subCallId:id+':ptc:1',
  name:'write',arguments:{file_path:'probe.py',content:'time.time() - time.time()'},isError:false}};
const trace=[call,dispatch,result];
const actions=programActions(trace,id,7,3)!;
const script='cmd /c "python probe.py < input.txt > out.txt"';

test('scoped program records use paired outer identities and reject incomplete or duplicated events',()=>{
  assert.equal(actions.length,1);
  assert.equal(programActions(trace,id,7,4),undefined);
  assert.equal(programActions(trace,id,8,3),undefined);
  assert.equal(programActions(trace.slice(1),id,7,3),undefined);
  assert.equal(programActions(trace.slice(0,2),id,7,3),undefined);
  assert.equal(programActions([call,dispatch,dispatch,result],id,7,3),undefined);
  for(const field of ['rootCallId','parentCallId']){
    const foreign={...dispatch,data:{...dispatch.data,[field]:'other'}};
    assert.equal(programActions([call,foreign,result],id,7,3),undefined);
    assert.deepEqual(programActions([call,foreign,dispatch,result],id,7,3),actions);
  }
  assert.equal(programActions([call,{...dispatch,type:'tool/ptc-dispatch-start'},result],id,7,3),undefined);
});

test('a million preceding events cost no scan and an unavailable session never delays completion',async()=>{
  const ranges:number[][]=[];
  const session={seq:1_000_000,readEvents:async(from:number,to:number)=>{ranges.push([from,to]);return trace}};
  const read=programWindow({session})!;
  session.seq+=trace.length;
  assert.deepEqual(await read(id,7,3),actions);
  session.seq+=200;
  assert.equal(await read(id,7,3),undefined);
  assert.deepEqual(ranges,[[1_000_000,1_000_003]]);
  assert.equal(programWindow({session:{snapshotEvents:()=>assert.fail('full scan')}}),undefined);
  for(const readEvents of [()=>Promise.reject(Error('not available')),()=>{throw Error('inactive')},()=>new Promise(()=>{})]){
    const session={seq:98,readEvents};
    const snapshot=programWindow({session})!;
    session.seq++;
    assert.equal(await snapshot(id,7,3),undefined);
  }
});

function sample(){
  const invalidated:(string|undefined)[]=[];
  const evidence=new StepEvidence(),book=new ExperimentBook();
  return {invalidated,input:{id,evidence,book,code:'inspect(1)',output:'ok',failed:false,
    invalidate(path?:string){ invalidated.push(path); }}};
}

test('committed writes stay committed if a later statement fails, denied writes do not',()=>{
  const {input,invalidated}=sample();
  recordProgram({...input,actions,failed:true});
  assert.deepEqual(invalidated,['probe.py']);
  assert.equal(input.evidence.programChanged,true);
  assert.equal(input.evidence.programWrites.get('probe.py'),id);
  assert.equal(input.book.executedScript(script,'0.125'),true);
  const denied=sample();
  recordProgram({...denied.input,actions:[{...actions[0]!,failed:true}]});
  assert.deepEqual(denied.invalidated,[]);
  assert.equal(denied.input.evidence.programChanged,false);
  assert.equal(denied.input.book.executedScript(script,'0.125'),false);
});

test('edits and patch paths expire script evidence without reclassifying an edit as a full rewrite',()=>{
  for(const change of [
    {name:'edit',args:{file_path:'probe.py'},failed:false},
    {name:'apply_patch',args:{},meta:{diffs:[{path:'C:/work/probe.py'},{path:'C:/work/probe.py'}]},failed:false},
    {name:'apply_patch',args:{},failed:false}
  ]){
    const {input,invalidated}=sample();
    input.book.noteScript('probe.py','time.time() - time.time()');
    recordProgram({...input,actions:[change]});
    assert.equal(invalidated.length,1);
    assert.equal(input.evidence.programWrites.size,0);
    assert.equal(input.evidence.programChanged,true);
    assert.equal(input.book.executedScript(script,'0.125'),false);
  }
});

test('Windows wrappers and Stopwatch require executed commands and successful measurements',()=>{
  const {input}=sample();
  input.book.noteScript('probe.py','time.time() - time.time()');
  for(const cmd of [script,"cmd.exe /d /s /c 'python .\\probe.py < input.txt'",'python ./probe.py'])
    assert.equal(input.book.executedScript(cmd,'0.14'),true);
  for(const cmd of ['cmd /c "echo python probe.py"','python probe.py && python two.py','cmd /c "python another.py"','echo 0.14'])
    assert.equal(input.book.executedScript(cmd,'0.14'),false);
  assert.equal(input.book.executedScript(script,'0.1\n[exit code: 1]'),false);
  const action={name:'pwsh',args:{command:'$s=[Diagnostics.Stopwatch]::StartNew(); $s.Elapsed.TotalSeconds'},failed:false};
  for(const [commands,ok] of [[[action],true],[[{...action,failed:true}],false],[[action,action],false],[actions,false]] as const){
    const evidence=new StepEvidence();
    recordProgram({...input,evidence,actions:commands,code:'// tools.pwsh({command:"Measure-Command"})',output:'0.11'});
    assert.equal(evidence.profile,ok);
  }
});

test('projected edits expire old state without consulting the session',()=>{
  const {input,invalidated}=sample();
  recordProgram({...input,request:{name:'edit',index:0,id,arguments:'{"file_path":"a.txt"}'}});
  assert.deepEqual(invalidated,['a.txt']);
  const cache=new Map([['a.txt','old-handle']]);
  const disk=new Map([['/repo/a.txt','old-sha']]);
  const stale:unknown[][]=[];
  const prefetch=new ReadPrefetch({
    memory:{writeHandleByPath:cache},bindings:{diskShaCache:disk},
    env:{files:{resolvePath:(p:string)=>'/repo/'+p}},
    settings:{values:{speculativePrefetch:{enabled:false}},obs:{invalidatePath:(...args:unknown[])=>stale.push(args)}}
  } as unknown as ConstructorParameters<typeof ReadPrefetch>[0]);
  prefetch.noteFileMutation('a.txt',false);
  assert.deepEqual(stale,[['/repo/a.txt',undefined]]);
  assert.equal(disk.size,0);
  assert.equal(cache.size,0);
});
