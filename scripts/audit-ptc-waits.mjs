// Offline audit for exported DSH session directories. Never execute commands,
// emit filenames, arguments, content, or retain comparisons across turns.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const digest = value => createHash('sha256').update(value).digest('hex');
const shell = new Set(['streambash', 'pwsh']);
const mutation = new Set(['write', 'edit', 'apply_patch']);

function newTotals() {
  return { sessions: 0, calls: 0, ms: 0, shells: 0, shellMs: 0, aborted: 0, abortedMs: 0,
    outerTimeouts: 0, repeated: 0, repeatMs: 0, previousOutputIdentical: 0,
    repeatsAfterObservedWrite: 0, unpaired: 0, byTool: {}, byCommand: {} };
}

function add(group, key, ms) {
  const item = group[key] ??= { count: 0, ms: 0 };
  item.count++;
  item.ms += ms;
}

export function auditSession(events, totals = newTotals()) {
  const starts = new Map(), seen = new Map(), aborted = new Set();
  let epoch = 0;
  totals.sessions++;
  for (const { type, data: d, time } of events) {
    if (type === 'turn/start') {
      totals.unpaired += starts.size;
      starts.clear();
      seen.clear();
      aborted.clear();
      epoch = 0;
    }
    if (type === 'tool/result' && aborted.delete(d?.message?.toolCallId) && d.message.isError &&
        d.message.content?.some(b => /^Error: code run failed \(timeout\)/.test(b?.text))) totals.outerTimeouts++;
    if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') continue;
    if (!d || !d.rootCallId || !d.subCallId || !Number.isFinite(time)) {
      totals.unpaired++;
      continue;
    }
    const id = JSON.stringify([d.rootCallId, d.parentCallId, d.subCallId, d.name]);
    if (type === 'tool/ptc-dispatch-start') {
      if (starts.has(id)) totals.unpaired++;
      starts.set(id, time);
      continue;
    }
    const start = starts.get(id);
    starts.delete(id);
    if (start === undefined || start > time) { totals.unpaired++; continue; }
    const ms = time - start;
    totals.calls++;
    totals.ms += ms;
    if (!d.isError && mutation.has(d.name)) epoch++;
    const isShell = shell.has(d.name);
    add(totals.byTool, isShell ? d.name : 'other', ms);
    if (!isShell) continue;
    totals.shells++;
    totals.shellMs += ms;
    if (d.isError && d.error?.code === 'ABORTED') {
      totals.aborted++;
      totals.abortedMs += ms;
      aborted.add(d.rootCallId);
    }
    const args = d.arguments;
    const cmd = args?.command;
    // This is a lexical grouping only. A script may just mention a runtime.
    const family = /\b(?:python[\d.]*|py)(?:\.exe)?\b/i.test(cmd) ? 'mentionsPython'
      : /\b(?:node|npm|npx|pnpm|yarn|bun)\b/i.test(cmd) ? 'mentionsNode' : 'other';
    add(totals.byCommand, family, ms);
    if (typeof cmd !== 'string') continue;
    const fields = Object.keys(args).filter(k=>k!=='description').sort().map(k=>[k,args[k]]);
    const key = digest(JSON.stringify([d.name,fields]));
    const output = digest(JSON.stringify([d.isError,d.content]));
    const previous = seen.get(key);
    if (previous) {
      totals.repeated++;
      totals.repeatMs += ms;
      if (previous.epoch !== epoch) totals.repeatsAfterObservedWrite++;
      if (previous.output === output) totals.previousOutputIdentical++;
    }
    seen.set(key, { epoch, output });
  }
  totals.unpaired += starts.size;
  return totals;
}

export function auditDirectory(dir) {
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const totals = newTotals(), visited = new Set();
  if (!Array.isArray(index.tasks) || !index.tasks.length) throw Error('Empty export');
  for (const { task, decompressedSha256 } of index.tasks) {
    if (typeof task !== 'string' || !/^[\w-][\w.-]*$/.test(task) || visited.has(task)) throw Error('Invalid task index');
    visited.add(task);
    const raw = readFileSync(join(dir, task, 'session.jsonl'));
    if (digest(raw) !== decompressedSha256) throw Error('Session checksum mismatch');
    const events = raw.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(line=>JSON.parse(line));
    auditSession(events, totals);
  }
  return totals;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length < 3) throw Error('Expected one or more DSH export directories');
  try { console.log(JSON.stringify(process.argv.slice(2).map(auditDirectory),null,2)); }
  catch { console.error('Unable to verify the DSH export. Check its index, paths and session data.'); process.exitCode=1; }
}
