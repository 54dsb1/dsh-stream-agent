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
import { agentScopeState, retireLegacySessions } from '../src/entry/session/legacy-sessions.ts';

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

test('Cordis scope lifetime distinguishes disposal in progress from a dead agent', () => {
  const agent = (fiber: object) => ({ ctx: { fiber } });
  assert.equal(agentScopeState(agent({ isDisposed: true, isLive: true })), 'active');
  assert.equal(agentScopeState(agent({ isDisposed: true, isLive: false })), 'inactive');
  assert.equal(agentScopeState(agent({ assertLive() { throw Object.assign(new Error(), { code: 'NOT_LIVE' }); } })), 'inactive');
  assert.equal(agentScopeState(agent({ assertLive() { throw new Error('other'); } })), 'unknown');
  assert.equal(agentScopeState(agent({ assertActive() {} })), 'active');
});

test('legacy cleanup waits for maintenance acquired during the persistence flush', async () => {
  const session = { id: 'legacy', seq: 1, data: { handle: {} } };
  const events: string[] = [];
  const held = Promise.withResolvers<void>();
  const flushed = Promise.withResolvers<void>();
  let maintenance = false;
  class StreamLoopAgent {
    ctx = { fiber: { uid: null, assertActive() { throw Object.assign(new Error(), { code: 'INACTIVE_EFFECT' }); } } };
    inbox = new (class AgentInbox { hasPending = false; })();
    model = new (class AgentModel {})();
    id = session.id;
    session = session;
    status = 'idle';
    whenIdle() { return maintenance ? held.promise : Promise.resolve(); }
    async dispose() { events.push('closed'); }
  }
  const agent = new StreamLoopAgent();
  const sessionEntry = { session, announcement: 'complete', detach: () => events.push('session') };
  const ctx = {
    agents: {
      list: () => [agent], get: () => agent,
      store: new Map([[agent.id, { agent, announced: true }]]),
      detachEntered: () => events.push('agent'),
    },
    sessions: {
      get: () => session, liveEntryFor: () => sessionEntry,
      async flush() { maintenance = true; flushed.resolve(); return true; },
    },
  };
  retireLegacySessions(ctx, () => true, message => events.push(message));
  await flushed.promise;
  await setImmediate();
  assert.deepEqual(events, []);
  held.resolve();
  await setImmediate();
  assert.deepEqual(events, ['closed', 'agent', 'session']);
});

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

test('unscoped hosts keep the session context after the startup caller goes away', async () => {
  let closed = false;
  const owner = { fiber: { assertActive() { if (closed) throw new Error('cannot create effect on inactive context'); } } };
  const loop = { fiber: { assertActive() {} } };
  const factory = harness({ resolveScopeCtx: async () => loop });
  const handle = await factory.createAgent(owner, { sessionId: 'live' });
  try {
    closed = true;
    const ctx = handle.agent.ctx as typeof loop;
    ctx.fiber.assertActive();
    assert.equal(ctx, loop);
  } finally { await handle.dispose(); }
});

test('host scope creation failure rolls back instead of publishing an agent on a stale owner',async()=>{
  let disposed=0, announced=false;
  const loader = { async import() {
    return { createScope() { throw new Error('cannot create effect on inactive context'); } };
  }};
  const factory = harness({
    ctx: {sessions:{prepare:()=>({})}, get: name=>name==='loader' ? loader : undefined},
    createDriver:()=>({driver:driver(()=>disposed++)}),
  });
  await assert.rejects(factory.createAgent({}, {sessionId:'failed',setup(){announced=true;}}),/inactive context/);
  assert.equal(announced,false);
  assert.equal(disposed,1);
});

test('unloading a factory releases every registered agent and session, even without handle.dispose', async () => {
  const agentIds = new Set<unknown>();
  const sessions = new Set<unknown>();
  const closed: string[] = [];
  const factory = harness({
    ctx: {
      sessions: {
        prepare: () => ({}),
        enter(session) { sessions.add(session); return () => { sessions.delete(session); }; },
      },
      agents: { enter(agent) { agentIds.add(agent); return () => { agentIds.delete(agent); }; } },
    },
    createDriver: ({sessionId}) => ({driver:driver(()=>closed.push(sessionId))}),
  });
  const a = await factory.createAgent({}, {sessionId:'a'});
  const b = await factory.createAgent({}, {sessionId:'b'});
  assert.equal(agentIds.size,2);
  assert.equal(sessions.size,2);
  const drain = factory.dispose();
  assert.equal(factory.dispose(),drain);
  await Promise.all([drain,b.dispose()]);
  assert.equal(agentIds.size,0);
  assert.equal(sessions.size,0);
  await a.dispose();
  assert.deepEqual(closed.sort(),['a','b']);
  await assert.rejects(factory.createAgent({}, {sessionId:'late'}),/disposed/);
  let transferred = 0;
  await assert.rejects(factory.createFromData({}, {header:{id:'late'}, async close(){transferred++}}, {mode:'create'}),/disposed/);
  assert.equal(transferred,1);
});

test('factory teardown cancels unpublished setup and waits for rollback before resolving', async()=>{
  const ready=Promise.withResolvers<void>();
  const gate=Promise.withResolvers<void>();
  let released=0,registered=0,committed=0;
  const factory=harness({ctx:{
    sessions:{prepare:()=>({})},
    agents:{enter(){registered++;return ()=>{};}},
  }});
  const pending=factory.createFromData({}, {header:{id:'late'},async close(){ released++; }},{
    mode:'create',async setup(){ready.resolve();await gate.promise;return {commit(){committed++;}};},
  });
  await ready.promise;
  let drained=false;
  const stop=factory.dispose().then(()=>{drained=true;});
  await setImmediate();
  assert.equal(drained,false);
  gate.resolve();
  await assert.rejects(pending,/disposed/);
  await stop;
  assert.deepEqual([released,registered,committed],[1,0,0]);
});

test('caller unloading removes that agent only and waits for the writer to close',async()=>{
  let end: (()=>Promise<void>)|undefined;
  const owner={effect(setup:()=>()=>Promise<void>){end=setup();return ()=>{end=undefined;};}};
  const gate=Promise.withResolvers<void>();
  const records:string[]=[];
  const factory=harness({
    ctx:{sessions:{prepare:()=>({}),enter(){return ()=>{records.push('detached')};}}},
  });
  const a=await factory.createFromData(owner,{header:{id:'a'},async close(){records.push('closing');await gate.promise;}},{mode:'create'});
  const b=await factory.createAgent({}, {sessionId:'b'});
  const closing=end!();
  await setImmediate();
  assert.deepEqual(records,['closing']);
  gate.resolve();
  await closing;
  assert.deepEqual(records,['closing','detached']);
  assert.equal(end,undefined);
  assert.equal(await b.agent.runMaintenance(async()=>42),42);
  await Promise.all([a.dispose(),factory.dispose()]);
  assert.deepEqual(records,['closing','detached','detached']);
});

test('broken host detachers cannot mask a launch failure or strand a concurrent unload', async () => {
  const warnings: unknown[] = [];
  let stop!: Promise<void>;
  const owner = { effect: () => () => { throw new Error('owner detach'); } };
  const ctx = {
    sessions: { prepare: () => ({}) },
    loader: { import: async (id: string) => id === '@deepseek-ai/dsh-session-store'
      ? { appendPluginRecord: () => 1 } : undefined },
    effect: () => async () => { throw new Error('scope detach'); },
  };
  const factory = harness({ ctx, onWarning: (_, error) => warnings.push(error) });
  await assert.rejects(factory.createAgent(owner, {
    sessionId: 'failed',
    async setup() {
      stop = factory.dispose();
      throw new Error('setup failed');
    },
  }), /setup failed/);
  await stop;
  await setImmediate();
  assert.deepEqual(warnings.map(String), ['Error: owner detach', 'Error: scope detach']);
});
