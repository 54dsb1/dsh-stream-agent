import { nextDriverSeq,                    } from '../driver/journal.js';
                                                            
                                                                                                     
                                                        
                                                                
                                                                           

// Retrieve observed spans under the per-turn budget, deferring excess work.

                        
                                  
                                    
                            
                                    
                                       
                                  
                                  
                                         
 

export class PeekExecutor {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  resolveDeferredPeeks()       {
    const { dispatch } = this.#deps;
    const deferred = dispatch.deferredPeeks;
    dispatch.deferredPeeks = [];
    for (const rec of deferred) {
      if (rec.status === 'dispatched') this.retrievePeek(rec, false);
    }
  }

  retrievePeek(rec               , allowDeferral         )       {
    const { journal, settings, frame, counters, timeline, dispatch, bindings, delivery } = this.#deps;
    const { cmd } = rec;
    const { id, name, attrs } = cmd;
    const handle = attrs['handle'] ?? '';
    const { fresh, staleLine } = bindings.filterFreshHandles(settings.obs.resolveHandleRef(handle));
    const result =
      staleLine !== null
        ? { status: 'ok'         , output: staleLine, detail: 'peek-stale', handle, log: { status: 'peek-stale' } }
        : settings.peek.lookup({
            attrs,
            fresh,
            request: counters.requestCount,
            cap: settings.values.peekBudgetChars,
            projection: delivery.projectionSpecFor(cmd),
            defaultHead: settings.values.toolBatch.defaultHead,
          });
    if (
      result.status === 'failed' &&
      result.missing &&
      allowDeferral &&
      frame.stepCommandIds.some(key => {
        const other = dispatch.commands.get(key);
        return other && other.cmd.name !== 'tf-peek' && (other.status === 'pending' || other.status === 'dispatched');
      })
    ) {
      rec.detail = 'deferred: handle 未就绪，流末重试';
      dispatch.deferredPeeks.push(rec);
      journal.record({ seq: nextDriverSeq(), kind: 'command', id, name, status: 'dispatched', detail: rec.detail });
      return;
    }
    const { status, detail } = result;
    rec.status = status;
    rec.detail = detail;
    if (result.status === 'ok') {
      rec.output = result.output;
      if ('range' in result && result.range && settings.values.governance.enabled) {
        const { from, to } = result.range;
        const ref = result.handle;
        timeline.peekedHandles.add(ref);
        if (timeline.peekedHandles.size > 512) {
          const oldest = timeline.peekedHandles.values().next().value;
          if (oldest !== undefined) timeline.peekedHandles.delete(oldest);
        }
        if (timeline.governance.recordRetrieval(`tf-peek|${ref}|${from}-${to}`)) {
          journal.write('plugin:tf-agent/command', { event: 'reread-repeat', cmdId: id, handle: ref, from, to });
        }
      }
    }
    journal.record({
      seq: nextDriverSeq(),
      kind: 'command',
      id,
      name,
      status,
      detail,
      handle: result.status === 'ok' ? result.handle : undefined,
    });
    journal.write('plugin:tf-agent/command', {
      cmdId: id,
      name,
      status,
      handle,
      ...(result.status === 'ok' ? result.log : { detail }),
    });
  }
}
