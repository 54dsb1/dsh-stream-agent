import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {malformedCloserNudge} from '../dist/entry/loop.js';

const root=fs.mkdtempSync(join(tmpdir(),'dsh-071-'));
const cwd=process.cwd();
process.chdir(root);
test.after(()=>{process.chdir(cwd);fs.rmSync(root,{recursive:true,force:true})});

import {SingleStreamDriver as Driver} from '../dist/entry/loop.js';
async function run(task,steps,config={},tool=()=>({content:'ok'})){
 let calls=[],events=[];
 let d=new Driver({async *stream(o){
 calls.push(o);let t=calls.length<=steps.length?steps[calls.length-1]:'done';
 if(typeof t==='function')t=await t(o);
 if(o.signal.aborted){yield {type:'finish',reason:{kind:'aborted'}};return}
 if(Array.isArray(t)){yield {type:'reasoning-delta',text:'thinking',index:0};t=await t[0](o)}
 yield {type:t===null?'reasoning-delta':'text-delta',index:0,text:t??'plan'};
 yield {type:'finish',reason:{kind:'stop'}}},
 async executeTools(i){return {results:[{result:await tool(i)}]}}},
 {provider:'mock',model:'test',mode:'a',review:false,finalCheck:false,writeReceiptReentry:false,maxSteps:8,...config});
 d.attachLedger({record:(k,v)=>events.push([k,v])});
 d.pushUserTask(task);let result=await d.runTurn();let snap=d.snapshot();let faults=snap.records.filter(r=>r.kind==='fault').map(r=>r.fault);return {result,calls,events,snap,faults,d}}

const task='根据 input.xlsx 生成 output.xlsx';
const write=(p='output.xlsx')=>'<tf-write path="'+p+'" id="w1">ok</tf-write>';
const bash=(i,cmd='echo '+i)=>'<tf-bash cmd="'+cmd+'" id="b'+i+'"/>';
const done='已完成全部要求。';
function assertMissing(x) {
 assert.equal(x.result.kind,'completed');
 for(const fault of ['delivery-missing','fallback-final','delivery-missing-eval-complete']) assert.ok(x.faults.includes(fault),fault);
 assert.ok(x.events.some(([,v])=>v.reason==='completed' && v.deliveryReady===false));
}
test('strict mode still blocks missing files',async()=>{
 const x=await run(task,[bash(0),done,done,done],{mode:'b',deliveryFileReminderCap:1});
 assert.equal(x.result.kind,'blocked');
 assert.ok(x.faults.includes('delivery-missing'));
 assert.ok(!x.faults.includes('delivery-missing-eval-complete'));
});
test('evaluation mode with cap one records missing after one reminder',async()=>{
 const x=await run(task,[done,done],{deliveryFileReminderCap:1});
 assert.equal(x.calls.length,2);
 assertMissing(x);
 assert.deepEqual(x.faults.slice(0,2),['delivery-file-reminder','delivery-missing']);
});
test('explicit final cannot bypass missing delivery',async()=>{
 const x=await run(task,['<tf-final id="f" summary="done"/>','done'],{deliveryFileReminderCap:1});
 assertMissing(x);
});
test('helper receipt does not compete with delivery reminder',async()=>{
 const x=await run(task,[write('helper.py'),done,done],{deliveryFileReminderCap:1});
 assert.equal(x.calls.length,3);
 assertMissing(x);
 assert.doesNotMatch(JSON.stringify(x.calls[1]),/tf-stream:delivery-check/);
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,1);
});
test('a valid file on recovery closes without another request',async()=>{
 const x=await run(task,[null,write()],{},()=>{fs.writeFileSync('output.xlsx','data');return {content:'written'}});
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,2);
});
test('pre-existing file, wrong path, missing second file and placeholder cannot pass',async()=>{
 fs.writeFileSync('output.xlsx','prior');
 assertMissing(await run(task,[done,done],{deliveryFileReminderCap:1}));
 fs.mkdirSync('sub');
 for(const [request,path,data] of [[task,'sub/output.xlsx','ok'],['生成 output.xlsx 和 notes.txt','output.xlsx','valid'],[task,'output.xlsx','  ']]){
 const x=await run(request,[write(path),done,done],{deliveryFileReminderCap:1},()=>{fs.writeFileSync(path,data);return {content:'written'}});
 assertMissing(x);
 }
});
test('read-only question does not require file mutation',async()=>{
 for(const t of ['请解释 report.md','Read output.xlsx and summarize it','不要生成 output.xlsx，请解释思路']){
 const x=await run(t,['The report lists three changes.']);
 assert.equal(x.calls.length,1); assert.equal(x.result.kind,'completed');
 }
});
test('failed script attempt is not called unrun',async()=>{
 const x=await run(task,[write('brute.py')+'<tf-bash cmd="python brute.py" id="b1" depends_on="w1"/>',done,done],{},i=>
 i.calls[0].id==='b1'?{isError:true,content:'exit 124 timed out'}:{content:'ok'});
 assert.ok(!x.faults.includes('script-run-nudge'));
 assert.ok(x.events.some(([,v])=>v.fault==='shell-execution-failed'));
});
test('escaped double quote guidance is injected once',async()=>{
 const x=await run('calculate',[1,2].map(i=>bash(i,String.raw`python -c \"print(9)\"`)).concat(done),{},()=>({isError:true,content:"unexpected '('"}));
 assert.equal(x.faults.filter(f=>f==='shell-quoting-guidance').length,1);
 assert.equal(x.snap.records.filter(r=>r.kind==='command'&&r.detail?.includes('单行用')).length,1);
});
test('malformed write guidance scopes replay to unexecuted commands',()=>{
 assert.match(malformedCloserNudge('</tf-write x>'),/没有落盘.*未占用 id.*勿重放/);
});
test('short duplicates fold, changes survive, originals remain readable',async()=>{
 const data='内容测试abc'.repeat(70);
 let i=0;
 const x=await run('compare',[bash(1),bash(2),bash(3),done],{},()=>({content:++i===3?'changed'+data:data}));
 const hits=x.events.filter(([,v])=>v.cause==='repeat-observation');
 assert.equal(hits.length,1);
 assert.ok(hits[0][1].savedChars>350);
 assert.match(JSON.stringify(x.calls.at(-1)),/changed/);
 assert.ok(x.d.peekHandle(hits[0][1].handle)?.includes(data));
});
const wait=ms=>()=>new Promise(r=>setTimeout(()=>r(done),ms));
test('queueing is allowed longer than a midstream gap',async()=>{
 const x=await run('summarize',[wait(40)],{streamFirstTokenTimeoutMs:500,streamIdleTimeoutMs:10});
 assert.equal(x.calls.length,1);assert.equal(x.result.kind,'completed');
});
test('timeouts retain phase and attempted request count without usage',async()=>{
 for(const phase of ['first-token','idle']){
 const x=await run('summarize',[phase==='idle'?[wait(40)]:wait(40),done],{streamFirstTokenTimeoutMs:10,streamIdleTimeoutMs:10});
 assert.ok(x.snap.records.some(r=>r.fault==='stream-error'&&r.detail.includes(phase)));
 assert.equal(x.calls.length,2);
 assert.equal(x.events.filter(([k,v])=>k.endsWith('/step')&&v.usageReported===false).length,2);
 }
});
test('80 observations trigger compaction and allow exact history recall',async()=>{
 let i=0;
 const steps=Array.from({length:80},(_,i)=>bash(i));
 steps.push('<tf-history queries="earlyevidence" id="h1"/>',o=>{
 const msg=JSON.stringify(o.messages);
 const handle=msg.match(/\[tf-history hits=[1-9]\d*\].*?handle=([^\s"\\]+)/)?.[1];
 return handle?'<tf-history handle="'+handle+'" from_line="1" to_line="4" id="h2"/>':done;
 },done);
 const x=await run('保留目标 FOCUS-728 并总结',steps,{maxSteps:100,maxInputTokens:120000,stallReentries:0},()=>({content:(++i===1?'earlyevidence secretanswer42 ':'proof-'+i+'-end ')+'内容测试abc'.repeat(1300)}));
 const masks=x.events.filter(([,v])=>v.event==='stage1-mask').map(([,v])=>v);
 console.log('mask estimates',masks.map(m=>[m.estimatedBefore,m.estimatedAfter]));
 assert.ok(masks.length&&masks.every(m=>m.estimatedAfter<m.estimatedBefore&&fs.existsSync(m.archivePath)));
 const msg=JSON.stringify(x.calls.at(-1).messages);
 assert.match(msg,/FOCUS-728/);assert.match(msg,/proof-80-end/);
 assert.ok(msg.includes('tf-stream:history id=h2') && msg.split('tf-stream:history id=h2').at(-1).includes('secretanswer42'));
 assert.equal(x.calls.length,83);assert.equal(x.result.kind,'completed');
});
test('native grep filters, option termination and error status',{skip:process.platform!=='win32'},()=>{
 const exe=resolve(cwd,'bin/streambash.exe');
 fs.mkdirSync('src');
 for(const name of ['a.ts','b.ts','x.md'])fs.writeFileSync('src/'+name,'alpha\nstreamIdleTimeoutMs here\n');
 const grep=args=>spawnSync(exe,['-c','grep '+args],{encoding:'utf8'});
 for(const args of ["-rn streamIdleTimeoutMs --include='*.ts' --exclude=b.ts src","-rn --include '*.ts' --exclude b.ts -- streamIdleTimeoutMs src"]){
 const r=grep(args);assert.equal(r.status,0);assert.equal(r.stdout.trim(),'src/a.ts:2:streamIdleTimeoutMs here');
 }
 assert.equal(grep('-rn --bad alpha src').status,2);
 assert.equal(grep('-rn --include=*.csv alpha src').status,1);
});

test('raw context and capped results do not seed duplicate suppression',async()=>{
 for(const config of [{contextRaw:true},{toolResultChars:350},{observationMaxChars:350}]){
 const x=await run('compare',[bash(1),bash(2),done],config,()=>({content:'0123'.repeat(500)}));
 assert.ok(!x.events.some(([,v])=>v.cause==='repeat-observation'));
 }
});
test('high reasoning and same-stream independent commands keep one followup',async()=>{
 const x=await run('compare',[bash(1)+bash(2),done],{thinkingMode:'enabled'});
 assert.equal(x.calls.length,2);
 assert.ok(x.calls.every(o=>o.reasoningEffort==='high'&&o.thinking.mode==='enabled'));
 assert.equal(x.snap.records.filter(r=>r.kind==='command'&&r.status==='ok').length,2);
});
test('two processing steps after a delivery reminder can still succeed',async()=>{
 const x=await run('Write to answer.txt',[null,write('builder.py'),bash(3),done],{},i=>{
 if(i.calls[0].id==='b3')fs.writeFileSync('answer.txt','42');
 return {content:'written'};
 });
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,4);
});
