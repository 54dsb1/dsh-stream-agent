import type { StepFunctions } from '../kernel/function-tools.ts';
import type { DirectoryDelta } from '../kernel/obs.ts';
import { redactSecrets } from '../kernel/security.ts';

type Execution = {
  status: string;
  detail?: string;
  handle?: string;
};

/**
 * The assistant's tool call already contains the complete arguments. Only the
 * text protocol needs a command key to correlate observations. Format before
 * serialization so shell output is never parsed as a control message.
 */
export class NativeFeedback {
  readonly step: StepFunctions;
  readonly #ids: Set<string>;
  readonly #shown = new Set<string>();

  // The provider still sees its own call id. Only the lookup of the
  // executed command and its observation use the already completed probe.
  readonly #probeId?: string;
  readonly #aliases?: ReadonlyMap<string, string>;
  constructor(step: StepFunctions, probeId?: string, aliases?: ReadonlyMap<string, string>) {
    this.#aliases = aliases;
    this.step = step;
    if (step.calls.length === 1) this.#probeId = probeId;
    this.#ids = new Set(step.calls.map(call => call.id));
  }

  owns(id: string): boolean { return this.#ids.has(id) || id === this.#probeId; }

  stored(handle: string): void { this.#shown.add(handle); }

  take(id: string, text: string): boolean {
    if (id === this.#probeId) id = this.step.calls[0]!.id;
    if (!this.#ids.has(id)) return false;
    this.step.results.set(id, text);
    return true;
  }

  observation(id: string, handle: string | null, body: string): string | undefined {
    if (!this.owns(id)) return;
    if (!handle) return body;
    this.#shown.add(handle);
    return `[handle=${handle}]\n${body}`;
  }

  finish(
    records: ReadonlyMap<string, Execution>,
    rejected: ReadonlyMap<string, { detail: string }>,
    disk: ReadonlyMap<string, string>,
    delta: DirectoryDelta,
    notes: readonly (string | null | undefined)[],
  ) {
    const delivered = new Set<string>();
    const results = this.step.calls.map(call => {
      const id = this.#aliases?.get(call.id) ?? call.id;
      const record = records.get(this.#probeId ?? id);
      const refusal = rejected.get(this.#probeId ?? id);
      const error = record?.status !== 'ok' || refusal !== undefined;
      let text = this.step.results.get(id);
      if (text === undefined) {
        const status = error ? 'Action failed or was not executed.' : 'OK';
        text = [status, refusal?.detail ?? record?.detail, disk.get(id), record?.handle].filter(Boolean).join(' ');
        if (record?.handle) this.#shown.add(record.handle);
      }
      // The original response precedes its aliases in this atomic exchange.
      // Keep the original bytes once, all provider IDs, and full errors.
      if (!error && id !== call.id && delivered.has(id) && text.length >= 1024) {
        return { text: 'Identical to tool result ' + id + ' in this batch.', error };
      }
      delivered.add(call.id);
      return { text: redactSecrets(text), error };
    });

    // An update or invalidation may refer to another observation. Never discard it.
    const extra: string[] = [];
    let cursor = 0;
    for (const entry of [...delta.added, ...delta.changed, ...delta.stale]) {
      cursor = Math.max(cursor, entry.seq);
      if (entry.status === 'added' && this.#shown.has(entry.handle)) continue;
      extra.push(`[${entry.status} ${entry.handle}]`);
    }
    const last = results.at(-1);
    if (last) {
      for (const line of [...extra, ...notes]) if (line) last.text += '\n' + line;
    }
    return { results, cursor, failed: results.filter(r => r.error).length };
  }
}
