import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamLoopAgent } from '../src/entry/stream-agent.ts';
import type { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';

const msg = (text: string) => ({ content: [{ type: 'text', text }] });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(run?: (text: string) => Promise<void>, onStatus?: (status: string) => void) {
  const turns: string[] = [];
  const statuses: string[] = [];
  const releases: string[] = [];
  let current = '';
  const driver = {
    pushUserTask(text: string) { current = text; },
    async runTurn() { turns.push(current); await run?.(current); },
    pendingSteerMessages: [],
    cancel() {},
    async dispose() { releases.push('driver'); return { failed: [] }; },
  } as unknown as SingleStreamDriver;
  const agent = new StreamLoopAgent({
    id: 'market', session: {}, driver,
    emitStatus({ status }) { statuses.push(status); onStatus?.(status); },
    storedHandle: { async close() { releases.push('session'); } },
  });
  return { agent, turns, statuses, releases };
}

test('#5 dshmarket claims an idle agent synchronously with only a callback', async () => {
  const { agent, statuses } = fixture();
  const held = Promise.withResolvers<string>();
  let received: AbortSignal | undefined;
  let idle = false;
  const maintenance = agent.runMaintenance(signal => {
    received = signal;
    if (signal.aborted) held.reject(signal.reason);
    else signal.addEventListener('abort', () => held.reject(signal.reason), { once: true });
    void agent.whenIdle().then(() => { idle = true; });
    return held.promise;
  });
  assert.ok(received instanceof AbortSignal);
  assert.equal(received.aborted, false);
  assert.equal(agent.status, 'idle');
  assert.throws(() => agent.runMaintenance(() => {}), /already has active work/);
  await tick();
  assert.equal(idle, false);
  held.resolve('released');
  assert.equal(await maintenance, 'released');
  await agent.whenIdle();
  assert.equal(idle, true);
  assert.deepEqual(statuses, []);
  assert.equal(await agent.runMaintenance(s => s !== received && !s.aborted), true);
});

test('a running turn refuses maintenance synchronously without invoking the job', async () => {
  const gate = Promise.withResolvers<void>();
  const { agent } = fixture(() => gate.promise);
  agent.followup(msg('busy'));
  let called = false;
  assert.throws(() => agent.runMaintenance(() => { called = true; }), /already has active work/);
  assert.equal(called, false);
  gate.resolve();
  await agent.whenIdle();
  assert.equal(await agent.runMaintenance(() => 42), 42);
});

test('maintenance parks followup and steer, then whenIdle follows the whole queue', async () => {
  const held = Promise.withResolvers<void>();
  const turn = Promise.withResolvers<void>();
  const { agent, turns, statuses } = fixture(() => turn.promise);
  const job = agent.runMaintenance(() => held.promise);
  let idle = false;
  const waiter = agent.whenIdle().then(() => { idle = true; });
  agent.followup(msg('queued'));
  agent.followup(msg('last'));
  agent.steer(msg('urgent'));
  await tick();
  assert.deepEqual(turns, []);
  assert.deepEqual(agent.inbox.nextTurn, [msg('queued'), msg('last')]);
  assert.deepEqual(agent.inbox.nextStep, [msg('urgent')]);
  held.resolve();
  await job;
  await tick();
  assert.deepEqual(turns, ['queued']);
  assert.equal(idle, false);
  turn.resolve();
  await waiter;
  assert.deepEqual(turns, ['queued', 'last']);
  assert.deepEqual(statuses, ['running', 'idle']);
});

test('job errors reach the caller, release the hold and do not poison whenIdle', async () => {
  const { agent, turns } = fixture();
  const failure = new Error('market failed');
  await assert.rejects(agent.runMaintenance(() => { throw failure; }), e => e === failure);
  const job = agent.runMaintenance(async () => {
    agent.followup(msg('queued'));
    throw failure;
  });
  const idle = agent.whenIdle();
  await assert.rejects(job, e => e === failure);
  await idle;
  assert.deepEqual(turns, ['queued']);
  assert.equal(await agent.runMaintenance(() => 'next'), 'next');
});

test('cancel aborts once, clears stale input and preserves input from an abort listener', async () => {
  const { agent, turns } = fixture();
  const held = Promise.withResolvers<void>();
  const cause = { kind: 'user' };
  const reasons: unknown[] = [];
  const job = agent.runMaintenance(signal => {
    signal.addEventListener('abort', () => {
      reasons.push(signal.reason);
      agent.followup(msg('new'));
    });
    return held.promise;
  });
  agent.followup(msg('old'));
  agent.cancel(cause, { keepInbox: false });
  agent.cancel('later', { keepInbox: true });
  assert.deepEqual(reasons, [cause]);
  assert.deepEqual(turns, []);
  held.resolve();
  await job;
  await agent.whenIdle();
  assert.deepEqual(turns, ['new']);
});

test('dispose sends a disposed cause and waits for cleanup even when reentered', async () => {
  const { agent, turns, releases } = fixture();
  const held = Promise.withResolvers<void>();
  let reason: unknown;
  let reentered: Promise<void> | undefined;
  const job = agent.runMaintenance(signal => {
    signal.addEventListener('abort', () => {
      reason = signal.reason.kind;
      reentered = agent.dispose();
    });
    return held.promise;
  });
  agent.steer(msg('parked'));
  const close = agent.dispose();
  assert.equal(reason, 'disposed');
  assert.equal(close, reentered);
  await tick();
  assert.deepEqual(releases, []);
  held.resolve();
  await Promise.all([close, job]);
  assert.deepEqual(releases, ['session', 'driver']);
  assert.deepEqual(turns, []);
  assert.throws(() => agent.runMaintenance(() => {}), /disposed/);
});

test('whenIdle follows a maintenance task claimed by an idle status listener', async () => {
  const held = Promise.withResolvers<void>();
  let job: Promise<void> | undefined;
  const { agent } = fixture(undefined, status => {
    if (status === 'idle') job = agent.runMaintenance(() => held.promise);
  });
  agent.followup(msg('first'));
  let idle = false;
  const waiter = agent.whenIdle().then(() => { idle = true; });
  await tick();
  assert.ok(job);
  assert.equal(idle, false);
  held.resolve();
  await Promise.all([waiter, job]);
  assert.equal(idle, true);
});
