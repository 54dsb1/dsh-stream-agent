import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
const functions = process.argv.includes('--functions');
const source = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? '.');
const { SingleStreamDriver, estimatePromptTokens } = await import(pathToFileURL(join(source, 'dist/entry/loop.js')));
const cwd = process.cwd(),
  work = fs.mkdtempSync(join(tmpdir(), 'dsh-bench-'));
process.chdir(work);
async function run(kind, n) {
  const limit = 1_000_000;
  const turns = kind === 'dialogue' ? 21 : 1;
  const long = kind === 'slow' || kind === 'dialogue';
  const heavy = kind === 'stress' || long;
  const perTurn = n / turns;
  const eventRows = long ? 230 : kind === 'stress' ? 2600 : 110;
  const events = [],
    requests = [];
  let calls = 0,
    tool = 0,
    final = '';
  const driver = new SingleStreamDriver(
    {
      async *stream(o) {
        const ms = o.messages.map(m => ({
          content: typeof m.content === 'string' ? m.content : m.content.map(b => b.text || '').join(''),
        }));
        const t = estimatePromptTokens(ms, functions ? JSON.stringify(o.tools).length : 0);
        final = ms.map(m => m.content).join('\n');
        requests.push(t);
        calls++;
        if (functions) {
          if (!o.tools?.some(t => t.name === 'shell')) throw Error('function schemas missing');
          for (const [i, m] of o.messages.entries()) {
            if (
              m.role === 'tool' &&
              !o.messages[i - 1]?.content.some(c => c.type === 'tool-call' && c.id === m.toolCallId)
            )
              throw Error('orphan result');
            if (
              m.role === 'assistant' &&
              m.content.some(c => c.type === 'tool-call' && c.id !== o.messages[i + 1]?.toolCallId)
            )
              throw Error('orphan call');
          }
        }
        if (functions && calls % (perTurn + 1) !== 0)
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              name: 'shell',
              id: 'b' + calls,
              arguments: JSON.stringify({ command: 'echo ' + calls }),
            },
          };
        else
          yield {
            type: 'text-delta',
            index: 0,
            text:
              calls % (perTurn + 1) !== 0
                ? '<tf-bash cmd="echo ' + calls + '" id="b' + calls + '"/>'
                : 'Here are my findings.',
          };
        yield { type: 'usage', usage: { inputTokens: t, outputTokens: 24 } };
        yield { type: 'finish', reason: { kind: functions && calls % (perTurn + 1) !== 0 ? 'tool-calls' : 'stop' } };
      },
      async executeTools({ calls: [c] }) {
        ++tool;
        const clue =
          tool === 1 ? 'ALPHA_QUOTA = 7319 (locked)' : tool === 4 ? 'BETA_PATH = assets/blue.db' : 'stage ' + tool;
        const fill =
          kind === 'varied' || heavy
            ? Array.from(
                { length: eventRows },
                (_, i) => 'event ' + tool + '.' + i + ' metric=' + ((i * 37 + tool) % 991) + ' status=normal\n',
              ).join('')
            : kind === 'large'
              ? 'line log payload 0123456789\n'.repeat(280)
              : kind === 'mixed'
                ? '条目 观察 0123456789\n'.repeat(70 + (tool % 7) * 22)
                : 'count=0\n'.repeat(210);
        return {
          results: [
            {
              callId: c.id,
              result: { isError: false, content: 'data-' + tool + '\n' + fill + clue + '\n' + fill + 'latest-' + tool },
            },
          ],
        };
      },
    },
    {
      mode: 'a',
      ...(heavy ? { resultProjection: false } : {}),
      provider: 'mock',
      model: functions ? 'deepseek-v4.1-flash' : 'test',
      reasoningEffort: 'high',
      stallReentries: 0,
      toolResultChars: 0,
      observationMaxChars: 0,
    },
  );
  if (driver.effectiveLimits().maxInputTokens !== limit) throw Error('Expected native 1M context');
  const ceiling = driver.runtimeStatus().compaction.highWater;
  const sustained = Math.round(ceiling * 0.8 * 1000) / 1000;
  driver.setIdentity('bench-' + kind, 'bench');
  driver.attachLedger({
    record: (k, v) => {
      if (v.event === 'stage1-mask' || (v.cause === 'compaction' && v.droppedBlocks))
        events.push([calls, v.estimatedBefore, v.estimatedAfter, v.highWater]);
    },
  });
  let result;
  for (let turn = 1; turn <= turns; turn++) {
    driver.pushUserTask(
      turn === 1
        ? 'Compare ALPHA_QUOTA and BETA_PATH. Never change the primary store. Keep TASK-837.'
        : 'Continue the same comparison, preserving the original constraints. Batch ' + turn,
    );
    result = await driver.runTurn();
    if (result.kind !== 'completed') break;
  }
  const sorted = requests.slice().sort((a, b) => a - b);
  const facts = ['TASK-837', '7319', 'assets/blue.db', 'latest-' + n];
  const retained = facts.map(k => final.includes(k));
  console.log(
    JSON.stringify({
      kind,
      n,
      ...(turns > 1 ? { turns } : {}),
      limit,
      ...(functions ? { functions: true } : {}),
      status: result.kind,
      calls,
      input: requests.reduce((a, b) => a + b, 0),
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
      max: sorted.at(-1),
      compactions: events.length,
      immediate: events.filter(([i], j) => j > 0 && i === events[j - 1][0] + 1).length,
      compact: events.slice(0, 4),
      retained,
    }),
  );

  const failures = [];
  if (result.kind !== 'completed') failures.push('turn ended with ' + result.kind);
  if (calls !== n + turns) failures.push('requests ' + calls + ' expected ' + (n + turns));
  if (tool !== n) failures.push('tool calls ' + tool + ' expected ' + n);
  if (!retained.every(Boolean)) failures.push('missing facts ' + facts.filter((_, i) => !retained[i]).join(', '));
  if (sorted.at(-1) > limit) failures.push('native context exceeded');
  if (heavy && !events.length) failures.push('expected at least one compaction');
  if (events.some(e => !Number.isFinite(e[3]))) failures.push('compaction omitted highWater');
  if (long && !events.some(e => e[3] === sustained)) failures.push('dynamic highWater never reached ' + sustained);
  if (long && sorted.at(-1) >= limit * ceiling) failures.push('long replay reached ' + (limit * ceiling) + ' input');
  if (failures.length) {
    process.exitCode = 1;
    console.error('[replay] ' + kind + ' ' + failures.join(', '));
  }
  await driver.dispose();
}
try {
  const scenarios = [
    ['small', 80],
    ['mixed', 80],
    ['large', 60],
    ['varied', 55],
    ['stress', 29],
  ];
  if (process.argv.includes('--long')) scenarios.push(['slow', 126], ['dialogue', 126]);
  for (const scenario of scenarios) await run(...scenario);
} finally {
  process.chdir(cwd);
  fs.rmSync(work, { force: true, recursive: true });
}
