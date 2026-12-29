// Run against the desktop runtime's own @deepseek-ai directory. No API key,
// active desktop profile or installed plugin is used. Only the LLM is scripted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = process.argv[2] ?? process.env.DSH_DESKTOP_MODULES;
if (!root) throw new Error('Provide the DSH desktop node_modules/@deepseek-ai directory');
const fromHost = name => {
  assert.match(name, /^@deepseek-ai\/[a-z0-9-]+$/);
  return import(pathToFileURL(resolve(root, name.slice('@deepseek-ai/'.length), 'lib/index.js')).href);
};
const mod = name => fromHost('@deepseek-ai/dsh-' + name);
const { Context } = await fromHost('@deepseek-ai/cordis');
const scope = await mod('scope');
const { createUserMessage } = await mod('llm');
const entry = await import(pathToFileURL(resolve(process.argv[3] ?? '.', 'dist/entry/loop.js')).href);
const ctx = new Context();
const work = resolve('.sb-work');
mkdirSync(work, { recursive: true });
const base = mkdtempSync(join(work, 'dsh-reload-'));
const files = ['first.txt', 'second.txt'];
for (const file of files) writeFileSync(join(base, file), 'fixture ' + file);

async function mount(plugin, config = {}, parent = ctx) {
  const definition = typeof plugin === 'string' ? await mod(plugin) : plugin;
  const fiber = parent.plugin(definition.default ?? definition, config);
  await fiber;
  assert.equal(fiber.state, 2, 'inactive plugin ' + fiber.name);
  return fiber;
}

let calls = 0;
let pause;
ctx.provide('llm', {
  async *stream(options) {
    if (pause) {
      pause.resolve();
      if (!options.signal.aborted) {
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      }
      return;
    }
    const n = ++calls;
    if (n % 2) {
      for (const [index, path] of files.entries()) {
        yield { type: 'block-end', index, block: {
          type: 'tool-call', name: 'read_file', id: 'call_' + n + '_' + index, arguments: JSON.stringify({ path }),
        } };
      }
    } else {
      yield { type: 'text-delta', index: 0, text: 'complete' };
    }
    yield { type: 'finish', reason: { kind: n % 2 ? 'tool-calls' : 'stop' } };
  },
});
ctx.provide('loader', { import: fromHost });
const persistence = await mount('session-persistence-jsonl', { root: join(base, 'sessions') });
for (const service of ['session-data-persisted', 'session-projection', 'session-store', 'agent',
  'system-prompt', 'tools', 'tool-registry-native']) await mount(service);
await mount('fs-local', { cwd: base });
await mount('working-directory', { defaultDirectory: base });
await mount('fs-observation-policy');

// Desktop presets live independently from an agent-loop restart.
const key = {};
const preset = scope.createScope(ctx, key);
await mount('tool-fs', {}, preset.ctx);
const loadLoop = (plugin = entry) => mount({ name: plugin.name, apply: plugin.default, inject: plugin.inject }, {
  stateDir: join(base, 'state'), mode: 'a', maxInputTokens: 1_000_000,
});
// Optionally create the first session using the previous release. A
// same-version restart cannot catch registrations abandoned by old code.
const previous = process.argv[4] && await import(pathToFileURL(resolve(process.argv[4], 'dist/entry/loop.js')).href);
let loop = await loadLoop(previous);
const owner = await mount(function controller() {});
const agents = owner.ctx.get('agents');
const sessions = ctx.get('sessions');
const options = {
  agentOptions: { provider: 'offline', model: 'deepseek-v4.1-flash' },
  setup(context, agent) {
    assert.equal(scope.scopeOf(context), agent);
    scope.bindScopeParent(agent, key);
  },
};
const id = 'session-' + randomUUID();
const resume = () => agents.resume({ ...options, resumeSessionId: id });
const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
const detached = () => {
  assert.ok(!agents.get(id), 'stale agent in DSH registry');
  assert.ok(!sessions.get(id), 'stale session in DSH store');
};
const original = await agents.create({ ...options, sessionId: id, meta: { cwd: base, agentPreset: 'standard' } });
original.agent.session.append('sandbox/mode', { mode: 'read-only' });
await sessions.flush(original.agent.session);
await loop.dispose();
if (!previous) detached();

loop = await loadLoop();
if (previous) {
  const deadline = Date.now() + 15_000;
  while (agents.get(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
}
detached();
const reopened = await resume();
assert.notEqual(reopened.agent, original.agent);
assert.deepEqual(reopened.agent.session.snapshotEvents().filter(e => e.type === 'sandbox/mode').map(e => e.data.mode), ['read-only']);
await original.dispose();
for (const query of ['first', 'second']) {
  send(reopened.agent, query);
  await reopened.agent.whenIdle();
}
assert.equal(calls, 4);
const checkResults = agent => {
  const rows = agent.session.snapshotEvents();
  const results = rows.filter(e => e.type === 'tool/result');
  assert.equal(results.length, 4);
  for (const row of results) {
    assert.equal(row.data.message.isError, false);
    assert.match(row.data.message.content[0].text, /fixture (first|second)\.txt/);
  }
  assert.equal(rows.filter(e => e.type === 'user/message').length, 2);
  assert.deepEqual(rows.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed', 'completed']);
};
checkResults(reopened.agent);
await loop.restart();
detached();
const active = await resume();
checkResults(active.agent);
pause = Promise.withResolvers();
send(active.agent, 'stop on reload');
await pause.promise;
await loop.restart();
detached();
const last = await resume();
assert.equal(last.agent.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1).data.reason.kind, 'aborted');
await owner.dispose();
detached();
await Promise.all([reopened.dispose(), active.dispose(), last.dispose()]);
await loop.dispose();
await preset.dispose();
await persistence.dispose();
console.log('PASS DSH host reload: 4 reads, persisted history, in-flight cancellation, owner teardown');
