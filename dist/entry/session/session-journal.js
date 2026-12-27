                                                                
                                                                   
import {
  appendIntentRecord,
  intentFileOf,
  loadIntentRecords,
  pendingIntents,
  reconcilePendingIntents,
} from '../intent-log.js';
import { appendLedgerRecord, createJsonlPersistence, ledgerFileOf } from '../json-persistence.js';
import { sessionFileName } from '../storage/local-session.js';
import { SingleStreamDriver } from '../single-stream-driver.js';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
                                                          
import { LocalConflictError, updateSnapshot } from '../storage/local-files.js';
                                                            

// Files owned by one driver. Only the serialized write intent number is
// authoritative. A different process may append records between two calls.
function intentPorts(file        , sessionId        )                       {
  const commands = new Map                ();
  return {
    onIntent(event) {
      // If this append fails, a reused command ID must not close an older intent.
      commands.delete(event.cmdId);
      const seq = appendIntentRecord(file, {
        type: 'intent',
        seq: 0,
        at: new Date().toISOString(),
        sessionId,
        ...event,
      });
      commands.set(event.cmdId, seq);
    },
    onIntentReceipt({ cmdId, ok, detail }) {
      const intentSeq = commands.get(cmdId);
      if (intentSeq === undefined) throw new Error(`missing durable intent: ${cmdId}`);
      appendIntentRecord(file, {
        type: 'receipt',
        seq: 0,
        at: new Date().toISOString(),
        intentSeq,
        ok,
        detail,
      });
      commands.delete(cmdId);
    },
    reconcilePendingIntents(cause) {
      const acked = reconcilePendingIntents(file, cause, undefined, new Set(commands.values()));
      commands.clear();
      return { acked };
    },
  };
}

function checkRecovery(driver                    , file        , sessionId        , warning             )       {
  try {
    const { records, badLines } = loadIntentRecords(file);
    if (badLines) warning(`会话 ${sessionId} 的意图日志跳过 ${badLines} 行坏记录`);
    const pending = pendingIntents(records).filter(p => p.state === 'pending' && p.intent.sessionId === sessionId);
    if (!pending.length) return;
    const listing = pending
      .slice(0, 8)
      .map(({ intent: i }) => `${i.op} ${i.path} (cmd=${i.cmdId} fp=${i.fingerprint})`)
      .join('; ');
    driver.setResumeHalt(`${pending.length} 条写前意图无回执（${listing}${pending.length > 8 ? ' …' : ''}）`);
    warning(
      `会话 ${sessionId} 有 ${pending.length} 条写前意图无回执，已暂停恢复。请人工核对（dsh-stream-agent intents）`,
    );
  } catch (error) {
    warning('意图日志读取失败，本次会话无法核对历史写入', error);
  }
}

function saveReceipt(dir        , entry             , warning             )       {
  try {
    if (!/^[a-zA-Z0-9_-]+$/.test(entry.id)) throw new Error('invalid change id');
    const text = JSON.stringify(entry) + '\n';
    updateSnapshot(join(dir, `${entry.id}.json`), (current, file) => {
      if (current !== undefined && current !== text) throw new LocalConflictError(file);
      return { value: undefined, text };
    });
  } catch (error) {
    warning('变更回执落盘失败，内存中的回执仍可用', error);
  }
}

function restoreReceipts(dir        , driver                    , warning             )       {
  try {
    if (!existsSync(dir)) return;
    const entries                = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = join(dir, name);
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'))               ;
        if (raw?.version !== 1 || typeof raw.id !== 'string' || name !== raw.id + '.json') {
          throw new Error('invalid receipt format or file name');
        }
        entries.push(raw);
      } catch (error) {
        warning(`变更回执文件不可解析（已跳过）：${file}`, error);
      }
    }
    const { rejected } = driver.loadChangeReceipts(entries);
    if (rejected) warning(`${rejected} 条变更回执的工作区身份或快照哈希不符，已跳过`);
  } catch (error) {
    warning('变更回执加载失败，本会话从空账本开始', error);
  }
}

export function sessionJournal(host          , sessionId        ) {
  const { config, stateRoot, warning } = host;
  const file = config.enableIntents !== false && sessionId ? intentFileOf(stateRoot, sessionId) : undefined;
  const dir = join(stateRoot, 'changes', sessionFileName(join(stateRoot, 'sessions'), sessionId || 'default'));
  const ports                       = file ? intentPorts(file, sessionId) : {};
  if (config.changeReceipts !== false) ports.onChangeReceipt = entry => saveReceipt(dir, entry, warning);
  return {
    ports,
    restore(driver                    ) {
      if (config.changeReceipts !== false) restoreReceipts(dir, driver, warning);
      if (file && config.resumeIntentPolicy !== 'ignore') checkRecovery(driver, file, sessionId, warning);
    },
  };
}

export function fallbackStorage(
  host          ,
)                                                                               {
  if (host.config.persistFallback === false) return {};
  const { stateRoot, warning } = host;
  return {
    createFallbackPersistence: sessionId => createJsonlPersistence(join(stateRoot, 'sessions'), sessionId, warning),
    fallbackLedger(sessionId) {
      const file = ledgerFileOf(stateRoot, sessionId);
      return { file, appendRecord: (type, data) => appendLedgerRecord(file, type, data) };
    },
  };
}
