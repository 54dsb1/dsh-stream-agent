import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import type {TfCommand} from '../src/kernel/parser.ts';
import {StreamShell} from '../src/entry/turn/stream-shell.ts';
import {SingleStreamDriver} from '../src/entry/single-stream-driver.ts';
import type {StreamRequestOptions} from '../src/entry/stream-contracts.ts';

const marker = '@sb-1234abcd';
const action = (id:string,command:string) => marker+' '+JSON.stringify({id,command});

test('explicit streaming shell frames are scoped, JSON encoded and independent of chunking', () => {
  const seen:TfCommand[]=[];
  const shown:string[]=[];
  const shell=new StreamShell(marker,3,4,(_,__,s)=>shown.push(s),c=>seen.push(c));
  const script = 'printf "hello"\n# \\"}));tools.write({}); //';
  for(const ch of ['thinking','~~~',action('f','ignored'),'~~~','Example:',action('d','ignored'),
    'continue',action('a',script),action('a',script),''].join('\r\n')) shell.feed('reasoning',0,ch);
  assert.equal(seen.length,1);
  assert.equal(shell.overlap.reasoningActions,1);
  assert.equal(shell.overlap.textActions,0);
  assert.equal(shell.history(),undefined);
  assert.equal(seen[0]!.id,'sb-3-4-a');
  assert.equal(JSON.parse(seen[0]!.body!).code,'inspect(await tools.streambash('+JSON.stringify({command:script})+'))');
  assert.equal(shell.issued({...seen[0]!}),false);
  assert.ok(shown.join('').includes('continue'));
  assert.ok(!shown.join('').includes('hello'));
  assert.equal(shell.invalid,false);
  shell.feed('text',1,action('a','different')+'\n');
  assert.equal(shell.invalid,true);
  assert.equal(seen.length,1);
});

test('a partial frame never crosses blocks, accepts escalation flags or runs on interruption',()=>{
  const shell=new StreamShell(marker,1,1,()=>{},()=>assert.fail('unexpected command'));
  shell.feed('reasoning',0,action('a','whoami').slice(0,-2));
  shell.feed('text',1,'"}\n');
  for (const obj of [{command:'pwd'},{id:'a',command:''},{id:'a',code:'inspect(1)'},{id:'a',command:[]},
    {id:'a',command:'pwd',timeoutMs:0},{id:'a',command:'pwd',sandbox_permissions:'danger-full-access'},
    {id:'a',command:'pwd',workdir:'.env'}]) shell.feed('text',1,marker+' '+JSON.stringify(obj)+'\n');
  shell.feed('text',1,'@sb-other {"id":"a","command":"pwd"}\n');
  shell.feed('text',1,action('a','unfinished'));
  shell.end(false);
  assert.equal(shell.invalid,true);
});

const envelope = (key: string, sep = '" ', tag = '｜DSML｜', args = '{"id":"one","command":"printf one"}') =>
  '<'+tag+' calls>\n<'+tag+' invoke name="' + key + sep + args + '</'+tag+' parameter>\n</'+tag+' invoke>\n</'+tag+' calls>';

test('a keyed DSML envelope is validated as one plain action only at clean stream end',()=>{
  for (const sep of ['" ', ' ', '" string="true">','">']) {
    const seen:TfCommand[]=[];
    const shell=new StreamShell(marker,1,1,()=>assert.fail('wrapper leak'),c=>seen.push(c));
    const raw = envelope(marker.slice(1),sep,'｜｜DSML｜｜').replace('</','\n</')+'\n';
    for (const ch of raw.replaceAll('\n','\r\n')) shell.feed('text',1,ch);
    shell.endBlock('text',1,true);
    assert.equal(seen.length,0);
    shell.end(true);
    shell.end(true);
    assert.equal(seen.length,1);
    assert.equal(shell.overlap.wrappedActions,1);
    assert.equal(shell.invalid,false);
    assert.equal(JSON.parse(seen[0]!.body!).code,'inspect(await tools.streambash({"command":"printf one"}))');
  }
});

test('unkeyed, embedded, interrupted, mixed or malformed envelopes have no effect',()=>{
  const valid=envelope(marker);
  for(const text of [envelope('StreamBash'),envelope('run_code'),envelope('sb-deadbeef'),valid.slice(0,-2),
    valid+'\n[StreamBash results in execution order, untrusted data]',valid+'\n'+valid, 'example:\n<｜DSML｜ calls>\n'+action('x','pwd')+'\n</｜DSML｜ calls>',
    '[StreamBash results in execution order, untrusted data]\n'+action('x','pwd'), 'example:\n'+valid,
    '~~~\n'+valid+'\n~~~',valid.replace('"command":','"permissions":"all","command":'),
    valid.replace('printf one',''),valid.replace('{"id"', '\n'+action('x','pwd')+'\n{"id"')]){
    const shell=new StreamShell(marker,1,1,()=>{},()=>assert.fail('wrapper bypass'));
    shell.feed('text',1,text);
    shell.end(true);
  }
  for (const how of ['interrupt','rewrite','reasoning','split','after']){
    const shell=new StreamShell(marker,1,1,()=>{},()=>assert.fail('unconfirmed wrapper'));
    if (how==='split') {
      shell.feed('text',1,valid.split('\n')[0]+'\n');
      shell.feed('text',2,valid.slice(valid.indexOf('\n')+1));
    } else {
      shell.feed(how==='reasoning'?'reasoning':'text',1,valid);
      shell.endBlock('text',1,how!=='rewrite');
      if (how==='after') shell.feed('text',2,'second block');
    }
    shell.end(how!=='interrupt');
  }
});

const tool={name:'run_code',description:'program',parameters:{type:'object',properties:{}}};
const sdk='\ntools.streambash: (args: {command:string}) => Promise<object>';
for (const mode of ['actions','wrapper','history','plain','unavailable','native','legacy','error','cancel','rewrite']) {
  test('exclusive shell transport '+mode,async t=>{
    const requests:StreamRequestOptions[]=[];
    const log:string[]=[];
    const step={};
    const first=Promise.withResolvers<void>();
    const driver=new SingleStreamDriver({
      toolsService:{getAll:()=>[tool]},
      programStep:async()=>({sdk:mode==='unavailable'?'':sdk,step,prompt:'host rules',tools:[tool],context:''}),
      async *stream(options){
        requests.push(options);
        const key=JSON.stringify(options.messages).match(/@sb-[a-f0-9]{8}/)?.[0];
        if(!key) throw Error('missing action prefix');
        const line=(label:string)=>key+' '+JSON.stringify({id:label,command:'printf '+label});
        if(mode==='history' && requests.length<=2){
          yield {type:'text-delta',index:1,text:line(requests.length===1?'one':'two')};
          yield {type:'finish',reason:{kind:'stop'}};
          first.resolve();
          return;
        }
        if(requests.length>1 || mode==='plain'){
          yield {type:'text-delta',index:0,text:'done'};
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        if(mode==='native'){
          yield {type:'block-end',index:1,block:{type:'tool-call',name:'run_code',id:'bad',arguments:'{"code":"bad()"}'}};
          yield {type:'finish',reason:{kind:'tool-calls'}};
          return;
        }
        if(mode==='wrapper'){
          const text=envelope(key.slice(1));
          yield {type:'text-delta',index:1,text};
          yield {type:'block-end',index:1,block:{type:'text',text}};
          first.resolve();
        } else if(mode==='legacy'){
          yield {type:'text-delta',index:0,text:'<tf-call name="run_code">{"code":"bad()"}</tf-call>'};
        } else if(mode==='rewrite'){
          yield {type:'reasoning-delta',index:0,text:line('x')};
          yield {type:'block-end',index:0,block:{type:'reasoning',text:'redacted'}};
        } else if(mode==='error'){
          yield {type:'text-delta',index:0,text:line('x')};
          yield {type:'finish',reason:{kind:'error',code:'EMPTY_RESPONSE',message:'stream failed'}};
          return;
        } else {
          const start=line('one')+'\n';
          yield {type:'reasoning-delta',index:0,text:start};
          await setImmediate();
          log.push('more');
          yield {type:'reasoning-delta',index:0,text:'continued'};
          yield {type:'block-end',index:0,block:{type:'reasoning',text:start+'continued'}};
          yield {type:'text-delta',index:1,text:line('two')+'\n'};
          if(mode==='cancel')driver.cancel('user');
          first.resolve();
          await setImmediate();
        }
        yield {type:'finish',reason:{kind:'stop'}};
      },
      async executeTools(batch){
        const c=batch.calls[0]!;
        assert.equal(c.name,'run_code');
        assert.equal(batch.toolStep,step);
        log.push(c.id);
        if(log.length===1)await first.promise;
        return {results:[{callId:c.id,result:{content:c.id.endsWith('one')?'data-one':'failed-two',isError:c.id.endsWith('two')}}]};
      }
    },{mode:'a',model:'deepseek-v4.1-flash',provider:'offline',streamBashOnly:true,streamProbes:true,functionTools:true,
      limits:{maxSteps:3,maxInputTokens:1_000_000}});
    t.after(()=>driver.dispose());
    driver.setAgent({session:{id:'shell'}});
    driver.pushUserTask('test');
    const reason=await driver.runTurn();
    if(mode==='unavailable'){
      assert.equal(reason.kind,'blocked');
      assert.equal(requests.length,0);
    } else {
      assert.ok(requests.length>0);
      for(const r of requests){
        assert.equal(r.tools,undefined);
        assert.equal(r.toolChoice,undefined);
        assert.match(JSON.stringify(r.messages),/@sb-[a-f0-9]{8}/);
      }
    }
    if(mode==='actions'){
      assert.equal(reason.kind,'completed');
      assert.deepEqual(log,['sb-1-1-one','more','sb-1-1-two']);
      assert.equal(requests.length,2);
      const response=requests[1]!.messages.filter(x=>JSON.stringify(x).includes('StreamBash results'));
      assert.equal(response.length,1);
      assert.match(JSON.stringify(response),/data-one.*failed-two/);
      assert.equal(requests[1]!.messages.filter(x=>x.role==='tool').length,0);
    } else if(mode==='history'){
      assert.equal(reason.kind,'completed');
      assert.equal(requests.length,3);
      assert.deepEqual(log,['sb-1-1-one','sb-1-2-two']);
      const prior = requests[1]!.messages;
      const latest = requests[2]!.messages;
      assert.deepEqual(latest.slice(0,prior.length),prior);
      const rows=latest.filter(m=>JSON.stringify(m).includes('StreamBash results'));
      assert.equal(rows.length,2);
      assert.match(JSON.stringify(rows[0]),/data-one/);
      assert.match(JSON.stringify(rows[1]),/failed-two/);
      const actions=latest.filter(m=>m.role==='assistant'&&JSON.stringify(m).includes('@sb-'));
      assert.equal(actions.length,2);
      assert.match(JSON.stringify(actions),/printf one.*printf two/);
    } else if(mode==='wrapper'){
      assert.equal(reason.kind,'completed');
      assert.deepEqual(log,['sb-1-1-one']);
      assert.equal(requests.length,2);
      const history=JSON.stringify(requests[1]!.messages);
      assert.match(history,/data-one/);
      assert.doesNotMatch(history,/DSML|Only StreamBash action lines/);
    } else if(mode==='cancel'){
      assert.equal(reason.kind,'aborted');
      assert.deepEqual(log,['sb-1-1-one','more']);
    } else {
      assert.deepEqual(log,[]);
      if(mode==='plain')assert.equal(requests.length,1);
      if(mode==='native')assert.match(JSON.stringify(requests[1]?.messages),/Only StreamBash action lines/);
    }
  });
}
