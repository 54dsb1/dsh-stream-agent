                                                              

                   
                       
                 
                                                    
  

function hasContent(chunk                 )          {
  return (
    chunk.type === 'tool-call-delta' ||
    chunk.type === 'block-end' ||
    ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length > 0)
  );
}

/**
 * A reader belongs to exactly one request. A stalled provider may never settle
 * next() after abort. Race the whole pump once and fence late chunks at the
 * iterator boundary, without adding a timer or an abort listener per delta.
 */
export class StreamReader {
           #controller = new AbortController();
           #policy            ;
           #start = performance.now();
           signal             ;
  #timer                                ;
  firstContentMs         ;
  timeoutDetail         ;

  constructor(turnSignal             , policy            ) {
    this.signal = AbortSignal.any([turnSignal, this.#controller.signal]);
    this.#policy = policy;
  }

  get elapsedMs()         {
    return Math.round(performance.now() - this.#start);
  }

  abort(reason        )       {
    this.#controller.abort(new Error(reason));
  }

  #arm(phase                        , ms        )       {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (ms <= 0) return;
    this.#timer = setTimeout(() => {
      if (this.signal.aborted) return;
      this.timeoutDetail = `stream ${phase} beyond ${ms}ms (watchdog)`;
      this.abort(this.timeoutDetail);
    }, ms);
  }

  async read(stream                                , accept                                  )                {
    this.signal.throwIfAborted();
    const iterator = stream[Symbol.asyncIterator]();
    let done = false;
    const pump = async () => {
      while (!this.signal.aborted) {
        const part = await iterator.next();
        if (this.signal.aborted) return;
        if (part.done) {
          done = true;
          return;
        }
        if (hasContent(part.value)) {
          if (this.firstContentMs === undefined) {
            this.firstContentMs = this.elapsedMs;
            this.#arm('idle', this.#policy.idleMs);
          } else {
            this.#timer?.refresh();
          }
        }
        accept(part.value);
      }
    };
    let stop             ;
    const cancelled = new Promise      (resolve => {
      stop = resolve;
    });
    this.signal.addEventListener('abort', stop, { once: true });
    this.#arm('first-token', this.#policy.firstTokenMs);
    try {
      await Promise.race([pump(), cancelled]);
    } finally {
      clearTimeout(this.#timer);
      this.signal.removeEventListener('abort', stop);
      if (!done && iterator.return) {
        const warn = (error         ) => this.#policy.warn('模型流关闭失败', error);
        // Some async generators queue return() behind an unresponsive next().
        try {
          void Promise.resolve(iterator.return()).catch(warn);
        } catch (error) {
          warn(error);
        }
      }
    }
  }
}
