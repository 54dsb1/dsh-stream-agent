                                                                           

                             
                                                                                                   
                                                                        
                                                                                    

/**
 * Cordis tears down scopes, but DSH retains both registry entries until
 * explicitly detached. Own each launch from writer acquisition to detach,
 * including launches that are still awaiting storage or preset setup.
 */
export class AgentLifetimes {
           #live = new Set                     ();
  #closing                ;

           #warn                          ;

  constructor(onWarning                                              ) {
    this.#warn = error => {
      try { onWarning?.('[stream-loop] agent lifetime detach failed', error); }
      catch { /* A diagnostic cannot prevent the remaining links from detaching. */ }
    };
  }

  async start(owner         , request               , launch        )                           {
    if (this.#closing) {
      // createFromData transfers ownership even if this factory just retired.
      if (request.kind === 'data') await request.data.close?.();
      throw new Error('agent factory disposed');
    }

    const startup = new AbortController();
    const ready = Promise.withResolvers      ();
    const links            = [];
    let handle                             ;
    let closing                           ;
    let released = false;

    const unlink = () => {
      if (released) return;
      released = true;
      this.#live.delete(stop);
      // A host may already be tearing down this effect and waiting on stop().
      // Do not await it here, or let its failure hide the original launch error.
      for (const detach of links.splice(0)) {
        try { void Promise.resolve(detach()).catch(this.#warn); }
        catch (error) { this.#warn(error); }
      }
    };

    const drain = async () => {
      startup.abort(new Error('agent owner disposed'));
      // launch owns rollback until it has successfully returned its handle.
      if (!handle) await ready.promise;
      try {
        await handle?.dispose();
      } finally {
        unlink();
      }
    };
    const stop = ()                => {
      if (!closing) {
        const done = Promise.withResolvers      ();
        closing = done.promise;
        // An abort listener may synchronously re-enter the disposer.
        void drain().then(done.resolve, done.reject);
      }
      return closing;
    };
    const follow            = (context, rawDispose) => {
      const host = context                      ;
      if (!host?.effect) return;
      const shutdown = () => released ? undefined : stop();
      // Cordis unloads sibling effects concurrently. Claim the child scope
      // under one effect so it remains usable while an active turn drains.
      const detach = host.effect(rawDispose ? function* () {
        yield rawDispose;
        yield shutdown;
      } : () => shutdown, 'streamAgent.agentLifetime');
      if (typeof detach === 'function') links.push(detach           );
    };

    this.#live.add(stop);
    try {
      try {
        follow(owner);
      } catch (error) {
        if (request.kind === 'data') await request.data.close?.();
        throw error;
      }
      const signal = request.signal
        ? AbortSignal.any([startup.signal, request.signal]) : startup.signal;
      handle = await launch({ ...request, signal }, follow);
    } finally {
      ready.resolve();
      if (!handle) unlink();
    }
    if (closing) {
      await closing;
      throw startup.signal.reason;
    }
    return { agent: handle.agent, dispose: stop };
  }

  dispose()                {
    if (!this.#closing) {
      const done = Promise.withResolvers      ();
      this.#closing = done.promise;
      const drains = [...this.#live].map(stop => stop());
      void Promise.allSettled(drains).then(results => {
        const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
        if (errors.length) done.reject(new AggregateError(errors, 'agent teardown failed'));
        else done.resolve();
      });
    }
    return this.#closing;
  }
}
