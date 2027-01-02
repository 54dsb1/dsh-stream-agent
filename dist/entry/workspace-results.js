import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
                                                          
                                                     
import {
  countLines, renderStoredResult, storeFileName, utf8Bytes,                         
} from '../kernel/result-store.js';
                                                               
import { observationKey, RESULT_STORE_BLOCKS_MAX, RESULT_STORE_BLOCK_CACHE_MAX_BYTES } from './tool-results.js';

                 
                                                     
                                              
 

                  
               
                
              
                  
                       
                       
                                            
 

function createExclusive(file        , text        )          {
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error                         ).code === 'EEXIST') return false;
    throw error;
  }
}

// A workspace may contain a symlink or junction at an otherwise valid store path.
function directory(root        , dir        , create         )         {
  const rel = relative(root, resolve(root, dir));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Invalid result directory');
  let path = root;
  for (const part of rel.split(sep)) {
    path = join(path, part);
    if (create) {
      try { mkdirSync(path); }
      catch (error) { if ((error                         ).code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Expected a local result directory');
  }
  if (create && dirname(path) !== root) createExclusive(join(dirname(path), '.gitignore'), '*\n');
  return path;
}

/** Idempotent per workspace and observation. Retain small references after evicting preview bytes. */
export class WorkspaceResults {
           #hooks       ;
           #entries = new Map                ();
  #bytes = 0;
  #root         ;
  #skipNoted = false;

  constructor(hooks       ) { this.#hooks = hooks; }

  store(cmd           , handle        , obs                                      ,
    cfg                    , root                    , native         ,
    render                            = renderStoredResult)                {
    if (!cfg.enabled || cfg.thresholdChars <= 0 || !handle) return null;
    if (this.#root !== root) {
      this.#root = root;
      this.#entries.clear();
      this.#bytes = 0;
    }
    const cached = this.#entries.get(handle);
    const source = { cmdId: cmd.id, tool: cmd.name };
    if (cached) {
      if (cached.preview) return cached.preview.text;
      try {
        if (!root || directory(root, cfg.dir, false) !== dirname(cached.file)
          || !lstatSync(cached.file).isFile()) throw Error('Missing local result');
        return this.#render(handle, cached, readFileSync(cached.file, 'utf8'), render);
      } catch {
        this.#entries.delete(handle);
        this.#hooks.log('plugin:tf-agent/cache', {cause:'result-store-reread-failed', ...source, store:cached.store});
        return null;
      }
    }

    const raw = obs.contentOf(handle);
    if (raw === null || raw.length <= cfg.thresholdChars) return null;
    if (!root) {
      if (!this.#skipNoted) {
        this.#skipNoted = true;
        this.#hooks.log('plugin:tf-agent/note', {
          note:'result-store-skipped', level:'debug', reason:'no-project-dir', ...source, chars:raw.length,
        });
      }
      return null;
    }

    let name = storeFileName(handle);
    try {
      const dir = directory(resolve(root), cfg.dir, true);
      // Handles are local to a session. A second session can use the same call ID.
      if (!createExclusive(join(dir, name), raw)) {
        name = storeFileName(handle + '-' + randomUUID());
        if (!createExclusive(join(dir, name), raw)) throw Error('Result file already exists');
      }
      const { previewLines, previewChars } = cfg;
      const store = cfg.dir + '/' + name;
      const entry = { file:join(dir, name), store, key:native ? cmd.id : observationKey(cmd), native, previewLines, previewChars };
      this.#hooks.log('plugin:tf-agent/cache', {
        cause:'tool-result-stored', ...source, store, lines:countLines(raw), bytes:utf8Bytes(raw),
        chars:raw.length, previewLines, previewChars,
      });
      this.#entries.set(handle, entry);
      if (this.#entries.size > RESULT_STORE_BLOCKS_MAX) {
        const oldest = this.#entries.keys().next().value ;
        this.#bytes -= this.#entries.get(oldest)?.preview?.bytes ?? 0;
        this.#entries.delete(oldest);
        this.#hooks.log('plugin:tf-agent/cache', {cause:'result-store-block-evict', handle:oldest, kept:RESULT_STORE_BLOCKS_MAX});
      }
      return this.#render(handle, entry, raw, render);
    } catch (error) {
      this.#hooks.log('plugin:tf-agent/fault', {
        fault:'result-store-failed', ...source, dir:cfg.dir,
        detail:(error instanceof Error ? error.message : String(error)).slice(0,200),
      });
      this.#hooks.warn('[stream-loop] 工具结果落盘失败（已降级为头尾裁剪） ' + cfg.dir + '/' + name, error);
      return null;
    }
  }

  #render(handle        , entry        , raw        , render                           )         {
    const text = render({ ...entry, handle, text:raw });
    const bytes = utf8Bytes(text);
    if (bytes > RESULT_STORE_BLOCK_CACHE_MAX_BYTES) return text;
    for (const previous of this.#entries.values()) {
      if (this.#bytes + bytes <= RESULT_STORE_BLOCK_CACHE_MAX_BYTES) break;
      if (!previous.preview) continue;
      this.#bytes -= previous.preview.bytes;
      previous.preview = undefined;
    }
    entry.preview = { text, bytes };
    this.#bytes += bytes;
    return text;
  }
}
