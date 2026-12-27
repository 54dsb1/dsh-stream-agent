import { LocalConflictError } from './storage/local-files.ts';
import { join } from 'node:path';
import { StateStore } from '../kernel/state.ts';
import { makeWarn, EntryLedger, DurableBlobSink, hydrateFromUnit, openKvUnit } from './adapter-kit.ts';
import { asPluginEffect, getService } from './cordis-compat.ts';
import type { HostCtxLike, StorageLike, KvUnitLike } from './adapter-kit.ts';
import { JsonFileKvUnit, resolveStateDir } from './json-persistence.ts';
import {
  readCatalog,
  rebuildCatalog,
  saveCatalog,
  snapshotOf,
  type Revision,
  type StateSnapshot,
  type ResumeReport,
} from './storage/state-catalog.ts';
import type { Warn } from './adapter-kit.ts';

// Cordis state service. The storage API is async, the kernel sees a sync sink.
export type { HandleSnapshotEntry, ResumeReport, StateSnapshot } from './storage/state-catalog.ts';

export interface StateService {
  readonly store: StateStore;
  readonly sink: DurableBlobSink;
  readonly durable: boolean;
  snapshot(): StateSnapshot;
  /** 快照落持久层（handles 表；dispose 时也会尽力执行一次）。 */
  persist(): Promise<StateSnapshot>;
  /** 从持久层读回快照；storage 不可用返回 null（调用方决定，不静默）。 */
  load(): Promise<StateSnapshot | null>;
  /** 重建句柄目录：缺省从持久层快照重放（内容寻址保证同 hash → 同版本）。 */
  resume(snap?: StateSnapshot): Promise<ResumeReport>;
  flush(): Promise<void>;
}

export interface StateHandleConfig {
  /** KvUnit 名（默认 'tf_agent_state'，须满足宿主 UNIT_NAME_RE=/^[a-z][a-z0-9_]*$/；
   *  后端固定 'json'，与 action-gate staging 同款接驳） */
  unit?: string;
  /** 装载自证横幅（排障用；preset/patch 激活对 CLI 静默，探针 A 惯例） */
  announce?: boolean;
  /** 修复限制 3：宿主缺 storage backend 'json' 时的本地文件 KvUnit 兜底（durable，resume 可用）。
   *  默认开启；false = 维持 v0.1 内存降级行为。 */
  localFallback?: boolean;
  /** 本地状态根目录（缺省 env STREAM_AGENT_STATE_DIR → $DSH_HOME/stream-agent → ~/.dsh-stream-agent，再拼 /storage） */
  stateDir?: string;
}

export const name = 'stream-agent-state';
export const inject = ['storage'];

class HandleService implements StateService {
  readonly #warn: Warn;
  readonly #ledger = new EntryLedger();
  readonly #loaded = new WeakMap<StateSnapshot, Revision>();
  readonly sink: DurableBlobSink;
  #store: StateStore;
  #unit?: KvUnitLike;
  #revision: Revision;
  #pending: Promise<void>;
  #disposing?: Promise<void>;

  constructor(ctx: HostCtxLike, config: StateHandleConfig) {
    this.#warn = makeWarn(ctx, 'state-handle');
    this.sink = new DurableBlobSink(this.#warn, (kind, data) => this.#ledger.push(kind, data));
    this.#store = new StateStore(this.sink);
    this.#pending = this.#attach(getService<StorageLike>(ctx, 'storage'), config).catch(error => {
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
  snapshot(): StateSnapshot {
    return snapshotOf(this.#store);
  }

  async #attach(storage: StorageLike | undefined, config: StateHandleConfig): Promise<void> {
    const name = config.unit ?? 'tf_agent_state';
    let unit: KvUnitLike | undefined;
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
  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#disposing) return Promise.reject(new Error('state service is closed'));
    const pending = this.#pending.then(operation);
    this.#pending = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  persist(): Promise<StateSnapshot> {
    const store = this.#store;
    const snap = this.snapshot();
    return this.#run(() => {
      if (this.#store !== store) throw new LocalConflictError('catalog changed while waiting for persist');
      return this.#save(snap);
    });
  }

  async #save(snap: StateSnapshot): Promise<StateSnapshot> {
    if (this.#unit) {
      this.#revision = await saveCatalog(this.#unit, snap, this.#revision);
      this.#ledger.push('persist-catalog', { handles: snap.handles.length });
    }
    return snap;
  }

  load(): Promise<StateSnapshot | null> {
    return this.#run(() => this.#load());
  }

  async #load(): Promise<StateSnapshot | null> {
    if (!this.#unit) return null;
    const { tables } = await this.#unit.loadAll();
    const result = readCatalog(tables.handles ?? {}, this.#ledger);
    if (!result) return null;
    this.#loaded.set(result.snapshot, result.revision);
    return result.snapshot;
  }

  resume(snap?: StateSnapshot): Promise<ResumeReport> {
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

  async flush(): Promise<void> {
    await this.#pending;
    await this.sink.flush();
  }

  dispose = (): Promise<void> => (this.#disposing ??= this.#close());

  async #close(): Promise<void> {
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
  ctx: HostCtxLike,
  config: StateHandleConfig = {},
): { service: StateService; dispose: () => Promise<void> } & (() => Promise<void>) {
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
