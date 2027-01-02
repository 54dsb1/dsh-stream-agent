// Offline only. Never reads model text or credentials.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const lines = file => readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));

/** Decompose successful, ordered receipts for one task.
 * misses = first miss + net prompt growth + sum(previous prompt - next hit).
 * The last term can be negative. Providers can cache generated tokens.
 * This is an accounting identity, not a causal attribution to cache policy.
 */
export function splitUsage(receipts) {
  const ok = receipts.filter(r => r.status === 200).sort((a,b) => a.ts - b.ts);
  assert.ok(ok.length, 'no successful receipt');
  let input = 0, hit = 0, output = 0, shortfall = 0, beyond = 0, beyondCount = 0;
  for (const [i, r] of ok.entries()) {
    const {prompt_tokens: size, prompt_cache_hit_tokens: cached, completion_tokens: generated} = r;
    assert.ok(Number.isFinite(r.ts) && [size, cached, generated].every(n => Number.isSafeInteger(n) && n >= 0)
      && cached <= size, 'invalid or missing usage');
    if (i) {
      const residual = ok[i-1].prompt_tokens - cached;
      if (residual < 0) { beyond -= residual; beyondCount++; }
      else shortfall += residual;
    }
    input += size;
    hit += cached;
    output += generated;
  }
  const firstInput = ok[0].prompt_tokens;
  const firstMiss = firstInput - ok[0].prompt_cache_hit_tokens;
  const growth = ok.at(-1).prompt_tokens - firstInput;
  const residual = shortfall - beyond;
  assert.equal(firstMiss + growth + residual, input - hit);
  return { requests:ok.length, non200:receipts.length-ok.length, firstInput, firstMiss, growth, shortfall,
    beyond, beyondCount, residual, input, hit, miss:input-hit, output };
}

export function summarize(dir, arm) {
  assert.match(arm, /^[\w-]+$/);
  const tasks = new Map();
  const slots = readdirSync(dir).filter(name => /^slot\d+$/.test(name));
  for (const folder of slots.length ? slots.map(s => join(dir,s)) : [dir]) {
    const file = join(folder, 'results_' + arm + '_r0.jsonl');
    if (!existsSync(file)) continue;
    const receipts = readdirSync(folder).filter(name => /^usage(?:_.*)?\.jsonl$/.test(name)).flatMap(name => lines(join(folder,name)));
    const wire = existsSync(join(folder,'requests.jsonl')) ? lines(join(folder,'requests.jsonl')) : null;
    for (const r of lines(file)) {
      assert.ok(r.rid && r.task_id && !tasks.has(r.task_id), 'invalid or duplicate result');
      const rows = receipts.filter(x => x.tag === r.rid);
      if (wire) assert.equal(rows.length, wire.filter(x => x.tag === r.rid).length, 'unpaired receipts for '+r.task_id);
      tasks.set(r.task_id, splitUsage(rows));
    }
  }
  assert.ok(tasks.size, 'no graded tasks for this arm');
  const total = {};
  for (const task of tasks.values()) for (const [key,value] of Object.entries(task)) total[key] = (total[key] ?? 0) + value;
  return {total, tasks:Object.fromEntries([...tasks].sort(([a],[b]) => a.localeCompare(b)))};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [dir,arm='D'] = process.argv.slice(2);
  assert.ok(dir, 'Usage: node cache-breakdown.mjs <run directory> [D|stream|B]');
  console.log(JSON.stringify(summarize(dir,arm),null,2));
}
