// Run against the desktop runtime's own @deepseek-ai directory. No API key,
// active desktop profile or installed plugin is used. Only the LLM is scripted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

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
const { ProjectStore } = await import(pathToFileURL(resolve(process.argv[3] ?? '.', 'dist/entry/continuity/project-store.js')).href);
const ctx = new Context();
const work = resolve('.sb-work');
mkdirSync(work, { recursive: true });
const crash = process.argv[5] === '--interrupt';
const restart = crash || process.argv[5] === '--reopen';
const base = restart ? resolve(process.argv[6]) : mkdtempSync(join(work, 'dsh-reload-'));
const files = ['first.txt', 'second.txt'];
const state = new ProjectStore(join(base, 'state'), base);
if (!restart) {
  state.editNote('build', 'offline-memory-fixture', { pinned: true });
  for (const file of files) writeFileSync(join(base, file), 'fixture ' + file);
}

async function mount(plugin, config = {}, parent = ctx) {
  const definition = typeof plugin === 'string' ? await mod(plugin) : plugin;
  // Older Cordis proxies throw when reading an unknown property on a scoped context.
  const install = typeof parent.fiber.isLive === 'boolean' ? parent.use : parent.plugin;
  const fiber = install.call(parent, definition.default ?? definition, config);
  await fiber;
  assert.equal(fiber.state, 2, 'inactive plugin ' + fiber.name);
  // A Cordis 4.3.1 Fiber is thenable and resolves to void. Do not let
  // the async function assimilate it and lose the teardown handle.
  return { ctx: fiber.ctx, restart: () => fiber.restart(), dispose: () => fiber.dispose() };
}

let calls = 0;
let pause;
const prompts = [];
function checkDialogue(messages, expected) {
  const content = messages.filter(m => m.role === 'user' || m.role === 'assistant')
    .flatMap(m => Array.isArray(m.content) ? m.content.map(b => b.text) : [m.content]);
  assert.deepEqual(content.filter(text => expected.includes(text)), expected);
}
ctx.provide('llm', {
  async *stream(options) {
    prompts.push(JSON.stringify(options.messages));
    if (pause) {
      pause.resolve();
      if (!options.signal.aborted) {
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      }
      return;
    }
    const n = ++calls;
    if (crash && n === 2) {
      await sessions.flush(agents.get(id).session);
      assert.equal(state.load(state.taskId(id))?.step, 1);
      process.exit(77);
    }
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
const previous = process.argv[4] ? await import(pathToFileURL(resolve(process.argv[4], 'dist/entry/loop.js')).href) : undefined;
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
const id = restart ? process.argv[7] : 'session-' + randomUUID();
const resume = () => agents.resume({ ...options, resumeSessionId: id });
const user = (text, rpcId) => createUserMessage({ content: [{ type: 'text', text }],
  source: { kind: 'user', ...(rpcId ? { rpcId } : {}) } });
const send = (agent, text) => agent.followup(user(text));
function desktopInbox(agent) {
  const projections = ctx.get('sessionProjections');
  const snapshot = projections.getProjections(agent.session, ['inbox', 'admitting']);
  assert.ifError(snapshot.error);
  assert.ok(snapshot.values.inbox, 'desktop inbox projection missing');
  assert.ok(snapshot.values.admitting, 'desktop admitting projection missing');
  assert.equal(snapshot.meta.inbox.stateVersion, 3);
  assert.equal(snapshot.meta.admitting.stateVersion, 1);
  assert.equal(projections.summaryKeys().has('admitting'), false);
  return snapshot.values;
}
const detached = () => {
  assert.ok(!agents.get(id), 'stale agent in DSH registry');
  assert.ok(!sessions.get(id), 'stale session in DSH store');
};
if (restart) {
  const recovered = await resume();
  assert.equal(calls, 0);
  send(recovered.agent, crash ? 'work before interruption' : 'continue after restart');
  await recovered.agent.whenIdle();
  assert.equal(calls, 2);
  assert.match(prompts[0], /历史检查点/);
  assert.equal(prompts[0].split('work before interruption').length, 2);
  checkDialogue(JSON.parse(prompts[0]), ['first', 'complete', 'second', 'complete', 'work before interruption', 'continue after restart']);
  assert.match(prompts[0], /ok tf-read/);
  assert.match(prompts[0], /offline-memory-fixture/);
  const row = state.load(state.taskId(id));
  assert.equal(row?.turn, 5);
  assert.equal(row.status, 'completed');
  assert.equal(recovered.agent.session.snapshotEvents().filter(e => e.type === 'tool/result').length, 8);
  await recovered.dispose();
  await owner.dispose();
  await loop.dispose();
  await preset.dispose();
  await persistence.dispose();
  console.log('PASS DSH host restart in a separate process');
} else {
  await checkReload();
  for (const [mode, expected] of [['--interrupt', 77], ['--reopen', 0]]) {
    const child = spawnSync(process.execPath, [process.argv[1], root, process.argv[3] || '.', '', mode, base, id],
      { stdio: 'inherit', timeout: 60000 });
    if (child.error) throw child.error;
    assert.equal(child.status, expected, 'independent DSH process ' + mode);
  }
}

async function checkReload() {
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
  const canceled = user('discard me', randomUUID());
  reopened.agent.send(canceled, 'next-turn', false);
  assert.equal(desktopInbox(reopened.agent).inbox['next-turn'][0].id, canceled.id);
  reopened.agent.inbox.remove(canceled.id);
  const first = user('first', randomUUID());
  reopened.agent.followup(first);
  await reopened.agent.whenIdle();
  send(reopened.agent, 'second');
  await reopened.agent.whenIdle();
  assert.equal(calls, 4);
  const checkResults = agent => {
    const { inbox, admitting } = desktopInbox(agent);
    assert.deepEqual(inbox['next-turn'], []);
    assert.deepEqual(admitting.admitting, []);
    assert.deepEqual(admitting.settled.slice(0, 2).map(x => [x.id, x.rpcId, x.outcome]), [
      [canceled.id, canceled.source.rpcId, 'canceled'], [first.id, first.source.rpcId, 'committed'],
    ]);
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
  const checkpoint = state.load(state.taskId(id));
  assert.equal(checkpoint?.status, 'completed');
  assert.equal(checkpoint.turn, 2);
  assert.deepEqual(checkpoint.files.map(f => f.path).sort(), files);
  assert.match(prompts[0], /offline-memory-fixture/);
  await loop.restart();
  detached();
  const active = await resume();
  checkResults(active.agent);
  writeFileSync(join(base, files[0]), 'externally replaced fixture');
  pause = Promise.withResolvers();
  send(active.agent, 'stop on reload');
  await pause.promise;
  checkDialogue(JSON.parse(prompts.at(-1)), ['first', 'complete', 'second', 'complete', 'stop on reload']);
  assert.doesNotMatch(prompts.at(-1), /discard me|call_1_0/);
  assert.match(prompts.at(-1), /历史检查点/);
  assert.match(prompts.at(-1), /状态已变 first\.txt/);
  assert.equal(state.load(checkpoint.id)?.status, 'running');
  await loop.restart();
  detached();
  const last = await resume();
  assert.equal(last.agent.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1).data.reason.kind, 'aborted');
  assert.equal(state.load(checkpoint.id)?.status, 'aborted');
  await owner.dispose();
  detached();
  await Promise.all([reopened.dispose(), active.dispose(), last.dispose()]);
  await loop.dispose();
  await preset.dispose();
  await persistence.dispose();
  console.log('PASS DSH host reload: desktop queue and receipts, 4 reads, persisted history, checkpoints, memory, external change, cancellation, teardown');
}
