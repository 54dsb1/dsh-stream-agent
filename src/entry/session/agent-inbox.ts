// Host inbox entries are pending work, not yet user/message history. Keep one
// queue for both the desktop editor and the driver's next step boundary.
import { replayInbox } from './inbox-projections.ts';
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
  readonly #queues: Record<InboxTarget, AgentMessage[]>;
  readonly #append: (splice: Splice) => void;
  readonly #deliver: (message: AgentMessage) => void;
  readonly #notify: Notify;
  #interrupted: AgentMessage[] = [];
  #claimed: AgentMessage[] = [];

  // Preserve object identity for the host's pre-step middleware. These
  // messages already have user/message events and must never be written twice.
  takeClaimed(): AgentMessage[] {
    const messages = this.#claimed;
    this.#claimed = [];
    return messages;
  }

  constructor(append: (splice: Splice) => void, deliver: (message: AgentMessage) => void, notify: Notify, seed: readonly unknown[]) {
    this.#append = append;
    this.#deliver = deliver;
    this.#notify = notify;
    const state = replayInbox(seed);
    this.#queues = state.queues;
    // A process can disappear after a queue removal, before user/message
    // or even turn/start. Restore only the uncommitted tail of that claim.
    // Committed messages already live on the host surface, including those
    // delivered immediately before an interrupted first step.
    const claims = [...state.claim.interrupted, ...state.claim.pending];
    if (claims.length) {
      const known = new Set<string>();
      for (const raw of seed) {
        const row = raw as { type?: string; data?: { id?: string } } | null;
        if (row?.type === 'user/message' && row.data?.id) known.add(row.data.id);
      }
      for (const message of claims) {
        if (message.id && known.has(message.id)) continue;
        if (message.id) known.add(message.id);
        this.#interrupted.push(message);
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
    this.#claimed = [];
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
    for (const [index, message] of removed.entries()) {
      if (turn !== undefined) {
        try {
          this.#deliver(message);
        } catch (failure) {
          // The claim was logged but admission failed. Put the unsent suffix
          // back at the same position. If storage is still unavailable, its
          // pending claim remains recoverable when reopening the session.
          try {
            this.splice(target, offset, 0, removed.slice(index));
          } catch (rollback) {
            throw new AggregateError([failure, rollback], '消息接收和重新入队均失败');
          }
          throw failure;
        }
        this.#claimed.push(message);
      }
      this.#notify(turn === undefined ? 'discarded' : 'claimed', message, turn);
    }
    for (const message of items) this.#notify('inserted', message);
    return removed;
  }
}
