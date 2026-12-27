import { LocalConflictError } from './storage/local-files.js';
import { join } from 'node:path';
import { StateStore } from '../kernel/state.js';
import { makeWarn, EntryLedger, DurableBlobSink, hydrateFromUnit, openKvUnit } from './adapter-kit.js';
import { asPluginEffect, getService } from './cordis-compat.js';
                                                                             
import { JsonFileKvUnit, resolveStateDir } from './json-persistence.js';
import {
  readCatalog,
  rebuildCatalog,
  saveCatalog,
  snapshotOf,
                
                     
                    
} from './storage/state-catalog.js';
                                             

// Cordis state service. The storage API is async, the kernel sees a sync sink.
                                                                                                   

                               
                             
                                 
                            
                            
                                             
                                    
                                                
                                        
                                               
                                                      
                         
 

                                    
                                                                          
                                                
                
                                                    
                     
                                                                            
                                     
                          
                                                                                                          
                    
 

export const name = 'stream-agent-state';
export const inject = ['storage'];

class HandleService                         {
           #warn      ;
           #ledger = new EntryLedger();
           #loaded = new WeakMap                         ();
           sink                 ;
  #store            ;
  #unit             ;
  #revision          ;
  #pending               ;
  #disposing                ;

  constructor(ctx             , config                   ) {
    this.#warn = makeWarn(ctx, 'state-handle');
    this.sink = new DurableBlobSink(this.#warn, (kind, data) => this.#ledger.push(kind, data));
    this.#store = new StateStore(this.sink);
    this.#pending = this.#attach(getService             (ctx, 'storage'), config).catch(error => {
      this.#ledger.push('storage-degraded', { error: String(error) });
      this.#warn('storage 接驳失败，保留内存 BlobSink', error);
    });
  }

  get store() {
    return this.#store;
  }
  get durable() {
    return this.sink.attached;
  }
  snapshot()                {
    return snapshotOf(this.#store);
  }

  async #attach(storage                         , config                   )                {
    const name = config.unit ?? 'tf_agent_state';
    let unit                        ;
    try {
      unit = await openKvUnit(storage, name, ['blobs', 'handles']);
    } catch (error) {
      this.#warn('宿主 storage 打开失败', error);
    }
    if (!unit) {
      if (config.localFallback === false) throw new Error('storage backend "json" 不可用，本地兜底已关闭');
      const dir = join(resolveStateDir(config.stateDir), 'storage');
      const legacy = name === 'tf_agent_state' ? join(dir, 'tfAgentState.json') : undefined;
      const local = new JsonFileKvUnit(dir, name, this.#warn, legacy);
      // A write probe tests permissions. Merely opening the file never grants
      // permission to replace a catalog we have not successfully restored.
      await local.putRecord('blobs', '__open_probe__', { at: Date.now() });
      unit = local;
    }
    try {
      this.sink.attach(unit, await hydrateFromUnit(unit));
      this.#unit = unit;
    } catch (error) {
      await unit.close().catch(closeError => this.#warn('storage 初始化回滚失败', closeError));
      throw error;
    }
    if (unit instanceof JsonFileKvUnit) {
      this.#ledger.push('storage-local-fallback', { unit: name, file: unit.file });
      this.#warn(
        `宿主 storage backend "json" 不可用，降级本地文件 KvUnit（${unit.file}；durable，跨会话 resume 可用）`,
      );
    } else this.#ledger.push('storage-attached', { unit: name });
  }

  // Local callers and independent processes both serialize the full operation.
  // Never wait on this queue from inside a queued callback.
  #run   (operation                  )             {
    if (this.#disposing) return Promise.reject(new Error('state service is closed'));
    const pending = this.#pending.then(operation);
    this.#pending = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  persist()                         {
    const store = this.#store;
    const snap = this.snapshot();
    return this.#run(() => {
      if (this.#store !== store) throw new LocalConflictError('catalog changed while waiting for persist');
      return this.#save(snap);
    });
  }

  async #save(snap               )                         {
    if (this.#unit) {
      this.#revision = await saveCatalog(this.#unit, snap, this.#revision);
      this.#ledger.push('persist-catalog', { handles: snap.handles.length });
    }
    return snap;
  }

  load()                                {
    return this.#run(() => this.#load());
  }

  async #load()                                {
    if (!this.#unit) return null;
    const { tables } = await this.#unit.loadAll();
    const result = readCatalog(tables.handles ?? {}, this.#ledger);
    if (!result) return null;
    this.#loaded.set(result.snapshot, result.revision);
    return result.snapshot;
  }

  resume(snap                )                        {
    return this.#run(async () => {
      const source = snap ?? (await this.#load());
      if (!source) {
        this.#ledger.push('resume-unavailable', {});
        this.#warn('resume 快照不可得，保留原 store');
        return { ok: false, rebuilt: 0, skipped: 0, mismatches: ['持久层快照不可得'] };
      }
      const { next, report } = rebuildCatalog(source, this.sink);
      if (report.ok) {
        this.#store = next;
        if (this.#loaded.has(source)) this.#revision = this.#loaded.get(source);
        this.#ledger.push('resume', { rebuilt: report.rebuilt, skipped: report.skipped });
      } else {
        this.#ledger.push('resume-mismatch', { ...report });
        this.#warn('resume 重建校验失败，保留原 store', report);
      }
      return report;
    });
  }

  async flush()                {
    await this.#pending;
    await this.sink.flush();
  }

  dispose = ()                => (this.#disposing ??= this.#close());

  async #close()                {
    await this.#pending;
    try {
      // An unused service must never erase the previous session's catalog.
      if (this.#store.handles().length) await this.#save(this.snapshot());
    } catch (error) {
      if (!/is closed/i.test(String(error))) this.#warn('句柄目录落盘失败（内存事实不丢）', error);
    } finally {
      await this.sink.flush().catch(error => this.#warn('等待持久化写入失败', error));
      await this.#unit?.close().catch(error => {
        if (!/is closed/i.test(String(error))) this.#warn('storage unit 关闭失败', error);
      });
    }
  }
}

export default function apply(
  ctx             ,
  config                    = {},
)                                                                                  {
  if (typeof ctx.provide !== 'function') throw new Error('[state-handle] ctx.provide 不可用：无法提供服务 ctx.state');
  const service = new HandleService(ctx, config);
  const { dispose } = service;
  try {
    ctx.provide('state', service);
    ctx.effect?.(() => dispose, 'stateHandle.provide(state)');
    if (config.announce === true) console.error('[state-handle] mounted: provide(state)');
    return asPluginEffect({ service, dispose });
  } catch (error) {
    void dispose();
    throw error;
  }
}
