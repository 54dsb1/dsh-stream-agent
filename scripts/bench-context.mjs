// Offline microbenchmark of stable history + prompt accounting, without model or I/O.
// Usage after npm run build: node scripts/bench-context.mjs . [reference package]
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const paths = process.argv.slice(2);
if (!paths.length) paths.push('.');
const samples = 5;
const steps = 16;
const blocks = 256;
const text = 'src/module.ts  工具输出与保留的历史记录  🚀\n'.repeat(120);

async function fixture(path) {
  const load = f => import(pathToFileURL(resolve(path, 'dist', f)).href);
  const { ContextRenderer } = await load('kernel/render.js');
  const { estimatePromptTokens } = await load('entry/request-messages.js');
  const renderer = new ContextRenderer({
    system: 'system',
    protocol: 'tool contract',
    toolSchemas: '',
    invariants: '',
  });
  const exchanges = [];
  for (let i = 0; i < blocks; i++) {
    const exchange = { tokens: i % 3 === 0 ? 128 : 0 };
    exchanges.push(exchange);
    renderer.appendHistory({ role: 'user', content: String(i) + ' ' + text, exchange });
  }
  return () => {
    const estimates = [];
    const start = performance.now();
    for (let i = 0; i < steps; i++) {
      exchanges[0].tokens = i * 32;
      renderer.setTail([{ role: 'user', content: 'now '.repeat(i + 1) }]);
      const next = [...renderer.stableMessages(), ...renderer.pendingMessages()];
      estimates.push(estimatePromptTokens(next, 8192));
    }
    const ms = performance.now() - start;
    assert.ok(Math.max(...estimates) < 1_000_000);
    assert.equal(estimates.at(-1) - estimates[0], (steps - 1) * 33);
    return { ms, estimates };
  };
}

const runs = await Promise.all(paths.map(fixture));
const reference = runs[0]().estimates;
for (const run of runs) assert.deepEqual(run().estimates, reference);
const results = paths.map(() => []);
for (let sample = 0; sample < samples; sample++) {
  for (let j = 0; j < runs.length; j++) {
    const index = (sample + j) % runs.length;
    const { ms, estimates } = runs[index]();
    assert.deepEqual(estimates, reference);
    results[index].push(ms);
  }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      blocks,
      steps,
      samples,
      estimates: reference,
      packages: paths.map((path, i) => ({
        path,
        medianMs: results[i].slice().sort((a, b) => a - b)[Math.floor(samples / 2)],
        samplesMs: results[i],
      })),
    },
    null,
    2,
  ),
);
