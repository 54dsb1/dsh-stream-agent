// Usage-only audit. No prompt, response body or model reasoning is read.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const [dir, capArg='24576'] = process.argv.slice(2);
const cap = Number(capArg);
if (!dir || !Number.isSafeInteger(cap) || cap <= 0) throw Error('usage: node scripts/audit-smoke-cost.mjs RUNS_DIR [output-cap]');
const rows = file => readFileSync(join(dir,file),'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
function summarize(data) {
  const sum = key => data.reduce((n,x) => {
    if (!Number.isSafeInteger(x[key]) || x[key]<0) throw Error('invalid '+key);
    return n+x[key];
  },0);
  const output=sum('completion_tokens'), reasoning=sum('reasoning_tokens');
  const prompt=sum('prompt_tokens'), hit=sum('prompt_cache_hit_tokens');
  if (prompt<hit || output<reasoning) throw Error('invalid breakdown');
  const inputCost=(hit*.04+(prompt-hit)*2)/1e6;
  return {calls:data.length,prompt,hit,output,reasoning,inputCost,cost:inputCost+output*8/1e6,
    aboveCap:data.filter(x=>x.completion_tokens>cap).length,
    excess:data.reduce((n,x)=>n+Math.max(0,x.completion_tokens-cap),0)};
}
const totals={}, tasks=new Map(), streamCalls=[];
for (const arm of ['stream','std']) {
  const files=readdirSync(dir).filter(f=>f.startsWith('usage_'+arm+'_r0_s')&&f.endsWith('.jsonl'));
  const usage=files.flatMap(rows);
  const ids=new Map(), byTag=new Map();
  for(const x of usage){
    if (!byTag.has(x.tag)) byTag.set(x.tag,[]);
    byTag.get(x.tag).push(x);
    if(x.prompt_cache_hit_tokens>x.prompt_tokens || x.reasoning_tokens>x.completion_tokens) throw Error('invalid per-request breakdown');
  }
  for (const result of rows('results_'+arm+'_r0.jsonl')) {
    if (!result.rid || ids.has(result.rid)) throw Error('missing or duplicate rid');
    ids.set(result.rid,result.task_id);
    if(!result.task_id || typeof result.pass!=='boolean') throw Error('invalid result for '+result.rid);
    const group=byTag.get(result.rid)??[];
    if (!group.length) throw Error('missing usage for '+result.rid);
    const pair=tasks.get(result.task_id) ?? {};
    if (pair[arm]) throw Error('duplicate task '+result.task_id);
    pair[arm]={...summarize(group),pass:result.pass,status:result.status};
    if(arm==='stream') for(const x of group) streamCalls.push({id:result.task_id,output:x.completion_tokens});
    tasks.set(result.task_id,pair);
  }
  if (usage.some(x=>!ids.has(x.tag))) throw Error('unmatched usage in '+arm);
  totals[arm]=summarize(usage);
}
if(!tasks.size) throw Error('empty comparison');
for(const [id,p] of tasks) if(!p.stream || !p.std) throw Error('unpaired task '+id);
const delta=pair=>pair.stream.cost-pair.std.cost;
const fmt=x=>x.toFixed(5);
console.log(JSON.stringify(totals,null,2));
console.log('| 任务 | stream 输出 | std 输出 | stream 推理 | std 推理 | stream 元 | std 元 | 差额元 | 超限请求数（stream） |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for(const [id,p] of [...tasks].sort((a,b)=>delta(b[1])-delta(a[1]))) {
  const {stream:s,std:b}=p;
  console.log('| '+[id,s.output,b.output,s.reasoning,b.reasoning,fmt(s.cost),fmt(b.cost),fmt(delta(p)),s.aboveCap].join(' | ')+' |');
}

// Sensitivity only. No changes to the benchmark and no prediction of retries.
console.log('\n## 输出上限敏感性（历史 stream 请求）\n');
console.log('超出部分按 8 元/百万输出 token 折算。通过题包含判分通过但超时的任务。未模拟重试与得分变化。\n');
console.log('| 单次上限 | 超限请求 | 受影响题 | 其中通过题 | 超出 tokens | 折算元 | 一次等额重试的抵消比例 |');
console.log('|---:|---:|---:|---:|---:|---:|---:|');
for(const limit of [...new Set([8192,12288,16384,20480,24576,32768,cap])].sort((a,b)=>a-b)){
  const affected=new Set();
  let calls=0, excess=0;
  for(const x of streamCalls) {
    if(x.output<=limit) continue;
    affected.add(x.id);
    calls++;
    excess+=x.output-limit;
  }
  const passed=[...affected].filter(id=>tasks.get(id).stream.pass).length;
  const offset=excess ? (100*limit/excess).toFixed(1)+'%' : '—';
  console.log('| '+[limit,calls,affected.size,passed,excess,fmt(excess*8/1e6),offset].join(' | ')+' |');
}
console.log('\n抵消比例按额外一次用满该上限的调用计算，仅计输出。超过 100% 表示一次重试便会超过全部理论差额。');
console.log('\n## 两组配对判分\n');
const outcomes={both:0,streamOnly:0,stdOnly:0,neither:0};
for(const {stream:s,std:b} of tasks.values()) outcomes[s.pass ? (b.pass?'both':'streamOnly') : (b.pass?'stdOnly':'neither')]++;
console.log('共同通过 '+outcomes.both+'，仅 stream 通过 '+outcomes.streamOnly+'，仅 std 通过 '+outcomes.stdOnly+'，均未通过 '+outcomes.neither+'。');
for(const arm of ['stream','std']){
  const passed=[...tasks.values()].filter(p=>p[arm].pass);
  const clean=passed.filter(p=>p[arm].status==='ok');
  const each=n=>n?fmt(totals[arm].cost/n):'无通过题';
  console.log('\n- '+arm+' 每通过题折算 '+each(passed.length)+' 元，仅计正常退出通过题时为 '+each(clean.length)+' 元。');
}
