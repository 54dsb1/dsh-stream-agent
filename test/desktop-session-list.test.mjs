import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function client() {
  let def, cleanup, state, listener, refreshCount = 0, inFlight;
  const timers = new Map();
  const timeout = f => { timers.set(f, f); return f; };
  const advance = async () => {
    const work = [...timers.values()];
    timers.clear();
    for (const run of work) run();
    await Promise.resolve();
  };
  const window = { __ModuleLoader__: { load: d => { def = d; } } };
  const code = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
  new Function('window', 'setTimeout', 'clearTimeout', code)(window, timeout, id => timers.delete(id));
  const change = (ids, phase = 'ready') => {
    state = { ids, byId: Object.fromEntries(ids.map(id => [id, {}])), phase };
    listener?.();
  };
  const saved = new Set(['open', 'persisted']);
  const sessions = {
    list: {
      getSnapshot: () => state,
      subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
    },
    refresh() {
      refreshCount++;
      if (inFlight) return inFlight;
      change([...saved]);
    },
  };
  return {
    change, saved, advance,
    mount() {
      def.factory(() => ({})).apply({
        effect: (setup, name) => { if (name.endsWith('session list')) cleanup = setup(); },
        get: key => key === 'sessions' ? sessions : undefined,
      });
    },
    delay() {
      const { promise, resolve } = Promise.withResolvers();
      inFlight = promise;
      return () => { inFlight = undefined; resolve(); };
    },
    dispose: () => cleanup(),
    ids: () => state.ids,
    count: () => refreshCount,
  };
}

test('detached sessions return from host list, real deletions stay deleted', async () => {
  const c = client();
  c.change(['open']);
  c.mount();
  await c.advance();
  assert.deepEqual(c.ids(), ['open', 'persisted']);
  c.change(['persisted']);
  c.change([]);
  c.saved.delete('persisted');
  await c.advance();
  assert.deepEqual(c.ids(), ['open']);
  c.change(['open']);
  await c.advance();
  assert.equal(c.count(), 2);
});

test('a removal racing an existing list pull triggers one follow-up, even on teardown', async () => {
  const c = client();
  c.change(['open', 'persisted']);
  const finish = c.delay();
  c.mount();
  await c.advance();
  c.change(['open']);
  c.dispose();
  c.change([]);
  finish();
  await Promise.resolve();
  await c.advance();
  assert.deepEqual(c.ids(), ['open', 'persisted']);
  c.change([]);
  await c.advance();
  assert.equal(c.count(), 2);
});

test('pending client, normal snapshots and reordering do not poll the host', async () => {
  const c = client();
  c.change([], 'pending');
  c.mount();
  c.change(['persisted', 'open']);
  c.change(['open', 'persisted']);
  await c.advance();
  assert.equal(c.count(), 0);
  c.change(['open', 'new']);
  c.saved.delete('persisted');
  c.saved.add('new');
  await c.advance();
  assert.equal(c.count(), 1);
});
