import test from 'node:test';
import assert from 'node:assert/strict';
import {SingleStreamDriver,createSessionEventWriter} from '../dist/entry/loop.js';
import {focusWords,foldRuns,evidenceSummary} from '../dist/kernel/attention.js';
import {formatResult,terminalPresentation} from '../dist/entry/streambash.js';
test('stream settlement and final answer are idempotent',()=>{
  const rows=[];
  const writer=createSessionEventWriter({append:(type,data)=>rows.push({type,data})});
  const result=writer.assistantMessage(1,1,'ok',{finish:{kind:'stop'}});
  assert.equal(result.seq,1);
  writer.finalAnswer(1,1,'ok');
  assert.equal(rows.length,1);
  writer.finalAnswer(2,1,'ok');
  assert.equal(rows.length,2);
  writer.assistantMessage(3,1,'',{finish:{kind:'aborted'},reasoning:'partial'});
  assert.equal(rows.at(-1).data.interrupted,true);
});
test('preserve facts on repeated cuts',()=>{
  const terms=focusWords('Track blocking findings for ALPHA_QUOTA and BETA_PATH.');
  const noise='0 payload unchanged 0123456789\n'.repeat(300);
  const tool=noise+'const ALPHA_QUOTA = 7319\nERROR BETA_PATH = assets/blue.db\n'+noise;
  assert.match(foldRuns(tool),/L1-300 ×300/);
  const cost=s=>Math.ceil(s.length/3);
  let t=evidenceSummary([{role:'user',content:'Never delete existing results. 必须保留证据'},{role:'tool',content:tool,meta:{handle:'obs:shell:12',status:'failed'}}],terms,1600,450,cost);
  for(let i=0;i<8;i++){
    t=evidenceSummary([{role:'user',content:t,extractedLines:t.split('\n').slice(1)},{role:'tool',content:noise+'iteration '+i,meta:{handle:'obs:shell:'+i}}],terms,1600,450,cost);
    for(const fact of ['7319','assets/blue.db','必须保留证据'])assert.ok(t.includes(fact),fact);
    assert.ok(t.length<=1600&&cost(t)<=450);
  }
});
test('stdout and exit code remain available to the model',()=>{
  const t=formatResult({exitCode:7,stdout:'中文\n',stderr:'诊断',timedOut:false,truncated:false});
  assert.match(t,/中文\n\[stderr\]\n诊断\n\[exit code: 7\]/);
});
test('block-end suffixes survive; duplicated complete blocks appear only once',async()=>{
  const rows=[];
  const events=createSessionEventWriter({append:(type,data)=>rows.push({type,data})});
  const frames=[];
  const driver=new SingleStreamDriver({events,emitHostEvent:(_,value)=>frames.push(value.frame),
    async *stream(){
      yield {type:'text-delta',index:0,text:'Here are '};
      yield {type:'block-end',index:0,block:{type:'text',text:'Here are my '}};
      yield {type:'block-end',index:0,block:{type:'text',text:'Here are my '}};
      yield {type:'block-end',index:1,block:{type:'text',text:'findings.'}};
      yield {type:'finish',reason:{kind:'stop'}};
    }, async executeTools(){throw Error('no tool expected')}
  },{mode:'a',model:'test',provider:'mock',maxSteps:1,stallReentries:0,finalCheck:false});
  driver.setAgent({});driver.setIdentity('display-test','bench');driver.pushUserTask('Summarize.');
  try{await driver.runTurn()}finally{await driver.dispose()}
  const text=rows.filter(r=>r.type==='assistant/message').map(r=>r.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('')).join('');
  assert.equal(text.trim(),'Here are my findings.');
  assert.equal(frames.filter(f=>f.chunk?.type==='text-delta').map(f=>f.chunk.text).join(''),'Here are my findings.');
  assert.equal(frames.at(-1).outcome.kind,'committed');
});
test('terminal progress and exit statuses are separated from model content',()=>{
  const terminal=terminalPresentation('C:/work');
  const args={command:'test'};
  const card=terminal.presentCall(args);
  assert.equal(card.cwd,'C:/work');
  const r={content:[{type:'text',text:'15%\r100%\r\n\x1b[31mERROR\x1b[0m\n[exit code: 7]'}],meta:{exitCode:7}};
  const shown=terminal.presentResult(args,r);
  assert.equal(shown.output,'100%\nERROR');
  assert.equal(shown.exitCode,7);
  assert.equal(terminal.presentResult(args,{content:'[exit code: 12]',meta:{exitCode:0}}).output,'[exit code: 12]');
});

test('native streambash passes status, stderr and UTF-8 output to the terminal renderer',{skip:process.platform!=='win32'},async()=>{
  let definition;
  const {default:apply}=await import('../dist/entry/streambash.js');
  const services={
    tools:{register(def){definition=def;return ()=>{};}},
    sandboxPolicy:{resolve:()=>({mode:'danger-full-access',workspaceRoot:process.cwd()})},
  };
  const dispose=apply({...services,get:key=>services[key]},{fallback:false});
  try {
    assert.equal(dispose.native,true);
    const args={command:"printf '成功\\n'; printf '诊断\\n' >&2; exit 7"};
    const value=await definition.execute(args,{});
    const result={content:definition.output.render(args,value),meta:definition.output.presentationMeta(args,value)};
    const card=definition.presentResult(args,result);
    assert.equal(card.exitCode,7);
    assert.match(card.output,/成功\n\[stderr\]\n诊断/);
    assert.ok(!card.output.includes('[exit code: 7]'));
    assert.ok(result.content[0].text.includes('[exit code: 7]'));
  }finally{dispose();}
});
