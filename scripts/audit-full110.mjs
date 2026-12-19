// Offline comparison of two result tables, usage shards, and matched v0.7.2 ledgers.
// Only parse captured input. Do not execute shell fragments, import archived code or print payloads.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { TfStreamParser } from '../dist/kernel/parser.js';
import { repairPythonArg } from '../dist/entry/loop.js';
import assert from 'node:assert/strict';
import { BudgetReplay } from './replay-budget.mjs';
const budget = process.argv.includes('--budget') ? new BudgetReplay() : null;
const root = resolve(process.argv[2] || '.');
const jsonl = text => text.replace(/^\uFEFF/,'').split(/\r?\n/).filter(s=>s.trim()).map(s=>JSON.parse(s));
const rows = rel => jsonl(readFileSync(join(root,rel),'utf8'));
const keys = x => JSON.stringify([x.task_id,x.rep]);
const add=(a,f)=>a.reduce((n,x)=>n+f(x),0);
const priced=(hit,miss,out)=>(.04*hit+2*miss+8*out)/1e6;
const files=readdirSync(root);
const entries=readdirSync(join(root,'_logs'),{withFileTypes:true}).filter(x=>x.isDirectory());
const usage=files.filter(x=>/^usage_(?:stream|std)_r0_s\d+\.jsonl$/.test(x)).flatMap(rows);
const counts={};
function arm(name) {
  const raw=rows('results_'+name+'_r0.jsonl');
  assert.equal(new Set(raw.map(keys)).size,raw.length,'duplicate result');
  const data=raw.map(x=>{
    assert.equal(typeof x.pass,'boolean','missing grade');
    assert.match(x.rid,/^[a-f0-9]{12}$/);
    const calls=usage.filter(v=>v.tag===x.rid);
    const measured=calls.filter(v=>Number.isFinite(v.prompt_tokens)&&Number.isFinite(v.completion_tokens)&&Number.isFinite(v.prompt_cache_hit_tokens));
    assert.ok(measured.length,'no measured requests '+x.rid);
    const hit=add(measured,v=>v.prompt_cache_hit_tokens),miss=add(measured,v=>v.prompt_tokens)-hit;
    const output=add(measured,v=>v.completion_tokens),reasoning=add(measured,v=>v.reasoning_tokens||0);
    return {...x,calls: calls.length,unmetered:calls.length-measured.length,hit,miss,output,reasoning,cost:priced(hit,miss,output)};
  });
  const sum=k=>add(data,x=>x[k]);
  const hits=data.filter(x=>x.pass).length;
  counts[name]={total:data.length,passed:hits,calls:sum('calls'),unmetered:sum('unmetered'),
    hit:sum('hit'),miss:sum('miss'),output:sum('output'),reasoning:sum('reasoning'),cost:sum('cost'),perPass:hits?sum('cost')/hits:null};
  return data;
}
const std=arm('std'),stream=arm('stream');
assert.equal(new Set([...std,...stream].map(x=>x.rid)).size,stream.length+std.length);
assert.equal(stream.length,std.length);
const common=new Map(std.map(x=>[keys(x),x]));
const pair={both:0,stdOnly:0,streamOnly:0,neither:0};
const count={},tasks={};
const diagnostic=[];
for(const x of stream){
  const y=common.get(keys(x));assert.ok(y);
  pair[x.pass?(y.pass?'both':'streamOnly'):(y.pass?'stdOnly':'neither')]++;
  const base=join(root,'_logs',x.rid);
  const logs=readdirSync(join(base,'session'),{recursive:true}).filter(p=>p.endsWith('session.v4.jsonl.zstd'));
  assert.equal(logs.length,1,'unexpected session count');
  const records=jsonl(zstdDecompressSync(readFileSync(join(base,'session',logs[0])),{maxOutputLength:134217728}).toString());
  const plugin=type=>records.filter(r=>r.type==='plugin:tf-agent/'+type).map(r=>r.data);
  const req=plugin('step').filter(r=>r.request!==undefined);
  const ev=rows(join('_logs',x.rid,'events.jsonl'));
  budget?.record(x, records, ev, usage.filter(v=>v.tag===x.rid));
  const commands=ev.filter(t=>t.type==='tool_call');
  const faults=plugin('fault');
  const triggers=new Set();
  const inc=(k,n=1)=>{if(n){count[k]=(count[k]||0)+n;triggers.add(k)}};
  inc('ledgerRequest',req.length);
  inc('requestMismatch',+(req.length!==x.calls));
  inc('cap16384',req.filter(v=>v.requestedMaxTokens===16384).length);
  inc('moduleCheck',faults.filter(f=>f.fault==='deliverable-run-nudge').length);
  inc('nonzero',+(x.status==='exit1'));
  inc('nonzeroMissing',+(x.status==='exit1'&&faults.some(f=>f.fault==='delivery-missing')));
  inc('LFOnly',+(x.detail?.newline_end===false&&Object.values(x.detail).filter(v=>v===false).length===1));
  for (const f of faults) {
    inc(f.fault);
    if(f.fault==='malformed-command'){
      inc('malformed/'+String(f.reason).split(':')[0]);
      const raw=f.raw??'';
      if (f.reason==='dsml-unknown-invoke' && /name="tf-bash cmd"/.test(raw)) inc('bashAlias');
      if(/^<[｜|]+DSML[｜|]+ invoke name="tf-bash cmd="/.test(raw)&&/\d>/.test(raw)){
        const p=new TfStreamParser();
        const results=p.feed(raw).concat(p.end()).filter(e=>e.type==='command');
        inc('capturedRedirectHeader');
        if(results.length===1 && /\d>/.test(results[0].command.attrs.cmd||''))inc('restoredRedirectHeader');
      }
    }
    if(f.fault==='fake-write-receipt' && f.preview==='（已执行上一步命令，结果见随后的工具回执。）')inc('plainAck');
    if(f.fault==='shell-execution-failed'){
      const c=commands.find(e=>e.callId===f.cmdId)?.input?.command||'';
      const result=String(ev.find(e=>e.type==='tool_result'&&e.callId===f.cmdId)?.result??'');
      if(result.includes("unexpected '('")) inc('unexpectedParen');
      if(/circular import|partially initialized module/.test(result))inc('circularImport');
      if(repairPythonArg(c)!==null)inc('repairableFailedPython');
    }
  }
  for(const cmd of commands) {
    const c=cmd.input?.command||'';
    if(repairPythonArg(c)===null)continue;
    const res=ev.find(e=>e.type==='tool_result'&&e.callId===cmd.callId);
    if(!res)continue;
    inc('repairablePython');
    if(!/\[exit code: [1-9]/.test(String(res.result)))inc('repairableNoNonzeroExitMarker');
  }
  for(const k of triggers)tasks[k]=(tasks[k]||0)+1;
  diagnostic.push({task:x.task_id,streamPass:x.pass,stdPass:y.pass,status:x.status,streamCost:+x.cost.toFixed(5),stdCost:+y.cost.toFixed(5),
    requests:x.calls,output:x.output,reasoning:x.reasoning,shellErrors:faults.filter(f=>f.fault==='shell-execution-failed').length,
    missing:triggers.has('delivery-missing'),lf:triggers.has('LFOnly')});
}
const byCost=diagnostic.sort((a,b)=>b.streamCost-a.streamCost);
console.log(JSON.stringify({directories:entries.length,counts,pair,count,tasks,...(budget ? {budget:budget.summary(counts)} : {}),top10:byCost.slice(0,10),failed:byCost.filter(t=>!t.streamPass)},null,2));