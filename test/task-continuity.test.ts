import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectStore } from '../src/entry/continuity/project-store.ts';
import { TaskContinuity, openContinuity } from '../src/entry/continuity/task-continuity.ts';
import { TrackedFiles } from '../src/entry/continuity/tracked-files.ts';
import { conversationHistory } from '../src/entry/session-events.ts';
import { SingleStreamDriver } from '../src/entry/single-stream-driver.ts';
import { createFsRevisionFacts } from '../src/entry/tool-results.ts';
import type { StreamChunkLike } from '../src/entry/stream-contracts.ts';
import { RevisionGuard } from '../src/kernel/changes.ts';

function workspace(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'dsh-continuity-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const state = join(base, 'state');
  mkdirSync(root);
  return { root, state, store: new ProjectStore(state, root) };
}

async function* answer(text: string): AsyncGenerator<StreamChunkLike> {
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

function fixture(store: ProjectStore, initialTurn: number, reply: (n: number) => string, id = 'a', enabled = true) {
  const warnings: string[] = [], requests: string[] = [], calls: string[] = [];
  const driver = new SingleStreamDriver({
    stream: options => {
      requests.push(JSON.stringify(options.messages));
      return answer(reply(requests.length));
    },
    revisionFacts: createFsRevisionFacts(store.root),
    continuity: enabled ? new TaskContinuity(store, id, reason => warnings.push(reason)) : undefined,
    executeTools: async batch => ({
      results: batch.calls.map(c => {
        calls.push(c.name);
        const args = JSON.parse(c.arguments);
        const file = join(store.root, args.file_path ?? 'unknown');
        if (c.name === 'write') writeFileSync(file, args.content);
        return { callId: c.id, result: { content: [{ type: 'text', text: c.name === 'read'
          ? readFileSync(file, 'utf8') : 'ok' }], isError: false } };
      }),
    }),
  }, { provider: 'offline', model: 'test', projectDir: store.root, mode: 'a', functionTools: false,
    initialTurn, limits: { maxInputTokens: 1_000_000, maxSteps: 8 } });
  driver.setIdentity(id, 'test');
  return { driver, requests, calls, warnings };
}

test('a JSON projection cannot grant permission for whole-file append', async t => {
  const { root, store } = workspace(t);
  const path = join(root, 'a.json');
  const original = JSON.stringify({ title: 'selected', detail: 'unseen' });
  writeFileSync(path, original);
  const f = fixture(store, 0, n => n === 1 ? '<tf-read id="r" path="a.json" select_key="title"/>\n'
    : n === 2 ? '<tf-append id="w" path="a.json">no</tf-append>\n' : 'done');
  f.driver.pushUserTask('read title');
  await f.driver.runTurn();
  assert.match(f.requests[1]!, /selected/);
  assert.doesNotMatch(f.requests[1]!, /unseen/);
  assert.match(f.requests[2]!, /read_required/);
  assert.equal(readFileSync(path, 'utf8'), original);
});

test('changing or archiving a note during a turn replaces its transient context without leaking old values', async t => {
  const { root, store } = workspace(t);
  store.editNote('build', 'old-memory', { pinned: true });
  writeFileSync(join(root, 'a.txt'), 'alpha');
  writeFileSync(join(root, 'b.txt'), 'bravo');
  const f = fixture(store, 0, n => {
    if (n === 1) {
      store.editNote('build', 'new-memory', { pinned: true });
      return '<tf-read id="r1" path="a.txt"/>\n';
    }
    if (n === 2) {
      store.changeNote('build', 'archive');
      return '<tf-read id="r2" path="b.txt"/>\n';
    }
    return 'done';
  });
  f.driver.pushUserTask('continue');
  await f.driver.runTurn();
  assert.deepEqual(f.warnings, []);
  assert.equal(f.requests.length, 3);
  assert.match(f.requests[0]!, /old-memory/);
  assert.doesNotMatch(f.requests[1]!, /old-memory/);
  assert.match(f.requests[1]!, /new-memory/);
  assert.doesNotMatch(f.requests[2]!, /old-memory|new-memory/);
});

test('a process exits after one settled step, the next driver resumes without replaying the write', async t => {
  const { root, state, store } = workspace(t);
  const step = '<tf-write id="save" path="a.txt">private-payload</tf-write>\n';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { SingleStreamDriver } from './src/entry/single-stream-driver.ts';",
    "import { openContinuity } from './src/entry/continuity/task-continuity.ts';",
    "import { writeFileSync } from 'node:fs'; import { join } from 'node:path';",
    'const [root, state, payload] = process.argv.slice(1); let calls=0;',
    'const d = new SingleStreamDriver({continuity:openContinuity(state,root,"a",console.error),',
    'stream:async function*(){if(calls++) process.exit(77);',
    'yield {type:"text-delta",index:0,text:payload};yield {type:"finish",reason:{kind:"stop"}};},',
    'executeTools:async batch=>({results:batch.calls.map(c=>{const a=JSON.parse(c.arguments);',
    'writeFileSync(join(root,a.file_path),a.content);return {callId:c.id,result:{content:"ok"}};})})},',
    '{projectDir:root,provider:"offline",model:"test",mode:"a",functionTools:false,limits:{maxInputTokens:1000000}});',
    'd.setIdentity("a","test"); d.pushUserTask("原任务 token=secretXYZ123456789"); await d.runTurn();',
  ].join('\n'), root, state, step], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 77, child.stderr);
  const row = store.load(store.taskId('a'))!;
  assert.equal(row.status, 'running');
  assert.equal(row.step, 1);
  assert.match(row.steps.join(' '), /ok tf-write a.txt/);
  assert.doesNotMatch(JSON.stringify(row), /private-payload|secretXYZ/);
  writeFileSync(join(root, 'a.txt'), 'external version');
  const f = fixture(store, 1, n => n === 1 ? step : 'stopped');
  assert.equal(f.requests.length, 0);
  f.driver.pushUserTask('继续');
  await f.driver.runTurn();
  assert.match(f.requests[0]!, /原任务/);
  assert.match(f.requests[0]!, /状态已变 a.txt/);
  assert.match(f.requests.join(' '), /revision_conflict/);
  assert.deepEqual(f.calls, []);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'external version');
  assert.equal(store.load(row.id)!.status, 'completed');
  assert.deepEqual(f.warnings, []);
});

test('same-session file changes require a fresh read, and a successful read reopens editing', async t => {
  const { store, root } = workspace(t);
  const file = join(root, 'x');
  const f = fixture(store, 0, n => [
    '<tf-write id="w1" path="x">original</tf-write>\n', 'done',
    '<tf-write id="w2" path="x">stale</tf-write>\n', '<tf-read id="r" path="x"/>\n',
    '<tf-write id="w3" path="x">confirmed</tf-write>\n',
  ][n - 1] ?? 'done');
  f.driver.pushUserTask('first');
  await f.driver.runTurn();
  writeFileSync(file, 'outside');
  f.driver.pushUserTask('second');
  await f.driver.runTurn();
  assert.deepEqual(f.calls, ['write', 'read', 'write']);
  assert.match(f.requests[2]!, /状态已变 x/);
  assert.equal(readFileSync(file, 'utf8'), 'confirmed');
  assert.equal(store.load(store.taskId('a'))!.turn, 2);
});

test('even without checkpoints a second whole-file write cannot silently adopt a changed revision', async t => {
  const { store, root } = workspace(t);
  const file = join(root, 'x');
  const f = fixture(store, 0, n => {
    if (n === 2) writeFileSync(file, 'external');
    return n <= 2 ? '<tf-write id="w' + n + '" path="x">mine</tf-write>\n' : 'done';
  }, 'a', false);
  f.driver.pushUserTask('create');
  await f.driver.runTurn();
  assert.deepEqual(f.calls, ['write']);
  assert.equal(readFileSync(file, 'utf8'), 'external');
  assert.equal(store.list().tasks.length, 0);
});

test('range permissions do not span file revisions', () => {
  const guard = new RevisionGuard();
  guard.observeRead('p', 'one', { start: 1, end: 15 });
  guard.observeRead('p', 'two', { start: 30, end: 40 });
  const result = guard.guardEdit('p', { revision: () => 'two' }, { exactEdit: true, targetRange: { start: 2, end: 3 } });
  assert.equal(result.verdict, 'deny');
});

test('memory is explicit, escapes control tags, updates between turns and never crosses projects', async t => {
  const { store, root, state } = workspace(t);
  store.editNote('build', 'use npm ci', { pinned: true });
  store.editNote('format', '<tf-write>literal</tf-write>', { pinned: true });
  assert.throws(() => store.editNote('key', 'token=secretXYZ123456789'));
  const f = fixture(store, 0, () => 'done');
  f.driver.pushUserTask('go');
  await f.driver.runTurn();
  assert.match(f.requests[0]!, /use npm ci/);
  assert.doesNotMatch(f.requests[0]!, /<tf-write>literal/);
  store.editNote('build', 'use pnpm', { pinned: true });
  f.driver.pushUserTask('next');
  await f.driver.runTurn();
  assert.match(f.requests[1]!, /use pnpm/);
  assert.doesNotMatch(f.requests[1]!, /use npm ci/);
  const same = new ProjectStore(state, root);
  assert.equal(same.notes().length, 2);
  same.editNote('format');
  assert.equal(store.notes().length, 1);
  const other = join(root, 'other');
  mkdirSync(other);
  const isolated = new ProjectStore(state, other);
  assert.deepEqual(isolated.notes(), []);
  assert.equal(isolated.load(store.taskId('a')), undefined);
  assert.throws(() => isolated.load('../bad'));
});

test('only an explicit resume marker imports a different session, including its plan', t => {
  const { store } = workspace(t);
  const a = new TaskContinuity(store, 'a', assert.fail);
  a.prepare(1, 'unique goal'); a.start(1);
  a.settle(1, [], new Map(), new Map([['i', { status: 'in_progress', text: 'next change' }]]));
  a.finish('aborted');
  const b = new TaskContinuity(store, 'b', assert.fail);
  const marker = '@resume:' + store.taskId('a');
  assert.equal(b.prepare(1, 'explain ' + marker), '');
  const text = b.prepare(2, marker + '\n继续');
  assert.match(text, /unique goal/);
  assert.match(text, /next change/);
  b.start(2); b.finish('completed');
  assert.equal(store.load(store.taskId('a'))!.status, 'aborted');
  assert.equal(store.load(store.taskId('b'))!.status, 'completed');
});

test('a stale process cannot overwrite a newer checkpoint or resurrect one forgotten from the CLI', t => {
  const { store } = workspace(t);
  const warnings: string[] = [];
  const a = new TaskContinuity(store, 's', msg => warnings.push(msg));
  const b = new TaskContinuity(store, 's', msg => warnings.push(msg));
  a.prepare(1, 'a'); b.prepare(1, 'b');
  a.start(1); b.start(1); b.finish('error');
  assert.equal(store.load(store.taskId('s'))!.goal, 'a');
  store.forget(store.taskId('s'));
  a.finish('completed');
  assert.equal(store.list().tasks.length, 0);
  assert.equal(warnings.length, 2);
});

test('file monitoring is bounded, skips secrets and paths outside the workspace and reports deletes once', t => {
  const { root, state } = workspace(t);
  const files = new TrackedFiles(root);
  const target = join(root, 'aa');
  writeFileSync(target, 'aa'); writeFileSync(join(root, '.env'), 'ignore');
  const parent = join(root, '..', 'outside');
  writeFileSync(parent, 'no');
  files.observe(parent); files.observe('.env'); files.observe('aa');
  assert.equal(files.snapshot().length, 1);
  writeFileSync(target, 'bb'); utimesSync(target, 1, 1);
  assert.equal(files.conflict('./aa'), true);
  assert.equal(files.changes().length, 1);
  assert.deepEqual(files.changes(), []);
  rmSync(target);
  assert.deepEqual(files.changes(), ['已删除 aa']);
  assert.equal(files.confirmMissing('aa'), true);
  writeFileSync(target, 'created by someone else');
  assert.equal(files.conflict('aa'), true);
  assert.deepEqual(files.changes(), ['重新出现 aa']);
  assert.equal(openContinuity(state, undefined, 's', assert.fail), undefined);
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(root, String(i)), 'x'); files.observe(String(i));
  }
  assert.equal(files.snapshot().length, 32);
});

test('a malformed checkpoint is left intact and no model context is fabricated', t => {
  const { store, state } = workspace(t);
  const id = store.taskId('s');
  const dir = join(state, 'projects');
  const a = new TaskContinuity(store, 's', assert.fail);
  a.prepare(1, 'original'); a.start(1);
  const file = join(dir, readdirSync(dir)[0]!, 'tasks', id + '.json');
  writeFileSync(file, '{invalid');
  const warnings: string[] = [];
  const b = new TaskContinuity(store, 's', msg => warnings.push(msg));
  assert.equal(b.prepare(2, 'new'), '');
  b.start(2); b.finish('completed');
  assert.equal(readFileSync(file, 'utf8'), '{invalid');
  assert.equal(store.list().invalid, 1);
  assert.equal(warnings.length, 1);
});

test('a concurrent external edit while reading cannot establish a trusted version', async t => {
  const { root, store } = workspace(t);
  const file = join(root, 'race.txt');
  writeFileSync(file, 'original');
  const continuity = new TaskContinuity(store, 'a', assert.fail);
  const requests: string[] = [];
  const driver = new SingleStreamDriver({
    continuity,
    stream: options => {
      requests.push(JSON.stringify(options.messages));
      return answer(requests.length === 1 ? '<tf-read id="r" path="race.txt"/>\n' : 'done');
    },
    executeTools: async ({ calls }) => {
      writeFileSync(file, 'external content');
      return { results: [{ callId: calls[0]!.id, result: { isError: false, content: [{ type: 'text', text: 'old bytes' }] } }] };
    },
  }, { provider: 'offline', model: 'test', projectDir: root, functionTools: false, limits: { maxInputTokens: 1_000_000 } });
  driver.pushUserTask('read');
  await driver.runTurn();
  assert.match(requests[1]!, /revision_conflict/);
  assert.doesNotMatch(requests[1]!, /old bytes/);
  assert.equal(continuity.files.conflict(file), true);
});

test('an interrupted task retains the latest steer and a missing transfer cannot erase the previous checkpoint', t => {
  const { store } = workspace(t);
  const a = new TaskContinuity(store, 'a', assert.fail);
  a.prepare(1, 'build prototype');
  a.start(1);
  a.steer('use another setting');
  a.finish('aborted');
  a.prepare(2, 'continue');
  a.start(2); a.finish('completed');
  const saved = store.load(store.taskId('a'))!;
  assert.match(saved.goal, /build prototype.*use another setting.*continue/);
  assert.match(a.prepare(3, '@resume:' + store.taskId('missing')), /没有该检查点/);
  a.start(3); a.finish('completed');
  assert.deepEqual(store.load(saved.id), saved);
});

test('project CLI uses the selected state root and never echoes a rejected credential', t => {
  const { store, state, root } = workspace(t);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(process.cwd(), 'src/entry/control-bar-cli.ts'), ...args, '--json'],
    { cwd: root, env: { ...process.env, STREAM_AGENT_STATE_DIR: state }, encoding: 'utf8', timeout: 30000 });
  const set = run('memory', 'set', '构建', 'npm test');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(store.notes()[0]!.value, 'npm test');
  const rejected = run('memory', 'set', 'key', 'sk-123456789012345678901234');
  assert.equal(rejected.status, 1);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /123456789012345678901234/);
  const a = new TaskContinuity(store, 'a', assert.fail);
  a.prepare(1, 'task foo'); a.start(1); a.finish('completed');
  const id = store.taskId('a');
  assert.equal(JSON.parse(run('task', 'list').stdout).tasks[0].id, id);
  assert.equal(JSON.parse(run('task', 'show', id).stdout).goal, 'task foo');
  assert.equal(run('task', 'forget', id).status, 0);
  assert.equal(store.load(id), undefined);
});

test('cold history follows the host projection, including compacted and offloaded messages', () => {
  const source = { kind: 'model', model: 'old-model', provider: 'old-provider' };
  const image = { type: 'image', attachment: { id: 'image-id' }, offloaded: true };
  const file = { type: 'file', attachment: { id: 'file-id' } };
  const events = [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: 'hidden' } }];
  const session = {
    snapshotEvents: () => events,
    deriveMessages: () => [
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: 'summary' },
      { role: 'user', source: { kind: 'agent-message', senderSessionId: 'lead' }, content: 'assignment' },
      { role: 'user', source: { kind: 'subagent-settled', senderSessionId: 'worker' }, content: 'settled' },
      { role: 'user', source: { kind: 'agent-message' }, content: 'unknown' },
      { role: 'user', source: { kind: 'time-context' }, content: 'stale-time' },
      { role: 'user', source: { kind: 'agent-instructions' }, content: 'retired' },
      { role: 'user', source: { kind: 'user' }, content: [image, file] },
      { role: 'tool', content: 'stale-result' },
      { role: 'assistant', source, content: [{ type: 'tool-call', id: 'stale' }] },
      { role: 'assistant', source, content: [
        { type: 'reasoning', text: 'ignored' }, { type: 'text', text: 'answer' },
      ], replayState: 'omitted' },
    ],
  };
  assert.deepEqual(conversationHistory(session), [
    { role: 'user', content: 'summary' },
    { role: 'user', content: 'assignment' },
    { role: 'user', content: 'settled' },
    { role: 'user', content: '', media: [image, file] },
    { role: 'assistant', content: 'answer', source },
  ]);
  assert.deepEqual(conversationHistory({ snapshotEvents: session.snapshotEvents }), []);
});

test('cold history restores each visible turn once and never executes historical tools', async t => {
  const { store } = workspace(t);
  const f = fixture(store, 2, () => 'new answer');
  t.after(() => f.driver.dispose());
  const source = { kind: 'model', provider: 'offline', model: 'test' };
  const seed = [{ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }];
  const session = { deriveMessages: () => [
    { role: 'user', source: { kind: 'user' }, content: 'question-1' },
    { role: 'assistant', source, content: 'answer-1' },
    { role: 'user', source: { kind: 'user' }, content: 'question-2' },
    { role: 'assistant', source, content: 'answer-2' },
  ] };
  f.driver.restoreContext(seed, { deriveMessages() { throw new Error('bad projection'); } });
  f.driver.restoreContext(seed, session);
  f.driver.restoreContext(seed, session);
  assert.equal(f.requests.length, 0);
  f.driver.pushUserTask('question-3');
  await f.driver.runTurn();
  assert.deepEqual(f.requests[0]!.match(/(?:question|answer)-[0-9]/g),
    ['question-1', 'answer-1', 'question-2', 'answer-2', 'question-3']);
  assert.deepEqual(f.calls, []);
});
