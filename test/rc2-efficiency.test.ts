import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChangeEntry } from '../src/kernel/change-store.ts';
import { ProgressAdvice, TimingWindow, repetitiveReasoning } from '../src/kernel/progress.ts';
import { RESULT_STORE_DEFAULTS } from '../src/kernel/result-store.ts';
import { StreamBlocks, RequestUsage } from '../src/entry/stream-blocks.ts';
import { nativeShellNote } from '../src/entry/stream-prompts.ts';
import { StreamRecovery, recoveryDelay } from '../src/entry/stream-recovery.ts';
import { WorkspaceChanges } from '../src/entry/workspace-changes.ts';
import { WorkspaceFiles } from '../src/entry/workspace-files.ts';
import { WorkspaceResults } from '../src/entry/workspace-results.ts';

test('late ID and missing continuation IDs do not duplicate host tool calls', () => {
  const blocks = new StreamBlocks();
  for (const [id,argumentsDelta] of [['','{"x":'], ['call_1','1'], ['','}']]) {
    blocks.add({type:'tool-call-delta',index:2,id,argumentsDelta,name:'read'},false);
  }
  blocks.add({type:'block-end',index:2,block:{type:'tool-call',name:'read',id:'call_1'}},false);
  assert.deepEqual(blocks.hostCalls(1,1), [{id:'call_1',name:'read',arguments:'{"x":1}',index:2}]);
  blocks.add({type:'tool-call-delta',index:2,id:'other',argumentsDelta:''},false);
  assert.equal(blocks.invalid,true);
  assert.deepEqual(blocks.hostCalls(1,1),[]);
});

test('streamed text suffix is parsed once and reused IDs on different indices are refused', () => {
  const blocks = new StreamBlocks();
  blocks.appendText(0,'first');
  assert.equal(blocks.endText(0,'first second',assert.fail),' second');
  assert.equal(blocks.endText(0,'first second',assert.fail),'');
  for (const index of [1,2]) blocks.add({type:'tool-call-delta',index,id:'reused',argumentsDelta:'{}'},false);
  assert.equal(blocks.invalid,true);
  assert.deepEqual(blocks.hostCalls(1,1),[]);
});

test('cache counters preserve missing fields and zeroes', () => {
  const usage = new RequestUsage();
  const total = {inputTokens:9,outputTokens:4,cacheReadTokens:1,cacheWriteTokens:2};
  assert.equal(usage.event(),undefined);
  usage.add({inputTokens:10,outputTokens:3},total);
  usage.add({inputTokens:0,outputTokens:5,cacheReadTokens:0},total);
  assert.deepEqual(usage.event(),{inputTokens:10,outputTokens:8,cacheReadTokens:0});
  assert.deepEqual(total,{inputTokens:19,outputTokens:12,cacheReadTokens:1,cacheWriteTokens:2});
});

test('gateway error burst gets one staggered recovery with no native fallback', () => {
  const recovery = new StreamRecovery();
  const error = {kind:'error',failure:{code:'SERVER',message:'502: ConnectionResetError(10054)'}} as const;
  const first = recovery.interrupt(error,true);
  assert.equal(first.status,502);
  assert.equal(first.rejectedTools,false);
  assert.equal(first.retry,true);
  assert.equal(recoveryDelay(1000,first.status,undefined,()=>0),8000);
  assert.equal(recoveryDelay(1000,first.status,undefined,()=>1),12000);
  assert.equal(recoveryDelay(0,502),0);
  assert.equal(recovery.interrupt(error,true).retry,false);
  assert.equal(recovery.interrupt({kind:'aborted'},true).retry,false);
});

test('provider delay wins and a very long delay does not trigger an early retry', () => {
  assert.equal(recoveryDelay(1000,503,750),750);
  const error = {kind:'error',code:'503',providerRetryAfterMs:120001} as const;
  const decision = new StreamRecovery().interrupt(error,true);
  assert.equal(decision.status,503);
  assert.equal(decision.retry,false);
  assert.equal(new StreamRecovery().interrupt({kind:'error',message:'wrong id 502'},true).status,undefined);
  assert.equal(new StreamRecovery().interrupt({kind:'error',status:403},true).retry,false);
});

test('only Windows StreamBash advertises the Windows python launcher', () => {
  assert.match(nativeShellNote('streambash','win32'),/Use python /);
  assert.equal(nativeShellNote('streambash','linux'),'');
  assert.doesNotMatch(nativeShellNote('pwsh','win32'),/python/);
});

test('repeated measurements require new samples and can re-arm once on a mutation', () => {
  const window = new TimingWindow();
  const sample = () => window.observe(null,true,4096);
  for (let round=0; round<2; round++) {
    const samples = round === 0 ? 2 : 3;
    for(let i=1;i<samples;i++) assert.equal(sample(),null);
    assert.ok(sample()?.includes(samples+' 步局部计时'));
    for(let i=0;i<9;i++) assert.equal(sample(),null);
    window.observe(null,false,0,true);
  }
  for(let i=0;i<12;i++) assert.equal(sample(),null);
});

test('progress advice is coalesced and bounded within a turn', () => {
  const advice = new ProgressAdvice(true);
  const step = {reasoning:9500,profile:false,timing:null,repetitive:true,changed:false,writes:[]};
  assert.equal(advice.observe(step)?.note,'repeated-reasoning-context');
  assert.equal(advice.observe(step),undefined);
  const input = (id:string) => ({...step,changed:true,writes:[['same',id] as const]});
  advice.observe(input('a'));
  advice.observe(input('b'));
  assert.equal(advice.observe(input('c'))?.note,'repeated-write-context');
  assert.equal(advice.observe(input('d')),undefined);
});

test('sampled repetition matches the full window scan including overlap and whitespace', () => {
  function reference(text:string) {
    const s = text.slice(-65536).replace(/\s+/g,' ');
    const seen = new Set<string>();
    let count = 0, hits = 0;
    for (let i=0; i+32<=s.length; i++) {
      const w = s.slice(i,i+32);
      if (i%16===0) { count++; if (seen.has(w)) hits++; }
      seen.add(w);
    }
    return s.length>=8192 && hits >= 0.18*count;
  }
  const unique = Array.from({length:4200},(_,i)=>'word'+i+'\t\n').join('');
  for (const n of [0,17,6000,7979,8100,9000,13487,30000]) {
    const text = unique+unique.slice(17,n);
    assert.equal(repetitiveReasoning(text),reference(text));
  }
  assert.equal(repetitiveReasoning('ax'.repeat(5000)),true);
});

const bash = {name:'tf-bash',id:'same',seq:1,attrs:{cmd:'irrelevant'},depends_on:[]} as const;
function workspace(t:import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(),'dsh-rc2-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('independent sessions cannot overwrite each other’s stored observations', t => {
  const root = workspace(t);
  const results = ['a','b'].map(char => {
    const store = new WorkspaceResults({log(){},warn:assert.fail});
    const save = () => store.store(bash,'obs:bash:same@v1',{contentOf:()=>char.repeat(9000)},RESULT_STORE_DEFAULTS,root,true);
    const text = save()!;
    assert.equal(save(),text);
    assert.doesNotMatch(text,/irrelevant|tf-stream|tf-peek/);
    return readFileSync(join(root,/store=(\S+)/.exec(text)![1]),'utf8');
  });
  assert.deepEqual(results,['a'.repeat(9000),'b'.repeat(9000)]);
  assert.equal(readdirSync(join(root,RESULT_STORE_DEFAULTS.dir)).length,2);
});

test('linked result directory cannot redirect automatic writes outside the workspace', t => {
  const root = workspace(t);
  const other = workspace(t);
  symlinkSync(other,join(root,'.dsh-stream'),'junction');
  const warnings:string[] = [];
  const store = new WorkspaceResults({log(){},warn:m=>warnings.push(m)});
  assert.equal(store.store(bash,'obs:bash:same@v1',{contentOf:()=>'a'.repeat(9000)},RESULT_STORE_DEFAULTS,root,true),null);
  assert.deepEqual(readdirSync(other),[]);
  assert.equal(warnings.length,1);
});

test('change receipts preserve BOM and line endings on revert', t => {
  const root = workspace(t);
  const file = join(root,'example.txt');
  const original = Buffer.from('\ufeff内容\r\n');
  writeFileSync(file,original);
  const receipts:ChangeEntry[] = [];
  const changes = new WorkspaceChanges(new WorkspaceFiles(root,false),{
    enabled:true, warn:assert.fail, receipt:e=>receipts.push(e), log(){},restored(){},
  });
  const cmd = {...bash,name:'tf-write',attrs:{path:'example.txt'}} as const;
  changes.capture(cmd);
  writeFileSync(file,'new\n');
  changes.settle(cmd,true);
  const entry = receipts[0];
  const result = changes.execute({...bash,name:'tf-revert',attrs:{change:entry.id,expected:entry.afterHash}});
  assert.equal(result.status,'ok',result.detail);
  assert.deepEqual(readFileSync(file),original);
  assert.equal(receipts[1].undoOf,entry.id);
});
