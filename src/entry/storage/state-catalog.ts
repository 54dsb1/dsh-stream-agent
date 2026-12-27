import { createHash, randomUUID } from 'node:crypto';
import { LocalConflictError } from './local-files.ts';
import { StateStore, parseHandle, formatHandle } from '../../kernel/state.ts';
import type { PutRef } from '../../kernel/state.ts';
import { EntryLedger, DurableBlobSink, bytesToB64, b64ToBytes } from '../adapter-kit.ts';
import type { KvUnitLike } from '../adapter-kit.ts';
import { JsonFileKvUnit } from '../json-persistence.ts';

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

// The initial revision is undefined. A legacy directory without a generation
// marker is distinct from a genuinely empty store.
export type Revision = string | null | undefined;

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
export function snapshotOf(store: StateStore): StateSnapshot {
  const handles = store.handles().map(h => {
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

function generation(marker: unknown): string | undefined {
  const gen = (marker as { gen?: unknown } | null)?.gen;
  return typeof gen === 'string' ? gen : undefined;
}

export function readCatalog(
  table: Record<string, unknown>,
  ledger: EntryLedger,
): { snapshot: StateSnapshot; revision: Revision } | null {
  const count = (table.__count__ as { n?: unknown } | undefined)?.n;
  const marker = table.__gen__ as { gen?: unknown; n?: unknown } | undefined;
  const gen = generation(marker);
  const rows = Object.entries(table)
    .filter(([key]) => /^[1-9]\d*$/.test(key))
    .sort(([a], [b]) => Number(a) - Number(b));
  const active =
    gen === undefined
      ? typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
        ? rows.slice(0, count)
        : rows
      : rows.filter(([, entry]) => generation(entry) === gen);
  const expected = marker?.n ?? active.length;
  if (
    (marker !== undefined && gen === undefined) ||
    expected !== active.length ||
    active.some(([key, row], i) => Number(key) !== i + 1 || !row || typeof row !== 'object')
  ) {
    ledger.push('resume-unavailable', { reason: 'generation-mismatch', expected, found: active.length });
    return null;
  }
  const handles = active.map(([, value]) => value as HandleSnapshotEntry);
  const revision = gen ?? (rows.length || table.__count__ !== undefined ? null : undefined);
  return { snapshot: { handles }, revision };
}

/** A local commit atomically publishes the blob set, ordered handles and
 * generation. Host-backed stores retain their own storage protocol. */
export async function saveCatalog(unit: KvUnitLike, snap: StateSnapshot, expected: Revision): Promise<string> {
  const gen = randomUUID();
  const marker = { gen, n: snap.handles.length };
  if (unit instanceof JsonFileKvUnit) {
    return unit.transaction(tx => {
      const current = tx.get('handles', '__gen__') as { n?: number } | undefined;
      const hasLegacy = tx.get('handles', '__count__') !== undefined || tx.get('handles', '1') !== undefined;
      const active = current === undefined ? (hasLegacy ? null : undefined) : generation(current);
      if ((current !== undefined && active === undefined) || active !== expected)
        throw new LocalConflictError(unit.file);
      const rows: Record<string, unknown> = {};
      let unchanged = typeof expected === 'string' && current?.n === marker.n;
      for (const [index, entry] of snap.handles.entries()) {
        const key = String(index + 1);
        const prev = tx.get('handles', key) as (HandleSnapshotEntry & { gen: string }) | undefined;
        unchanged &&=
          prev?.gen === expected &&
          prev !== undefined &&
          prev.handle === entry.handle &&
          prev.hash === entry.hash &&
          prev.text === entry.text &&
          prev.contentB64 === entry.contentB64;
        if (entry.contentB64 !== null) tx.put('blobs', entry.hash, { b64: entry.contentB64 });
        rows[key] = { ...entry, gen };
      }
      if (unchanged && typeof expected === 'string') return expected;
      tx.replaceTable('handles', { ...rows, __count__: marker, __gen__: marker });
      return gen;
    });
  }
  // Host KV backends with only per-record writes use the final marker as commit.
  let seq = 0;
  for (const entry of snap.handles) await unit.putRecord('handles', String(++seq), { ...entry, gen });
  await unit.putRecord('handles', '__count__', marker);
  await unit.putRecord('handles', '__gen__', marker);
  return gen;
}

/** Stage blob writes until all versions and hashes match. Rejected snapshots
 * must not change the live sink, even if the earlier entries were valid. */
export function rebuildCatalog(source: StateSnapshot, sink: DurableBlobSink) {
  let staged: Map<string, Uint8Array> | undefined = new Map();
  const next = new StateStore({
    write(key, data) {
      if (staged) staged.set(key, data);
      else sink.write(key, data);
    },
    read(key) {
      return staged?.get(key) ?? sink.read(key);
    },
  });
  const mismatches: string[] = [];
  let rebuilt = 0,
    skipped = 0;
  for (const entry of source.handles) {
    if (entry?.contentB64 === null) {
      skipped++;
      continue;
    }
    try {
      const ref = refOf(entry.handle);
      if (ref === null) throw new Error('ref 解析失败');
      const bytes = b64ToBytes(entry.contentB64);
      if (sha256Hex(bytes) !== entry.hash) throw new Error('内容 hash 与快照不符');
      const handle = next.put(entry.text ? new TextDecoder().decode(bytes) : bytes, ref);
      if (handle.hash !== entry.hash) throw new Error('内核寻址 hash 不符');
      if (formatHandle(handle) !== entry.handle) throw new Error(`重建为 ${formatHandle(handle)}`);
      rebuilt++;
    } catch (error) {
      mismatches.push(`${entry?.handle}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const report: ResumeReport = { ok: !mismatches.length, rebuilt, skipped, mismatches };
  if (report.ok) {
    for (const [key, bytes] of staged) {
      const prev = sink.read(key);
      if (!prev || !Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(prev)) sink.write(key, bytes);
    }
  }
  staged = undefined;
  return { next, report };
}
