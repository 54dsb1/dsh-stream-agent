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
test('thinking-only stops: one reminder and one recovery, then blocked',async()=>{
 const x=await run(task,[null,null,null]);
 assert.equal(x.calls.length,3);
 assert.equal(x.result.kind,'blocked');
 assert.deepEqual(x.faults.slice(0,3),['delivery-file-reminder','reasoning-only-continue','delivery-missing']);
});
test('explicit final cannot bypass missing delivery',async()=>{
 const x=await run(task,['<tf-final id="f" summary="done"/>','done']);
 assert.equal(x.result.kind,'blocked');
});
test('helper receipt does not compete with delivery reminder',async()=>{
 const x=await run(task,[write('helper.py'),null,null,done]);
 assert.equal(x.calls.length,4);
 assert.equal(x.result.kind,'blocked');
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
 assert.equal((await run(task,[done,done])).result.kind,'blocked');
 fs.mkdirSync('sub');
 for(const [request,path,data] of [[task,'sub/output.xlsx','ok'],['生成 output.xlsx 和 notes.txt','output.xlsx','valid'],[task,'output.xlsx','  ']]){
 const x=await run(request,[write(path),done,done],{},()=>{fs.writeFileSync(path,data);return {content:'written'}});
 assert.equal(x.result.kind,'blocked');
 }
});
test('read-only question does not require file mutation',async()=>{
 for(const t of ['请解释 report.md','Read output.xlsx and summarize it','不要生成 output.xlsx，请解释思路']){
 const x=await run(t,['The report lists three changes.']);
 assert.equal(x.calls.length,1); assert.equal(x.result.kind,'completed');
 }
});
test('bench delivery templates name a deliverable even without a known verb',async()=>{
 // 真实题面（prompts/integer.md / algo_func.md 组装后）：动词是「新建」「补全」，
 // 且「交付要求：」会先吃掉「交付」——v0.7.1 因此识别为 []，交付闸整条失效。
 for(const [t,name] of [
  ['交付要求：\n- 在当前目录新建 ANSWER.txt，里面只写一个整数，不要写单位、算式或其它内容。','ANSWER.txt'],
  ['交付要求：\n- 补全当前目录 solution.py 里已经给出的代码：类名 Solution、方法 f，签名不要改。','solution.py'],
 ]){
  const x=await run(t,[done,done]);
  assert.equal(x.result.kind,'blocked',name);
  assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,1,name);
  assert.match(JSON.stringify(x.calls[1]),new RegExp(name.replace('.','\\.')));
 }
});
test('named deliverable written on the first step closes without extra requests',async()=>{
 const t='交付要求：\n- 在当前目录新建 ANSWER.txt，里面只写一个整数。';
 const x=await run(t,[write('ANSWER.txt')],{},()=>{fs.writeFileSync('ANSWER.txt','342');return {content:'written'}});
 assert.equal(x.result.kind,'completed');assert.equal(x.calls.length,1);
});
test('sheet template input file is not treated as a deliverable',async()=>{
 const t='交付要求：\n- 把处理后的工作簿另存为当前目录的 output.xlsx，其它内容保持不变（input.xlsx 不要改）。';
 const x=await run(t,[write()],{},()=>{fs.writeFileSync('output.xlsx','ok');return {content:'written'}});
 assert.equal(x.result.kind,'completed');assert.equal(x.calls.length,1);
});
test('silent helper write cannot end the turn',async()=>{ // 真机 code-lcb-3779 第 6 步：只改 .tf-tmp/brute.py 的 sys.path、正文为空 → v0.7.1 判 completed，
 // 对拍脚本再没跑成。产物已落地也要给下一步。
 const t='交付要求：\n- 补全当前目录 solution.py 里已经给出的代码：类名 Solution、方法 f。';
 let n=0;
 const step1='<tf-write path="solution.py" id="w1">class Solution: pass</tf-write><tf-bash cmd="python solution.py" id="b1"/>';
 const step2='<tf-write path=".tf-tmp/brute.py" id="w2">print(1)</tf-write>';
 const x=await run(t,[step1,step2,done],{},()=>{
  n+=1;
  if(n===1)fs.writeFileSync('solution.py','class Solution: pass');
  else {fs.mkdirSync('.tf-tmp',{recursive:true});fs.writeFileSync('.tf-tmp/brute.py','print(1)');}
  return {content:'written'};
 });
 assert.equal(x.calls.length,3);assert.equal(x.result.kind,'completed',JSON.stringify(x.result));
});
test('renamed deliverable still counts as delivered',async()=>{
 // 真机 long-chain-14-2：先新建 notes/beta_9.txt，后面某步又把它改名；旧实现只从
 // #writtenPaths 删掉 from → delivery-missing → blocked（exit1），判分读盘却是通过的。
 const t='交付要求：\n- 在当前目录新建 notes/beta_9.txt，内容写 done。';
 const s1='<tf-write path="notes/beta_9.txt" id="w1">done</tf-write>';
 const s2='<tf-mv from="notes/beta_9.txt" to="notes/renamed_12.txt" id="m1"/>';
 let n=0;
 const x=await run(t,[s1,s2,done],{},()=>{
  n+=1;
  if(n===1){fs.mkdirSync('notes',{recursive:true});fs.writeFileSync('notes/beta_9.txt','done');}
  return {content:'ok'};
 });
 assert.equal(x.result.kind,'completed',JSON.stringify(x.result));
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
test('comma ACK with body echo triggers fake-write correction',async()=>{
 // 真机 55085 第 7 步：逗号 ACK + bodyEcho、本步零写入，旧正则只认分号 → 被静默吞成空正文。
 const fake='（已执行上一步命令，probe4.py 872 字节）\n（本步的写入/代码内容（原样回史）：\n--- .tf-tmp/probe4.py ---\nprint(1)\n）';
 const x=await run(task,[fake,done]);
 assert.ok(x.faults.includes('fake-write-receipt'),JSON.stringify(x.faults));
});
test('xcheck.py is treated as a self-check',async()=>{
 const t='交付要求：\n- 把处理后的工作簿另存为当前目录的 output.xlsx。';
 let n=0;
 const x=await run(t,[write('output.xlsx'),'<tf-write path="xcheck.py" id="w2">print(1)</tf-write>',done],{},()=>{
  n+=1;fs.writeFileSync(n===1?'output.xlsx':'xcheck.py','ok');return {content:'written'};
 });
 assert.ok(!x.faults.includes('delivery-wrapup-reminder'),JSON.stringify(x.faults));
});
test('deliverable script written but never run gets one verification request',async()=>{
 const t='交付要求：\n- 补全当前目录 solution.py 里已经给出的代码。';
 const x=await run(t,['<tf-write path="solution.py" id="w1">class Solution: pass</tf-write>'],{},()=>{
  fs.writeFileSync('solution.py','class Solution: pass');return {content:'written'};
 });
 assert.equal(x.calls.length,2);assert.ok(x.faults.includes('deliverable-run-nudge'),JSON.stringify(x.faults));
});
test('stray close of a non-body command does not inject guidance',async()=>{
 // scale-generator：一个孤立的 </tf-stream> 引发 19k token 协议自省；无正文命令不可能吞写命令。
 const x=await run(task,['</tf-stream>',done]);
 assert.ok(!x.faults.includes('malformed-closer-guidance'),JSON.stringify(x.faults));
});
test('stray close of a body command still injects guidance',async()=>{
 const x=await run(task,['</tf-write>',done]);
 assert.ok(x.faults.includes('malformed-closer-guidance'),JSON.stringify(x.faults));
});
test('lowercase report.md input is not a deliverable',async()=>{
 const x=await run('请阅读 report.md 并输出结论',['report.md 的内容是三点。'],
  {},()=>{fs.writeFileSync('report.md','x');return {content:'read'}});
 assert.equal(x.calls.length,1);assert.equal(x.result.kind,'completed');
});
test('shell mv of a deliverable counts as delivered',async()=>{
 const t='交付要求：\n- 在当前目录新建 notes/beta_9.txt，内容写 done。';
 const s1='<tf-write path="notes/beta_9.txt" id="w1">done</tf-write>';
 const s2='<tf-bash cmd="mv notes/beta_9.txt notes/x.txt" id="b2"/>';
 let n=0;
 const x=await run(t,[s1,s2,done],{},()=>{
  n+=1;
  if(n===1){fs.mkdirSync('notes',{recursive:true});fs.writeFileSync('notes/beta_9.txt','done');}
  else{try{fs.renameSync('notes/beta_9.txt','notes/x.txt');}catch{}}
  return {content:'ok'};
 });
 assert.equal(x.result.kind,'completed',JSON.stringify(x.result));
 assert.ok(!x.faults.includes('delivery-missing'),JSON.stringify(x.faults));
});
test('conversational task with weak intent is not gated',async()=>{
 // 只需要对话回答的题：提到 output.txt、也说了"输出"，但没有"新建/保存/写到"这类
 // 强产出动词 → 不挂交付闸，不逼模型产出文件。
 const x=await run('请阅读 output.txt 并输出你的结论',['结论是三点。'],{},()=>{
  fs.writeFileSync('output.txt','x');return {content:'read'};
 });
 assert.equal(x.calls.length,1);assert.equal(x.result.kind,'completed');
});
test('strong file intent still gates even without convention names',async()=>{
 const x=await run('把结论写到 result.md',[done,done]);
 assert.equal(x.result.kind,'blocked');assert.ok(x.faults.includes('delivery-file-reminder'));
});
test('mode-A file-operation task without named deliverable keeps going',async()=>{
 // 无点名产物、但明显是文件操作类（整理/清理）：不能第一条命令跑完就 completed。
 const x=await run('请把当前目录里过期的文件清理掉，并整理子目录。',[bash(1),bash(2),done],{},()=>({content:'ok'}));
 assert.equal(x.calls.length,3,JSON.stringify(x.result));
});

test('two silent stops after inspection still allow a real delivery',async()=>{
 const x=await run('在当前目录新建 ANSWER.txt',[bash(1),null,null,write('ANSWER.txt')],{},i=>{
   if(JSON.stringify(i).includes('ANSWER.txt')) fs.writeFileSync('ANSWER.txt','B');
   return {content:'ok'};
 });
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,4);
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,1);
 assert.ok(x.faults.includes('reasoning-only-continue'));
});

test('mode A output defaults respect explicit caps, delegation and model switches',async()=>{
 for(const [limits,expected] of [[{},24576],[{thinkingBudget:30000},undefined],[{maxTokens:0},undefined],[{maxTokens:8200},8200]]){
   const x=await run('compare',[done],{model:'deepseek-v4.1-flash',reasoningEffort:'high',limits});
   assert.equal(x.calls[0].maxTokens,expected);
   assert.equal(x.calls[0].reasoningEffort,'high');
   x.d.applySelection({model:'other'});
   assert.equal(x.d.limitsSnapshot().maxTokens,limits.maxTokens??0);
 }
});

test('a reasoning limit on a read-only task gives one targeted recovery, no stale replay', async()=>{
 const calls=[],events=[],messages=[];
 const d=new Driver({
   async *stream(o){
     calls.push(o);
     if(calls.length===1){
       yield {type:'reasoning-delta',index:0,text:'private-thought'};
       yield {type:'usage',usage:{inputTokens:11,outputTokens:20,cacheReadTokens:50}};
       yield {type:'usage',usage:{inputTokens:2,outputTokens:3,cacheWriteTokens:4}};
       yield {type:'finish',reason:{kind:'max-tokens'}};
     }else{
       yield {type:'text-delta',index:0,text:done};
       yield {type:'finish',reason:{kind:'stop'}};
     }
   },
   events:{turnStart(){},turnEnd(){},stepStart(){},stepEnd(){},assistantMessage(t,s,text,info){messages.push(info)}}
 },{provider:'mock',model:'test',mode:'a',maxSteps:7,review:false,finalCheck:false});
 d.attachLedger({record:(k,v)=>events.push([k,v])});
 d.pushUserTask('解释一下排序的稳定性');
 assert.equal((await d.runTurn()).kind,'completed');
 assert.equal(calls.length,2);
 assert.match(JSON.stringify(calls[1].messages),/没有发出命令或正文/);
 const usage={inputTokens:13,outputTokens:23,cacheReadTokens:50,cacheWriteTokens:4};
 assert.deepEqual(messages[0].usage,usage);
 const steps=events.filter(([k])=>k==='plugin:tf-agent/step').map(([,v])=>v);
 assert.equal(steps[0].usageChunks,2);
 assert.deepEqual(steps[0].requestUsage,usage);
 assert.deepEqual(steps.at(-1).taskUsage,usage);
 assert.ok(steps[0].streamMs>=steps[0].firstContentMs);
 assert.doesNotMatch(JSON.stringify(steps),/private-thought/);
 d.pushUserTask('再举个例子');
 await d.runTurn();
 assert.equal(events.filter(([k])=>k==='plugin:tf-agent/step').at(-1)[1].taskUsage.outputTokens,0);
});

test('ambiguous edits suggest exact line numbers only on a fresh matching read',async()=>{
 const data='function f() {\n  return 7;\n}\nfunction g() {\n  return 7;\n}\n';
 for(const stale of [false,true]){
   fs.writeFileSync('duplicate.js',data);
   const actions=[];
   const x=await run('修改指定函数',[
     '<tf-read id="r1" path="duplicate.js"/>',
     '<tf-edit id="e1" path="duplicate.js"><old>return 7;</old><new>return 8;</new></tf-edit>',done
   ],{projectDir:root},i=>{
     const id=i.calls[0].id;
     actions.push(id);
     if(id==='r1')return {content:data};
     if(stale)fs.appendFileSync('duplicate.js','// changed\n');
     return {isError:true,content:'old_string matched 2 times in duplicate.js'};
   });
   const err=x.snap.records.find(r=>r.kind==='command'&&r.id==='e1'&&r.status==='failed');
   assert.match(err?.detail??'',/目标位置独有/,JSON.stringify(actions));
   assert.equal(err.detail.includes('候选起始行：2, 5'),!stale,err.detail);
   assert.doesNotMatch(err.detail,/return 7/);
   assert.deepEqual(actions,['r1','e1']);
 }
});
