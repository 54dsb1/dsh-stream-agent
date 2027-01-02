import type { ChannelId, TierId } from '../../kernel/modes.ts';
import { ObservationLedger, type ObservationResult } from '../../kernel/obs.ts';
import type { TfCommand } from '../../kernel/parser.ts';
import type { DriverRecord } from '../stream-contracts.ts';

export interface CommandRecord {
  cmd: TfCommand;
  /** Digest at admission, retained even after dropping the original command body. */
  fingerprint?: string;
  status: 'pending' | 'dispatched' | 'ok' | 'failed' | 'rejected';
  /** 当前流内解析序号（隐式写序用；每流重置） */
  streamSeq?: number;
  detail?: string;
  handle?: string;
  /** 命令产出原文（peek 的取回内容；供 need_result 注入） */
  output?: string;
  /** 执行产出的观测（供 high 骨架注入判定） */
  observation?: ObservationResult;
  /** 0.5.4（P2）：所属派发波（批次台账 id；合批反馈按它分组）。 */
  batchId?: string;
  /** Monotonic dispatch interval for native PTC overlap metrics, never persisted verbatim. */
  nativeInterval?: { start: number; end?: number };
  programMutation?: boolean;
  /** S2-5：tf-batch 批内成功 tf-read op 的候选源（path + 脱敏正文，截到 20k 字符）——
   *  预取源从"恒空的聚合 path"修正为逐 op 真实路径（#maybePrefetchBatch 消费）。 */
  batchReadSources?: Array<{ path: string; content: string }>;
  /** P8-r1（S2-5）：分支预写是否已处理过（幂等闸——晚到 attach 的补跑不得重复执行）。 */
  branchHandled?: boolean;
  /** 0.6.1 审计 P3：已被回合取消结算；晚到的执行结果不得把它改回 ok。 */
  cancelled?: boolean;
  /** 0.6.1（110 题归因）：failed → 同 id 重试次数（纯信息面最多 1 次，防无限重放）。 */
  failureRetries?: number;
  /** 0.6.1：同一 id 的 duplicate-id 拒绝只向模型暴露一次（脚本化模型会原样重发 → 否则无限重入）。 */
  duplicateRejectionSurfaced?: boolean;
  /** Preserve the first failure without recursively wrapping diagnostics on every replay. */
  originalFailure?: string;
  missingDependencies?: readonly string[];
}

/**
 * 0.5.4（P2）：派发波（批次台账的内存形态）。落 `plugin:tf-agent/batch` 时补 settledAtMs/waitedMs。
 */
export interface DispatchBatch {
  batchId: string;
  turn: number;
  step: number;
  cmdIds: string[];
  dispatchedAtMs: number;
  maxParallel: number;
  /** S3-7：波的开仓来源——inline = 流内解析/派发链；drain = #drain 的兜底派发轮。 */
  phase: 'inline' | 'drain';
}

/**
 * 0.5.4（P2）：观测注入的中间形态（#buildInjections 第 2 段先收集、再决定逐条发还是合批发）。
 * `merge` 只在"标准观测块"上出现——回执/去重/部分重叠这三种特殊形态没有统一的
 * handle/key/body 结构，保持逐条（合并只改变块的组织方式，不改变任何一条的语义）。
 */
export interface ObservationEntry {
  cmdId?: string;
  content: string;
  kind: 'full' | 'dedup' | 'handle';
  merge?: { batchId: string; family: string; handle: string; key: string; body: string };
}

export interface StructuredIssue {
  cmdId: string;
  name: string;
  target: string;
  reason: string;
  suggestion: string;
}

export interface NativeCallAccumulator {
  id: string;
  name?: string;
  arguments: string;
  /** 块序号（空/缺失 provider id 时用于把 delta 与 block-end 归并到同一调用）。 */
  index?: number;
}

export interface DriverSnapshot {
  diagnostics: import('./diagnostics.ts').RunProfile;
  records: readonly DriverRecord[];
  counters: () => { injected: number; produced: number; peeked: number; injectedRatio: number };
  usage: { inputTokens: number; outputTokens: number };
  requestCount: number;
  stableHashes: readonly string[];
  /** 0.5.0：执行通道与来源判定（四臂 benchmark 的 channel_source 指标，§12.2） */
  channel: () => {
    channel: ChannelId;
    requestedChannel: ChannelId;
    tier: TierId;
    codeSource: 'preset' | 'bridge' | 'none' | undefined;
    channelFallback: string | undefined;
  };
  /** 0.5.0：取回度量（§7.4 指标表） */
  peekMetrics: () => ReturnType<ObservationLedger['peekMetrics']>;
  /** 0.5.0：换基计数（计划性/非计划性分账，§12.2 rebase_count） */
  rebaseCounts: () => { planned: number; appendDrift: number; session: number };
}

/** 0.5.0（§5.6(1)）：效果账条目（效果压缩的数据源）。 */
export interface EffectEntry {
  effectId: string;
  cmdId: string;
  action: string;
  target: string;
  version?: number;
  verify: 'pass' | 'fail' | 'unverified';
  handle?: string;
}
