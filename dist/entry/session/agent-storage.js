             
                         
                
                  
                         
                         
                      
                      
                         
                              
import { detailString,           } from '../adapter-kit.js';
import { getService } from '../cordis-compat.js';
import { withEventCapture } from '../json-persistence.js';
import { debugTrace } from '../session-events.js';

                       
                   
                            
 
                
                 
                            
                               
                       
 
                       
                   
                                                    
 

function normalize(raw         )              {
  return raw !== null && typeof raw === 'object' && 'session' in raw ? (raw               ) : { session: raw };
}

function sessionId(request               )         {
  let id         ;
  switch (request.kind) {
    case 'create':
      id = request.sessionId;
      break;
    case 'resume':
      id = request.resumeSessionId;
      break;
    case 'data':
      id = (request.data.header                                )?.id;
      if (typeof id !== 'string' || !id) throw new Error('[stream-loop] createFromData: SessionData.header.id 缺失');
      break;
  }
  if (typeof id !== 'string' || !id.trim()) throw new Error('[stream-loop] sessionId must be a non-empty string');
  return id;
}

function seedOf(options                        )       {
  return {
    ...(options.meta === undefined ? {} : { meta: options.meta }),
    ...(options.seed === undefined ? {} : { seed: options.seed }),
    ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
  };
}

function alreadyExists(error         )          {
  return (error                            )?.code === 'EEXIST' || /already exists/i.test(detailString(error));
}

/** Owns the session handle from acquisition until agent disposal, including
 * failed or cancelled starts. Preparation is a separate rollback-only lease. */
export class AgentStorage {
           #deps                        ;
           #warn      ;
  #preparation              ;
  #stored                      ;
  #storedCount = 0;
  #data                  ;
  #fallback = false;
  #pending                ;
  #closing                ;

  constructor(deps                        , warn      ) {
    this.#deps = deps;
    this.#warn = warn;
  }

  async prepare(request               ) {
    if (request.kind === 'data') this.#data = request.data;
    const id = sessionId(request);
    request.signal?.throwIfAborted();
    const sessions = getService                     (this.#deps.ctx, 'sessions');
    if (typeof sessions?.prepare !== 'function') {
      throw new Error('[stream-loop] ctx.sessions.prepare 不可用：无法创建 agent（需要 dsh-session 服务族在位）');
    }
    const mode = await this.#dataMode(id, request);
    request.signal?.throwIfAborted();
    let seed                                ;
    if (mode && this.#data) {
      this.#preparation = normalize(sessions.prepare(this.#data, { mode }));
      seed = this.#data.snapshotEvents?.(0) ?? (this.#preparation.session                           )?.snapshotEvents?.(0);
    } else {
      seed = await this.#prepareLegacy(id, sessions, request);
    }
    const raw = this.#preparation .session;
    const session =
      this.#fallback && this.#stored
        ? withEventCapture(raw, { appendEvents: events => this.#mirror(events) }, this.#warn)
        : raw;
    return { id, sessions, raw, session, seed };
  }

  // SessionData.open requires a mounted backend. A memory-only service can
  // create a fresh session but cannot be used to reopen a persisted session.
  async #dataMode(id        , request               )                                            {
    if (request.kind === 'data') return request.mode;
    const service = getService                        (this.#deps.ctx, 'sessionData');
    if (!service) return;
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const canOpen = () =>
      typeof service.open === 'function' &&
      typeof getService                        (this.#deps.ctx, 'sessionPersistence')?.open === 'function';
    if (request.kind === 'create') {
      if (typeof service.create !== 'function') return;
      try {
        this.#data = await service.create(id, request.meta, {
          ...(request.seed === undefined ? {} : { seed: request.seed }),
          ...(request.inheritedEventCount === undefined ? {} : { inheritedEventCount: request.inheritedEventCount }),
          ...(request.parentSource === undefined ? {} : { parentSource: request.parentSource }),
          ...signal,
        });
        return 'create';
      } catch (error) {
        if (!alreadyExists(error) || !canOpen()) throw error;
        debugTrace('create.conflict.fallback-resume', { sessionId: id });
      }
    } else if (!canOpen()) return;
    request.signal?.throwIfAborted();
    this.#data = await service.open (id, { mode: 'write', ...signal });
    return 'restore';
  }

  #backend(id        , method                   )                                     {
    const host = getService                        (this.#deps.ctx, 'sessionPersistence');
    if (typeof host?.[method] === 'function') return host;
    const fallback = this.#deps.createFallbackPersistence?.(id);
    if (typeof fallback?.[method] !== 'function') return;
    this.#fallback = true;
    debugTrace('persistence.fallback.jsonl', { sessionId: id, method });
    return fallback;
  }

  async #prepareLegacy(
    id        ,
    sessions                     ,
    request               ,
  )                                          {
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const backend = this.#backend(id, request.kind === 'create' ? 'create' : 'open');
    const options = request.kind === 'create' ? seedOf(request) : {};
    if (request.kind === 'create') {
      this.#preparation = normalize(sessions.prepare(id, options));
      if (!backend) return options.seed;
      const view = this.#preparation.session               ;
      const count = request.inheritedEventCount;
      try {
        this.#stored = await backend.create(view.header, {
          ...(count === undefined ? {} : { inheritedEventCount: count }),
          ...signal,
        });
        return options.seed;
      } catch (error) {
        if (!alreadyExists(error) || typeof backend.open !== 'function') throw error;
        debugTrace('create.conflict.fallback-resume', { sessionId: id });
        this.rollbackPreparation();
      }
    }
    if (!backend) {
      throw new Error(
        '[stream-loop] cannot resume: session persistence is not configured（需要 dsh-session-persistence 后端，或启用本地 JSONL 持久化降级）',
      );
    }
    request.signal?.throwIfAborted();
    this.#stored = await backend.open(id, 'write', signal);
    const handle = this.#stored;
    if (!handle.read) throw new Error('会话存储缺少 read，无法恢复历史');
    const cold = await handle.read(0);
    const events = [...cold.events];
    this.#storedCount = events.length;
    this.#preparation = normalize(
      sessions.prepare(id, {
        ...options,
        seed: events,
        ...(handle.header === undefined ? {} : { meta: handle.header }),
        ...(handle.inheritedEventCount === undefined ? {} : { inheritedEventCount: handle.inheritedEventCount }),
        ...(cold.eventState === undefined ? {} : { eventState: cold.eventState }),
      }),
    );
    return events;
  }

  /** Flush any suffix added by host preparation before announcing the session. */
  async flushPrepared()                {
    if (this.#data) {
      await this.#data.flush?.();
      return;
    }
    if (!this.#stored) return;
    const raw = this.#preparation?.session                           ;
    const suffix = raw?.snapshotEvents?.(this.#storedCount) ?? [];
    if (!suffix.length) return;
    if (!this.#stored.append) throw new Error('会话存储缺少 append，无法保存恢复后的新增事件');
    await this.#stored.append(suffix);
    this.#storedCount += suffix.length;
    debugTrace('resume.suffix.flushed', { count: suffix.length });
  }

  #mirror(events                    )       {
    if (this.#closing) throw new Error('session storage closing');
    const append = async () => {
      if (!this.#stored?.append) throw new Error('会话存储缺少 append');
      await this.#stored.append(events);
    };
    const write = this.#pending ? this.#pending.then(append) : append();
    const settled = write.catch(error => this.#warn('[stream-loop] 会话事件落盘失败（内存事实保留）', error));
    this.#pending = settled;
    void settled.then(() => {
      if (this.#pending === settled) this.#pending = undefined;
    });
  }

  rollbackPreparation()       {
    const preparation = this.#preparation;
    this.#preparation = undefined;
    preparation?.[Symbol.dispose]?.();
  }

  close()                {
    return (this.#closing ??= this.#close());
  }

  async #close()                {
    try {
      await this.#pending;
    } finally {
      if (this.#stored) await this.#stored.close();
      else await this.#data?.close?.();
    }
  }
}
