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
  if (name === '@deepseek-ai/dsh-tools/pipeline') return import(pathToFileURL(resolve(root, 'dsh-tools/lib/pipeline.js')).href);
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
const work = resolve(process.env.TEMP || '.sb-work');
mkdirSync(work, { recursive: true });

const base = mkdtempSync(join(work, 'ptc-agent-'));
process.env.DSH_HOME = join(base, '.dsh');
mkdirSync(process.env.DSH_HOME);
mkdirSync(join(base, '.git'));
process.env.STREAM_AGENT_STATE_DIR = join(base, 'state');
const state = new ProjectStore(join(base, 'state'), base);
writeFileSync(join(base, 'ahead.txt'), 'early-fixture-734');
writeFileSync(join(base, 'sample.txt'), 'ptc-fixture-647');
writeFileSync(join(base, 'AGENTS.md'), 'Use project fixture rule ptc-project-163.');
const shell = await import(pathToFileURL(resolve(process.argv[3] ?? '.', 'dist/entry/streambash.js')).href);
async function mount(plugin, config = {}, parent = ctx) {
  const definition = typeof plugin === 'string' ? await mod(plugin) : plugin;
  // Older Cordis proxies throw when reading an unknown property on a scoped context.
  const install = typeof parent.fiber.isLive === 'boolean' ? parent.use : parent.plugin;
  const fiber = install.call(parent, definition.default ?? definition, config);
  await fiber;
  assert.equal(fiber.state, 2, 'inactive plugin ' + fiber.name);
  // A Cordis 4.3.1 Fiber is thenable and resolves to void. Do not let
  // the async function assimilate it and lose the teardown handle.
  return { ctx: fiber.ctx, dispose: () => fiber.dispose() };
}

const shortcuts = process.argv.includes('--shortcuts');
const shellOnly = process.argv.includes('--shell-only');
let early = false;
const requests = [];
ctx.provide('llm', {
  async *stream(options) {
    requests.push(options);
    if (requests.length === 1) {
      if (shellOnly) {
        const marker = JSON.stringify(options.messages).match(/@sb-[a-f0-9]{8}/)?.[0];
        assert.ok(marker);
        const first = marker + ' {"id":"a","command":"cat sample.txt"}\n';
        yield { type:'reasoning-delta', index:0, text:first.slice(0,6) };
        yield { type:'reasoning-delta', index:0, text:first.slice(6) };
        await new Promise(resolve => setImmediate(resolve));
        early = agent.session.snapshotEvents().some(e => e.type === 'tool/call');
        yield {type:'reasoning-delta',index:0,text:'next independent action'};
        yield {type:'block-end',index:0,block:{type:'reasoning',text:first+'next independent action'}};
        yield {type:'text-delta',index:1,text:marker+' {"id":"b","command":"printf sb-ptc-975"}\n'};
        yield {type:'finish',reason:{kind:'stop'}};
        return;
      }
      const text = '@dsh.read["ahead.txt"]!\n';
      yield { type: 'reasoning-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text }};
      yield { type: 'block-end', index: 1, block: {
        type: 'tool-call', name: 'run_code', id: 'call_ptc_one', arguments: JSON.stringify({
          description: 'Read the temporary test file',
          code: 'inspect(await tools.read({ file_path: "sample.txt" }));' +
            (process.platform === 'win32' ? 'inspect(await tools.streambash({command:"printf sb-ptc-975"}));' : ''),
        }),
      }};
      if (shortcuts) yield { type: 'block-end', index: 2, block: {
        type: 'tool-call', name: 'read', id: 'call_alias_read', arguments: '{"file_path":"sample.txt"}',
      }};
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    } else {
      yield { type: 'text-delta', index: 0, text: 'complete' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  },
});
ctx.provide('loader', { import: fromHost });
const persistence = await mount('session-persistence-jsonl', { root: join(base, 'sessions') });
for (const service of ['session-data-persisted', 'session-projection', 'session-store', 'agent',
  'system-prompt', 'tools']) await mount(service);
await mount('fs-local', { cwd: base });
await mount('working-directory', { defaultDirectory: base });
await mount('fs-observation-policy');

await mount('subprocess-local');
await mount('sandbox-local');
await mount('sandbox-policy', { mode: 'read-only', workspaceRoot: base });
const runtime = await mount('ptc-runtime-node');
const streambash = await mount({ name: shell.name, inject: shell.inject, apply: shell.default });
const preset = scope.createScope(ctx, {});
// No standard registry mounted, even on the parent. Use the same persona
// template and program-only registration as the desktop's ptc preset.
await mount('persona', { prefix: 'You are a coding agent powered by the {{model}} model.' }, preset.ctx);
await mount('progress-updates', {}, preset.ctx);
await mount('agent-instructions', { maxBytes: 65_536 }, preset.ctx);
await mount('time-context', { refreshIntervalMs: 300_000 }, preset.ctx);
await mount('tool-fs', {}, preset.ctx);
await mount('tool-registry-ptc', {}, preset.ctx);
const loop = await mount({ name: entry.name, inject: entry.inject, apply: entry.default }, {
  stateDir: join(base, 'state'), maxInputTokens: 1_000_000, streamProbes: true, programShortcuts: shortcuts, streamBashOnly: shellOnly,
});
const owner = await mount(function controller() {});
const agents = owner.ctx.get('agents');
const id = 'session-' + randomUUID();
const launch = {
  agentOptions: { provider: 'offline', model: 'deepseek-v4.1-flash' },
  setup(context, agent) { scope.bindScopeParent(agent, scope.scopeOf(preset.ctx)); },
};
const original = await agents.create({ ...launch, sessionId: id, meta: { cwd: base, agentPreset: 'ptc' } });
const agent = original.agent;
try {
  assert.deepEqual(ctx.get('tools').getAll(agent).map(t => t.name), ['run_code']);
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'read the sample file' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  const events = agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed']);
  const results = events.filter(e => e.type === 'tool/result').map(e => e.data.message);
  let expected;
  const count = shortcuts && !shellOnly ? 3 : 2;
  const initial = JSON.stringify(requests[0].messages);
  if (shellOnly) {
    assert.ok(early, 'tool call did not start during generation');
    assert.equal(results.length,2);
    assert.equal(requests.length,2);
    assert.ok(requests.every(r => r.tools === undefined && r.toolChoice === undefined));
    assert.doesNotMatch(initial, /run_code|tools\.streambash|@dsh\./);
    const actions = events.filter(e=>e.type === 'tool/call').map(e=>e.data);
    assert.deepEqual(actions.map(a=>a.name), ['run_code','run_code']);
    for (const call of actions) assert.match(call.arguments,/^\{.*inspect\(await tools\.streambash\(/);
    const groups = requests[1].messages.filter(m=>JSON.stringify(m).includes('StreamBash results'));
    assert.equal(groups.length,1);
    assert.match(JSON.stringify(groups),/ptc-fixture-647.*sb-ptc-975/);
    assert.match(initial,/ptc-project-163/);
    assert.match(initial,/Time sampled/);
    console.log('PASS StreamBash only, no native schema, ordered results across reasoning and text');
  } else {
    assert.match(JSON.stringify(requests[0].messages), /@dsh\.read/);
    assert.equal(results.length, shortcuts ? 3 : 2);
    assert.match(JSON.stringify(results[0].content), /early-fixture-734/);
    assert.equal(results[1].isError, false, JSON.stringify(results[1].content));
    assert.equal(results[0].isError, false, JSON.stringify(results[0].content));
    assert.equal(requests.length, 2);
    expected = shortcuts ? ['read','write','edit',...(process.platform === 'win32' ? ['streambash'] : []),'run_code'] : ['run_code'];
    for (const request of requests) assert.deepEqual(request.tools.map(t => t.name), expected);
    if (shortcuts) {
      const alias = requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'call_alias_read');
      assert.ok(alias);
      assert.match(JSON.stringify(alias), /ptc-fixture-647/);
      assert.doesNotMatch(JSON.stringify(requests[0].messages), /is the only tool you can call directly/);
    }
    assert.match(initial, /powered by the deepseek-v4[.]1-flash model/);
    assert.match(initial, /tools[.]read/);
    assert.ok(initial.includes('ptc-project-163'), 'workspace instructions missing');
    assert.ok(initial.includes('Time sampled'), 'time context missing');
    for (const request of requests) assert.equal(JSON.stringify(request.messages).split('ptc-project-163').length, 2);
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').length, 1);
    const groups = requests[1].messages.filter(m => JSON.stringify(m).includes('observation read-ahead'));
    assert.equal(groups.length, 1);
    assert.match(JSON.stringify(groups[0]), /early-fixture-734/);
    const returned = requests[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'call_ptc_one');
    assert.ok(returned, 'missing paired tool message');
    assert.match(JSON.stringify(returned), /ptc-fixture-647/);
    if (process.platform === 'win32') {
      assert.match(initial, /tools[.]streambash/);
      assert.match(JSON.stringify(returned), /sb-ptc-975/);
      if (/sandbox enforcement is partial/.test(JSON.stringify(returned))) console.warn('Host reports partial file sandbox enforcement');
    }
  }
  assert.equal(state.load(state.taskId(id)).status, 'completed');
  console.log('PASS DSH PTC program, scoped SDK, paired result and checkpoint');
  await original.dispose();
  const resumed = await agents.resume({ ...launch, resumeSessionId: id });
  try {
    assert.equal(requests.length, 2, 'resume generated a request');
    resumed.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }));
    await resumed.agent.whenIdle();
    assert.equal(requests.length, 3);
    const history = JSON.stringify(requests[2].messages);
    assert.equal(history.split('read the sample file').length, 2);
    assert.equal(history.split('"complete"').length, 2);
    assert.ok(history.indexOf('read the sample file') < history.indexOf('"complete"'));
    assert.doesNotMatch(history, /call_ptc_one|call_alias_read|next independent action/);
    assert.deepEqual(requests[2].tools?.map(t => t.name), expected);
    assert.equal(JSON.stringify(requests[2].messages).split('ptc-project-163').length, 2, 'project rule after reload');
    assert.equal(resumed.agent.session.snapshotEvents().filter(e => e.type === 'tool/result').length, count);
    assert.equal(state.load(state.taskId(id)).turn, 2);
    console.log('PASS DSH PTC resume, no automatic request, scoped tools and workspace rules preserved');
    const { session } = resumed.agent;
    if (typeof session.surface?.contentGeneration === 'number') {
      const prior = structuredClone(session.snapshotEvents());
      await resumed.agent.runMaintenance(async () => {
        const nodes = [...session.surface.nodes];
        const lifecycle = { compactionId: randomUUID(), turn: null };
        const range = { start: nodes[0], end: nodes.at(-1) };
        const start = session.append('compaction/start', lifecycle);
        const text = 'host-checkpoint-291';
        const summary = session.append('compaction/summary', {
          compactionId: lifecycle.compactionId, summary: text, shadowedRange: range,
          shadowedSeqs: nodes, shadowedTokenCount: 120, provider: 'offline', model: 'deepseek-v4.1-flash',
        });
        session.append('user/message', createUserMessage({
          source: { kind: 'compact-checkpoint', compactionId: lifecycle.compactionId },
          content: [{ type: 'text', text }],
        }), {
          surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
          sourceEventSeqs: [start.seq, summary.seq, ...nodes],
        });
        session.append('compaction/end', lifecycle);
        // This is queued during maintenance. Its first request must already
        // observe the replacement, even without an intervening restart.
        resumed.agent.followup(createUserMessage({
          content: [{ type: 'text', text: 'after-compaction-646' }], source: { kind: 'user' },
        }));
        assert.equal(requests.length, 3);
      });
      await resumed.agent.whenIdle();
      assert.equal(requests.length, 4);
      const fresh = JSON.stringify(requests[3].messages);
      assert.equal(fresh.split('host-checkpoint-291').length, 2);
      assert.equal(fresh.split('after-compaction-646').length, 2);
      assert.doesNotMatch(fresh, /read the sample file|call_ptc_one|call_alias_read/);
      assert.deepEqual(session.snapshotEvents().slice(0, prior.length), prior);
      console.log('PASS DSH manual compaction before queued followup, original events intact');
    }
  } finally {
    await resumed.dispose();
  }
} finally {
  await original.dispose();
  await loop.dispose();
  await owner.dispose();
  await preset.dispose();
  await streambash.dispose();
  await runtime.dispose();
  await persistence.dispose();
}
