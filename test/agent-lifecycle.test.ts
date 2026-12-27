import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  acquireHostModule,
  createStreamAgentFactory,
  type SessionPersistenceLike,
  type StreamAgentFactoryDeps,
} from '../src/entry/agent-factory.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';

function driver(onDispose?: () => void) {
  return new SingleStreamDriver(
    {
      async *stream() {
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
      executeTools: async () => ({ results: [] }),
      onDispose,
    },
    { provider: 'offline', model: 'test', limits: { maxInputTokens: 1_000_000 } },
  );
}

function harness(parts: Partial<StreamAgentFactoryDeps>) {
  return createStreamAgentFactory({
    ctx: { sessions: { prepare: () => ({}) } },
    createDriver: () => ({ driver: driver() }),
    ...parts,
  });
}

test('provided SessionData is closed on an invalid host, malformed ID, or cancelled launch', async () => {
  let closed = 0;
  const factory = harness({ ctx: {} });
  const data = {
    header: { id: 'key' },
    async close() {
      closed++;
    },
  };
  await assert.rejects(factory.createFromData({}, data, { mode: 'create' }), /sessions.prepare/);
  await assert.rejects(factory.createFromData({}, { ...data, header: {} }, { mode: 'create' }), /header.id/);
  await assert.rejects(factory.createFromData({}, data, { mode: 'restore', signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.equal(closed, 3);
});

test('a late launch failure rolls back the driver, handle and preparation exactly once', async () => {
  const events: string[] = [];
  const factory = harness({
    ctx: {
      sessions: {
        prepare: () => ({
          session: {},
          [Symbol.dispose]() {
            events.push('rollback');
          },
        }),
      },
    },
    createDriver: () => ({ driver: driver(() => events.push('driver')) }),
    resolveScopeCtx: async () => {
      throw new Error('scope unavailable');
    },
  });
  const data = {
    header: { id: 'test' },
    async close() {
      events.push('close');
    },
  };
  await assert.rejects(factory.createFromData({}, data, { mode: 'restore' }), /scope unavailable/);
  assert.deepEqual(events, ['driver', 'close', 'rollback']);
});

test('a failed resume after registration closes the handle just once, even if a detach hook fails', async () => {
  const events: string[] = [];
  const factory = harness({
    ctx: {
      sessions: {
        prepare: () => ({
          session: {},
          [Symbol.dispose]() {
            events.push('rollback');
          },
        }),
        enter: () => () => {
          events.push('detach session');
        },
      },
      agents: {
        enter: () => () => {
          events.push('detach agent');
          throw new Error('already detached');
        },
        announce: async () => {
          throw new Error('registry failed');
        },
      },
    },
    createFallbackPersistence: () => ({
      create: async () => {
        throw new Error('unexpected create');
      },
      open: async () => ({
        close: async () => {
          events.push('close');
        },
        read: async () => ({ events: [] }),
      }),
    }),
    createDriver: () => ({ driver: driver(() => events.push('driver')) }),
  });
  await assert.rejects(factory.resume({}, { resumeSessionId: 'test' }), /registry failed/);
  assert.deepEqual(events, ['close', 'driver', 'detach agent', 'detach session', 'rollback']);
});

test('concurrent disposal waits for ordered fallback writes even if the first write fails', async () => {
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const warned: string[] = [];
  const persistence: SessionPersistenceLike = {
    create: async () => ({
      async close() {
        events.push('close');
      },
      async append(batch) {
        const { type } = batch[0] as { type: string };
        events.push(type);
        if (type === 'first') {
          await gate.promise;
          throw new Error('first failed');
        }
      },
    }),
    open: async () => {
      throw new Error('unexpected open');
    },
  };
  const factory = harness({
    ctx: {
      sessions: {
        prepare: () => ({ append() {} }),
        enter: () => () => {
          events.push('detach');
        },
      },
    },
    createFallbackPersistence: () => persistence,
    onWarning: text => warned.push(text),
  });
  const handle = await factory.createAgent({}, { sessionId: 'test' });
  const session = handle.agent.session as { append(type: string, value: unknown): void };
  session.append('first', 1);
  session.append('second', 2);
  const a = handle.dispose();
  const b = handle.dispose();
  await setImmediate();
  assert.deepEqual(events, ['first']);
  gate.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(events, ['first', 'second', 'close', 'detach']);
  assert.equal(warned.filter(s => s.includes('事件落盘失败')).length, 1);
});

test('a concurrent create that lost the race resumes with the durable seed, including ledger replay', async () => {
  const stored = [{ type: 'plugin:tf-agent/command', data: { cmdId: 'persisted' } }];
  const seeds: unknown[] = [];
  const replay: unknown[] = [];
  let closed = 0;
  let rolledBack = 0;
  const factory = harness({
    ctx: {
      sessions: {
        prepare: (_, opts) => {
          seeds.push((opts as { seed: unknown[] }).seed);
          return {
            session: {},
            [Symbol.dispose]() {
              rolledBack++;
            },
          };
        },
      },
    },
    createFallbackPersistence: () => ({
      create: async () => {
        throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
      },
      open: async () => ({
        close: async () => {
          closed++;
        },
        read: async () => ({ events: stored }),
      }),
    }),
    createDriver: () => {
      const current = driver();
      const rehydrate = current.rehydrateRecords.bind(current);
      current.rehydrateRecords = entries => {
        replay.push(...entries);
        return rehydrate(entries);
      };
      return { driver: current };
    },
  });
  const handle = await factory.createAgent({}, { sessionId: 'test', seed: ['stale'] });
  await handle.dispose();
  assert.deepEqual(seeds, [['stale'], stored]);
  assert.deepEqual(replay, [{ kind: stored[0]!.type, data: stored[0]!.data }]);
  assert.equal(rolledBack, 1);
  assert.equal(closed, 1);
});

test('module resolution is shared per loader and retried after a missing service is mounted', async () => {
  const spec = '@local-test/nonexistent-module';
  const moduleA = {},
    moduleB = {};
  let tries = 0;
  const a = {
    loader: {
      async import() {
        tries++;
        return tries === 1 ? undefined : moduleA;
      },
    },
  };
  const b = {
    loader: {
      async import() {
        return moduleB;
      },
    },
  };
  assert.equal(await acquireHostModule(a, spec), undefined);
  const pair = await Promise.all([acquireHostModule(a, spec), acquireHostModule(a, spec)]);
  assert.ok(pair.every(item => item === moduleA));
  assert.equal(tries, 2);
  assert.equal(await acquireHostModule(b, spec), moduleB);
});
