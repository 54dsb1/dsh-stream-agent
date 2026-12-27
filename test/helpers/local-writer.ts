// Deliberately separate Node processes. No runtime test hooks in the storage code.
import fs from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { JsonFileKvUnit, createJsonlPersistence } from '../../src/entry/json-persistence.ts';
import { appendIntentRecord } from '../../src/entry/intent-log.ts';
import { readPersistedControl, updatePersistedControl, updatePersistedLimits } from '../../src/entry/control-state.ts';
import applyState from '../../src/entry/state-handle.ts';

const [dir, job, id, repetitions] = process.argv.slice(2) as [string, string, string, string];
const warn = (message: string) => {
  throw new Error(message);
};
const unit = new JsonFileKvUnit(dir, 'shared', warn);
const sessions = createJsonlPersistence(dir, 'shared', warn);
const state =
  job === 'catalog'
    ? applyState({ provide() {}, logger: () => ({ warn() {} }) } as never, { stateDir: dir })
    : undefined;
await state?.service.flush();

const expectedUpdatedAt = readPersistedControl(dir).updatedAt ?? null;
const start = once(process, 'message');
process.send!('ready');
await start;
process.disconnect();

function crash(): never {
  fs.writeFileSync(join(dir, 'reached-' + job), job);
  process.kill(process.pid, 'SIGKILL');
  // On platforms delivering the signal asynchronously never unwind the lock.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
}

switch (job) {
  case 'intent-tail': {
    const file = join(dir, 'intents.jsonl');
    const original = fs.readFileSync;
    let fullReads = 0;
    fs.readFileSync = new Proxy(original, {
      apply(target, receiver, args) {
        if (String(args[0]).endsWith('intents.jsonl')) fullReads++;
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    const seq = appendIntentRecord(file, { type: 'ack', seq: 0, at: 't', intentSeqs: [] });
    process.stdout.write(JSON.stringify({ seq, fullReads }));
    break;
  }
  case 'replace-busy': {
    const rename = fs.renameSync;
    let attempts = 0;
    let calls = 0;
    let permanent = false;
    fs.renameSync = (src, dest) => {
      if (String(dest).endsWith('shared.json')) {
        attempts++;
        if (permanent || attempts <= 3) {
          const prior = JSON.parse(fs.readFileSync(dest, 'utf8'));
          if (prior.tables.counts.n !== (permanent ? 42 : 41)) throw new Error('previous snapshot changed');
          throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
        }
      }
      rename(src, dest);
    };
    syncBuiltinESMExports();
    function increment(): void {
      unit.transaction(tx => {
        calls++;
        tx.put('counts', 'n', Number(tx.get('counts', 'n')) + 1);
      });
    }
    if (process.platform === 'win32') {
      increment();
      permanent = true;
    }
    const successfulAttempts = attempts;
    try {
      increment();
      throw new Error('committed on permanent error');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    process.stdout.write(JSON.stringify({ calls, successfulAttempts, failedAttempts: attempts - successfulAttempts }));
    break;
  }
  case 'snapshot-kill': {
    const rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (String(dest).endsWith('shared.json')) crash();
      rename(src, dest);
    };
    syncBuiltinESMExports();
    await unit.putRecord('counts', 'n', -100);
    throw new Error('missed snapshot crash point');
  }
  case 'append-kill': {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = path => {
      if (String(path).endsWith('shared.jsonl.dsh-undo')) crash();
      unlink(path);
    };
    syncBuiltinESMExports();
    await (await sessions.open('shared', 'rw')).append([{ lost: 1 }, { lost: 2 }]);
    throw new Error('missed log crash point');
  }
  case 'race': {
    let created = false;
    try {
      await (await sessions.create({ id })).close();
      created = true;
    } catch (error) {
      if (!String(error).includes('session already exists')) throw error;
    }
    const session = await sessions.open('shared', 'rw');
    const file = join(dir, 'intents.jsonl');
    for (let i = 0; i < Number(repetitions); i++) {
      const key = `${id}-${i}`;
      unit.transaction(tx => {
        const next = Number(tx.get('counts', 'n') ?? 0) + 1;
        if (next !== Number(tx.get('proof', 'double') ?? 0) / 2 + 1) throw new Error('torn tables');
        tx.put('counts', 'n', next);
        tx.put('proof', 'double', next * 2);
        tx.put('owners', key, next);
      });
      await unit.putRecord('per-process', id, i);
      await session.append([
        { key, part: 1 },
        { key, part: 2 },
      ]);
      if (process.env.STREAM_AGENT_TX_STRESS === '1') {
        const { tables } = await unit.loadAll();
        const n = Number(tables.counts!.n);
        if (n * 2 !== tables.proof!.double || n !== Object.keys(tables.owners!).length)
          throw new Error('partial snapshot');
        const { events } = await session.read(0);
        const last = events.at(-1) as { key: string; part: number };
        const before = events.at(-2) as { key: string; part: number };
        if (events.length % 2 !== 0 || last.part !== 2 || last.key !== before.key) throw new Error('partial batch');
      }
      const intentSeq = appendIntentRecord(file, {
        type: 'intent',
        seq: 0,
        at: 't',
        sessionId: 's',
        cmdId: key,
        op: 'write',
        path: key,
        fingerprint: key,
      });
      appendIntentRecord(file, { type: 'receipt', seq: 0, at: 't', intentSeq, ok: true, detail: key });
    }
    await session.close();
    process.stdout.write(JSON.stringify({ created, id }));
    break;
  }
  case 'control': {
    const edits = [
      { lang: 'en' },
      { mode: 'b' },
      { contextRaw: true },
      { limits: { maxInputTokens: 1_000_000 } },
    ] as const;
    const updated = updatePersistedControl(edits[Number(id)]!, { stateDir: dir });
    updatePersistedLimits(
      { [(['maxSteps', 'keepRecent', 'maxParallelToolCalls', 'maxSummaryChars'] as const)[Number(id)]!]: 16 },
      { stateDir: dir },
    );
    process.stdout.write(updated.updatedAt!);
    break;
  }
  case 'cas': {
    try {
      updatePersistedControl({ limits: { maxSteps: Number(id) + 1 } }, { stateDir: dir, expectedUpdatedAt });
      process.stdout.write('committed');
    } catch (error) {
      if ((error as { code?: string }).code !== 'STATE_CONFLICT') throw error;
      process.stdout.write('stale');
    }
    break;
  }
  case 'catalog': {
    state!.service.store.put('writer-' + id);
    try {
      await state!.service.persist();
      process.stdout.write('committed');
    } catch (error) {
      if ((error as { code?: string }).code !== 'STATE_CONFLICT') throw error;
      process.stdout.write('conflict');
    } finally {
      await state!.dispose();
    }
    break;
  }
  default:
    throw new Error('unknown child job ' + job);
}
