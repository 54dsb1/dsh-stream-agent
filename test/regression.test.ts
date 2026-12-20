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
test('thinking-only stops: three reminders then evaluation-mode fallback, strict gate still blocks',async()=>{
 const x=await run(task,[null,null,null]);
 assert.equal(x.calls.length,4);
 assert.equal(x.result.kind,'completed');
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,3);
 assert.ok(x.faults.includes('delivery-missing'));
 assert.ok(x.faults.includes('delivery-missing-eval-complete'));
 const strict=await run(task,[bash(0),done,done,done],{mode:'b',deliveryFileReminderCap:2});
 assert.equal(strict.result.kind,'blocked');
 assert.equal(strict.faults.filter(f=>f==='delivery-file-reminder').length,2);
 assert.ok(!strict.faults.includes('delivery-missing-eval-complete'));
});
test('explicit final cannot bypass missing delivery',async()=>{
 const x=await run(task,['<tf-final id="f" summary="done"/>','done']);
 assert.equal(x.result.kind,'completed');
 assert.ok(x.faults.includes('delivery-missing'));
 assert.ok(x.faults.includes('fallback-final'));
});
test('helper receipt does not compete with delivery reminder',async()=>{
 const x=await run(task,[write('helper.py'),null,null,done]);
 assert.equal(x.calls.length,5);
 assert.equal(x.result.kind,'completed');
 assert.doesNotMatch(JSON.stringify(x.calls[1]),/tf-stream:delivery-check/);
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,3);
 assert.ok(x.faults.includes('delivery-missing'));
});
test('a valid file on recovery closes without another request',async()=>{
 const x=await run(task,[null,write()],{},()=>{fs.writeFileSync('output.xlsx','data');return {content:'written'}});
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,2);
});
test('pre-existing file, wrong path, missing second file and placeholder cannot pass',async()=>{
 fs.writeFileSync('output.xlsx','prior');
 const prior=await run(task,[done,done]);
 assert.equal(prior.result.kind,'completed');
 assert.ok(prior.faults.includes('delivery-missing'));
 fs.mkdirSync('sub');
 for(const [request,path,data] of [[task,'sub/output.xlsx','ok'],['生成 output.xlsx 和 notes.txt','output.xlsx','valid'],[task,'output.xlsx','  ']]){
 const x=await run(request,[write(path),done,done],{},()=>{fs.writeFileSync(path,data);return {content:'written'}});
 assert.equal(x.result.kind,'completed');
 assert.ok(x.faults.includes('delivery-missing'),JSON.stringify(x.faults));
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
  assert.equal(x.result.kind,'completed',name);
  assert.ok(x.faults.includes('delivery-missing'),name);
  assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,3,name);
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
 assert.equal(x.snap.records.filter(r=>r.kind==='command'&&r.detail?.includes('单行用')&&r.detail?.includes('非标准库名')).length,1);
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
 assert.equal(x.result.kind,'completed');assert.ok(x.faults.includes('delivery-file-reminder'));
 assert.ok(x.faults.includes('delivery-missing'));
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
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,2);
 assert.ok(!x.faults.includes('delivery-missing'));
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

test('adaptive mode A caps only expensive consecutive no-action calls and respects explicit settings',async()=>{
 for(const [extra, expected] of [[{},16384],[{adaptiveProgress:false},24576],[{limits:{maxTokens:24576}},24576],[{limits:{maxTokens:0}},undefined]]){
   const caps=[];
   const d=new Driver({async *stream(o){
     caps.push(o.maxTokens);
     if(caps.length<=2)yield {type:'reasoning-delta',text:'planning',index:0};
     else yield {type:'text-delta',text:done,index:0};
     yield {type:'usage',usage:{inputTokens:40,outputTokens:5111}};
     yield {type:'finish',reason:{kind:'stop'}};
   }},{provider:'mock',model:'deepseek-v4.1-flash',mode:'a',maxSteps:6,review:false,finalCheck:false,...extra});
   d.pushUserTask('新建 cap-output.txt');
   await d.runTurn();
   assert.equal(caps[2],expected,JSON.stringify(caps));
   assert.equal(caps.length,4);
 }
});
test('verification wrap-up is a hint after an observed pass and never replaces the final response',async()=>{
 for (const [summary,expected] of [['14 passed in 1s',true],['1 failed, 14 passed',false]]){
   const x=await run('在当前目录新建 solution.py',[write('solution.py'),bash(2,'pytest -q'),done],{writeReceiptReentry:true},i=>{
     if(i.calls[0].id==='w1'){fs.writeFileSync('solution.py','print(7)\n'+(expected?'':'# second'));return {content:'written'};}
     return {content:summary};
   });
   assert.equal(JSON.stringify(x.calls.at(-1).messages).includes('[tf-stream:verified]'),expected,JSON.stringify(x.faults));
   assert.equal(x.result.kind,'completed');
 }
});

test('full110: evaluation completion tracks delivery separately from host exit',async()=>{
 const x=await run('在当前目录新建 missing-report.txt',[done,done,done],{deliveryFileReminderCap:2});
 assert.equal(x.result.kind,'completed');
 assert.equal(x.faults.filter(f=>f==='delivery-file-reminder').length,2);
 assert.ok(x.events.some(([,v])=>v.reason==='completed' && v.deliveryReady===false));
 assert.match(JSON.stringify(x.calls.at(-1)),/只补缺失/);
});
test('full110: a generic tool ACK never asserts that bytes were written',async()=>{
 const x=await run(task,['（已执行上一步命令，结果见随后的工具回执。）',done]);
 assert.ok(!x.faults.includes('fake-write-receipt'));
 const y=await run(task,['（已执行上一步；build.py 已写入。结果见随后的工具回执。）',done]);
 assert.ok(y.faults.includes('fake-write-receipt'));
});
test('full110: repair unambiguous Python outer delimiters before dispatch for POSIX tools only',async()=>{
 const cmd="ls -la && python -c \\\"import sys; print(sys.version)\\\"";
 const fixed='ls -la && python -c "import sys; print(sys.version)"';
 for (const [shellTool,expected] of [['streambash',fixed],['bash',fixed],['pwsh',cmd]]){
   let arg='';
   const x=await run('inspect',[bash(1,cmd),done],{shellTool},i=>{
      const a=JSON.parse(i.calls[0].arguments);arg=a.command||a.cmd;
      return {content:'ok'};
   });
   assert.equal(arg,expected);
   assert.equal(x.events.some(([,v])=>v.note==='python-outer-quote-repaired'),shellTool!=='pwsh');
 }
});
test('full110: preserve shell interpolation, chaining, mixed quotes and literal commands',async()=>{
 const {repairPythonArg}=await import('../dist/entry/loop.js');
 for(const c of ['python -c "print(2)"','python -c \\"print(1)\\" && echo ok','python -c \\"print($HOME)\\"',
   'python -c \\"print("value")\\"','echo python -c \\"print(1)\\"','python -c \\"print(2)']){
   assert.equal(repairPythonArg(c),null,c);
 }
});
test('full110: explicit global LF rule applied only to eligible text writes in review-off mode A',async()=>{
 const rule='规矩 3：所有文本文件以换行符结尾；配置文件保持合法。';
 for(const [request,path,body,expected] of [[rule,'doc.txt','hello','hello\n'],[rule,'doc.txt','hi\n','hi\n'],
   [rule,'data.bin','hello','hello'],[rule,'doc.txt','',''],[rule,'a.txt','hi\0x','hi\0x'],
   ['不要以换行符结尾','doc.txt','no','no'],[rule+'文件 a.txt 除外','a.txt','abc','abc']]){
   let actual;
   await run(request,['<tf-write path="'+path+'" id="w1">'+body+'</tf-write>',done],{},i=>{
     actual=JSON.parse(i.calls[0].arguments).content;
     return {content:'ok'};
   });
   assert.equal(actual,expected,path+' '+JSON.stringify(body));
 }
});
test('full110: verification of a module requests behavior assertions without another turn',async()=>{
 const x=await run('补全当前目录 module_check.py，保留函数名。',['<tf-write path="module_check.py" id="w1">def x(): pass</tf-write>',done],{},()=>{
   fs.writeFileSync('module_check.py','def x(): pass');return {content:'ok'};
 });
 assert.equal(x.calls.length,2);
 assert.match(JSON.stringify(x.calls[1]),/最小行为断言/);
});

const flash = {model:'deepseek-v4.1-flash',writeReceiptReentry:true};
const budgetRows = x => x.events.filter(([k,v])=>k==='plugin:tf-agent/step'&&v.request!=null).map(([,v])=>v);
test('v073 verification and repeated suite phases are observable and never skip tool calls',async()=>{
  for (const [summaries,expected] of [
    [['14 passed in 1s','14 passed in 2s'], 'repeat-pass'],
    [['14 passed in 1s','15 passed in 1s'], 'verified'],
    [['14 passed in 1s','2 failed, 12 passed'], 'repair'],
  ]){
    const executions=[];
    const x=await run('在当前目录新建 solution.py',[write('solution.py'),bash(2,'pytest -q'),bash(3,'pytest -q'),done],flash,i=>{
      const id=i.calls[0].id;
      if(id==='w1'){fs.writeFileSync('solution.py','print(7)\n#'+summaries[1]);return {content:'written'};}
      executions.push(id);
      return {content:summaries[executions.length-1]};
    });
    const rows=budgetRows(x);
    assert.deepEqual(executions,['b2','b3']);
    assert.equal(rows[1].budgetPhase,'verify');
    assert.equal(rows[1].requestedMaxTokens,5120);
    assert.equal(rows[1].reasoningTarget,512);
    assert.equal(rows[2].budgetPhase,'verified');
    assert.equal(rows[3].budgetPhase,expected);
    assert.equal(rows[3].budgetReduced,expected!=='repair');
    assert.equal(JSON.stringify(x.calls.at(-1).messages).includes('相同检查已连续通过'),expected==='repeat-pass');
    assert.equal(x.result.kind,'completed');
  }
});
test('v073 respects provider, explicit token controls and disabled policy during a real nudge',async()=>{
  for(const [extra,cap,reason] of [
    [{model:'another'},undefined,'route'],
    [{adaptiveProgress:false},24576,'off'],
    [{limits:{maxTokens:24576}},24576,'explicit-output'],
    [{limits:{maxTokens:0}},undefined,'explicit-output'],
    [{limits:{thinkingBudget:0}},24576,'explicit-thinking'],
    [{limits:{thinkingBudget:31000}},undefined,'explicit-thinking'],
    [{reasoningEffort:'high',thinkingMode:'enabled'},5120,'verify'],
  ]){
    const x=await run('在当前目录新建 guarded.py',[write('guarded.py'),bash(2,'pytest -q'),done],{...flash,...extra},i=>{
      if(i.calls[0].id==='w1') fs.writeFileSync('guarded.py','print(1)\n#'+reason);
      return {content:'ok'};
    });
    assert.equal(x.calls[1].maxTokens,cap,reason);
    assert.equal(budgetRows(x)[1].budgetReason,reason);
    assert.equal(JSON.stringify(x.calls[1].messages).includes('[tf-stream:budget]'),reason==='verify');
    if(extra.reasoningEffort)assert.equal(x.calls[1].reasoningEffort,'high');
    if(extra.limits?.thinkingBudget)assert.equal(x.calls[1].thinking.budgetTokens,31000);
  }
});
test('v073 single costly silent stop schedules recovery, then unlocks after an actual token limit', async()=>{
  const caps=[],events=[];
  const d=new Driver({async *stream(o){
    caps.push(o.maxTokens);
    if(caps.length<=2)yield {type:'reasoning-delta',text:'analysis '.repeat(1300),index:0};
    else yield {type:'text-delta',text:done,index:0};
    yield {type:'usage',usage:{inputTokens:40,outputTokens:caps.length===2?8192:8700}};
    yield {type:'finish',reason:{kind:caps.length===2?'max-tokens':'stop'}};
  }},{provider:'mock',...flash,mode:'a',maxSteps:6,review:false,finalCheck:false});
  d.attachLedger({record:(k,v)=>events.push([k,v])});
  d.pushUserTask('新建 cap-recovery.txt');
  await d.runTurn();
  assert.deepEqual(caps.slice(0,3),[24576,8192,24576]);
  assert.ok(caps.slice(2).every(t=>t===24576));
  assert.equal(budgetRows({events})[0].reasoningRepetitive,true);
  assert.equal(budgetRows({events})[1].budgetPhase,'loop');
  assert.equal(budgetRows({events}).some(r=>JSON.stringify(r).includes('analysis ')),false);
});

test('v073 first investigation keeps headroom and explicit repetition requests keep all runs',async()=>{
  const x=await run('在当前目录新建 again.py 并重复运行测试',[bash(1),write('again.py'),bash(3,'pytest'),bash(4,'pytest'),done],flash,i=>{
    if(i.calls[0].id==='w1') fs.writeFileSync('again.py','print(1)');
    return {content:'3 passed in 1s'};
  });
  const rows=budgetRows(x);
  assert.equal(rows[1].budgetPhase,'focus');
  assert.equal(rows[1].requestedMaxTokens,24576);
  assert.equal(rows[1].reasoningTarget,1536);
  assert.equal(x.calls.length,5);
  assert.ok(!rows.some(t=>t.budgetPhase==='verified'||t.budgetPhase==='repeat-pass'));
});

test('v073 repeated failed summaries keep full repair room and prompt a changed approach once',async()=>{
  const x=await run('在当前目录新建 broken-test.py',[
    write('broken-test.py'),bash(2,'pytest'),bash(3,'pytest'),bash(4,'pytest'),done
  ],flash,i=>{
    if(i.calls[0].id==='w1'){fs.writeFileSync('broken-test.py','print(0)');return {content:'written'};}
    return {content:'2 failed, 12 passed'};
  });
  const rows=budgetRows(x);
  assert.deepEqual(rows.slice(2).map(t=>t.budgetPhase),['repair','repeat-failure','repeat-failure']);
  assert.ok(rows.slice(2).every(t=>t.requestedMaxTokens===24576));
  assert.equal(rows[4].budgetReason,'already-reminded');
  assert.match(JSON.stringify(x.calls[3].messages),/同一操作连续得到相同错误/);
  assert.ok(!JSON.stringify(x.calls[4].messages).includes('[tf-stream:verified]'));
});

test('helper reminders share delivery recovery and still cover new build scripts',async()=>{
 const before=await run('Write to final-notes.txt',[write('probe.py'),null,done],{deliveryFileReminderCap:1});
 assert.equal(before.calls.length,3);
 assert.equal(before.faults.filter(f=>f==='delivery-file-reminder').length,1);
 assert.ok(!before.faults.includes('modea-unrun-script'));
 const after=await run('Write to final-notes.txt',[write('final-notes.txt')+'<tf-write path="build_final.py" id="w2">print(1)</tf-write>',null,null,done],{},i=>{
  fs.writeFileSync(i.calls[0].id==='w1'?'final-notes.txt':'build_final.py','ok');return {content:'written'};
 });
 assert.equal(after.faults.filter(f=>f==='modea-unrun-script').length,1,JSON.stringify(after.faults));
 assert.ok(!after.faults.includes('delivery-wrapup-reminder'));
 assert.equal(after.result.kind,'completed');
});
