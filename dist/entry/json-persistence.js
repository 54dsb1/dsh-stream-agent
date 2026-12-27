// entry/json-persistence.ts —— 插件本地持久化兜底（修复已知限制 3 / 4）
//
// 职责：宿主缺 storage backend、缺 sessionPersistence、或 dsh-session 模块不可达
// （bundle 形态 bare import 解析不到宿主同一副本）时，使用 Node 内置文件系统和 SQLite 锁提供本地持久化：
//   ① JsonFileKvUnit      —— KvUnit 的本地 JSON 文件实现（state-handle 降级用：
//                            句柄目录 + blob 落盘，resume 可重建，不再是易失内存）；
//   ② createJsonlPersistence —— 会话事件 JSONL 持久化（AgentFactory.create/resume 的
//                            persistence 降级实现；headless 未挂 sessionPersistence 时
//                            跨会话 resume 真正可用）；
//   ③ FileLedgerFallback  —— plugin:tf-agent/* 台账的 JSONL 落点（bundle 形态 plugin
//                            record 通道降级时的可重放落点，不再是易失内存台账）；
//   ④ withEventCapture    —— 会话 append 代理：事件镜像进 ② 的 JSONL（仅降级路径用）。
//
// 纪律（与 adapter-kit 一致）：零 @deepseek-ai 依赖；fail-open（红线 5）——
// IO 失败向上抛错或走告警出口，绝不静默吞事实。

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { backupCorrupt, readTextIfPresent, synchronous, updateSnapshot } from './storage/local-files.js';
import { appendLog, readLog } from './storage/local-log.js';
                                                         
import { sessionFileName } from './storage/local-session.js';
import { safeFileName } from './storage/local-key.js';
export { safeFileName };
export { createJsonlPersistence,                                                } from './storage/local-session.js';

// ---------------------------------------------------------------------------
// 状态目录
// ---------------------------------------------------------------------------

/** 状态根目录解析：config 显式指定 → env STREAM_AGENT_STATE_DIR → env DSH_HOME → ~/.dsh-stream-agent
 *
 *  0.6.2（110 题归因 P2，ISSUE-6）：旧实现直接落到用户主目录，评测里**所有任务/所有运行
 *  共用**同一个状态文件（含与任务无关的桌面端 blob），跨运行污染只能靠
 *  `STREAM_AGENT_STATE_DIR` 人工指走。DSH_HOME 是宿主自己的运行根（评测 harness 可按 run
 *  清理/隔离），因此优先落在 `$DSH_HOME/stream-agent`；两者都没有时才回退主目录（桌面端
 *  常规安装的稳定位置）。子目录名固定，避免与宿主自己的 cordis.patch.yml 等文件混放。 */
export function resolveStateDir(configDir         )         {
  if (configDir !== undefined && configDir.trim() !== '') return configDir;
  const env = process.env.STREAM_AGENT_STATE_DIR;
  if (env !== undefined && env.trim() !== '') return env;
  const dshHome = process.env.DSH_HOME;
  if (dshHome !== undefined && dshHome.trim() !== '') return join(dshHome, 'stream-agent');
  return join(homedir(), '.dsh-stream-agent');
}

// ---------------------------------------------------------------------------
// ① KvUnit —— JSON 文件实现（镜像 adapter-kit.KvUnitLike）
// ---------------------------------------------------------------------------

                                       
                                      

function parseKv(text        )                     {
  const data = JSON.parse(text);
  const object = (v         ) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!object(data) || !object(data.tables) || !Object.values(data.tables).every(object)) {
    throw new SyntaxError('invalid KV tables');
  }
  return data;
}

function encodeKv(data                    )         {
  return JSON.stringify(data, (_key, value) => {
    if (
      value === undefined ||
      typeof value === 'function' ||
      typeof value === 'symbol' ||
      (typeof value === 'number' && !Number.isFinite(value))
    ) {
      throw new TypeError('invalid JSON value in KV transaction');
    }
    return value;
  });
}

/** All draft operations in one callback see each other's changes, across tables. */
                                    
                                           
                                                        
                                           
                                                      
 

function draft(tables        )                    {
  const tableOf = (name        ) => (Object.hasOwn(tables, name) ? tables[name] : undefined);
  const set = (records         , key        , value         ) => {
    // All keys, including "__proto__", are data.
    Object.defineProperty(records, key, { value, enumerable: true, configurable: true, writable: true });
  };
  return {
    get(table, key) {
      const row = tableOf(table);
      return row && Object.hasOwn(row, key) ? row[key] : undefined;
    },
    put(table, key, value) {
      let row = tableOf(table);
      if (!row) set(tables, table, (row = {}));
      set(row, key, value);
    },
    delete(table, key) {
      const row = tableOf(table);
      if (row && Object.hasOwn(row, key)) delete row[key];
    },
    replaceTable(table, records) {
      if (!records || typeof records !== 'object' || Array.isArray(records)) throw new TypeError('invalid KV table');
      set(tables, table, { ...records });
    },
  };
}

export class JsonFileKvUnit                       {
           #file        ;
  #closed = false;

  constructor(dir        , name        , warn      , legacyFile         ) {
    this.#file = join(dir, `${safeFileName(name)}.json`);
    const notice = updateSnapshot                                                  (this.#file, (text, path) => {
      if (text === undefined) {
        const legacy = legacyFile ? readTextIfPresent(legacyFile) : undefined;
        if (legacy !== undefined) {
          try {
            parseKv(legacy);
            return { text: legacy, value: { message: `已迁入旧版本地 KvUnit（${legacyFile} → ${path}）` } };
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            return { text: '{"tables":{}}', value: { message: `旧版 KvUnit 损坏，原件保留在 ${legacyFile}`, error } };
          }
        }
        return { text: '{"tables":{}}', value: undefined };
      }
      try {
        parseKv(text);
        return { value: undefined };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const backup = backupCorrupt(path);
        return {
          text: '{"tables":{}}',
          value: { message: `本地 KvUnit 文件损坏，已备份到 ${backup} 并按空库打开`, error },
        };
      }
    });
    if (notice) warn(notice.message, notice.error);
  }

  get file()         {
    return this.#file;
  }

  async loadAll()                                               {
    // A rename publishes a complete immutable version. A read needs no writer lock.
    return { tables: parseKv(readFileSync(this.#file, 'utf8')).tables, global: null };
  }

  /** No asynchronous gap between reading the latest version and committing it. */
  transaction   (change                              )    {
    if (this.#closed) throw new Error('kv unit closed');
    return updateSnapshot(this.#file, text => {
      if (text === undefined) throw new Error('kv unit disappeared');
      const data = parseKv(text);
      const value = synchronous(change(draft(data.tables)));
      return { value, text: encodeKv(data) };
    });
  }

  async putRecord(table        , key        , value         )                {
    this.transaction(tx => tx.put(table, key, value));
  }

  async replaceTable(table        , records         )                {
    this.transaction(tx => tx.replaceTable(table, records));
  }

  async close()                {
    this.#closed = true;
  }
}

// ---------------------------------------------------------------------------
// ③ plugin:tf-agent/* 台账 JSONL（bundle 形态 plugin record 通道降级落点）
// ---------------------------------------------------------------------------

                                     
                                                  
                                            
                
 

export function ledgerFileOf(stateDir        , sessionId        )         {
  return join(stateDir, 'ledger', sessionFileName(join(stateDir, 'sessions'), sessionId) + '.jsonl');
}

/** 追加一条台账记录（同步落盘；目录缺则建）。IO 失败向上抛——驱动器侧告警不静默。 */
export function appendLedgerRecord(file        , type        , data         )       {
  appendLog(file, JSON.stringify({ at: new Date().toISOString(), type, data }) + '\n');
}

/** 读回台账记录（resume 重放用；坏行跳过并计数，由调用方决定是否告警）。 */
export function loadLedgerRecords(file        )                                                                       {
  const text = readLog(file);
  if (text === undefined) return { records: [], skipped: 0 };
  const records                                         = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line)                                      ;
      if (typeof rec?.type === 'string') records.push({ type: rec.type, data: rec.data });
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

// ---------------------------------------------------------------------------
// ④ 会话事件捕获代理（仅降级持久化路径使用）
// ---------------------------------------------------------------------------

/**
 * 会话 append 代理：事件镜像进 JSONL，其余方法/属性原型链透传
 * （snapshotEvents / header / seq 等行为不变）。宿主 checkpoint 机制依赖
 * sessionPersistence 存在；降级路径没有它，事件捕获只能在这里做。
 */
export function withEventCapture(
  session         ,
  sink                                                    ,
  warn      ,
)          {
  if (session === null || typeof session !== 'object') return session;
  const target = session                                                                         ;
  if (typeof target.append !== 'function') return session;
  const append = (type        , data         , opts          ) => {
    const appended = target.append (type, data, opts);
    // 落盘对象：宿主返回的完整事件优先（保真 seq/type/data），拿不到事件对象则用最小形状
    const event =
      appended !== null && typeof appended === 'object'
        ? { type, data, ...(appended                           ) }
        : { type, data };
    try {
      sink.appendEvents([event]);
    } catch (error) {
      warn('会话事件镜像落盘失败（fail-open：内存事实不丢，本事件不再重试）', error);
    }
    return appended;
  };
  // Private class fields require the original host instance as receiver.
  const bound = new WeakMap                    ();
  return new Proxy(target, {
    get(host, key) {
      if (key === 'append') return append;
      const member = Reflect.get(host, key, host);
      if (typeof member !== 'function' || key === 'constructor') return member;
      if (!bound.has(member)) bound.set(member, member.bind(host));
      return bound.get(member);
    },
  });
}
