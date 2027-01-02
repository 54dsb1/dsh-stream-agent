import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ContextRenderer } from '../src/kernel/render.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import { desktopProgramStep, programCalls, retainedInstructions } from '../src/entry/session/program-step.ts';
import type { LoopHost } from '../src/entry/session/loop-host.ts';
import type { StreamRequestOptions, ToolBatchInputLike } from '../src/entry/stream-contracts.ts';

const tool = { name: 'run_code', description: 'execute', parameters: { type: 'object', properties: {} } };
const program = JSON.stringify({ code: 'inspect(await tools.read({ file_path: "file.txt" }))', description: 'read' });

function fixture(t: TestContext, mode: 'a' | 'c', text = false) {
  const agent = { session: { id: 'one' } };
  const registry = {
    getAll(scope: unknown) { return scope === agent ? [tool] : []; },
  };
  const requests: StreamRequestOptions[] = [];
  const batches: ToolBatchInputLike[] = [];
  const steps: unknown[] = [];
  const prompt = {
    renderContextSnapshot() { return "fixture-runtime"; },
    async assemble(context: { scope: unknown; toolStep: { declares(tool: unknown): boolean } }) {
      assert.equal(context.scope, agent);
      assert.equal(context.toolStep.declares(tool), true);
      assert.equal(context.toolStep.declares({ ...tool }), false);
      steps.push(context.toolStep);
      return { tools: [tool], sections: [{ name: 'tools:sdk', text: 'scoped SDK tools.read' }] };
    },
  };
  const loader = { import: async (name: string) => name === '@deepseek-ai/dsh-system-prompt' ? prompt : undefined };
  const host = { ctx: { get: (name: string) => name === 'systemPrompt' ? prompt : name === 'loader' ? loader : undefined }, tools: registry };
  const d = new SingleStreamDriver({
    toolsService: registry,
    programStep: desktopProgramStep(host as unknown as LoopHost),
    async *stream(options) {
      requests.push(options);
      if (requests.length === 1 && !text) {
        yield { type: 'block-end', index: 0, block: {
          type: 'tool-call', name: 'run_code', id: 'rpc-one', arguments: program,
        } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        const reply = requests.length === 1 ? '<tf-call id="rpc-one" name="run_code">' + program + '</tf-call>' : 'done';
        yield { type: 'text-delta', index: 0, text: reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    },
    async executeTools(batch) {
      batches.push(batch);
      return { results: batch.calls.map(c => ({ callId: c.id, result: { content: 'fixture-result', isError: false } })) };
    },
  }, { mode, provider: 'offline', model: 'deepseek-v4.1-flash', codeSource: 'preset',
    ...(text ? { functionTools: false } : {}), limits: { maxInputTokens: 1_000_000, maxSteps: 4 } });
  t.after(() => d.dispose());
  d.setAgent(agent);
  d.pushUserTask('read');
  return { d, requests, batches, steps, agent };
}

for (const mode of ['a','c'] as const) test('scoped PTC root wins over plugin mode ' + mode, async t => {
  const { d, requests, batches, steps, agent } = fixture(t, mode);
  assert.equal((await d.runTurn()).kind, 'completed');
  assert.equal(requests.length, 2);
  const first = requests[0]!.messages;
  assert.match(JSON.stringify(first), /fixture-runtime/);
  assert.deepEqual(requests[1]!.messages.slice(0, first.length), first);
  assert.equal(JSON.stringify(requests[1]!.messages).split('fixture-runtime').length, 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.agent, agent);
  assert.equal(batches[0]!.toolStep, steps[0]);
  assert.equal(batches[0]!.calls[0]!.name, 'run_code');
  assert.equal(batches[0]!.calls[0]!.arguments, program);
  assert.notEqual(steps[0], steps[1]);
  for (const request of requests) {
    assert.deepEqual(request.tools, [tool]);
    assert.match(JSON.stringify(request.messages), /scoped SDK tools.read/);
  }
  assert.ok(requests[1]!.messages.some(m => m.role === 'tool' && 'toolCallId' in m && m.toolCallId === 'rpc-one'));
  assert.match(JSON.stringify(requests[1]!.messages), /fixture-result/);
});

test('an explicit text transport still uses the scoped PTC executor', async t => {
  const { d, requests, batches } = fixture(t, 'a', true);
  await d.runTurn();
  assert.equal(requests[0]!.tools, undefined);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.calls[0]!.name, 'run_code');
  assert.match(JSON.stringify(requests[1]!.messages), /fixture-result/);
});

test('PTC refuses mixed, duplicate and malformed calls before dispatching any part', () => {
  const one = { id: 'op1', index: 0, name: 'run_code', arguments: program };
  assert.equal(programCalls([one, { ...one, id: 'op2', name: 'read' }]), null);
  assert.equal(programCalls([one, one]), null);
  assert.equal(programCalls([{ ...one, arguments: '[]' }]), null);
  assert.equal(programCalls([{ ...one, arguments: '{' }]), null);
});

test('a scoped pre-step veto prevents execution and never replays the admitted user message', async () => {
  const user = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'sample' }] };
  const writes: unknown[] = [];
  const agent = { session: { append(_type: string, value: unknown) { writes.push(value); } } };
  const loader = {
    async import(id: string) {
      if (id !== '@deepseek-ai/dsh-agent') return {};
      return { agentEvents: () => ({
        async waterfall(event: string, input: { messages: unknown[]; turn: number; step: number }) {
          assert.equal(event, 'agent/pre-step');
          assert.equal(input.messages[0], user);
          assert.equal(input.turn, 3);
          assert.equal(input.step, 1);
          return { kind: 'reject' };
        },
      }) };
    },
  };
  const prompt = { async assemble() {
    return { tools: [tool], sections: [{ name: 'tools:sdk', text: 'SDK' }] };
  } };
  const host = {
    ctx: { get: (name: string) => name === 'loader' ? loader : name === 'systemPrompt' ? prompt : undefined },
    tools: { getAll: () => [tool] },
  };
  const enter = desktopProgramStep(host as unknown as LoopHost);
  await assert.rejects(enter(agent, new AbortController().signal, { provider: 'offline', model: 'one' },
    { turn: 3, step: 1, messages: [user] }), /DSH 拒绝/);
  assert.deepEqual(writes, []);
});

test('only visible, active workspace instructions survive a desktop resume', () => {
  const rule = (id: string, scope: string, action = 'set') => ({
    id, content: [{ type: 'text', text: id }], source: { kind: 'agent-instructions', changes: [{ scope, action }] },
  });
  const rows = [rule('hidden', 'h'), rule('old', 'a'), rule('removed', 'b'), rule('project', 'c'),
    rule('replacement', 'a', 'replace'), rule('removed now', 'b', 'remove'), rule('already admitted', 'd')];
  const session = { surface: { nodes: [1, 2, 3, 4, 5, 6] },
    eventAt: (seq: number) => ({ type: 'user/message', data: rows[seq]! }) };
  assert.deepEqual(retainedInstructions(session, [rows[6]!]).map(m => m.id), ['project', 'replacement']);
  rows[2]!.source.changes.push({ scope: 'sibling', action: 'set' });
  assert.deepEqual(retainedInstructions(session, [rows[6]!]).map(m => m.id),
    ['removed', 'project', 'replacement', 'removed now']);
});

test('runtime snapshots survive native replay, update in order and return after eviction', () => {
  const r = new ContextRenderer({system: 's', protocol: '', invariants: '', toolSchemas: ''});
  const snapshot = 'Current runtime context. cwd=A';
  r.appendHistory({role: 'user', content: snapshot}); // arbitrary user text is not a host snapshot
  r.syncRuntimeContext(snapshot);
  const initial = r.render();
  assert.equal(initial.length, 3);
  r.appendHistory({role:'assistant', content:'next'});
  r.syncRuntimeContext(snapshot);
  assert.deepEqual(r.render().slice(0, initial.length), initial);
  assert.equal(r.render().length, 4);
  r.syncRuntimeContext('cwd=B');
  assert.equal(r.render().at(-1)?.content, 'cwd=B');
  r.syncRuntimeContext(snapshot);
  assert.equal(r.render().at(-1)?.content, snapshot);
  r.syncRuntimeContext('');
  const cleared = r.render();
  assert.match(cleared.at(-1)!.content, /no longer active/);
  r.syncRuntimeContext('');
  assert.deepEqual(r.render(), cleared);
  r.dropAppendHead(100, {reason:'test'});
  r.syncRuntimeContext('');
  assert.equal(r.render().length, 1);
  r.syncRuntimeContext(snapshot);
  assert.equal(r.render().at(-1)?.content, snapshot);
});
