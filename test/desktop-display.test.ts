import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import applyLoop, { SingleStreamDriver, StreamLoopAgent, createSessionEventWriter } from '../src/entry/loop.ts';

const route = { provider: 'offline', model: 'deepseek-v4.1-flash' };
const config = { ...route, maxInputTokens: 1_000_000, mode: 'a' as const, maxSteps: 5 };
const usage = { inputTokens: 121, cacheReadTokens: 2400, cacheWriteTokens: 5, outputTokens: 36 };
const source = { kind: 'model' as const, ...route };
const context = { type: 'request/context', data: { ...route, contextWindow: 1_000_000 } };

test('retry a failed request/context append, then deduplicate only successful writes', () => {
  let tries = 0;
  const writer = createSessionEventWriter({ append() { if (++tries === 1) throw Error('busy'); } })!;
  assert.throws(() => writer.requestContext!(context.data), /busy/);
  writer.requestContext!(context.data);
  writer.requestContext!(context.data);
  assert.equal(tries, 2);
});

test('restore prompt size from messages, legacy tool attempts and offline estimates without billing them again', async () => {
  const cases = [
    [{ type: 'assistant/message', data: { usage } }, 2526],
    [{ type: 'assistant/attempt', data: { stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] } }, 2526],
    [{ type: 'plugin:tf-agent/step', data: { step: 1, requestUsage: usage, estimatedInputTokens: 2600 } }, 2526],
    [{ type: 'plugin:tf-agent/step', data: { step: 1, estimatedInputTokens: 2600 } }, 2600],
    [{ type: 'plugin:tf-agent/step', data: { step: 1, requestUsage: { inputTokens: -1 } } }, null],
  ] as const;
  for (const [row, expected] of cases) {
    const driver = new SingleStreamDriver({
      async *stream() { throw Error('no model request'); },
      executeTools: async () => ({ results: [] }),
    }, config);
    const agent = new StreamLoopAgent({ id: 'existing', session: {}, driver, seed: [context, row, { type: 'plugin:tf-agent/step', data: { steps: 1, usage } }] });
    try {
      const status = driver.runtimeStatus();
      assert.equal(status.context.tokens, expected);
      assert.equal(status.context.window, 1_000_000);
      assert.equal(status.usage.totalTokens, 0);
      assert.equal(status.requests, 0);
      driver.applySelection({ model: 'new-model' });
      driver.restoreContext([context, row]);
      assert.equal(driver.runtimeStatus().context.tokens, null);
    } finally { await agent.dispose(); }
  }
});

test('native multi-call steps, mixed block ends and missing usage keep the right display sample and one copy per fragment', async t => {
  const events: any[] = [], frames: any[] = [], readings: any[] = [];
  const session = { append(type: string, data: unknown, opts: object) {
    const seq = events.length + 1;
    events.push({ seq, type, data, ...opts });
    return { seq };
  }};
  let step = 0;
  const driver: SingleStreamDriver = new SingleStreamDriver({
    events: createSessionEventWriter(session, () => source),
    emitHostEvent: (_, payload: any) => frames.push(payload.frame),
    async *stream() {
      readings.push(driver.runtimeStatus().context);
      step++;
      if (step === 1) yield { type: 'reasoning-delta', index: 0, text: 'A' };
      const block = { type: 'reasoning', text: ['A1', 'B2', 'C3'][step-1] };
      yield { type: 'block-end', index: 0, block };
      yield { type: 'block-end', index: 0, block };
      if (step <= 2) {
        for (let i = 1; i <= 3 - step; i++) {
          yield { type: 'block-end', index: i, block: {
            type: 'tool-call', name: 'shell', id: 'call_'+step+'_'+i, arguments: JSON.stringify({ command: 'echo '+step+i }),
          }};
        }
        if (step === 1) yield { type: 'usage', usage };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'text-delta', index: 1, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    },
    executeTools: async batch => ({ results: batch.calls.map(c => ({ callId: c.id, result: { content: 'ok', isError: false } })) }),
  }, config);
  t.after(() => driver.dispose().then(() => {}));
  driver.setIdentity('test', 'test');
  driver.setAgent({});
  driver.pushUserTask('offline display fixture');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(readings.map(c => c.source), ['estimate', 'estimate', 'estimate']);
  assert.equal(driver.runtimeStatus().context.source, 'estimate');
  const blocks = events.filter(e => e.type === 'assistant/message').flatMap(e => e.data.message.content);
  assert.deepEqual(blocks.filter(b => b.type === 'reasoning').map(b => b.text), ['A1','B2','C3']);
  assert.equal(blocks.filter(b => b.type === 'tool-call').length, 3);
  assert.equal(frames.filter(f => f.chunk?.type === 'reasoning-delta').map(f => f.chunk.text).join(''), 'A1B2C3');
});

test('the control service follows actual requests and keeps only the last meter after disposal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-meter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const services: Record<string, any> = {
    agents: { setFactory: () => () => {} }, tools: { execute: async () => ({ results: [] }) },
    llm: { async *stream() {
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'usage', usage };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } },
    sessions: { prepare(id: string) { return { id, header: { id }, append() {}, snapshotEvents: () => [] }; } },
    logger: { warn() {} },
  };
  const ctx: any = { get: (name: string) => services[name], provide(key: string, value: unknown) { services[key] = value; } };
  const loop = applyLoop(ctx, { stateDir: dir, persistFallback: false });
  t.after(() => loop.dispose());
  const open = (sessionId: string) => loop.factory.createAgent(ctx, { sessionId, agentOptions: route });
  const a = await open('A'), b = await open('B');
  try {
    a.agent.followup({ id: 'input', role: 'user', source: { kind: 'user' }, content: [{type:'text', text:'sample'}] });
    await a.agent.whenIdle();
    assert.equal(services.streamAgentRuntime.status().runtime.context.tokens, 2526);
  } finally { await b.dispose(); await a.dispose(); }
  const status = services.streamAgentRuntime.status();
  assert.equal(status.runtime, null);
  assert.equal(status.lastContext.tokens, 2526);
  assert.equal(status.lastContext.window, 1_000_000);
});
