import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { archiveCompactionBlocks, SessionArchiveReader } from '../src/entry/compaction-runtime.ts';
import { selectBackground } from '../src/entry/context/on-demand.ts';
import { ProjectStore } from '../src/entry/continuity/project-store.ts';
import { MemoryRecall } from '../src/entry/continuity/memory-recall.ts';
import { WorkspaceFiles } from '../src/entry/workspace-files.ts';
import { buildHistoryIndex, HistoryWindow, searchHistory, type HistoryDoc } from '../src/kernel/history-index.ts';

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'dsh-context-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  mkdirSync(root);
  const state = join(temp, 'state');
  const projects = join(state, 'projects');
  return { temp, root, store: new ProjectStore(state, root),
    file: () => join(projects, readdirSync(projects)[0]!, 'memory.json') };
}

test('incremental history matches a rebuild under replacement, reordering and eviction', () => {
  const window = new HistoryWindow();
  function compare(docs: HistoryDoc[]) {
    const index = window.sync(docs), rebuilt = buildHistoryIndex(docs);
    assert.deepEqual(index.df, rebuilt.df);
    for (const opts of [{ chronological: true }, { exact: true }, {}]) {
      assert.deepEqual(searchHistory(index, ['build', '编译错误', 'src'], opts),
        searchHistory(rebuilt, ['build', '编译错误', 'src'], opts));
    }
    return index;
  }
  const a = { handle: 'a', text: 'build', turn: 1 };
  const b = { handle: 'b', text: '编译错误 build', turn: 3 };
  const map = compare([a, b]).tf[0];
  assert.throws(() => window.sync([a, a]), /duplicate/);
  assert.equal(compare([b, a]).tf[1], map);
  assert.equal(window.indexedDocuments, 2);
  a.text = 'src';
  compare([b, a]);
  compare([{ ...a, turn: 4 }]);
  assert.equal(window.indexedDocuments, 3);
  compare([]);
});

test('512-entry sliding history only tokenizes the incoming rows', () => {
  const index = new HistoryWindow();
  const docs = Array.from({ length: 576 }, (_, i) => ({ handle: String(i), text: 'build log ' + i }));
  for (let i = 0; i <= 64; i++) index.sync(docs.slice(i, i + 512));
  assert.equal(index.indexedDocuments, 576);
  assert.equal(index.sync(docs.slice(64)).df.get('build'), 512);
});

test('only new archives decode, rotated and corrupted data cannot stay in current search', t => {
  const { root } = fixture(t);
  const reader = new SessionArchiveReader();
  function add(sessionId: string, turn: number, content: string) {
    const row = archiveCompactionBlocks({ projectDir: root, dir: 'archive', sessionId, turn,
      entries: [{ role: 'user', content }], summaryHash: 'a'.repeat(64), resumable: true });
    assert.ok(row.ok);
    return row;
  }
  const current = () => reader.read(root, 'archive', 'session').map(x => x.text);
  const first = add('session', 1, 'one');
  add('other', 3, 'unrelated');
  assert.deepEqual(current(), ['one']);
  assert.deepEqual(current(), ['one']);
  assert.equal(reader.decodedFiles, 1);
  const second = add('session', 2, 'two');
  assert.deepEqual(current(), ['one', 'two']);
  assert.equal(reader.decodedFiles, 2);
  const path = join(root, second.path);
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original.replace('two', 'bad'));
  utimesSync(path, 123, 123);
  assert.deepEqual(current(), ['one']);
  writeFileSync(path, original);
  rmSync(join(root, first.checkpointPath));
  assert.deepEqual(current(), ['two']);
  rmSync(path);
  assert.deepEqual(current(), []);
});

test('an archive crossing the 512-row boundary decodes once and expands after rotation', t => {
  const { root } = fixture(t);
  const reader = new SessionArchiveReader();
  function add(turn: number) {
    const row = archiveCompactionBlocks({ projectDir: root, dir: 'archive', sessionId: 's', turn,
      entries: Array.from({ length: 300 }, (_, i) => ({ role: 'user', content: turn + '/' + i })),
      summaryHash: 'b'.repeat(64), pageSize: 300, resumable: true });
    assert.ok(row.ok);
    return row;
  }
  add(1);
  const second = add(2);
  const current = () => reader.read(root, 'archive', 's');
  assert.equal(current().length, 512);
  assert.equal(current()[0]!.text, '1/88');
  assert.equal(reader.decodedFiles, 2);
  rmSync(join(root, second.checkpointPath));
  assert.equal(current().length, 300);
  assert.equal(current()[0]!.text, '1/0');
  assert.equal(reader.decodedFiles, 3);
});

test('legacy memory stays pinned on migration, fresh notes need relevance or an explicit key', t => {
  const { store, file } = fixture(t);
  store.editNote('old', 'legacy');
  const row = JSON.parse(readFileSync(file(), 'utf8'));
  writeFileSync(file(), JSON.stringify({ ...row, schema: 1, notes: [{ key: 'old', value: 'legacy' }] }));
  const recall = new MemoryRecall(store);
  const keys = (q: string) => recall.select(q).map(n => n.key);
  assert.deepEqual(keys('继续'), ['old']);
  assert.equal(JSON.parse(readFileSync(file(), 'utf8')).schema, 1);
  store.editNote('db', '数据库迁移');
  store.editNote('build', 'run tsc');
  assert.equal(JSON.parse(readFileSync(file(), 'utf8')).schema, 2);
  assert.deepEqual(keys('继续这个项目'), ['old']);
  assert.deepEqual(keys('请完成迁移'), ['old', 'db']);
  assert.deepEqual(keys('the build'), ['old', 'build']);
  assert.deepEqual(keys('继续 @memory:db'), ['db', 'old']);
  store.changeNote('old', 'unpin');
  assert.deepEqual(keys('继续'), []);
  store.changeNote('db', 'pin');
  assert.deepEqual(keys('继续'), ['db']);
  store.changeNote('db', 'archive');
  assert.deepEqual(keys('@memory:db'), []);
  store.changeNote('db', 'restore');
  assert.deepEqual(keys('继续'), ['db']);
  store.editNote('db');
  assert.deepEqual(keys('继续'), []);
});

test('TTL invalidates a cached selection at the boundary, malformed files never fall back to stale notes', t => {
  const { store, file } = fixture(t);
  assert.throws(() => store.editNote('a', 'text', { ttlMs: 0 }));
  const [note] = store.editNote('a', 'text', { pinned: true, ttlMs: 60000 });
  const recall = new MemoryRecall(store);
  assert.equal(recall.select('@memory:a', note!.expiresAt! - 1).length, 1);
  assert.equal(recall.select('@memory:a', note!.expiresAt!).length, 0);
  const row = JSON.parse(readFileSync(file(), 'utf8'));
  row.notes[0].updated = 1;
  row.notes[0].expiresAt = 2;
  writeFileSync(file(), JSON.stringify(row));
  assert.deepEqual(store.pruneNotes(), []);
  store.editNote('b', 'safe', { pinned: true });
  assert.equal(recall.select('go').length, 1);
  const path = file();
  writeFileSync(path, '{bad');
  assert.throws(() => recall.select('go'));
  assert.throws(() => store.editNote('c', 'more'));
  assert.equal(readFileSync(path, 'utf8'), '{bad');
  rmSync(path);
  assert.deepEqual(recall.select('go'), []);
});

test('optional context yields to the budget and selects complete variants only', () => {
  let searches = 0;
  const history = { focusedHistory() { searches++; return 'history'; } };
  const large = '长'.repeat(8000);
  const context = {
    background: () => ({ changes: large, compactChanges: 'one file', recovery: large, compactRecovery: 'resume' }),
    memoryOptions: () => [large, 'one note'],
  };
  assert.deepEqual(selectBackground(0, context, history, 3, 1).messages, []);
  assert.equal(searches, 0);
  const first = selectBackground(1200, context, history, 3, 1);
  assert.deepEqual(first.messages.map(m => m.content), ['one file', 'resume', 'history', 'one note']);
  for (let budget = 1; budget < 1200; budget += 31) {
    const next = selectBackground(budget, context, history, 3, 2);
    assert.ok(next.reservedTokens <= budget);
    assert.ok(!next.sources.includes('history'));
  }
  assert.equal(searches, 1);
});

test('local operations honor read-only and narrower writable roots including normalized paths and links', t => {
  const { temp, root } = fixture(t);
  const files = new WorkspaceFiles(root, false, () => ({ mode: 'read-only' }));
  writeFileSync(join(root, 'a'), 'first');
  assert.equal(files.localAppend({ id: 'a', seq: 1, name: 'tf-append', attrs: { path: 'a' }, body: 'second', depends_on: [] }).ok, false);
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'first');
  const writable = join(root, 'sub');
  mkdirSync(writable);
  const scoped = new WorkspaceFiles(root, false, () => ({ mode: 'workspace-write', workspaceRoot: writable }));
  assert.throws(() => scoped.localPath('sub/..', true), /workspace-boundary/);
  assert.throws(() => scoped.localPath('sub/../a', true), /workspace-boundary/);
  assert.throws(() => scoped.localPath('../outside'), /workspace-boundary/);
  assert.ok(scoped.localPath('sub/b', true));
  mkdirSync(join(temp, 'outside'));
  symlinkSync(join(temp, 'outside'), join(writable, 'link'), 'junction');
  assert.throws(() => scoped.localPath('sub/link/x', true), /workspace-boundary/);
});

test('JSON character continuation keeps the selected field and never splits an emoji', t => {
  const { root } = fixture(t);
  writeFileSync(join(root, 'a.json'), JSON.stringify({ title: '😀abc', other: 'unrelated' }));
  const files = new WorkspaceFiles(root, false);
  const read = (offset: string) => files.localRead({ name: 'tf-read', id: 'a', seq: 1, depends_on: [],
    attrs: { path: 'a.json', select_key: 'title', offset_chars: offset, limit_chars: '1' } }).content;
  assert.match(read('0'), /offset_chars="2".*select_key="title"[\s\S]*\n😀$/);
  assert.match(read('2'), /\na$/);
});
