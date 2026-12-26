// Real DSH adapter + in-memory model, no network/API key, no file or shell tools.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const here=resolve(process.argv[2]||'.');
const load=p=>import(pathToFileURL(p).href);
const { PiAiAdapter }=await load(join(process.env.DSH_HOST_MODULES,'dsh-llm-pi-ai/lib/index.js'));
const model='deepseek-v4.1-flash',provider='offline';

async function exercise(dir) {
  const { SingleStreamDriver }=await load(join(dir,'dist/entry/loop.js'));
  const { resolveControlState }=await load(join(dir,'dist/entry/control-state.js'));
  const tmp=mkdtempSync(join(tmpdir(),'dsh-r4-adapter-'));
  // Preserve the actual legacy configuration, including its contradictory tier.
  const overlay={mode:'a',channel:'standard',tier:'standard'};
  const {mode,channel,tier}=resolveControlState(overlay,tmp);
  const contexts=[],degraded=[],notes=[];
  const adapter=new PiAiAdapter({resolveApiKey:async()=>undefined,onReplayDegrade:d=>degraded.push(d)});
  const snapshot={
    profiles:new Map([[provider,{modelErrors:new Map(),streamIdleTimeoutMs:10000}]]),
    models:{
      getModel:()=>({id:model,provider,api:'openai-completions',input:['text'],reasoning:true,contextWindow:1_000_000,
        baseUrl:'http://127.0.0.1.invalid/',thinkingLevelMap:{high:'high'}}),
      async *streamSimple(_,ctx,options) {
        contexts.push({ctx,effort:options.reasoning});
        const n=contexts.length;
        const message={role:'assistant',api:'openai-completions',model,provider,usage:{input:120,output:40,totalTokens:160},
          stopReason:n<=2?'toolUse':'stop',content:[]};
        if(n<=2) {
          const think={type:'thinking',thinking:'offline marker',thinkingSignature:'reasoning_content'};
          const toolCall={type:'toolCall',id:'call_'+n,name:n===1?'read_file':'shell',
            arguments:n===1?{path:'demo.md'}:{command:'echo probe'}};
          message.content.push(think,toolCall);
          yield {type:'thinking_start',contentIndex:0,partial:message};
          yield {type:'thinking_delta',contentIndex:0,delta:think.thinking,partial:message};
          yield {type:'thinking_end',contentIndex:0,content:think.thinking,partial:message};
          yield {type:'toolcall_start',contentIndex:1,partial:message};
          yield {type:'toolcall_delta',contentIndex:1,partial:message,delta:JSON.stringify(toolCall.arguments)};
          yield {type:'toolcall_end',contentIndex:1,partial:message,toolCall};
        } else {
          message.content.push({type:'text',text:'done'});
          yield {type:'text_delta',contentIndex:0,delta:'done',partial:message};
          yield {type:'text_end',contentIndex:0,content:'done',partial:message};
        }
        yield {type:'done',message};
      }
    }
  };
  const executed=[];
  const driver=new SingleStreamDriver({
    async *stream(o){
      const stream=adapter.streamWithSnapshot(o,snapshot);
      try {yield* stream;} catch(e){console.error(e.message);throw e;}
    },
    async executeTools({calls}) {
      return {results:calls.map(c=>{
        executed.push(c.name);
        return {callId:c.id,result:{content:'observation '+c.id}};
      })};
    }
  },{mode,channel,tier,provider,model,reasoningEffort:'high',shellTool:'streambash',observationMaxChars:8000,
    maxInputTokens:1_000_000,compactionMode:'fixed',compactionHighWater:0.35,compactionLowWater:0.20,
    compactionGovernance:{enabled:true,modelWindows:{[model]:1_000_000}},maxParallelToolCalls:3,projectDir:tmp,maxSteps:6});
  driver.attachLedger({record:(_,v)=>notes.push(v)});
  try {
    assert.equal(driver.effectiveLimits().maxInputTokens,1_000_000);
    driver.pushUserTask('offline adapter smoke');
    const end=await driver.runTurn();
    assert.equal(end.kind,'completed',JSON.stringify(end));
    assert.equal(contexts.length,3);
    assert.deepEqual(executed,['read','streambash']);
    assert.deepEqual(degraded,[]);
    assert.equal(notes.filter(n=>n.note==='function-results').length,2);
    for (const [k,{ctx,effort}] of contexts.entries()) {
      assert.equal(effort,'high');
      assert.equal(ctx.tools.length,6);
      assert.deepEqual(ctx.messages.slice(0,contexts[0].ctx.messages.length),contexts[0].ctx.messages);
      const pairs=ctx.messages.slice(contexts[0].ctx.messages.length);
      assert.equal(pairs.length,k*2);
      for(let i=0;i<k;i++) {
        const assistant=pairs[2*i], tool=pairs[2*i+1];
        assert.equal(assistant.role,'assistant');
        assert.deepEqual(assistant.content.map(b=>b.type),['thinking','toolCall']);
        assert.equal(assistant.content[0].thinkingSignature,'reasoning_content');
        assert.equal(tool.role,'toolResult');
        assert.equal(tool.toolCallId,assistant.content[1].id);
        assert.ok(JSON.stringify(tool.content).includes('observation '+tool.toolCallId));
      }
    }
    console.log(JSON.stringify({adapter:'DSH PiAiAdapter',requests:contexts.length,executed,replayDegraded:degraded.length,
      nativePairs:2,networkRequests:0,context:1_000_000,reasoning:'high'}));
    // Ignore only adapter timestamps. Compare tool schemas, system prompt, IDs,
    // observation bodies, thinking signatures and all previous messages.
    return JSON.parse(JSON.stringify(contexts,(key,value)=>key==='timestamp' ? 0 : value));
  } finally {await driver.dispose();rmSync(tmp,{recursive:true,force:true});}
}

const candidate=await exercise(here);
if (process.argv[3]) {
  const reference=await exercise(resolve(process.argv[3]));
  const contract = process.argv[4] === '--contract';
  const ignored = ['timestamp'];
  if (contract) {
    // Each run already checked the actual observation and call pairing above.
    // Permit only intentional prompt/feedback edits on the compatibility pass.
    for (const {ctx} of [...candidate,...reference]) {
      delete ctx.systemPrompt;
      for (const message of ctx.messages) if (message.role === 'toolResult') delete message.content;
    }
    ignored.push('systemPrompt','toolResult.content');
  }
  assert.deepEqual(candidate,reference);
  console.log(JSON.stringify({[contract ? 'contractMatched' : 'referenceMatched']:true,requests:candidate.length,ignored}));
}
