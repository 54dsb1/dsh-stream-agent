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
test('read-only question does not require file mutation',async()=>{
 for(const t of ['请解释 report.md','Read output.xlsx and summarize it','不要生成 output.xlsx，请解释思路']){
 const x=await run(t,['The report lists three changes.']);
 assert.equal(x.calls.length,1); assert.equal(x.result.kind,'completed');
 }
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
 for (const m of masks) {
  assert.equal(m.mode,'feedback');
  assert.equal(m.triggerRatio,m.highWater);
  assert.ok(m.highWater>m.lowWater && m.lowWater>0);
  assert.equal(m.targetTokens,Math.floor(m.lowWater*120000));
 }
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
test('comma ACK with body echo triggers fake-write correction',async()=>{
 // 真机 55085 第 7 步：逗号 ACK + bodyEcho、本步零写入，旧正则只认分号 → 被静默吞成空正文。
 const fake='（已执行上一步命令，probe4.py 872 字节）\n（本步的写入/代码内容（原样回史）：\n--- .tf-tmp/probe4.py ---\nprint(1)\n）';
 const x=await run(task,[fake,done]);
 assert.ok(x.faults.includes('fake-write-receipt'),JSON.stringify(x.faults));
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

test('mode A output defaults respect explicit caps, delegation and model switches',async()=>{
 for(const [limits,expected] of [[{},undefined],[{thinkingBudget:30000},undefined],[{maxTokens:0},undefined],[{maxTokens:8200},8200]]){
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
 assert.match(JSON.stringify(calls[1].messages),/只包含推理/);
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

const flash = {model:'deepseek-v4.1-flash',writeReceiptReentry:true};
const budgetRows = x => x.events.filter(([k,v])=>k==='plugin:tf-agent/step'&&v.request!=null).map(([,v])=>v);

test('i2: a copied acknowledgement cannot end a tool step, mixed answers remain valid',async()=>{
 const ack='（已提交命令，结果见工具回执。）';
 const x=await run('普通问题',[write('probe.py'),ack,bash(2,'python probe.py'),'42'],{maxInputTokens:1_000_000});
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,4);
 assert.ok(x.faults.includes('protocol-echo'));
 assert.ok(!x.faults.includes('fake-write-receipt'));
 const msgs=x.calls[2].messages;
 const assistant=msgs.filter(m=>m.role==='assistant').flatMap(m=>m.content.map(b=>b.text));
 assert.deepEqual(assistant,['<tf-write path="probe.py" id="w1">\nok</tf-write>']);
 assert.ok(!JSON.stringify(msgs).includes('已提交命令'));
 assert.ok(!JSON.stringify(msgs).includes('已执行上一步命令'));
 assert.equal(x.d.effectiveLimits().maxInputTokens,1_000_000);
 for(const answer of [ack+'\n答案 42','（已提交命令，结果见工具回执。共 3 条）','已提交命令。']){
   const y=await run('test',[answer],{maxInputTokens:1_000_000});
   assert.equal(y.calls.length,1);
   assert.equal(y.result.kind,'completed');
 }
});
test('i2: anonymous calls never collide across streams, explicit ids retain replay semantics',async()=>{
 const calls=[];
 const x=await run('run',['<tf-bash id="cmd1" cmd="echo 1"/>','<tf-bash cmd="echo 2"/>',
   '<tf-bash id="" cmd="echo 3"/>','<tf-bash id="cmd1" cmd="echo 1"/>','done'],
   {maxInputTokens:1_000_000},i=>{calls.push(i.calls[0].id);return {content:'ok'}});
 assert.deepEqual(calls,['cmd1','cmd2','cmd3']);
 assert.equal(x.calls.length,5);
 assert.equal(x.result.kind,'completed');
});
test('i2: factual action history includes short commands and keeps results separate',async()=>{
 const x=await run('probe',[bash(1,'echo x'),'答案'],{maxInputTokens:1_000_000},()=>({content:'actual-stdout'}));
 const msgs=x.calls[1].messages;
 const a=msgs.filter(m=>m.role==='assistant').flatMap(m=>m.content.map(b=>b.text));
 assert.deepEqual(a,['<tf-bash cmd="echo x" id="b1"/>']);
 assert.match(JSON.stringify(msgs),/actual-stdout/);
 assert.equal(x.calls.length,2);
});

test('i2: only sustained reasoning with repeated successful writes adds a one-off context note',async()=>{
 for(const mode of ['long','short','different','failed','replay']){
   const reqs=[];
   let dispatched=0;
   const d=new Driver({async *stream(o){
      const n=reqs.push(o);
      const path=mode==='different'?'script'+n+'.py':'script.py';
      const id=mode==='replay'?1:n;
      if(n<=5){
        yield {type:'reasoning-delta',index:0,text:mode==='short'?'brief':Array.from({length:2200},(_,i)=>'word'+i).join(' ')};
      }
      yield {type:'text-delta',index:1,text:n<=5?'<tf-write path="'+path+'" id="w'+id+'">print('+id+')</tf-write>':'done'};
      yield {type:'finish',reason:{kind:'stop'}};
    },async executeTools(){
      dispatched++;
      return {results:[{result:mode==='failed'?{isError:true,content:'failed'}:{content:'ok'}}]};
    }},{provider:'mock',model:'test',mode:'a',maxSteps:8,maxInputTokens:1_000_000});
    d.pushUserTask('test');
    const end=await d.runTurn();
    assert.equal(end.kind,'completed',mode);
    assert.equal(reqs.length,6,mode);
    const notes=reqs.filter(o=>JSON.stringify(o.messages).includes('最近多步写入同一路径'));
    assert.equal(notes.length,mode==='long'?1:0,mode+' dispatched='+dispatched);
    if(mode==='long')assert.equal(notes[0],reqs[3]);
 }
});

test('opt: nonzero shell exit and successful peek interrupt an echo streak', async()=>{
 const echo='[tf-action] "cmd9" tf-bash "pwd"';
 const cfg={mode:'a',maxInputTokens:1_000_000,maxSteps:12};
 const err=()=>({isError:true,content:'exit code 1'});
 const a=await run('diagnose',[echo,echo,echo,bash(5),echo,echo,'answer'],cfg,err);
 assert.equal(a.calls.length,7);
 assert.equal(a.result.kind,'completed');
 assert.ok(a.events.some(([k,v])=>k==='plugin:tf-agent/fault' && v.fault==='shell-execution-failed'));
 assert.ok(!a.faults.includes('protocol-echo-exhausted'));
 const b=await run('probe',[bash(1),echo,echo,'<tf-peek handle="obs:bash:b1@v1" id="p1"/>',echo,echo,echo,'answer'],cfg);
 assert.ok(b.snap.records.some(r=>r.kind==='command' && r.id==='p1' && r.status==='ok'));
 assert.equal(b.calls.length,8);
 assert.equal(b.result.kind,'completed');
 assert.ok(!b.faults.includes('protocol-echo-exhausted'));
});

import {failureDetail} from '../dist/kernel/obs.js';
import {shellTimings,TimingWindow} from '../dist/kernel/progress.js';

const r3Config={mode:'a',maxInputTokens:1_000_000,shellTool:'streambash'};
test('R3 failed shell reveals the import exception following long stdout without leaking secrets',async()=>{
 const report='password=startValue\n'+'<xml>'.repeat(3800)+'\n[stderr]\nTraceback (most recent call last):\n'
   +'password=endValue\nModuleNotFoundError: No module named \'xml.etree\'; \'xml\' is not a package\n[exit code: 1]';
 const steps=[write('.tf-tmp/xml.py'),bash(1,'python .tf-tmp/task_probe.py'),'ack'];
 const x=await run('diagnose',steps,r3Config,i=>i.calls[0].name==='write'?{content:'ok'}:
   {content:report,isError:false,meta:{exitCode:1}});
 assert.equal(x.calls.length,3);
 assert.equal(x.result.kind,'completed');
 assert.match(JSON.stringify(x.calls[0].messages),/task_probe\.py/);
 const wire=JSON.stringify(x.calls[2].messages);
 assert.match(wire,/本轮曾在 .tf-tmp 下写入 xml\.py/);
 assert.match(wire,/ModuleNotFoundError.*is not a package/);
 assert.match(wire,/exit code: 1/);
 assert.doesNotMatch(wire,/startValue|endValue/);
 const failure=x.snap.records.find(r=>r.kind==='command'&&r.id==='b1'&&r.status==='failed');
 assert.ok(failure?.detail?.length<=4000);
 assert.equal(x.faults.filter(f=>f==='script-name-stdlib-shadow').length,1);
});

test('R3 circular import diagnosis requires the matching scratch file in the traceback',async()=>{
 const err='Traceback (most recent call last):\r\n  File "D:\\work\\.tf-tmp\\inspect.py", line 2\nAttributeError: partially initialized module (circular import)';
 for(const path of ['.tf-tmp/inspect.py','.tf-tmp/csv.py','inspect.py']){
   const x=await run('diagnose',[write(path),bash(2),'ack'],r3Config,i=>i.calls[0].name==='write'?
      {content:'ok'}:{content:err,isError:true});
   const wire=JSON.stringify(x.calls[2].messages);
   assert.equal(wire.includes('本轮曾在 .tf-tmp 下写入 inspect.py'),path==='.tf-tmp/inspect.py');
 }
});

test('R3 failure bounds preserve both ends and apply redaction before cuts',()=>{
 const err='header\n'+'x'.repeat(6500)+'\n[stderr]\nTraceback\n'+'z'.repeat(9600)+'\npassword="private value"\nlast line';
 const detail=failureDetail(err,4000);
 assert.ok(detail.length<=4000);
 assert.match(detail,/^header[\s\S]*\[stderr\]\nTraceback[\s\S]*last line$/);
 assert.doesNotMatch(detail,/private value/);
 assert.match(failureDetail('start'+'a'.repeat(4500)+'finish',4000),/^start.*\n.*\n.*finish$/);
 assert.equal(failureDetail('small',4000),'small');
});

const measured='[stderr]\nreal\t0m3.687s\nreal\t0m3.500s\n';
const timedCmd='for i in 1 2; do time python app.py; done';
test('R3 repeated local measurements do not impose an extra request or count duplicate IDs',async()=>{
 const cmd=i=>bash(i,timedCmd);
 const x=await run('compare',[cmd(1),cmd(1),cmd(2),cmd(3),cmd(4),'done'],r3Config,()=>({content:measured}));
 assert.equal(x.result.kind,'completed');
 assert.equal(x.calls.length,6);
 const notes=x.events.filter(([k,v])=>k==='plugin:tf-agent/note'&&v.note==='repeated-timing-context');
 assert.equal(notes.length,1);
 assert.equal(notes[0][1].step,4);
 assert.match(JSON.stringify(x.calls[4].messages),/3\.500–3\.687s/);
 const bad=await run('compare',[cmd(1),cmd(2),cmd(3),'done'],r3Config,()=>({content:measured,isError:true}));
 assert.ok(!bad.events.some(([,v])=>v.note==='repeated-timing-context'));
});

test('R3 timing window expires and ignores invalid pipeline samples and unmeasured text',()=>{
 const good=shellTimings(timedCmd,measured);
 assert.deepEqual(good,{count:2,low:3.5,high:3.687});
 assert.equal(shellTimings('cat report.txt',measured),null);
 assert.equal(shellTimings(timedCmd,measured.slice(9)),null);
 assert.equal(shellTimings(timedCmd,measured+'streambash: missing: cannot open for redirection\n'),null);
 assert.equal(shellTimings(timedCmd,'[stderr]\nreal\t0m0.000s\nreal\t0m0.000s\n'),null);
 const w=new TimingWindow();
 assert.equal(w.observe(good),null);
 for(let i=0;i<9;i++)assert.equal(w.observe(null),null);
 assert.equal(w.observe(good),null);
 assert.equal(w.observe(good),null);
 assert.match(w.observe(good),/本机计时/);
 assert.equal(w.observe(good),null);
});

test('successful shell stdout quoting compiler diagnostics is ordinary content', async () => {
  const x = await run('read example', [bash(1, "python3 -c 'print(1)'"), done], {}, () => ({
    content: 'Documentation example: command not found, syntax error, unexpected EOF',
  }));
  assert.ok(!x.faults.includes('shell-quoting-guidance'));
  assert.ok(!x.faults.includes('shell-python3-alias'));
});
