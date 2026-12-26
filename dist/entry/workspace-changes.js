// File receipts are session-owned. The driver receives outcomes, never raw snapshots.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import {
  ChangeStore, MAX_SNAPSHOT_BYTES, MISSING_REVISION, planRevert, receiptMetadata,
  samePath, snapshotReason, unifiedDiff,                  
} from '../kernel/change-store.js';
                                                     
                                                           

                       
                   
                                               
                                     
                          
                                             
 
                     
                      
               
                
                  
                    
 

const newId = () => randomUUID().replace(/-/g, '');
const encode = (text               ) => text === null ? null : Buffer.from(text).toString('base64');
const decode = (text               ) => text === null ? null : Buffer.from(text, 'base64').toString('utf8');

/** Hash in bounded chunks. A file above the snapshot limit needs only metadata. */
function facts(path        )            {
  let fd        ;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a regular file');
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error                         ).code !== 'ENOENT') throw error;
    return {text:null, hash:MISSING_REVISION, bytes:0, binary:false, tooLarge:false};
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    const digest = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(4096, stat.size + 1)));
    const pieces           = [];
    let bytes = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      bytes += n;
      digest.update(chunk.subarray(0,n));
      if (bytes <= MAX_SNAPSHOT_BYTES && stat.size <= MAX_SNAPSHOT_BYTES) {
        pieces.push(Buffer.from(chunk.subarray(0,n)));
      }
    }
    if (bytes !== stat.size) throw new Error('file changed while reading snapshot');
    const hash = digest.digest('hex');
    if (bytes > MAX_SNAPSHOT_BYTES) return {text:null, hash, bytes, tooLarge:true, binary:false};
    const data = Buffer.concat(pieces,bytes);
    let text                = null;
    if (!data.includes(0)) {
      // Preserve the BOM as part of the text. Re-encoding must produce the exact hashed bytes.
      try { text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(data); }
      catch { /* Invalid UTF-8 has no text snapshot. */ }
    }
    return {text, hash, bytes, binary:text === null, tooLarge:false};
  } finally { closeSync(fd); }
}

function snapshotError(entry             )                {
  if (!entry.snapshots) return null;
  for (const field of ['before', 'after']         ) {
    const encoded = entry.snapshots[field];
    const hash = encoded === null ? MISSING_REVISION
      : createHash('sha256').update(Buffer.from(encoded,'base64')).digest('hex');
    if (hash !== entry[`${field}Hash`]) return 'invalid_change_receipt: snapshot hash mismatch';
  }
  return null;
}

                                                                                              
const fail = (detail        )          => ({status:'failed',detail});
const success = (output        , detail = output)          => ({status:'ok',detail,output});

export class WorkspaceChanges {
           #files                ;
           #hooks             ;
           #store = new ChangeStore();
           #pending = new Map                                                              ();

  constructor(files                , hooks             ) {
    this.#files = files;
    this.#hooks = hooks;
  }

  capture(cmd           )       {
    const raw = cmd.attrs.path;
    if (!this.#hooks.enabled || !raw) return;
    try {
      const abs = this.#files.resolvePath(raw);
      const workspace = this.#files.root;
      const rel = relative(workspace,abs);
      this.#pending.set(cmd.id,{workspace,path:rel && !rel.startsWith('..') ? rel : abs,before:facts(abs)});
    } catch (error) {
      this.#hooks.warn(`变更前快照读取失败（${raw}）`,error);
    }
  }

  settle(cmd           , ok         )       {
    const pending = this.#pending.get(cmd.id);
    this.#pending.delete(cmd.id);
    if (!pending || !ok) return;
    const { workspace, path, before } = pending;
    try {
      if (!samePath(workspace,this.#files.root)) throw new Error('workspace changed');
      const after = facts(this.#files.resolvePath(path));
      const reason = before.tooLarge || after.tooLarge ? 'snapshot_too_large'
        : snapshotReason(before.text, after.text, { binary:before.binary || after.binary });
      const entry = this.#store.begin({
        id:newId(), workspace, path, commandId:cmd.id,
        operation:cmd.name === 'tf-write' ? 'write' : cmd.name === 'tf-edit' ? 'edit' : 'append',
        beforeHash:before.hash, afterHash:after.hash, beforeBytes:before.bytes, afterBytes:after.bytes,
        unavailableReason:reason,
        snapshots:reason ? undefined : {before:encode(before.text),after:encode(after.text)},
      });
      const result = this.#store.complete(entry.id,after.hash);
      if (!result.ok) throw new Error(result.reason);
      this.#publish(entry);
    } catch (error) {
      this.#hooks.warn(`变更回执结算失败（${path}）`,error);
    }
  }

  #publish(entry             )       {
    try { this.#hooks.receipt?.(entry); }
    catch (error) { this.#hooks.warn('回执持久化失败，内存记录仍有效', error); }
    const {id,path,operation,status,undoOf} = entry;
    this.#hooks.log({id,path,operation,status,canRevert:receiptMetadata(entry).canRevert,...(undoOf ? {undoOf} : {})});
  }

  load(entries                        ) {
    let loaded = 0;
    for (const entry of entries) {
      try {
        if (!samePath(entry.workspace,this.#files.root) || snapshotError(entry)) continue;
        this.#store.load(entry);
        loaded++;
      } catch { /* A bad receipt must not invalidate the remaining entries. */ }
    }
    return {loaded,rejected:entries.length-loaded};
  }

  execute(cmd           )          {
    if (cmd.name === 'tf-changes') {
      const path = cmd.attrs.path;
      const target = path && this.#files.resolvePath(path);
      const lines = this.#store.list().filter(m=>!target || samePath(this.#files.resolvePath(m.path),target))
        .map(m=>`${m.id} ${m.operation} ${m.path} status=${m.status} revert=${m.canRevert ? 'yes' : 'no('+m.unavailableReason+')'} expected=${m.expectedRevision}`);
      const text = lines.join('\n') || '（本会话没有变更回执——tf-write/tf-edit/tf-append 成功后自动登记）';
      return success(text, `${text.length} chars（变更回执目录）`);
    }
    const id = cmd.attrs.change ?? '';
    const entry = this.#store.get(id);
    if (!entry || !samePath(entry.workspace,this.#files.root)) return fail(`unknown-change: 回执 ${id} 不在本会话账本（先 tf-changes）`);
    const invalid = snapshotError(entry);
    if (invalid) return fail(invalid);
    if (cmd.name === 'tf-diff') {
      const meta = receiptMetadata(entry);
      if (!meta.canDiff || !entry.snapshots) return fail(meta.unavailableReason || 'invalid_change_receipt: snapshots missing');
      const text = unifiedDiff(decode(entry.snapshots.before),decode(entry.snapshots.after),entry.path)
        || '（该次变更前后内容一致，无差异）';
      return success(text, `${text.length} chars（快照 diff）`);
    }
    if (cmd.name !== 'tf-revert') return fail('unknown change command');
    try {
      return this.#revert(cmd,entry);
    } catch (error) {
      return fail(`revert-failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #revert(cmd           , entry             )          {
    const abs = this.#files.resolvePath(entry.path);
    const plan = planRevert(entry, cmd.attrs.expected ?? '', facts(abs).hash);
    if (!plan.ok) return fail(plan.reason);
    if (plan.before === null || !entry.snapshots) return fail('invalid_change_receipt: snapshots missing');
    const target = lstatSync(abs);
    if (!target.isFile()) return fail('revision_conflict: target is not a regular file');
    const undoId = newId();
    const tmp = `${abs}.tf-revert-${undoId}.tmp`;
    const fd = openSync(tmp,'wx',target.mode & 0o777);
    let committed = false;
    try {
      try { writeFileSync(fd,plan.before,'utf8'); } finally { closeSync(fd); }
      if (facts(abs).hash !== entry.afterHash) return fail('revision_conflict: file changed during restoration');
      renameSync(tmp,abs);
      committed = true;
    } finally {
      if (!committed) {
        try { unlinkSync(tmp); }
        catch (error) { this.#hooks.warn('回滚临时文件清理失败',error); }
      }
    }
    const restored = facts(abs);
    const undo = this.#store.begin({
      id:undoId, workspace:entry.workspace, path:entry.path, operation:'revert', commandId:cmd.id,
      beforeHash:entry.afterHash, afterHash:entry.beforeHash, beforeBytes:entry.afterBytes, afterBytes:entry.beforeBytes,
      unavailableReason:entry.unavailableReason, undoOf:entry.id,
      snapshots:{before:entry.snapshots.after,after:entry.snapshots.before},
    });
    const result = this.#store.complete(undoId,restored.hash);
    if (!result.ok) return fail(`revision_conflict: file changed before restoration（${result.reason}）`);
    this.#hooks.restored(entry.path,restored.hash);
    this.#publish(undo);
    return success(`reverted ${entry.path} → ${entry.beforeHash.slice(0,12)}（undo 回执 ${undoId}；原回执 ${entry.id}）`);
  }
}
