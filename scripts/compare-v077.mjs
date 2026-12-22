// Offline only. Usage: node scripts/compare-v077.mjs BEFORE AFTER [stream-run ...]
// Both plugin directories must have dist/. No archived commands are run.
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { strict as assert } from 'node:assert';

const [before, after, ...runs] = process.argv.slice(2);
if (!before || !after) throw Error('Expected BEFORE AFTER [stream-run ...]');
const load = (root, file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
const plugins = await Promise.all([before, after].map(root => load(root, 'entry/loop.js')));
const { RewriteWindow } = await load(after, 'kernel/progress.js');
const parse = data => data.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line => JSON.parse(line));
const jsonl = path => parse(readFileSync(path));
const temp = mkdtempSync(join(tmpdir(), 'dsh-cold-'));
try {
  for (const [index, plugin] of plugins.entries()) {
    let chars = 0, estimate = 0;
    const driver = new plugin.SingleStreamDriver({
      async *stream({ messages }) {
        const blocks = messages.map(m => ({ content: m.content.map(b => b.text ?? '').join('') }));
        chars = blocks.reduce((sum, m) => sum + m.content.length, 0);
        estimate = plugin.estimatePromptTokens(blocks);
        yield { type: 'text-delta', index: 0, text: '4' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
      async executeTools() { throw Error('Unexpected tool call'); },
    }, { mode: 'a', provider: 'mock', model: 'test', projectDir: temp });
    try {
      assert.equal(driver.effectiveLimits().maxInputTokens, 1_000_000);
      driver.pushUserTask('What is 2 + 2?');
      assert.equal((await driver.runTurn()).kind, 'completed');
      console.log(JSON.stringify({ version: index === 0 ? 'before' : 'after', chars, estimate }));
    } finally { await driver.dispose(); }
  }
} finally { rmSync(temp, { recursive: true, force: true }); }

for (const run of runs) {
  const cases = jsonl(join(run, 'results_stream_r0.jsonl'));
  const signals = [], echoes = [];
  let requests = 0;
  for (const { task_id: task, rid } of cases) {
    const dir = join(run, '_logs', rid);
    const final = jsonl(join(dir, 'events.jsonl')).findLast(row => row.type === 'final')?.text ?? '';
    const hits = plugins.map(p => p.isPluginDigestProse(final));
    if (hits.some(Boolean)) echoes.push({ task, before: hits[0], after: hits[1] });
    const files = readdirSync(join(dir, 'session'), { recursive: true }).filter(f => f.endsWith('session.v4.jsonl.zstd'));
    assert.equal(files.length, 1);
    const session = parse(zstdDecompressSync(readFileSync(join(dir, 'session', files[0]))));
    const window = new RewriteWindow();
    const writes = new Map(), succeeded = new Set(), lengths = new Map();
    for (const { type, data } of session) {
      if (type === 'tool/call' && data.name === 'write') {
        writes.set(data.callId, { step: data.step, path: JSON.parse(data.arguments).file_path });
      }
      if (type === 'plugin:tf-agent/command' && data.name === 'tf-write' && data.status === 'ok') succeeded.add(data.cmdId);
      if (type === 'plugin:tf-agent/step' && Number.isFinite(data.reasoningChars)) lengths.set(data.step, data.reasoningChars);
    }
    requests += lengths.size;
    for (const [step, chars] of lengths) {
      const current = [...writes].filter(([id, w]) => succeeded.has(id) && w.step === step);
      if (window.observe(chars, current.map(([id, w]) => [w.path, id]))) signals.push({ task, step });
    }
  }
  console.log(JSON.stringify({ cases: cases.length, requests, echoes, signals }));
}
