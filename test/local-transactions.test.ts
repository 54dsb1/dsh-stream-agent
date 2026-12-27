import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { createJsonlPersistence, JsonFileKvUnit, ledgerFileOf, safeFileName } from '../src/entry/json-persistence.ts';
import { readLog } from '../src/entry/storage/local-log.ts';
import {
  acknowledgePendingIntents,
  acknowledgeSessionIntents,
  appendIntentRecord,
  intentFileOf,
  loadIntentRecords,
  pendingIntents,
  reconcilePendingIntents,
} from '../src/entry/intent-log.ts';
import { readPersistedControl, updatePersistedControl } from '../src/entry/control-state.ts';
import applyState from '../src/entry/state-handle.ts';

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function shared(dir: string): JsonFileKvUnit {
  return new JsonFileKvUnit(dir, 'shared', () => {});
}

async function compete(dir: string, job: string, count = 1, iterations = 1) {
  const workers = Array.from({ length: count }, (_, n) => {
    const child = fork(
      new URL('./helpers/local-writer.ts', import.meta.url),
      [dir, job, String(n), String(iterations)],
      {
        execArgv: [],
        silent: true,
        timeout: process.env.STREAM_AGENT_TX_STRESS === '1' ? 180_000 : 45_000,
        killSignal: 'SIGKILL',
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
    });
    child.stderr!.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
    });
    const ended = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>(
      resolve => {
        child.once('error', error => {
          stderr += error.message;
        });
        child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
      },
    );
    const ready = new Promise<void>((resolve, reject) => {
      child.once('message', data => (data === 'ready' ? resolve() : reject(new Error('unexpected child message'))));
      void ended.then(result => reject(new Error('writer quit before barrier: ' + result.stderr)));
    });
    return { child, ready, ended };
  });
  try {
    await Promise.all(workers.map(w => w.ready));
    for (const w of workers) w.child.send('start');
    const results = await Promise.all(workers.map(w => w.ended));
    for (const r of results) {
      if (job.endsWith('-kill')) {
        assert.notEqual(r.code, 0, r.stderr);
        assert.ok(existsSync(join(dir, 'reached-' + job)), r.stderr);
      } else {
        assert.equal(r.code, 0, `${job} (${r.signal}): ${r.stderr}`);
      }
    }
    return results.map(r => r.stdout);
  } finally {
    for (const w of workers) if (w.child.exitCode === null && !w.child.signalCode) w.child.kill('SIGKILL');
    await Promise.all(workers.map(w => w.ended));
  }
}

it('独立进程争用相同键、不同表、会话头、事件批次和意图日志，均不丢更新', async t => {
  const dir = workspace(t);
  const unit = shared(dir);
  const stress = process.env.STREAM_AGENT_TX_STRESS === '1';
  const count = stress ? 8 : 4;
  const iterations = stress ? 40 : 12;
  t.diagnostic(`writers=${count} iterations=${iterations} liveReads=${stress}`);
  const total = count * iterations;
  const winners = (await compete(dir, 'race', count, iterations)).map(s => JSON.parse(s)).filter(r => r.created);
  assert.equal(winners.length, 1);
  const { tables } = await unit.loadAll();
  assert.equal(tables.counts!.n, total);
  assert.equal(tables.proof!.double, total * 2);
  assert.deepEqual(Object.values(tables['per-process']!), Array(count).fill(iterations - 1));
  assert.deepEqual(new Set(Object.values(tables.owners!)), new Set(Array.from({ length: total }, (_, i) => i + 1)));
  const handle = await createJsonlPersistence(dir, 'shared', () => {}).open('shared', 'r');
  assert.deepEqual(handle.header, { id: winners[0].id });
  const events = (await handle.read(0)).events as { key: string; part: number }[];
  assert.equal(events.length, total * 2);
  assert.equal(new Set(events.map(e => e.key)).size, total);
  for (let i = 0; i < events.length; i += 2) {
    assert.equal(events[i]!.part, 1);
    assert.deepEqual(events[i + 1], { key: events[i]!.key, part: 2 });
  }
  const { records, badLines } = loadIntentRecords(join(dir, 'intents.jsonl'));
  assert.equal(badLines, 0);
  assert.equal(records.length, total * 2);
  assert.deepEqual(pendingIntents(records), []);
  for (const [i, record] of records.entries()) {
    assert.equal(record.seq, i + 1);
    if (record.type === 'receipt') {
      const intent = records[record.intentSeq - 1]!;
      assert.ok(intent.type === 'intent' && intent.cmdId === record.detail);
    }
  }
  assert.deepEqual(
    readdirSync(dir).filter(s => /\.dsh-(tmp|undo)$/.test(s)),
    [],
  );
});

it('Windows 共享冲突只重试替换，不重放修改函数，持久失败保留旧快照', async t => {
  const dir = workspace(t);
  const unit = shared(dir);
  await unit.putRecord('counts', 'n', 41);
  const [out] = await compete(dir, 'replace-busy');
  const { calls, successfulAttempts, failedAttempts } = JSON.parse(out!);
  const windows = process.platform === 'win32';
  assert.equal(calls, windows ? 2 : 1);
  assert.equal(successfulAttempts, windows ? 4 : 0);
  assert.ok(failedAttempts >= 1 && failedAttempts <= 10);
  assert.equal((await unit.loadAll()).tables.counts!.n, windows ? 42 : 41);
  assert.ok(!existsSync(unit.file + '.dsh-tmp'));
});

it('快照 fsync 后、rename 前强杀写进程，旧快照保持可读且操作系统释放锁', async t => {
  const dir = workspace(t);
  const unit = shared(dir);
  await unit.putRecord('counts', 'n', 41);
  await compete(dir, 'snapshot-kill');
  assert.equal((await unit.loadAll()).tables.counts!.n, 41);
  assert.ok(existsSync(unit.file + '.dsh-tmp'));
  unit.transaction(tx => tx.put('counts', 'n', Number(tx.get('counts', 'n')) + 1));
  assert.equal((await shared(dir).loadAll()).tables.counts!.n, 42);
  assert.equal(existsSync(unit.file + '.dsh-tmp'), false);
});

it('整批字节落盘后、提交前强杀，已打开的读取者撤销未提交事件并能继续追加', async t => {
  const dir = workspace(t);
  const sessions = createJsonlPersistence(dir, 'shared', () => {});
  const reader = await sessions.create({ id: 's' });
  await reader.append([{ before: '中文' }]);
  const file = join(dir, 'shared.jsonl');
  const before = readFileSync(file);
  await compete(dir, 'append-kill');
  assert.ok(existsSync(file + '.dsh-undo'));
  assert.ok(readFileSync(file).length > before.length);
  assert.deepEqual((await reader.read(0)).events, [{ before: '中文' }]);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(existsSync(file + '.dsh-undo'), false);
  await (await sessions.open('shared', 'rw')).append([{ after: 3 }]);
  assert.deepEqual((await reader.read(1)).events, [{ after: 3 }]);
});

it('事务异常、非法值、嵌套和异步回调均整笔回滚，特殊键按数据处理', async t => {
  const unit = shared(workspace(t));
  const result = unit.transaction(tx => {
    tx.put('__proto__', 'constructor', 12);
    tx.put('values', '__proto__', 2);
    tx.put('temp', 'k', 'v');
    tx.delete('temp', 'k');
    assert.equal(tx.get('values', 'toString'), undefined);
    return tx.get('__proto__', 'constructor');
  });
  assert.equal(result, 12);
  const before = readFileSync(unit.file);
  assert.throws(
    () =>
      unit.transaction(tx => {
        tx.replaceTable('values', { x: 1 });
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.throws(() => unit.transaction(tx => tx.put('values', 'bad', NaN)), /invalid JSON/);
  assert.throws(() => unit.transaction(() => unit.transaction(() => {})), /nested/);
  assert.throws(
    () =>
      unit.transaction(async tx => {
        tx.put('values', 'late', 0);
        throw new Error('late rejection');
      }),
    /synchronous/,
  );
  assert.deepEqual(readFileSync(unit.file), before);
  assert.deepEqual((await unit.loadAll()).tables.values, { ['__proto__']: 2 });
  assert.equal(Object.keys((await unit.loadAll()).tables.temp!).length, 0);
});

it('已有日志被外部替换或恢复标记损坏时拒绝截断，保留原始数据', t => {
  const file = join(workspace(t), 'shared.jsonl');
  writeFileSync(file, 'original\n');
  writeFileSync(file + '.dsh-undo', JSON.stringify({ fileId: 'stale', before: 0, after: 100 }));
  assert.throws(() => readLog(file), /cannot safely roll back/);
  assert.equal(readFileSync(file, 'utf8'), 'original\n');
  assert.ok(existsSync(file + '.dsh-undo'));
});

it('两个进程同时保存整份目录时仅一个代次提交，冲突进程退出也不会覆盖成功者', async t => {
  const dir = workspace(t);
  assert.deepEqual((await compete(dir, 'catalog', 2)).sort(), ['committed', 'conflict']);
  const kv = new JsonFileKvUnit(join(dir, 'storage'), 'tf_agent_state', () => {});
  const { tables } = await kv.loadAll();
  const entry = tables.handles!['1'] as { hash: string; contentB64: string; gen: string };
  assert.deepEqual(tables.handles!.__gen__, { gen: entry.gen, n: 1 });
  assert.deepEqual(tables.blobs![entry.hash], { b64: entry.contentB64 });
  assert.equal(Object.keys(tables.blobs!).filter(k => k !== '__open_probe__').length, 2);
});

it('读到新目录不代表已采用它，只有成功恢复后旧服务才能继续保存', async t => {
  const dir = workspace(t);
  const open = () => applyState({ provide() {}, logger: () => ({ warn() {} }) } as never, { stateDir: dir });
  const a = open(),
    b = open();
  try {
    await Promise.all([a.service.flush(), b.service.flush()]);
    a.service.store.put('first');
    await a.service.persist();
    b.service.store.put('stale');
    const latest = (await b.service.load())!;
    await assert.rejects(b.service.persist(), { code: 'STATE_CONFLICT' });
    assert.equal((await b.service.resume(latest)).rebuilt, 1);
    b.service.store.put('second');
    await b.service.persist();
    assert.equal((await a.service.resume()).rebuilt, 2);
  } finally {
    await Promise.all([a.dispose(), b.dispose()]);
  }
});

it('序号跳过断行和旧缺口，自动对账只处理当前写入者拥有的意图', t => {
  const file = join(workspace(t), 'intent.jsonl');
  const intent = {
    type: 'intent',
    at: 't',
    sessionId: 's',
    cmdId: 'a',
    op: 'write',
    path: 'a',
    fingerprint: '',
  } as const;
  const a = appendIntentRecord(file, { ...intent, seq: 10 });
  writeFileSync(file, '{"type":"ack","seq":11,"intentSeqs":null}\n{"partial":', { flag: 'a' });
  const b = appendIntentRecord(file, { ...intent, cmdId: 'b', seq: 1 });
  assert.equal(b, 11);
  assert.equal(reconcilePendingIntents(file, 'prefix', undefined, new Set([a])), 1);
  const { records, badLines } = loadIntentRecords(file);
  assert.equal(badLines, 2);
  assert.deepEqual(
    pendingIntents(records).map(p => p.intent.seq),
    [b],
  );
  assert.equal(acknowledgePendingIntents(file, 'manual'), 1);
  assert.equal(acknowledgePendingIntents(file, 'manual'), 0);
});

it('四个进程分别改语言、模式、开关和上限，只覆盖指定键，保留未知字段', async t => {
  const dir = workspace(t);
  const file = join(dir, 'control.json');
  writeFileSync(file, JSON.stringify({ custom: 'future', updatedAt: '2099-01-01T00:00:00.000Z' }));
  const revisions = await compete(dir, 'control', 4);
  assert.equal(new Set(revisions).size, 4);
  const { state, updatedAt } = readPersistedControl(dir);
  assert.equal(updatedAt, '2099-01-01T00:00:00.008Z');
  assert.equal(state.lang, 'en');
  assert.equal(state.mode, 'b');
  assert.equal(state.contextRaw, true);
  assert.equal(state.contextFold, false);
  assert.deepEqual(state.limits, {
    maxInputTokens: 1_000_000,
    maxSteps: 16,
    keepRecent: 16,
    maxParallelToolCalls: 16,
    maxSummaryChars: 16,
  });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).custom, 'future');
});

it('无历史版本和已有版本的四进程条件写入各只有一个成功者，拒绝不产生副作用', async t => {
  const dir = workspace(t);
  for (const _ of [1, 2]) {
    const expectedUpdatedAt = readPersistedControl(dir).updatedAt ?? null;
    assert.deepEqual((await compete(dir, 'cas', 4)).sort(), ['committed', 'stale', 'stale', 'stale']);
    const latest = readPersistedControl(dir);
    assert.notEqual(latest.updatedAt, expectedUpdatedAt);
    let touched = false;
    assert.throws(
      () =>
        updatePersistedControl(
          () => {
            touched = true;
            return { contextRaw: true };
          },
          { stateDir: dir, expectedUpdatedAt },
        ),
      { code: 'STATE_CONFLICT' },
    );
    assert.equal(touched, false);
    assert.deepEqual(readPersistedControl(dir), latest);
  }
});

it('路径字符、点段、大小写和设备名不会把不同会话、意图或账本落到同一个文件', async t => {
  const root = workspace(t);
  const dir = join(root, 'sessions');
  const ids = ['a/b', 'a:b', 'a_b', 'A_b', 'a_b.', '..', '.', 'nul.txt', 'LPT1', '中文', '中/文', '超'.repeat(300)];
  const names = ids.map(safeFileName);
  assert.equal(new Set(names.map(s => s.toLowerCase())).size, ids.length);
  for (const id of ids) {
    const handle = await createJsonlPersistence(dir, id, () => {}).create({ id });
    await handle.append([{ id }]);
    await handle.close();
  }
  assert.equal(readdirSync(dir).filter(p => p.endsWith('.jsonl')).length, ids.length);
  assert.equal(new Set(ids.map(id => intentFileOf(root, id).toLowerCase())).size, ids.length);
  assert.equal(new Set(ids.map(id => ledgerFileOf(root, id).toLowerCase())).size, ids.length);
  for (const id of ids) {
    const handle = await createJsonlPersistence(dir, id, () => {}).open(id, 'r');
    assert.deepEqual((await handle.read(0)).events, [{ id }]);
  }
});

it('兼容可确认归属的历史会话头，冲突 ID 另建存储且大段头字段不被截断', async t => {
  const dir = workspace(t);
  const header = { id: 'my:session', title: '中文🚀'.repeat(2000) };
  const path = join(dir, 'my_session.jsonl');
  writeFileSync(path, JSON.stringify({ kind: '__tf_agent_header__', header }) + '\n{"old":1}\n');
  const open = (id: string) => createJsonlPersistence(dir, id, () => {});
  const legacy = await open(header.id).open(header.id, 'write');
  assert.deepEqual(legacy.header, header);
  await legacy.append([{ old: 2 }]);
  for (const id of ['my/session', 'my_session']) {
    const other = await open(id).create({ id });
    assert.deepEqual((await other.read(0)).events, []);
    await other.append([{ new: id }]);
  }
  assert.deepEqual((await legacy.read(0)).events, [{ old: 1 }, { old: 2 }]);
  const reopened = await open(header.id).open(header.id, 'write');
  assert.deepEqual((await reopened.read(1)).events, [{ old: 2 }]);
});

it('打开的旧句柄遇到文件删除或同名重建不复活日志，也不混入新会话', async t => {
  const dir = workspace(t);
  const store = createJsonlPersistence(dir, 'key', () => {});
  const stale = await store.create({ id: 'key' });
  const path = join(dir, 'key.jsonl');
  unlinkSync(path);
  await assert.rejects(stale.append([{ event: 1 }]), { code: 'STATE_CONFLICT' });
  assert.equal(existsSync(path), false);
  const live = await store.create({ id: 'key' });
  await assert.rejects(stale.append([{ event: 2 }]), { code: 'STATE_CONFLICT' });
  await assert.rejects(stale.read(0), { code: 'STATE_CONFLICT' });
  await assert.rejects(live.append([{}, undefined]), /serializable/);
  assert.deepEqual((await live.read(0)).events, []);
});

it('调用前已取消的 create / open 不触碰本地日志', async t => {
  const dir = workspace(t);
  const store = createJsonlPersistence(dir, 'key', () => {});
  const signal = AbortSignal.abort();
  await assert.rejects(store.create({}, { signal }), { name: 'AbortError' });
  await assert.rejects(store.open('key', 'write', { signal }), { name: 'AbortError' });
  assert.deepEqual(readdirSync(dir), []);
});

function openState(dir: string) {
  return applyState({ provide() {}, get: name => (name === 'logger' ? { warn() {} } : undefined) }, { stateDir: dir });
}

it('已经存在目录时只打开存储没有替换权限，恢复完成后可以基于旧快照继续提交', async t => {
  const dir = workspace(t);
  const a = openState(dir);
  a.service.store.put('old');
  await a.dispose();
  const b = openState(dir);
  try {
    await b.service.flush();
    b.service.store.put('unchecked');
    await assert.rejects(b.service.persist(), { code: 'STATE_CONFLICT' });
    assert.equal((await b.service.resume()).rebuilt, 1);
    b.service.store.put('verified');
    const saved = await b.service.persist();
    assert.equal(saved.handles.length, 2);
    assert.deepEqual(
      saved.handles.map(h => Buffer.from(h.contentB64!, 'base64').toString('utf8')),
      ['old', 'verified'],
    );
  } finally {
    await b.dispose();
  }
});

it('队列中先恢复后保存时，已经取自旧 store 的待写快照不会使用新版本号覆盖目录', async t => {
  const dir = workspace(t);
  const a = openState(dir);
  a.service.store.put('persisted');
  await a.dispose();
  const b = openState(dir);
  try {
    b.service.store.put('transient');
    const restoring = b.service.resume();
    const stale = assert.rejects(b.service.persist(), { code: 'STATE_CONFLICT' });
    assert.equal((await restoring).rebuilt, 1);
    await stale;
    const committed = await b.service.load();
    assert.equal(Buffer.from(committed!.handles[0]!.contentB64!, 'base64').toString(), 'persisted');
  } finally {
    await b.dispose();
  }
});

it('后续句柄校验失败时不写入任何先前校验通过的 blob', async t => {
  const src = openState(workspace(t));
  const dir = workspace(t);
  const dest = openState(dir);
  try {
    const first = src.service.store.put('first');
    src.service.store.put('second');
    const snap = src.service.snapshot();
    snap.handles[1]!.hash = 'bad';
    const original = dest.service.store;
    const report = await dest.service.resume(snap);
    assert.equal(report.ok, false);
    assert.equal(dest.service.store, original);
    assert.equal(dest.service.sink.read(first.hash), undefined);
    await dest.service.flush();
    const kv = new JsonFileKvUnit(join(dir, 'storage'), 'tf_agent_state', () => {});
    assert.equal((await kv.loadAll()).tables.blobs![first.hash], undefined);
  } finally {
    await Promise.all([src.dispose(), dest.dispose()]);
  }
});

it('宿主会话没有本地事件头时仍能恢复旧意图，原始 ID 优先于重名旧文件', t => {
  const root = workspace(t);
  const dir = join(root, 'intents');
  const legacy = join(dir, 'a_b.jsonl');
  const intent = {
    type: 'intent',
    seq: 0,
    at: 't',
    op: 'write',
    sessionId: 'a/b',
    cmdId: 'w',
    path: 'x',
    fingerprint: 'f',
  } as const;
  appendIntentRecord(legacy, intent);
  assert.equal(intentFileOf(root, 'a/b'), legacy);
  const other = intentFileOf(root, 'a_b');
  assert.notEqual(other, legacy);
  appendIntentRecord(other, { ...intent, sessionId: 'a_b' });
  assert.equal(acknowledgeSessionIntents(dir, 'a_b'), 1);
  assert.equal(pendingIntents(loadIntentRecords(legacy).records).length, 1);
  assert.equal(pendingIntents(loadIntentRecords(other).records).length, 0);
  assert.equal(acknowledgeSessionIntents(dir, 'a/b'), 1);
  assert.equal(acknowledgeSessionIntents(dir, '../../a_b'), undefined);
  unlinkSync(legacy);
  assert.equal(intentFileOf(root, 'a_b'), other);
});

it('混合归属的历史意图文件拒绝模糊确认，精确确认只闭合一个会话', t => {
  const dir = workspace(t);
  const file = join(dir, 'x_y.jsonl');
  for (const sessionId of ['x:y', 'x/y']) {
    appendIntentRecord(file, {
      type: 'intent',
      seq: 0,
      at: 't',
      op: 'edit',
      sessionId,
      cmdId: 'e',
      path: 'p',
      fingerprint: 'f',
    });
  }
  assert.equal(acknowledgeSessionIntents(dir, 'x_y'), undefined);
  assert.equal(acknowledgeSessionIntents(dir, 'x:y'), 1);
  assert.deepEqual(
    pendingIntents(loadIntentRecords(file).records).map(p => p.intent.sessionId),
    ['x/y'],
  );
});

it('Cordis 直接调用插件返回值会等待挂载和保存，完成后立即可由另一实例恢复', async t => {
  const dir = workspace(t);
  const ctx = { provide() {}, logger: () => ({ warn() {} }) } as never;
  const first = applyState(ctx, { stateDir: dir });
  first.service.store.put('disposal writes the pending blob');
  const saved = first.service.snapshot();
  const closed = first();
  assert.ok(closed instanceof Promise);
  assert.equal(closed, first.dispose());
  await closed;
  const next = applyState(ctx, { stateDir: dir });
  try {
    assert.equal((await next.service.resume()).ok, true);
    assert.deepEqual(next.service.snapshot(), saved);
  } finally {
    await next();
  }
});

it('旧意图只需一次全量校验，后续独立进程争用仅查看尾行，超长尾行可以安全回退', async t => {
  const dir = workspace(t);
  const file = join(dir, 'intents.jsonl');
  const ack = (seq: number) => ({ type: 'ack' as const, seq, at: 't', intentSeqs: [] });
  const old = Array.from({ length: 5000 }, (_, i) => JSON.stringify(ack(5000 - i)));
  writeFileSync(file, old.join('\n') + '\n');
  const probe = async (n = 1) =>
    (await compete(dir, 'intent-tail', n)).map(x => JSON.parse(x)).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(await probe(), [{ seq: 5001, fullReads: 1 }]);
  assert.deepEqual(
    await probe(3),
    [5002, 5003, 5004].map(seq => ({ seq, fullReads: 0 })),
  );
  assert.equal(appendIntentRecord(file, { ...ack(0), note: '大'.repeat(5000) }), 5005);
  assert.deepEqual(await probe(), [{ seq: 5006, fullReads: 1 }]);
  writeFileSync(file, JSON.stringify(ack(12)) + '\n', { flag: 'a' });
  assert.deepEqual(await probe(), [{ seq: 5007, fullReads: 1 }]);
  const { records, badLines } = loadIntentRecords(file);
  assert.equal(badLines, 0);
  assert.deepEqual(records.at(-1), ack(5007));
});
