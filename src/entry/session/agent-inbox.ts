// Host inbox entries are pending work, not yet user/message history. Keep one
// queue for both the desktop editor and the driver's next step boundary.
import { extractUserMessageContent } from '../session-events.ts';

export interface AgentMessage {
  content: readonly { type: string; text?: string; attachment?: unknown }[];
  source?: unknown;
  id?: string;
  role?: string;
}
export type InboxTarget = 'next-turn' | 'next-step';
type Splice = {
  target: InboxTarget;
  start: number;
  removedCount?: number;
  inserted: AgentMessage[];
  outcome?: 'canceled';
};
type Notify = (event: 'inserted' | 'discarded' | 'claimed', message: AgentMessage, turn?: number) => void;

function validTarget(target: unknown): target is InboxTarget {
  return target === 'next-turn' || target === 'next-step';
}

export class AgentInbox {
  readonly #queues: Record<InboxTarget, AgentMessage[]> = { 'next-turn': [], 'next-step': [] };
  readonly #append: (splice: Splice) => void;
  readonly #deliver: (message: AgentMessage) => void;
  readonly #notify: Notify;
  #interrupted: AgentMessage[] = [];

  constructor(append: (splice: Splice) => void, deliver: (message: AgentMessage) => void, notify: Notify, seed: readonly unknown[]) {
    this.#append = append;
    this.#deliver = deliver;
    this.#notify = notify;
    // Replay committed edits only. Claims that never reached step/start are
    // recoverable after a host-recorded interruption, never across a fork.
    let pending: AgentMessage[] = [];
    for (const row of seed) {
      const event = row as { type?: string; data?: Record<string, unknown> } | null;
      if (event?.type === 'agent/inbox/spliced') {
        const data = event.data as Splice;
        if (!validTarget(data?.target) || !Array.isArray(data.inserted)) throw new Error('Invalid stored agent inbox splice');
        const queue = this.#queues[data.target];
        const count = data.removedCount ?? 0;
        if (!Number.isSafeInteger(data.start) || data.start < 0 || !Number.isSafeInteger(count) ||
            count < 0 || data.start + count > queue.length) throw new Error('Invalid stored agent inbox range');
        const removed = queue.splice(data.start, count, ...data.inserted);
        if (data.outcome !== 'canceled') pending.push(...removed);
        else if (removed.length) {
          const discarded = new Set(removed.map(m => m.id));
          for (const m of data.inserted) discarded.delete(m.id);
          pending = pending.filter(m => !discarded.has(m.id));
          this.#interrupted = this.#interrupted.filter(m => !discarded.has(m.id));
        }
      } else if (event?.type === 'step/start') {
        pending = [];
      } else if (event?.type === 'turn/end' || (event?.type === 'session/end-seed' && event.data?.inherited === true)) {
        this.#interrupted = (event.data?.reason as { kind?: string })?.kind === 'interrupted' ? pending : [];
        pending = [];
      }
    }
  }

  restoreInterrupted(): void {
    if (!this.#interrupted.length) return;
    const queued = new Set([...this.nextTurn, ...this.nextStep].map(m => m.id));
    this.splice('next-turn', 0, 0, this.#interrupted.filter(m => !queued.has(m.id)));
    this.#interrupted = [];
  }

  get nextTurn(): readonly AgentMessage[] { return this.#queues['next-turn'].slice(); }
  get nextStep(): readonly AgentMessage[] { return this.#queues['next-step'].slice(); }
  get stepCount(): number { return this.#queues['next-step'].length; }
  get turnCount(): number { return this.#queues['next-turn'].length; }
  get hasPending(): boolean { return this.stepCount + this.turnCount > 0; }

  append(target: InboxTarget, message: AgentMessage): void { this.splice(target, Infinity, 0, [message]); }
  prepend(target: InboxTarget, message: AgentMessage): void { this.splice(target, 0, 0, [message]); }
  clear(): void {
    this.splice('next-step', 0, Infinity, []);
    this.splice('next-turn', 0, Infinity, []);
  }
  replace(id: string, message: AgentMessage): boolean { return this.#edit(id, [message]); }
  remove(id: string): boolean { return this.#edit(id, []); }

  #edit(id: string, inserted: AgentMessage[]): boolean {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = this.#queues[target].findIndex(m => m.id === id);
      if (index >= 0) {
        this.splice(target, index, 1, inserted);
        return true;
      }
    }
    return false;
  }

  splice(target: InboxTarget, start: number, deleteCount: number, inserted: AgentMessage[]): AgentMessage[] {
    return this.#change(target, start, deleteCount, inserted);
  }

  claimTask(turn: number): AgentMessage | undefined {
    return this.#change(this.turnCount ? 'next-turn' : 'next-step', 0, 1, [], turn)[0];
  }

  claimSteers(turn: number): { text: string; message: AgentMessage }[] {
    return this.#change('next-step', 0, this.stepCount, [], turn).map(message => ({
      text: extractUserMessageContent(message.content).text, message,
    }));
  }

  #change(target: InboxTarget, start: number, count: number, inserted: AgentMessage[], turn?: number): AgentMessage[] {
    if (!validTarget(target)) throw new TypeError('Invalid inbox target');
    const queue = this.#queues[target];
    const index = Math.trunc(start) || 0;
    const offset = index < 0 ? Math.max(0, queue.length + index) : Math.min(index, queue.length);
    const length = Math.min(queue.length - offset, Math.max(Math.trunc(count) || 0, 0));
    if (!length && !inserted.length) return [];
    const items = inserted.slice();
    if (items.length) {
      const ids = new Set<string>();
      for (const pending of Object.values(this.#queues)) {
        pending.forEach((m, i) => {
          if (m.id && (pending !== queue || i < offset || i >= offset + length)) ids.add(m.id);
        });
      }
      for (const m of items) {
        if (!Array.isArray(m?.content)) throw new TypeError('Invalid inbox message');
        if (m.id && ids.has(m.id)) throw new Error(`message "${m.id}" is already pending`);
        if (m.id) ids.add(m.id);
      }
    }
    // A refused append must leave the pending input untouched.
    this.#append({ target, start: offset, inserted: items,
      ...(length ? { removedCount: length } : {}),
      ...(length && turn === undefined ? { outcome: 'canceled' as const } : {}) });
    const removed = queue.splice(offset, length, ...items);
    for (const message of removed) {
      if (turn !== undefined) this.#deliver(message);
      this.#notify(turn === undefined ? 'discarded' : 'claimed', message, turn);
    }
    for (const message of items) this.#notify('inserted', message);
    return removed;
  }
}
