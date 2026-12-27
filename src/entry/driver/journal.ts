import type { CommandRecord } from './types.ts';
import type { PtcDispatchEvent } from '../ptc-bridge.ts';
import type { RequestUsage } from '../stream-blocks.ts';
import type { DriverRecord, RequestRecord, LedgerSink, TfAgentRecordType } from '../stream-contracts.ts';
import { RECORDS_MAX, redactLedgerData, redactRecord } from '../tool-results.ts';

let DRIVER_SEQ = 0;

export function nextDriverSeq(): number {
  return ++DRIVER_SEQ;
}

// Sanitized audit events and cache counters. One journal per driver, one global record sequence.

export class DriverJournal {
  readonly records: DriverRecord[] = [];
  #ledger: LedgerSink | undefined;
  readonly warn: (message: string, detail?: unknown) => void;
  /** P8-r3（S3-4）：driver records 的滚动上限（超限丢最旧；事实面已由台账落盘承担）。 */
  #recordsTrimNoted = false;
  /** 0.6.0 审查 P2：cacheStats 的跨 record-trim 累计和（records 滚动丢最旧后仍可外部复算）。 */
  #providerInputSum = 0;
  #requests = 0;
  #resetCount = 0;

  get requestTotals() {
    return { providerInputSum: this.#providerInputSum, requests: this.#requests, resetCount: this.#resetCount };
  }

  account(record: RequestRecord, usage: NonNullable<RequestUsage['totals']>): void {
    const input = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    this.#providerInputSum += input - (record.providerInputTokens ?? 0);
    record.providerInputTokens = input;
    record.cacheRead = usage.cacheReadTokens;
    record.cacheWrite = usage.cacheWriteTokens;
    record.output = usage.outputTokens;
  }

  constructor(warn: (message: string, detail?: unknown) => void) {
    this.warn = (message, detail) => {
      try {
        warn(message, detail);
      } catch {
        // Observers cannot break command settlement or suppress the original exception.
        this.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'warning-sink-failed', detail: message });
      }
    };
  }

  /** 注入 ledger 通道（探针 C 定案的 plugin:tf-agent/* 落盘口；缺省只进内存 records）。 */
  attachLedger(sink: LedgerSink): void {
    this.#ledger = sink;
  }

  rehydrateRecords(records: ReadonlyArray<{ kind: string; data: unknown }>): { applied: number; skipped: number } {
    let applied = 0;
    for (const { kind, data } of records) {
      if (kind !== 'plugin:tf-agent/final' || !data || typeof data !== 'object') continue;
      const { summary } = data as { summary?: unknown };
      if (typeof summary !== 'string') continue;
      this.record({ seq: nextDriverSeq(), kind: 'final', summary });
      applied++;
    }
    return { applied, skipped: records.length - applied };
  }

  /** Snapshot the observed status now. The command can be retried later. */
  command(rec: CommandRecord, result?: { handle?: string; infoGain?: string }): void {
    const { cmd, status, detail } = rec;
    this.record({ seq: nextDriverSeq(), kind: 'command', id: cmd.id, name: cmd.name, status, ...result, detail });
  }

  record(record: DriverRecord): void {
    // P8-r3（S3-5）：**单出口脱敏**——记录面（snapshot/控制栏/eval dump）此前只有部分
    // 路径记得脱敏，`branch-prewrite-error` / `native-tool-batch-error` / `driver-error`
    // 等裸串直接落进记录。这里对全部字符串字段统一过 redactSecrets（幂等：已 [REDACTED]
    // 的值不再二次命中），新增记录点自动继承。
    this.records.push(redactRecord(record));
    // 0.6.0 审查 P2：request 记录进缓存聚合累计（跨 records 滚动窗口不丢失）。
    if (record.kind === 'request') {
      this.#requests++;
      // usage 在流末回填；这里只有已带值时才累计，回填路径再补一次（不重复）。
      if (typeof record.providerInputTokens === 'number') this.#providerInputSum += record.providerInputTokens;
      this.#resetCount = Math.max(this.#resetCount, record.resetSeq ?? 0);
    }
    // P8-r3（S3-4）：records 滚动上限（超限丢最旧；台账仍是全量事实面）。
    if (this.records.length > RECORDS_MAX) {
      this.records.splice(0, this.records.length - RECORDS_MAX);
      if (!this.#recordsTrimNoted) {
        this.#recordsTrimNoted = true;
        this.write('plugin:tf-agent/cache', { cause: 'records-trimmed', kept: RECORDS_MAX });
      }
    }
  }

  /** b 通道：子调用审计的私有 ledger 写入口（装配层在 driver 建好后挂接 dispatchWriter）。 */
  writeDispatchLedger(event: PtcDispatchEvent): void {
    this.write('plugin:tf-agent/dispatch', { ...event, at: Date.now() });
  }

  write(type: TfAgentRecordType, data: unknown): void {
    if (this.#ledger === undefined) return;
    try {
      // P8-r3（S3-5）：台账同一出口脱敏（模型可见值才要求脱敏，但台账会被人读/被导出——
      // 统一在出口做，幂等，允许重复脱敏）。
      this.#ledger.record(type, redactLedgerData(data));
    } catch (error) {
      // 账本落盘失败不毁任务：内存 records 已有全量事实，告警出口保证不静默（红线 5）
      this.warn(`ledger 落盘失败（${type}），事实已保留在内存 records`, error);
    }
  }
}
