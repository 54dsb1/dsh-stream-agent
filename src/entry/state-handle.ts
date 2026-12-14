// entry/state-handle.ts —— 状态服务（M1 适配，分派 07）
//
// 职责（07 号任务书）：kernel/state 的 StateStore 经 ctx.provide 提供为 Cordis 服务
// `ctx.state`；BlobSink 接 DSH storage（adapter-kit.DurableBlobSink：内存覆盖读 + 写回后
// 异步持久，内核同步语义不变）；resume 时从持久层快照重建句柄目录——重放编排在本层，
// 确定性由内核内容寻址保证（同内容 → 同 hash → 同版本，重放结果逐字节可验证）。
// 本 entry 只做"翻译"（快照格式 + 重放校验），无业务逻辑。
//
// fail-open（红线 5）：storage 不可用 → 内存实现降级 + 告警（durable=false），服务照常提供。

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { StateStore, parseHandle, formatHandle } from '../kernel/state.ts';
import type { PutRef } from '../kernel/state.ts';
import { makeWarn, EntryLedger, DurableBlobSink, bytesToB64, b64ToBytes, hydrateFromUnit, openKvUnit } from './adapter-kit.ts';
import { asPluginEffect, getService } from './cordis-compat.ts';
import type { HostCtxLike, StorageLike, KvUnitLike } from './adapter-kit.ts';
import { JsonFileKvUnit, resolveStateDir, safeFileName } from './json-persistence.ts';

export interface HandleSnapshotEntry {
  /** 形如 file:src/app.ts@v3（formatHandle 产物）。 */
  handle: string;
  /** 内容 sha256（StateHandle.hash 原样；resume 重放后逐字节校验完整性）。 */
  hash: string;
  /** 原写入是否为字符串（内核 get 的 string/bytes 双形态必须保真还原）。 */
  text: boolean;
  /** 内容 base64；取不到内容的句柄记 null（resume 时跳过并如实报告）。 */
  contentB64: string | null;
}
export interface StateSnapshot {
  handles: HandleSnapshotEntry[];
}
export interface ResumeReport {
  ok: boolean;
  rebuilt: number;
  skipped: number;
  mismatches: string[];
}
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

/** 句柄字符串 → 内核 put 的 ref（重放用；解析失败抛 UnknownHandleError → 上层计入 mismatches）。 */
function refOf(handle: string): PutRef | null {
  const parsed = parseHandle(handle);
  if (parsed.kind === 'file') return { kind: 'file', path: parsed.path };
  if (parsed.kind === 'obs') {
    const colon = parsed.path.indexOf(':');
    if (colon <= 0) return null;
    return { kind: 'obs', tool: parsed.path.slice(0, colon), callId: parsed.path.slice(colon + 1) };
  }
  return {}; // blob：path 由 put 从 hash 自动生成
}

/** store → 快照（内容取不到的句柄记 null，resume 时跳过并如实报告）。 */
function snapshotOf(store: StateStore): StateSnapshot {
  const handles = store.handles().map((h) => {
    try {
      const content = store.get(h);
      const text = typeof content === 'string';
      const bytes = text ? new TextEncoder().encode(content) : content;
      return { handle: formatHandle(h), hash: h.hash, text, contentB64: bytesToB64(bytes) };
    } catch {
      return { handle: formatHandle(h), hash: h.hash, text: false, contentB64: null };
    }
  });
  return { handles };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export const name = 'stream-agent-state';
export const inject = ['storage'];

export default function apply(ctx: HostCtxLike, config: StateHandleConfig = {}): { service: StateService; dispose: () => Promise<void> } {
  const warn = makeWarn(ctx, 'state-handle');
  const ledger = new EntryLedger();
  const sink = new DurableBlobSink(warn, (kind, data) => ledger.push(kind, data));
  let store = new StateStore(sink);
  let unit: KvUnitLike | undefined;

  const service: StateService = {
    get store() {
      return store;
    },
    get sink() {
      return sink;
    },
    get durable() {
      return sink.attached;
    },
    snapshot: () => snapshotOf(store),
    async persist(): Promise<StateSnapshot> {
      const snap = snapshotOf(store);
      if (unit === undefined) return snap; // 内存降级：无处可写，快照照常返回
      // 0.6.1 审计 P2：逐条写 + 计数哨兵在写入中途失败会留下"新前段 + 旧后段"混合代，
      // 旧计数仍能切出一份自洽但混杂的目录。给每条记录打代际标记，最后写 __gen__；
      // load 只收与 __gen__ 同代的记录，数量对不上就判不可用（fail-closed，不静默混用）。
      const gen = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      let seq = 0;
      for (const entry of snap.handles) await unit.putRecord('handles', String(++seq), { ...entry, gen });
      // 0.6.0 审查 P2：KvUnit 无删除面——写一个计数哨兵，load 只取前 n 条。
      // 否则 store 变小时旧的 n+1… 键仍留在表里，resume 会把已淘汰句柄"复活"。
      await unit.putRecord('handles', '__count__', { n: snap.handles.length, gen });
      await unit.putRecord('handles', '__gen__', { gen, n: snap.handles.length });
      ledger.push('persist-catalog', { handles: snap.handles.length });
      return snap;
    },
    async load(): Promise<StateSnapshot | null> {
      if (unit === undefined) return null;
      const all = await unit.loadAll();
      const table = all.tables['handles'] ?? {};
      const countRaw = (table['__count__'] as { n?: unknown } | undefined)?.n;
      const genRaw = (table['__gen__'] as { gen?: unknown; n?: unknown } | undefined);
      const gen = typeof genRaw?.gen === 'string' ? genRaw.gen : undefined;
      const ordered = Object.entries(table)
        .filter(([key]) => /^\d+$/.test(key)) // 哨兵与非序号键不参与句柄目录
        .sort((a, b) => Number(a[0]) - Number(b[0])) // 表键为序号；磁盘序是字典序，须数值排序
        .map(([, value]) => value as HandleSnapshotEntry & { gen?: string });
      if (gen !== undefined) {
        const sameGen = ordered.filter((e) => e.gen === gen);
        const expected = typeof genRaw?.n === 'number' ? genRaw.n : sameGen.length;
        // 写入中途失败：同代条目数少于哨兵 → 目录是混杂/截断的，宁可判不可得。
        if (sameGen.length !== expected) {
          ledger.push('resume-unavailable', { reason: 'generation-mismatch', expected, found: sameGen.length });
          return null;
        }
        return { handles: sameGen };
      }
      return {
        handles: typeof countRaw === 'number' && Number.isInteger(countRaw) && countRaw >= 0
          ? ordered.slice(0, countRaw)
          : ordered,
      };
    },
    async resume(snap?: StateSnapshot): Promise<ResumeReport> {
      const source = snap ?? (await service.load());
      if (source === null || source === undefined) {
        ledger.push('resume-unavailable', {});
        warn('resume 快照不可得（storage 未接驳或为空）：保留原 store');
        return { ok: false, rebuilt: 0, skipped: 0, mismatches: ['持久层快照不可得'] };
      }
      const mismatches: string[] = [];
      const next = new StateStore(sink);
      let rebuilt = 0;
      let skipped = 0;
      for (const entry of source.handles) {
        if (entry.contentB64 === null) {
          skipped += 1;
          continue;
        }
        try {
          const ref = refOf(entry.handle);
          if (ref === null) throw new Error('ref 解析失败');
          const bytes = b64ToBytes(entry.contentB64);
          // 内容完整性：快照 hash 与重放内容、内核寻址结果三方对上才收
          if (sha256Hex(bytes) !== entry.hash) throw new Error('内容 hash 与快照不符');
          const rebuiltHandle = next.put(entry.text ? new TextDecoder().decode(bytes) : bytes, ref);
          if (rebuiltHandle.hash !== entry.hash) throw new Error(`内核寻址 hash 不符（${rebuiltHandle.hash.slice(0, 8)}…）`);
          if (formatHandle(rebuiltHandle) !== entry.handle) throw new Error(`重建为 ${formatHandle(rebuiltHandle)}`);
          rebuilt += 1;
        } catch (error) {
          mismatches.push(`${entry.handle}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const report: ResumeReport = { ok: mismatches.length === 0, rebuilt, skipped, mismatches };
      if (report.ok) {
        store = next; // 全部对上才切换（fail-closed：不许半重建状态静默生效）
        ledger.push('resume', { rebuilt, skipped });
      } else {
        ledger.push('resume-mismatch', { ...report });
        warn('resume 重建校验失败：保留原 store，报告 mismatches', report);
      }
      return report;
    },
    flush: () => sink.flush(),
  };

  // storage 异步接驳（open → 水合 → attach）；宿主 backend 缺位 → 本地文件 KvUnit 兜底
  // （修复限制 3，durable 不再是易失内存）；连本地兜底也失败才降级内存（fail-open，不静默）
  const storage = getService<StorageLike>(ctx, 'storage');
  // 0.3.0-rc.2（dsh-storage UNIT_NAME_RE=/^[a-z][a-z0-9_]*$/）：旧默认名 tfAgentState 含大写，
  // 宿主 json backend 拒开（malformed-medium: invalid unit name）→ 每次都静默降级本地文件。
  // 新默认名合法，宿主 storage 真正接驳；本地兜底仍保留给无 storage-json 的极简 profile。
  const unitName = config.unit ?? 'tf_agent_state';
  openKvUnit(storage, unitName, ['blobs', 'handles'])
    .catch(() => undefined) // 宿主 storage 异常 → 走本地兜底，最终降级由下级 catch 统一记账
    .then(async (opened) => {
      if (opened === undefined && config.localFallback !== false) {
        // 修复限制 3：本地 JSON 文件 KvUnit（JsonFileKvUnit 构造即做可写性探针，失败抛错）
        const localDir = join(resolveStateDir(config.stateDir), 'storage');
        // 旧默认名的本地兜底文件（tfAgentState.json）迁入新名文件，避免升级后丢句柄目录。
        if (unitName === 'tf_agent_state') {
          const legacy = join(localDir, 'tfAgentState.json');
          const current = join(localDir, 'tf_agent_state.json');
          if (!existsSync(current) && existsSync(legacy)) {
            try {
              copyFileSync(legacy, current);
              warn(`已迁入旧版本地 KvUnit（${legacy} → ${current}）`);
            } catch (error) {
              warn('旧版本地 KvUnit 迁移失败（按新文件打开）', error);
            }
          }
        }
        const local = new JsonFileKvUnit(localDir, unitName, warn);
        await local.putRecord('blobs', '__open_probe__', { at: Date.now() });
        sink.attach(local, await hydrateFromUnit(local));
        unit = local;
        ledger.push('storage-local-fallback', { unit: unitName, file: local.file });
        warn(`宿主 storage backend "json" 不可用，降级本地文件 KvUnit（${local.file}；durable，跨会话 resume 可用）`);
        return;
      }
      if (opened === undefined) throw new Error('storage backend "json" 不可用或无 kv facet（本地兜底已关闭或失败）');
      sink.attach(opened, await hydrateFromUnit(opened));
      unit = opened;
      ledger.push('storage-attached', { unit: unitName });
    })
    .catch((error) => {
      ledger.push('storage-degraded', { error: String(error) });
      warn('storage 接驳失败（宿主与本地兜底均不可用），降级内存 BlobSink（服务照常提供）', error);
    });

  if (typeof ctx.provide !== 'function') throw new Error('[state-handle] ctx.provide 不可用：无法提供服务 ctx.state');
  ctx.provide('state', service);
  if (config.announce === true) console.error('[state-handle] mounted: provide(state)（storage 异步接驳中，降级与否见后续告警）');

  // 0.3.0-rc.2：本 entry 同时登记 ctx.effect(dispose) 并返回 asPluginEffect({dispose})；
  // Cordis 注销时两条路径各调一次 → 第二次 persist 撞上已 close 的 unit（启动日志噪音级别
  // 的误报）。dispose 幂等化：同一次卸载只执行一遍。
  let disposing: Promise<void> | undefined;
  const dispose = (): Promise<void> => disposing ??= (async () => {
    // 0.6.1：dispose 必须可等待——旧实现 fire-and-forget，调用方 await 后立刻启动新会话
    // 时，第二次 persist 会与 load 竞争（混合代 → resume 不可得）。宿主可忽略返回值。
    await service.persist().catch((error) => {
      // 0.3.0-rc.2 宿主退出顺序：storage backend 可能与本 entry 并发 close；写了一半的
      // 新代因缺 __gen__ 哨兵不会被 load 采纳（旧代仍完整），按预期关闭不再报"落盘失败"。
      const detail = error instanceof Error ? error.message : String(error);
      if (/is closed/i.test(detail)) {
        ledger.push('persist-skipped-closed', { unit: unitName });
        return;
      }
      warn('句柄目录落盘失败（内存事实不丢）', error);
    });
    await sink.flush().catch(() => {});
    await unit?.close().catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      if (!/is closed/i.test(detail)) warn('storage unit 关闭失败', error);
    });
  })();
  ctx.effect?.(() => dispose, 'stateHandle.provide(state)');
  return asPluginEffect({ service, dispose });
}
