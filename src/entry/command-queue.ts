import type { TfCommand } from '../kernel/parser.ts';
import { isStreamWriteCommand } from './tool-results.ts';

interface QueuedCommand {
  cmd: TfCommand;
  status: 'pending' | 'dispatched' | 'ok' | 'failed' | 'rejected';
  streamSeq?: number;
}

/**
 * The session ledger keeps settled results for replay. Scheduling only needs
 * waiting commands and writes in the current stream. The same record object
 * is shared so retries with a reused ID cannot revive an earlier attempt.
 */
export class CommandQueue<T extends QueuedCommand> {
  readonly #waiting = new Set<T>();
  readonly #writes = new Map<string, T>();
  readonly #barriers = new Set<T>();

  add(record: T): void {
    this.#waiting.add(record);
    if (record.cmd.on) this.trackBranch(record);
    if (isStreamWriteCommand(record.cmd.name)) this.#writes.set(record.cmd.id, record);
  }

  /** A branch can attach after the host has already started the command.
   * Keep only unfinished barriers in this stream, never scan session history. */
  trackBranch(record: T): void {
    if (record.cmd.name === 'tf-code' || record.cmd.name === 'tf-bash') this.#barriers.add(record);
  }

  *ready(history: ReadonlyMap<string, T>): Generator<T> {
    for (const record of this.#waiting) {
      if (record.status !== 'pending' || history.get(record.cmd.id) !== record) {
        this.#waiting.delete(record);
        continue;
      }
      if (!record.cmd.depends_on.every(id => history.get(id)?.status === 'ok')) continue;
      if (!this.#earlierWritePending(record.streamSeq)) yield record;
    }
  }

  #earlierWritePending(seq?: number): boolean {
    if (seq === undefined) return false;
    for (const barrier of this.#barriers) {
      if (
        barrier.streamSeq !== undefined &&
        barrier.streamSeq < seq &&
        (barrier.status === 'pending' || barrier.status === 'dispatched' || barrier.status === 'ok')
      )
        return true;
    }
    for (const write of this.#writes.values()) {
      if (
        write.streamSeq !== undefined &&
        write.streamSeq < seq &&
        (write.status === 'pending' || write.status === 'dispatched')
      )
        return true;
    }
    return false;
  }

  /**
   * Only after the stream, running tools and deferred peeks have settled.
   * Release missing/failed dependencies first. With no such edge and no
   * runnable work, an explicit dependency conflicts with stream ordering
   * (or forms a cycle). Fail one blocked edge and re-evaluate the queue.
   */
  resolveBlocked(history: ReadonlyMap<string, T>, fail: (record: T, missing: string[]) => void): boolean {
    let first: { record: T; missing: string[] } | undefined;
    let changed = false;
    const reject = (record: T, missing: string[]) => {
      this.#waiting.delete(record);
      this.settle(record);
      fail(record, missing);
      changed = true;
    };
    for (const record of this.#waiting) {
      if (record.status !== 'pending' || history.get(record.cmd.id) !== record) {
        this.#waiting.delete(record);
        this.settle(record);
        continue;
      }
      const missing = record.cmd.depends_on.filter(id => history.get(id)?.status !== 'ok');
      if (!missing.length) continue;
      if (missing.some(id => history.get(id)?.status !== 'pending')) reject(record, missing);
      else first ??= { record, missing };
    }
    if (!changed && first) reject(first.record, first.missing);
    return changed;
  }

  dispatch(record: T): void {
    this.#waiting.delete(record);
    record.status = 'dispatched';
  }

  settle(record: T): void {
    this.#barriers.delete(record);
    this.settleWrite(record);
  }

  settleWrite(record: T): boolean {
    const id = record.cmd.id;
    return this.#writes.get(id) === record && this.#writes.delete(id);
  }

  beginStream(): void {
    this.#writes.clear();
    this.#barriers.clear();
  }

  cancel(): void {
    this.#waiting.clear();
    this.beginStream();
  }
}
