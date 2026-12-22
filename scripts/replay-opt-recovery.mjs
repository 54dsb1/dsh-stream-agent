// Compare control flow only. No model or real tools. The archive supplies event
// types and ordering, never executable commands, paths or model-generated code.
// node scripts/replay-opt-recovery.mjs <before> <after> <runs-v077-opt-smoke10>
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import assert from 'node:assert/strict';

const [before, after, dir] = process.argv.slice(2);
if (!dir) throw Error('Expected BEFORE AFTER ARCHIVE');
const plugins = await Promise.all([before, after].map(p =>
  import(pathToFileURL(resolve(p, 'dist/entry/loop.js')).href)));
const rows = buf => buf.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(s => JSON.parse(s));
const get = file => rows(readFileSync(file));
const ack = '[tf-action] "b1" tf-bash "pwd"';
const done = 'ordinary answer';

function stepsOf(folder) {
  const sub = join(folder, 'session');
  const files = readdirSync(sub, { recursive:true }).filter(f=>f.endsWith('session.v4.jsonl.zstd'));
  assert.equal(files.length, 1);
  const steps = [];
  for (const { type, data } of rows(zstdDecompressSync(readFileSync(join(sub,files[0]))))) {
    if (type === 'step/start') steps.push({ faults:[], commands:[] });
    if (type === 'plugin:tf-agent/fault') steps.at(-1).faults.push(data);
    if (type === 'plugin:tf-agent/command') steps.at(-1).commands.push(data);
  }
  return steps;
}

function echoSequence(steps) {
  // Start with an observation so each replayed peek has a real handle.
  const input = ['<tf-bash cmd="pwd" id="seed"/>'];
  for (const { faults, commands } of steps) {
    if (faults.some(f=>f.fault === 'protocol-echo' || f.fault === 'protocol-echo-exhausted')) {
      input.push(ack);
    } else if (input.length > 1) {
      const calls = [];
      if (commands.some(c=>c.name === 'tf-peek' && c.status === 'ok')) {
        calls.push(`<tf-peek handle="obs:bash:seed@v1" id="p${input.length}"/>`);
      }
      if (faults.some(f=>f.fault === 'shell-execution-failed')) {
        calls.push(`<tf-bash cmd="pwd" id="b${input.length}"/>`);
      }
      if (calls.length) input.push(calls.join('\n'));
      else if (faults.some(f=>f.fault === 'invoke-prose-continue')) input.push('<invoke name="unknown"/>');
    }
  }
  return [...input, done];
}

async function play(plugin, sequence, temp) {
  let n = 0, answer;
  const driver = new plugin.SingleStreamDriver({
    async *stream() {
      const text = sequence[n++] ?? done;
      yield { type:'text-delta', index:0, text };
      yield { type:'finish', reason:{ kind:'stop' } };
    },
    async executeTools({ calls }) {
      return { results:calls.map(c=>({ callId:c.id, result:{ isError:c.id !== 'seed', content:'mock' } })) };
    },
    events:{ turnStart(){}, turnEnd(){}, stepStart(){}, stepEnd(){}, finalAnswer(_t,_s,text){answer=text;} },
  },{ mode:'a', provider:'mock', model:'test', projectDir:temp, maxSteps:32, maxInputTokens:1_000_000 });
  try {
    assert.equal(driver.effectiveLimits().maxInputTokens,1_000_000);
    driver.pushUserTask('offline check');
    const result = await driver.runTurn();
    return result.kind === 'completed' ? (n === sequence.length && answer === done ? 'continued' : 'premature') : result.kind;
  } finally { await driver.dispose(); }
}

const temp = mkdtempSync(join(tmpdir(),'dsh-opt-recovery-'));
try {
  let checked=0;
  for (const { rid, task_id } of get(join(dir,'results_stream_r0.jsonl'))) {
    assert.match(rid,/^[a-f0-9]+$/i);
    const folder=join(dir,'_logs',rid);
    const final=get(join(folder,'events.jsonl')).findLast(row=>row.type==='final');
    const steps=stepsOf(folder);
    const blocked=final?.reason?.detail === '协议回显重复';
    const wrappers=steps.at(-1).faults.filter(f=>f.reason==='unknown-command' && /^<tf-action\b/.test(f.raw));
    if (!blocked && !wrappers.length) continue;
    // A fake XML wrapper was stripped, allowing its contents to end the turn.
    // All four sessions had already consumed their one-off stray-closer hint.
    const priorCloser = steps.slice(0,-1).flatMap(s=>s.faults).find(f=>f.fault==='malformed-closer-guidance');
    const warmup = priorCloser ? [priorCloser.reason==='stray-close-tag:tf-action' ? '</tf-action>' : '</tf-write>'] : [];
    const sequence=blocked ? echoSequence(steps)
      : [...warmup, wrappers.map(()=>'<tf-action id="b1">payload</tf-action>').join('\n'), done];
    const [old, current]=await Promise.all(plugins.map(p=>play(p,sequence,temp)));
    console.log(JSON.stringify({ task_id, old, current }));
    assert.equal(old,blocked?'blocked':'premature');
    assert.equal(current,'continued');
    checked++;
  }
  assert.equal(checked,6);
} finally { rmSync(temp,{recursive:true,force:true}); }
