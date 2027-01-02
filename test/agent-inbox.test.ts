import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admissionProjection, inboxProjection } from '../src/entry/session/inbox-projections.ts';
import { StreamLoopAgent } from '../src/entry/stream-agent.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import { createSessionEventWriter } from '../src/entry/session-events.ts';
import { createStreamAgentFactory } from '../src/entry/agent-factory.ts';
import type { StreamRequestOptions } from '../src/entry/stream-contracts.ts';

const message = (id: string, text = id) => ({
  id, role: 'user', source: { kind: 'user' },
  content: text ? [{ type: 'text', text }] : [],
});

function fixture(seed: readonly unknown[] = [], projection?: {
  surface: { contentGeneration: number }; deriveMessages(): readonly unknown[];
}) {
  const events: { type: string; data: any }[] = [];
  const notifications: string[] = [];
  const requests: StreamRequestOptions[] = [];
  const session = {
    ...projection,
    append(type: string, data: unknown) {
      events.push({ type, data: structuredClone(data) });
      return { seq: events.length - 1 };
    },
  };
  const hooks: { onRequest?: () => void } = {};
  const driver = new SingleStreamDriver({
    events: createSessionEventWriter(session),
    async *stream(options) {
      requests.push(options);
      hooks.onRequest?.();
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    executeTools: async () => ({ results: [] }),
  }, { provider: 'offline', model: 'one', maxSteps: 4, limits: { maxInputTokens: 1_000_000 } });
  const agent = new StreamLoopAgent({
    id: 'desktop', driver, session, seed,
    options: { provider: 'offline', model: 'one', maxTokens: 123 },
    emitInbox: (type, { message }) => { notifications.push(type + '/' + message.id); },
  });
  return { agent, session, events, notifications, driver, requests, hooks };
}

test('desktop queue edit, remove, wake and cold resume deliver only the revised message once', async t => {
  const { agent, events, requests, notifications } = fixture();
  t.after(() => agent.dispose());
  agent.send(message('a'), 'next-turn', false);
  agent.inbox.append('next-turn', message('b'));
  agent.inbox.prepend('next-step', message('notice'));
  assert.equal(agent.inbox.replace('a', message('a', 'revised')), true);
  assert.equal(agent.inbox.remove('b'), true);
  assert.equal(agent.inbox.remove('b'), false);
  assert.equal(agent.inbox.replace('missing', message('c')), false);
  assert.equal(requests.length, 0);
  assert.equal(events.some(e => e.type === 'user/message'), false);
  assert.ok(notifications.includes('agent/inbox/discarded/b'));
  const restored = fixture(events);
  t.after(() => restored.agent.dispose());
  restored.agent.wake();
  await restored.agent.whenIdle();
  assert.equal(restored.requests.length, 1);
  assert.match(JSON.stringify(restored.requests[0].messages), /revised/);
  assert.match(JSON.stringify(restored.requests[0].messages), /notice/);
  assert.deepEqual(restored.events.filter(e => e.type === 'user/message').map(e => e.data.id).sort(), ['a', 'notice']);
  assert.ok(restored.notifications.includes('agent/inbox/claimed/a'));
  const final = fixture([...events, ...restored.events]);
  t.after(() => final.agent.dispose());
  assert.equal(final.agent.inbox.hasPending, false);
});

test('queue edits normalize splice indices, reject duplicate IDs and preserve state when append fails', async t => {
  const { agent, events, session } = fixture();
  t.after(() => agent.dispose());
  const inbox = agent.inbox;
  inbox.splice('next-turn', Infinity, 0, [message('a'), message('b')]);
  const before = inbox.nextTurn;
  assert.throws(() => inbox.append('next-step', message('b')), /already pending/);
  assert.equal(events.length, 1);
  assert.deepEqual(inbox.splice('next-turn', -1, Infinity, []), [message('b')]);
  assert.deepEqual(events[1].data, { target: 'next-turn', start: 1, removedCount: 1, inserted: [], outcome: 'canceled' });
  assert.equal(before.length, 2);
  session.append = () => { throw new Error('write refused'); };
  assert.throws(() => inbox.clear(), /write refused/);
  assert.deepEqual(inbox.nextTurn, [message('a')]);
});

test('a refused clear still aborts maintenance and preserves the pending message', async t => {
  const { agent, session, requests } = fixture();
  t.after(() => agent.dispose());
  const gate = Promise.withResolvers<unknown>();
  const job = agent.runMaintenance(signal => {
    signal.addEventListener('abort', () => gate.resolve(signal.reason));
    return gate.promise;
  });
  agent.followup(message('old'));
  session.append = () => { throw new Error('disk full'); };
  assert.throws(() => agent.cancel('stop'), /disk full/);
  assert.equal(await job, 'stop');
  assert.equal(agent.inbox.nextTurn.length, 1);
  assert.equal(requests.length, 0);
});

test('restoring an interrupted unopened claim returns input once, not after step/start', async t => {
  const edit = (data: object) => ({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [], ...data } });
  const seed = [edit({ inserted: [message('restore')] }), edit({ removedCount: 1 })];
  const end = { type: 'turn/end', data: { reason: { kind: 'interrupted' } } };
  const { agent } = fixture([...seed, end]);
  t.after(() => agent.dispose());
  agent.inbox.restoreInterrupted();
  agent.inbox.restoreInterrupted();
  assert.deepEqual(agent.inbox.nextTurn, [message('restore')]);
  const opened = fixture([...seed, { type: 'step/start' }, end]);
  t.after(() => opened.agent.dispose());
  opened.agent.inbox.restoreInterrupted();
  assert.equal(opened.agent.inbox.hasPending, false);
});

test('continuation accepts an identified empty followup during maintenance without sending blank text', async t => {
  const { agent, requests } = fixture();
  t.after(() => agent.dispose());
  agent.followup(message('original'));
  await agent.whenIdle();
  assert.throws(() => agent.followup(message('empty', '')), /没有文本/);
  await agent.runMaintenance(async () => {
    agent.followup(message('retry', ''));
    assert.equal(requests.length, 1);
  });
  await agent.whenIdle();
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /"type":"text","text":""/);
});

test('model selection survives reload and applies at the next step without leaking the previous effort', async t => {
  const { agent, events, hooks, requests } = fixture([{
    type: 'request/header', data: { header: { config: { provider: 'offline', model: 'restored', reasoningEffort: 'low' } } },
  }]);
  t.after(() => agent.dispose());
  assert.equal(agent.options.maxTokens, 123);
  assert.equal(agent.model.current()?.model, 'restored');
  hooks.onRequest = () => {
    hooks.onRequest = undefined;
    agent.model.select({ provider: 'offline', model: 'two' });
    agent.model.select({ provider: 'offline', model: 'two' });
    agent.steer(message('switch'));
  };
  agent.followup(message('first'));
  await agent.whenIdle();
  assert.deepEqual(requests.map(r => r.model), ['restored', 'two']);
  assert.equal(requests[0].reasoningEffort, 'low');
  assert.notEqual(requests[1].reasoningEffort, 'low');
  assert.equal(events.filter(e => e.type === 'model/selection').length, 1);
  assert.deepEqual(agent.model.current(), { provider: 'offline', model: 'two' });
});

test('startup maintenance queues prompts until announcement succeeds and parks them on failure', async () => {
  for (const fail of [true, false]) {
    const { driver, requests } = fixture();
    const factory = createStreamAgentFactory({
      ctx: { sessions: { prepare: () => ({}) }, agents: {
        async announce() {
          assert.equal(requests.length, 0);
          if (fail) throw new Error('announce failed');
        },
      } },
      createDriver: () => ({ driver }),
    });
    const handle = factory.createAgent({}, {
      sessionId: 'startup',
      setup(_ctx, agent) {
        assert.throws(() => agent.runMaintenance(() => {}), /active work/);
        agent.followup(message('startup'));
        assert.equal(requests.length, 0);
      },
    });
    if (fail) {
      await assert.rejects(handle, /announce failed/);
      assert.equal(requests.length, 0);
    } else {
      const current = await handle;
      await current.agent.whenIdle();
      assert.equal(requests.length, 1);
      const profile = driver.runtimeStatus().diagnostics;
      assert.equal(profile.startup?.kind, 'create');
      assert.deepEqual(Object.keys(profile.startup!.phasesMs), [
        'storage','scope','driver','restore','ledger','agent','flush','announce',
      ]);
      assert.ok(profile.startup!.agentMs >= 0);
      assert.ok(profile.firstRequestMs !== null);
      await current.dispose();
    }
  }
});

test('desktop queue view agrees with edits and settles each admitted RPC once', async t => {
  const { agent, events } = fixture();
  t.after(() => agent.dispose());
  const first = { ...message('first'), source: { kind: 'user', rpcId: 'rpc-one' } };
  agent.send(first, 'next-turn', false);
  agent.inbox.replace('first', { ...first, content: message('edited').content });
  agent.inbox.append('next-step', message('cancel'));
  agent.inbox.remove('cancel');
  agent.wake();
  await agent.whenIdle();
  let queues = inboxProjection.init(), state = admissionProjection.init();
  for (const [seq, event] of events.entries()) {
    const row = { ...event, seq };
    queues = inboxProjection.apply(queues, row);
    state = admissionProjection.apply(state, row);
    if (!seq) assert.equal(queues.queues['next-turn'][0]?.id, 'first');
    if (seq === 1) assert.deepEqual(state.view.settled, []);
    if (event.type === 'user/message') assert.equal(state.view.settled.at(-1)?.seq, seq);
  }
  assert.deepEqual(inboxProjection.wire.view(queues), { 'next-turn': [], 'next-step': [] });
  assert.equal(admissionProjection.wire.summary, false);
  assert.deepEqual(state.view.settled.map(x => [x.id, x.rpcId, x.outcome]), [
    ['cancel', undefined, 'canceled'], ['first', 'rpc-one', 'committed'],
  ]);
  assert.deepEqual(admissionProjection.stateSchema.parse(structuredClone(state)), state);
  assert.throws(() => inboxProjection.stateSchema.parse({ queues: {} }));
  assert.throws(() => admissionProjection.wire.viewSchema.parse({ admitting: [], settled: [{}] }));
});

test('an unfinished admission cancels at the request boundary and requeue clears its receipt', () => {
  let s = admissionProjection.init();
  let seq = 0;
  const apply = (type: string, data: unknown = {}) => {
    s = admissionProjection.apply(s, { type, data, seq: seq++ });
  };
  const submit = (id: string) => apply('agent/inbox/spliced', {
    start: 0, target: 'next-turn', inserted: [message(id)],
  });
  const claim = () => apply('agent/inbox/spliced', {
    start: 0, removedCount: 1, target: 'next-turn', inserted: [],
  });
  submit('a');
  claim();
  assert.equal(s.view.admitting[0]?.id, 'a');
  apply('request/context');
  assert.equal(s.view.settled[0]?.outcome, 'canceled');
  submit('a');
  assert.equal(s.view.settled.length, 0);
  claim();
  apply('user/message', { id: 'a' });
  apply('step/end');
  assert.equal(s.view.settled.length, 1);
  assert.equal(s.view.settled[0]?.outcome, 'committed');
  for (let n = 0; n < 20; n++) {
    submit(String(n));
    claim();
    apply('turn/end');
  }
  assert.equal(s.view.settled.length, 16);
  assert.equal(s.view.settled[0]?.id, '4');
  apply('session/end-seed', { inherited: true });
  assert.deepEqual(s.view, { admitting: [], settled: [] });
});

test('queued host workspace hints stay separate from a user steer', async t => {
  const { agent, requests } = fixture();
  t.after(() => agent.dispose());
  agent.inbox.append('next-step', { ...message('context', 'workspace-rule-42'), source: { kind: 'agent-instructions' } });
  agent.followup(message('user-task', 'work'));
  await agent.whenIdle();
  const context = requests[0]!.messages.find(m => JSON.stringify(m).includes('workspace-rule-42'));
  assert.ok(context);
  assert.doesNotMatch(JSON.stringify(context), /tf-stream:steer/);
  assert.deepEqual(agent.inbox.takeClaimed(), []);
});

test('a crash between dequeue and turn/start returns only uncommitted input, once', async t => {
  const batch = [message('saved'), message('pending')];
  const seed = [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: batch } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [], removedCount: 2 } },
    { type: 'user/message', data: batch[0] },
  ];
  for (const tail of [[], [{ type: 'turn/end', data: { reason: { kind: 'interrupted' } } }]]) {
    const f = fixture([...seed, ...tail]);
    t.after(() => f.agent.dispose());
    f.agent.inbox.restoreInterrupted();
    f.agent.inbox.restoreInterrupted();
    assert.deepEqual(f.agent.inbox.nextTurn, [message('pending')]);
    assert.equal(f.requests.length, 0);
    f.agent.wake();
    await f.agent.whenIdle();
    assert.deepEqual(f.events.filter(e => e.type === 'user/message').map(e => e.data.id), ['pending']);
    assert.equal(f.requests.length, 1);
  }
});

test('admission rejection preserves only the unsent suffix across a cold restart', async t => {
  const f = fixture();
  t.after(() => f.agent.dispose());
  const inbox = f.agent.inbox;
  inbox.splice('next-step', 0, 0, [message('first'), message('second'), message('third')]);
  const append = f.session.append;
  f.session.append = (type, data) => {
    if (type === 'user/message' && (data as { id: string }).id === 'second') throw new Error('admission failed');
    return append(type, data);
  };
  assert.throws(() => inbox.claimSteers(1), /admission failed/);
  assert.deepEqual(inbox.nextStep, [message('second'), message('third')]);
  const next = fixture(f.events);
  t.after(() => next.agent.dispose());
  next.agent.inbox.restoreInterrupted();
  assert.deepEqual(next.agent.inbox.nextTurn, []);
  assert.deepEqual(next.agent.inbox.nextStep, inbox.nextStep);
  assert.deepEqual(next.agent.inbox.claimSteers(1).map(x => x.text), ['second', 'third']);
});

test('maintenance observes only host projection changes and refreshes before the next queued request', async t => {
  const surface = { contentGeneration: 0 };
  let projections = 0;
  const f = fixture([], { surface, deriveMessages() {
    projections++;
    return [{ ...message('summary', 'compact-entry-36'), source: { kind: 'compact-checkpoint' } }];
  } });
  t.after(() => f.agent.dispose());
  f.agent.followup(message('question-before-36'));
  await f.agent.whenIdle();
  await f.agent.runMaintenance(() => {});
  assert.equal(projections, 0);
  await f.agent.runMaintenance(() => {
    f.agent.followup(message('question-after-36'));
    surface.contentGeneration++;
    assert.equal(f.requests.length, 1);
  });
  await f.agent.whenIdle();
  assert.equal(projections, 1);
  assert.equal(f.requests.length, 2);
  const second = JSON.stringify(f.requests[1]!.messages);
  assert.doesNotMatch(second, /question-before-36/);
  assert.deepEqual(second.match(/compact-entry-36|question-after-36/g), ['compact-entry-36', 'question-after-36']);
  assert.deepEqual(f.events.filter(e => e.type === 'user/message').map(e => e.data.id),
    ['question-before-36', 'question-after-36']);
});
