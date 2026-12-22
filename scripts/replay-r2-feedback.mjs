// Offline comparison for runs-v077-r2-smoke10. Tool outputs are data.
// Shell strings only enter the pure timing parser. The mock driver receives
// synthetic, fixed local actions and can neither start processes nor call an LLM.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const [before, after, archive] = process.argv.slice(2);
if (!archive) throw Error('Expected R2_PACKAGE CURRENT_PACKAGE R2_RUN_DIRECTORY');
const load = (p, file) => import(pathToFileURL(resolve(p, 'dist',file+'.js')).href);
const plugins = await Promise.all([before,after].map(p => load(p,'entry/loop')));
const parsers = await Promise.all([before,after].map(p => load(p,'kernel/parser')));
const { shellTimings, TimingWindow } = await load(after, 'kernel/progress');
const rows = buf => buf.toString('utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/).map(s=>JSON.parse(s));

async function replay(plugin, temp, module, output) {
  assert.match(module,/^[a-z_]+$/);
  let wire;
  const inputs = [
    `<tf-write path=".tf-tmp/${module}.py" id="w1">pass</tf-write>`,
    '<tf-bash cmd="echo replay" id="b1"/>', 'done'
  ];
  let step = 0;
  const d = new plugin.SingleStreamDriver({
    async *stream(o) {
      if (step === 2) wire = JSON.stringify(o.messages);
      yield { type:'text-delta',index:0,text:inputs[step++] ?? 'done' };
      yield { type:'finish',reason:{kind:'stop'} };
    },
    async executeTools({calls}) {
      return { results:calls.map(c=>({ callId:c.id, result:c.name==='write' ?
        {content:'ok'} : {content:output, isError:false, meta:{exitCode:1}} })) };
    },
  },{provider:'mock',model:'test',projectDir:temp,mode:'a',shellTool:'streambash',maxInputTokens:1_000_000,maxSteps:5});
  try {
    assert.equal(d.effectiveLimits().maxInputTokens,1_000_000);
    d.pushUserTask('offline check');
    assert.equal((await d.runTurn()).kind,'completed');
    assert.equal(step,3);
    return {reason:wire.includes('ModuleNotFoundError:') || wire.includes('partially initialized module'),
      hint:wire.includes('本轮曾在 .tf-tmp 下写入 '+module+'.py')};
  } finally { await d.dispose(); }
}

const temp = mkdtempSync(join(tmpdir(),'dsh-r2-feedback-'));
const stats = {sessions:0,steps:0,errors:0,visible:[0,0],matched:[0,0],reads:[0,0],timing:[]};
try {
  for (const {rid,task_id} of rows(readFileSync(join(archive,'results_stream_r0.jsonl')))) {
    assert.match(rid,/^[a-f0-9]+$/i);
    const dir=join(archive,'_logs',rid,'session');
    const files=readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('session.v4.jsonl.zstd'));
    assert.equal(files.length,1);
    const events=rows(zstdDecompressSync(readFileSync(join(dir,files[0]))));
    stats.sessions++;
    const timings=new TimingWindow(), calls=new Map(), samples=new Map();
    const seen=new Set(), steps=[];
    for (const {type,data} of events) {
      if (type==='step/start') steps.push(data.step);
      if (type==='plugin:tf-agent/fault') {
        if (data.fault==='script-name-stdlib-shadow') seen.add(data.module);
        if (data.reason==='dsml-wrapper' && data.raw?.includes('parameter name="tf-read ')) {
          parsers.forEach(({TfStreamParser},i)=>{
            const p=new TfStreamParser();
            const reads=[...p.feed(data.raw),...p.end()].filter(e=>e.type==='command' && e.command.name==='tf-read');
            stats.reads[i]+=reads.length;
          });
        }
      }
      if (type==='tool/call' && data.name==='streambash') calls.set(data.callId,JSON.parse(data.arguments).command);
      if (type!=='tool/result') continue;
      const cmd=calls.get(data.message.toolCallId);
      if (!cmd) continue;
      const output=data.message.content.map(b=>b.text??'').join('\n');
      if (data.meta?.exitCode===0 && !data.message.isError && !samples.has(data.step)) {
        const sample=shellTimings(cmd,output);
        if (sample) samples.set(data.step,sample);
      }
      if (data.meta?.exitCode>0 && /is not a package|partially initialized module/.test(output)) {
        const module=[...seen].find(m=>output.includes(m+'.py') || output.includes(`'${m}' is not a package`));
        if (!module) continue;
        stats.errors++;
        for (const [i,plugin] of plugins.entries()) {
          const result=await replay(plugin,temp,module,output);
          stats.visible[i]+=Number(result.reason);
          stats.matched[i]+=Number(result.hint);
        }
      }
    }
    for (const step of steps) {
      stats.steps++;
      if (timings.observe(samples.get(step)??null)) stats.timing.push({task_id,step});
    }
  }
  console.log(JSON.stringify(stats));
  assert.equal(stats.sessions,10);
  assert.equal(stats.steps,187);
  assert.equal(stats.errors,7);
  assert.deepEqual(stats.visible,[2,7]);
  assert.deepEqual(stats.matched,[0,7]);
  assert.deepEqual(stats.reads,[0,3]);
  assert.deepEqual(stats.timing.map(v=>v.step),[32]);
} finally { rmSync(temp,{recursive:true,force:true}); }
