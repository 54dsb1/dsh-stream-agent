                                                     
import { isStreamWriteCommand } from './tool-results.js';

                         
                 
                                                                  
                     
 

/**
 * The session ledger keeps settled results for replay. Scheduling only needs
 * waiting commands and writes in the current stream. The same record object
 * is shared so retries with a reused ID cannot revive an earlier attempt.
 */
export class CommandQueue                          {
           #waiting = new Set   ();
           #writes = new Map           ();

  add(record   )       {
    this.#waiting.add(record);
    if (isStreamWriteCommand(record.cmd.name)) this.#writes.set(record.cmd.id, record);
  }

  *ready(history                        )               {
    for (const record of this.#waiting) {
      if (record.status !== 'pending' || history.get(record.cmd.id) !== record) {
        this.#waiting.delete(record);
        continue;
      }
      if (!record.cmd.depends_on.every(id => history.get(id)?.status === 'ok')) continue;
      if (!this.#earlierWritePending(record.streamSeq)) yield record;
    }
  }

  #earlierWritePending(seq         )          {
    if (seq === undefined) return false;
    for (const write of this.#writes.values()) {
      if (write.streamSeq !== undefined && write.streamSeq < seq
        && (write.status === 'pending' || write.status === 'dispatched')) return true;
    }
    return false;
  }

  dispatch(record   )       {
    this.#waiting.delete(record);
    record.status = 'dispatched';
  }

  settleWrite(record   )          {
    const id = record.cmd.id;
    return this.#writes.get(id) === record && this.#writes.delete(id);
  }

  beginStream()       {
    this.#writes.clear();
  }

  cancel()       {
    this.#waiting.clear();
    this.#writes.clear();
  }
}
