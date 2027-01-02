                                                                         
                                                        
                                                          
import { programCalls } from '../session/program-step.js';
import { probeBindings } from './stream-probes.js';
import { lookup } from './native-lookup.js';

                                           
                                                                                    

// One instance per response. Never reuse observations across a non-read
// operation, a new response, a permission scope or a tool-surface change.
export class NativeRead {
           #workspace         ;
           #tools                      ;
           #allowed             ;
           #early = new Map               ();
           #aliases = new Map                ();
  #confirmed = false;

  constructor(sdk        , tools                      , workspace         ) {
    this.#workspace = workspace;
    this.#tools = tools;
    this.#allowed = new Set(probeBindings(sdk).filter(k => tools.some(t => t.name === k)));
  }

  get ids() { return this.#early.keys(); }
  owns(id        ) { return this.#early.has(id); }
  get aliases()                              { return this.#aliases; }

  start(call      , phase       , prior         )                           {
    if (!call.id || this.owns(call.id) || !call.arguments.trimEnd().endsWith('}')) return;
    const info = lookup(call, this.#allowed, this.#workspace);
    if (!info) return;
    const first = programCalls([call], this.#tools)?.[0];
    if (!first) return;
    if (info.program) first.cmd.body = info.program;
    if (prior) first.cmd.depends_on = [prior];
    this.#early.set(call.id, { id: first.id, index: first.index, name: first.name,
      key: info.key, phase });
    return first;
  }

  // Scanning a short prefix is bounded even when a provider sends thousands
  // of chunks. Revisit the prefix when the active PTC program settles.
  // A failed predecessor never authorizes a new early execution.
  advance(calls        , phase       , status                                    )                           {
    if (!calls.length || calls.length > 16 || this.#early.size >= 8) return;
    const prior = new Set        ();
    let last                    ;
    for (const call of calls) {
      const e = this.#early.get(call.id);
      const item = lookup(call, this.#allowed, this.#workspace);
      if (!item) return;
      if (e) {
        if (e.index !== call.index || e.name !== call.name || e.key !== item.key || status(e.id) !== 'ok') return;
        prior.add(item.key);
        last = e.id;
      } else {
        if (status(call.id) !== undefined || !programCalls([call], this.#tools)) return;
        if (prior.has(item.key)) continue;
        return this.start(call, phase, last);
      }
    }
  }

  matches(first      )          { return this.matchesBatch([first]); }

  matchesBatch(calls                 )          {
    if (!this.#early.size) return true;
    const prior = new Set        ();
    let found = 0;
    for (const call of calls) {
      const e = this.#early.get(call.id);
      const item = lookup(call, this.#allowed, this.#workspace);
      if (!item) return false;
      if (!e) {
        if (!prior.has(item.key)) return false;
        continue;
      }
      if (e.index !== call.index || e.name !== call.name || e.key !== item.key) return false;
      prior.add(e.key);
      if (++found === this.#early.size) return true;
    }
    return false;
  }

  // A malformed sibling must not erase independently completed reads. Accept
  // only the exact prefix already started here, never queue an extra call.
  // A revised prefix, ambiguous identity or provider reordering fails closed.
  confirmedPrefix(calls                 )                             {
    const count = this.#early.size;
    if (!count || calls.length <= count || calls.length > 16) return;
    const ids = new Set        ();
    let index = -1;
    for (const call of calls) {
      if (!/^[\w.:-]{1,128}$/.test(call.id) || ids.has(call.id) ||
          !Number.isSafeInteger(call.index) || call.index <= index) return;
      index = call.index;
      ids.add(call.id);
    }
    const prefix = calls.slice(0, count);
    if (!prefix.every(c => this.owns(c.id)) || !this.matchesBatch(prefix)) return;
    const checked = programCalls(prefix, this.#tools);
    if (!checked) return;
    this.#confirmed = true;
    return checked;
  }

  commit(calls                )                 {
    this.#confirmed = true;
    const seen = new Map               ();
    const pending                 = [];
    let prev                    ;
    for (const call of calls) {
      const item = lookup(call, this.#allowed, this.#workspace);
      if (item) {
        const alias = seen.get(item.key);
        if (alias) {
          this.#aliases.set(call.id, alias);
          continue;
        }
        seen.set(item.key, call.id);
      } else seen.clear();
      if (!this.owns(call.id)) pending.push({ ...call, cmd: { ...call.cmd, depends_on: prev ? [prev] : [] } });
      prev = call.id;
    }
    return pending;
  }

  // Record only the time that actual execution overlapped generation. Lead
  // time can include an idle gap after a fast read. The host serializes PTC
  // programs, so summing these disjoint intervals does not double count.
  summary(streamEnd        , commands                                                            ) {
    if (!this.#early.size && !this.#aliases.size) return;
    const items = [...this.#early.values()].map(e => {
      const interval = commands.get(e.id)?.nativeInterval;
      const start = interval?.start;
      const end = interval?.end;
      return {
        phase: e.phase, tool: e.key.split(':',1)[0], viaProgram: e.name === 'run_code',
        leadMs: start === undefined ? 0 : Math.max(0, Math.round(streamEnd - start)),
        overlapMs: start === undefined || end === undefined ? 0 : Math.max(0, Math.round(Math.min(end, streamEnd) - start)),
        waitMs: start === undefined || end === undefined ? 0 : Math.max(0, Math.round(end - Math.max(start, streamEnd))),
        settled: Number(end !== undefined && end <= streamEnd),
      };
    });
    return { items, phase: items[0]?.phase, tool: items[0]?.tool, started: items.length,
      matched: this.#confirmed ? items.length : 0, coalesced: this.#aliases.size,
      leadMs: items.reduce((n,i) => n+i.leadMs, 0), settled: items.reduce((n,i) => n+i.settled, 0),
      overlapMs: items.reduce((n,i) => n+i.overlapMs, 0), waitMs: items.reduce((n,i) => n+i.waitMs, 0) };
  }
}
