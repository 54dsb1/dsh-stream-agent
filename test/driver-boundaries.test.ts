import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { ChangeEntry } from '../src/kernel/change-store.ts';
import { SingleStreamDriver, dispatchTargetOf } from '../src/entry/single-stream-driver.ts';
import { FeedbackBatch } from '../src/entry/turn/step-feedback.ts';
import { StreamReader } from '../src/entry/turn/stream-reader.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig } from '../src/entry/stream-contracts.ts';
import { DriverJournal } from '../src/entry/driver/journal.ts';
import { type RequestRecord } from '../src/entry/stream-contracts.ts';
import { commandFingerprint, RECORDS_MAX } from '../src/entry/tool-results.ts';

async function* answer(text: string): AsyncGenerator<StreamChunkLike> {
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

function fixture(
  ports: Partial<DriverPorts> = {},
  config: Partial<StreamDriverConfig> = {},
  hooks: Partial<NonNullable<DriverPorts['events']>> = {},
) {
  const events: string[] = [];
  const driver = new SingleStreamDriver(
    {
      stream: () => answer('done'),
      executeTools: async () => ({ results: [] }),
      events: {
        turnStart: n => {
          events.push(`turn ${n}`);
        },
        turnEnd: (_, reason) => {
          events.push(reason.kind);
        },
        stepStart: (_, i) => {
          events.push(`begin ${i}`);
        },
        stepEnd: (_, i) => {
          events.push(`end ${i}`);
        },
        assistantMessage: () => undefined,
        toolLog: () => undefined,
        ...hooks,
      },
      ...ports,
    },
    { provider: 'offline', model: 'test', limits: { maxInputTokens: 1_000_000 }, ...config },
  );
  return { driver, events };
}

test('local append records intent before changing bytes and can be reverted to the real original', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-before-append-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, 'a.txt');
  writeFileSync(file, 'original\n');
  let intentBytes: string | undefined;
  const changes: ChangeEntry[] = [];
  const receipts: boolean[] = [];
  let call = 0;
  const { driver } = fixture(
    {
      stream: () => {
        if (++call === 1) return answer('<tf-append id="a" path="a.txt">new data</tf-append>\n');
        if (call === 2 && changes.length) {
          const first = changes[0]!;
          return answer(`<tf-revert id="undo" change="${first.id}" expected="${first.afterHash}"/>\n`);
        }
        return answer('done');
      },
      onIntent() {
        intentBytes = readFileSync(file, 'utf8');
      },
      onIntentReceipt(receipt) {
        receipts.push(receipt.ok);
      },
      onChangeReceipt(entry) {
        changes.push(entry);
      },
    },
    { projectDir: root },
  );
  driver.pushUserTask('append then revert');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.equal(intentBytes, 'original\n');
  assert.deepEqual(receipts, [true]);
  assert.deepEqual(
    changes.map(r => r.operation),
    ['append', 'revert'],
  );
  assert.notEqual(changes[0]!.beforeHash, changes[0]!.afterHash);
  assert.equal(readFileSync(file, 'utf8'), 'original\n');
});

test('budget rejection releases the turn and a new limit takes effect without a new task', async () => {
  const { driver, events } = fixture();
  driver.setLimits({ maxInputTokens: 1 });
  driver.pushUserTask('say hello');
  assert.equal((await driver.runTurn()).kind, 'blocked');
  driver.applySelection({ model: 'changed' });
  assert.equal(driver.modelSource().model, 'changed');
  driver.setLimits({ maxInputTokens: 1_000_000 });
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(events, ['turn 1', 'blocked', 'turn 2', 'begin 1', 'end 1', 'completed']);
});

test('a refused legacy mode leaves the previously selected tier unchanged', () => {
  const { driver } = fixture({}, { tier: 'light', channel: 'standard' });
  assert.equal(driver.setMode('power').ok, false);
  driver.pushUserTask('new task');
  assert.equal(driver.snapshot().channel().tier, 'light');
});

test('a feedback preview cannot mutate committed state twice', () => {
  const batch = new FeedbackBatch();
  let applied = 0;
  batch.stage(() => applied++);
  assert.equal(applied, 0);
  batch.commit();
  batch.commit();
  assert.equal(applied, 1);
  assert.throws(() => batch.stage(() => applied++), /committed/);
});

test(
  'a stalled iterator cannot retain the turn or deliver a late command after timeout',
  { timeout: 5_000 },
  async () => {
    let returns = 0;
    let received = 0;
    let resume!: (part: IteratorResult<StreamChunkLike>) => void;
    const reader = new StreamReader(new AbortController().signal, {
      firstTokenMs: 20,
      idleMs: 0,
      warn() {},
    });
    await reader.read(
      {
        [Symbol.asyncIterator]() {
          return {
            next() {
              return new Promise(resolve => {
                resume = resolve;
              });
            },
            return() {
              returns++;
              return new Promise(() => {});
            },
          };
        },
      },
      () => {
        received++;
      },
    );
    assert.match(reader.timeoutDetail ?? '', /first-token/);
    assert.equal(returns, 1);
    resume({ done: false, value: { type: 'text-delta', index: 0, text: '<tf-bash cmd="echo stale"/>' } });
    await setImmediate();
    assert.equal(received, 0);
  },
);

test(
  'idle timeout recovers once even if the provider ignores abort and iterator.return()',
  { timeout: 5_000 },
  async () => {
    let n = 0;
    const { driver, events } = fixture(
      {
        async *stream() {
          n++;
          yield { type: 'reasoning-delta', text: '...', index: 0 };
          await new Promise(() => {});
        },
      },
      { streamIdleTimeoutMs: 15, streamFirstTokenTimeoutMs: 1_000 },
    );
    driver.pushUserTask('test');
    const end = await driver.runTurn();
    assert.equal(end.kind, 'error');
    if (end.kind === 'error') assert.equal(end.error.code, 'STREAM_TIMEOUT');
    assert.equal(n, 2);
    assert.deepEqual(events, ['turn 1', 'begin 1', 'end 1', 'begin 2', 'end 2', 'error']);
  },
);

test('cancellation reaches a native tool after the model stream is closed', { timeout: 5_000 }, async () => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => {
    ready = resolve;
  });
  let signal: AbortSignal | undefined;
  const { driver, events } = fixture(
    {
      async *stream() {
        yield { type: 'tool-call-delta', index: 0, id: 'tool-one', name: 'read', argumentsDelta: '{}' };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      },
      async executeTools(input) {
        signal = input.signal;
        ready();
        await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }));
        return { results: [] };
      },
    },
    { nativeTools: true },
  );
  driver.pushUserTask('read');
  const turn = driver.runTurn();
  await started;
  driver.cancel('stop');
  assert.equal((await turn).kind, 'aborted');
  assert.equal(signal?.aborted, true);
  assert.deepEqual(events, ['turn 1', 'begin 1', 'end 1', 'aborted']);
});

test('batch respects numeric ranges and configured head, closes missing calls and ignores foreign results', async () => {
  const ops = [
    { tool: 'tf-read', path: 'a', offset: 2, limit: 3 },
    { tool: 'tf-read', path: 'b' },
    { tool: 'tf-read', path: 'c', head: 2 },
    { tool: 'tf-call', name: 'streambash', args: { command: 'echo ignored' } },
  ];
  const prompts: string[] = [];
  const repairs: string[] = [];
  const calls: Array<{ id: string; arguments: string }> = [];
  const { driver } = fixture(
    {
      stream(request) {
        prompts.push(JSON.stringify(request.messages));
        return answer(prompts.length === 1 ? `<tf-batch id="b">${JSON.stringify({ ops })}</tf-batch>` : 'done');
      },
      toolsService: { getAll: () => [{ name: 'streambash', description: 'command', parameters: {} }] },
      async executeTools(batch) {
        calls.push(...batch.calls);
        return {
          results: [
            { callId: 'b#op2#2', result: { content: 'C-one\nC-two\nC-three', isError: false } },
            { callId: 'foreign', result: { content: 'foreign result', isError: false } },
            { callId: 'b#op0#0', result: { content: 'A-one\nA-two\nA-three', isError: false } },
          ],
        };
      },
    },
    { toolBatch: { enabled: true, defaultHead: 1 } },
    { repairToolCall: (_, __, id) => repairs.push(id) },
  );
  driver.pushUserTask('read a batch');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(
    calls.map(c => c.id),
    ['b#op0#0', 'b#op1#1', 'b#op2#2'],
  );
  const attrs = JSON.parse(calls[0]!.arguments);
  assert.deepEqual([attrs.offset, attrs.limit], [2, 3]);
  assert.deepEqual(repairs, ['b#op1#1']);
  assert.match(prompts[1]!, /A-one.*missing-result.*C-one.*C-two.*non-readonly-tool/);
  assert.doesNotMatch(prompts[1]!, /A-two|C-three|foreign result/);
});

test('an already retired host scope stops before charging a request and reports inside the open step', async t => {
  let calls = 0;
  const notices: string[] = [];
  const { driver, events } = fixture({ stream() { ++calls; return answer('unexpected'); } }, {}, {
    finalAnswer(_turn, _step, text) { notices.push(text); events.push('notice'); },
  });
  t.after(async () => { await driver.dispose(); });
  driver.setAgent({ ctx: { fiber: { assertActive() {
    throw Object.assign(new Error('inactive'), { code: 'INACTIVE_EFFECT' });
  } } } });
  driver.pushUserTask('read a file');
  const end = await driver.runTurn();
  assert.equal(end.kind, 'error');
  assert.equal(calls, 0);
  assert.match(notices[0]!, /DSH/);
  assert.deepEqual(events, ['turn 1', 'begin 1', 'notice', 'end 1', 'error']);
});

test('tf-call canonicalizes the StreamBash cmd alias before the host receives the call', async t => {
  const observed: unknown[] = [];
  const { driver } = fixture({
    toolsService: { getAll: () => [{ name: 'streambash', description: 'command', parameters: {} }] },
    stream: () => answer(observed.length ? 'done' :
      '<tf-call id="x" name="streambash">{"cmd":"pwd","workdir":"."}</tf-call>'),
    async executeTools({ calls }) {
      observed.push(JSON.parse(calls[0]!.arguments));
      return { results: [{ callId: calls[0]!.id, result: { content: 'ok', isError: false } }] };
    },
  }, { maxSteps: 3 });
  t.after(async () => { await driver.dispose(); });
  driver.pushUserTask('show directory');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(observed, [{ command: 'pwd', workdir: '.' }]);
});

test('foreign or duplicate tool replies cannot trigger or reset host context failure tracking', async t => {
  const inactive = { content: 'Error: cannot create effect on inactive context', isError: true };
  const missing = { content: 'File not found', isError: true };
  const ok = { content: 'unrelated', isError: false };
  for (const [accepted, stray, expected] of [[missing, inactive, 'completed'], [inactive, ok, 'error']] as const) {
    let requests = 0;
    const { driver } = fixture({
      stream: () => answer(++requests <= 2 ? `<tf-read id="r${requests}" path="file${requests}"/>\n` : 'done'),
      async executeTools({ calls }) {
        const callId = calls[0]!.id;
        return { results: [
          { callId: 'unrelated', result: stray },
          { callId, result: accepted },
          { callId, result: stray },
        ] };
      },
    });
    t.after(async () => { await driver.dispose(); });
    driver.pushUserTask('read two files');
    const end = await driver.runTurn();
    assert.equal(end.kind, expected);
    if (end.kind === 'error') assert.equal(end.error.code, 'DSH_CONTEXT_INACTIVE');
    assert.equal(requests, expected === 'completed' ? 3 : 2);
  }
});

test('wrong-ID reply is never turned into success and a failed notification does not stall the queue', async () => {
  const warnings: string[] = [];
  const repairs: string[] = [];
  const dispatched: string[] = [];
  let requests = 0;
  const { driver } = fixture(
    {
      stream: () => answer(requests++ ? 'done' : '<tf-read id="one" path="a"/>\n<tf-read id="two" path="b"/>'),
      async executeTools({ calls }) {
        const id = calls[0]!.id;
        dispatched.push(id);
        return { results: [{ callId: id === 'one' ? 'unknown' : id, result: { content: 'ok', isError: false } }] };
      },
      onToolSettled() {
        throw new Error('test observer failure');
      },
      onWarning: message => warnings.push(message),
    },
    { maxParallelToolCalls: 1 },
    { repairToolCall: (_, __, id) => repairs.push(id) },
  );
  driver.pushUserTask('read both');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(repairs, ['one']);
  assert.deepEqual(dispatched, ['one', 'two']);
  assert.equal(warnings.filter(s => s.includes('工具完成通知失败')).length, 2);
  assert.ok(
    driver.snapshot().records.some(r => r.kind === 'command' && r.id === 'one' && r.detail?.includes('missing-result')),
  );
});

test('native calls receive in-order feedback for missing results and no unrelated host output', async () => {
  const prompts: string[] = [];
  const repairs: string[] = [];
  const { driver } = fixture(
    {
      async *stream(request) {
        prompts.push(JSON.stringify(request.messages));
        if (prompts.length > 1) return yield* answer('done');
        yield { type: 'tool-call-delta', index: 0, id: 'a', name: 'read', argumentsDelta: '{}' };
        yield { type: 'tool-call-delta', index: 1, id: 'b', name: 'read', argumentsDelta: '{}' };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      },
      async executeTools() {
        return {
          results: [
            { callId: 'b', result: { content: 'second-value', isError: false } },
            { callId: 'other', result: { content: 'other-value', isError: false } },
          ],
        };
      },
    },
    { nativeTools: true },
    { repairToolCall: (_, __, id) => repairs.push(id) },
  );
  driver.pushUserTask('read native');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(repairs, ['a']);
  assert.match(prompts[1]!, /missing-result.*second-value/);
  assert.doesNotMatch(prompts[1]!, /other-value/);
});

test('command replay compares structure, including dependencies, without keeping the original payload', () => {
  const cmd = {
    id: 'key',
    name: 'tf-write' as const,
    attrs: { path: 'a', mode: 'append' },
    body: 'x'.repeat(100_000),
    seq: 1,
    depends_on: ['a', 'b'],
  };
  const id = commandFingerprint(cmd);
  assert.equal(id.length, 64);
  assert.equal(commandFingerprint({ ...cmd, attrs: { mode: 'append', path: 'a' }, seq: 2 }), id);
  assert.notEqual(commandFingerprint({ ...cmd, depends_on: ['a,b'] }), id);
  assert.notEqual(commandFingerprint({ ...cmd, body: cmd.body + '!' }), id);
  assert.notEqual(commandFingerprint({ ...cmd, body: '\uD800' }), commandFingerprint({ ...cmd, body: '\uD801' }));
});

async function runCommands(scripts: string[], fail?: string) {
  const called: string[][] = [];
  let index = 0;
  const { driver } = fixture(
    {
      stream: () => {
        called.push([]);
        return answer(scripts[index++] ?? 'done');
      },
      async executeTools({ calls }) {
        return {
          results: calls.map(({ id }) => {
            called.at(-1)!.push(id);
            return { callId: id, result: { content: id === fail ? 'failure' : 'OK', isError: id === fail } };
          }),
        };
      },
    },
    { branchPrewrite: { enabled: true }, maxSteps: 6 },
  );
  driver.pushUserTask('exercise the command queue');
  assert.equal((await driver.runTurn()).kind, 'completed');
  return { called, records: driver.snapshot().records };
}

test('failed write dependencies release the independent tail before the next request', async () => {
  const { called, records } = await runCommands([
    '<tf-write id="skipped" path="a.txt" depends_on="absent">x</tf-write>\n<tf-read id="read" path="a.txt"/>',
    '<tf-read id="other" path="b.txt"/>',
  ]);
  assert.deepEqual(called, [['read'], ['other'], []]);
  assert.ok(
    records.some(
      r => r.kind === 'command' && r.id === 'skipped' && r.status === 'failed' && r.detail?.includes('absent'),
    ),
  );
});

test('dependencies inside a branch follow the renamed child IDs and block a write after a failed read', async () => {
  const { called, records } = await runCommands(
    [
      '<tf-bash id="check" cmd="probe"><tf-on expect="OK">' +
        '<tf-read id="src" path="source"/><tf-write id="out" path="target" depends_on="src">x</tf-write>' +
        '</tf-on></tf-bash>\n<tf-read id="tail" path="sibling"/>',
    ],
    'check#on1',
  );
  assert.deepEqual(called, [['check', 'check#on1', 'tail'], []]);
  assert.ok(
    records.some(
      r => r.kind === 'command' && r.id === 'check#on2' && r.status === 'failed' && r.detail?.includes('check#on1'),
    ),
  );
});

test('a refused duplicate command cannot attach a new branch to an earlier success', async () => {
  const { called } = await runCommands([
    '<tf-bash id="check" cmd="probe"/>',
    '<tf-bash id="check" cmd="other"/><tf-on expect="OK"><tf-write id="out" path="target">x</tf-write></tf-on>',
  ]);
  assert.deepEqual(called.flat(), ['check']);
});

test('reassigning or disposing a driver detaches only its own agent and isolates faulty observers', async () => {
  let disposed = 0;
  const { driver } = fixture({
    onWarning() {
      throw new Error('logger gone');
    },
    onDispose() {
      disposed++;
      throw new Error('hook gone');
    },
  });
  const first = {};
  const next = {};
  driver.setAgent(first);
  assert.equal(dispatchTargetOf(first), driver);
  driver.setAgent(next);
  assert.equal(dispatchTargetOf(first), undefined);
  const replacement = fixture().driver;
  replacement.setAgent(next);
  assert.equal(dispatchTargetOf(next), replacement);
  await Promise.all([driver.dispose(), driver.dispose()]);
  assert.equal(disposed, 1);
  assert.ok(driver.snapshot().records.some(r => r.kind === 'fault' && r.fault === 'warning-sink-failed'));
  assert.equal(dispatchTargetOf(next), replacement);
  await replacement.dispose();
  assert.equal(dispatchTargetOf(next), undefined);
});

test('host class methods keep their receiver when the tool executor is rebound', async () => {
  class Host {
    #count = 0;
    stream() {
      return answer(this.#count++ ? 'ok' : '<tf-read id="r" path="a"/>');
    }
    async executeTools(): Promise<never> {
      throw new Error('executor not updated');
    }
  }
  const driver = new SingleStreamDriver(new Host(), {
    provider: 'offline',
    model: 'test',
    limits: { maxInputTokens: 1_000_000 },
  });
  let calls = 0;
  driver.setToolsExecutor(async ({ calls: tools }) => {
    calls++;
    return { results: tools.map(tool => ({ callId: tool.id, result: { content: 'ok', isError: false } })) };
  });
  driver.pushUserTask('read');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.equal(calls, 1);
});

test('provider totals survive journal eviction and duplicate late usage reports', () => {
  const journal = new DriverJournal(() => {});
  const record: RequestRecord = {
    kind: 'request',
    turn: 1,
    step: 1,
    seq: 1,
    provider: 'offline',
    model: 'test',
    level: 'normal',
    stableHash: 'a',
    renderHash: 'b',
    injectionBlocks: 0,
    resetSeq: 2,
  };
  journal.record(record);
  for (let i = 0; i < RECORDS_MAX; i++) {
    journal.record({ kind: 'fault', seq: i + 2, fault: 'test' });
  }
  assert.equal(journal.records.length, RECORDS_MAX);
  assert.ok(!journal.records.includes(record));
  const usage = { inputTokens: 10, outputTokens: 4, cacheReadTokens: 120, cacheWriteTokens: 20 };
  journal.account(record, usage);
  journal.account(record, usage);
  assert.deepEqual(journal.requestTotals, { providerInputSum: 150, requests: 1, resetCount: 2 });
  journal.record({ ...record, seq: RECORDS_MAX + 2, resetSeq: 3 });
  assert.deepEqual(journal.requestTotals, { providerInputSum: 300, requests: 2, resetCount: 3 });
});

test('clearing old task bodies keeps cross-task idempotence for writes', async () => {
  let calls = 0;
  let index = 0;
  const { driver } = fixture({
    stream: () => answer(index++ % 2 === 0 ? '<tf-write id="once" path="a.txt">same bytes</tf-write>' : 'done'),
    async executeTools({ calls: tools }) {
      calls++;
      return { results: tools.map(tool => ({ callId: tool.id, result: { content: 'ok', isError: false } })) };
    },
  });
  for (let task = 0; task < 3; task++) {
    driver.pushUserTask('task ' + task);
    assert.equal((await driver.runTurn()).kind, 'completed');
  }
  assert.equal(calls, 1);
  assert.equal(index, 6);
});

test('PTC reuses state only within a policy and releases the retired runtime once', async () => {
  const script = [
    '<tf-code id="old" state="cache" sandbox="read-only">return 1</tf-code>',
    '<tf-code id="same" state="cache" sandbox="read-only">return 2</tf-code>',
    '<tf-code id="once" state="cache" sandbox_permissions="workspace-write" justification="save the result">return 3</tf-code>',
    '<tf-code id="after" state="cache" sandbox="read-only">return 4</tf-code>',
    '<tf-code id="fresh" state="cache" sandbox="workspace-write">return 5</tf-code>',
  ];
  const releases: object[] = [];
  const owners: (object | undefined)[] = [];
  const modes: string[] = [];
  const approved: string[] = [];
  const { driver } = fixture(
    {
      stream: () => answer(script.shift() ?? 'done'),
      resolveSandboxPolicy: (mode = 'read-only') => ({ mode }),
      async approveEscalation(request, context) {
        approved.push(context.callId);
        return request.requestedMode;
      },
      async ptcRuntimeRelease(owner) {
        releases.push(owner);
      },
      async executeCode({ ptc }) {
        owners.push(ptc?.stateOwner);
        modes.push((ptc?.sandboxPolicy as { mode: string }).mode);
        return { ok: true, valueJson: 'true' };
      },
    },
    { enableCode: true },
  );
  driver.pushUserTask('test PTC state ownership');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(approved, ['once']);
  assert.deepEqual(modes, ['read-only', 'read-only', 'workspace-write', 'read-only', 'workspace-write']);
  assert.ok(owners[0] && owners[4]);
  assert.equal(owners[1], owners[0]);
  assert.equal(owners[2], undefined);
  assert.equal(owners[3], owners[0]);
  assert.notEqual(owners[4], owners[0]);
  assert.equal(releases.length, 1);
  assert.equal(releases[0], owners[0]);
  await driver.dispose();
  await driver.dispose();
  assert.equal(releases.length, 2);
  assert.equal(releases[1], owners[4]);
});

test('missing justification and mismatched or denied approvals never start a PTC runtime', async () => {
  const script = [
    '<tf-code id="empty" sandbox_permissions="workspace-write" justification=" ">return 1</tf-code>',
    '<tf-code id="mismatch" sandbox_permissions="workspace-write" justification="save">return 2</tf-code>',
    '<tf-code id="denied" sandbox_permissions="workspace-write" justification="save">return 3</tf-code>',
  ];
  let runs = 0;
  const approvals: string[] = [];
  const { driver } = fixture(
    {
      stream: () => answer(script.shift() ?? 'done'),
      resolveSandboxPolicy: () => ({ mode: 'read-only' }),
      async approveEscalation(_, { callId }) {
        approvals.push(callId);
        if (callId === 'denied') throw new Error('denied');
        return 'danger-full-access';
      },
      async executeCode() {
        runs++;
        return { ok: true };
      },
    },
    { enableCode: true },
  );
  driver.pushUserTask('test approvals');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.equal(runs, 0);
  assert.deepEqual(approvals, ['mismatch', 'denied']);
  for (const id of ['empty', 'mismatch', 'denied']) {
    assert.ok(
      driver.snapshot().records.some(r => r.kind === 'command' && r.id === id && r.status === 'failed'),
      id,
    );
  }
  await driver.dispose();
});

test('a late approval after cancellation cannot start code or allocate retained state', { timeout: 5000 }, async () => {
  const requested = Promise.withResolvers<AbortSignal>();
  const result = Promise.withResolvers<string>();
  let runs = 0;
  let releases = 0;
  const { driver } = fixture(
    {
      stream: () =>
        answer(
          '<tf-code id="cancel" state="new" sandbox_permissions="workspace-write" justification="save">return 1</tf-code>',
        ),
      resolveSandboxPolicy: () => ({ mode: 'read-only' }),
      async approveEscalation(_, context) {
        requested.resolve(context.signal);
        return result.promise;
      },
      async ptcRuntimeRelease() {
        releases++;
      },
      async executeCode() {
        runs++;
        return { ok: true };
      },
    },
    { enableCode: true },
  );
  driver.pushUserTask('cancel before approval');
  const pending = driver.runTurn();
  const signal = await requested.promise;
  driver.cancel('stop');
  result.resolve('workspace-write');
  assert.equal((await pending).kind, 'aborted');
  assert.equal(signal.aborted, true);
  await driver.dispose();
  assert.equal(runs, 0);
  assert.equal(releases, 0);
});

test('only an unambiguous single text result can omit its ID', async () => {
  const script = ['<tf-read id="one" path="a"/>', '<tf-read id="two" path="b"/>'];
  const repairs: string[] = [];
  const visible: string[] = [];
  const { driver } = fixture(
    {
      stream: options => {
        visible.push(JSON.stringify(options.messages));
        return answer(script.shift() ?? 'done');
      },
      async executeTools({ calls }) {
        const result = (content: string) => ({ result: { content, isError: false } });
        const results =
          calls[0]!.id === 'one' ? [result('legacy-value')] : [result('ambiguous-A'), result('ambiguous-B')];
        return { results } as unknown as Awaited<ReturnType<DriverPorts['executeTools']>>;
      },
    },
    {},
    { repairToolCall: (_, __, id) => repairs.push(id) },
  );
  driver.pushUserTask('compatibility');
  assert.equal((await driver.runTurn()).kind, 'completed');
  assert.deepEqual(repairs, ['two']);
  assert.match(visible[1]!, /legacy-value/);
  assert.doesNotMatch(visible[2]!, /ambiguous-[AB]/);
  assert.ok(
    driver.snapshot().records.some(r => r.kind === 'command' && r.id === 'two' && r.detail?.includes('missing-result')),
  );
});

test(
  'direct disposal cancels and drains a live tool before releasing driver resources',
  { timeout: 5000 },
  async () => {
    const started = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const order: string[] = [];
    const { driver } = fixture({
      stream: () => answer('<tf-read id="slow" path="data"/>'),
      async executeTools({ calls, signal }) {
        signal.addEventListener(
          'abort',
          () => {
            order.push('abort');
          },
          { once: true },
        );
        started.resolve();
        await drain.promise;
        order.push('settled');
        return { results: [{ callId: calls[0]!.id, result: { content: 'late', isError: false } }] };
      },
      onDispose() {
        order.push('disposed');
      },
    });
    driver.pushUserTask('start');
    const turn = driver.runTurn();
    await started.promise;
    await assert.rejects(driver.runTurn(), /already running/);
    const close = driver.dispose();
    assert.equal(driver.dispose(), close);
    await setImmediate();
    assert.deepEqual(order, ['abort']);
    drain.resolve();
    assert.equal((await turn).kind, 'aborted');
    await close;
    assert.deepEqual(order, ['abort', 'settled', 'disposed']);
    await assert.rejects(driver.runTurn(), /disposed/);
    assert.throws(() => driver.pushUserTask('new task'), /disposed/);
    assert.throws(() => driver.setAgent({}), /disposed/);
  },
);
