import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Drive the registered session slot through the same revision/delta contract
// as DSH's MutableSessionEventSource. No private UI helpers are exported.
function mount() {
  let revision = 0, entries = [], window = { revision, entries };
  let listener, updates = 0, readAll = 0;
  const source = {
    subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
    getSnapshot() { return window; },
  };
  const publish = change => {
    if (change.kind === 'append') entries.push(...change.entries);
    if (change.kind === 'settle-assistant' && change.entry) entries.push(change.entry);
    if (change.kind === 'replace') entries = change.entries;
    if (change.kind === 'prepend') entries.unshift(...change.entries);
    window = { revision: ++revision, change, get entries() { readAll++; return entries; } };
    listener?.();
  };
  const h = (type, props, ...children) => typeof type === 'function' ? type(props) : { type, props, children };
  let store, unsubscribe, definition, dock;
  const React = {
    createElement: h, useMemo: fn => store ??= fn(),
    useState: initial => [initial === false ? true : initial, () => {}],
    useSyncExternalStore(subscribe, get) {
      unsubscribe ??= subscribe(() => updates++);
      return get();
    },
  };
  const code = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
  new Function('window', code)({ __ModuleLoader__: { load: value => { definition = value; } } });
  const ui = definition.factory(() => React);
  const sessions = { binding: id => id === 'here' ? { eventSource: source } : undefined };
  ui.apply({
    effect: (setup, name) => { if (!name.endsWith('styles')) setup(); }, get: name => name === 'sessions' ? sessions : undefined,
    slots: {
      inject: (_, register) => register(),
      register: (spec, render) => {
        if (spec.name === 'conversation.input.dock') dock = id => render(spec.inject(id));
      },
    },
  });
  return { publish, render: () => JSON.stringify(dock('here')), other: () => dock('other'),
    get counts() { return { updates, readAll }; }, unmount: () => unsubscribe() };
}

const entry = (seq, step, text, turn = 1) => ({
  type: 'event', event: { type: 'assistant/message', seq, surfaceOp: 'append', data: {
    turn, step, message: { content: [{ type: 'reasoning', text }, { type: 'tool-call', arguments: 'not-for-display' }] },
  } },
});
const marker = (seq, turn = 1) => ({ type: 'event', event: { type: 'plugin:tf-agent/step', seq, data: { turn, step: 1 } } });

test('session dock preserves step fragments through tool settlements, ignores transient chunks and signatures', () => {
  const view = mount();
  assert.equal(view.other(), null);
  assert.equal(view.render(), 'null');
  view.publish({ kind: 'append', entries: [entry(2, 1, '<signature>private</signature>AA'), marker(3)] });
  assert.match(view.render(), /AA/);
  const before = view.counts;
  for (let i = 0; i < 500; i++) view.publish({ kind: 'append', entries: [{ type: 'transient' }] });
  assert.deepEqual(view.counts, before);
  view.publish({ kind: 'settle-assistant', entry: entry(4, 1, 'BB') });
  view.publish({ kind: 'append', entries: [entry(5, 1, ''), entry(6, 2, 'CC'), entry(7, 2, '<signature>private')] });
  view.publish({ kind: 'settle-assistant' });
  assert.match(view.render(), /AA.*BB.*CC/);
  assert.doesNotMatch(view.render(), /private|not-for-display/);
  assert.equal(view.counts.readAll, 0);
  view.unmount();
});

test('prepend and history replacement rebuild the correct session without duplicate rows or stale turns', () => {
  const view = mount();
  view.render();
  view.publish({ kind: 'replace', entries: [entry(4, 1, 'later'), marker(5)] });
  view.publish({ kind: 'prepend', entries: [entry(2, 1, 'earlier')] });
  assert.match(view.render(), /earlier.*later/);
  assert.equal(view.render().split('later').length, 2);
  view.publish({ kind: 'replace', entries: [entry(8, 1, 'other', 2)] });
  assert.equal(view.render(), 'null', 'no Stream Agent marker in this session');
  view.publish({ kind: 'append', entries: [marker(9, 2)] });
  assert.match(view.render(), /other/);
  assert.doesNotMatch(view.render(), /earlier|later/);
  view.unmount();
});
