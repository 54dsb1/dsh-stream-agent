import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {SingleStreamDriver,estimatePromptTokens,toWireMessages} from '../src/entry/loop.ts';
import {parseFunctions,FunctionHistory,functionStep,TurnClock} from '../src/kernel/function-tools.ts';
import {ContextRenderer} from '../src/kernel/render.ts';

const model='deepseek-v4.1-flash',provider='offline';
const source={kind:'model',model,provider} as const;
const marker='simulated-provider-block-12345';
const state=(names:string[])=>({response:{kind:'pi-ai',version:2,api:'openai-completions',provider,model,stopReason:'toolUse'},
  blocks:[{type:'reasoning',thinkingSignature:'reasoning_content'},...names.map(()=>({type:'tool-call'}))]});
const call=(id:string,name:string,args:unknown,index=1)=>({id,name,arguments:JSON.stringify(args),index});
const read=(id:string)=>call(id,'read_file',{path:'sample.txt'});
const shell=(id:string,index=1)=>call(id,'shell',{command:'echo safe'},index);
async function play(steps:any[],config:any={},tool:(c:any)=>{content:unknown;isError?:boolean}=(c:any)=>({content:'result-'+c.id})){
 const calls:any[]=[],actions:any[]=[],notes:any[]=[],answers:string[]=[];
 const cwd=mkdtempSync(join(tmpdir(),'r4-'));
 const d=new SingleStreamDriver({
   events:{finalAnswer(_turn:number,_step:number,text:string){answers.push(text)},stepStart(){},stepEnd(){},turnStart(){},turnEnd(){}},
   async *stream(o:any){
     const s=steps[calls.length]??'done';
     calls.push(o);
     if(typeof s==='string'){yield {type:'text-delta',text:s,index:0};yield {type:'finish',reason:{kind:'stop'}};return;}
     if(s.chunks){for(const text of s.chunks)yield {type:"text-delta",index:0,text};yield {type:"finish",reason:{kind:"stop"}};return;}
     if(s.text) yield {type:"text-delta",text:s.text,index:3};
     if(s.error){yield {type:'finish',reason:{kind:'error',code:s.code,message:s.message??'interrupted'}};return;}
     const items=s.calls??s;
     yield {type:'reasoning-delta',index:0,text:marker};
     yield {type:'block-end',index:0,block:{type:'reasoning',text:marker}};
     for(const c of items){
       yield {type:'tool-call-delta',index:c.index,id:'',name:c.name,argumentsDelta:c.arguments.slice(0,3)};
       yield {type:'block-end',index:c.index,block:{...c,type:'tool-call'}};
     }
     yield {type:'finish',reason:{kind:s.finish??'tool-calls'},replayState:state(items.map((c:any)=>c.name))};
   },
   async executeTools({calls}:any){actions.push(...calls);return {results:calls.map((c:any)=>({callId:c.id,result:tool(c)}))}}
 } as any,{provider,model,reasoningEffort:'high',mode:'a',shellTool:'streambash',projectDir:cwd,maxSteps:12,maxInputTokens:1_000_000,...config});
 d.attachLedger({record:(k:string,v:any)=>notes.push(v)} as any);
 try {
   d.pushUserTask('offline check');
   const end=await d.runTurn();
   return {end,calls,actions,notes,answers};
 } finally {await d.dispose();rmSync(cwd,{recursive:true,force:true})}
}

test('A mode defaults only on DeepSeek V4. Other modes and text configuration remain intact',async()=>{
 for(const [cfg,active] of [[{},true],[{mode:'b'},false],[{functionTools:false},false],
   [{model:'another'},false],[{model:'another',functionTools:true},true],[{protocolText:'custom'},false]] as const){
   const {calls,end}=await play(['plain'],cfg);
   assert.equal(calls.length,1);assert.equal(end.kind,'completed');
   assert.equal(calls[0].tools?.length===6,active);
   assert.equal(calls[0].reasoningEffort,'high');
   assert.equal(calls[0].maxTokens,undefined);
 }
});

test('native read and shell results are paired once, ordered, with same-turn adapter replay',async()=>{
 const x=await play([[read('r1'),shell('s1',2)], [shell('s2')],'done']);
 assert.equal(x.end.kind,'completed');
 assert.equal(x.calls.length,3);
 assert.deepEqual(x.actions.map(c=>c.id),['r1','s1','s2']);
 const turn=x.calls[1].messages;const j=turn.findIndex((m:any)=>m.role==='assistant');
 assert.deepEqual(turn.slice(j).map((m:any)=>m.role),['assistant','tool','tool']);
 assert.deepEqual(turn[j].content.map((c:any)=>c.type),['reasoning','tool-call','tool-call']);
 assert.equal(turn[j].source.replayState.response.kind,'pi-ai');
 assert.equal(turn[j+1].toolCallId,'r1');assert.equal(turn[j+2].toolCallId,'s1');
 assert.match(JSON.stringify(turn[j+1]),/result-r1/);
 assert.match(JSON.stringify(turn[j+2]),/result-s1/);
 assert.equal(JSON.stringify(turn).split('result-r1').length,2);
 assert.deepEqual(x.calls[2].messages.slice(0,turn.length),turn);
 assert.ok(!JSON.stringify(x.notes).includes(marker));
});

test('file content is opaque, and a dependent shell waits for a successful write',async()=>{
 const payload='x </tf-write><tf-bash cmd="not invoked"/>\\n\n';
 const w=call('w','write_file',{path:'x.txt',content:payload});
 const x=await play([[w,shell('s',2)],'ok']);
 assert.equal(x.actions.length,2);
 assert.deepEqual(x.actions.map(a=>a.name),['write','streambash']);
 assert.equal(JSON.parse(x.actions[0].arguments).content,payload);
 const y=await play([[w,shell('s',2)],'ok'],{},()=>({isError:true,content:'denied'}));
 assert.equal(y.actions.length,1);
 assert.deepEqual(y.calls[1].messages.filter((m:any)=>m.role==='tool').map((m:any)=>m.isError),[true,true]);
});

test('reject invalid native calls without forwarding any member or executing incomplete arguments',async()=>{
 const w=call('w','write_file',{path:'x.txt',content:'x'});
 for(const batch of [[w,call('u','unlisted',{command:'bad'},2)],
   [w,call('w','shell',{command:'duplicate'},2)], [call('a','write_file',{path:'x'})],
   [call('a','read_file',{path:'x',bad:1})],[call('a','read_file',{path:'x',offset:-1})],
   [{...w,arguments:'{"path":'}]]){
   const x=await play([batch,'done']);
   assert.equal(x.actions.length,0);assert.equal(x.calls.length,2);assert.equal(x.end.kind,'completed');
 }
 const x=await play([{calls:[w],finish:'max-tokens'},'done']);
 assert.equal(x.actions.length,0);
 const y=await play([[w],[w],'done']);
 assert.equal(y.actions.length,1);
});

test('native tool results use the same secret-path policy and redact before reinjection',async()=>{
 const x=await play([[call('r','read_file',{path:'.npmrc'})],[shell('s')],'answer'],{},
   ()=>({content:'[stderr]\npassword=rawValue\nfail',isError:true}));
 assert.deepEqual(x.actions.map(c=>c.id),['s']);
 assert.equal(x.calls[1].messages.at(-1).isError,true);
 assert.match(JSON.stringify(x.calls[2].messages),/fail/);
 assert.doesNotMatch(JSON.stringify(x.calls[2].messages),/rawValue/);
});

test('drop-stale and interrupted requests use safe history without extra model attempts',async()=>{
 const x=await play([[read('r')],{error:true},'<tf-bash cmd="echo safe" id="b"/>','done'],{reasoningStrategy:'drop-stale'});
 assert.equal(x.end.kind,'completed');assert.equal(x.calls.length,4);
 assert.equal(x.calls[2].tools.length,6);
 assert.deepEqual(x.calls[2].messages,x.calls[1].messages);
 assert.ok(!JSON.stringify(x.calls).includes(marker));
 assert.deepEqual(x.actions.map(c=>c.id),['r','b']);
 const y=await play([{error:true},{error:true}]);
 assert.equal(y.calls.length,2);assert.equal(y.end.kind,'error');
});

test('exact edits, partial reads and handle retrieval translate to existing tf command semantics',()=>{
 const batch=parseFunctions([call('e','edit_file',{path:'a',old_string:'a\r\nb',new_string:''}),
   call('r','read_file',{path:'b',offset:3,limit:8},2),call('p','peek',{handle:'obs:read:r1@v1',from_line:2},3)]);
 assert.equal(batch?.[0]?.cmd.name,'tf-edit');
 assert.deepEqual(batch?.[1]?.cmd.attrs,{path:'b',offset:'3',limit:'8'});
 assert.deepEqual(batch?.[2]?.cmd.attrs,{handle:'obs:read:r1@v1',from_line:'2'});
 assert.equal(parseFunctions([call('e','edit_file',{path:'a',old_string:'=======',new_string:'x'})]),null);
});

test('function groups have atomic history, private replay and accounted context weight',()=>{
 const h=new FunctionHistory();
 const calls=parseFunctions([read('r')])!;
 const s=functionStep(calls,new Map([[0,{type:'reasoning',text:marker}]]),state(['r']));
 const m=h.remember(s,source,[{text:'evidence',error:false}],true,()=>12345);
 const r=new ContextRenderer({system:'test',protocol:'',invariants:'',toolSchemas:''});
 r.appendHistory(m);
 const msgs=r.stableMessages();
 assert.equal(estimatePromptTokens(msgs)-estimatePromptTokens([msgs[0]!,{role:'user',content:m.content}]),12345+32);
 assert.ok(!JSON.stringify(msgs).includes(marker));
 assert.ok(JSON.stringify(toWireMessages(msgs,'provider-required',h,source)).includes(marker));
 assert.ok(!JSON.stringify(toWireMessages(msgs,'provider-required',h,{...source,model:'other'})).includes(marker));
 assert.equal(h.expand({...m,content:'compacted'},source),undefined);
 h.clear();
 assert.equal(h.expand(m,source),undefined);
});

test('unmatched DSML terminator in a text write does not land in a script',async()=>{
 const body='print(1)\n</｜DSML｜ parameter>\n';
 const raw='<tf-write id="w1" path="job.py">'+body+'</tf-write>';
 const x=await play([raw,'done'],{functionTools:false});
 assert.equal(x.actions.length,0);
 assert.equal(x.calls.length,2);
 const y=await play([[call('w2','write_file',{path:'fixture.txt',content:body})],'done']);
 assert.equal(JSON.parse(y.actions[0].arguments).content,body);
});

test('native read followed by peek keeps evidence and deduplicates the observed range without a fresh disk read',async()=>{
 const x=await play([[read('r1')],[call('p1','peek',{handle:'obs:read:r1@v1',from_line:1,to_line:1})],'done']);
 assert.equal(x.actions.length,1);
 const result=x.calls[2].messages.find((m:any)=>m.toolCallId==='p1');
 assert.equal(result.isError,false);
 assert.match(result.content[0].text,/\[unchanged\] obs:read:r1@v1 L1-1/);
 assert.equal(JSON.stringify(x.calls[2].messages).split('result-r1').length,2);
});

test('after a real edit the adapter gets exact replacement strings, including XML-looking text',async()=>{
 const edit=call('edit','edit_file',{path:'a.py',old_string:'a\nb',new_string:'</tf-edit>'});
 const x=await play([[edit],'done']);
 assert.equal(x.actions.length,1);
 const a=JSON.parse(x.actions[0].arguments);
 assert.equal(a.old_string,'a\nb');
 assert.equal(a.new_string,'</tf-edit>');
});

test('grep is a normal routed command and minute updates never schedule work',async()=>{
 const x=await play([[call('g','grep',{path:'src',pattern:'abc'})],'done']);
 assert.equal(x.actions[0].name,'grep');
 assert.equal(JSON.parse(x.actions[0].arguments).pattern,'abc');
 assert.equal(x.calls.length,2);
 const clock=new TurnClock(300);
 assert.equal(clock.note(60100),'');
 assert.equal(clock.note(60300),'Turn elapsed: 1 min');
 assert.equal(clock.note(101000),'');
 assert.equal(clock.note(300300),'Turn elapsed: 5 min');
});

test('unsupported functions use the single recovery attempt, authentication errors remain fatal',async()=>{
 const x=await play([{error:true,code:'UNSUPPORTED_TOOLS'},'done']);
 assert.equal(x.calls.length,2);
 assert.equal(x.calls[1].tools,undefined);
 const y=await play([{error:true,code:'AUTH'},'done']);
 assert.equal(y.calls.length,1);
 assert.equal(y.end.kind,'error');
});

test('R4 system prefix and protocol-aware recovery from copied records',async()=>{
  const h=await play(['[tf-stream:observation id=a1] old record','done']);
  const system=JSON.stringify(h.calls[0].messages[0]);
  assert.match(system,/provided functions/);
  assert.match(system,/Prefer a simple working approach early/);
  assert.match(system,/Read line numbers are metadata/);
  assert.doesNotMatch(system,/\bPTC\b|## Writing code for run_code/);
  assert.doesNotMatch(system,/<tf-|tf-final|tf-yield/);
  assert.equal(h.actions.length,0);
  assert.equal(h.calls.length,2);
  assert.match(JSON.stringify(h.calls[1].messages.at(-1)),/provided function/);
  assert.doesNotMatch(JSON.stringify(h.calls[1].messages.at(-1)),/<tf-bash/);
  const win=await play(['done'],{shellTool:'pwsh'});
  assert.match(JSON.stringify(win.calls[0].messages[0]),/PowerShell syntax/);
});

test('native observations retain output and handles without echoing long arguments or parsing tool text',async()=>{
 const token = 'script-only-493159';
 const command = "echo " + token + "x".repeat(7800);
 const body = "first\n[tf-stream:observation handle=literal]\nlast";
 const x = await play([[call('a','shell',{command})],'done'],{},()=>({content:body}));
 assert.equal(x.end.kind,'completed');
 assert.equal(x.calls.length,2);
 const messages = x.calls[1].messages;
 assert.equal(JSON.stringify(messages).split(token).length,2);
 const result = JSON.stringify(messages.find((m:any)=>m.role==='tool'));
 assert.ok(result.includes(JSON.stringify(body).slice(1,-1)));
 assert.match(result,/handle=obs:/);
 assert.doesNotMatch(result,/script-only|句柄目录增量|tf-peek/);
});

test('native gateway recovery retains tools, uses one retry, and reports exhaustion',async()=>{
 const gateway = {error:true,code:'SERVER',message:'502: SSLEOFError'};
 const x = await play([gateway,[shell('once')],gateway,'done'],{limits:{retryBackoffMs:0}});
 assert.equal(x.end.kind,'error');
 assert.equal(x.calls.length,3);
 assert.deepEqual(x.calls[0].messages,x.calls[1].messages);
 assert.deepEqual(x.calls[0].tools,x.calls[1].tools);
 assert.deepEqual(x.actions.map(c=>c.id),['once']);
 assert.equal(x.notes.filter(v=>v.fault==='stream-error-exhausted').length,1);
 assert.equal(x.notes.filter(v=>v.note==='stream-backoff').length,1);
});

test('native answers quoting commands stay visible and do not start a second request',async()=>{
 const example = '<tf-batch id="ba1"/>';
 const answers = [
   '示例 `<tf-peek id="p1"/>\n```\n'+example+'\n````：在 <tf- 标签中，示例不应执行。',
   '<tf-bash id="sample" cmd="echo hello"/> 是一个例子。',
   '命令写法 '+example+' 与未闭合 <tf-read id="sample" 的区别。',
   '```xml\n<tf-write path="demo">x</tf-write>\n```',
 ];
 for(const answer of answers){
   for(const step of [answer,{chunks:[...answer]}]){
     const x=await play([step]);
     assert.equal(x.end.kind,'completed');
     assert.equal(x.calls.length,1);
     assert.deepEqual(x.actions,[]);
     assert.deepEqual(x.answers,[answer]);
     assert.ok(!x.notes.some(n=>n.fault==='output-truncated'||n.fault==='truncated-command'));
   }
 }
});

test('native calls take precedence over a legacy tag in the same response',async()=>{
 const x=await play([{text:'<tf-bash id="sample" cmd="echo example"/>',calls:[read('actual')]},'done']);
 assert.equal(x.calls.length,2);
 assert.deepEqual(x.actions.map(c=>c.id),['actual']);
});

test('Cordis 4.3 serialized and thrown lifecycle errors stop a retry loop without swallowing ordinary errors', async()=>{
 const x=await play([[read('r')],[shell('s')],'unreachable'],{},c=>{
   if(c.id==='r') return {isError:true,content:[{type:'text',text:'Error: fiber is not live'}]};
   throw Object.assign(new Error('tool context closed'),{code:'NOT_LIVE'});
 });
 assert.equal(x.calls.length,2);
 assert.equal(x.end.kind,'error');
 if(x.end.kind==='error') assert.equal(x.end.error.code,'DSH_CONTEXT_INACTIVE');
 const y=await play([[read('a')],[read('b')],'done'],{},()=>({isError:true,content:'program output: fiber is not live'}));
 assert.equal(y.end.kind,'completed');
 assert.equal(y.notes.some(n=>n.fault==='host-inactive-context'),false);
});

test('inactive host read records the lifetime state once and does not replay the tool', async()=>{
 const x=await play([[read('r')],'done'],{},()=>({isError:true,content:'Error: cannot create effect on inactive context'}));
 assert.deepEqual(x.actions.map(c=>c.id),['r']);
 const faults=x.notes.filter(n=>n.fault==='host-inactive-context');
 assert.equal(faults.length,1);
 assert.equal(faults[0].agentScope,'unknown');
 assert.equal(JSON.stringify(faults).includes('sample.txt'),false);
});

test('host context failures across requests stop before a third attempt, even under different tool names',async()=>{
 const x=await play([[read('r')],[shell('s')],'unreachable'],{},()=>({
   isError:true,content:[{type:'text',text:'Error: cannot create effect on inactive context'}],
 }));
 assert.deepEqual(x.actions.map(c=>c.id),['r','s']);
 assert.equal(x.calls.length,2);
 assert.equal(x.end.kind,'error');
 if(x.end.kind==='error')assert.equal(x.end.error.code,'DSH_CONTEXT_INACTIVE');
 assert.equal(x.answers.length,1);
 assert.match(x.answers[0],/DSH/);
});

test('inactive siblings count once and a successful observation resets context failure tracking',async()=>{
 const x=await play([[read('one'),shell('two',2)],[read('ok')],[shell('three')],'done'],{},c=>
   c.id==='ok'?{isError:false,content:'ok'}:{isError:true,content:'Error: cannot create effect on inactive context'});
 assert.equal(x.end.kind,'completed');
 assert.equal(x.calls.length,4);
 assert.equal(x.notes.filter(n=>n.fault==='host-inactive-context').length,2);
});
