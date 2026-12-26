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

  add(record: T): void {
    this.#waiting.add(record);
    if (isStreamWriteCommand(record.cmd.name)) this.#writes.set(record.cmd.id, record);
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
    for (const write of this.#writes.values()) {
      if (write.streamSeq !== undefined && write.streamSeq < seq
        && (write.status === 'pending' || write.status === 'dispatched')) return true;
    }
    return false;
  }

  dispatch(record: T): void {
    this.#waiting.delete(record);
    record.status = 'dispatched';
  }

  settleWrite(record: T): boolean {
    const id = record.cmd.id;
    return this.#writes.get(id) === record && this.#writes.delete(id);
  }

  beginStream(): void {
    this.#writes.clear();
  }

  cancel(): void {
    this.#waiting.clear();
    this.#writes.clear();
  }
}
