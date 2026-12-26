import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandQueue } from '../src/entry/command-queue.ts';
import type { TfCommand } from '../src/kernel/parser.ts';

type Rec = {cmd: TfCommand; status: 'pending'|'dispatched'|'ok'|'failed'; streamSeq: number};

function queue() {
  const history = new Map<string, Rec>();
  const pending = new CommandQueue<Rec>();
  let sequence = 0;
  function add(id: string, name: TfCommand['name'], depends_on: string[] = []) {
    const seq = ++sequence;
    const rec: Rec = { cmd: {id, name, seq, attrs:{}, depends_on}, status:'pending', streamSeq:seq };
    history.set(id,rec);
    pending.add(rec);
    return rec;
  }
  const ready = () => [...pending.ready(history)].map(r=>r.cmd.id);
  return {history, pending, add, ready};
}

test('scheduler visits only waiting commands, even with 50,000 completed commands', () => {
  const {pending, history, add} = queue();
  for (let i=0; i<50_000; i++) {
    const rec = add(String(i), 'tf-read');
    pending.dispatch(rec);
    rec.status = 'ok';
  }
  const read = add('last', 'tf-read', ['0']);
  // Instrument actual reads. A time threshold would depend on the machine.
  let gets = 0;
  const indexed = new Proxy(history, {
    get(target, prop) {
      assert.equal(prop, 'get', 'scheduling must not enumerate the ledger');
      return (id:string) => { gets++; return target.get(id); };
    }
  });
  assert.deepEqual([...pending.ready(indexed)], [read]);
  assert.equal(gets,2);
  pending.dispatch(read);
  assert.deepEqual([...pending.ready(indexed)], []);
  assert.equal(gets,2);
});

test('write order, failed dependencies, retry IDs and cancellation stay independent', () => {
  const {pending, add, ready} = queue();
  const first = add('w','tf-write');
  const second = add('e','tf-edit');
  add('r','tf-read');
  add('dependent','tf-read',['w']);
  assert.deepEqual(ready(),['w']);
  pending.dispatch(first);
  assert.deepEqual(ready(),[]);
  first.status = 'failed';
  assert.deepEqual(ready(),['e']);
  pending.dispatch(second);
  second.status = 'ok';
  assert.deepEqual(ready(),['r']);
  const retry=add('w','tf-write');
  assert.equal(pending.settleWrite(first),false);
  add('after','tf-read');
  assert.deepEqual(ready(),['r','w']);
  pending.dispatch(retry);
  retry.status='ok';
  assert.deepEqual(ready(),['r','dependent','after']);
  pending.cancel();
  assert.deepEqual(ready(),[]);
});
