import type { ChangeEntry } from '../../kernel/change-store.ts';
import type { StreamAgentFactoryDeps } from './agent-contracts.ts';
import {
  appendIntentRecord,
  intentFileOf,
  loadIntentRecords,
  pendingIntents,
  reconcilePendingIntents,
} from '../intent-log.ts';
import { appendLedgerRecord, createJsonlPersistence, ledgerFileOf } from '../json-persistence.ts';
import { sessionFileName } from '../storage/local-session.ts';
import { SingleStreamDriver } from '../single-stream-driver.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DriverPorts } from '../stream-contracts.ts';
import { LocalConflictError, updateSnapshot } from '../storage/local-files.ts';
import type { LoopHost, LoopWarning } from './loop-host.ts';

// Files owned by one driver. Only the serialized write intent number is
// authoritative. A different process may append records between two calls.
function intentPorts(file: string, sessionId: string): Partial<DriverPorts> {
  const commands = new Map<string, number>();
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

function checkRecovery(driver: SingleStreamDriver, file: string, sessionId: string, warning: LoopWarning): void {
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

function saveReceipt(dir: string, entry: ChangeEntry, warning: LoopWarning): void {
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

function restoreReceipts(dir: string, driver: SingleStreamDriver, warning: LoopWarning): void {
  try {
    if (!existsSync(dir)) return;
    const entries: ChangeEntry[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const file = join(dir, name);
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as ChangeEntry;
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

export function sessionJournal(host: LoopHost, sessionId: string) {
  const { config, stateRoot, warning } = host;
  const file = config.enableIntents !== false && sessionId ? intentFileOf(stateRoot, sessionId) : undefined;
  const dir = join(stateRoot, 'changes', sessionFileName(join(stateRoot, 'sessions'), sessionId || 'default'));
  const ports: Partial<DriverPorts> = file ? intentPorts(file, sessionId) : {};
  if (config.changeReceipts !== false) ports.onChangeReceipt = entry => saveReceipt(dir, entry, warning);
  return {
    ports,
    restore(driver: SingleStreamDriver) {
      if (config.changeReceipts !== false) restoreReceipts(dir, driver, warning);
      if (file && config.resumeIntentPolicy !== 'ignore') checkRecovery(driver, file, sessionId, warning);
    },
  };
}

export function fallbackStorage(
  host: LoopHost,
): Pick<StreamAgentFactoryDeps, 'createFallbackPersistence' | 'fallbackLedger'> {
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
