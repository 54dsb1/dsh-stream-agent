// Host inbox entries are pending work, not yet user/message history. Keep one
// queue for both the desktop editor and the driver's next step boundary.
import { extractUserMessageContent } from '../session-events.js';

                               
                                                                            
                   
              
                
 
                                                    
               
                      
                
                        
                           
                       
  
                                                                                                          

function validTarget(target         )                        {
  return target === 'next-turn' || target === 'next-step';
}

export class AgentInbox {
           #queues                                      = { 'next-turn': [], 'next-step': [] };
           #append                          ;
           #deliver                                 ;
           #notify        ;
  #interrupted                 = [];

  constructor(append                          , deliver                                 , notify        , seed                    ) {
    this.#append = append;
    this.#deliver = deliver;
    this.#notify = notify;
    // Replay committed edits only. Claims that never reached step/start are
    // recoverable after a host-recorded interruption, never across a fork.
    let pending                 = [];
    for (const row of seed) {
      const event = row                                                            ;
      if (event?.type === 'agent/inbox/spliced') {
        const data = event.data          ;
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
        this.#interrupted = (event.data?.reason                     )?.kind === 'interrupted' ? pending : [];
        pending = [];
      }
    }
  }

  restoreInterrupted()       {
    if (!this.#interrupted.length) return;
    const queued = new Set([...this.nextTurn, ...this.nextStep].map(m => m.id));
    this.splice('next-turn', 0, 0, this.#interrupted.filter(m => !queued.has(m.id)));
    this.#interrupted = [];
  }

  get nextTurn()                          { return this.#queues['next-turn'].slice(); }
  get nextStep()                          { return this.#queues['next-step'].slice(); }
  get stepCount()         { return this.#queues['next-step'].length; }
  get turnCount()         { return this.#queues['next-turn'].length; }
  get hasPending()          { return this.stepCount + this.turnCount > 0; }

  append(target             , message              )       { this.splice(target, Infinity, 0, [message]); }
  prepend(target             , message              )       { this.splice(target, 0, 0, [message]); }
  clear()       {
    this.splice('next-step', 0, Infinity, []);
    this.splice('next-turn', 0, Infinity, []);
  }
  replace(id        , message              )          { return this.#edit(id, [message]); }
  remove(id        )          { return this.#edit(id, []); }

  #edit(id        , inserted                )          {
    for (const target of ['next-turn', 'next-step']         ) {
      const index = this.#queues[target].findIndex(m => m.id === id);
      if (index >= 0) {
        this.splice(target, index, 1, inserted);
        return true;
      }
    }
    return false;
  }

  splice(target             , start        , deleteCount        , inserted                )                 {
    return this.#change(target, start, deleteCount, inserted);
  }

  claimTask(turn        )                           {
    return this.#change(this.turnCount ? 'next-turn' : 'next-step', 0, 1, [], turn)[0];
  }

  claimSteers(turn        )                                            {
    return this.#change('next-step', 0, this.stepCount, [], turn).map(message => ({
      text: extractUserMessageContent(message.content).text, message,
    }));
  }

  #change(target             , start        , count        , inserted                , turn         )                 {
    if (!validTarget(target)) throw new TypeError('Invalid inbox target');
    const queue = this.#queues[target];
    const index = Math.trunc(start) || 0;
    const offset = index < 0 ? Math.max(0, queue.length + index) : Math.min(index, queue.length);
    const length = Math.min(queue.length - offset, Math.max(Math.trunc(count) || 0, 0));
    if (!length && !inserted.length) return [];
    const items = inserted.slice();
    if (items.length) {
      const ids = new Set        ();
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
      ...(length && turn === undefined ? { outcome: 'canceled'          } : {}) });
    const removed = queue.splice(offset, length, ...items);
    for (const message of removed) {
      if (turn !== undefined) this.#deliver(message);
      this.#notify(turn === undefined ? 'discarded' : 'claimed', message, turn);
    }
    for (const message of items) this.#notify('inserted', message);
    return removed;
  }
}
