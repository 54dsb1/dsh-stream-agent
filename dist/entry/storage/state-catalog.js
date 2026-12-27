import { createHash, randomUUID } from 'node:crypto';
import { LocalConflictError } from './local-files.js';
import { StateStore, parseHandle, formatHandle } from '../../kernel/state.js';
                                                    
import { EntryLedger, DurableBlobSink, bytesToB64, b64ToBytes } from '../adapter-kit.js';
                                                    
import { JsonFileKvUnit } from '../json-persistence.js';

                                      
                                                
                 
                                                           
               
                                                    
                
                                                   
                            
 
                                
                                 
 
                               
              
                  
                  
                       
 

// The initial revision is undefined. A legacy directory without a generation
// marker is distinct from a genuinely empty store.
                                                 

function refOf(handle        )                {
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
export function snapshotOf(store            )                {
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

function sha256Hex(bytes            )         {
  return createHash('sha256').update(bytes).digest('hex');
}

function generation(marker         )                     {
  const gen = (marker                            )?.gen;
  return typeof gen === 'string' ? gen : undefined;
}

export function readCatalog(
  table                         ,
  ledger             ,
)                                                         {
  const count = (table.__count__                               )?.n;
  const marker = table.__gen__                                              ;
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
  const handles = active.map(([, value]) => value                       );
  const revision = gen ?? (rows.length || table.__count__ !== undefined ? null : undefined);
  return { snapshot: { handles }, revision };
}

/** A local commit atomically publishes the blob set, ordered handles and
 * generation. Host-backed stores retain their own storage protocol. */
export async function saveCatalog(unit            , snap               , expected          )                  {
  const gen = randomUUID();
  const marker = { gen, n: snap.handles.length };
  if (unit instanceof JsonFileKvUnit) {
    return unit.transaction(tx => {
      const current = tx.get('handles', '__gen__')                              ;
      const hasLegacy = tx.get('handles', '__count__') !== undefined || tx.get('handles', '1') !== undefined;
      const active = current === undefined ? (hasLegacy ? null : undefined) : generation(current);
      if ((current !== undefined && active === undefined) || active !== expected)
        throw new LocalConflictError(unit.file);
      const rows                          = {};
      let unchanged = typeof expected === 'string' && current?.n === marker.n;
      for (const [index, entry] of snap.handles.entries()) {
        const key = String(index + 1);
        const prev = tx.get('handles', key)                                                       ;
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
export function rebuildCatalog(source               , sink                 ) {
  let staged                                      = new Map();
  const next = new StateStore({
    write(key, data) {
      if (staged) staged.set(key, data);
      else sink.write(key, data);
    },
    read(key) {
      return staged?.get(key) ?? sink.read(key);
    },
  });
  const mismatches           = [];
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
  const report               = { ok: !mismatches.length, rebuilt, skipped, mismatches };
  if (report.ok) {
    for (const [key, bytes] of staged) {
      const prev = sink.read(key);
      if (!prev || !Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(prev)) sink.write(key, bytes);
    }
  }
  staged = undefined;
  return { next, report };
}
