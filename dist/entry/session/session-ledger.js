import { loadLedgerRecords,                         } from '../json-persistence.js';
import { debugTrace } from '../session-events.js';
                                                                     
import { acquireHostModule } from './host-modules.js';

/** 从 seed 事件与本地台账文件收集 plugin:tf-agent/* 记录（resume 重放入口）。 */
export function collectTfAgentRecords(
  seed                                ,
  ledgerFile                    ,
  warn                                              ,
)                                         {
  const records                                         = [];
  if (seed !== undefined) {
    for (const event of seed) {
      if (event === null || typeof event !== 'object') continue;
      const e = event                                      ;
      if (typeof e.type === 'string' && e.type.startsWith('plugin:tf-agent/')) {
        records.push({ kind: e.type, data: e.data });
      }
    }
  }
  if (ledgerFile !== undefined) {
    const loaded = loadLedgerRecords(ledgerFile);
    if (loaded.skipped > 0) warn?.(`[stream-loop] 本地台账坏行跳过 ${loaded.skipped} 条（${ledgerFile}）`);
    for (const rec of loaded.records) records.push({ kind: rec.type, data: rec.data });
  }
  return records;
}

/**
 * 探针 C 通道（修复限制 4）：优先经宿主 loader 取同源 @deepseek-ai/dsh-session 副本调用
 * appendPluginRecord（bundle 形态 bare import 不走宿主解析，必须走 loader 的 internal 通道——
 * 与 dsh-scope 同款三级降级）；仍不可达且提供了本地台账 → 降级 JSONL 文件台账（可重放，
 * 非易失内存）；两者都不可用才降级内存台账。每级降级都告警，绝不静默。
 */
export async function attachSessionLedger(
  driver                    ,
  session         ,
  warn                                              ,
  ctx          ,
  fallback                     ,
)                {
  try {
    // 0.3.0：appendPluginRecord 迁至 @deepseek-ai/dsh-session-store；0.2.x 在 dsh-session。
    // 两处都探测，取第一个可达的同源导出。
    let appendRecord                                                                         ;
    let resolved                    ;
    for (const specifier of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']         ) {
      const mod = (await acquireHostModule(ctx, specifier))   
           
                                                                                       
           
                   ;
      if (mod !== undefined && typeof mod.appendPluginRecord === 'function') {
        appendRecord = mod.appendPluginRecord.bind(mod);
        resolved = specifier;
        break;
      }
    }
    if (appendRecord === undefined) throw new Error('appendPluginRecord 导出缺失（session-store / session 均不可达）');
    debugTrace('ledger.host-module', { specifier: resolved });
    driver.attachLedger({
      record(type, data) {
        appendRecord (session, type, data);
      },
    });
  } catch (error) {
    if (fallback !== undefined) {
      driver.attachLedger({
        record(type, data) {
          fallback.appendRecord(type, data);
        },
      });
      warn?.(
        '[stream-loop] plugin:tf-agent ledger 的 plugin record 通道不可达，降级本地文件台账（JSONL 落盘，resume 可重放）',
        error,
      );
      return;
    }
    // 类身份/解析失败且无本地台账 → 内存台账降级（driver 内存 records 永远有全量事实），告警不静默
    warn?.(
      '[stream-loop] plugin:tf-agent ledger 落 plugin record 失败，降级内存台账（resume 后 tf-* 状态不可重放）',
      error,
    );
  }
}
