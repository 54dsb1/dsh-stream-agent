import { RequestUsage, StreamBlocks } from './stream-blocks.ts';
import { NativeFeedback } from './native-feedback.ts';
import { CommandQueue } from './command-queue.ts';
import { resolveDriverFeatures } from './driver-options.ts';
// One streaming driver per session. Admit commands, dispatch, assemble evidence and advance turns.
import {
  MAX_DECLARED_TOOLS, budgetContributions, budgetRefusal, projectAssembly, type AssemblyPlan,
  type AssemblyToolDecl,
} from '../kernel/assembly.ts';
import { evidenceLines, evidenceSummary, focusWords, foldRuns } from '../kernel/attention.ts';
import type { ChangeEntry } from '../kernel/change-store.ts';
import { WorkspaceChanges } from './workspace-changes.ts';
import { RevisionGuard } from '../kernel/changes.ts';
import {
  auditRequirementRetention, chooseCutStrategy, compactObservationEvidence, detectCompactionOwner,
  mergeCheckpointWithLedger, parseObservationHead, parseSemanticCheckpoint, pinnedRequirementsBlock,
  planObservationMasking, planTokenFloor, renderTwoLayerSummary, stripReasoning, type CutCandidate,
  type RetentionRequirement, type SemanticCheckpoint, type WindowResolution,
} from '../kernel/compaction-governance.ts';
import {
  planCompactionPrefix, renderEffectLine, shouldElideEffect, type CompactAggressiveness,
  type CompactItem,
} from '../kernel/compaction.ts';
import {
  CONTENT_STATE_MAX_LINES, normalizeSha16, renderContentStateBlock,
  renderReceiptUnchangedLine, renderVerifyLine, type ContentStateEntry,
} from '../kernel/content-identity.ts';
import {
  FUNCTION_SCHEMA_CHARS, FUNCTION_TOOLS, FunctionHistory, TurnClock, functionPolicy, functionStep,
  parseFunctions, useFunctions,
} from '../kernel/function-tools.ts';
import {
  checkTaskBudgetFloor, compactionArmed, compactionArmedRatio, createCompactionFeedback,
  feedbackCalibration, feedbackEffectiveWatermarks, feedbackFillRatio, markCompactionPerformed,
  normalizeCompactionWatermarks, observeBudget, observeCompactionUsage, shouldCompact,
  shouldCompactByFeedback, shouldStopForSteps, type CompactionFeedbackState,
  type CompactionWatermarks,
} from '../kernel/governor.ts';
import {
  buildHistoryIndex, historyLineRef, historyRecallQueries, readHistoryLines, searchHistory,
  type HistoryDoc, type HistoryIndex,
} from '../kernel/history-index.ts';
import {
  THINKFLOW_ALIGNED_LIMITS, limitOf, mergeLimits, sanitizeLimitPatch, type LimitValues,
} from '../kernel/limits.ts';
import {
  DEFAULT_BUDGET_TOKENS_OBSERVE, DEFAULT_CHANNEL, DEFAULT_TIER, getAgentMode, getTier, isChannelId,
  isLegacyModeId, isTierId, normalizeAgentMode, resolveLegacyMode, type AgentMode, type ChannelId,
  type TierId, type TierValues,
} from '../kernel/modes.ts';
import {
  ObservationLedger, capFeedbackText, classifyTool, failureDetail, isBindingStale, renderReadIndex,
  staleLine, type FileBinding, type ObservationResult,
} from '../kernel/obs.ts';
import {
  TfStreamParser, hasUnparsedInvoke, splitEditBody, type ParserEvent, type TfCommand,
  type TfCommandName,
} from '../kernel/parser.ts';
import {
  extractImportSpecifiers, normalizePrefetchKey, renderPrefetchPointer,
  resolvePrefetchCandidates, type SpeculativePrefetchOptions,
} from '../kernel/prefetch.ts';
import {
  ProgressAdvice, dependencyHints, isTimingProbe, repetitiveReasoning, shellTimings,
  type ObservedSource, type TimingRange,
} from '../kernel/progress.ts';
import { projectToolResult, type ResultProjectionPolicy } from '../kernel/projection.ts';
import { testTextBudgeted } from '../kernel/regex-budget.ts';
import {
  ContextRenderer, PrefixBrokenError, assertRequestPrefix, contextRebasedLine,
  renderHash, type RenderMessage, type RequestBaseline,
} from '../kernel/render.ts';
import {
  COLD_MIN_GAIN_CHARS, coldRewriteGain, extractObservationFields, lifecycleColdRewrites,
  type ResultLifecycleOptions,
} from '../kernel/result-lifecycle.ts';
import { countLines, type ResultStoreOptions } from '../kernel/result-store.ts';
import { WorkspaceResults } from './workspace-results.ts';
import { PATH_ARG_KEYS, isSecretPath, redactSecrets, secretReadRefusalDetail } from '../kernel/security.ts';
import { durableTierPrefixes, orderTailBlocksForCache } from '../kernel/tail-order.ts';
import {
  BATCHABLE_TOOLS, nonBatchableReason,
  parseBatchBody, projectOutput, projectionSpecFromAttrs, type BatchOpSpec,
  type ProjectionOptions, type ProjectionSpec, type ToolBatchOptions,
} from '../kernel/tool-batch.ts';
import { shouldInjectResult, toolFlowOf, type ToolFlow, type ToolFlowMode } from '../kernel/tool-flow.ts';
import {
  planToolIndex, type ToolDeclLike, type ToolIndexOptions,
} from '../kernel/tool-index.ts';
import {
  TRANSIENT_RETRY_BACKOFF_MS, transientRetryPlan,
  type TransientRetryOptions,
} from '../kernel/transient.ts';
import {
  GovernanceState, archiveCompactionBlocks, archiveHistoryDocument,
  recoverHistoryDocument, recoverSessionHistory, resolveRuntimeWindow, sha256Text,
  type CompactionGovernanceOptions, type GovernanceMetrics,
} from './compaction-runtime.ts';
import {
  DEFAULT_CODE_QUOTA, headTruncateText, type CodeLoopOptions,
  type CodeQuota, type PtcDispatchEvent, type PtcRuntimeDescriptor,
} from './ptc-bridge.ts';
import { markPlannedRebase } from './rebase-registry.ts';
import {
  contentTokenWeight, estimatePromptTokens, promptContentTokens, toWireMessages,
} from './request-messages.ts';
import { debugTrace, extractUserMessageContent, type ModelSourceInfo } from './session-events.ts';
import type {
  BudgetLevel, DriverPorts, DriverRecord, GatePort, LedgerSink, RequestRecord, StreamDriverConfig,
  StreamRequestOptions, TfAgentRecordType, ToolBatchInputLike, ToolBatchResultLike,
  ToolCallAdvertisement, ToolTransport, TurnEndReason,
} from './stream-contracts.ts';
import { composeChannelTexts } from './stream-prompts.ts';
import {
  finishCode, finishMessage, isContextOverflowFinish, recoveryDelay, StreamRecovery,
  type FinishReasonLike,
} from './stream-recovery.ts';
import {
  DEFAULT_TOOL_MAPPING, LOCAL_TOOL_NAME, MAX_ERROR_DETAIL_CHARS, NATIVE_WRITE_TOOLS,
  SANDBOX_BOOTSTRAP_FAILURE_RE, TOOL_NAME_ALIASES, repairPythonArg, type ToolMapping,
} from './tool-mapping.ts';
import {
  STEP_BODY_COMMIT_FILE_LIMIT, STEP_BODY_COMMIT_TOTAL_LIMIT, type ChecklistItem,
  CHURN_FAIL_THRESHOLD, CHURN_WRITE_THRESHOLD, CONTENT_CALL_FAMILIES, CONTENT_MUTATING_COMMANDS,
  DECLARATIVE_COMMANDS, MUTATING_CALL_FAMILIES, MUTATING_COMMANDS, PLAN_ONLY_CALL_TOOLS,
  READ_PREVIEW_CHARS, RECEIPT_TABLE_MAX, RECORDS_MAX, REPEAT_OBSERVATION_MIN_CHARS,
  REPLAYABLE_COMMANDS,
  SAFE_RETRY_COMMANDS, SHELL_DIALECT_ERROR_RE, STRAY_CLOSE_LEDGER_CAP, WRITE_BODY_COMMANDS,
  blockTextOf, codeLogsBody, commandFingerprint, contentFingerprint, decodeUtf16TextFile,
  describeToolError, detectShellDialect, expandGlobFiles, historyCall, isAbortError,
  joinCodeOutput, normalizeResultProjection, normalizeSandboxMode,
  normalizeTaskPath, observationKey, observationToolName, prefetchAbsKey, readFeedbackBody,
  readPreviewBody, readStructuredTaskBudget, redactLedgerData, redactRecord, renderPlanDiff,
  safeToolLog, shellDialectNudge, shellFailed, suggestFor, writeDiskBrief, writeDiskSummary,
} from './tool-results.ts';
import { ToolSurfaceHolder, degradedLine, type SurfacePolicy, type ToolSurface } from './tool-surface.ts';
import {
  BENIGN_DSML_WRAPPERS, MAX_INVOKE_CORRECTIONS, MAX_PROTOCOL_ECHO_NUDGES,
  NON_BODY_COMMANDS, REASONING_CHANNEL_NUDGE, capText, dsmlWrapperTagName, isActionIntentProse,
  isPluginDigestProse, isPureDsmlWrapper, malformedCloserNudge, normalizeProse,
  startsWithProtocolEcho, truncationNudge,
} from './turn-feedback.ts';
import { WorkspaceFiles, CONTENT_STATE_MAX_FILE_BYTES } from './workspace-files.ts';
import { AssistantStream } from './assistant-stream.ts';
import { createHash } from 'node:crypto';
import {
  closeSync, mkdirSync, openSync, readFileSync, readSync,
  statSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const PY_STDLIB_SHADOW_MODULES: ReadonlySet<string> = new Set([
  'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'bisect', 'calendar', 'collections',
  'concurrent', 'contextlib', 'copy', 'csv', 'ctypes', 'datetime', 'decimal', 'difflib', 'dis',
  'email', 'enum', 'fnmatch', 'fractions', 'functools', 'gc', 'glob', 'gzip', 'hashlib', 'heapq',
  'hmac', 'html', 'http', 'importlib', 'inspect', 'io', 'itertools', 'json', 'linecache', 'locale',
  'logging', 'lzma', 'math', 'multiprocessing', 'numbers', 'operator', 'os', 'pathlib', 'pickle',
  'platform', 'pprint', 'queue', 'random', 're', 'secrets', 'select', 'selectors', 'shutil',
  'signal', 'socket', 'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'struct', 'subprocess',
  'sys', 'tempfile', 'test', 'textwrap', 'threading', 'time', 'timeit', 'tokenize', 'traceback',
  'types', 'typing', 'unittest', 'urllib', 'uuid', 'warnings', 'weakref', 'xml', 'xmlrpc',
  'zipfile', 'zlib',
]);


/** F7：长会话段边界阈值的**参考**值（追加区字符数）。160k 字符 ≈ 40k tokens。
 *  0.5.2：不再作为默认值生效（未设 = 0 = 不限制，不做段边界换基）。 */
export const DEFAULT_SEGMENT_MAX_CHARS = 160_000;

/**
 * 0.5.2：零产出打转护栏（协议收敛常量，**不是任务轮数上限**）。
 *
 * 为什么它可以在"不预设任何上限"的前提下保留：判据是"本步有没有新增 ok 命令"，
 * 有产出就清零——所以它只可能终止"反复输出同一个被拒 final / 反复做失败的同一步"
 * 这类协议层打转，永远不会截断正在干活的长任务。
 * 用户仍可用 `limits.stallReentries = 0` 关闭它（或设成任意值）。
 */
export const DEFAULT_STALL_GUARD = 6;

/** v0.3.2：单步正文落追加区的上限（字符）。prose 通常很短；超长只截断历史摘要，
 *  当期 assistant/message 仍完整落盘（不改变可读输出）。 */
export const STEP_PROSE_COMMIT_LIMIT = 4000;

/** v0.3.2：同一回合内"输出被截断 → 要求续写"的最大次数。超过即如实 blocked，
 *  不无限重试（真机 max-tokens 截断的恢复路径需要重发完整命令，次数有界）。 */
export const MAX_TRUNCATION_RETRIES = 4;

/**
 * v0.6.6（41-47 归因）：未闭合 DSML invoke 的流中止阈值（字符）。
 *
 * 模型偶尔会滑回原生 DSML/tool_call 形态且不写闭合标签。插件的旧策略是"等流自然结束，
 * 按 max-tokens 截断续写"——41-47 实测单请求白烧 65,536 output（≈¥0.52），而其中绝大多数
 * 内容既不是可用命令也不是交付正文。这里在**流内**检测：未知 invoke 包装持续增长超过
 * 8000 字符仍无闭合 → 立即中止本请求，记一次 `dsml-runaway-abort`，并用一条格式纠正
 * 驱动重入（不再做"盲续写"）。
 *
 * 已知命令名（`dsmlName !== null`，如 tf-write 的大文件正文）不在此列——合法长正文不得腰斩。
 */
export const DSML_RUNAWAY_ABORT_CHARS = 8_000;

/** v0.6.6：DSML runaway 中止后的格式纠正（每回合一次；替代盲续写）。 */
export const DSML_RUNAWAY_NUDGE = '[tf-stream:error cmd=protocol] 上一次输出里的工具调用格式未闭合'
  + `（超过 ${DSML_RUNAWAY_ABORT_CHARS} 字符仍未闭合），已中止该请求以免继续烧 token。\n`
  + '请只使用本插件的命令标签：`<tf-bash cmd="…" id="…"/>`、'
  + '`<tf-read path="…" id="…"/>`、`<tf-write path="…" id="…">正文</tf-write>`。'
  + '每个标签必须自闭合或成对闭合；多次调用就分开写多个标签。';

/** 0.6.0：前缀 fail-closed 后同轮自动续跑上限（每回合）。 */
export const MAX_PREFIX_AUTO_CONTINUES = 2;

/** 0.6.0（PE-2）：read 索引行锚的默认间隔（行）。用户可用 limits.peekAnchorEvery 收紧
 *  （例如 100）；未设时保持 0.5.0 的 200——默认行为逐字节不变。 */
export const DEFAULT_PEEK_ANCHOR_EVERY = 200;

// Keep the full note history on the ledger and bound the in-memory index.

const NOTE_LOG_MAX = 200;

// 0.5.4 调整批次：分支体字符上限（用户 2026-12-03 裁决；> 500 → 结构化拒绝 branch-body-too-large，
// 零执行。分支体只适合短动作——大段写文件请直接声明，写正文留在主线里可审计）。
const BRANCH_MAX_BODY_CHARS = 500;

// 0.5.4 调整批次：expect_sha 大小门控（用户 2026-12-03 裁决）——目标内容 < 2048 字节时
// expect_sha 被忽略（按普通读取全文返回 + 记台账）；小文件走"一行回执"省不下几个字节，
// 反而多一次哈希/台账面。≥ 2048 维持现行为（匹配 → 一行回执零正文）。
const EXPECT_SHA_MIN_BYTES = 2048;

// 0.5.4-P8 批次二（H2-⑥）：expect_sha / 状态块的磁盘哈希读取上限（字节）——超大文件跳过
// 摘要（返回 null，不编造哈希；口径与下方事实读取面一致）。
const EXPECT_SHA_READ_CAP = 8 * 1024 * 1024;


// v0.6.6 数据新鲜度：文件绑定登记时的 sha16 计算上限（字节）。绑定是每个 tf-read 都登记的
// 高频路径，不跟着 8MiB 的 expect_sha 上限走——超过 1MiB 只记 mtime/size，不读全文哈希。
const BINDING_SHA_MAX_BYTES = 1024 * 1024;

// P8-r3（S3-9）：内容状态块的**总**读取预算（字节）——64 条路径各 1MB 的同步读同样是
// 事件循环上的秒级卡顿；累计超预算即跳过剩余路径（记账 skipped-byte-budget）。
const CONTENT_STATE_TOTAL_BYTES = 4 * 1024 * 1024;

// S3-4（P8-r1）：#diskShaCache 条目上限（超出淘汰最旧；缓存只是加速面，淘汰不影响正确性）。
const DISK_SHA_CACHE_MAX = 256;

// P8-r2（S3-3）：minClearChars 连续推迟上限（超过即强制清理——否则小块永远不降冷）。
const COLD_DEFERRAL_MAX = 3;

// P8-r2（S3-8）：#lifecycleMarks 条目上限（超出淘汰最旧插入项——龄期表是加速/判定面，
// 淘汰只会让极旧块重新计龄，不会泄漏也不会误判"更冷"）。
const LIFECYCLE_MARKS_MAX = 512;

// P8-r2（S3-6）：tf-batch forEach 展开的 items 总数上限（跨 op 累计；超限 op 级结构化拒绝）。
const BATCH_TOTAL_ITEMS_MAX = 512;

// 观测、清单与回执可进入后续历史，瞬态纠错信息留在请求尾部。
// 0.5.4（P7d）：导出供漂移闸测试使用——kernel/tail-order.ts 的层 0/1 前缀集合必须与本集合
// 等价（durable 前置性是转正不破前缀的前提；test/v081-cache-assembly.test.ts 挡住漂移）。
export const DURABLE_TAIL_PREFIXES: readonly string[] = Object.freeze(durableTierPrefixes());

/** v0.4.0：尾块是否会在下一请求转正进追加区（同 DURABLE_TAIL_PREFIXES 判定，单点定义）。
 *  转正集合与排序集合必须是同一个谓词——否则排序后仍会有 transient 块被"夹"在中间。 */
function isDurableBlock(block: { content: string }): boolean {
  return DURABLE_TAIL_PREFIXES.some((prefix) => block.content.startsWith(prefix));
}


// ---------------------------------------------------------------------------
// ② SingleStreamDriver
// ---------------------------------------------------------------------------
interface CommandRecord {
  cmd: TfCommand;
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
}

/**
 * 0.5.4（P2）：派发波（批次台账的内存形态）。落 `plugin:tf-agent/batch` 时补 settledAtMs/waitedMs。
 */
interface DispatchBatch {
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
interface ObservationEntry {
  cmdId?: string;
  content: string;
  kind: 'full' | 'dedup' | 'handle';
  merge?: { batchId: string; family: string; handle: string; key: string; body: string };
}


export function parsePlanItems(body: string): Array<{ id: string; text: string; active?: boolean }> {
  const items: Array<{ id: string; text: string; active?: boolean }> = [];
  const seen = new Set<string>();
  const activeIds: string[] = [];
  for (const line of body.split('\n')) {
    const activeMatch = line.match(/^\s*>\s*\[([A-Za-z0-9_-]{1,64})\]\s*$/);
    if (activeMatch !== null) {
      activeIds.push(activeMatch[1]!);
      continue;
    }
    const m = line.match(/^\s*[-*]?\s*\[([A-Za-z0-9_-]{1,64})\]\s+(.+?)\s*$/);
    if (m === null) continue;
    const id = m[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, text: m[2]! });
  }
  if (activeIds.length > 0) {
    // 只认第一条活动声明；其余交由 planActiveDuplicates 记 fault，不在 item 上留 active=false
    // （避免"被忽略的声明"污染计划快照的语义）。
    const active = activeIds[0]!;
    for (const item of items) if (item.id === active) item.active = true;
  }
  return items;
}

/** 1.3：计划活动项唯一性诊断——返回被忽略的重复 `> [id]` 声明数（0 = 合规）。 */
export function planActiveDuplicates(body: string): number {
  const lines = body.split('\n').filter((l) => /^\s*>\s*\[[A-Za-z0-9_-]{1,64}\]\s*$/.test(l));
  return Math.max(0, lines.length - 1);
}

interface StructuredIssue {
  cmdId: string;
  name: string;
  target: string;
  reason: string;
  suggestion: string;
}

interface NativeCallAccumulator {
  id: string;
  name?: string;
  arguments: string;
  /** 块序号（空/缺失 provider id 时用于把 delta 与 block-end 归并到同一调用）。 */
  index?: number;
}

export interface DriverSnapshot {
  records: readonly DriverRecord[];
  counters: () => { injected: number; produced: number; peeked: number; injectedRatio: number };
  usage: { inputTokens: number; outputTokens: number };
  requestCount: number;
  stableHashes: readonly string[];
  /** 0.5.0：执行通道与来源判定（四臂 benchmark 的 channel_source 指标，§12.2） */
  channel: () => { channel: ChannelId; requestedChannel: ChannelId; tier: TierId; codeSource: 'preset' | 'bridge' | 'none' | undefined; channelFallback: string | undefined };
  /** 0.5.0：取回度量（§7.4 指标表） */
  peekMetrics: () => ReturnType<ObservationLedger['peekMetrics']>;
  /** 0.5.0：换基计数（计划性/非计划性分账，§12.2 rebase_count） */
  rebaseCounts: () => { planned: number; appendDrift: number; session: number };
}

let DRIVER_SEQ = 0;

/**
 * 0.5.2（审计 M4）：tf-code 子调用审计的**会话级**出口——agent 对象 → 它的驱动器。
 *
 * 0.5.1 用单个 `let dispatchSink`，多 agent 场景（父子 agent、并行会话、桌面端多标签）
 * 共用同一槽位：事件会串账到"最后创建的那个驱动器"，前一个会话的子调用凭空消失。
 * 而装配处那句"构造期产生的事件由 dispatchSink 的缓冲兜住"是**假的**——根本没有缓冲。
 * 用 WeakMap 按 agent 身份路由：键随 agent 回收，天然不串账、不泄漏。
 */
const DISPATCH_TARGETS = new WeakMap<object, SingleStreamDriver>();

/** 取某 agent 的派发账本目标（未知 agent = undefined，事件丢弃但不抛错）。 */
export function dispatchTargetOf(agent: unknown): SingleStreamDriver | undefined {
  return typeof agent === 'object' && agent !== null ? DISPATCH_TARGETS.get(agent) : undefined;
}

/** 0.5.0（§5.6(1)）：效果账条目（效果压缩的数据源）。 */
interface EffectEntry {
  effectId: string;
  cmdId: string;
  action: string;
  target: string;
  version?: number;
  diffstat?: string;
  verify: 'pass' | 'fail' | 'unverified';
  handle?: string;
  digestIndex: number;
}

export class SingleStreamDriver {
  #ports: DriverPorts;
  /** 0.5.0：装配 config 原样保留（通道切换重组协议面时取显式覆盖项）。 */
  #configRef: StreamDriverConfig;
  #functionHistory = new FunctionHistory();
  #functionClock=new TurnClock(performance.now());
  #functionStep?: NativeFeedback;
  #functionFallback = false;

  #pendingSelection?: { provider?: string; model?: string; reasoningEffort?: string };

  #usingFunctions(): boolean {
    return !this.#functionFallback && useFunctions(this.#configRef, this.#channel);
  }

  #toolRoute(): { transport: ToolTransport; transportReason: string } {
    const transportReason = this.#functionFallback ? 'unsupported-tools' : functionPolicy(this.#configRef, this.#channel);
    const transport = this.#usingFunctions() ? 'functions'
      : this.#channel === 'code' ? 'ptc' : this.#cfg.assemblyPolicy === 'plan' ? 'plan'
      : this.#cfg.nativeTools ? 'host-native' : 'tf-text';
    return { transport, transportReason };
  }

  #protocolConfig(): StreamDriverConfig {
    return this.#functionFallback ? { ...this.#configRef, functionTools: false } : this.#configRef;
  }

  // A changed schema must travel with the matching system prompt. Keep the
  // append history, drop the previous wire baseline, and account for the reset.
  #syncFunctionProtocol(previouslyNative: boolean): void {
    if (previouslyNative === this.#usingFunctions()) return;
    const texts = composeChannelTexts(this.#channel, this.#codeSource, this.#composeCfg(), this.#protocolConfig(), this.#ptcDescriptor);
    const contextTokens = estimatePromptTokens(this.#renderer.stableMessages());
    this.#renderer.rebase({ reason: 'tool-transport', ...texts, contextTokens });
    markPlannedRebase(this.#sessionId);
    this.#lastRequest = null;
    this.#resetSeq++;
    this.#resetCause = 'tool-transport';
    this.#noteCacheReset('tool-transport', contextTokens);
  }

  #toolChars(): number {
    return this.#usingFunctions() ? FUNCTION_SCHEMA_CHARS
      : this.#cfg.nativeTools ? JSON.stringify(this.#currentSurface?.schemas ?? []).length : 0;
  }
  readonly #cfg: {
    provider: string;
    model: string;
    reasoningEffort?: string;
    /** 0.5.2：生效的用户上限（通道/档位/全局合并结果；空对象 = 全部不限制） */
    limits: LimitValues;
    maxParallelToolCalls: number;
    stallReentries: number;
    maxSteps: number;
    /** 0.5.0：单请求上下文上限（C 上限；0 = 不压缩） */
    maxInputTokens: number;
    /** 0.5.0：压缩强度（档位值） */
    compactAggressiveness: CompactAggressiveness;
    /** 0.5.4 调整批次：压缩区间（归一后；高水位触发 / 低水位停） */
    compaction: CompactionWatermarks;
    /** 0.5.0：压缩保留最近条数（档位值） */
    keepRecent: number;
    /** 0.5.0：摘要总长上限（字符，档位值） */
    maxSummaryChars: number;
    /** 0.5.0：每回合取回字符上限（0 = 不限制） */
    peekBudgetChars: number;
    /** 0.6.0（PE-2）：read 索引行锚间隔（行；未设 = 200） */
    peekAnchorEvery: number;
    /** 0.5.0：效果压缩（默认 true；false = 保留全文——回退点） */
    effectElision: boolean;
    /** 0.5.0：最近 N 个效果不折叠（默认 3） */
    effectElisionKeepRecent: number;
    /** 0.5.0：语义状态摘要一行注入（默认 true） */
    stateDigest: boolean;
    /** 0.5.0：上下文压缩总开关（默认 true；false = 不压缩——回退点） */
    surfaceCompaction: boolean;
    /** 0.6.0：上下文折叠总开关（含压缩 / 效果折叠 / 段边界） */
    contextFold: boolean;
    /** 0.6.0 正式版：上下文完全不处理（强制折叠/去重/截断全关） */
    contextRaw: boolean;
    /** 0.6.0：前缀失败同轮自动续跑 */
    autoContinueOnPrefixFail: boolean;
    /** 0.5.0：span 账本（默认 true；false = 无重复抑制——回退点） */
    spanLedger: boolean;
    /** 0.5.4（P1）：工具三态分流开关（'auto' 默认 / 'barrier-all' = 0.5.3 语义） */
    toolFlow: ToolFlowMode;
    /** 0.5.4（P2）：批次反馈合并（默认 false = 逐条块，逐字节 = P1） */
    mergeBatchFeedback: boolean;
    /** 0.5.4（P6）：声明式批量执行（tf-batch）——归一后的四项；enabled=false 时命令级失败 */
    toolBatch: ToolBatchOptions;
    /** 0.5.4（P7c）：单命令投影（tf-read / tf-peek 的 select/head/count）——归一后形态；enabled=false 属性忽略 */
    projection: ProjectionOptions;
    /** 0.5.4（P7d）：缓存感知装配（默认 true；false = v0.4.0 二分现状，逐字节一致） */
    cacheAwareAssembly: boolean;
    /** 0.5.4（P7a）：投机预取（默认 false = 零代码路径，逐字节现状） */
    speculativePrefetch: SpeculativePrefetchOptions;
    /** 0.5.4（P7b）：结果生命周期分层（默认 false = 与 P5 现状逐字节等价） */
    resultLifecycle: ResultLifecycleOptions;
    /** v0.6.6：压缩治理（窗口/地板/掩码/退役/WAL/历史索引/记账；归一后） */
    governance: CompactionGovernanceOptions;
    /** 0.5.4-P8（H1-④）：瞬时失败重试墙（默认开；false = 逐字节现状） */
    transientRetry: TransientRetryOptions;
    /** 0.5.4-P8（H1-②）：tf-code 内环（默认 disabled；实验特性 opt-in） */
    codeLoop: Required<CodeLoopOptions>;
    /** 0.5.4-P8 批次二（H2-⑥）：内容寻址会话状态面（默认开；false = 逐字节现状） */
    contentIdentity: { enabled: boolean };
    /** 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（默认 disabled；实验特性 opt-in） */
    toolIndexing: ToolIndexOptions;
    /** 0.5.4-P8 批次二（H2-⑩）：barrier 分支预写·形态 B（默认 disabled；实验特性 opt-in） */
    branchPrewrite: { enabled: boolean };
    /** 0.5.4-P8 批次二（H2-⑨）：Folio L1 顺带笔记（默认 'auto'；false = 协议不追加/不捕获）
     *  P8-r3：capture（捕获）/ section（协议段 + 重放）两轴，见 StreamDriverConfig.noteLog。
     *  0.5.4 调整批次：两轴缺省 'auto'（首次压缩后才开——短任务零税）。 */
    noteLog: { enabled: boolean; capture: boolean | 'auto'; section: boolean | 'auto'; keepRecent: number };
    /** 0.5.0：read 行锚索引（默认 true；false = 头部截断——回退点） */
    peekIndex: boolean;
    /** 0.5.0：单次 read 返回上限（字符；超出转索引） */
    maxReadChars: number;
    /** P1-1：任意工具结果注入上限（字符；0 = 不截断） */
    toolResultChars: number;
    /** v0.6.3（R57-B）：单次观察注入硬上限（0 = 不设）。 */
    observationMaxChars: number;
    /** 0.5.4（P5）：结果落文档（归一后的五项；写入失败时本循环降级为 toolResultChars 裁剪） */
    resultStore: ResultStoreOptions;
    /** 0.5.0：前缀策略（默认 auto） */
    prefixPolicy: 'auto' | 'rebase' | 'fail';
    /** 0.5.0：允许自动换基的剩余预算倍率（默认 1.5） */
    rebaseBudgetRatio: number;
    /** 0.5.0：每回合换基限流（默认 2） */
    maxRebasesPerTurn: number;
    /** 0.5.0：每会话换基限流（默认 8） */
    maxRebasesPerSession: number;
    /** 0.5.0：工具面策略（默认 reserved-only） */
    surfacePolicy: SurfacePolicy;
    /** 0.5.0：执行通道（standard/code） */
    channel: ChannelId;
    /** 0.5.0：上下文档位（light/standard/deep） */
    tier: TierId;
    mode?: AgentMode;
    /** 0.5.0：档位数值（解析后的冻结快照；任务级指令可覆盖 N/C 两项） */
    tierValues: TierValues;
    /** 0.5.0：观测预算阈值（默认 60k；仅告警不改行为——D7） */
    observeBudgetTokens: number;
    /** v0.4.0：单请求 tf-read 完整正文注入预算（字符；≤0 关闭） */
    readFeedbackBudgetPerRequest: number;
    streamIdleTimeoutMs: number;
    streamFirstTokenTimeoutMs: number;
    /** tf-read 成功反馈完整原文的字符上限（0 = 不截断——0.5.0 默认；8000 = 0.4.x 回退） */
    readFeedbackLimit: number;
    /** 自写回验策略（修复限制 1）：'receipt'（默认）| 'full' */
    selfReadFeedback: 'receipt' | 'full';
    /** tf-code 通道是否启用（K1：仅显式 enableCode:true 且端口在位；决定协议文本是否声明 tf-code） */
    codeEnabled: boolean;
    /** tf-code 默认超时（毫秒）；undefined = 宿主 provider 默认 */
    codeTimeoutMs?: number;
    /** K5：tf-code 配额三项硬限制 */
    codeQuota: Required<CodeQuota>;
    /** F3：tf-code 结果完整注入上限（字符） */
    codeValueInjectLimit: number;
    /** F4：原生结果单块注入上限（字符） */
    nativeResultLimit: number;
  /** F4：原生通道是否启用（声明了 nativeToolSchemas 才算；决定结果上限策略是否生效） */
  nativeToolSchemasEnabled: boolean;
  /** Enable the optional tf-plan checklist. */
  enablePlan: boolean;
  review: boolean;
  /** 0.6.1（110 题归因 P0）：Windows 上 tf-bash 的宿主 shell 选择（custom = 不改写）。 */
  shellTool: 'auto' | 'bash' | 'pwsh' | 'cmd' | 'streambash' | 'custom';
  /** 0.6.2：tf-bash 沙箱策略（inherit = 跟随宿主；off = 预请求 danger-full-access）。 */
  shellSandbox: 'inherit' | 'off';
  /** 0.6.2：任务首请求的工具/通道提示（默认跟随 no-final 臂）。 */
  toolsHint: boolean;
  /** 0.6.2（第二轮归因）：工具结果投影 + 自适应保留策略。 */
  resultProjection: ResultProjectionPolicy;
  /** F7：段边界阈值（追加区字符数；≤0 = 关闭） */
  segmentMaxChars: number;
  toolMapping: ToolMapping;
  /** v0.4.0 原生通道开关（§15：默认文本 false）。开启时请求携带冻结面 schema。 */
  nativeTools: boolean;
  /** v0.4.0 tf-call 通用通道开关（G2）。 */
  callCommand: boolean;
  /** 0.6.0（RA-5）：请求装配策略（host 直发 / plan 投影）。 */
  assemblyPolicy: 'host' | 'plan';
  /** 离线测试专用：投影抛错注入（RA-5 复演）。 */
  assemblyFaultInject?: { project?: boolean };
  /** v0.4.0 toolSet 准入（R5 决议 3：beta 缺省 false——toolSet 只用于 schemas 视图，
   *  不传 execute；P6 复跑后再收紧）。 */
  strictAdmission: boolean;
  /** v0.4.3（P0-6 探针，离线测试专用）：见 StreamDriverConfig.faultPrefixDrift。 */
  faultPrefixDrift?: { kind: 'append' | 'stable' | 'shrink'; oncePerTurn?: boolean; rearm?: boolean };
  /** 推理回传策略（RA 契约；两实值都真实生效，见 StreamDriverConfig.reasoningStrategy）。 */
  reasoningStrategy: 'provider-required' | 'drop-stale';
  /** 思考形态（xuxiang: thinking_mode；'disabled' = 不发 thinking 字段）。 */
  thinkingMode: string;
  };
  readonly #renderer: ContextRenderer;
  readonly #obs: ObservationLedger;
  /** 0.6.0（PE-3）：文件句柄 stat 校验的解析根（config.projectDir，缺省回退会话 cwd/进程 cwd）。 */
  readonly #files: WorkspaceFiles;
  /** 0.8.1：可落盘工作区根（显式 projectDir 或会话 cwd；两者皆无 = undefined，不写进程 cwd）。 */
  #workspaceRoot: string | undefined = undefined;
  /** v0.4.0 工具面（P1）：会话首请求冻结；tf-call 校验面 + nativeTools 声明面。 */
  readonly #surface: ToolSurfaceHolder;
  /** 本请求冻结的工具面快照（undefined = L2 protocol-only / toolSurface=off）。 */
  #currentSurface: ToolSurface | undefined = undefined;
  /** 上一次注入的降级级别（同级别不重复注入；级别变化或恢复时重新注入）。 */
  #lastSurfaceDegraded: 'stale' | 'core' | 'protocol-only' | 'reserved' | 'ok' = 'ok';
  // ---- 0.5.0 执行通道（§3.2/§5.2）：请求值 + 生效值 + 来源判定 + 回退原因 ----
  /** 用户/装配请求的通道（可能因来源不可用被拒绝）。 */
  #requestedChannel: ChannelId;
  /** 生效通道（代码通道来源皆无时回退 standard——不静默，原因在 #channelFallback）。 */
  #channel: ChannelId;
  /** 代码通道来源（undefined = 标准通道）。preset=完全让位 / bridge=受限窄桥。 */
  #codeSource: 'preset' | 'bridge' | 'none' | undefined;
  /** 代码通道被拒原因（undefined = 无回退）。控制栏与 status 展示。 */
  #channelFallback: string | undefined = undefined;
  /** 任务边界待切换的通道（§3.3 约束 5：切换在下一个用户任务生效；任务中排队）。 */
  #pendingChannel: ChannelId | null = null;
  /** 任务边界待切换的档位（同上；只改数值，不换前缀——无需换基）。 */
  #pendingTier: TierId | null = null;
  /** 本会话换基次数（maxRebasesPerSession 限流 + 控制栏展示）。 */
  #rebasesSession = 0;
  /** 本回合换基次数（maxRebasesPerTurn 限流）。 */
  #rebasesTurn = 0;
  /** 本回合取回字符累计（peekBudgetChars 预算；回合开始清零）。 */
  #peekBudgetUsed = 0;
  /** 0.6.2：同区间重复 peek 的内容指纹（handle|窗口 → hash + 首次请求）。
   *  不依赖 spanLedger 配置：同一任务内同一窗口内容未变时直接回 [unchanged] 一行。 */
  #peekWindowSeen = new Map<string, { hash: string; request: number }>();
  /**
   * v0.6.3（R45 成本轮）：**跨 callId** 的内容级观测去重——同一段正文（sha256 指纹）本任务内
   * 只回灌一次，重复观测只发一行指针（首发请求号 + 首发 handle + 行数/字符数）。
   *
   * 为什么需要（真机证据，2026-12-09 smoke12）：lb2 的 context.txt（2562 行 / 150KB）被模型
   * 连续 9 次无参 tf-read。每次读取都是新 callId → 新句柄 obs:read:rN@v1，而 span 账本按
   * **句柄**记已投递区间 → 每次都是"全新区间"，全文 55k 字符重复回灌（9×55k ≈ 495k 字符进
   * 上下文），该题 thinking 97k 字符、输出 24k tokens = 301% lean。smoke11 同题（11 次读、
   * 无重复全文）只有 108%。同一内容重复进上下文不改变任何事实，只买来更多注意力开销。
   *
   * 键 = 内容指纹（不含句柄/命令身份）；值 = 首发请求号 + 句柄 + 规模，用于指针文案。
   * 失效面：任务边界、压缩换基、段边界丢弃（被丢块已离开上下文，内容不再"在上文里"）。
   */
  #deliveredContentSeen = new Map<string, { handle: string; request: number; chars: number; lines: number }>();
  /** 本任务请求数（控制栏"本任务 N"；pushUserTask 清零）。 */
  #taskRequestCount = 0;
  /** 本任务换基次数（控制栏"换基"；pushUserTask 清零）。 */
  #rebasesTask = 0;
  /** 代码通道可用来源（null = 暂不可用；setChannel('code') 的判据——0.6.1 起空值时会走
   *  惰性探针实时补判，非定死）。 */
  #availableCodeSource: 'preset' | 'bridge' | null = null;
  /** 0.6.1：代码通道来源惰性探针（config 透传；装载期探测早于 PTC preset 挂载时实时补判）。 */
  readonly #codeSourceProbe: (() => 'preset' | 'bridge' | null) | undefined;
  /** 任务起点取回度量快照（重复取回 0/0 的任务级口径）。 */
  #peekMetricsBase = { hits: 0, total: 0 };
  /** 本任务起点计量快照（D1 修复：budgetLevel 用任务级差值，不再用会话累计）。 */
  #usageBase = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  #injectedCharsBase = 0;
  /** 任务级预算指令（[tf-budget: 8steps/20k] 解析结果；只覆盖本任务的 N/C 两旋钮）。 */
  #taskBudget: { maxSteps?: number; maxInputTokens?: number } | null = null;
  /**
   * 0.5.2：用户上限的三层来源（全局 / 档位 / 通道）+ 运行期补丁。
   * 合并顺序（后者覆盖前者）：global → byTier → byChannel → sessionPatch。
   */
  #limitLayers: {
    global: LimitValues;
    byChannel: Partial<Record<ChannelId, LimitValues>>;
    byTier: Partial<Record<TierId, LimitValues>>;
  } = { global: {}, byChannel: {}, byTier: {} };
  /**
   * 0.6.0 复查修复（BUG：预设 replace 对当前会话不生效）：`limits` 中装配层的独立快照。
   * `setLimits(replace)` 把 global 层重置为本值（清掉 control.json / 运行期累计的用户层），
   * 装配层保留。构造期与 `#limitLayers.global` 的合并结果一致（assembly ⊆ global）。
   */
  #globalAssembly: LimitValues = {};
  /** 运行期 `setLimits` 补丁（不落盘；落盘由 control-state 的 CLI/控制页负责）。 */
  #sessionLimits: LimitValues = {};
  /** 本任务预算下限检查结果（runTurn 启动时判定一次）。 */
  #taskBudgetBlocked: string | null = null;
  /** 任务级观测告警已发（同任务只告警一次）。 */
  #budgetWarned = false;
  /** 效果账（§5.6(1)：效果压缩的数据源；按时间序，最新在尾）。 */
  readonly #effects: EffectEntry[] = [];
  /** 效果序号（p1、p2…）。 */
  #effectCounter = 0;
  /** 摘要段数（压缩产生的摘要块数；控制栏 stats 用）。 */
  #summaryBlocks = 0;
  /** S5 快照贡献端口（apply() 注入 systemPrompt.context；代码通道的状态摘要注入通道）。 */
  #runtimeContextPort: ((text: string) => void) | undefined = undefined;
  /** 最近一次 S5 状态摘要文本（去重：同文本不重发）。 */
  #lastDigestSent: string | null = null;
  /** 最近一次随回灌注入的状态摘要（去重：同文本不重复占请求体积）。 */
  #lastDigestInjected: string | null = null;
  readonly #records: DriverRecord[] = [];
  readonly #commands = new Map<string, CommandRecord>();
  #autoCommandNumber = 0;
  readonly #inFlight = new Set<Promise<void>>();
  readonly #activeControllers = new Set<AbortController>();
  /** 当前流内命令序号（隐式写序：后续命令等待先闭合的同流 tf-write —— 上游 ThinkFlow 语义） */
  #streamSeqCounter = 0;
  readonly #queue = new CommandQueue<CommandRecord>();
  /** unknown-handle 的 peek（同流乐观 peek）：流末 drain 后重试一次，仍无此句柄才失败 */
  #deferredPeeks: Array<{ rec: CommandRecord; turn: number; step: number }> = [];
  /** 0.5.4（P2）：批次台账序号（单调；batchId = b<turn>-<step>-<n>）。 */
  #batchSeq = 0;
  /** 0.5.4（P2）：当前"派发波"——在途命令从 0 → 1 开波，回到 0 闭波并落台账。
   *  这不是"一次 #dispatchReady 调用"：流内逐条解析时同一段里的命令由多次 #dispatchReady
   *  （#onCommand 逐条触发 + settle 后补派发）陆续进入**同一个在途窗口**，语义上的"同一批"
   *  就是这窗口。maxParallel 取窗口内实际同时在途的峰值（不是配置值）。 */
  #currentBatch: DispatchBatch | null = null;
  /**
   * 0.5.2（审计 C-6）：回执引用空间——receipt:N → 回执正文（`tf-peek handle="receipt:N"`）。
   * S3-E（R3）：会话级有界——超过 RECEIPT_TABLE_MAX 条淘汰最旧（Map 插入序）并落台账
   * `plugin:tf-agent/cache cause=receipt-table-trimmed`；被淘汰的 receipt:N 取回时给
   * 「不存在或已被淘汰」文案（与实际行为一致）。
   */
  #receipts = new Map<number, string>();
  #receiptSeq = 0;
  /** 本任务内 tf-write 已成功写过的路径（规范化分隔符；修复限制 1 的自写回验判定） */
  readonly #writtenPaths = new Set<string>();
  /** v0.7.2：本任务已提示过的 .tf-tmp 标准库同名脚本路径（写时提示一次）。 */
  readonly #stdlibShadowWarned = new Set<string>();
  /** 0.6.2（第四轮）：本任务写过的路径 → 写命令的观测句柄。
   *  写类成功时观测正文登记为**落盘后的文件内容**（而不是宿主回包 "Wrote N bytes"），
   *  文件内容变化时用它识别本次写入的新句柄。 */
  readonly #writeHandleByPath = new Map<string, string>();
  /** v0.6.3：写命令 id → 落盘事实短摘要（字节数/末字节）。digest 明细与空正文步 ACK 用它
   *  给模型一次可见的"写成功"证据，避免模型为确认字节/尾换行反复读回或重写。 */
  readonly #writeDiskById = new Map<string, string>();
  #plan: { revision: number; items: Map<string, ChecklistItem> } | null = null;
  #planAnnounced: Map<string, ChecklistItem> | null = null;
  /** 运行中回合收到的 steer（修复限制 2：下一请求装配时进追加区，对齐内建"注入运行中回合的下一步"） */
  #pendingSteers: Array<{ text: string; message: unknown }> = [];

  #turnCounter = 0;
  /** K4 取消链路：回合级 signal（runTurn 创建，cancel 时 abort）。所有工具派发
   *  （executeTools / executeCode）共用它——不再用独立且永不触发的 AbortController。 */
  #turnController: AbortController | null = null;
  #requestCount = 0;
  /** 最近一次失败的 shell 命令签名与连续相同失败催改次数（每回合上限 2）。 */
  #lastFailedCommandSig: string | null = null;
  #repeatFailureNudges = 0;
  /** 0.6.5：正文是 <invoke>/<parameter> 伪工具调用的纠错次数（每回合上限 1）。 */
  #invokeEchoNudges = 0;
  /** 0.6.5：零输出步（无命令/无正文/无思考但有历史产出）的续接次数（每回合上限 1）。 */
  /** 0.6.5：正文复述"写回执"但本步没有成功写入的纠错次数（每回合上限 1）。 */
  #fakeWriteNudges = 0;
  /** 0.6.4：python -c 自动落盘文件序号（任务级单调，避免同名覆盖）。 */
  #inlinePySeq = 0;
  /**
   * v0.6.3（R46 成本轮）：整文件重写 churn——已就"同一路径反复整写 + 运行失败"提示过的路径
   * （任务级一次性）。修与不改都由模型决定，插件只把"你已整写 N 次、失败 M 次"这个事实
   * 摆到台面上，并给出更省的写法（tf-edit 只发 OLD/NEW）。
   */
  #churnNotified = new Set<string>();
  /** 0.6.2（第七轮）：模型复述系统回执的纠正次数（每回合上限 MAX_PROTOCOL_ECHO_NUDGES）。 */
  #protocolEchoNudges = 0;
  /** 自由模式：整段正文只是括号动作旁白时的续行提示次数（每回合最多一次）。 */
  #intentOnlyNudges = 0;
  /** 0.6.2：文件原语/执行通道提示只在每个任务的首请求注入一次。 */
  #toolsHintTask = -1;
  /** 连续只思考次数，有行动或正文时复位。 */
  #reasoningOnlyNudges = 0;
  /** 0.6.2（第二轮 R2-5）：同一回合内 stray-close-tag 的计数（超过阈值后停止记 fault）。 */
  #strayCloseCounts = new Map<string, number>();
  /** 0.6.2（第二轮，Change 1）：任务级命令 id（失败证据与文件版本的事实来源）。 */
  readonly #taskCommandIds = new Set<string>();
  /** 连续零产出重入数（本步没有新增生产性 ok 命令 → +1；有产出 → 清零）。 */
  #stallReentries = 0;
  /** 产出水位基准（#productiveOkCount 的历史最高值）。 */
  #progressOkMark = 0;
  #deltaCursor = 0; // O3 directoryDelta 游标（obs seq 空间）
  /** v0.4.2：口径对齐宿主 dsh-llm Usage（types.d.ts:160-179）——inputTokens 只是**未命中缓存的
   *  输入**；cacheRead/cacheWrite 单列（计费输入 = 三者之和）。缺省 0 = 适配器未上报缓存字段
   *  （离线 mock / 旧宿主），此时行为与旧版完全一致。 */
  #usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  /** 最近一次请求的 provider prompt token（input+cacheRead+cacheWrite；未上报 = null）。 */
  #lastPromptTokens: number | null = null;
  /** 最近一次请求发送前的本地估算（上下文占比兜底/控制页展示；未发送 = null）。 */
  #lastWireEstimate: number | null = null;
  /** 性能页口径：按 provider 回报输出 token / 解码墙钟（首 token 后到流末）累计。 */
  #speedDecodeTokens = 0;
  #speedDecodeMs = 0;
  #lastTps: number | null = null;
  #lastTtftMs: number | null = null;
  #injectedChars = 0;
  #stableHashes: string[] = [];
  #aborted = false;
  #ledger: LedgerSink | undefined;
  #warn: (message: string, detail?: unknown) => void;
  #gate: GatePort | undefined;
  /** 4.1：文件读版本守卫（revisionFacts 在位时启用；缺省不启用 = 0.4.x 行为）。 */
  #revisionGuard = new RevisionGuard();
  readonly #changes: WorkspaceChanges;
  /** b 通道 PTC 对齐（第 2 轮）：tf-code state 名 → 稳定 stateOwner 对象（宿主按身份保留内存态）。
   *  0.5.2：附带建立时的 sandbox 模式——策略变化即作废旧身份（审计 M5）。 */
  #codeStateOwners = new Map<string, { owner: object; mode?: string }>();
  #taskId = 'task';
  #sessionId: string | undefined;
  /** 已上报的结构化问题（同一失败只注入一次；S2-A：登记随确认发送延迟，collect 只收集） */
  #reportedIssues = new Set<string>();
  /** 已注入骨架的观测 key（driver seq 空间，避免重复注入） */
  #reportedObservations = new Set<number>();
  /** 已回灌结果的 peek 命令 id */
  #reportedPeeks = new Set<string>();
  readonly #storedResults = new WorkspaceResults({
    log: (type, fields) => this.#ledgerWrite(type, fields),
    warn: (message, error) => this.#warn(message, error),
  });
  /** 当前 agent 引用（executeTools 带上 agent；fs 工具 session 解析依赖，见 ToolBatchInputLike） */
  #agentRef: unknown = undefined;
  /** 0.5.2：PTC 运行时描述符（language / programFormat / sandboxMode / 超时上限）——
   *  装配层从 createCodeExecutor 的 onDescriptor 取得，回填给状态面与诊断。 */
  #ptcDescriptor: PtcRuntimeDescriptor | undefined = undefined;
  /** K2：会话工作区（factory 从 session header / workingDirectory 服务解析后回填；
   *  tf-code resolve 透传，与 tf-write/tf-read 的路径解析语义一致）。 */
  #sessionCwd: string | undefined = undefined;
  /** F6：resume 停机核对标记（"有意图无回执"时由 factory 置位；置位后 runTurn 直接 blocked，
   *  不发任何请求、零注入——由用户核对后重启/清除意图，不自动重放）。 */
  #resumeHalt: string | null = null;
  /** F7：当前任务块在追加区的起始下标（pushUserTask 时刻的块数）——段丢弃只丢它之前的旧段。 */
  #segmentKeepFrom = 0;
  #taskPromptText: string | null = null;
  #activeSteerBlocks = new Set<string>();
  /** 0.5.4（P7a）：投机预取缓存（内存、会话生命周期；key = 归一相对路径）。
   *  每个条目只给一次消费窗口（两个装配边界之间）：第一次装配标 seenAssembly，
   *  第二次装配仍未被消费 → 静默丢弃 + 台账（零干扰判定：门控不命中零注入零开销）。 */
  #prefetchCache = new Map<string, { path: string; content: string; seenAssembly: boolean; truncated?: boolean }>();
  /** 0.5.4（P7a）：本步被预取命中的读取路径（置信门控命中 → 指针块；装配时消费并清空）。
   *  S2-6/S3-9：窗口消费移到**实际发请求**的装配路径（#consumePrefetchWindow）——
   *  非 normal 档与不发请求的收束装配不再白烧窗口；跨回合结束仍留存的缓存**条目**
   *  记 dropped reason=ended 清空，deferred 的 hits 留到下一次 normal 发送装配注入。 */
  #prefetchHits: string[] = [];
  /** S2-2：本任务内已成功写入（tf-write/tf-edit/tf-append/tf-revert 成功落定）的路径
   *  （S3-G：归一绝对路径集合，win32 case 归一）——#consumePrefetch 的兜底闸：命中缓存
   *  但本任务内该路径已有写记录 → 跳过预取照常执行（写序不破，不变量 2 的第二道防线）。 */
  #prefetchWritten = new Set<string>();
  /** S3-8：tf-batch 聚合正文指纹（cmdId → sha256）；注入面据此把"同内容重声明"压成引用块。 */
  #batchFingerprints = new Map<string, string>();
  /** S3-8：聚合正文哈希 → 首次全文注入的批次 id（dedup 引用块的指涉目标）。 */
  #batchDedupIndex = new Map<string, string>();
  /** 0.5.4（P7b）：已执行的压缩边界序号（lifecycle 龄期计数的时钟；只在压缩边界内推进）。 */
  #compactionSeq = 0;
  /** 0.5.4（P7b）：handle → 首次存活压缩边界的序号（降冷龄期表；P7b 关闭时不增长）。 */
  #lifecycleMarks = new Map<string, number>();
  /** P8-r2（S3-3）：连续"低于 minClearChars 推迟"的次数（超过 COLD_DEFERRAL_MAX 强制清理）。 */
  #lifecycleDeferrals = 0;
  // ---- 0.5.4-P8 批次二 ----
  /** H2-⑨：会话级 L2 笔记清单（内存检索面；台账 plugin:tf-agent/note 是全量事实账）。
   *  每条 = { turn, step, text }（正文尾部的 [note: ...] 行，不进命令流）。
   *  S3-5（P8-r1）：任务边界清空（任务级检索面；跨任务残留会把旧任务的笔记重放进新任务）。 */
  #noteLog: Array<{ turn: number; step: number; text: string }> = [];
  /** 条件分支解析失败或不符合结构限制时记录原因，下一请求可见。
   *  S3-6（P8-r1）：任务边界清空（拒绝是任务级事实；跨任务注入旧拒绝 = 假陈述）。 */
  #branchRefusals: Array<{ cmdId: string; reason: string }> = [];
  /** P8-r3（S3-4）：driver records 的滚动上限（超限丢最旧；事实面已由台账落盘承担）。 */
  #recordsTrimNoted = false;
  /** 0.6.0 审查 P2：cacheStats 的跨 record-trim 累计和（records 滚动丢最旧后仍可外部复算）。 */
  #cacheProviderInputSum = 0;
  #cacheRequests = 0;
  #cacheResetCount = 0;
  /** P8-r3（结构件 A）：压缩边界**无条件**推进的次数（不受 resultLifecycle 开关影响；
   *  resultLifecycle 的 #compactionSeq 仍是它自己的龄期时钟）。L1 auto 的判据来源。 */
  #compactionCount = 0;
  /** 0.6.0：模型反馈驱动水位的会话级状态（usage 实测占用率 / 溢出信号 / 学习到的
   *  高水位与压缩后低水位）。feedback 模式的唯一判定输入；fixed 模式不读。 */
  #compactionFeedback: CompactionFeedbackState = createCompactionFeedback();
  #overflowRetryEstimate: number | null = null;
  /** 0.6.0：上一次压缩判定的反馈依据（overflow / feedback / estimate；fixed = null）。 */
  #lastCompactionBasis: 'overflow' | 'feedback' | 'estimate' | null = null;
  /** 0.5.4 调整批次：迟滞武装位——false = 上次压缩未把估算压回低水位，同一迟滞带内不再
   *  二次压缩（防每请求 rebase、缓存反复重置）；估算回落到 ≤lowWater 时重新武装。 */
  #compactionArmed = true;
  /** 0.5.4 调整批次：连续"压缩无进展"（压缩后估算未下降）计数——**连续 ≥ 2 次**才停止本任务
   *  后续压缩尝试（任务边界重置）。容错一次边际性 rebase（摘要+换基开销 ≈ 被丢块体积的临界
   *  情形：ratio≈1.02 属噪声级），同时拦住"每次 rebase 都买不到任何缩小"的真病态（防每请求
   *  rebase、缓存反复重置）。 */
  #compactionNoProgressStreak = 0;
  /** 0.5.4 调整批次：`compaction-no-progress`（droppable=0）台账本任务只落一次——
   *  否则每请求刷一条同样的台账（事实不变，只是噪声）。 */
  #compactionNoProgressLogged = false;
  /** v0.7.5：上一请求以「纯思考 / 截断续写」结束——先让模型完成这一轮思考再压缩，
   *  避免把进行中的思考链/续写上下文压掉（硬溢出/到达窗口上限时仍放行）。 */
  #deferCompactionForReasoning = false;
  #compactionDeferredLogged = false;
  /** v0.6.6：治理运行时指标（水位样本 / 重读跟踪 / 压缩账本 / 预热缓存）。 */
  readonly #governance = new GovernanceState();
  /** P1-3：压缩归档块构建的 BM25F 索引（懒构建，归档追加后失效重建）。 */
  #historyDocs: HistoryDoc[] = [];
  #historyIndex: HistoryIndex | null = null;
  #historyRecovered = false;
  /** P2-1：最近一次通过 schema + 台账校验的语义检查点（仅显式开启时非空）。 */
  #semanticCheckpoint: SemanticCheckpoint | null = null;
  #semanticAttemptAtCompaction: number | null = null;
  /** P2-5：所有者冲突只记一次台账（避免每请求刷）。 */
  #compactionOwnerLogged = false;
  /** P2-3：最近一次压缩归档的检查点相对路径（续压/恢复入口）。 */
  #lastArchiveCheckpoint: string | null = null;
  /** P1-6：预热缓存键（块数:字符数:强度），与摘要结果一一对应。 */
  /** P0-6：窗口收敛告警只记一次（避免每请求刷台账）。 */
  #windowWarned = false;
  /** P0-1：水位台账节流计数（每 10 个样本落一条，不刷屏）。 */
  #waterSamples = 0;
  /** P0-3：被 tf-peek 取回过的句柄（大观测退役的"被引用过"判据）。 */
  #peekedHandles = new Set<string>();
  /** P8-r3（S3-4）：命令指纹表（id → 指纹）——任务边界清空 cmd.body 后仍能判定"同 id 同内容"。 */
  #cmdFingerprints = new Map<string, string>();
  /** S3-4（P8-r1）：磁盘 sha16 缓存（abs path + mtime + size → 哈希）。压缩边界的状态块
   *  每路径算一遍全文件 sha 会阻塞事件循环；mtime/size 未变即复用。 */
  #diskShaCache = new Map<string, { mtimeMs: number; size: number; sha: string | null }>();
  /** P8-r1（S2-2）：上一次 durable 重放块的内容指纹（状态块文本 / 笔记条目集）。
   *  相同则跳过重放——否则每过一次压缩边界都无条件追加一份，上下文单调增长且反复失效缓存。 */
  #lastContentStateReplay: string | null = null;
  #lastNotesReplay: string | null = null;
  /** H2-⑦：模型已声明使用（tf-call）的宿主工具名——下一请求装配这些工具的完整 schema。 */
  #toolIndexRevealed = new Set<string>();
  // S3-1（P8-r1）：删除死字段 #lifecycleDeferredBelowThreshold（只写不读；台账
  // deferred-below-threshold 已是唯一可复核事实面，保留）。
  /** Only the current response can explicitly end a step. */
  #stepFinal: string | undefined;
  #cmdOrder = 0;
  /** 0.6.1（110 题归因 P1）：本流已成功解析的命令名——用于识别"自闭合命令后又补了一个
   *  冗余闭合标签"的 stray-close（重复闭合不丢信息，不值得烧一次纠错重入）。 */
  #streamParsedNames = new Set<string>();
  /** 重复命令的原结果回灌队列（幂等重发不重执行，但把内容回灌给丢失上下文的模型） */
  #pendingReplays: Array<{ cmdId: string; name: string; handle: string }> = [];
  /**
   * v0.3.2 连续性问题（真机 session-e4b9a89c）：请求之间模型看不到自己上一步的正文、
   * 命令与命令结果——0.3.x 只把观测注入"易变尾"一次（#reportedObservations 永不重放），
   * 易变尾每请求重建、从不进追加区。于是第 2 个请求之后模型看到的只有 system + 任务 +
   * 句柄目录行，模型侧原话"history is truncated / I don't have their content in context"，
   * 随后重复读同一文件、用占位 final 收场。修复：每步的正文 + 命令摘要落进追加区
   *（assistant/message 语义），已发出的易变尾在下一请求装配后转正为历史（只追加，前缀单调）。
   */
  #lastStepDigest: {
    turn: number;
    step: number;
    prose: string;
    cmdIds: readonly string[];
    natives: ReadonlyArray<{ id: string; name: string; arguments?: string }>;
  } | null = null;
  /** 已随请求发出、尚未转正进追加区的易变尾（含 step 归属，跨回合不转正）。 */
  #deliveredTail: { turn: number; step: number; blocks: RenderMessage[] } | null = null;
  // ---- v0.4.3 P0-6：wire 边界承诺前缀断言（升级清单 §2.7 两个盲区的修复）----
  /** 上一请求收尾后的稳定段基线（承诺前缀快照 + stableLen 分类锚点）。
   *  render() 内置 preflight 只守装配时的 stable；本基线把守卫延伸到"上一请求收尾后的
   *  stable"——转正块逐字节一致性与追加区不被改写由此断言兜底，且与易变尾块序完全
   *  解耦（v0.4.3.1：混合尾 error 前置不再误报 append-drift，核查 §2）。
   *  段边界（dropAppendHead）显式重置为 null（唯一合法的历史收缩通道）。 */
  #lastRequest: RequestBaseline | null = null;
  /** P0-6④：前缀违约接受计数（纯观测——0.6.1 起接受不产生任何额外请求/计费，限流退役）。
   *  （断言在发送前，"接受"= 记账后照常发送同一份 next，0 额外请求——核查 §4.2 用词。） */
  #prefixResendsTurn = 0;
  #prefixResendsSession = 0;
  /** 0.6.0：本回合前缀失败后的自动续跑次数（每回合清零）。 */
  #prefixAutoContinues = 0;
  /** 0.6.0（RA-5）：装配 plan 模式回退次数与最后一次原因（回退后本会话固定 host）。 */
  #assemblyFallbacks = 0;
  #assemblyFallbackReason: string | undefined = undefined;
  /** 0.6.0（RA-1）：最近一次成功投影的 plan（状态面可读；不影响发送）。 */
  #lastPlan: AssemblyPlan | null = null;
  /** 中止说明在同一回合只写一次。 */
  #fallbackFinalDelivered = false;
  /** 本回合命令集合，用于计算进展。 */
  readonly #turnCommandIds = new Set<string>();
  // ---- v0.4.3 P0-7①：尺子（request 记录的 resetSeq/resetCause/feedbackBytes）----
  /** 重置纪元（显式缓存重置点的单调计数）；resetCause = 最近一次成因。 */
  #resetSeq = 0;
  #resetCause: string | undefined = undefined;
  /** 本请求的反馈字节分类累计（注入位点累计；request 记录写入时快照并清零）。 */
  #feedbackBytes = { full: 0, dedup: 0, handle: 0 };
  /** 探针（faultPrefixDrift）已注入的回合集（oncePerTurn 语义）。 */
  readonly #faultDriftTurns = new Set<number>();
  /** 本步被截断的事实（parser truncated 事件 / finish=max-tokens）；非空即强制续写一次。 */
  #truncation: { reason: string; raw: string } | null = null;
  /** v0.4.0（自 0.3.3 回流）：畸形闭合标签（stray-close-tag）的定向纠错注入（一次性；
   *  见 malformedCloserNudge）。每任务只注入一次。 */
  #strayCloseNudge: string | null = null;
  /** 0.7.0：协议类一次性纠错队列（`bad-attribute-syntax` / 孤立闭合）。v0.7.0 之前是单槽，
   *  同一步两条 malformed 会互相覆盖（先 attr 后 stray → attr 文案被顶掉，模型永远看不到）。 */
  readonly #protocolNudges: string[] = [];
  #strayCloseGuided = false;
  /** 0.7.0：`bad-attribute-syntax` 的一次性纠错是否已注入。 */
  #attrSyntaxGuided = false;
  /** 0.6.1（110 题归因 P0 回退面）：PowerShell 方言解析错误的一次性纠正注入。
   *  只有实际踩到方言错误才注入（不占稳定前缀）。0.6.2（ISSUE-1）：每**回合**一次——
   *  长任务里模型会反复退回 POSIX，只在会话首错纠正等于后半程放任。 */
  #shellDialectNudge: string | null = null;
  #shellDialectGuided = false;
  /** v0.6.6 冒烟归因：Windows 上 `python3` 不存在（exit 9009）的一次性纠正台账。 */
  #python3AliasHinted = false;
  /** v0.6.6 冒烟归因：`python -c "…"` 内层双引号未转义 → shell 语法错误的一次性纠正。 */
  #shellQuotingHinted = false;
  /** 0.6.2：tf-bash 沙箱 ACL/runner 失败后已尝试过一次提权（每任务一次，避免反复弹批准）。 */
  #shellSandboxEscalated = false;
  /** 0.6.2（ISSUE-1）：实际观测到的执行器方言（来自工具输出特征；null = 未观测）。
   *  路由名不可信（宿主可能把 `bash` 工具实现成 PowerShell），以输出为准。 */
  #shellDialectActual: 'pwsh' | 'cmd' | 'posix' | null = null;
  /** 0.5.1（2.1）：思考通道（reasoning-delta）命中 `<tf-` 的一次性纠正注入。
   *  思考通道不进协议解析（0 执行），但也不能静默丢弃——记
   *  `protocol-error:reasoning-channel` 并注入一次纠正（每回合最多一次）。 */
  #reasoningNudge: string | null = null;
  /** reasoning-delta 的协议探测尾巴（`<tf-` 可能被拆在两个 chunk 里）。 */
  #reasoningProbeTail = '';
  #reasoningHit = false;
  #truncationRetries = 0;
  /** DSML/invoke 格式漂移，由回合循环统一纠正。 */
  #invalidInvoke = false;
  /** 本步命令 id 与原生调用（摘要用；流开始时重置） */
  #stepCommandIds: string[] = [];
  #stepWrites: CommandRecord[] = [];
  #stepTiming: TimingRange | null = null;
  #stepProfile = false;
  #stepNatives: Array<{ id: string; name: string; arguments?: string }> = [];
  /** 本步因同 id 不同内容/执行中而被拒绝的命令；不覆盖 #commands 里的原记录，
   *  仅用于错误可见面与 digest 如实渲染。 */
  #stepRejected = new Map<string, { name: string; target: string; detail: string }>();
  readonly #live: AssistantStream;
  /** 0.5.1（1.1）：本回合成功发出的阻塞式提问（tf-ask）。非空即"等待用户回答"——
   *  回合以 awaiting 收束，0 nudge / 0 额外请求（不把提问当成未完成的收尾）。 */
  #askPending: { cmdId: string; question: string } | null = null;

  constructor(ports: DriverPorts, config: StreamDriverConfig, renderer?: ContextRenderer, obs?: ObservationLedger) {
    // 0.6.4：模式先落默认值，再走原有构造路径（显式字段仍可覆盖数值项）。
    const modeSpec = getAgentMode(config.mode);
    const agentMode = normalizeAgentMode(config.mode);
    if (modeSpec !== undefined) {
      config = {
        ...config,
        channel: modeSpec.channel,
        tier: modeSpec.tier,
        review: modeSpec.review,
        protocolLevel: modeSpec.protocolLevel,
        enablePlan: config.enablePlan ?? modeSpec.enablePlan,
      };
    }
    this.#ports = ports;
    this.#live = new AssistantStream(ports);
    this.#configRef = config;
    this.#turnCounter = typeof config.initialTurn === 'number' && Number.isSafeInteger(config.initialTurn) && config.initialTurn > 0
      ? config.initialTurn
      : 0;
    // 0.5.2（审计 M17）：PTC 运行时描述符（装配层构造执行器时取得）——进协议段与状态面。
    this.#ptcDescriptor = ports.ptcDescriptor;
    // 0.6.1：惰性探针透传（setChannel('code') 与构造期补判用）。
    this.#codeSourceProbe = config.codeSourceProbe;
    // ---- 0.5.0 档位数值（§4.2 表；tier 只改数值）----
    const tierSpec = getTier(config.tier ?? DEFAULT_TIER);
    const tv = tierSpec.values;
    // ---- 0.5.0 代码通道三来源判定（§5.2）：装配层探测结果经 config.codeSource 注入；
    // 显式 codeChannelSource 绕过探测；来源皆无 → 拒绝进入，回退标准（不静默降级）。
    // 0.6.1：装载期探测可能早于宿主 PTC preset 挂载（preset 按窗口/会话选择）——
    // config.codeSource 缺失时先调惰性探针（codeSourceProbe）现判一次再定回退。----
    let requestedChannel: ChannelId = config.channel ?? DEFAULT_CHANNEL;
    let codeSource: 'preset' | 'bridge' | 'none' | undefined;
    if (requestedChannel === 'code') {
      if (config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge') {
        codeSource = config.codeChannelSource;
      } else if (config.codeSource !== undefined) {
        codeSource = config.codeSource;
      } else {
        const live = config.codeSourceProbe?.() ?? null;
        if (live !== null) {
          codeSource = live;
          (ports.onWarning ?? (() => {}))(`[stream-loop] 代码通道来源惰性探针命中 = ${live}（装载期探测为空——PTC 预设/ptcRuntime 后到，0.6.1）`);
        } else {
          codeSource = 'none';
        }
      }
      if (codeSource === 'none') {
        // §5.2 第三分支：拒绝进入代码通道，回退标准通道（warn + 台账 + 控制栏状态，
        // 绝不静默降级）。控制状态由 takeover/控制页读取 runtimeChannel 看到回退事实。
        const reason = 'PTC兼容模式不可用：未检测到 PTC 预设或 ptcRuntime（来源判定 none）——回退标准通道';
        (ports.onWarning ?? (() => {}))(`[stream-loop] ${reason}`);
        this.#channelFallback = reason;
        requestedChannel = DEFAULT_CHANNEL;
        codeSource = undefined;
      }
    }
    this.#requestedChannel = config.channel ?? DEFAULT_CHANNEL;
    this.#channel = requestedChannel;
    this.#codeSource = codeSource;
    // 代码通道可用来源（setChannel('code') 判据）：装配层探测结果 + 构造期惰性探针补判。
    // 两者皆空时**不定死**——setChannel 时还会走惰性探针（0.6.1：PTC 后到可进入）。
    this.#availableCodeSource = config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge'
      ? config.codeChannelSource
      : config.codeSource === 'preset' || config.codeSource === 'bridge'
        ? config.codeSource
        : this.#codeSource === 'preset' || this.#codeSource === 'bridge'
          ? this.#codeSource
          : null;
    const codeChannel = requestedChannel === 'code';
    // ---- 0.5.2：用户定义的行为上限（三层：全局 → 档位 → 通道；未定义 = 不限制）----
    // 0.6.0 复查修复：装配层原始值单独留存（preset replace 只清用户层，装配层保留）。
    this.#globalAssembly = mergeLimits(config.assemblyLimits);
    this.#limitLayers = {
      global: mergeLimits(config.limits),
      byChannel: {
        ...(config.limitsByChannel?.standard === undefined ? {} : { standard: mergeLimits(config.limitsByChannel.standard) }),
        ...(config.limitsByChannel?.code === undefined ? {} : { code: mergeLimits(config.limitsByChannel.code) }),
      },
      byTier: {
        ...(config.limitsByTier?.light === undefined ? {} : { light: mergeLimits(config.limitsByTier.light) }),
        ...(config.limitsByTier?.standard === undefined ? {} : { standard: mergeLimits(config.limitsByTier.standard) }),
        ...(config.limitsByTier?.deep === undefined ? {} : { deep: mergeLimits(config.limitsByTier.deep) }),
      },
    };
    const activeLimits = this.#limitsFor(requestedChannel, config.tier ?? DEFAULT_TIER);
    // 显式字段（config.maxSteps 等）压过 limits 层；两者都没定义 = 0（不限制）。
    const pickLimit = (explicit: number | undefined, key: Parameters<typeof limitOf>[1]): number =>
      explicit ?? (activeLimits[key] !== undefined ? limitOf(activeLimits, key) : 0);
    // 0.6.0：总开关先于 limits 生效——关掉折叠 = 三个阈值一起失效，避免"关了还在偷偷丢段"。
    // 0.6.0 正式版：contextRaw（完全不处理）是更开放的一档——折叠强制关，且去重抑制、
    // 效果折叠、读取/回灌/注入截断全部停用（内容原样进请求；预算类 limits 仍生效）。
    const contextRaw = config.contextRaw === true;
    const contextFold = !contextRaw && config.contextFold !== false;
    this.#cfg = {
      provider: config.provider,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      limits: activeLimits,
      // 调度常量（不是任务上限）：并行度缺省 3 与宿主 single-agent 调度一致，可用 limits 覆盖。
      maxParallelToolCalls: pickLimit(config.maxParallelToolCalls, 'maxParallelToolCalls') || 3,
      // Applied from explicit limit layers below, after #cfg is initialized.
      stallReentries: 0,
      maxSteps: 0,
      maxInputTokens: pickLimit(config.maxInputTokens, 'maxInputTokens'),
      compactAggressiveness: config.compactAggressiveness ?? tv.compactAggressiveness,
      compaction: this.#resolveCompaction(activeLimits),
      keepRecent: pickLimit(config.keepRecent, 'keepRecent'),
      maxSummaryChars: pickLimit(config.maxSummaryChars, 'maxSummaryChars'),
      peekBudgetChars: pickLimit(config.peekBudgetChars, 'peekBudgetChars'),
      // 0.6.0（PE-2）：锚点间隔可配（默认 200 = 0.5.0 行为不变；100 = 更密）。
      peekAnchorEvery: pickLimit(config.peekAnchorEvery, 'peekAnchorEvery') || DEFAULT_PEEK_ANCHOR_EVERY,
      effectElision: !contextRaw && config.effectElision !== false,
      // 0.5.2：折叠门槛不预设——未设（0）= 不折叠已验收效果（保留全部）。
      effectElisionKeepRecent: contextFold ? pickLimit(config.effectElisionKeepRecent, 'effectElisionKeepRecent') : 0,
      stateDigest: config.stateDigest !== false,
      surfaceCompaction: contextFold && config.surfaceCompaction !== false,
      contextFold,
      contextRaw,
      autoContinueOnPrefixFail: config.autoContinueOnPrefixFail !== false,
      spanLedger: !contextRaw && config.spanLedger !== false,
      // 0.5.4（P1）：三态分流开关。显式 'barrier-all' 才回退到 0.5.3 语义；
      // 其余任何取值（含未定义/拼错）一律 'auto'——与其它布尔开关同纪律（不静默改语义）。
      toolFlow: config.toolFlow === 'barrier-all' ? 'barrier-all' : 'auto',
      ...resolveDriverFeatures(config, ports.onWarning),
      peekIndex: config.peekIndex !== false,
      // 0.5.2：单次读取上限不预设（0 = 不限制，只投全文）；参考 32000（旧默认）。
      maxReadChars: pickLimit(config.maxReadChars, 'maxReadChars'),
      toolResultChars: pickLimit(config.toolResultChars, 'toolResultChars'),
      observationMaxChars: config.observationMaxChars ?? 0,
      prefixPolicy: config.prefixPolicy ?? 'auto',
      reasoningStrategy: config.reasoningStrategy === 'drop-stale' ? 'drop-stale' : 'provider-required',
      thinkingMode: typeof config.thinkingMode === 'string' && config.thinkingMode.trim() !== '' ? config.thinkingMode.trim() : 'disabled',
      rebaseBudgetRatio: config.rebaseBudgetRatio ?? 1.5,
      // 换基计数：-1 = 不限制（未定义），>=0 = 上限（0 = 本回合/本会话禁止换基）。
      maxRebasesPerTurn: config.maxRebasesPerTurn
        ?? (activeLimits.maxRebasesPerTurn !== undefined ? limitOf(activeLimits, 'maxRebasesPerTurn') : -1),
      maxRebasesPerSession: config.maxRebasesPerSession
        ?? (activeLimits.maxRebasesPerSession !== undefined ? limitOf(activeLimits, 'maxRebasesPerSession') : -1),
      surfacePolicy: config.surfacePolicy ?? 'reserved-only',
      channel: requestedChannel,
      tier: config.tier ?? DEFAULT_TIER,
      mode: agentMode,
      tierValues: tv,
      observeBudgetTokens: config.observeBudgetTokens ?? config.budgetTokens
        ?? (activeLimits.observeBudgetTokens !== undefined ? limitOf(activeLimits, 'observeBudgetTokens') : DEFAULT_BUDGET_TOKENS_OBSERVE),
      readFeedbackBudgetPerRequest: config.readFeedbackBudgetPerRequest
        ?? limitOf(activeLimits, 'readFeedbackBudgetPerRequest'),
      streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? 60_000,
      streamFirstTokenTimeoutMs: config.streamFirstTokenTimeoutMs ??
        ((config.streamIdleTimeoutMs ?? 60_000) <= 0 ? 0 : Math.max(120_000, config.streamIdleTimeoutMs ?? 0)),
      // 0.5.0（§7.5 双旋钮）：回灌侧默认 0 = 不截断（读取侧 maxReadChars 已控住）；
      // 8000 = 0.4.x 行为回退点。
      readFeedbackLimit: config.readFeedbackLimit ?? limitOf(activeLimits, 'readFeedbackLimit'),
      selfReadFeedback: config.selfReadFeedback ?? 'full',
      // 0.5.0：tf-code 通道 = channel==='code'（bridge 来源，本插件执行）或显式 enableCode。
      // preset 来源下执行器是宿主 tool-executor-ptc，本插件不执行 tf-code（让位，§5.3）。
      codeEnabled: ((codeChannel && codeSource === 'bridge') || config.enableCode === true)
        && ports.executeCode !== undefined,
      codeTimeoutMs: config.codeTimeoutMs,
      // 0.5.2：tf-code 配额不再预设（0 = 不限制，交给宿主 PTC 的 output-limit/超时）；
      // 用户可用 limits.codeMax* 收紧。
      codeQuota: {
        ...DEFAULT_CODE_QUOTA,
        ...(config.codeQuota ?? {}),
        maxSubcalls: config.codeQuota?.maxSubcalls ?? limitOf(activeLimits, 'codeMaxSubcalls'),
        maxOutputBytes: config.codeQuota?.maxOutputBytes ?? limitOf(activeLimits, 'codeMaxOutputBytes'),
        maxWallMs: config.codeQuota?.maxWallMs ?? limitOf(activeLimits, 'codeMaxWallMs'),
      },
      // 0.5.2：tf-code 值注入上限不预设（0 = 不限制）；参考 4000（旧默认）。
      codeValueInjectLimit: pickLimit(config.codeValueInjectLimit, 'codeValueInjectLimit'),
      // 0.5.2：原生结果单块上限不预设（0 = 不限制）；参考 6000（旧默认）。
      nativeResultLimit: pickLimit(config.nativeResultLimit, 'nativeResultLimit'),
      nativeToolSchemasEnabled: config.nativeToolSchemas !== undefined,
      enablePlan: config.enablePlan ?? true,
      review: config.review !== false,
      // shellTool / toolMapping 由装配层（createDriver 的 cfg）显式传入——此前只在
      // StreamDriverConfig 里声明、装配处从未接线，用户写的 shellTool/toolMapping 实际不生效。
      shellTool: config.shellTool ?? 'auto',
      shellSandbox: process.env.DSH_SANDBOX === 'off' || config.shellSandbox === 'off' ? 'off' : 'inherit',
      toolsHint: config.toolsHint === true || (config.toolsHint !== false && modeSpec !== undefined),
      resultProjection: normalizeResultProjection(contextRaw ? false : config.resultProjection, true),
      // 0.5.2：段边界阈值不预设（0 = 不限制）；参考 160000（旧默认）。
      segmentMaxChars: contextFold ? pickLimit(config.segmentMaxChars, 'segmentMaxChars') : 0,
      toolMapping: config.toolMapping ?? DEFAULT_TOOL_MAPPING,
      nativeTools: config.nativeTools === true,
      callCommand: config.callCommand !== false && ports.toolsService !== undefined,
      // 0.6.0（RA-5）：装配策略（缺省 host = 0.5.x 行为逐字节不变）
      assemblyPolicy: config.assemblyPolicy === 'plan' ? 'plan' : 'host',
      ...(config.assemblyFaultInject === undefined ? {} : { assemblyFaultInject: config.assemblyFaultInject }),
      strictAdmission: config.strictAdmission === true,
      // v0.4.3（P0-6 探针）：离线探针专用（生产不得设置）；undefined = 关闭，零开销。
      ...(config.faultPrefixDrift === undefined ? {} : { faultPrefixDrift: config.faultPrefixDrift }),
    };
    // 0.5.3：上限字段统一由 #applyLimitValues 落位（构造期与运行期同一条路径，
    // 避免"字面量里一套、setLimits 里另一套"——上一版正是因此导致面板改不动多数键）。
    this.#applyLimitValues(activeLimits);
    if (Object.keys(activeLimits).length === 0) {
      // 不限制是**用户的选择**，不是插件的默认值——装载时明确告知一次（不阻断）。
      (ports.onWarning ?? (() => {}))(
        '[stream-loop] 未设置任何行为上限（轮数/token/取回预算等）：任务不会被插件截断；'
        + '如需限制请用 limits（如 limits: { maxSteps: 40, maxInputTokens: 48000 }）或 `dsh-stream-agent limits --set maxSteps=40`',
      );
    }
    // ---- 0.5.0 协议面按通道组装（§3.2 能力矩阵；稳定前缀构造期冻结）----
    // standard：基座协议（full/lean/minimal）+ code 段（bridge 时）+ call 段 + append；
    // code+preset：协议段 0 字符（§5.3 完全让位）；system 也换成代码通道措辞（不引导 tf-*）；
    // code+bridge：只写 tf-code 用法（约 200 字符；不传 stateOwner/programFormat/sandboxPolicy）。
    // 0.5.4 调整批次：L1 笔记 auto——构造期 #compactionCount=0，section/capture 均关
    // （短任务零税）；首次压缩边界后由 #noteSectionTurnOnProtocol 换基开启。
    const texts = composeChannelTexts(requestedChannel, codeSource, this.#composeCfg(), config, ports.ptcDescriptor);
    this.#renderer = renderer ?? new ContextRenderer({
      system: texts.system,
      protocol: texts.protocol,
      toolSchemas: texts.toolSchemas,
      invariants: texts.invariants,
    });
    this.#surface = new ToolSurfaceHolder(ports.toolsService, {
      policy: this.#cfg.surfacePolicy,
      profile: config.toolSurface ?? 'standard',
      nativeTools: this.#cfg.nativeTools,
      callCommand: this.#cfg.callCommand,
      // 代码通道让位：模型侧无 tf-call（§5.3——"本插件对 ctx.tools 的注册数为 0，
      // 对 system prompt 的贡献为 0 字符"的可验证面之一）。
      callReserved: codeChannel,
    });
    this.#obs = obs ?? new ObservationLedger({
      starvationThreshold: config.starvationThreshold,
      spanLedger: this.#cfg.spanLedger,
      // 0.6.0 正式版：模型可见输出脱敏（默认开；redactOutput:false 是显式回退点）。
      redact: config.redactOutput !== false,
    });
    // 0.6.0（PE-3）：文件句柄 stat 校验的解析根（未注入 projectDir = 进程 cwd）。
    // 0.6.0 收口（核验 P2）：resolve 归一（相对 projectDir / 尾分隔符 / `..` 段）——
    // #changePath、回执 workspace、绑定 path 共用同一根形态。
    this.#files = new WorkspaceFiles(resolve(config.projectDir ?? process.cwd()), config.allowSensitivePaths === true);
    this.#workspaceRoot = config.projectDir !== undefined && config.projectDir !== '' ? this.#files.root : undefined;
    this.#warn = ports.onWarning ?? (() => {});
    this.#changes = new WorkspaceChanges(this.#files, {
      enabled: config.changeReceipts !== false,
      warn: this.#warn,
      receipt: entry => ports.onChangeReceipt?.(entry),
      log: data => this.#ledgerWrite('plugin:tf-agent/change', data),
      restored: (path, hash) => {
        if (ports.revisionFacts) this.#revisionGuard.noteWrite(path, hash);
        this.#noteFileMutation(path);
      },
    });
    this.#gate = ports.gate;
    // 0.5.0（附录 A）：taskBudget 配置 = 会话级预算初始值（任务指令可收窄）
    if (config.taskBudget !== undefined && config.taskBudget !== null) {
      if (typeof config.taskBudget.maxSteps === 'number') {
        this.#sessionLimits = { ...this.#sessionLimits, maxSteps: config.taskBudget.maxSteps };
      }
      if (typeof config.taskBudget.maxInputTokens === 'number') {
        this.#sessionLimits = { ...this.#sessionLimits, maxInputTokens: config.taskBudget.maxInputTokens };
      }
      this.#cfg.maxSteps = this.#sessionLimits.maxSteps ?? this.#cfg.maxSteps;
      this.#cfg.maxInputTokens = this.#sessionLimits.maxInputTokens ?? this.#cfg.maxInputTokens;
    }
  }

  /** 注入 ledger 通道（探针 C 定案的 plugin:tf-agent/* 落盘口；缺省只进内存 records）。 */
  attachLedger(sink: LedgerSink): void {
    this.#ledger = sink;
  }

  /** 运行时模型路由切换（Agent.model.select 的落点）。 */
  applySelection(selection: { provider?: string; model?: string; reasoningEffort?: string }): void {
    // Do not attribute an in-flight call or its private replay to another model.
    if (this.#turnController) {
      this.#pendingSelection = { ...this.#pendingSelection, ...selection };
      return;
    }
    const previous = this.#usingFunctions();
    const model = selection.model ?? this.#cfg.model;
    const provider = selection.provider ?? this.#cfg.provider;
    if (model !== this.#cfg.model || provider !== this.#cfg.provider) {
      this.#resetCompactionPolicy();
      this.#functionHistory.clear();
      this.#functionFallback = false;
      this.#cfg.model = model;
      this.#cfg.provider = provider;
      this.#configRef = { ...this.#configRef, model, provider };
      this.#syncFunctionProtocol(previous);
    }
    if (selection.reasoningEffort !== undefined) this.#cfg.reasoningEffort = selection.reasoningEffort;
  }

  /** v0.4.2：assistant 消息宿主来源的实时值（写入时取，不缓存；applySelection 后随动）。
   *  会话日志与请求装配共用；kind 固定 'model'。空串由 makeAssistantMessage 兜底为
   *  'unknown'（宿主校验拒绝空字符串）。 */
  modelSource(): ModelSourceInfo {
    return { kind: 'model', provider: this.#cfg.provider, model: this.#cfg.model };
  }

  /** v0.4.2：运行时缓存口径快照（控制页/对账用）。口径与 dsh-llm Usage 一致：
   *  计费输入 = 未命中输入 + 缓存读 + 缓存写。适配器从未上报缓存字段（离线 mock /
   *  旧宿主）时 cacheHitRatio 为 null——不把缺数据渲染成 0%。
   *  v0.4.3（P0-7①）：cacheHitRatio 是 **diagnostic-only**（分母随总量压缩收缩，比值
   *  不可跨实验比较——升级清单 §0.5）；对账主口径是聚合三元组 providerInputSum / requests /
   *  resetCount，全部可从 request 记录外部复算（providerInputSum = Σ providerInputTokens，
   *  requests = request 记录数，resetCount = 最后一条记录的 resetSeq）。 */
  cacheStats(): {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    billedInput: number;
    cacheHitRatio: number | null;
    /** v0.4.3 聚合三元组（可外部复算）：ΣproviderInputTokens / request 记录数 / 重置纪元。 */
    providerInputSum: number;
    requests: number;
    resetCount: number;
  } {
    const billedInput = this.#usage.inputTokens + this.#usage.cacheReadTokens + this.#usage.cacheWriteTokens;
    const cacheHitRatio = this.#usage.cacheReadTokens > 0 && billedInput > 0
      ? Math.round((this.#usage.cacheReadTokens / billedInput) * 100) / 100
      : null;
    let providerInputSum = 0;
    let requests = 0;
    let resetCount = 0;
    for (const rec of this.#records) {
      if (rec.kind !== 'request') continue;
      requests += 1;
      providerInputSum += rec.providerInputTokens ?? 0;
      resetCount = Math.max(resetCount, rec.resetSeq ?? 0);
    }
    // 0.6.0 审查 P2：records 超过 RECORDS_MAX 会丢最旧——聚合三元组改用跨 trim 的累计和，
    // 否则长会话的 ΣproviderInput/请求数会随滚动窗口缩水（与"会话累计"口径不符）。
    providerInputSum = Math.max(providerInputSum, this.#cacheProviderInputSum);
    requests = Math.max(requests, this.#cacheRequests);
    resetCount = Math.max(resetCount, this.#cacheResetCount);
    return {
      inputTokens: this.#usage.inputTokens,
      outputTokens: this.#usage.outputTokens,
      cacheReadTokens: this.#usage.cacheReadTokens,
      cacheWriteTokens: this.#usage.cacheWriteTokens,
      billedInput,
      cacheHitRatio,
      providerInputSum,
      requests,
      resetCount,
    };
  }

  /** Agent 层接线：会话 id（请求路由 stamp）与任务 id（gate 凭据绑定）。 */
  setIdentity(sessionId: string | undefined, taskId: string): void {
    if (this.#sessionId !== sessionId) {
      this.#historyDocs = [];
      this.#historyIndex = null;
      this.#historyRecovered = false;
    }
    this.#sessionId = sessionId;
    this.#taskId = taskId;
  }

  /** Agent 构造完成后回填引用：工具批的 agent 字段（fs 工具 session 解析依赖）。 */
  setAgent(agent: unknown): void {
    this.#agentRef = agent;
    // 0.5.2（审计 M4）：登记 agent → 驱动器，供 tf-code 子调用审计按会话路由。
    if (typeof agent === 'object' && agent !== null) DISPATCH_TARGETS.set(agent, this);
  }

  /** K2：回填会话工作区（tf-code resolve 透传用；factory 在 createDriver 闭包里解析）。
   *  未显式配置 projectDir 时，文件根/回执/版本守卫也随会话工作区，而不是进程 cwd
   *  （桌面端进程 cwd 是 DSH profile 目录，不能让 profile 里的同名文件污染工作区守卫）。 */
  setSessionCwd(cwd: string | undefined): void {
    const normalized = typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
    this.#sessionCwd = normalized;
    const configured = this.#configRef.projectDir;
    if (configured === undefined || configured === '') {
      if (normalized !== undefined) {
        this.#files.root = resolve(normalized);
        this.#workspaceRoot = this.#files.root;
      } else {
        this.#files.root = resolve(process.cwd());
        this.#workspaceRoot = undefined;
      }
    }
  }

  /** 0.5.2：回填 PTC 运行时描述符（装配层在 createCodeExecutor 构造时取得）。 */
  setPtcDescriptor(descriptor: PtcRuntimeDescriptor | undefined): void {
    this.#ptcDescriptor = descriptor;
  }

  /** F6：置位 resume 停机核对（"有意图无回执"；零注入——只阻断，不进上下文）。 */
  setResumeHalt(detail: string): void {
    this.#resumeHalt = detail;
  }

  /** F6：清除停机核对（人工核对完成后的出口）。 */
  clearResumeHalt(): void {
    this.#resumeHalt = null;
  }

  // ------------------------------------------------ 0.5.0 会话级控制（§4.6 优先级：任务指令 > 会话默认 > 装配上限）

  /**
   * 会话级通道切换（§4.6）。排队到下一个用户任务边界生效（§3.3 约束 5：任务进行中提交
   * 的切换请求排队，不中断当前任务）。切换 = 工具面 + 协议段变化 = 计划性换基（§8.3），
   * 受 maxRebasesPerSession 限流（超限拒绝并要求确认——R1）。
   * 代码通道需要装配层探测到来源（preset/bridge）；0.6.1：判据走**惰性探针**实时补判——
   * 装载期探测早于宿主 PTC preset 挂载时（窗口后开 PTC），这里现取 tools/ptcRuntime 再判，
   * 命中即更新缓存来源并放行；仍为空才拒绝进入并如实返回原因。
   */
  setChannel(channel: ChannelId): { ok: boolean; code?: string; detail?: string } {
    if (!isChannelId(channel)) return { ok: false, code: 'invalid-channel' };
    if (channel === this.#channel && this.#pendingChannel === null) return { ok: true };
    if (channel === 'code' && this.#availableCodeSource === null) {
      const live = this.#codeSourceProbe?.() ?? null;
      if (live !== null) {
        this.#availableCodeSource = live;
        this.#warn(`[stream-loop] setChannel('code')：惰性探针命中来源 ${live}（装载期探测为空——PTC 预设/ptcRuntime 后到，0.6.1）`);
      }
    }
    if (channel === 'code' && this.#availableCodeSource === null) {
      const detail = 'PTC兼容模式不可用：未检测到 PTC 预设或 ptcRuntime——拒绝进入，不静默降级（§5.2）';
      this.#warn(`[stream-loop] setChannel('code') 被拒：${detail}`);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'channel-refused', detail });
      return { ok: false, code: 'code-unavailable', detail };
    }
    if (this.#cfg.maxRebasesPerSession >= 0 && this.#rebasesSession >= this.#cfg.maxRebasesPerSession && channel !== this.#cfg.channel) {
      const detail = `本会话换基已达上限 ${this.#cfg.maxRebasesPerSession}（maxRebasesPerSession）：通道切换需要确认（R1）`;
      this.#warn(`[stream-loop] setChannel 排队被拒：${detail}`);
      return { ok: false, code: 'rebase-limit', detail };
    }
    this.#pendingChannel = channel;
    return { ok: true };
  }

  /** 会话级档位切换（只改数值，不换前缀不换基）。排队到任务边界生效。 */
  setTier(tier: TierId): { ok: boolean; code?: string } {
    if (!isTierId(tier)) return { ok: false, code: 'invalid-tier' };
    this.#pendingTier = tier;
    return { ok: true };
  }

  /**
   * 合并生效上限（纯查表，无副作用）：thinkflow 对齐默认层 → global → 档位 → 通道 → 运行期补丁。
   * 通道比档位更具体，因为"模式"首先指执行通道（标准/PTC兼容模式）。
   * 0.6.1：THINKFLOW_ALIGNED_LIMITS 是最底层默认（无 maxSteps——轮数一律不设上限）；
   * 用户/装配层显式写 0 = 主动"不限制"，同样压过默认层。
   */
  #limitsFor(channel: ChannelId, tier: TierId): LimitValues {
    const overrides = mergeLimits(
      this.#limitLayers.global,
      this.#limitLayers.byTier[tier],
      this.#limitLayers.byChannel[channel],
      this.#sessionLimits,
    );
    return mergeLimits(THINKFLOW_ALIGNED_LIMITS, overrides);
  }

  /** 运行期生效上限（控制栏/状态面/`limits` 子命令读取同一份投影）。 */
  limitsSnapshot(): LimitValues {
    return this.#cfg.limits;
  }

  /**
   * 0.5.4-P8（H1-②）：归一后的 tf-code 内环配置（装配层 createCodeExecutor 每次运行
   * 经 currentDriverRef 现取——disabled 时执行器走零代码路径，逐字节现状）。
   */
  codeLoopConfig(): Required<CodeLoopOptions> {
    return this.#cfg.codeLoop;
  }

  /**
   * P8-r1（S1）：内环安全面的装配取值（allowSensitivePaths 与 tf-read/tf-call 同一字段，
   * 现取——控制面板/装配改动即时生效，不缓存）。
   */
  codeLoopSecurity(): { allowSensitivePaths: boolean } {
    return { allowSensitivePaths: this.#configRef.allowSensitivePaths === true };
  }

  /** P8-r1（S1）：内环策略拒绝台账（密钥路径闸命中；失败可见且可复核，不静默）。 */
  writeCodeLoopPolicy(event: { kind: string; name: string; path: string }): void {
    this.#ledgerWrite('plugin:tf-agent/fault', { fault: event.kind, name: event.name, path: event.path });
  }

  /** 启动配置与面板热更新共用同一套水位优先级。 */
  #resolveCompaction(activeLimits: LimitValues): CompactionWatermarks {
    const config = this.#configRef;
    const compactionHighPercent = activeLimits.compactionHighPercent !== undefined
      ? limitOf(activeLimits, 'compactionHighPercent') : undefined;
    const compactionLowPercent = activeLimits.compactionLowPercent !== undefined
      ? limitOf(activeLimits, 'compactionLowPercent') : undefined;
    const compactionHigh = config.compactionHighWater
      ?? (compactionHighPercent === undefined ? undefined : compactionHighPercent / 100);
    const compactionLow = config.compactionLowWater
      ?? (compactionLowPercent === undefined ? undefined : compactionLowPercent / 100);
    const compactionInput = (compactionHigh !== undefined || compactionLow !== undefined
      || config.compactionMode !== undefined)
      ? {
          ...(config.compaction ?? {}),
          ...(config.compactionMode === undefined ? {} : { mode: config.compactionMode }),
          ...(compactionHigh === undefined ? {} : { highWater: compactionHigh }),
          ...(compactionLow === undefined ? {} : { lowWater: compactionLow }),
        }
      : (config.compaction ?? getAgentMode(config.mode)?.compaction);
    const compactionOptions = normalizeCompactionWatermarks(compactionInput);
    for (const message of compactionOptions.warnings) this.#ports.onWarning?.(`[stream-loop] ${message}`);
    return compactionOptions.options;
  }

  /**
   * 0.5.3：把一份上限投影写进生效配置（**唯一**落点）。
   *
   * 此前 `setLimits` 只更新 7 个字段，其余（重入/收束/回灌/tf-code 配额/段阈值…）
   * 要等下一次构造才生效——用户在控制面板改完看不到任何变化，等于"面板只能改两个数"。
   * 构造期与运行期共用本方法，保证两条路径逐字段一致。
   *
   * 纪律：显式装配字段（config.maxSteps 等）永远压过 limits（装配 > 用户面板），
   * 这是 0.5.0 就定下的层级；其余全部取 limits 或 0（不限制）。
   */
  #applyLimitValues(values: LimitValues): void {
    const cfg = this.#cfg;
    const config = this.#configRef;
    const pick = (explicit: number | undefined, key: Parameters<typeof limitOf>[1]): number =>
      explicit ?? (values[key] !== undefined ? limitOf(values, key) : 0);
    const inputLimit = pick(config.maxInputTokens, 'maxInputTokens');
    if (values.compactionHighPercent !== cfg.limits.compactionHighPercent
        || values.compactionLowPercent !== cfg.limits.compactionLowPercent
        || inputLimit !== cfg.maxInputTokens) {
      cfg.compaction = this.#resolveCompaction(values);
      this.#resetCompactionPolicy();
    }
    cfg.limits = values;
    cfg.stallReentries = config.stallReentries ?? config.maxReentries
      ?? values.stallReentries ?? values.maxReentries ?? 0;
    cfg.maxSteps = config.maxSteps ?? config.maxRequests ?? limitOf(values, 'maxSteps');
    cfg.maxInputTokens = inputLimit;
    cfg.keepRecent = pick(config.keepRecent, 'keepRecent');
    cfg.maxSummaryChars = pick(config.maxSummaryChars, 'maxSummaryChars');
    cfg.peekBudgetChars = pick(config.peekBudgetChars, 'peekBudgetChars');
    // 0.6.0（PE-2）：行锚间隔也走同一条落点（未设 = 200 默认，0 不是合法间隔）。
    cfg.peekAnchorEvery = pick(config.peekAnchorEvery, 'peekAnchorEvery') || DEFAULT_PEEK_ANCHOR_EVERY;
    // 0.6.0（审查 P1）：并行度也必须落在这里——否则面板改 maxParallelToolCalls 静默无效
    //（构造期用 3 兜底，运行期改不了）。
    cfg.maxParallelToolCalls = pick(config.maxParallelToolCalls, 'maxParallelToolCalls') || 3;
    cfg.effectElisionKeepRecent = cfg.contextFold ? pick(config.effectElisionKeepRecent, 'effectElisionKeepRecent') : 0;
    // 0.6.0 正式版：原样档 = 读取/回灌/注入截断全部停用（内容原样进请求）。
    cfg.maxReadChars = cfg.contextRaw ? 0 : pick(config.maxReadChars, 'maxReadChars');
    cfg.toolResultChars = cfg.contextRaw ? 0 : pick(config.toolResultChars, 'toolResultChars');
    cfg.segmentMaxChars = cfg.contextFold ? pick(config.segmentMaxChars, 'segmentMaxChars') : 0;
    cfg.maxRebasesPerTurn = config.maxRebasesPerTurn
      ?? (values.maxRebasesPerTurn !== undefined ? limitOf(values, 'maxRebasesPerTurn') : -1);
    cfg.maxRebasesPerSession = config.maxRebasesPerSession
      ?? (values.maxRebasesPerSession !== undefined ? limitOf(values, 'maxRebasesPerSession') : -1);
    cfg.observeBudgetTokens = config.observeBudgetTokens
      ?? config.budgetTokens
      ?? (values.observeBudgetTokens !== undefined ? limitOf(values, 'observeBudgetTokens') : DEFAULT_BUDGET_TOKENS_OBSERVE);
    cfg.readFeedbackBudgetPerRequest = config.readFeedbackBudgetPerRequest
      ?? limitOf(values, 'readFeedbackBudgetPerRequest');
    cfg.readFeedbackLimit = cfg.contextRaw ? 0 : (config.readFeedbackLimit ?? limitOf(values, 'readFeedbackLimit'));
    cfg.codeValueInjectLimit = cfg.contextRaw ? 0 : pick(config.codeValueInjectLimit, 'codeValueInjectLimit');
    cfg.nativeResultLimit = cfg.contextRaw ? 0 : pick(config.nativeResultLimit, 'nativeResultLimit');
    cfg.codeQuota = {
      ...DEFAULT_CODE_QUOTA,
      ...(config.codeQuota ?? {}),
      maxSubcalls: config.codeQuota?.maxSubcalls ?? limitOf(values, 'codeMaxSubcalls'),
      maxOutputBytes: config.codeQuota?.maxOutputBytes ?? limitOf(values, 'codeMaxOutputBytes'),
      maxWallMs: config.codeQuota?.maxWallMs ?? limitOf(values, 'codeMaxWallMs'),
    };
  }

  /**
   * 会话级上限调整（0.5.2）。允许任意 ≥0 的整数：插件不再预设装配上限，
   * 因此不存在"超过装配上限"的拒绝；0 = 该会话不限制。
   * 返回被接受/忽略的键，调用方据此展示（不静默）。
   */
  setLimits(patch: unknown, options: { replace?: boolean } = {}): { ok: boolean; accepted: LimitValues; ignored: string[] } {
    const sanitized = sanitizeLimitPatch(patch, 'setLimits');
    for (const message of sanitized.warnings) this.#warn(`[stream-loop] ${message}`);
    // 0.6.0 正式版：replace = 整组替换运行期层（预设应用 / 控制页"整组替换"同一语义）。
    // 0.6.0 复查修复：replace 同时清掉 global 层的**用户部分**（control.json 物化值）——
    // 此前只清 #sessionLimits，global 层构造期固化的旧 control.limits 继续生效，
    // raw/unlimited 预设应用后当前会话仍被旧上限硬杀（落盘正确但运行面残留）。
    // 装配层（assemblyLimits）保留：显式装配配置压过面板选择的层级不变。
    if (options.replace === true) this.#limitLayers.global = mergeLimits(this.#globalAssembly);
    const accepted = options.replace === true ? sanitized.values : mergeLimits(this.#sessionLimits, sanitized.values);
    this.#sessionLimits = accepted;
    const next = this.#limitsFor(this.#cfg.channel, this.#cfg.tier);
    // 0.5.3：所有上限字段共用同一个落点（此前只改 7 项，其余要重启才生效）。
    this.#applyLimitValues(next);
    this.#ledgerWrite('plugin:tf-agent/surface', { event: 'limits', limits: next, source: 'setLimits' });
    this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'limits', detail: `上限更新（${Object.keys(sanitized.values).length} 项）：maxSteps=${this.#cfg.maxSteps} maxInputTokens=${this.#cfg.maxInputTokens}` });
    return { ok: sanitized.warnings.length === 0, accepted, ignored: [...sanitized.warnings] };
  }

  /**
   * 会话级预算调整（§4.6 runtime.setBudget；0.5.2 起等价于 setLimits）。
   * maxSteps/maxInputTokens 两旋钮；undefined = 不改；0 = 不限制。
   * 保留旧方法名与返回形状（桌面页/CLI 已在用）。
   */
  setBudget(budget: { maxSteps?: number; maxInputTokens?: number }): { ok: boolean; code?: string; detail?: string } {
    const patch: LimitValues = {};
    if (budget.maxSteps !== undefined) patch.maxSteps = budget.maxSteps;
    if (budget.maxInputTokens !== undefined) patch.maxInputTokens = budget.maxInputTokens;
    const result = this.setLimits(patch);
    return {
      ok: result.ok,
      ...(result.ok ? {} : { code: 'invalid-limit', detail: result.ignored.join('; ') }),
    };
  }

  /** 旧模式别名（0.5.x 保留，0.6.0 移除）：legacy mode → (channel, tier) 两路排队。 */
  setMode(mode: string): { ok: boolean; code?: string; detail?: string; aliased?: boolean } {
    if (!isLegacyModeId(mode)) return { ok: false, code: 'invalid-mode' };
    const mapped = resolveLegacyMode(mode);
    this.#warn(`[stream-loop] setMode("${mode}") 是旧模式值，已按别名映射为 channel=${mapped.channel}/tier=${mapped.tier}`);
    const tierResult = this.setTier(mapped.tier);
    const channelResult = this.setChannel(mapped.channel);
    return {
      ok: channelResult.ok && tierResult.ok,
      ...(channelResult.ok ? {} : { code: channelResult.code, detail: channelResult.detail }),
      aliased: true,
    };
  }

  /**
   * 任务边界切换应用（pushUserTask 调用；§3.3 约束 5）。
   * 档位：只改数值（不换前缀不换基）。通道：计划性换基（rebuild 前缀四段 + 基线重置 +
   * [tf-stream:context-rebased] + cache-reset 记账）。
   */
  #applyPendingSwitches(): void {
    if (this.#pendingTier !== null) {
      const tier = this.#pendingTier;
      this.#pendingTier = null;
      if (tier !== this.#cfg.tier) {
        const tv = getTier(tier).values;
        this.#cfg.tier = tier;
        this.#cfg.tierValues = tv;
        // 0.5.2：档位不再携带预设上限——切换档位只换"该档位用户定义的那一层"。
        const limits = this.#limitsFor(this.#cfg.channel, tier);
        this.#applyLimitValues(limits);
        this.#cfg.compactAggressiveness = this.#configRef.compactAggressiveness ?? tv.compactAggressiveness;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'tier-switch', detail: `档位 → ${tier}（只改数值，不换基）：maxSteps=${this.effectiveLimits().maxSteps} maxInputTokens=${this.effectiveLimits().maxInputTokens}` });
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'tier-switch', tier, maxSteps: this.effectiveLimits().maxSteps, maxInputTokens: this.effectiveLimits().maxInputTokens });
      }
    }
    if (this.#pendingChannel !== null) {
      const next = this.#pendingChannel;
      this.#pendingChannel = null;
      if (next === this.#cfg.channel) return;
      if (next === 'code' && this.#availableCodeSource === null) {
        this.#warn('[stream-loop] 任务边界通道切换被拒：代码通道来源不可用（不静默降级）');
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'channel-refused', detail: '任务边界切换到 code 被拒：来源判定 none' });
        return;
      }
      const previous = this.#cfg.channel;
      this.#channel = next;
      this.#cfg.channel = next;
      // 0.5.2：通道维度的上限（"各个模式"各自的轮数/token 上限）随通道切换生效。
      {
        const limits = this.#limitsFor(next, this.#cfg.tier);
        this.#applyLimitValues(limits);
      }
      this.#codeSource = next === 'code' ? this.#availableCodeSource! : undefined;
      // 0.6.1 审计 P1：codeEnabled 在构造期冻结，任务边界切到 code 后仍为 false，导致
      // 协议声明 tf-code 但执行全报 no-code-channel。按与构造器同一规则重算。
      this.#cfg.codeEnabled = (((next === 'code') && this.#codeSource === 'bridge') || this.#configRef.enableCode === true)
        && this.#ports.executeCode !== undefined;
      const texts = composeChannelTexts(next, this.#codeSource, this.#composeCfg(), this.#protocolConfig(), this.#ptcDescriptor);
      const contextTokens = estimatePromptTokens(this.#renderer.stableMessages());
      // 计划性换基（§8.3）：重置 preflight 基线 + 前缀组件更新 + policyLog（planned-rebase）
      this.#renderer.rebase({
        reason: `通道切换 ${previous} → ${next}（任务边界）`,
        system: texts.system,
        protocol: texts.protocol,
        toolSchemas: texts.toolSchemas,
        invariants: texts.invariants,
        contextTokens,
      });
      markPlannedRebase(this.#sessionId);
      // 模型可见一行（§8.6 实现要求 1）：进追加区（durable，下一请求必然可见）
      this.#renderer.appendHistory({ role: 'user', content: contextRebasedLine(`通道切换 → ${next === 'code' ? '代码' : '标准'}通道`) });
      // wire 承诺基线作废（新时代第一条请求）
      this.#lastRequest = null;
      this.#resetSeq += 1;
      this.#resetCause = 'channel-switch';
      this.#rebasesSession += 1;
      this.#rebasesTask += 1;
      this.#noteCacheReset('channel-switch', contextTokens);
      this.#surface.setCallReserved(next === 'code');
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'channel-switch',
        detail: `通道 ${previous} → ${next}（来源=${this.#codeSource ?? '-'}）：计划性换基 + cache-reset（contextTokens≈${contextTokens}）`,
      });
      this.#ledgerWrite('plugin:tf-agent/surface', { event: 'channel-switch', from: previous, to: next, source: this.#codeSource ?? null, rebase: 'planned', contextTokens });
    }
  }

  /** 0.5.0（§8.6 实现要求 2）：cache-reset 事件——cause / contextTokens / estimatedColdCost。 */
  #noteCacheReset(cause: string, contextTokens: number): void {
    const record: DriverRecord = {
      seq: ++DRIVER_SEQ,
      kind: 'cache-reset',
      cause,
      contextTokens,
      estimatedColdCost: contextTokens,
    };
    this.#record(record);
    this.#ledgerWrite('plugin:tf-agent/cache', { cause, contextTokens, estimatedColdCost: contextTokens, at: new Date().toISOString() });
  }

  #resetCompactionPolicy(): void {
    // 换模型、窗口或水位后，旧占用率与新策略不可比。溢出硬信号仍需处理。
    const { overflows, overflowPending } = this.#compactionFeedback;
    this.#compactionFeedback = { ...createCompactionFeedback(), overflows, overflowPending };
    this.#compactionArmed = true;
    this.#compactionNoProgressStreak = 0;
    this.#compactionNoProgressLogged = false;
  }

  #effectiveWatermarks(): { highWater: number; lowWater: number } {
    const configured = this.#cfg.compaction;
    return configured.mode === 'feedback'
      ? feedbackEffectiveWatermarks(this.#compactionFeedback, configured)
      : configured;
  }

  /**
   * 单请求上下文上限触顶时的压缩（C 上限旋钮的落点）。在每次装配前判定：
   *  - 估算 tokens ≥ triggerRatio × maxInputTokens → 压缩旧段（整块、保 keepRecent、
   *    不越过当前任务块起点），产物 = 确定性摘要（kernel/compaction.ts，纯函数）+
   *    原文句柄化（obs，可 tf-peek / request:N 取回）；
   *  - 计划性换基（§8.3）：rebase() 重置基线 + [tf-stream:context-rebased] 注入 +
   *    cache-reset 记账（cause='compaction'）；
   *  - 受 maxRebasesPerTurn / maxRebasesPerSession 限流（超限跳过本次压缩，不静默——
   *    记 fault）；surfaceCompaction=false（回退点）与 maxInputTokens=0 时不压缩。
   */
  async #maybeCompactForInputBudget(turn: number, completedSteps: number): Promise<void> {
    if (!this.#cfg.surfaceCompaction) return;
    const governance = this.#cfg.governance;
    // P2-5：单一压缩所有者——检测到宿主 basic / Weave / 其它压缩器时拒绝共存（不双压）。
    if (governance.enabled) {
      const owner = detectCompactionOwner(governance.owner);
      if (owner.refuse) {
        if (!this.#compactionOwnerLogged) {
          this.#compactionOwnerLogged = true;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-owner-conflict', detail: owner.detail });
          this.#ledgerWrite('plugin:tf-agent/fault', {
            fault: 'compaction-owner-conflict', turn, owner: owner.owner, detail: owner.detail,
          });
        }
        return;
      }
    }
    const maxInputConfigured = this.effectiveLimits().maxInputTokens;
    if (maxInputConfigured <= 0) return;
    // 估算 = 稳定段 + 待转正尾块（上一请求发出、下一请求仍携带的部分）——触发判定看
    // "下一请求的真实体积"，只看 stable 会漏掉刚注入的大块观测（真机形态）。
    const stable = this.#renderer.stableMessages();
    let pendingTail = governance.enabled ? this.#renderer.pendingMessages() : this.#deliveredTail?.blocks ?? [];
    // 0.5.2（审计 C-11）：原生通道的 tools schema 也占上下文，却不在 messages 里——
    // 不计入会让"上下文有多大"永远低估（大工具面下压缩触发太晚）。
    const toolsChars = this.#toolChars();
    let estimated = estimatePromptTokens([...stable, ...pendingTail], toolsChars);
    const watermarks = this.#cfg.compaction;
    const effectiveWatermarks = this.#effectiveWatermarks();
    // P0-6：provider/model → 有效窗口。配置值高于模型窗口时收敛并显式告警（不静默）。
    const windowResolution: WindowResolution = governance.enabled
      ? resolveRuntimeWindow({
          model: this.#cfg.model,
          configuredMaxInput: maxInputConfigured,
          highWater: effectiveWatermarks.highWater,
          governance,
        })
      : {
          window: 0,
          maxInput: maxInputConfigured,
          highWaterTokens: Math.floor(maxInputConfigured * effectiveWatermarks.highWater),
          source: 'config',
        };
    const maxInput = windowResolution.maxInput;
    if (maxInput <= 0) return;
    if (governance.enabled && windowResolution.warning !== undefined && !this.#windowWarned) {
      this.#windowWarned = true;
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-window-clamped',
        detail: windowResolution.warning,
      });
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'compaction-window-clamped', turn, detail: windowResolution.warning,
        configuredMaxInput: maxInputConfigured, modelWindow: windowResolution.window, effectiveMaxInput: maxInput,
      });
    }
    const feedbackMode = watermarks.mode === 'feedback';
    const overflow = this.#compactionFeedback.overflowPending;
    // 0.5.4 调整批次（护栏①）：迟滞——上次压缩没压回低水位（armed=false）时，只有占用率
    // 回落到 ≤lowWater 或涨回 ≥highWater 才重新武装；否则同一迟滞带内不二次压缩。
    // 护栏②：连续两次无进展 → 本任务不再尝试。但供应商已报溢出的硬信号必须放行
    // （否则上下文越涨越溢，却因旧的无进展计数永远不压）；放行同时重置计数。
    if (this.#compactionNoProgressStreak >= 2) {
      if (!overflow) return;
      this.#compactionNoProgressStreak = 0;
    }
    if (!this.#compactionArmed) {
      // 硬信号优先：供应商已报上下文溢出 → 迟滞带不阻挡本次压缩（否则可能连发溢出）。
      if (overflow) {
        this.#compactionArmed = true;
      } else if (feedbackMode) {
        // feedback 模式：预计占用 = 估算 × 校准系数（水位本身由模型反馈学习）。
        const ratio = feedbackFillRatio(this.#compactionFeedback, estimated, maxInput);
        if (!compactionArmedRatio(ratio, effectiveWatermarks)) return;
        this.#compactionArmed = true;
      } else if (!compactionArmed(estimated, maxInput, effectiveWatermarks)) {
        return;
      } else {
        this.#compactionArmed = true;
      }
    }
    const decision = feedbackMode || overflow
      ? shouldCompactByFeedback(this.#compactionFeedback, estimated, {
          maxInputTokens: maxInput,
          maxSteps: this.effectiveLimits().maxSteps,
          aggressiveness: this.#cfg.compactAggressiveness,
          compaction: overflow && !feedbackMode ? { ...watermarks, mode: 'feedback' } : watermarks,
        })
      : shouldCompact(estimated, {
          maxInputTokens: maxInput,
          maxSteps: this.effectiveLimits().maxSteps,
          aggressiveness: this.#cfg.compactAggressiveness,
          compaction: watermarks,
        });
    this.#lastCompactionBasis = feedbackMode || overflow ? (decision.basedOn ?? null) : null;
    const compactOptions = {
      keepRecent: 0,
      maxSummaryChars: this.#cfg.maxSummaryChars,
      aggressiveness: this.#cfg.compactAggressiveness,
    };
    const fill = feedbackMode ? feedbackFillRatio(this.#compactionFeedback, estimated, maxInput) : estimated / maxInput;
    if (!decision.compact) {
      if (governance.enabled && governance.prewarm && fill >= decision.highWater * 0.9) {
        const preview = stable.slice(1, 65).flatMap((message, index) =>
          this.#isPinnedTaskBlock(message, index) ? [] : [this.#compactItemFor(message)]);
        this.#governance.prewarm(preview, compactOptions);
      }
      return;
    }
    // 思考中间不压缩：上一请求只有思考/被截断续写时，下一请求先让思考收束；只有硬溢出
    // 或已到模型窗口上限才放行，避免把正在进行的推理/续写上下文压掉。
    if (this.#deferCompactionForReasoning && !overflow && estimated < maxInput) {
      if (!this.#compactionDeferredLogged) {
        this.#compactionDeferredLogged = true;
        this.#ledgerWrite('plugin:tf-agent/compaction', {
          event: 'deferred-reasoning', turn, completedSteps, estimated, maxInput,
          highWaterTokens: windowResolution.highWaterTokens,
        });
      }
      return;
    }
    // 0.6.0：实测/估算校准——目标水位是"实际 token"，扫描用的投影是"估算 token"，
    // 有校准系数时先把目标换算到估算口径（避免估算系统性偏高/偏低导致丢多/丢少）。
    const calibration = feedbackMode ? feedbackCalibration(this.#compactionFeedback) : null;
    const targetEstimateTokens = calibration === null
      ? decision.targetTokens
      : Math.max(1, Math.floor(decision.targetTokens / calibration));
    const highEstimate = Math.floor(decision.highWater * maxInput / (calibration ?? 1));
    const focus = focusWords([...this.#activeSteerBlocks, this.#taskPromptText].join('\n'));
    const underHardPressure = fill >= 1 || overflow;
    if (governance.enabled && governance.stage1Mask && governance.cutStrategy !== 'head-drop' && underHardPressure) {
      const before = estimated;
      if (this.#maskPendingObservations(turn, Math.max(1, estimated - targetEstimateTokens))) {
        pendingTail = this.#renderer.pendingMessages();
        estimated = estimatePromptTokens([...stable, ...pendingTail], toolsChars);
        this.#ledgerWrite('plugin:tf-agent/compaction', {
          event: 'pending-observation-mask', turn, estimatedBefore: before, estimatedAfter: estimated,
        });
        if (estimated < highEstimate && (this.#overflowRetryEstimate === null || estimated < this.#overflowRetryEstimate)) {
          this.#compactionArmed = true;
          this.#compactionNoProgressStreak = 0;
          this.#clearOverflowPending();
          return;
        }
      }
    }
    if ((this.#cfg.maxRebasesPerTurn >= 0 && this.#rebasesTurn >= this.#cfg.maxRebasesPerTurn)
      || (this.#cfg.maxRebasesPerSession >= 0 && this.#rebasesSession >= this.#cfg.maxRebasesPerSession)) {
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-skipped', detail: `换基限流（turn ${this.#rebasesTurn}/${this.#cfg.maxRebasesPerTurn}，session ${this.#rebasesSession}/${this.#cfg.maxRebasesPerSession}）——跳过压缩` });
      this.#clearOverflowPending();
      return;
    }
    const minGain = governance.enabled && governance.netBenefitGate ? Math.min(256, Math.max(1, Math.floor(maxInput * 0.01))) : 1;
    const appendForMask = stable.slice(1);
    let stage: { projected: number; rewriteTokens: number; commit: () => void } | undefined;
    if (governance.enabled && governance.stage1Mask && governance.cutStrategy !== 'head-drop' && appendForMask.length > 0) {
      const proposed = planObservationMasking(
        appendForMask.map((message, index) => ({
          content: this.#isPinnedTaskBlock(message, index) ? '' : message.content,
          blocksAgo: appendForMask.length - 1 - index,
          referenced: this.#blockWasReferenced(message.content),
        })),
        {
          maskMinTokens: governance.maskMinTokens,
          retireTokens: governance.retireTokens,
          retireAfterBlocks: governance.retireAfterBlocks,
        },
      );
      const marker = contextRebasedLine('Stage-1 掩码（零模型）');
      // Start at the end so we keep the longest possible unchanged cache prefix.
      const rewrites: Array<string | null> = Array.from({ length: appendForMask.length }, () => null);
      const maskPlan = { rewrites, maskedBlocks: 0, retiredBlocks: 0, savedChars: 0 };
      let gain = 0;
      const requiredGain = Math.max(minGain, estimated - targetEstimateTokens) + contentTokenWeight(marker);
      // Preserve the most recent result while a cheaper cut exists.
      for (let index = 0; index < rewrites.length - (underHardPressure ? 0 : 1) && gain < requiredGain; index++) {
        let replacement = proposed.rewrites[index];
        if (replacement === null || replacement === undefined) continue;
        const original = appendForMask[index]!.content;
        const evidence = evidenceLines(original, focus, 3, 170).filter(line => !replacement!.includes(line.slice(line.indexOf(' ') + 1)));
        if (evidence.length) replacement += '\n' + evidence.join('\n');
        const saved = contentTokenWeight(original) - contentTokenWeight(replacement);
        if (saved <= 0) continue;
        rewrites[index] = replacement;
        gain += saved;
        maskPlan.maskedBlocks += 1;
        maskPlan.retiredBlocks += Number(replacement.startsWith('[retired tool-result'));
        maskPlan.savedChars += original.length - replacement.length;
      }
      if (maskPlan.maskedBlocks > 0) {
        const projectedAfterMask = estimatePromptTokens([
          stable[0]!,
          ...appendForMask.map((message, index) => ({ ...message, content: rewrites[index] ?? message.content })),
          { role: 'user', content: marker },
          ...pendingTail,
        ], toolsChars);
        const firstRewrite = rewrites.findIndex((entry) => entry !== null);
        const reusedTokens = estimatePromptTokens(stable.slice(0, 1 + firstRewrite), toolsChars);
        const rewriteTokens = Math.max(0, projectedAfterMask - reusedTokens);
        if (estimated - projectedAfterMask >= (underHardPressure ? 1 : minGain)) {
          const commit = (): void => {
            const maskedIndices: number[] = [];
            for (let i = 0; i < maskPlan.rewrites.length; i += 1) {
              if (maskPlan.rewrites[i] !== null) maskedIndices.push(i);
            }
            // P0-7：先归档再改写；归档失败 → fail-open，保留原文、不做本次压缩。
            let archivePath = '';
            if (governance.wal) {
              const summaryHash = sha256Text(
                maskPlan.rewrites.filter((x): x is string => x !== null).join('\n'),
              );
              const archive = archiveCompactionBlocks({
                projectDir: this.#files.root,
                dir: governance.archiveDir,
                sessionId: this.#sessionId,
                turn,
                entries: maskedIndices.map((i) => ({ role: appendForMask[i]!.role, content: appendForMask[i]!.content })),
                summaryHash,
                pageSize: governance.archivePageSize,
                resumable: governance.resumable,
              });
              if (!archive.ok) {
                this.#record({
                  seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-wal-failed',
                  detail: `Stage-1 掩码归档失败：${archive.error ?? 'unknown'}——保留原文，不压缩`,
                });
                this.#ledgerWrite('plugin:tf-agent/fault', {
                  fault: 'compaction-wal-failed', turn, strategy: 'stage1-mask', error: archive.error ?? 'unknown',
                });
                this.#clearOverflowPending();
                return;
              }
              archivePath = archive.path;
              this.#lastArchiveCheckpoint = archive.checkpointPath;
            }
            if (governance.history) this.#indexArchivedBlocks(appendForMask, maskedIndices, turn, archivePath);
            this.#renderer.dropAppendHead(0, { reason: 'Stage-1 掩码（零模型；不生成摘要、不丢块）' });
            const rewrite = this.#renderer.rewriteAppendContents((_block, index) => maskPlan.rewrites[index] ?? null);
            this.#compactionCount += 1;
            this.#renderer.rebase({ reason: 'Stage-1 掩码（零模型）', contextTokens: estimated });
            markPlannedRebase(this.#sessionId);
            this.#renderer.appendHistory({ role: 'user', content: marker });
            this.#lastRequest = null;
            this.#resetSeq += 1;
            this.#resetCause = 'compaction';
            this.#deliveredContentSeen.clear();
            this.#obs.invalidateDelivered('compaction');
            this.#rebasesTurn += 1;
            this.#rebasesSession += 1;
            this.#rebasesTask += 1;
            this.#noteCacheReset('compaction', estimated);
            const estimatedAfter = this.#estimateAfterCompaction();
            this.#compactionFeedback = markCompactionPerformed(this.#compactionFeedback);
            this.#compactionArmed = feedbackMode
              ? compactionArmedRatio(feedbackFillRatio(this.#compactionFeedback, estimatedAfter, maxInput), effectiveWatermarks)
              : compactionArmed(estimatedAfter, maxInput, watermarks);
            this.#record({
              seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction',
              detail: `Stage-1 掩码（零模型）：${maskPlan.maskedBlocks} 块（退役 ${maskPlan.retiredBlocks}）省 ${maskPlan.savedChars} 字符；estimated ${estimated}→${estimatedAfter}；不生成摘要、不丢块`,
            });
            this.#ledgerWrite('plugin:tf-agent/compaction', {
              event: 'stage1-mask', turn, strategy: 'tail-retire',
              maskedBlocks: maskPlan.maskedBlocks, retiredBlocks: maskPlan.retiredBlocks,
              savedChars: maskPlan.savedChars, rewriteBlocks: rewrite.rewritten,
              estimatedBefore: estimated, estimatedAfter, archivePath,
              checkpoint: this.#lastArchiveCheckpoint,
            });
            this.#governance.recordCompaction({
              strategy: 'stage1-mask', estimatedBefore: estimated, estimatedAfter,
              savedTokens: estimated - estimatedAfter, rewriteTokens, summaryTokens: 0,
              floorTokens: estimatedAfter, cacheHitDelta: null,
              reason: '阶段一掩码', at: new Date().toISOString(),
            });
          };
          stage = { projected: projectedAfterMask, rewriteTokens, commit };
        }
      }
    }
    const stageFits = stage !== undefined && stage.projected <= Math.min(highEstimate - 1, Math.max(targetEstimateTokens, highEstimate * .62));
    if (stage !== undefined && (stage.projected <= targetEstimateTokens || (stageFits && governance.cutStrategy === 'tail-retire'))) {
      stage.commit();
      return;
    }
    // 可压缩块 = 追加区头部、不越过当前任务块起点（#segmentKeepFrom）、
    // 保底留 keepRecent 块不压（确定性摘要的"保留最近"纪律）。
    const totalBlocks = this.#renderer.appendBlockCount;
    let keepFloor = Math.max(this.#segmentKeepFrom, this.#cfg.keepRecent);
    let floorBudgetTokens = 0;
    if (governance.enabled) {
      // P0-2：地板按 token 预算（不再只按条数）——keepRecent 仍作条数上限；
      // 预算 = clamp(0.5×lowWater×maxInput, floorMin, floorMax)（缺省 8k–32k）。
      const appendMessagesForFloor = stable.slice(1);
      const tailBudget = Math.max(0, Math.floor((targetEstimateTokens - estimatePromptTokens([stable[0]!, ...pendingTail], toolsChars)) * .6));
      const floorPlan = planTokenFloor({
        messageTokens: appendMessagesForFloor.map((m) => estimatePromptTokens([m])),
        keepRecentMessages: this.#cfg.keepRecent,
        lowWater: decision.lowWater,
        maxInputTokens: maxInput,
        minFloorTokens: Math.min(tailBudget, governance.floorMinTokens),
        maxFloorTokens: Math.min(tailBudget, governance.floorMaxTokens),
      });
      keepFloor = floorPlan.floorMessages;
      floorBudgetTokens = floorPlan.floorTokens;
    }
    const droppable = totalBlocks - keepFloor;
    if (droppable <= 0) {
      if (stage !== undefined && (stageFits || underHardPressure)) {
        stage.commit();
        return;
      }
      this.#clearOverflowPending();
      // 0.5.4 调整批次（护栏②）：可压缩块为 0 = 这次尝试不会产生任何进度。事实落
      // `compaction-no-progress` 台账（本任务只落一条，不每请求刷）——但**不计入连停计数**：
      // 此刻没有 rebase 发生（零缓存重置代价），而历史随后增长即可恢复可压缩块
      //（典型：首个大观测刚越过水位、keepFloor 还覆盖全部块）。只有"真的压了一次、
      // 估算却没降"才累计连停计数（连续 ≥ 2 次停掉后续尝试，防每请求 rebase）。
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-skipped', detail: `${decision.reason}，但可压缩块为 0（keepFloor=${keepFloor} ≥ 总块数 ${totalBlocks}）——不压缩，照常发送` });
      if (!this.#compactionNoProgressLogged) {
        this.#compactionNoProgressLogged = true;
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'compaction-no-progress', turn, reason: 'no-droppable-blocks',
          estimated, maxInputTokens: maxInput, keepFloor, totalBlocks,
          highWater: decision.highWater, lowWater: decision.lowWater, compactionCount: this.#compactionCount,
        });
      }
      return;
    }
    const appendMessages = stable.slice(1);
    const preserveIndices = new Set<number>();
    if (governance.enabled) {
      for (const [index, message] of appendMessages.entries()) {
        if (this.#isPinnedTaskBlock(message, index)) preserveIndices.add(index);
      }
    }
    const rebasedLine = contextRebasedLine('压缩');
    const fixedMessages = [stable[0]!, { role: 'user' as const, content: rebasedLine }, ...pendingTail];
    const candidates = appendMessages.slice(0, droppable);
    const items = candidates.flatMap((message, index) => preserveIndices.has(index) ? [] : [this.#compactItemFor(message)]);
    const plan = governance.enabled ? (() => {
      // Include retained tail, pinned blocks, pending messages, tools and the rebase marker.
      const charCap = compactOptions.maxSummaryChars || 32000;
      const reserve = Math.max(96, Math.min(charCap, Math.floor(targetEstimateTokens * .26)));
      let remaining = estimatePromptTokens([...fixedMessages, ...appendMessages], toolsChars);
      let dropCount = 0, removed = 0;
      for (const [i, block] of candidates.entries()) {
        if (preserveIndices.has(i)) continue;
        remaining -= contentTokenWeight(block.content);
        dropCount = i + 1;
        removed++;
        if (remaining + reserve <= targetEstimateTokens) break;
      }
      const budget = Math.max(96, Math.min(reserve, targetEstimateTokens - remaining));
      const summaryText = evidenceSummary(items.slice(0, removed), focus, charCap, budget, contentTokenWeight);
      return {dropCount, summaryText, projected: remaining + contentTokenWeight(summaryText)};
    })() : planCompactionPrefix({
      items,
      blocks: candidates,
      preserveIndices,
      options: compactOptions,
      totalTokens: promptContentTokens([...fixedMessages, ...(governance.enabled ? appendMessages : candidates)]),
      extraTokens: Math.ceil(toolsChars / 4),
      target: targetEstimateTokens,
      measure: contentTokenWeight,
    });
    const dropCount = plan.dropCount;
    if (dropCount === 0 || plan.projected >= estimated) {
      if (stage !== undefined && (stageFits || underHardPressure)) {
        stage.commit();
        return;
      }
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-skipped',
        detail: '压缩候选无法减少完整请求的上下文' });
      if (!this.#compactionNoProgressLogged) {
        this.#compactionNoProgressLogged = true;
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'compaction-no-progress', turn, reason: 'projection-not-smaller',
          estimated, projected: Number.isFinite(plan.projected) ? plan.projected : estimated,
          droppableBlocks: droppable, droppedBlocks: dropCount,
        });
      }
      this.#clearOverflowPending();
      return;
    }
    const archivedIndices = candidates.slice(0, dropCount).flatMap((_, index) => preserveIndices.has(index) ? [] : [index]);
    const archivedSet = new Set(archivedIndices);
    const retainedMessages = appendMessages.filter((_, index) => !archivedSet.has(index));
    const projectSummary = (summary: string): number => estimatePromptTokens([
      ...fixedMessages, ...retainedMessages,
      { role: 'user', content: summary },
    ], toolsChars);
    const dependencyIndex = governance.enabled && this.#configRef.dependencyRecall !== false && !this.#cfg.contextRaw
      ? this.#dependencyIndex() : '';
    const auditedSummary = (summary: string): string => {
      if (summary && dependencyIndex && projectSummary(summary + '\n' + dependencyIndex) <= targetEstimateTokens) {
        summary += '\n' + dependencyIndex;
      }
      if (!governance.enabled || !governance.requirementAudit || summary === '') return summary;
      const pinnedText = [...preserveIndices].map((index) => appendMessages[index]!.content);
      const audit = auditRequirementRetention([summary, ...pinnedText].join('\n'), this.#retentionRequirements());
      const pin = pinnedRequirementsBlock(audit.missing, Number.POSITIVE_INFINITY);
      return pin === null ? summary : pin + '\n' + summary;
    };
    let finalSummaryText = auditedSummary(plan.summaryText);
    const deterministicProjection = projectSummary(finalSummaryText);
    if (stage !== undefined) {
      const stagePreferred = stageFits && (deterministicProjection >= highEstimate || this.#chooseCut([
        { strategy: 'head-drop', savedTokens: estimated - deterministicProjection,
          rewriteTokens: Math.max(0, deterministicProjection - estimatePromptTokens(stable.slice(0, 1), toolsChars)) },
        { strategy: 'tail-retire', savedTokens: estimated - stage.projected, rewriteTokens: stage.rewriteTokens },
      ], completedSteps).strategy === 'tail-retire');
      if (stagePreferred || (underHardPressure && stage.projected < deterministicProjection && deterministicProjection >= highEstimate)) {
        stage.commit();
        return;
      }
    }
    // P2-1：低频语义检查点（仅在显式开启 + 宿主提供端口时调用模型；每 3 次压缩最多 1 次）。
    // 失败/幻觉/缺端口 → 回落确定性摘要（不阻塞压缩）。
    if (governance.enabled && governance.semanticCheckpoint
      && this.#ports.semanticCheckpoint !== undefined && this.#compactionCount % 3 === 0
      && this.#semanticAttemptAtCompaction !== this.#compactionCount
      && estimated - deterministicProjection >= (underHardPressure ? 1 : minGain)) {
      this.#semanticAttemptAtCompaction = this.#compactionCount;
      try {
        const openItems = [...(this.#plan?.items.keys() ?? [])];
        const evidence = capText(plan.summaryText, 6_000);
        const raw = await this.#requestSemanticCheckpoint(decision.reason, openItems, evidence);
        this.#semanticCheckpoint = null;
        if (raw !== null) {
          const parsed = parseSemanticCheckpoint(raw);
          if (parsed.checkpoint !== null) {
            const merged = mergeCheckpointWithLedger(parsed.checkpoint, {openPlanIds: openItems});
            // Only literal facts from archived evidence or pinned user context may survive.
            if (merged.accepted) {
              const normalized = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
              const source = normalized([evidence, this.#taskPromptText, ...this.#activeSteerBlocks].join('\n'));
              const supported = (items: readonly string[]): string[] => items.filter((item) => item.trim() && source.includes(normalized(item)));
              this.#semanticCheckpoint = {
                ...merged.checkpoint,
                facts: supported(merged.checkpoint.facts),
                decisions: supported(merged.checkpoint.decisions),
                invariants: supported(merged.checkpoint.invariants),
                failed_attempts: supported(merged.checkpoint.failed_attempts),
                open_items: openItems,
              };
              const kept = this.#semanticCheckpoint;
              if (!kept.facts.length && !kept.decisions.length && !kept.invariants.length && !kept.failed_attempts.length) {
                this.#semanticCheckpoint = null;
              }
            }
            this.#ledgerWrite('plugin:tf-agent/compaction', {
              event: 'semantic-checkpoint', turn, accepted: this.#semanticCheckpoint !== null,
              ...(merged.conflict === undefined ? {} : { conflict: merged.conflict }),
              supplemented: merged.supplemented,
            });
          } else {
            this.#semanticCheckpoint = null;
            this.#ledgerWrite('plugin:tf-agent/fault', {
              fault: 'semantic-checkpoint-invalid', turn, error: parsed.error ?? 'schema',
            });
          }
        }
      } catch (error) {
        this.#semanticCheckpoint = null;
        this.#record({
          seq: ++DRIVER_SEQ, kind: 'fault', fault: 'semantic-checkpoint-failed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (governance.enabled && governance.semanticCheckpoint && this.#semanticCheckpoint !== null && plan.summaryText !== '') {
      const layered = auditedSummary(renderTwoLayerSummary({
        semantic: this.#semanticCheckpoint,
        activityLines: plan.summaryText.split('\n'),
        maxSummaryChars: this.#cfg.maxSummaryChars,
        maxSemanticChars: governance.maxSemanticChars,
      }));
      const layeredProjection = projectSummary(layered);
      if (estimated - layeredProjection >= (underHardPressure ? 1 : minGain)
        && (deterministicProjection > targetEstimateTokens || layeredProjection <= targetEstimateTokens)) {
        finalSummaryText = layered;
      }
    }
    const projected = projectSummary(finalSummaryText);
    if (governance.enabled && estimated - projected < (underHardPressure ? 1 : minGain)) {
      if (!this.#compactionNoProgressLogged) {
        this.#compactionNoProgressLogged = true;
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'compaction-no-progress', turn, reason: 'insufficient-gain',
          estimated, projected, droppedBlocks: archivedIndices.length,
        });
      }
      this.#clearOverflowPending();
      return;
    }
    // P0-7：WAL 式提交——先把被丢块原文归档（逐条 sha256 + 检查点），成功后才允许改写；
    // 归档失败 → fail-open，保留原历史、不做本次压缩。
    let archivePath = '';
    if (governance.enabled && governance.wal) {
      const archive = archiveCompactionBlocks({
        projectDir: this.#files.root,
        dir: governance.archiveDir,
        sessionId: this.#sessionId,
        turn,
        entries: archivedIndices.map((index) => appendMessages[index]!),
        summaryHash: sha256Text(finalSummaryText),
        pageSize: governance.archivePageSize,
        resumable: governance.resumable,
      });
      if (!archive.ok) {
        this.#record({
          seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction-wal-failed',
          detail: `压缩归档失败：${archive.error ?? 'unknown'}——保留原历史，不压缩`,
        });
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'compaction-wal-failed', turn, error: archive.error ?? 'unknown',
          droppedBlocks: dropCount,
        });
        this.#clearOverflowPending();
        return;
      }
      archivePath = archive.path;
      this.#lastArchiveCheckpoint = archive.checkpointPath;
    }
    const { dropped } = this.#renderer.dropAppendHead(dropCount, {
      preserveIndices,
      reason: `${decision.mode === 'feedback' ? '模型反馈触发压缩' : 'maxInputTokens 触顶压缩'}（${decision.reason}；estimated≈${estimated} tokens；target≤${decision.targetTokens}；turn ${turn} 装配前）`,
    });
    this.#segmentKeepFrom -= archivedIndices.filter((index) => index < this.#segmentKeepFrom).length;
    // P8-r1（S2-2 补强）：上次重放块若被这次压缩丢出上下文，指纹必须作废（否则下一轮
    // "内容未变 → 跳过" 会让状态块彻底消失）。
    this.#forgetDurableReplayIfDropped(dropped);
    // 0.5.3r3：被压缩掉的正文已不在上下文里——投递账本必须失效，否则 tf-read/tf-peek
    // 会回 `[unchanged] 与 req#N 投递内容一致`（谎报"还在"），模型据此不再取回。
    if (dropped.length > 0) {
      const invalidated = this.#obs.invalidateDelivered('compaction');
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'delivered-invalidated', cause: 'compaction', spans: invalidated });
    }
    // 原文句柄化（§7.6：原文去向 = OutputStore + handle）+ request:N 别名登记
    const archivedHandles: Array<string | null> = [];
    for (const [i, text] of dropped.entries()) {
      const observation = this.#obs.observe({
        tool: 'tf-read',
        ok: true,
        key: `compact:turn${turn}:${this.#compactionCount}:${i}`,
        content: text,
        callId: `cmp-t${turn}-${this.#compactionCount}-${i}`,
      });
      archivedHandles.push(observation.handle);
      if (observation.handle !== null) this.#obs.registerRequestHandle(turn, observation.handle);
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'observation',
        handle: observation.handle, key: `compact:turn${turn}:${this.#compactionCount}:${i}`,
        infoGain: 'handle', reason: 'compaction-handleized',
      });
    }
    if (governance.enabled && governance.history) this.#indexArchivedBlocks(appendMessages, archivedIndices, turn, archivePath, archivedHandles);
    // 摘要落追加区（压缩产物；确定性，同输入同字节；P0-5 Pin / P2-2 两层在 finalSummaryText）
    if (finalSummaryText !== '') {
      this.#renderer.appendHistory({ role: 'user', content: finalSummaryText });
      this.#summaryBlocks += 1;
    }
    // 0.5.4（P7b）：结果生命周期分层——冷结果只留指针（默认关 = 本调用零改写）。
    // 只在**本压缩边界**内改写存活块（dropAppendHead 已重置基线、rebase 尚未 render——
    // 前缀不变量的唯一合法重写点）；未压缩请求的历史逐字节不变。
    this.#applyResultLifecycleCold();
    // The chosen cut already accounts for the protected tail. Do not mask it a second time.
    // P8-r3（结构件 A）：压缩边界**无条件**推进压缩计数（不受 resultLifecycle 开关影响）——
    // L1 auto（首次压缩后才开协议段）与"压缩后估算比值"都以它为时钟。
    // 0.5.4 调整批次：计数先推进，`#noteSectionAutoProtocol()` 才能在首次边界把 notes 段
    // 并入本次 rebase（唯一的稳定前缀改写口，不产生第二次换基）。
    this.#compactionCount += 1;
    const noteProtocol = this.#noteSectionAutoProtocol();
    // 计划性换基（§8.3）：基线重置 + 模型可见一行 + 记账
    this.#renderer.rebase({
      reason: '上下文压缩（maxInputTokens 触顶）',
      contextTokens: estimated,
      ...(noteProtocol === undefined ? {} : { protocol: noteProtocol }),
    });
    markPlannedRebase(this.#sessionId);
    this.#renderer.appendHistory({ role: 'user', content: rebasedLine });
    // 0.5.4-P8 批次二（H2-⑥c + H2-⑨）：压缩边界 durable 重放——内容状态块 + 最近笔记块
    //（rebase 之后、下一请求 render 之前；空条目不产生块 = 前缀逐字节不变）。
    this.#appendDurableReplayBlocks();
    this.#lastRequest = null;
    this.#resetSeq += 1;
    this.#resetCause = 'compaction';
    // v0.6.3（R45）：压缩把被丢块折叠成摘要——"这段正文还在上下文里"不再成立，
    // 去重账必须整体作废（否则压缩后模型再读同一文件会拿到指针却找不到内容）。
    this.#deliveredContentSeen.clear();
    this.#rebasesTurn += 1;
    this.#rebasesSession += 1;
    this.#rebasesTask += 1;
    this.#noteCacheReset('compaction', estimated);
    const estimatedAfter = this.#estimateAfterCompaction();
    // 0.5.4 调整批次（护栏②）：压缩后估算**未下降**（droppable>0 但摘要/底座吃掉了收益）
    // → `compaction-no-progress` 台账 + 连续计数 +1；**连续 ≥ 2 次**才停本任务后续压缩尝试
    // （防每请求 rebase、缓存反复重置）。单次不停：摘要+换基开销 ≈ 被丢块体积的临界情形
    // （ratio≈1.0x）属噪声级，下一请求被丢池往往已含大块（如早期大观测跌出 keepFloor），
    // 一压即有真实收益——一刀切停摆会让上下文在触顶后永远得不到压缩。
    const noProgress = estimatedAfter >= estimated;
    if (noProgress) this.#compactionNoProgressStreak += 1;
    else this.#compactionNoProgressStreak = 0;
    // 压缩已发生：清溢出旗标（fixed 模式也要清——否则一次溢出会把状态面永久钉在
    // "待压缩"）；feedback 模式同时等下一次 usage 学"压缩后低水位"。
    this.#compactionFeedback = markCompactionPerformed(this.#compactionFeedback);
    // 护栏①：迟滞武装位——压到 ≤lowWater 才算"达到目标"（下次涨到 highWater 才再压）；
    // 未压到低水位 → 解除武装，同一迟滞带内不再二次压缩。
    this.#compactionArmed = feedbackMode
      ? compactionArmedRatio(feedbackFillRatio(this.#compactionFeedback, estimatedAfter, maxInput), effectiveWatermarks)
      : compactionArmed(estimatedAfter, maxInput, watermarks);
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'fault', fault: 'compaction',
      detail: `${decision.reason} → 丢弃 ${dropped.length}/${droppable} 个可压缩块（target≤${decision.targetTokens} tokens = ${decision.lowWater}×${maxInput}；原文句柄化 obs:read:cmp-t${turn}-*，可 tf-peek/request:${turn} 取回）；摘要 ${finalSummaryText.length} 字符；换基记账 planned-rebase`,
    });
    this.#ledgerWrite('plugin:tf-agent/cache', {
      cause: 'compaction', turn, droppedBlocks: dropped.length, droppableBlocks: droppable,
      targetTokens: decision.targetTokens, summaryChars: finalSummaryText.length, estimated, triggerRatio: decision.triggerRatio,
      // 0.5.4 调整批次：压缩区间如实入账，供汇报核对触发/目标口径。
      // 0.6.0：mode/basedOn + 模型反馈快照（feedback 模式下水位是学习值，必须可复算）。
      mode: decision.mode, basedOn: decision.basedOn,
      highWater: decision.highWater, lowWater: decision.lowWater,
      feedbackSamples: this.#compactionFeedback.samples,
      feedbackLastRatio: this.#compactionFeedback.lastRatio,
      feedbackOverflows: this.#compactionFeedback.overflows,
      calibration,
      // P8-r3（结构件 A）：压缩**后**估算与前后比值（供"压缩后缓存命中不降"的汇报核对）。
      compactionCount: this.#compactionCount,
      estimatedBefore: estimated,
      estimatedAfter,
      estimateRatio: estimated > 0 ? Number((estimatedAfter / estimated).toFixed(3)) : 0,
      armedAfter: this.#compactionArmed,
      // v0.6.6（P0-1/P0-2/P1-5）：治理决策账——地板预算、净收益、归档/检查点、切点策略。
      governance: governance.enabled, strategy: 'head-drop',
      floorBudgetTokens, savedTokens: estimated - estimatedAfter,
      archivePath, checkpoint: this.#lastArchiveCheckpoint,
    });
    if (governance.enabled) {
      this.#governance.recordCompaction({
        strategy: 'head-drop',
        estimatedBefore: estimated,
        estimatedAfter,
        savedTokens: Math.max(0, estimated - estimatedAfter),
        rewriteTokens: Math.max(0, estimatedAfter - estimatePromptTokens(stable.slice(0, 1), toolsChars)),
        summaryTokens: Math.ceil(contentTokenWeight(finalSummaryText)),
        floorTokens: estimatedAfter,
        cacheHitDelta: null,
        reason: decision.reason,
        at: new Date().toISOString(),
      });
    }
    if (noProgress) {
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'compaction-no-progress', turn, reason: 'estimate-not-reduced',
        estimatedBefore: estimated, estimatedAfter,
        highWater: decision.highWater, lowWater: decision.lowWater, compactionCount: this.#compactionCount,
      });
    }
  }

  // ------------------------------------------------ v0.6.6 上下文治理辅助

  async #requestSemanticCheckpoint(reason: string, openItems: readonly string[], evidence: string): Promise<string | null> {
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.#commandSignal(), timeout.signal]);
    signal.throwIfAborted();
    let cancel: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    const timer = setTimeout(() => timeout.abort(new Error('语义检查点超过 2 秒')), 2_000);
    try {
      return await Promise.race([this.#ports.semanticCheckpoint!({
        reason, facts: [], openItems, evidence, signal,
      }), interrupted]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  #isPinnedTaskBlock(message: RenderMessage, index: number): boolean {
    if (message.role !== 'user' || index < this.#segmentKeepFrom) return false;
    return (index === this.#segmentKeepFrom && message.content === this.#taskPromptText)
      || this.#activeSteerBlocks.has(message.content);
  }

  #compactItemFor(message: RenderMessage): CompactItem {
    const role = message.role === 'assistant' || message.role === 'tool' ? message.role : 'user';
    const effect = this.#elidableEffectLineForBlock(message.content);
    const isolate = this.#cfg.governance.enabled && this.#cfg.governance.reasoningIsolation;
    const content = isolate && role === 'assistant' ? stripReasoning(message.content) : message.content;
    // 笔记和文件状态在换基后单独回放，避免摘要再次携带过期副本。
    if (role === 'user' && /^\[tf-stream:(?:content-state|notes)\]/.test(content)) {
      return { role, content, extractedLines: [] };
    }
    if (this.#cfg.governance.enabled && role === 'user') {
      const observation = effect === null ? parseObservationHead(content) : null;
      if (observation?.handle) {
        return { role: 'tool', content, meta: {
          tool: `tf-${observation.handle.split(':')[1] ?? 'tool'}`,
          target: observation.key, handle: observation.handle,
          bytes: observation.bytes || undefined, evidence: compactObservationEvidence(content),
        } };
      }
      if (content.startsWith('[tf-stream:context-rebased]') || content.startsWith('[句柄目录增量 O3：')
        || content.startsWith('[tf-stream:history-evidence]')) {
        return { role, content, extractedLines: [] };
      }
      if (/^\[tf-stream:(?:summary|pinned|semantic|activity)\]/.test(content)) {
        const lines = content.split('\n');
        const header = lines.findIndex((line) => line.startsWith('[tf-stream:summary]'));
        const entries = header < 0 ? [] : lines.slice(header + 1).filter((line) => /^- (?:user|assistant|tool)\b/.test(line));
        return { role, content, extractedLines: entries };
      }
    }
    return { role, content: effect ?? content };
  }

  /** P0-3：观测块是否被后续步骤引用过（tf-peek 命中过同句柄）。 */
  #blockWasReferenced(content: string): boolean {
    if (this.#peekedHandles.size === 0) return false;
    const parsed = parseObservationHead(content);
    return parsed !== null && parsed.handle !== '' && this.#peekedHandles.has(parsed.handle);
  }

  /** P1-1：切点评定（剩余步数 × 省下 token − 重写 token 单价）。 */
  #chooseCut(candidates: CutCandidate[], completedSteps: number): { strategy: 'head-drop' | 'tail-retire' | null; netTokens: number } {
    const maxSteps = this.effectiveLimits().maxSteps;
    const remaining = maxSteps > 0 ? Math.max(1, maxSteps - completedSteps) : 10;
    return chooseCutStrategy(candidates, { remainingSteps: remaining });
  }

  /** P1-3：把被压缩/退役的块追加进 BM25F 索引（懒构建；上限 512 篇）。 */
  #indexArchivedBlocks(
    blocks: readonly { role: string; content: string }[],
    indices: readonly number[],
    turn: number,
    archivePath: string,
    archivedHandles: readonly (string | null)[] = [],
  ): void {
    for (const [position, i] of indices.entries()) {
      const block = blocks[i];
      if (block === undefined) continue;
      const doc = archiveHistoryDocument(block.content, turn, archivePath, position, archivedHandles[position]);
      if (doc !== null && !this.#historyDocs.some((old) => old.handle === doc.handle)) this.#historyDocs.push(doc);
    }
    if (this.#historyDocs.length > 512) this.#historyDocs = this.#historyDocs.slice(-512);
    this.#historyIndex = null;
  }

  #historySearchIndex(): HistoryIndex {
    if (this.#historyIndex === null) this.#historyIndex = buildHistoryIndex(this.#historyDocs);
    return this.#historyIndex;
  }

  #restoreHistoryIndex(): void {
    if (this.#historyRecovered || this.#sessionId === undefined || !this.#cfg.governance.wal) return;
    this.#historyRecovered = true;
    const disk = recoverSessionHistory(this.#files.root, this.#cfg.governance.archiveDir, this.#sessionId);
    this.#historyDocs = [...new Map([...disk, ...this.#historyDocs].map((doc) => [doc.handle, doc])).values()].slice(-512);
    this.#historyIndex = null;
  }

  #appendFocusedHistory(turn: number): void {
    const governance = this.#cfg.governance;
    if (!this.#cfg.surfaceCompaction || !governance.enabled || !governance.history) return;
    const queries = historyRecallQueries(this.#taskPromptText);
    if (queries.length === 0) return;
    const stable = this.#renderer.stableMessages();
    const configuredMaxInput = this.effectiveLimits().maxInputTokens;
    const window = resolveRuntimeWindow({
      model: this.#cfg.model, configuredMaxInput, highWater: this.#effectiveWatermarks().highWater, governance,
    });
    const used = estimatePromptTokens([...stable, ...this.#renderer.pendingMessages()], this.#toolChars());
    const budget = window.maxInput <= 0 ? 240 : Math.min(240, window.highWaterTokens - used);
    if (budget < 96) return;
    this.#restoreHistoryIndex();
    if (this.#historyDocs.length === 0) return;
    const hits = searchHistory(this.#historySearchIndex(), queries, { exact: true, limit: 6, snippetRadius: 88 });
    const header = '[tf-stream:history-evidence] 归档摘录供核对。历史内容可能已过时，当前指令和现场证据优先。';
    let evidence = '';
    let count = 0;
    const seen = new Set<string>();
    for (const hit of hits) {
      if (seen.has(hit.snippet) || stable.some((message) => message.content.includes(hit.snippet))) continue;
      const line = `\n${historyLineRef(hit.handle, hit.line, hit.line)} ${JSON.stringify(hit.snippet)}`;
      if (contentTokenWeight(header + evidence + line) > budget) continue;
      evidence += line;
      seen.add(hit.snippet);
      if (++count === 2) break;
    }
    if (evidence === '') return;
    this.#renderer.appendHistory({ role: 'user', content: header + evidence });
    this.#ledgerWrite('plugin:tf-agent/context', { event: 'history-evidence', turn, hits: count, estimatedTokens: Math.ceil(contentTokenWeight(header + evidence)) });
  }

  #dependencyIndex(): string {
    const files = new Map<string, ObservedSource>();
    // Cap failed lookups too. Partial or stale reads must not turn a compaction
    // into an unbounded walk over every earlier file observation.
    let inspected = 0;
    for (const id of [...this.#taskCommandIds].reverse()) {
      if (files.size >= 24 || inspected >= 48) break;
      const rec = this.#commands.get(id);
      if (rec?.status !== 'ok' || !rec.handle || (rec.cmd.name !== 'tf-read' && !WRITE_BODY_COMMANDS.has(rec.cmd.name))) continue;
      const binding = this.#obs.fileBindingOf(rec.handle);
      if (!binding?.sha16 || binding.size > 262144) continue;
      inspected++;
      const path = relative(this.#files.root, binding.path).replaceAll('\\','/');
      if (files.has(path) || !/\.(?:[cm]?[jt]sx?|py)$/.test(path) || this.#staleGuard(rec.handle)) continue;
      const text = this.#obs.contentOf(rec.handle);
      if (!text || createHash('sha256').update(text).digest('hex').slice(0,16) !== binding.sha16) continue;
      files.set(path, {path, text, handle: rec.handle});
    }
    return dependencyHints([...files.values()].reverse());
  }

  /** 只审计清单在压缩后的可见性。 */
  #retentionRequirements(): RetentionRequirement[] {
    const out: RetentionRequirement[] = [];
    if (this.#plan !== null) {
      for (const [id, item] of this.#plan.items) {
        out.push({ id, kind: 'plan', text: item.text });
      }
    }
    return out;
  }

  /** Shrink oversized observations before their first send, preserving the existing wire prefix. */
  #maskPendingObservations(turn: number, requiredGain: number): boolean {
    const tail = this.#deliveredTail;
    if (tail === null) return false;
    const governance = this.#cfg.governance;
    const plan = planObservationMasking(tail.blocks.map((block) => ({ content: block.content, blocksAgo: 1 })), {
      maskMinTokens: governance.maskMinTokens,
      retireTokens: governance.retireTokens,
      retireAfterBlocks: governance.retireAfterBlocks,
    });
    const candidates = plan.rewrites.flatMap((content, index) => {
      if (content === null) return [];
      const gain = contentTokenWeight(tail.blocks[index]!.content) - contentTokenWeight(content);
      return gain <= 0 ? [] : [{ index, content, gain }];
    }).sort((a, b) => b.gain - a.gain || a.index - b.index);
    if (candidates.length === 0) return false;
    const replacements = new Map<number, string>();
    const indices: number[] = [];
    for (const { index, content, gain } of candidates) {
      replacements.set(index, content);
      indices.push(index);
      requiredGain -= gain;
      if (requiredGain <= 0) break;
    }
    indices.sort((a, b) => a - b);
    let archivePath = '';
    if (governance.wal) {
      const archive = archiveCompactionBlocks({
        projectDir: this.#files.root, dir: governance.archiveDir, sessionId: this.#sessionId,
        turn, entries: indices.map((index) => tail.blocks[index]!),
        summaryHash: sha256Text(JSON.stringify([...replacements])),
        pageSize: governance.archivePageSize, resumable: governance.resumable, label: 'pending',
      });
      if (!archive.ok) {
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'compaction-wal-failed', turn, phase: 'pending-observation-mask', error: archive.error,
        });
        return false;
      }
      archivePath = archive.path;
      this.#lastArchiveCheckpoint = archive.checkpointPath;
    }
    if (governance.history) this.#indexArchivedBlocks(tail.blocks, indices, turn, archivePath);
    const blocks = tail.blocks.map((block, index) => ({ ...block, content: replacements.get(index) ?? block.content }));
    this.#deliveredTail = { ...tail, blocks };
    this.#renderer.setTail(blocks);
    this.#deliveredContentSeen.clear();
    this.#obs.invalidateDelivered('pending-observation-mask');
    return true;
  }

  /** 0.6.0：本次溢出已被"尝试过压缩"消费（跳过/无块/限流也算消费，避免永久 pending）。 */
  #clearOverflowPending(): void {
    if (this.#compactionFeedback.overflowPending) {
      this.#compactionFeedback = { ...this.#compactionFeedback, overflowPending: false };
    }
  }

  /**
   * 0.6.0：吸收一次模型侧反馈。只在 feedback 模式且配置了 maxInputTokens 时有意义
   * （fixed 模式的水位是用户写死的，反馈不参与判定——但仍然记账，便于对照）。
   *
   * 数据源：
   *  - usage：provider reported 的 input + cacheRead + cacheWrite（与 request 记录
   *    providerInputTokens 同一口径）；适配器未上报 = null（不臆造 0）。
   *  - prefixTokensEst：本次请求发出前的本地估算（校准系数 = 实测 / 估算）。
   *  - finish：模型/供应商明确报告的上下文溢出（硬信号）。
   */
  #observeCompactionFeedback(
    outcome: { finish: FinishReasonLike; usage: null | { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } },
    estimatedTokens: number | undefined,
    turn: number,
  ): void {
    const configuredMaxInput = this.effectiveLimits().maxInputTokens;
    const window = this.#cfg.governance.enabled ? resolveRuntimeWindow({
      model: this.#cfg.model, configuredMaxInput, highWater: this.#effectiveWatermarks().highWater,
      governance: this.#cfg.governance,
    }) : null;
    const maxInput = window?.maxInput ?? configuredMaxInput;
    const promptTokens = outcome.usage === null
      ? null
      : outcome.usage.inputTokens + outcome.usage.cacheReadTokens + outcome.usage.cacheWriteTokens;
    // P0-1：逐请求水位样本（provider 回报口径；未上报 = null，不臆造 0）。
    // **水位是纯观测面**：不压缩（maxInput=0）或 surfaceCompaction=false 时同样采样——
    // 否则"任一 run 都能复算 mean/P95/地板"的验收在默认配置下永远拿不到数。
    // 每 10 个样本落一条 `plugin:tf-agent/context`（mean/P95/地板 + 有效窗口 + 重读率）。
    if (window !== null) {
      this.#governance.recordRequest(promptTokens);
      if (promptTokens !== null) {
        this.#waterSamples += 1;
        if (this.#waterSamples % 10 === 0) {
          const water = this.#governance.waterSnapshot();
          this.#ledgerWrite('plugin:tf-agent/context', {
            event: 'water', turn,
            samples: water.samples, mean: water.mean, p95: water.p95,
            floor: water.floor, last: water.last,
            maxInput, highWaterTokens: window.highWaterTokens,
            modelWindow: window.window, windowSource: window.source,
            reread: this.#governance.snapshot(window).reread,
          });
        }
      }
    }
    // 压缩已关闭（contextFold=off / contextRaw）或没有 C 上限：反馈没有消费者，
    // 不累计 overflowPending（否则状态面会永远显示"待压缩"、每次溢出都刷台账）。
    if (!this.#cfg.surfaceCompaction) return;
    if (configuredMaxInput <= 0 || maxInput <= 0) return;
    const overflow = isContextOverflowFinish(outcome.finish);
    if (!overflow && (outcome.finish.kind === 'error' || outcome.finish.kind === 'aborted')) {
      // 失败/中止的请求不构成“连续高占用成功请求”：清零连续计数，避免跨失败请求误触发提前压缩。
      if (this.#compactionFeedback.sustainedRequests !== 0) {
        this.#compactionFeedback = { ...this.#compactionFeedback, sustainedRequests: 0 };
      }
      return;
    }
    const before = this.#compactionFeedback;
    const previousHigh = this.#effectiveWatermarks().highWater;
    this.#compactionFeedback = observeCompactionUsage(this.#compactionFeedback, {
      promptTokens,
      estimatedTokens: estimatedTokens ?? null,
      maxInputTokens: maxInput,
      watermarks: this.#cfg.compaction,
      overflow,
    });
    const after = this.#compactionFeedback;
    if (overflow) {
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'context-overflow-feedback',
        detail: `模型侧报告上下文溢出（第 ${after.overflows} 次）→ 高水位回退至 ${after.highWater ?? '未知'}，下次装配立即压缩`,
      });
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'context-overflow-feedback', turn,
        code: finishCode(outcome.finish), promptTokens,
        highWater: after.highWater, lowWater: after.lowWater,
        overflows: after.overflows,
      });
    }
    // 只在**数值真的变化**时落一条校准台账：每请求都写会把账本刷成噪声
    // （samples 每次 +1，不能拿它当变化判据）。
    const effective = this.#effectiveWatermarks();
    const material = effective.highWater !== previousHigh || after.samples === 1
      || after.highWater !== before.highWater
      || after.lowWater !== before.lowWater
      || (after.lastRatio !== null
        && (before.lastRatio === null || Math.abs(after.lastRatio - before.lastRatio) >= 0.05));
    if (material && (after.lastRatio !== null || effective.highWater !== previousHigh)) {
      this.#ledgerWrite('plugin:tf-agent/compaction', {
        event: 'usage-feedback', turn,
        mode: this.#cfg.compaction.mode ?? 'fixed',
        samples: after.samples, promptTokens, estimatedTokens: estimatedTokens ?? null,
        ratio: after.lastRatio, highWater: after.highWater, lowWater: after.lowWater,
        effectiveHighWater: effective.highWater, sustainedRequests: after.sustainedRequests,
        calibration: feedbackCalibration(after),
        ...(after.awaitingPostCompaction ? { awaitingPostCompaction: true } : {}),
      });
    }
  }

  /**
   * P8-r3（结构件 A）：压缩后的 prompt 估算（与压缩前同一口径：稳定段 + 易变尾 + tools schema）。
   * 只用于台账比值，不参与判定。
   */
  #estimateAfterCompaction(): number {
    try {
      const stable = this.#renderer.stableMessages();
      const pendingTail = this.#cfg.governance.enabled ? this.#renderer.pendingMessages() : this.#deliveredTail?.blocks ?? [];
      const toolsChars = this.#toolChars();
      return estimatePromptTokens([...stable, ...pendingTail], toolsChars);
    } catch {
      return 0;
    }
  }

  /**
   * 0.5.4（P7b）：结果生命周期降冷（只在压缩边界内被调用）。
   *
   * 龄期判定（kernel/result-lifecycle.ts 纯函数）：历史观测结果块每存活一次压缩边界
   * 记一次龄期；存活 ≥ coldAfterCompactions → 历史中改写为清除占位行（handle/path/sha +
   * tf-peek 取回指引，不保留任何预览；H2-⑧ 占位行协议化——模型知道被清了什么、如何恢复）。
   * 原文在 obs store / P5 落盘文件里原样保留——降冷只动历史字节，tf-peek 恒可取回。
   * 占位行幂等（cleared 标记），无字节抖动。
   * 默认 enabled=false → 本方法立即返回（与 P5 现状逐字节等价）。
   *
   * H2-⑧② clear_at_least 摊销（minClearChars，默认 2000；0 = 现状逐次清理）：本批可清
   * 字节 < 阈值 → **整批推迟**到下一压缩边界（台账 reason=deferred-below-threshold）——
   * 避免「每次清一点 → 历史反复改写 → 缓存反复失效」。推迟**不冻结龄期**（marks 照常
   * 推进，下次边界龄期继续增长——单一小块最终仍会清出，不会死锁）。
   *
   * H2-⑧③ 双账本口径：客户端完整历史（policyLog / obs 台账 / P5 落盘）与模型视图（追加区）
   * 刻意分离——降冷只改写模型视图，完整历史永不丢事实；一致性由句柄/path/sha 可复核保证
   * （详见 kernel/result-lifecycle.ts 头注）。
   */
  #applyResultLifecycleCold(): void {
    const cfg = this.#cfg.resultLifecycle;
    if (!cfg.enabled) return;
    this.#compactionSeq += 1;
    const before = this.#renderer.stableMessages().slice(1); // 追加区（去 system 前缀）
    // H2-⑧：占位行的 path/sha 由句柄解析（obs 文件绑定 + 内容指纹）——模型可用 tf-verify
    // 校验后再决定是否重读（H2-⑥ 联动）。
    const resolveMeta = (handle: string): { path?: string; sha?: string } | undefined => {
      const binding = this.#obs.fileBindingOf(handle);
      const meta: { path?: string; sha?: string } = {};
      if (binding !== undefined && binding.path !== '') {
        meta.path = binding.path;
        // P8-r2（S3-2）：冷行 sha 与压缩边界内容状态块**同源**（磁盘 sha16，且与 tf-read
        // 同闸：密钥/超大跳过）。此前用句柄正文指纹——内容是登记时的旧文，与磁盘现状
        // 不一致时冷行给出的 sha 是假证据（tf-verify 会误判）。
        try {
          const rel = relative(this.#files.root, binding.path);
          const disk = this.#diskSha16Detailed(rel !== '' && !rel.startsWith('..') ? rel : binding.path);
          if (disk.sha !== null) meta.sha = disk.sha;
        } catch {
          // 解析/读取失败 → 退化到句柄指纹（不编造）。
        }
      }
      if (meta.sha === undefined) {
        const content = this.#obs.contentOf(handle);
        if (content !== null) meta.sha = contentFingerprint(content);
      }
      return Object.keys(meta).length > 0 ? meta : undefined;
    };
    const rewrites = lifecycleColdRewrites(
      before.map((m) => m.content),
      this.#lifecycleMarks,
      this.#compactionSeq,
      cfg.coldAfterCompactions,
      { resolveMeta },
    );
    // P8-r2（S3-8）：龄期表有界（512；超出淘汰最旧插入项）。键是句柄、长会话可无界增长。
    if (this.#lifecycleMarks.size > LIFECYCLE_MARKS_MAX) {
      let overflow = this.#lifecycleMarks.size - LIFECYCLE_MARKS_MAX;
      for (const key of this.#lifecycleMarks.keys()) {
        if (overflow <= 0) break;
        this.#lifecycleMarks.delete(key);
        overflow -= 1;
      }
    }
    // H2-⑧②：先算"本批可清字节"，低于阈值整批推迟（改写不发生——历史逐字节不变）。
    // 推迟时 marks 已推进（龄期照常增长，不会死锁），下一压缩边界重新尝试。
    // S3-3（P8-r1）：占位行可能比原块还长（短观测块）——那类块**降冷即负收益**（saved 为负、
    // 历史字节反而涨，且 renderer 的 savedChars 会变负）。只对"原块长 > 占位行 + 余量"的块降冷；
    // 短块跳过并落 skipped-too-short 台账（不静默）。余量取 COLD_MIN_GAIN_CHARS（低于它的
    // 收益不值得一次历史改写 + 缓存失效）。
    const skippedTooShort: number[] = [];
    const effective = rewrites.map((r, i) => {
      if (r === null) return null;
      if (coldRewriteGain(before[i]!.content, r) < COLD_MIN_GAIN_CHARS) {
        skippedTooShort.push(i);
        return null;
      }
      return r;
    });
    if (skippedTooShort.length > 0) {
      this.#ledgerWrite('plugin:tf-agent/cache', {
        cause: 'result-lifecycle-cold', compactionSeq: this.#compactionSeq,
        event: 'skipped-too-short', blocks: skippedTooShort.length,
        minGainChars: COLD_MIN_GAIN_CHARS,
      });
    }
    const plannedCount = effective.filter((r) => r !== null).length;
    const plannedSaved = effective.reduce((n, r, i) => (r !== null ? n + Math.max(0, before[i]!.content.length - r.length) : n), 0);
    if (plannedCount > 0 && cfg.minClearChars > 0 && plannedSaved < cfg.minClearChars) {
      // P8-r2（S3-3）：minClearChars 推迟有**次数上限**——推迟不冻结龄期，但若每个边界都
      // 只清一点点，历史永远不降冷（缓存反复失效 + 上下文永不收缩）。连续推迟 3 次后
      // 强制清理（超限即执行），并落 forced-after-deferrals 台账。
      this.#lifecycleDeferrals += 1;
      if (this.#lifecycleDeferrals <= COLD_DEFERRAL_MAX) {
        this.#ledgerWrite('plugin:tf-agent/cache', {
          cause: 'result-lifecycle-cold', compactionSeq: this.#compactionSeq,
          event: 'deferred-below-threshold', savedChars: plannedSaved,
          minClearChars: cfg.minClearChars,
          coldAfterCompactions: cfg.coldAfterCompactions,
          deferral: this.#lifecycleDeferrals,
        });
        return;
      }
      this.#ledgerWrite('plugin:tf-agent/cache', {
        cause: 'result-lifecycle-cold', compactionSeq: this.#compactionSeq,
        event: 'forced-after-deferrals', savedChars: plannedSaved,
        minClearChars: cfg.minClearChars, deferrals: this.#lifecycleDeferrals,
      });
    }
    this.#lifecycleDeferrals = 0;
    const saved = this.#renderer.rewriteAppendContents((_block, index) => effective[index] ?? null);
    const coldedHandles = effective
      .map((r, i) => (r !== null ? extractObservationFields(before[i]!.content)?.handle ?? '' : ''))
      .filter((h) => h !== '');
    this.#ledgerWrite('plugin:tf-agent/cache', {
      cause: 'result-lifecycle-cold', compactionSeq: this.#compactionSeq,
      coldBlocks: saved.rewritten,
      savedChars: Math.max(0, saved.savedChars),
      coldAfterCompactions: cfg.coldAfterCompactions,
      minClearChars: cfg.minClearChars,
      ...(coldedHandles.length > 0 ? { handles: coldedHandles } : {}),
    });
  }

  /** 生效的双旋钮值（任务指令 > 用户上限 > 0=不限制；§4.6）。 */
  effectiveLimits(): { maxSteps: number; maxInputTokens: number } {
    return {
      maxSteps: this.#taskBudget?.maxSteps ?? this.#cfg.maxSteps,
      maxInputTokens: this.#taskBudget?.maxInputTokens ?? this.#cfg.maxInputTokens,
    };
  }

  /**
   * 0.5.2：控制栏「生效参数」的完整投影（7 键）。
   *
   * 与 effectiveLimits() 的区别：那个只给双旋钮、给预算判定用；本方法给**展示**用，
   * 把 cfg 里真正生效的数值原样说出来。档位不再预设上限后，控制栏若继续拿
   * `tier.values` 当"生效值"会把 0（不限制）显示成"上限 0"，因此这一层必须由
   * 运行时自己报账：数值 0 一律表示**不限制**（与 limits 同义），由展示侧翻译。
   */
  effectiveParams(): {
    maxSteps: number; maxInputTokens: number; compactAggressiveness: CompactAggressiveness;
    peekBudgetChars: number; peekAnchorEvery: number; keepRecent: number; maxSummaryChars: number;
    segmentMaxChars: number; effectElisionKeepRecent: number; maxParallelToolCalls: number;
    surfacePolicy: string;
    /** 0.6.0 审查 P2：运行期被 contextRaw/contextFold/派生规则改写的键也必须出现在
     *  控制面板 effective 面，否则"默认值/生效值"会显示配置值而非真实生效值。 */
    maxReadChars: number; toolResultChars: number; readFeedbackLimit: number;
    codeValueInjectLimit: number; nativeResultLimit: number; readFeedbackBudgetPerRequest: number;
    stallReentries: number;
    /** 0.6.0 正式版：上下文处理开关的生效面（原样档强制折叠/去重关）。 */
    contextFold: boolean; contextRaw: boolean; spanLedger: boolean;
  } {
    const budget = this.effectiveLimits();
    return {
      maxSteps: budget.maxSteps,
      maxInputTokens: budget.maxInputTokens,
      compactAggressiveness: this.#cfg.compactAggressiveness,
      peekBudgetChars: this.#cfg.peekBudgetChars,
      peekAnchorEvery: this.#cfg.peekAnchorEvery,
      keepRecent: this.#cfg.keepRecent,
      maxSummaryChars: this.#cfg.maxSummaryChars,
      segmentMaxChars: this.#cfg.segmentMaxChars,
      effectElisionKeepRecent: this.#cfg.effectElisionKeepRecent,
      maxParallelToolCalls: this.#cfg.maxParallelToolCalls,
      surfacePolicy: this.#cfg.surfacePolicy,
      maxReadChars: this.#cfg.maxReadChars,
      toolResultChars: this.#cfg.toolResultChars,
      readFeedbackLimit: this.#cfg.readFeedbackLimit,
      codeValueInjectLimit: this.#cfg.codeValueInjectLimit,
      nativeResultLimit: this.#cfg.nativeResultLimit,
      readFeedbackBudgetPerRequest: this.#cfg.readFeedbackBudgetPerRequest,
      stallReentries: this.#cfg.stallReentries,
      contextFold: this.#cfg.contextFold,
      contextRaw: this.#cfg.contextRaw,
      spanLedger: this.#cfg.spanLedger,
    };
  }

  /** S5 快照贡献端口（apply() 注入；代码通道的状态摘要注入通道，U10 探针面）。 */
  setRuntimeContextPort(port: (text: string) => void): void {
    this.#runtimeContextPort = port;
  }

  /** 当前语义状态摘要行（控制页 / S5 贡献共用同一投影；无计划时 null）。 */
  stateDigestLine(): string | null {
    if (!this.#cfg.stateDigest) return null;
    return this.#plan ? '清单 v' + this.#plan.revision + ' · ' + this.#plan.items.size + ' 项' : null;
  }

  /**
   * 0.5.2（审计 M12）：释放本会话在宿主侧保留的全部 PTC 状态域。
   *
   * 0.5.1 的 `#codeStateOwners` **只增不减**——每个 `state="名"` 在宿主侧占一份内存态，
   * 会话结束/被替换后无人释放（长会话进程内持续泄漏，且同名 state 在新会话里复用旧内存）。
   * 由 StreamLoopAgent.dispose() 在 agent 生命周期结束时调用；单次失败不阻断其余释放。
   */
  async dispose(): Promise<{ released: string[]; failed: Array<{ state: string; detail: string }> }> {
    this.#ports.onDispose?.();
    const release = this.#ports.ptcRuntimeRelease;
    const released: string[] = [];
    const failed: Array<{ state: string; detail: string }> = [];
    for (const [state, entry] of [...this.#codeStateOwners.entries()]) {
      if (release === undefined) {
        failed.push({ state, detail: 'release-unavailable（宿主未提供 ptcRuntimeRelease）' });
        continue;
      }
      try {
        await release(entry.owner);
        this.#codeStateOwners.delete(state);
        released.push(state);
      } catch (error) {
        failed.push({ state, detail: error instanceof Error ? error.message : String(error) });
      }
    }
    if (released.length > 0 || failed.length > 0) {
      this.#ledgerWrite('plugin:tf-agent/code', { dispose: true, released, failed: failed.map((f) => f.state) });
    }
    return { released, failed };
  }

  #contextWindowTokens(): number {
    const configured = this.effectiveLimits().maxInputTokens;
    if (this.#cfg.governance.enabled) {
      const resolved = resolveRuntimeWindow({
        model: this.#cfg.model,
        configuredMaxInput: configured,
        highWater: this.#effectiveWatermarks().highWater,
        governance: this.#cfg.governance,
      });
      if (resolved.window > 0) return resolved.window;
      if (resolved.maxInput > 0) return resolved.maxInput;
    }
    return configured > 0 ? configured : 0;
  }

  runtimeStatus(): {
    channel: ChannelId; tier: TierId; codeSource: 'preset' | 'bridge' | 'none' | undefined;
    mode?: AgentMode;
    transport: ToolTransport; transportReason: string;
    channelFallback: string | undefined; requestedChannel: ChannelId;
    /** wire 推理/思考诊断面（面板/CLI status 可见）。 */
    reasoning: { strategy: 'provider-required' | 'drop-stale'; thinkingMode: string; reasoningEffort?: string };
    requests: number; rebases: number; redundantPeeks: { hits: number; total: number };
    summaries: number; executor: string; surface: string;
    effective: {
      maxSteps: number; maxInputTokens: number; compactAggressiveness: CompactAggressiveness;
      peekBudgetChars: number; peekAnchorEvery: number; keepRecent: number; maxSummaryChars: number;
      segmentMaxChars: number; effectElisionKeepRecent: number; surfacePolicy: string;
      maxReadChars: number; toolResultChars: number; readFeedbackLimit: number;
      codeValueInjectLimit: number; nativeResultLimit: number; readFeedbackBudgetPerRequest: number;
      stallReentries: number;
      contextFold: boolean; contextRaw: boolean; spanLedger: boolean;
    };
    /** 0.5.2：用户定义的上限原样投影（未定义的键不出现） */
    limits: LimitValues;
    /** 0.5.2：PTC 运行时描述符（bridge 通道在位时才有；preset 通道 = 宿主自己的执行器） */
    ptc?: PtcRuntimeDescriptor;
    /** 0.6.0（§0 A5）：本回合前缀失败自动续跑的次数与剩余量——状态面必须可读，
     *  否则"还能自动恢复几次"只能从账本反推。 */
    prefixAuto: { attempts: number; max: number; remaining: number; enabled: boolean };
    /** 0.6.0（RA-5）：装配策略与最近投影摘要（plan 模式回退后可诊断）。 */
    assembly: {
      policy: 'host' | 'plan';
      fallbacks: number;
      lastFallback: string | undefined;
      systemHash: string | null;
      estimatedInputTokens: number | null;
    };
    /** 0.6.0：压缩水位现状（feedback 模式的水位是学习值——面板必须能查阅/核对）。 */
    compaction: {
      mode: 'feedback' | 'fixed';
      /** 当前生效高水位（feedback = 学习值/安全网；fixed = 配置值）。 */
      highWater: number;
      lowWater: number;
      /** 本周期连续大请求计数，达到提前压缩阈值后不再递增。 */
      sustainedRequests: number;
      /** 模型侧反馈样本数（usage 实测次数）。 */
      samples: number;
      /** 最近一次实测占用率。 */
      lastRatio: number | null;
      /** 历史最高实测占用率。 */
      maxRatio: number | null;
      /** 模型侧报告溢出次数。 */
      overflows: number;
      /** 溢出待压缩（下一装配立即压）。 */
      overflowPending: boolean;
      /** 学习到的高/低水位（null = 尚无反馈）。 */
      learnedHighWater: number | null;
      learnedLowWater: number | null;
      /** 本次判定依据（上次装配）。 */
      basedOn: 'overflow' | 'feedback' | 'estimate' | null;
    };
    /** v0.7.5：控制页性能/用量补全（宿主隐藏 TPS 与上下文条时的同源展示）。 */
    performance: {
      tps: number | null;
      lastTps: number | null;
      ttftMs: number | null;
      decodeTokens: number;
      decodeMs: number;
    };
    usage: {
      inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
      totalTokens: number;
    };
    context: {
      tokens: number | null;
      source: 'provider' | 'estimate' | 'none';
      providerTokens: number | null;
      estimatedTokens: number | null;
      window: number;
      percent: number | null;
    };
    /** v0.6.6（P0-1/P0-6/P1-4/P1-5）：治理指标——平均水位/P95/地板、有效窗口、
     *  压缩决策账、重读率、预热。 */
    governance: GovernanceMetrics & { enabled: boolean };
  } {
    const peek = this.#obs.peekMetrics();
    const executor = this.#cfg.channel === 'code'
      ? (this.#codeSource === 'preset' ? 'ptc-preset' : this.#codeSource === 'bridge' ? 'ptc-bridge' : 'none')
      : 'native';
    const surface = this.#cfg.channel === 'code'
      ? (this.#codeSource === 'preset' ? 'preset 原样（不注册不裁剪）' : '仅 tf-code')
      : this.#cfg.surfacePolicy === 'reserved-only' ? '透传（tf-* 保留）' : 'profile（回退演练）';
    return {
      channel: this.#cfg.channel,
      tier: this.#cfg.tier,
      ...(this.#cfg.mode === undefined ? {} : { mode: this.#cfg.mode }),
      ...this.#toolRoute(),
      codeSource: this.#cfg.channel === 'code' ? this.#codeSource : undefined,
      channelFallback: this.#channelFallback,
      requestedChannel: this.#requestedChannel,
      // wire 推理/思考诊断面（面板/CLI status 可见）：
      reasoning: {
        strategy: this.#cfg.reasoningStrategy,
        thinkingMode: this.#cfg.thinkingMode,
        ...(this.#cfg.reasoningEffort === undefined ? {} : { reasoningEffort: this.#cfg.reasoningEffort }),
      },
      requests: this.#taskRequestCount,
      rebases: this.#rebasesTask,
      redundantPeeks: {
        hits: Math.max(0, peek.redundantHits - this.#peekMetricsBase.hits),
        total: Math.max(0, peek.peekRequests - this.#peekMetricsBase.total),
      },
      summaries: this.#summaryBlocks,
      executor,
      surface,
      effective: this.effectiveParams(),
      limits: this.#cfg.limits,
      ...(this.#ptcDescriptor === undefined ? {} : { ptc: this.#ptcDescriptor }),
      assembly: {
        policy: this.#cfg.assemblyPolicy,
        fallbacks: this.#assemblyFallbacks,
        lastFallback: this.#assemblyFallbackReason,
        systemHash: this.#lastPlan === null ? null : this.#lastPlan.system.hash,
        estimatedInputTokens: this.#lastPlan === null ? null : this.#lastPlan.budget.estimatedInputTokens,
      },
      prefixAuto: {
        attempts: this.#prefixAutoContinues,
        max: MAX_PREFIX_AUTO_CONTINUES,
        remaining: Math.max(0, MAX_PREFIX_AUTO_CONTINUES - this.#prefixAutoContinues),
        enabled: this.#cfg.autoContinueOnPrefixFail === true,
      },
      compaction: (() => {
        const mode = this.#cfg.compaction.mode ?? 'fixed';
        const effective = this.#effectiveWatermarks();
        return {
          mode,
          highWater: effective.highWater,
          lowWater: effective.lowWater,
          sustainedRequests: this.#compactionFeedback.sustainedRequests,
          samples: this.#compactionFeedback.samples,
          lastRatio: this.#compactionFeedback.lastRatio,
          maxRatio: this.#compactionFeedback.maxRatio,
          overflows: this.#compactionFeedback.overflows,
          overflowPending: this.#compactionFeedback.overflowPending,
          learnedHighWater: this.#compactionFeedback.highWater,
          learnedLowWater: this.#compactionFeedback.lowWater,
          basedOn: this.#lastCompactionBasis,
        };
      })(),
      ...(() => {
        const window = this.#contextWindowTokens();
        const providerTokens = this.#lastPromptTokens;
        const estimatedTokens = this.#lastWireEstimate;
        const tokens = providerTokens ?? estimatedTokens;
        const source: 'provider' | 'estimate' | 'none' = providerTokens !== null
          ? 'provider'
          : (estimatedTokens !== null ? 'estimate' : 'none');
        const averageTps = this.#speedDecodeMs > 0
          ? Math.round((this.#speedDecodeTokens / (this.#speedDecodeMs / 1000)) * 10) / 10
          : null;
        const billedInput = this.#usage.inputTokens + this.#usage.cacheReadTokens + this.#usage.cacheWriteTokens;
        return {
          performance: {
            tps: averageTps,
            lastTps: this.#lastTps,
            ttftMs: this.#lastTtftMs,
            decodeTokens: this.#speedDecodeTokens,
            decodeMs: this.#speedDecodeMs,
          },
          usage: {
            ...this.#usage,
            totalTokens: billedInput + this.#usage.outputTokens,
          },
          context: {
            tokens,
            source,
            providerTokens,
            estimatedTokens,
            window,
            percent: tokens !== null && window > 0
              ? Math.round((tokens / window) * 1000) / 10
              : null,
          },
        };
      })(),
      governance: (() => {
        const window = resolveRuntimeWindow({
          model: this.#cfg.model,
          configuredMaxInput: this.effectiveLimits().maxInputTokens,
          highWater: this.#effectiveWatermarks().highWater,
          governance: this.#cfg.governance,
        });
        return { ...this.#governance.snapshot(window), enabled: this.#cfg.governance.enabled };
      })(),
    };
  }

  /** F7：按句柄取回观测原文（段边界丢弃的旧段原文、命令产出等）；未知句柄返回 null。
   *  只读通道，不进上下文——供排障/回取与评测断言使用。 */
  peekHandle(handle: string, fromLine = 1, toLine = Number.MAX_SAFE_INTEGER): string | null {
    return this.#obs.peek(handle, fromLine, toLine);
  }

  /** v0.4.0（P5）：当前冻结工具面的工具名（tf-code 全绑定生成用）。无面 = 空数组（0.3.x 行为）。 */
  surfaceNames(): readonly string[] {
    return this.#currentSurface?.names ?? [];
  }

  /** 0.6.0（RA-1）：最近一次成功投影的 AssemblyPlan（dry-run 对账用；null = 尚未投影）。
   *  返回不可变快照语义：调用方只读，不得改写（内部对象不对外暴露写路径）。 */
  lastAssemblyPlan(): AssemblyPlan | null {
    return this.#lastPlan;
  }

  /** 0.6.0（RA-1）：dry-run —— 用当前状态投影一次但不发送、不改变任何状态。
   *  与真实请求逐字段 diff 用它（同一状态两次投影必须逐字节一致）。 */
  assemblyDryRun(): AssemblyPlan | null {
    const snap = this.#renderer.assemblySnapshot();
    const firstRequest = this.#taskRequestCount === 0;
    const surface = this.#currentSurface;
    const decls: AssemblyToolDecl[] | null = this.#cfg.nativeTools && !firstRequest && surface !== undefined && surface.schemas.length > 0
      // 0.6.0 复查修复（assembly.ts 契约）：先按名字典序排序、再截断——此前按宿主 schemas
      // 数组顺序截前 N 个，projectToolDecls 内部的第二次截断成为空操作；宿主返回顺序
      // 不稳定时声明面（进而 system 前缀）漂移，触发前缀断言 → plan 模式整体回退。
      ? [...surface.schemas]
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .slice(0, MAX_DECLARED_TOOLS)
          .map((d) => ({ name: d.name, description: d.description, parameters: d.parameters }))
      : null;
    const asRole = (role: string): 'system' | 'user' | 'assistant' => (role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user');
    return projectAssembly({
      channel: snap.parts.system,
      protocol: snap.parts.protocol,
      toolsBlock: snap.parts.toolSchemas,
      tools: decls,
      invariants: snap.parts.invariants,
      state: '',
      history: snap.append.map((b) => ({
        role: asRole(b.role),
        content: b.content,
        ...(b.source === undefined ? {} : { source: b.source }),
      })),
      tail: snap.tail.map((b) => ({ role: asRole(b.role), content: b.content })),
      reasoning: this.#cfg.reasoningStrategy,
      budgetLimit: this.effectiveLimits().maxInputTokens,
    });
  }

  /** 0.6.0（RA-3）：工具名可达性（声明面之外的按名调用仍应可用）。 */
  toolReachable(name: string): boolean {
    return this.#surface.validateCallName(name) === null;
  }

  /**
   * 0.5.0（§5.6(1)）：效果落账。动作生效即记账（目标、版本、验证状态、句柄）；
   * #commitStepDigest 折叠历史行为一行（[applied pN] …），原文按句柄保留。
   */
  #recordEffect(cmd: TfCommand, rec: CommandRecord, contentText: string): void {
    if (this.#cfg.effectElision === false) return;
    let verify: 'pass' | 'fail' | 'unverified' = 'pass';
    // 0.7.0：跑了自检脚本、输出里明确出现失败字样 → 不能记 pass（真机 code-poly-python-scale-generator
    // 的 check 脚本只 print FAIL 不 exit 1，账本一直显示"已验证"，模型据此认为 15/17 是绿的）。
    // 只对"命令文本指向 check/test/verify/spec 脚本"生效，普通命令仍折叠，避免上下文变胖。
    if ((cmd.name === 'tf-bash' || cmd.name === 'tf-code')
      && /(?:check|test|verify|spec|assert)/i.test(String(cmd.attrs['cmd'] ?? cmd.body ?? ''))
      && /\b(?:FAIL(?:ED|URES?)?|AssertionError|Traceback \(most recent call last\)|npm ERR!)\b/i.test(contentText)) {
      verify = 'unverified';
    }
    const versionMatch = /@v(\d+)$/.exec(rec.handle ?? '');
    this.#effectCounter += 1;
    this.#effects.push({
      effectId: `p${this.#effectCounter}`,
      cmdId: cmd.id,
      action: cmd.name.replace(/^tf-/, ''),
      target: cmd.attrs['path'] ?? cmd.attrs['cmd'] ?? cmd.attrs['pattern'] ?? cmd.attrs['description'] ?? cmd.id,
      ...(versionMatch !== null ? { version: Number(versionMatch[1]) } : {}),
      verify,
      ...(rec.handle !== undefined ? { handle: rec.handle } : {}),
      digestIndex: this.#cmdOrder,
    });
    this.#ledgerWrite('plugin:tf-agent/plan', { kind: 'effect', effectId: `p${this.#effectCounter}`, cmdId: cmd.id, action: cmd.name, verify, handle: rec.handle ?? null, chars: contentText.length });
  }

  /** Agent 作用域的工具执行器重绑（桌面端 preset 层）：
   *  web/desktop 组合把 tool-fs/tool-pwsh 从宿主平面挪进 agent preset 层（standard.patch.yml），
   *  entry 根 ctx 的 tools 服务解析不到 write/edit/bash → "unknown tool"。
   *  setup（preset 绑定）完成后用 agentCtx 的 tools 服务重绑；headless 回退根服务不变。 */
  setToolsExecutor(execute: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>): void {
    this.#ports = { ...this.#ports, executeTools: execute };
  }

  snapshot(): DriverSnapshot {
    const obs = this.#obs;
    return {
      records: [...this.#records],
      counters: () => {
        const c = obs.counters();
        return { injected: c.injected, produced: c.produced, peeked: c.peeked, injectedRatio: obs.injectedRatio() };
      },
      usage: { ...this.#usage },
      requestCount: this.#requestCount,
      stableHashes: [...this.#stableHashes],
      channel: () => ({
        channel: this.#cfg.channel,
        requestedChannel: this.#requestedChannel,
        tier: this.#cfg.tier,
        codeSource: this.#cfg.channel === 'code' ? this.#codeSource : undefined,
        channelFallback: this.#channelFallback,
      }),
      peekMetrics: () => obs.peekMetrics(),
      rebaseCounts: () => ({
        planned: this.#records.filter((r) => r.kind === 'cache-reset' && (r.cause === 'compaction' || r.cause === 'channel-switch')).length,
        appendDrift: this.#records.filter((r) => r.kind === 'fault' && r.fault === 'prefix-reset').length,
        session: this.#rebasesSession,
      }),
    };
  }

  // ------------------------------------------------------------------ 评测 dump（08 号 METRICS.md M3）

  /**
   * env STREAM_LOOP_EVAL_DUMP 门控：turn 结束把 snapshot 落 JSON 文件（<prefix>-turn<N>.json）。
   * injected_ratio 权威口径的取证来源（07 号 §3.2 裁定：驱动器 snapshot 为准）；
   * 写入失败只告警不抛（fail-open，红线 5——记账不毁任务）。未设 env 时零开销直返。
   */
  #dumpEval(turn: number, reason: TurnEndReason): void {
    const prefix = process.env.STREAM_LOOP_EVAL_DUMP;
    if (prefix === undefined || prefix === '') return;
    try {
      const snap = this.snapshot();
      writeFileSync(
        `${prefix}-turn${turn}.json`,
        JSON.stringify({
          sessionId: this.#sessionId, taskId: this.#taskId, turn, turnEndReason: reason,
          requestCount: snap.requestCount, usage: snap.usage, stableHashes: snap.stableHashes,
          counters: snap.counters(), records: snap.records,
        }, null, 2),
      );
    } catch (error) {
      this.#warn('eval dump 写入失败（fail-open）', error);
    }
  }

  // ------------------------------------------------------------------ O5 阶梯（0.5.0：任务级基数）

  /** Compatibility field for request telemetry. */
  budgetLevel(): BudgetLevel {
    return 'normal';
  }

  /** 任务级花费（严格口径：input + output + 注入折算；观测告警与报表用，不含 cacheRead）。 */
  taskSpentTokens(): number {
    const input = Math.max(0, this.#usage.inputTokens - this.#usageBase.inputTokens);
    const output = Math.max(0, this.#usage.outputTokens - this.#usageBase.outputTokens);
    const injected = Math.max(0, this.#injectedChars - this.#injectedCharsBase);
    return input + output + Math.ceil(injected / 4);
  }

  /** 0.5.0 观测预算判定（budgetTokens 降为观测项——D7；超阈值 warn + 台账，不改行为）。 */
  #observeBudgetOnce(turn: number): void {
    const result = observeBudget(this.taskSpentTokens(), this.#cfg.observeBudgetTokens);
    if (result === null || !result.warn || this.#budgetWarned) return;
    this.#budgetWarned = true;
    const detail = `观测预算：本任务花费 ${this.taskSpentTokens()} tokens ≥ 90% × ${this.#cfg.observeBudgetTokens}`
      + `（观测告警，不改变执行行为；cacheRead 未按 1:1 计入——D7）`;
    this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'budget-observe', detail });
    this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'budget-observe', spent: this.taskSpentTokens(), threshold: this.#cfg.observeBudgetTokens, ratio: result.ratio, turn });
    this.#warn(`[stream-loop] ${detail}`);
  }

  // ------------------------------------------------------------------ 任务入口

  /**
   * 追加一条用户任务（Agent.followup 的驱动器侧入口：只进装配历史，不发请求）。
   *
   * 0.5.0：
   *  - D1 修复：记录任务起点计量快照（#usageBase / #injectedCharsBase）——budgetLevel
   *    从此用任务级差值；
   *  - §4.6 任务级预算指令：消息首行 `[tf-budget: 8steps/20k]` 解析后从正文剥离；
   *    结构化来源 message.source.tfBudget 同步支持（followup 透传 message，本方法读取）；
   *  - §3.3 约束 5：执行通道/档位切换在任务边界生效——pending 切换在此刻应用
   *    （通道切换 = 计划性换基；档位切换只改数值不换基）；
   *  - F7：记录当前任务块的起始下标——段边界只丢弃它之前的旧段。
   */
  pushUserTask(text: string, message?: unknown): void {
    // 0.5.3r3：自写路径是**任务级**事实（回执文案明写"你本任务的 tf-write"）。
    // 不清会让下一个任务读上文产物时只拿回执、没有正文，且被误判为"无产出"。
    this.#writtenPaths.clear();
    this.#stdlibShadowWarned.clear();
    this.#writeHandleByPath.clear();
    this.#writeDiskById.clear();
    // v0.6.3（R46）：churn 提示账同属任务级——新任务重新获得一次提示机会。
    this.#churnNotified.clear();
    // S2-2：写记录面随任务边界清空（口径与 #writtenPaths 一致：任务级）。
    this.#prefetchWritten.clear();
    // S3-2（R2）：预取/批次状态同样是**任务级**面——跨任务不清会让 #batchFingerprints /
    // #batchDedupIndex 无界增长，且旧任务的 #prefetchHits 指针块泄漏进新任务首请求
    //（指向旧任务的读取事实）。#prefetchCache 一并清（兜底；正常由回合收尾的
    // #dropPrefetchAtTurnEnd 清空）。deferred 的 hits 在此清空并落台账——预算档位单调
    // 不回落，它们本只能在跨任务的 normal 发送装配交付；任务边界清空后不再跨任务滞留。
    if (this.#prefetchHits.length > 0) {
      this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'dropped', reason: 'task-boundary', hits: [...this.#prefetchHits] });
    }
    this.#prefetchCache.clear();
    this.#prefetchHits = [];
    this.#batchFingerprints.clear();
    this.#batchDedupIndex.clear();
    // S3-5/S3-6/S3-7（P8-r1）：任务级检索/暂存/展开集合随任务边界清空——
    //  - #noteLog：旧任务的笔记不得重放进新任务（检索面是任务级事实）；
    //  - #branchRefusals：旧任务的分支拒绝不得注入新任务（假陈述）；
    //  - #toolIndexRevealed：新任务的工具面/使用历史与旧任务无关（跨任务保留会让新任务
    //    首请求平白多带旧任务用过的完整 schema，与"按需展开"相反）；
    //  - #runPredicateCache：run 谓词结果只对本任务有效（键里也有修订，但清空更彻底）。
    if (this.#noteLog.length > 0) this.#noteLog = [];
    if (this.#branchRefusals.length > 0) this.#branchRefusals = [];
    if (this.#toolIndexRevealed.size > 0) this.#toolIndexRevealed.clear();
    // 每个任务独立维护清单及上次已发送的版本。
    if (this.#plan !== null || this.#planAnnounced !== null) {
      this.#ledgerWrite('plugin:tf-agent/plan', { revision: this.#plan?.revision ?? 0, cleared: 'task-boundary' });
      this.#plan = null;
      this.#planAnnounced = null;
    }
    // 0.6.1 审计 P3：上一任务未发送的原生工具结果/脚本提示不得在新任务首请求复活
    //（陈旧结果会冒充当前事实）。清空并落台账。
    if (this.#pendingNativeBlocks.length > 0) {
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'pending-native-dropped', reason: 'task-boundary', blocks: this.#pendingNativeBlocks.length });
      this.#pendingNativeBlocks = [];
    }
    if (this.#pendingNotes.length > 0) {
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'pending-notes-dropped', reason: 'task-boundary', notes: this.#pendingNotes.length });
      this.#pendingNotes = [];
    }
    // 0.6.0 审查 P2：进入新任务纪元——文件绑定保留（PE-3 跨任务仍判 stale），但内容状态块
    // 只重放本任务登记的文件，旧任务 path 不再进入新任务。
    this.#obs.beginTaskEpoch();
    // 0.5.4 调整批次：压缩区间状态是**任务级**面——迟滞武装位与"无进展停"随任务边界重置
    // （新任务应当重新获得一次压缩机会，旧任务的停滞判定不得跨任务生效）。
    this.#compactionArmed = true;
    this.#compactionNoProgressStreak = 0;
    this.#compactionNoProgressLogged = false;
    this.#deferCompactionForReasoning = false;
    this.#compactionDeferredLogged = false;
    // 0.6.0 审查 P2：溢出/等待压缩后样本是"上一任务最后一请求"的悬置状态——跨任务复用会把
    // 新任务首样本误学成低水位，或凭空触发一次 rebase。学习水位与样本数保留。
    this.#compactionFeedback.overflowPending = false;
    this.#overflowRetryEstimate = null;
    this.#semanticCheckpoint = null;
    this.#semanticAttemptAtCompaction = null;
    this.#compactionFeedback.awaitingPostCompaction = false;
    // P8-r3（S3-4）：任务边界释放已完成命令的正文——`#commands` 跨任务保留（重复 id 语义靠
    // 状态 + 指纹），但 tf-write 的全文 / tf-code 的程序体不再需要（长会话里这是最大的常驻
    // 内存项）。只清已落定命令：pending/dispatched 可能仍在飞，正文还要用。
    for (const rec of this.#commands.values()) {
      if (rec.status === 'pending' || rec.status === 'dispatched') continue;
      if (rec.cmd.body !== undefined) rec.cmd.body = undefined;
      // 0.6.1（110 题归因）：重试/拒绝抑制是任务级账——新任务应重新获得一次机会，
      // 否则上一任务耗尽的重试会让同 id 在新任务里直接静默。
      if (rec.failureRetries !== undefined) rec.failureRetries = undefined;
      if (rec.duplicateRejectionSurfaced !== undefined) rec.duplicateRejectionSurfaced = undefined;
    }
    // 指纹表随 #commands 的现存 id 收敛（已删除的记录不再需要指纹）。
    if (this.#cmdFingerprints.size > 0) {
      for (const id of [...this.#cmdFingerprints.keys()]) {
        if (!this.#commands.has(id)) this.#cmdFingerprints.delete(id);
      }
    }
    // #lifecycleMarks **不清**：键是观测句柄、龄期按压缩边界序号跨任务累积——旧任务的历史
    // 结果块仍在追加区，清了会让其龄期归零、延迟降冷（冷行幂等标记只防重复改写，不保龄期）。
    // —— 任务边界切换（先于任务块落位）——
    this.#applyPendingSwitches();
    // Task text is opaque. Only structured host metadata can override task limits.
    const taskBudget = readStructuredTaskBudget(message) ?? {};
    const assemblySteps = this.#configRef.maxSteps ?? this.#configRef.maxRequests ?? 0;
    if (taskBudget.maxSteps !== undefined && assemblySteps > 0 && taskBudget.maxSteps > assemblySteps) {
      taskBudget.maxSteps = assemblySteps;
    }
    const assemblyInput = this.#configRef.maxInputTokens ?? 0;
    if (taskBudget.maxInputTokens !== undefined && assemblyInput > 0 && taskBudget.maxInputTokens > assemblyInput) {
      taskBudget.maxInputTokens = assemblyInput;
    }
    if (this.effectiveLimits().maxInputTokens !== (taskBudget.maxInputTokens ?? this.#cfg.maxInputTokens)) {
      this.#resetCompactionPolicy();
    }
    this.#taskBudget = taskBudget;
    // —— D1：任务起点计量快照 ——
    this.#usageBase = { ...this.#usage };
    this.#injectedCharsBase = this.#injectedChars;
    this.#taskRequestCount = 0;
    this.#rebasesTask = 0;
    this.#budgetWarned = false;
    this.#taskBudgetBlocked = null;
    this.#effects.length = 0;
    this.#effectCounter = 0;
    this.#peekBudgetUsed = 0;
    this.#strayCloseGuided = false;
    this.#attrSyntaxGuided = false;
    // 0.7.0（S3-D 回填）：**未投递**的纠错文案必须跨任务保留——收束步的装配会被丢弃，
    // 下一任务首装配才是它真正被看到的地方（v0.6.6 的 S3-D 语义）。这里只重置一次性标志，
    // 不丢弃 pending 文案；文案投递成功时由 injections.stage() 在 commit 时清空。
    this.#shellDialectNudge = null;
    this.#taskCommandIds.clear();
    this.#peekWindowSeen.clear();
    // v0.6.3（R45）：内容级去重账是任务级——旧任务的"这段内容已在上下文里"对新任务不成立。
    this.#deliveredContentSeen.clear();
    // 0.6.2（第二轮）：stray-close 洪水计数是任务级（同一任务反复闭合只记前 8 条；
    // 新任务重新计，避免旧任务的循环把新任务的真实故障也压掉）。
    this.#strayCloseCounts.clear();
    const peekMetricsBase = this.#obs.peekMetrics();
    this.#peekMetricsBase = { hits: peekMetricsBase.redundantHits, total: peekMetricsBase.peekRequests };
    this.#segmentKeepFrom = this.#renderer.appendBlockCount;
    this.#taskPromptText = text;
    this.#activeSteerBlocks.clear();
    const taskMedia = extractUserMessageContent((message as { content?: unknown } | undefined)?.content).media;
    this.#renderer.appendHistory({ role: 'user', content: text, ...(taskMedia.length > 0 ? { media: taskMedia } : {}) });
    // 0.6.0 正式版（conversation 缺口）：任务起点原文句柄化 + request:N 别名登记——
    // 对齐 [TF]/conversation.py:25-36（每个用户请求登记 request:N，recall 随时可用）。
    // 此前只有压缩路径登记别名，未压缩回合 tf-peek handle="request:N" 解析为空。
    // 走独立登记口（不进工具观测度量——请求原文不是工具产出）。
    this.#obs.registerRequestText(this.#turnCounter + 1, text);
  }

  /** 运行中回合的 steer 入口（修复限制 2）：下一请求装配时进追加区（对齐内建
   *  "注入运行中回合的下一步"）；流内不打断的前提不变——当前流跑完才装配。 */
  pushSteer(text: string, message?: unknown): void {
    this.#pendingSteers.push({ text, message });
  }

  /** 尚未消费（未进装配历史）的 steer 的原始消息（Agent.inbox.nextStep 的如实暴露面）。 */
  get pendingSteerMessages(): readonly unknown[] {
    return this.#pendingSteers.map((s) => s.message);
  }

  /**
   * resume 重放（修复限制 4 的另一半）：把上一会话的 tf-* 台账事实回灌驱动器。
   * 只回放 'plugin:tf-agent/final'（finalCandidates → 最终答案跨 resume 可用）。
   * 刻意不回放命令记录：属性不回放则幂等指纹永不匹配，回放反而会占用 id 命名空间
   * 挡住合法重发；旧失败也不该在新回合里当作重入事由重新上报。finalCandidates
   * 历史结束标记只用于展示，不影响新回合的结束条件。
   */
  rehydrateRecords(records: ReadonlyArray<{ kind: string; data: unknown }>): { applied: number; skipped: number } {
    let applied = 0;
    let skipped = 0;
    for (const rec of records) {
      const data = (rec.data !== null && typeof rec.data === 'object' ? rec.data : undefined) as Record<string, unknown> | undefined;
      if (rec.kind !== 'plugin:tf-agent/final' || data === undefined || typeof data['summary'] !== 'string') {
        skipped += 1;
        continue;
      }
      this.#record({ seq: ++DRIVER_SEQ, kind: 'final', summary: data['summary'] });
      applied += 1;
    }
    return { applied, skipped };
  }

  /** 外部取消（Agent.cancel 的入口）：中断当前流与在途请求，并 abort 回合 signal
   *  （K4：取消传导到工具派发与 tf-code runtime；abort 后由 drain 等待在途清理再收束）。 */
  cancel(reason: unknown): void {
    this.#aborted = true;
    for (const controller of this.#activeControllers) {
      controller.abort(reason instanceof Error ? reason : new Error(String(reason)));
    }
    this.#turnController?.abort(reason instanceof Error ? reason : new Error(String(reason)));
  }

  /** K4：回合 signal（runTurn 期间有效；缺省 = 一次性从未触发的 controller，兼容直派发路径）。 */
  #commandSignal(): AbortSignal {
    return this.#turnController?.signal ?? new AbortController().signal;
  }

  /**
   * S3-2（P8-r1）：可取消等待（abortable sleep）。此前退避用裸 `setTimeout`——回合取消后
   * 仍会睡满并在醒来后继续广告/派发重试（取消不生效）。返回 false = 等待被取消，调用方
   * 必须停止后续派发。
   */
  #abortableDelay(ms: number): Promise<boolean> {
    const signal = this.#commandSignal();
    if (signal.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (waited: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(waited);
      };
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(true), ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 跑一个回合（从当前装配历史到 FINISH/blocked）。异常一律上抛（fail-open，红线 5）。 */
  async runTurn(): Promise<TurnEndReason> {
    // F6：resume 停机核对——"有意图无回执"时不发任何请求（零注入），直接 blocked，
    // 由用户核对意图日志（CLI `dsh-stream-agent intents`）后决定继续或放弃。
    if (this.#resumeHalt !== null) {
      const turn = ++this.#turnCounter;
      const reason: TurnEndReason = { kind: 'blocked', detail: `resume 停机核对（F6）：${this.#resumeHalt}——存在写前意图无回执，不自动重放；请人工核对后重试（CLI: dsh-stream-agent intents）。` };
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'resume-halt-pending-intents', detail: reason.kind === 'blocked' ? reason.detail : undefined });
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'resume-halt-pending-intents', turn });
      try {
        this.#ports.events?.turnStart(turn);
        this.#ports.events?.turnEnd(turn, reason);
      } catch (eventError) {
        this.#warn('turn/start/end 事件写入失败', eventError);
      }
      return reason;
    }
    // 0.6.1 审计 P2：上一回合若以不可重试流错误收束，正常路径的 #resolveDeferredPeeks
    // 被跳过，但 drain 期间句柄可能已注册。新回合先尝试兑现这些延迟 peek（能兑现就
    // 正常交付），再把仍无法解析的余项按失败落定——不要一律判死。
    if (this.#deferredPeeks.length > 0) {
      await this.#resolveDeferredPeeks();
    }
    const turn = ++this.#turnCounter;
    const controller = new AbortController();
    this.#turnController = controller;
    // 0.6.1 审计 P1：取消是**回合级**事实。旧实现 #aborted 一旦置位从不复位——
    // 用户点一次"停止"后，该 agent 后续所有回合的 tf-* 都永不派发，还可能以
    // completed 假成功收束。新回合开始即复位；上一回合残留的 pending 命令由
    // 回合收尾的 #settleAbortedTurn 终结。
    this.#aborted = false;
    // 0.6.1 审计 P1：延迟 peek 不得在回合边界静默丢弃——记录会永远停在 dispatched，
    // 让 unfinished 扫描把该会话后续所有 final 判成过早（final-reject 耗尽）。
    this.#settleDeferredPeeks('deferred-peek-dropped: 上一回合未取回，本回合重新发起');
    this.#rebasesTurn = 0;
    this.#peekBudgetUsed = 0;
    // 0.6.2（ISSUE-1）：方言纠错按**回合**重置——长任务里模型会反复退回 POSIX，
    // 每回合首次方言错误都值得纠正一次（每回合至多一次，不会无限注入）。
    this.#shellDialectGuided = false;
    this.#python3AliasHinted = false;
    this.#shellQuotingHinted = false;
    // v0.6.6：DSML runaway 的格式纠正按回合重置（每回合最多一次，跨回合不重复轰炸）。
    this.#shellSandboxEscalated = false;
    // 0.6.2（第二轮）：reasoning-only 守卫按回合重置；stray-close 计数是**任务级**
    //（同一任务反复闭合只记前 8 条，跨回合不重新放洪水）。
    this.#reasoningOnlyNudges = 0;
    this.#deferCompactionForReasoning = false;
    this.#compactionDeferredLogged = false;
    // ---- 0.5.0（§4.5.3 / R11）：任务预算下限保护——低于 3×前缀估算时拒绝启动，
    // 返回"至少需要 N"的明确提示，避免必然失败的任务烧掉整个前缀（零请求）。----
    // 0.6.1 审计 P2：本回合若马上要执行段边界丢块，当前估算包含即将被丢掉的历史——
    // 先用"丢块后"的规模判下限（等价于跳过本次判定，下一任务再判）。
    const governance = this.#cfg.governance;
    let segmentWillDrop = this.#cfg.segmentMaxChars > 0 && this.#segmentKeepFrom > 0
      && this.#renderer.appendChars > this.#cfg.segmentMaxChars
      && (!governance.enabled || !detectCompactionOwner(governance.owner).refuse);
    const segmentBlocks = segmentWillDrop ? this.#renderer.stableMessages().slice(1, this.#segmentKeepFrom + 1) : [];
    let segmentArchivePath = '';
    if (this.#taskBudgetBlocked !== null) {
      // 同任务的后续回合沿用首回合的下限结论（任务级一次性判定；恢复出口 = 新任务）。
      const reason: TurnEndReason = { kind: 'blocked', detail: this.#taskBudgetBlocked };
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'task-budget-floor', detail: `${this.#taskBudgetBlocked}（沿用本任务首回合判定）` });
      this.#ports.events?.turnStart(turn);
      try {
        this.#ports.events?.turnEnd(turn, reason);
      } catch (eventError) {
        this.#warn('turn/end 事件写入失败', eventError);
      }
      return reason;
    }
    if (segmentWillDrop && governance.enabled && governance.wal) {
      const archive = archiveCompactionBlocks({
        projectDir: this.#files.root, dir: governance.archiveDir, sessionId: this.#sessionId, turn,
        entries: segmentBlocks, summaryHash: sha256Text('segment-drop'), label: 'segment',
        pageSize: governance.archivePageSize, resumable: governance.resumable,
      });
      if (archive.ok) {
        segmentArchivePath = archive.path;
        this.#lastArchiveCheckpoint = archive.checkpointPath;
      } else {
        segmentWillDrop = false;
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'compaction-wal-failed', turn, phase: 'segment-drop', error: archive.error });
      }
    }
    // 本回合马上要段边界丢块时跳过本次下限判定（估算含即将被丢的历史；下一任务再判）。
    if (!segmentWillDrop) {
      const stable = this.#renderer.stableMessages();
      const prefixEstimate = estimatePromptTokens(governance.enabled && this.#cfg.surfaceCompaction
        && !detectCompactionOwner(governance.owner).refuse
        ? stable.filter((m, i) => i === 0 || this.#isPinnedTaskBlock(m, i - 1)) : stable);
      const floor = checkTaskBudgetFloor(prefixEstimate, this.effectiveLimits().maxInputTokens);
      if (!floor.ok) {
        this.#taskBudgetBlocked = floor.reason;
        const reason: TurnEndReason = { kind: 'blocked', detail: floor.reason };
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'task-budget-floor', detail: floor.reason });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'task-budget-floor', minimum: floor.minimumInputTokens, prefixEstimate, turn });
        this.#ports.events?.turnStart(turn);
        try {
          this.#ports.events?.turnEnd(turn, reason);
        } catch (eventError) {
          this.#warn('turn/end 事件写入失败', eventError);
        }
        return reason;
      }
    }
    // F7 长会话段边界：追加区超过阈值时，在新回合开始处整块丢弃旧段（保留当前任务块起
    // 的全部块）。被丢弃原文句柄化登记（可 tf-peek 回取），显式记录缓存重置点。
    if (segmentWillDrop) {
      const before = this.#renderer.appendChars;
      const { dropped } = this.#renderer.dropAppendHead(this.#segmentKeepFrom, {
        reason: `append chars ${before} > segmentMaxChars ${this.#cfg.segmentMaxChars}（turn ${turn} 开始处，完整回合边界）`,
      });
      // P8-r1（S2-2 补强）：段边界同样可能丢掉上次重放块——指纹作废（见压缩路径同名调用）。
      this.#forgetDurableReplayIfDropped(dropped);
      const handles: Array<string | null> = [];
      for (const [i, text] of dropped.entries()) {
        // 句柄化登记（obs：first observation → high，但不在命令通道上，永不自动注入；
        // tf-peek 按句柄取回原文——"原文可按 request:N 回取"的落地形态）
        const segObs = this.#obs.observe({
          tool: 'tf-read',
          ok: true,
          key: `segment:turn${turn}:${i}`,
          content: text,
          callId: `seg-t${turn}-${i}`,
        });
        // 0.6.0 正式版（conversation 缺口）：段边界丢弃的原文也登记 request:N 别名
        //（此前注释声称"可按 request:N 回取"但从未登记——审计实证 unknown-handle）。
        handles.push(segObs.handle);
        if (segObs.handle !== null) this.#obs.registerRequestHandle(turn, segObs.handle);
      }
      if (governance.enabled && governance.history) {
        this.#indexArchivedBlocks(segmentBlocks, segmentBlocks.map((_, index) => index), turn, segmentArchivePath, handles);
      }
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'observation',
        handle: dropped.length > 0 ? `obs:read:seg-t${turn}-0@v1` : null,
        key: `segment:turn${turn}`, infoGain: 'handle', reason: 'segment-drop-handleized',
      });
      // v0.4.3（P0-7①）：段边界 = 显式缓存重置点，重置纪元 +1（request 记录携带 resetSeq/resetCause）；
      // wire 全文基线同步作废（dropAppendHead 是唯一合法的历史收缩通道，不走断言）。
      if (dropped.length > 0) {
        const invalidated = this.#obs.invalidateDelivered('segment-drop');
        // v0.6.3（R45）：段边界丢弃的块已离开上下文，内容级去重账同步作废。
        this.#deliveredContentSeen.clear();
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'delivered-invalidated', cause: 'segment-drop', spans: invalidated });
      }
      this.#resetSeq += 1;
      this.#resetCause = 'segment-drop';
      this.#lastRequest = null;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'segment-drop', detail: `dropped ${dropped.length} blocks (${before} chars) at turn ${turn} boundary; originals handleized (obs:read:seg-t${turn}-*)` });
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'segment-drop', turn, droppedBlocks: dropped.length, chars: before });
      // 0.6.0（§0 A1）：段边界是显式缓存重置点，必须模型可见（与压缩同一条纪律：
      // 「记账 + 显式」，不能只在台账里重置）。0.5.x 只在压缩路径注入了这一行。
      // 只在**真的丢了块**时注入：dropAppendHead(0) 是"无可丢"的退化形态，此时再追加一行
      // 只会把 appendChars 推得更高（每回合 +1 行，永远压不下去）。
      if (dropped.length > 0) {
        this.#renderer.appendHistory({ role: 'user', content: contextRebasedLine('段边界（追加区超限，旧段整块移出）') });
        // 0.5.4-P8 批次二（H2-⑥c + H2-⑨）：段边界同样是压缩边界（合法改写点之后）——
        // durable 重放内容状态块与最近笔记块（空条目不产生块）。
        this.#appendDurableReplayBlocks();
        // P8-r2（S3-7）：段边界**接降冷**（与 P7b 的承诺一致：dropAppendHead 与压缩同属
        // 合法改写点）。此前段边界只重置基线、不推进 #compactionSeq、不跑 lifecycle——
        // 长期靠段边界收缩的会话里，观测结果块永远不降冷（冷行只在 maxInputTokens 触顶时出现）。
        // #applyResultLifecycleCold 内部推进 #compactionSeq（仅开关开时执行；默认关 = 零路径）。
        // P8-r3（结构件 A）：段边界同样是压缩边界 → #compactionCount 无条件推进（不受开关影响）。
        this.#compactionCount += 1;
        // 0.5.4 调整批次（L1 auto）：首次压缩边界后启用 notes 段——段边界已 dropAppendHead
        // 重置基线，这里补一次 rebase 只带 protocol（前缀组件更新，不产生额外换基语义）。
        const noteProtocol = this.#noteSectionAutoProtocol();
        if (noteProtocol !== undefined) {
          this.#renderer.rebase({ reason: 'L1 笔记 auto：首次压缩边界后启用 notes 段', protocol: noteProtocol });
          markPlannedRebase(this.#sessionId);
        }
        this.#ledgerWrite('plugin:tf-agent/cache', {
          cause: 'compaction', boundary: 'segment-drop', turn,
          droppedBlocks: dropped.length, compactionCount: this.#compactionCount,
        });
        this.#applyResultLifecycleCold();
      }
      this.#segmentKeepFrom = 0;
    }
    debugTrace('turn.start', { turn });
    try {
      try {
        this.#ports.events?.turnStart(turn);
        const reason = await this.#turnLoop(turn);
        this.#dumpEval(turn, reason);
        return reason;
      } catch (error) {
        const failure: TurnEndReason = {
          kind: 'error',
          error: { message: error instanceof Error ? error.message : String(error), code: 'DRIVER_ERROR' },
        };
        this.#dumpEval(turn, failure);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'driver-error', detail: failure.error.message });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'driver-error', detail: failure.error.message, turn });
        try {
          this.#ports.events?.turnEnd(turn, failure);
        } catch (eventError) {
          this.#warn('turn/end 事件写入失败', eventError);
        }
        throw error;
      }
    } finally {
      // K4：回合收束前等待在途命令清理完成（0 后置写），再释放回合 signal。
      // S3-7：此处无步号上下文（回合已收束），维持 0（批次台账 phase='drain' 可区分）。
      await this.#drain(0);
      // v0.3.2：回合已结束但最后一步的易变尾还没轮到"下一请求"转正——在此收编，
      // 保证下个回合（或 resume 后的同会话）仍能看到最后一步的观测事实。
      // 0.5.3r3/r3b：转正只搬 durable 块，非 durable（error/nudge/closeout）仍留在易变尾里。
      // 不清的话，下一回合首个请求会把上一回合的错误块原样重发（且不计注入量），
      // durable 块则会被"历史一份 + 尾一份"重复注入。
      // 清尾必须**无条件**执行：commit 被跳过（turn 不匹配）或抛错时同样要清，
      // 否则残留尾会跨回合复活（r3 的 `if (deliveredTail === null)` 条件过窄）。
      try {
        if (this.#deliveredTail !== null && this.#deliveredTail.turn === turn) {
          this.#commitDeliveredTail();
        }
      } finally {
        this.#deliveredTail = null;
        // 结构兼容：只实现 setTail 的装配/测试桩也要能清（clearTail === setTail([])）。
        const renderer = this.#renderer as ContextRenderer & { clearTail?: () => void };
        if (typeof renderer.clearTail === 'function') renderer.clearTail();
        else renderer.setTail([]);
      }
      this.#functionHistory.clear();
      this.#functionStep=undefined;
      if (this.#turnController === controller) this.#turnController = null;
      // 取消回合的残留：pending 命令不得跨回合被派发（旧实现只在 #dispatchReady 里
      // 因 #aborted 跳过，一旦下回合复位取消标志，这些命令会突然执行）。
      if (this.#aborted) this.#settleAbortedTurn(turn);
      if (this.#pendingSelection) {
        const pending = this.#pendingSelection;
        this.#pendingSelection = undefined;
        this.applySelection(pending);
      }
    }
  }

  /** 取消回合收尾：终结所有未落定命令并记录台账（不静默）。 */
  #settleAbortedTurn(turn: number): void {
    for (const rec of this.#commands.values()) {
      if (rec.status !== 'pending' && rec.status !== 'dispatched') continue;
      rec.status = 'failed';
      rec.detail = 'cancelled';
      rec.cancelled = true;
      // 0.6.1 审计 P2：取消不是"本任务失败"，不得在下一任务的 #collectIssues 里复活
      //（跨任务注入 aborted 错误块会白烧一轮请求）。登记为已上报，仅台账保留事实。
      this.#reportedIssues.add(rec.cmd.id);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: 'cancelled' });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: 'cancelled' });
    }
    this.#queue.cancel();
    this.#settleDeferredPeeks('cancelled');
    this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'turn-cancelled', turn });
  }

  /**
   * 终结延迟 peek 队列（回合边界/取消）。
   *
   * 0.6.1 审计 P1：旧实现直接 `#deferredPeeks = []`，对应 CommandRecord 仍是
   * `dispatched`；而 unfinished 扫描读的是全局 `#commands`，于是该会话之后每个
   * `tf-final` 都被判"仍有命令未完成"，重入耗尽后 blocked。这里按失败落定并登记
   * 已上报，保证事实不丢、也不会跨任务再注入一遍错误。
   */
  #settleDeferredPeeks(reason: string): void {
    const deferred = this.#deferredPeeks;
    this.#deferredPeeks = [];
    for (const { rec } of deferred) {
      if (rec.status !== 'dispatched') continue;
      rec.status = 'failed';
      rec.detail = reason;
      this.#reportedIssues.add(rec.cmd.id);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: reason });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: reason });
    }
  }

  // ------------------------------------------------------------------ 回合主循环

  #resetTurnState(): void {
    this.#lastFailedCommandSig = null;
    this.#repeatFailureNudges = 0;
    this.#invokeEchoNudges = 0;
    this.#fakeWriteNudges = 0;
    this.#protocolEchoNudges = 0;
    this.#intentOnlyNudges = 0;
    this.#cmdOrder = 0;
    this.#pendingReplays = [];
    this.#truncationRetries = 0;
    this.#truncation = null;
    this.#reasoningHit = false;
    this.#reasoningProbeTail = '';
    this.#askPending = null;
    this.#prefixResendsTurn = 0;
    this.#prefixAutoContinues = 0;
    this.#fallbackFinalDelivered = false;
    this.#turnCommandIds.clear();
    this.#stallReentries = 0;
    this.#progressOkMark = 0;
  }

  async #turnLoop(turn: number): Promise<TurnEndReason> {
    this.#resetTurnState();
    this.#functionHistory.clear();
    if (this.#functionFallback) {
      this.#functionFallback = false;
      this.#syncFunctionProtocol(false);
    }
    this.#functionClock=new TurnClock(performance.now());
    let step = 0;
    const recovery = new StreamRecovery();
    let lastTransport: ToolTransport | undefined;
    const progress = new ProgressAdvice(this.#cfg.mode === 'a');
    let reason: TurnEndReason = { kind: 'blocked', detail: 'turn interrupted' };

    while (true) {
      // v0.4.2：digest 的落史时机在流结束时（见 consumeStream 之后的 #commitStepDigest），
      // 易变尾的转正在 render 之后（转正块落位 = 上一请求尾部的同一位置）——两件事各就
      // 各位，下一请求的公共前缀即可覆盖上一请求的全部 prompt（无 transient 尾时缓存读零损失；
      // 有 transient（error/nudge）时该块在下一请求被丢弃，前缀在该 index 断裂——损失
      // bounded 一块，0.5.0 起按 transient-drop 计量）。
      // ---- 0.5.0（§4.5.2）：maxInputTokens 触顶压缩——在装配前判定，触顶即压缩旧段
      //（计划性换基：摘要落追加区 + 原文句柄化 + 基线重置 + 记账）。
      if (!this.#cfg.governance.enabled) await this.#maybeCompactForInputBudget(turn, step);
      // ---- steer 注入（修复限制 2）：运行中到达的 steer 在下一请求（内建的"下一步"）生效
      // ——进追加区（只追加，前缀单调不破）；流内不打断：当前流早已跑完才会走到这里。
      if (this.#pendingSteers.length > 0) {
        const steers = this.#pendingSteers.splice(0);
        this.#askPending = null;
        for (const s of steers) {
          const content = `[tf-stream:steer]\n${s.text}\n（用户在回合进行中插入的指令；与本回合后续工作冲突时，以本指令为准）`;
          this.#activeSteerBlocks.add(content);
          const steerMedia = extractUserMessageContent((s.message as { content?: unknown } | undefined)?.content).media;
          this.#renderer.appendHistory({ role: 'user', content, ...(steerMedia.length > 0 ? { media: steerMedia } : {}) });
        }
      }
      const level = this.budgetLevel();
      step += 1;
      try {
        this.#ports.events?.stepStart(turn, step);
      } catch (error) {
        this.#warn('step/start 事件写入失败', error);
      }

      // ---- v0.4.0 工具面（P1）：每请求解析一次（首请求冻结；失败沿用旧面 degraded=stale）。
      // 无宿主面（toolSurface=off 或 L2）→ undefined，注入一行降级说明（级别转换时）。 ----
      const surface = await this.#surface.resolve({
        agent: this.#agentRef,
        signal: this.#commandSignal(),
        modelSelection: { provider: this.#cfg.provider, model: this.#cfg.model, ...(this.#cfg.reasoningEffort === undefined ? {} : { reasoningEffort: this.#cfg.reasoningEffort }) },
      });
      this.#currentSurface = surface;
      // 降级判定：有宿主服务面且解析失败/缺席才是降级；headless 无服务面 = 稳态
      // protocol-only（0.3.x 行为），不注行不记账（避免对离线路径制造永久噪声）
      const degradedLevel: 'stale' | 'core' | 'protocol-only' | 'reserved' | 'ok' =
        surface?.degraded
        ?? (surface === undefined && this.#surface.hasService ? 'protocol-only' : 'ok');
      if (degradedLevel !== 'ok' && degradedLevel !== this.#lastSurfaceDegraded) {
        // 降级注入走追加区（前缀单调不破；同级别不重复——只加一次级别转换行）
        this.#renderer.appendHistory({ role: 'user', content: degradedLine(degradedLevel) });
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'degrade', level: degradedLevel, frozenAt: surface?.frozenAt ?? 0 });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: `surface-${degradedLevel}`, detail: `frozenAt=${surface?.frozenAt ?? 0}` });
      } else if (degradedLevel === 'ok' && this.#lastSurfaceDegraded !== 'ok') {
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'recover', frozenAt: surface?.frozenAt ?? 0 });
      }
      if (surface !== undefined && this.#lastSurfaceDegraded === 'ok' && surface.frozenAt === 1) {
        // 首冻结审计（§8.4：surface:freeze 落 obs 台账，不落 session——E6 红线不变）
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'freeze', profile: surface.profile, tools: surface.names.length, nativeDeclared: surface.schemas.length, frozenAt: surface.frozenAt });
      }
      this.#lastSurfaceDegraded = degradedLevel;

      // ---- REQUEST：装配 + O6 preflight（render() 内置断言，违反即抛 → fail-closed）----
      // 0.6.2：任务首请求注入工具/通道提示——进**追加区历史**（不是易变尾），
      // 这样下一请求的稳定前缀逐字节包含它（fix-limits S1 的单调断言）。
      if (step === 1) {
        const firstHint = this.#toolsHint();
        if (firstHint !== null) this.#renderer.appendHistory({ role: 'user', content: firstHint });
      }
      if (this.#cfg.governance.enabled) await this.#maybeCompactForInputBudget(turn, step - 1);
      if (step === 1) this.#appendFocusedHistory(turn);
      let messages: RenderMessage[];
      try {
        messages = this.#renderer.render();
      } catch (error) {
        // v0.4.3（P0-6③④⑤）：内置 preflight 抛出的 stable-drift 与 wire 断言同一条处置
        // 路径（0 重发 → 最小对账 → 中止说明 → blocked）——异常上抛开发者日志，但不再是
        // 用户可见终态（旧实现直接炸出 runTurn，用户侧只剩半截输出）。
        if (!(error instanceof PrefixBrokenError)) throw error;
        const detail = this.#prefixFailClosed(error, turn, step, 'render() 内置 preflight');
        // 0.6.0：先尝试同轮自动续跑；成功则关闭本步、直接进入下一请求，不再等用户消息。
        if (this.#tryPrefixAutoContinue(turn, step, detail)) {
          try {
            this.#ports.events?.stepEnd(turn, step);
          } catch (stepError) {
            this.#warn('step/end 事件写入失败', stepError);
          }
          continue;
        }
        // v0.4.0：中止说明必须先于 step/end（assistant/message 需落在打开的 turn+step 内）
        this.#deliverFallbackFinal(turn, step, detail);
        try {
          this.#ports.events?.stepEnd(turn, step);
        } catch (stepError) {
          this.#warn('step/end 事件写入失败', stepError);
        }
        reason = { kind: 'blocked', detail: `前缀校验失败（fail-closed，拒绝发送）：${detail}` };
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'turn-blocked', detail: reason.detail });
        break;
      }
      // ---- 0.6.0（RA-1/RA-4/RA-5）：AssemblyPlan 投影（assemblyPolicy='plan'）----
      // plan 模式 = 请求内容由纯函数投影生成（可 dry-run 对账）；超预算在此 fail-closed，
      // 投影异常 → 回退 host 并记账（回退后本会话固定 host，不来回抖动）。
      let planTailLen = 0;
      let planApplied = false;
      if (this.#cfg.assemblyPolicy === 'plan') {
        const projection = this.#projectAssembly(turn, step);
        if (projection.kind === 'budget') {
          this.#deliverFallbackFinal(turn, step, projection.detail);
          try {
            this.#ports.events?.stepEnd(turn, step);
          } catch (error) {
            this.#warn('step/end 事件写入失败', error);
          }
          reason = { kind: 'blocked', detail: projection.detail };
          this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'turn-blocked', detail: projection.detail });
          break;
        }
        if (projection.kind === 'plan') {
          messages = projection.messages;
          planTailLen = projection.tailLen;
          planApplied = true;
        }
      }
      // v0.4.3（P0-6①②）：wire 边界承诺前缀断言——比较对象是**上一请求收尾后的稳定段**
      // （#lastRequest.promised：转正之后的 stableMessages() 逐字节快照）。render() 内置
      // preflight 只守装配时的 stable；本断言补上两个盲区：转正块与已发文本逐字节一致、
      // 追加区不被代码改写。v0.4.3.1：基线从"上一请求前 N 条（horizon）"改为 promised——
      // 与易变尾块序完全解耦（混合尾 error 前置不再误报 append-drift，核查 §2）。
      // 0.6.1：三类违约（stable-drift / append-drift / shrink）默认全部**接受为缓存重置
      // 点**——同一份 next 照常发送，0 额外请求 0 注入，对话不中断；仅 prefixPolicy='fail'
      // 显式回退面走 fail-closed（P0-6③④ 的原收场面，自动续跑仍覆盖该路径与 preflight）。
      if (this.#cfg.faultPrefixDrift !== undefined) this.#faultDriftBaseline(turn);
      // 探针 kind='shrink'：把"下一请求"截掉 1 条尾块再断言——模拟"历史被销毁但未走
      // dropAppendHead 通道"。**离线探针专用**（生产不设置 faultPrefixDrift）：0.6.1 默认
      // 策略下截断副本会被"接受"并发出——探针只用于复演分类，不用于生产行为验证。
      const wireNext = this.#cfg.faultPrefixDrift?.kind === 'shrink'
        ? messages.slice(0, Math.max(1, Math.min(this.#lastRequest?.stableLen ?? messages.length - 1, messages.length - 1)))
        : messages;
      const wireEstimate = estimatePromptTokens(wireNext, planApplied && this.#cfg.nativeTools
        ? JSON.stringify(this.#lastPlan?.tools ?? []).length : this.#toolChars());
      if (this.#overflowRetryEstimate !== null && wireEstimate >= this.#overflowRetryEstimate) {
        const detail = `上下文溢出后没有找到可发送的更小请求（上次估算 ${this.#overflowRetryEstimate}，当前 ${wireEstimate} tokens）`;
        this.#deliverFallbackFinal(turn, step, detail);
        try {
          this.#ports.events?.stepEnd(turn, step);
        } catch (error) {
          this.#warn('step/end 事件写入失败', error);
        }
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'context-overflow-no-shrink', detail });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'context-overflow-no-shrink', turn, step, detail });
        this.#clearOverflowPending();
        reason = { kind: 'error', error: { code: 'CONTEXT_OVERFLOW', message: detail } };
        break;
      }
      const wire = this.#assertWirePrefix(wireNext, turn, step);
      if (wire.verdict === 'fail') {
        // 0.6.0（RA-5）：plan 模式的前缀失败先回退 host（装配形态本身有问题，换基只会
        // 掩盖根因）——回退后重新渲染并重发，不消耗续跑预算。
        if (this.#cfg.assemblyPolicy === 'plan') {
          this.#assemblyFallback(`前缀断言失败：${capText(wire.detail, 120)}`);
          this.#lastRequest = null;
          try {
            this.#ports.events?.stepEnd(turn, step);
          } catch (error) {
            this.#warn('step/end 事件写入失败', error);
          }
          continue;
        }
        // 0.6.0：同轮自动续跑优先——失败已记账/对账，这里只重置基线与注入恢复事实。
        if (this.#tryPrefixAutoContinue(turn, step, wire.detail)) {
          try {
            this.#ports.events?.stepEnd(turn, step);
          } catch (error) {
            this.#warn('step/end 事件写入失败', error);
          }
          continue;
        }
        this.#deliverFallbackFinal(turn, step, wire.detail);
        try {
          this.#ports.events?.stepEnd(turn, step);
        } catch (error) {
          this.#warn('step/end 事件写入失败', error);
        }
        reason = { kind: 'blocked', detail: `前缀校验失败（fail-closed，拒绝发送）：${wire.detail}` };
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'turn-blocked', detail: reason.detail });
        break;
      }
      // 分类锚点必须在转正前取（转正会增长 stableMessages）；承诺前缀 = 转正后的稳定段
      // ——下一请求的前 promised.length 条必须与它逐字节一致（transient 尾块不在承诺里）。
      const stableLen = this.#renderer.stableMessages().length;
      // v0.4.2：**刚随本请求发出的**易变尾在此转正——落位 = 它在本请求 prompt 里的同一
      // 位置（尾部），下一请求的公共前缀因此覆盖本请求的全部 prompt（无 transient 尾时
      // 缓存读零损失；有 transient 时前缀在该 index 断裂，损失 bounded 一块）。
      // 本步的 digest 在流结束时就地落史（见 consumeStream 之后），时序：转正 → digest。
      this.#commitDeliveredTail();
      this.#lastWireEstimate = wireEstimate;
      const resolvedContextWindow = this.#contextWindowTokens();
      try {
        this.#ports.events?.requestContext?.({
          provider: this.#cfg.provider,
          model: this.#cfg.model,
          ...(resolvedContextWindow > 0 ? { contextWindow: resolvedContextWindow } : {}),
        });
      } catch (error) {
        this.#warn('request/context 事件写入失败', error);
      }
      // 0.6.0（RA-1）：plan 模式的承诺前缀 = 实际发送的投影内容（去掉易变尾）；
      // host 模式保持 0.5.x 的"转正后稳定段"，行为逐字节不变。
      this.#lastRequest = planApplied
        ? (() => {
            const promised = messages.slice(0, Math.max(0, messages.length - planTailLen));
            return { promised, stableLen: promised.length };
          })()
        : { promised: this.#renderer.stableMessages(), stableLen };
      const stableHash = this.#renderer.stableHash();
      this.#stableHashes.push(stableHash);
      // 会话级诊断面：只留最近 256 个（长会话不无界增长；完整事实在 request 台账里）。
      if (this.#stableHashes.length > 256) this.#stableHashes.splice(0, this.#stableHashes.length - 256);
      const fullHash = renderHash(messages);
      // v0.4.3（P0-7①）：request 记录携带尺子——prefixTokensEst（本地估算，交叉校验用）、
      // resetSeq/resetCause（重置纪元）、feedbackBytes（反馈字节分类快照，取后清零）。
      // providerInput/cacheRead/cacheWrite/output 在流末由 usage chunk 回填（记录先建、数字后补）。
      const route = this.#toolRoute();
      if (step === 1 || route.transport !== lastTransport) {
        lastTransport = route.transport;
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'tool-transport', turn, step,
          mode: this.#cfg.mode ?? null, channel: this.#channel, tier: this.#cfg.tier, ...route });
      }
      const requestRecord: RequestRecord = {
        ...route,
        seq: ++DRIVER_SEQ, kind: 'request', turn, step,
        provider: this.#cfg.provider, model: this.#cfg.model,
        level, stableHash, renderHash: fullHash,
        injectionBlocks: 0,
        // 与压缩触发的估算同口径（含 tools schema）：feedback 校准系数两边必须同基。
        prefixTokensEst: wireEstimate,
        resetSeq: this.#resetSeq,
        ...(this.#resetCause === undefined ? {} : { resetCause: this.#resetCause }),
        feedbackBytes: { ...this.#feedbackBytes },
      };
      this.#feedbackBytes = { full: 0, dedup: 0, handle: 0 };
      this.#record(requestRecord);

      // ---- STREAMING：逐 delta 消费；命令闭合即派发，不结束流 ----
      const streamOutcome = await this.#consumeStream(turn, step, messages);
      // v0.4.3（P0-7①）：本请求的实际计量回填（usage chunk 在流末才到；同一对象引用，外部
      // 复算口径 = Σ request 记录的 providerInputTokens，权威值非估算——E9）。
      if (streamOutcome.usage !== null) {
        const u = streamOutcome.usage;
        requestRecord.providerInputTokens = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
        requestRecord.cacheRead = u.cacheReadTokens;
        requestRecord.cacheWrite = u.cacheWriteTokens;
        requestRecord.output = u.outputTokens;
        // 0.6.0 审查 P2：累计必须在 usage 回填时加（#record 时该字段还没到，早加只会加 0）。
        this.#cacheProviderInputSum += requestRecord.providerInputTokens;
      }
      // 0.6.0：吸收模型侧反馈（usage 实测占用率 + 溢出信号）——feedback 模式的水位来源。
      this.#overflowRetryEstimate = isContextOverflowFinish(streamOutcome.finish) ? wireEstimate : null;
      this.#observeCompactionFeedback(streamOutcome, requestRecord.prefixTokensEst, turn);
      // 0.5.0（D7）：观测预算——只告警不改行为（严格口径，cacheRead 不按 1:1 计入）。
      this.#observeBudgetOnce(turn);

      // ---- 等 drain（F8 普通异步等待）----
      await this.#drain(step);
      await this.#resolveDeferredPeeks();
      // v0.4.2：本步的正文 + 命令摘要**就地落史**（流结束即落，不等下一轮循环顶部）。
      // 时序红线：易变尾的转正发生在 render 之后（转正块落位 = 上一请求尾部的同一位置），
      // digest 必须在转正之后追加——下一请求的公共前缀才能覆盖上一请求的全部 prompt
      //（无 transient 尾时缓存读零损失；digest 在转正前落史会把转正块整体挤到错位，
      // 每条注入被双倍支付）。
      if (this.#functionStep) this.#lastStepDigest = null;
      else this.#commitStepDigest();
      // A genuine tool call ends a sequence of format errors even if the
      // shell exits nonzero or a peek returns no new data. Those are tool results.
      const stepProgressed = this.#stepCommandIds.some(id => {
        if (this.#stepRejected.has(id)) return false;
        const rec = this.#commands.get(id);
        return rec?.status === 'ok' || rec?.status === 'failed';
      }) || this.#stepNatives.length > 0;
      if (stepProgressed) {
        this.#invokeEchoNudges = 0;
        this.#fakeWriteNudges = 0;
        this.#protocolEchoNudges = 0;
      }

      // Let the model see observations. Prose and explicit end markers can both finish a turn.
      const issues = this.#collectIssues();
      const injections = this.#buildInjections(issues);
      const changed = this.#stepWrites.some(rec => rec.status === 'ok');
      const advice = progress.observe({
        timing: this.#stepTiming, profile: this.#stepProfile, reasoning: streamOutcome.reasoningChars,
        repetitive: streamOutcome.repetitive, changed,
        writes: this.#stepWrites.filter(rec => rec.status === 'ok' && rec.cmd.name === 'tf-write')
          .map(({cmd}) => [cmd.attrs.path ?? '', cmd.id] as const),
      });
      if (advice) {
        this.#ledgerWrite('plugin:tf-agent/note', { note:advice.note, turn, step });
        if (!this.#functionStep) injections.blocks.push({ role:'user', content:'[tf-stream:reasoning] ' + advice.text });
      }
      if (this.#functionStep) this.#commitFunctionStep(this.#functionStep, turn, step, advice?.text);
      // v0.3.2 截断修复：输出在命令中途被截断（max-tokens / 流异常终止 / DSML 块未闭合）时，
      // 0.3.1 只记一条 truncated 台账、不产生任何重入事由——模型以为任务结束，用户看到
      // 半截输出。这里强制一次续写注入（带上已生成内容尾部，便于从断点续写）；
      // 回合级上限 MAX_TRUNCATION_RETRIES，超限如实 blocked，不无限烧请求。
      const truncated = this.#truncation !== null;
      const retryTruncation = truncated && this.#truncationRetries < MAX_TRUNCATION_RETRIES;
      if (this.#truncation !== null && retryTruncation) {
        this.#truncationRetries += 1;
        const pending = this.#truncation;
        injections.blocks.push({ role: 'user', content: pending.reason === 'reasoning-limit'
          ? '[tf-stream:truncated] 上一请求只包含推理，输出已中断。可沿用已有信息继续。'
          : truncationNudge(pending) });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'output-truncated', detail: `${this.#truncation.reason}（第 ${this.#truncationRetries} 次续写）` });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'output-truncated', reason: this.#truncation.reason, retry: this.#truncationRetries, turn });
      }
      // 语法错误可以单独触发纠正请求。
      const protocolRepair = this.#strayCloseNudge !== null || this.#protocolNudges.length > 0
        || this.#reasoningNudge !== null;
      if (this.#strayCloseNudge !== null) {
        // 跨任务保留的 pending 文案可能已在队列里（上一装配被丢弃）——避免重复注入。
        if (!this.#protocolNudges.includes(this.#strayCloseNudge)) {
          this.#protocolNudges.push(this.#strayCloseNudge);
        }
        // S3-D（R3）：置 null 延迟到确认发送（与 notes/native 同纪律）——收束 break 时
        // 纠错块留到下一发送装配，不再被不发请求的装配吞掉。
        injections.stage(() => { this.#strayCloseNudge = null; });
      }
      // 0.7.0：协议纠错队列（bad-attribute / 孤立闭合）。只在实际投递时清空；
      if (this.#protocolNudges.length > 0) {
        const pending = this.#protocolNudges.slice();
        for (const text of pending) injections.blocks.push({ role: 'user', content: text });
        // S3-D：队列清空必须延迟到 commit——装配被丢弃（收束 break）时纠错文案要留到下一次。
        injections.stage(() => {
          for (const text of pending) {
            const index = this.#protocolNudges.indexOf(text);
            if (index >= 0) this.#protocolNudges.splice(index, 1);
          }
        });
        this.#attrSyntaxGuided = true;
        this.#strayCloseGuided = true;
      }
      // 0.6.1（110 题归因 P0）：PowerShell 方言错误的定向纠正（一次性，仅实际命中后挂）。
      if (this.#shellDialectNudge !== null) {
        injections.blocks.push({ role: 'user', content: this.#shellDialectNudge });
        injections.stage(() => { this.#shellDialectNudge = null; });
      }
      // 思考通道协议纠正。
      if (this.#reasoningNudge !== null) {
        injections.blocks.push({ role: 'user', content: this.#reasoningNudge });
        // S3-D（R3）：同上——置 null 随确认发送延迟。
        injections.stage(() => { this.#reasoningNudge = null; });
      }
      // 饥饿防线（07 号结果 §3.6 上报的断链，08 号评测前按其建议修复）：
      // 仅升格尚未送达的观测。
      // v0.4.0（自 0.3.3 回流）：**先只算块、不挂块**——升格是"补充上下文"，不是重入事由。
      // 此前它无条件挂进 injections.blocks，只要本步有一条升格就必然 needsReentry=true：
      // 模型已经给出合法 tf-final，却被一块"补充观测"顶掉 completed，回合继续烧请求直到撞墙。
      const promoted = this.#obs.noteStep(injections.highInjected);
      // 0.5.3r1：升格块此前直接拿骨架全文（实测 200 行 error 的骨架 41081 字符 > 原文），
      // 是 P1-1 之外最后一个整块泄漏口。这里与普通观测走同一个注入上限。
      const promotedText = promoted === null
        ? ''
        : capFeedbackText((promoted.payload as { rendered?: string }).rendered ?? '', this.#cfg.toolResultChars).text;
      const promotedBlock: { role: 'user'; content: string } | null = promoted !== null
        && !this.#reportedObservations.has(promoted.seq)
        // 延迟写入已有回执，不单独升格。
        && !this.#promotedDelayedSuccess(promoted)
        ? {
          role: 'user',
          content: `[tf-stream:observation handle=${promoted.handle ?? ''} key=starvation-promoted]\n${promotedText}\n（细节用 tf-peek handle="${promoted.handle}" from_line=.. to_line=.. 取回）`,
        }
        : null;
      // 未装配为反馈块时回退内核计数。
      if (promoted !== null && promotedBlock === null) this.#obs.discardInjection();
      const promotedSeq = promotedBlock === null ? null : promoted?.seq ?? null;

      const interrupted = !streamOutcome.dsmlRunaway &&
        (streamOutcome.finish.kind === 'error' || streamOutcome.finish.kind === 'aborted');
      const finalSeen = this.#stepFinal !== undefined;
      const pendingSteerCount = this.#pendingSteers.length;
      const normalizedProse = normalizeProse(this.#live.prose);
      const digestEcho = isPluginDigestProse(normalizedProse);
      const rawProse = digestEcho ? '' : normalizedProse;
      // v0.6.3：前缀集合单点定义（PROTOCOL_ECHO_PREFIXES）——第十三轮两种回显形态之外，
      // 新增 digest 新块头「（内部动作记录」与空正文步前导「（已执行上一步命令」。
      let protocolEcho = rawProse !== '' && startsWithProtocolEcho(rawProse);
      // 同一响应中的命令和正文可以并存。
      const stepCommandCount = this.#stepCommandIds.length + this.#stepNatives.length;
      // v0.7.5：纯思考或输出被截断 → 下一步还要继续这一轮思考/续写；先暂缓压缩，
      // 等模型产出命令或正常结束本轮后再压（避免把正在进行的推理链上下文丢掉）。
      this.#deferCompactionForReasoning = streamOutcome.finish.kind !== 'error'
        && streamOutcome.finish.kind !== 'aborted'
        && (retryTruncation
          || (streamOutcome.reasoningChars > 0 && stepCommandCount === 0 && rawProse === ''));
      // 零命令步骤把插件自己的回执/正文回史模板抄成 assistant 文本：不是正文也不是动作，
      // 必须按回显续跑（否则 fake-write 预算耗尽后会静默结束）。
      if (digestEcho && stepCommandCount === 0) protocolEcho = true;
      const drift = this.#invalidInvoke || streamOutcome.dsmlRunaway || hasUnparsedInvoke(normalizedProse);
      const correction = !interrupted && !this.#askPending && !finalSeen && drift;
      const driftExhausted = correction && this.#invokeEchoNudges >= MAX_INVOKE_CORRECTIONS;
      if (correction) {
        const fault = driftExhausted ? 'invoke-format-exhausted' : 'invoke-prose-continue';
        const detail = capText(normalizedProse, 120);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault, detail });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault, turn, step, detail });
        if (!driftExhausted) {
          this.#invokeEchoNudges++;
          injections.blocks.push({ role: 'user', content: this.#usingFunctions()
            ? 'A call could not be decoded. Use the named functions with their declared JSON arguments. Only retry actions without results.'
            : streamOutcome.dsmlRunaway ? DSML_RUNAWAY_NUDGE
            : '[tf-stream:protocol-error] 有调用未能解析。请用 tf-* 标签重发未执行部分，已执行的操作以工具结果为准。'
              + '例如 <tf-bash cmd="pwd"/> 或 <tf-write path="demo.py">print(42)</tf-write>。' });
        }
      }
      const fakeWriteProse = /^（已执行上一步(?:命令)?[，,；;][^\n]{0,180}(?:写|字节|末字节|已保存|已创建|文件)/.test(normalizedProse)
        && !changed
        && this.#fakeWriteNudges < 4
        && this.#askPending === null
        && streamOutcome.finish.kind !== 'error'
        && streamOutcome.finish.kind !== 'aborted'
        && !finalSeen;
      if (fakeWriteProse) {
        this.#fakeWriteNudges += 1;
        injections.blocks.push({
          role: 'user' as const,
          content: '[tf-stream:protocol-error] 本步没有对应的写入记录。请以工具返回的实际回执为准。',
        });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'fake-write-receipt', detail: capText(normalizedProse, 120) });
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'fake-write-receipt', preview: capText(normalizedProse, 200), turn,
        });
      }
      // 同一段回显不同时触发两种纠错：带伪造写回执的走 fake-write-receipt。
      if (fakeWriteProse) protocolEcho = false;
      const intentOnlyProse = rawProse !== '' && stepCommandCount === 0 && !finalSeen
        && !protocolEcho && !fakeWriteProse && !correction && !interrupted
        && this.#askPending === null && this.#intentOnlyNudges < 1
        && isActionIntentProse(rawProse);
      if (intentOnlyProse) {
        this.#intentOnlyNudges += 1;
        injections.blocks.push({
          role: 'user' as const,
          content: this.#usingFunctions()
            ? 'The action you described did not run. Use a provided function if needed, or answer directly.'
            : '[tf-stream:continue] 动作说明不会执行。需要操作时可用 tf-* 命令，也可直接回答。',
        });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'intent-only-continue', detail: capText(rawProse, 120) });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'intent-only-continue', preview: capText(rawProse, 200), turn, step });
      }
      const protocolEchoExhausted = protocolEcho && !correction && !finalSeen
        && this.#protocolEchoNudges >= MAX_PROTOCOL_ECHO_NUDGES
        && this.#askPending === null
        && streamOutcome.finish.kind !== 'error'
        && streamOutcome.finish.kind !== 'aborted';
      const protocolEchoReentry = protocolEcho && !correction && !finalSeen
        && !protocolEchoExhausted
        && this.#askPending === null
        && streamOutcome.finish.kind !== 'error'
        && streamOutcome.finish.kind !== 'aborted';
      if (protocolEchoReentry) {
        this.#protocolEchoNudges += 1;
        injections.blocks.push({
          role: 'user' as const,
          content: this.#usingFunctions()
            ? 'A copied tool record does not run an action. Use a provided function if needed, or answer directly.'
            : '[tf-stream:protocol-error] 这段系统记录没有执行。tf-* 命令使用尖括号标签，如 <tf-read path="main.py"/>。也可直接回答。',
        });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'protocol-echo', detail: capText(normalizedProse, 120) });
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'protocol-echo', preview: capText(normalizedProse, 200), attempt: this.#protocolEchoNudges, turn,
        });
      }
      const shellSigOf = (rec: CommandRecord): string | null => {
        if (rec.cmd.name !== 'tf-bash' && rec.cmd.name !== 'tf-code') return null;
        const cmd = String(rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['command'] ?? rec.cmd.body ?? '').trim();
        return cmd === '' ? null : cmd.replace(/\s+/g, ' ');
      };
      const failedShell = (() => {
        for (const id of this.#stepCommandIds) {
          const rec = this.#commands.get(id);
          if (rec === undefined || rec.status !== 'failed') continue;
          const sig = shellSigOf(rec);
          if (sig !== null) return sig;
        }
        return null;
      })();
      const succeededShells = new Set<string>();
      for (const id of this.#stepCommandIds) {
        if (this.#stepRejected.has(id)) continue;
        const rec = this.#commands.get(id);
        if (rec === undefined || rec.status !== 'ok') continue;
        const sig = shellSigOf(rec);
        if (sig !== null) succeededShells.add(sig);
      }
      if (this.#lastFailedCommandSig !== null && succeededShells.has(this.#lastFailedCommandSig)) {
        this.#lastFailedCommandSig = null;
      }
      const repeatedFailure = failedShell !== null && this.#lastFailedCommandSig === failedShell;
      if (failedShell !== null) this.#lastFailedCommandSig = failedShell;
      if (repeatedFailure && !finalSeen && this.#askPending === null
        && this.#repeatFailureNudges < 2
        && streamOutcome.finish.kind !== 'error' && streamOutcome.finish.kind !== 'aborted') {
        this.#repeatFailureNudges += 1;
        injections.blocks.push({
          role: 'user' as const,
          content: '[tf-stream:repeat-failure] 同一条命令已连续失败。先看错误原因，避免原样重试。',
        });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'repeat-failure-nudge', detail: capText(redactSecrets(failedShell), 160) });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'repeat-failure-nudge', attempt: this.#repeatFailureNudges, turn });
      }
      // A command-only step always gets a result round trip, including same-ID replays.
      // Pending user input takes priority over an answer generated before that input.
      // An incidental history, cache or observation block is never a reason to call the model.
      const reasoningOnly = !stepCommandCount && !rawProse && !finalSeen && !correction
        && !protocolEcho && streamOutcome.reasoningChars > 0 && !retryTruncation && !protocolRepair;
      if (!reasoningOnly) this.#reasoningOnlyNudges = 0;
      if (!truncated) this.#truncationRetries = 0;
      const hardCap = shouldStopForSteps(step, {
        maxInputTokens: this.effectiveLimits().maxInputTokens,
        maxSteps: this.effectiveLimits().maxSteps, aggressiveness: this.#cfg.compactAggressiveness,
      }).atLimit;
      const stall = this.#cfg.stallReentries;
      let end: TurnEndReason | undefined;
      if (this.#aborted) {
        end = {kind: 'aborted'};
      } else if (interrupted) {
        const { code, detail, fault, retry, rejectedTools, temporary, status, retryAfter } = recovery.interrupt(streamOutcome.finish, this.#usingFunctions());
        this.#record({seq: ++DRIVER_SEQ, kind:'fault', fault, detail});
        this.#ledgerWrite('plugin:tf-agent/fault', {fault, turn, step, code, detail, status, retryAfter});
        if (!retry) {
          end = streamOutcome.finish.kind === 'aborted' ? {kind:'aborted'}
            : {kind:'error', error:{message:finishMessage(streamOutcome.finish), code}};
        } else {
          // A rate limit, server error or broken connection says nothing about
          // function support. Retry the original request with its paired history.
          const keepNative = this.#usingFunctions() && !rejectedTools;
          if (rejectedTools) {
            this.#functionFallback = true;
            this.#syncFunctionProtocol(true);
            this.#ledgerWrite('plugin:tf-agent/note', { note: 'function-text-fallback', turn, step, code });
          }
          if (temporary && !hardCap) {
            const delay = recoveryDelay(limitOf(this.#cfg.limits, 'retryBackoffMs'), status, retryAfter);
            this.#ledgerWrite('plugin:tf-agent/note', { note:'stream-backoff', turn, step, code, status, delay });
            if (!(await this.#abortableDelay(delay))) end = { kind: 'aborted' };
          }
          if (!keepNative || stepProgressed || rawProse || pendingSteerCount) {
            injections.blocks.push({ role: 'user', content: rejectedTools
              ? '[tf-stream:recovery] 当前接口不支持原生函数，本回合可按文本协议使用工具。已执行操作以返回结果为准。'
              : '[tf-stream:recovery] 上次请求中断。可沿用已收到的工具结果继续，避免重复已执行操作。' });
          }
        }
      } else if (this.#askPending && !pendingSteerCount) {
        end = {kind:'awaiting:user', detail:this.#askPending.cmdId + ': ' + this.#askPending.question};
      } else if (finalSeen && !pendingSteerCount) {
        end = {kind:'completed'};
      } else if (driftExhausted || protocolEchoExhausted) {
        if (protocolEchoExhausted) {
          this.#record({seq: ++DRIVER_SEQ, kind: 'fault', fault: 'protocol-echo-exhausted', detail: '协议回显重复'});
          this.#ledgerWrite('plugin:tf-agent/fault', {fault: 'protocol-echo-exhausted', turn, step});
        }
        end = {kind:'blocked',detail: driftExhausted ? '工具调用格式反复无效' : '协议回显重复'};
      } else if (truncated && !retryTruncation && !stepCommandCount && !pendingSteerCount) {
        end = {kind:'blocked', detail:'输出连续中断'};
      } else if (reasoningOnly && !pendingSteerCount) {
        if (this.#reasoningOnlyNudges++ < 3) {
          injections.blocks.push({role:'user',content:'[tf-stream:continue] 上一步只有思考。可利用已有信息继续，无需重复推理。'});
          this.#record({seq:++DRIVER_SEQ,kind:'fault',fault:'reasoning-only-continue',detail:'reasoning only'});
        } else end = {kind:'blocked',detail:'连续请求只有思考'};
      } else if (!pendingSteerCount && !stepCommandCount && !retryTruncation && !protocolRepair
        && !correction && !protocolEcho && !fakeWriteProse && !intentOnlyProse) {
        end = {kind:'completed'};
      }
      if (!end && hardCap) end = {kind:'blocked',detail:'maxSteps=' + step};
      const productiveNow = stall > 0 ? this.#productiveOkCount() : 0;
      if (!end && stall > 0 && this.#stallReentries >= stall && productiveNow <= this.#progressOkMark) {
        end = {kind:'blocked',detail:'stallReentries=' + stall};
      }
      if (end) {
        reason = end;
        if (end.kind === 'completed') {
          const answer = this.#stepFinal?.trim() || rawProse;
          if (answer) {
            try { this.#ports.events?.finalAnswer?.(turn, step, answer); }
            catch (error) { this.#warn('答案写入失败', error); }
          }
        } else if (end.kind === 'blocked') {
          this.#record({seq:++DRIVER_SEQ, kind:'fault', fault:'turn-blocked', detail:end.detail});
        }
        try { this.#ports.events?.stepEnd(turn, step); }
        catch (error) { this.#warn('step/end 事件写入失败',error); }
        break;
      }
      if (promotedBlock !== null && promotedSeq !== null) {
        this.#reportedObservations.add(promotedSeq);
        injections.blocks.push(promotedBlock);
        // v0.4.3（P0-7①）：升格骨架 = handle 类反馈
        this.#noteFeedback('handle', promotedBlock.content);
      }

      // 准备下一请求。
      try {
        this.#ports.events?.stepEnd(turn, step);
      } catch (error) {
        this.#warn('step/end 事件写入失败', error);
      }

      // S3-5（R2）：走到这里 = 确认要发下一请求——提交装配期延迟的状态消费
      //（#reportedIssues / #reportedObservations / #reportedPeeks / planAnnounced /
      // 反馈字节 / span 投递 / 原生结果与 note 出队 / 纠错块置空等）。
      injections.commit();

      // ---- INJECTING：O3 句柄目录差分（追加区）+ 易变尾注入，发下一请求 ----
      const delta = this.#obs.directoryDelta(this.#deltaCursor);
      const maxSeq = [...delta.added, ...delta.changed, ...delta.stale].reduce((m, e) => Math.max(m, e.seq), this.#deltaCursor);
      this.#deltaCursor = maxSeq;
      this.#renderer.appendHandleDelta(delta);

      // S2-6/S3-9：预取窗口消费只在**实际发请求**的装配路径执行（上面所有收束 break
      // 分支都到不了这里）——不发请求的装配不再白烧一次消费窗口。
      const prefetchBlocks = this.#consumePrefetchWindow();
      // 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开的索引行（nativeTools 通道；默认关）。
      // 同预取指针纪律：只在**实际发请求**的装配路径注入（纯内容函数，无状态消费，
      // 不构成额外重入事由——否则索引块会把每次装配都变成重入，回合永不收敛）。
      const toolIndexBlocks: Array<{ role: 'user'; content: string }> = [];
      // S2-16（P8-r1）：plan 投影模式不注入索引尾块——wire 侧本来就不套索引（见 #toolIndexForWire
      // 调用处的 assemblyPolicy 判定），尾块再声称"其余工具已按需展开"就是假陈述且会虚报账本。
      if (this.#cfg.assemblyPolicy !== 'plan' && this.#cfg.toolIndexing.enabled && this.#cfg.nativeTools && this.#currentSurface !== undefined && this.#currentSurface.schemas.length > 0) {
        const plan = planToolIndex(this.#currentSurface.schemas, [...this.#toolIndexRevealed], this.#cfg.toolIndexing);
        if (plan.mode === 'index') {
          toolIndexBlocks.push({ role: 'user', content: plan.indexLine });
          this.#noteFeedback('handle', plan.indexLine);
        }
      }
      let tail: RenderMessage[] = [...injections.blocks, ...prefetchBlocks, ...toolIndexBlocks];
      // 上面所有收敛/阻断分支都已 break，不会白记账、也不会白读内容。
      const replays = this.#materializeReplays();
      if (replays.length > 0) tail = [...tail, ...replays];
      this.#injectedChars += tail.reduce((n, b) => n + b.content.length, 0);
      // v0.4.0（自 0.3.3 回流）缓存友好排序：durable 块（observation/peek/replay/tool-result/
      // plan/receipt）前置，非 durable 块（error/nudge/closeout）后置。理由在 #commitDeliveredTail：
      // 只有 durable 块会转正进历史，一旦非 durable 块夹在 durable 块**前面**，转正后的历史
      // 就在那一处与上一请求的 prompt 分叉——其后所有 durable 块（一次读注入可达上万字符）
      // 全部退化成未缓存输入。两组内部保持原有相对顺序，durable 子序列单调不破（P0-6 的
      // promised 承诺只覆盖该子序列，排序不影响其逐字节一致性）。
      // 0.5.4（P7d）：cacheAwareAssembly=true（默认）时升级为三层「稳定 → 易变」排序
      // （kernel/tail-order.ts：批次观测/合并块/回执 → 取回/结果面/计划 → 错误/交互块）；
      // 层判定是纯内容函数（块头前缀），会话内恒定——装配顺序一旦确立不在后继请求改变
      // （设计约束，不是副作用）。false = 保留上面这行 v0.4.0 二分现状（逐字节一致的回退点）。
      tail = this.#cfg.cacheAwareAssembly
        ? orderTailBlocksForCache(tail)
        : [...tail.filter(isDurableBlock), ...tail.filter((b) => !isDurableBlock(b))];
      this.#renderer.setTail(tail);
      // v0.3.2：这批尾块会随下一请求发出；发出后由 #commitDeliveredTail 转正为历史。
      this.#deliveredTail = {
        turn,
        step,
        blocks: tail.map((b) => ({ role: (b.role ?? 'user') as RenderMessage['role'], content: b.content })),
      };
      // With the stall detector off, the only progress snapshot is the turn ledger.
      if (stall > 0) {
        if (productiveNow > this.#progressOkMark) {
          this.#progressOkMark = productiveNow;
          this.#stallReentries = 0;
        } else this.#stallReentries++;
      }
    }

    // S2-6：回合收尾——仍留存的预取缓存条目记 dropped reason=ended 后清空（不跨回合滞留）。
    if (reason.kind === 'blocked' || reason.kind === 'error' || (reason.kind === 'aborted' && !this.#aborted)) {
      this.#deliverFallbackFinal(turn, step, reason.kind === 'blocked' ? (reason.detail ?? 'blocked') : reason.kind);
    }
    this.#dropPrefetchAtTurnEnd();
    this.#record({ seq: ++DRIVER_SEQ, kind: 'turn-end', reason });
    try {
      this.#ports.events?.turnEnd(turn, reason);
    } catch (error) {
      this.#warn('turn/end 事件写入失败', error);
    }
    // v0.4.2：回合台账带缓存口径（hit 比 = cacheRead / 计费输入；适配器未上报时省略——
    // 不把缺数据写成 0%）。缓存命中是 O6 前缀单调性的直接收益，必须可观测可对账。
    const billedInput = this.#usage.inputTokens + this.#usage.cacheReadTokens + this.#usage.cacheWriteTokens;
    const cacheHitRatio = billedInput > 0 ? Math.round((this.#usage.cacheReadTokens / billedInput) * 100) / 100 : undefined;
    this.#ledgerWrite('plugin:tf-agent/step', {
      turn, steps: step, requests: this.#requestCount,
      taskRequests: this.#taskRequestCount,
      taskUsage: {
        inputTokens: this.#usage.inputTokens - this.#usageBase.inputTokens,
        outputTokens: this.#usage.outputTokens - this.#usageBase.outputTokens,
        cacheReadTokens: this.#usage.cacheReadTokens - this.#usageBase.cacheReadTokens,
        cacheWriteTokens: this.#usage.cacheWriteTokens - this.#usageBase.cacheWriteTokens,
      },
      usage: { ...this.#usage },
      ...(cacheHitRatio === undefined ? {} : { cacheHitRatio }),
      reason: reason.kind,
      progress: this.#turnProgress(),
    });
    return reason;
  }

  // ------------------------------------------------------------------ 流消费

  /** 诊断探针：会话对象的事件账面（内存事件数/末尾 seq）。 */
  #sessionProbe(): unknown {
    const session = (this.#agentRef as { session?: { snapshotEvents?(offset: number): Array<{ seq?: number; type?: string }> } } | undefined)?.session;
    if (session === undefined || typeof session.snapshotEvents !== 'function') return 'no-session-probe';
    try {
      const all = session.snapshotEvents(0) ?? [];
      const last = all[all.length - 1];
      return {
        count: all.length,
        lastSeq: last?.seq,
        lastType: last?.type,
        types: all.slice(-6).map((e) => `${e.type ?? '?'}#${e.seq ?? '?'}`),
      };
    } catch (error) {
      return `probe-error: ${String(error)}`;
    }
  }

  async #consumeStream(
    turn: number,
    step: number,
    messages: readonly RenderMessage[],
  ): Promise<{
    finish: FinishReasonLike;
    /** v0.4.3（P0-7①）：本请求的 usage 累计（多条 usage chunk 相加）；适配器未上报 → null。 */
    usage: null | { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    /** 0.6.2（第二轮 R2-3）：本流 reasoning 通道字符数（reasoning-only 收束守卫用）。 */
    reasoningChars: number;
    repetitive?: boolean;
    /** v0.6.6：本流是否因未闭合 DSML invoke 提前中止（`stream-aborted` 不再重复记账）。 */
    dsmlRunaway: boolean;
  }> {
    // 新流：隐式写序的流内序号清零（跨流依赖仍由 depends_on 显式声明）
    this.#streamSeqCounter = 0;
    this.#queue.beginStream();
    this.#stepFinal = undefined;
    this.#truncation = null;
    this.#invalidInvoke = false;
    this.#streamParsedNames.clear();
    // v0.3.2：本步摘要与截断事实（续写注入 + 追加区转录用）
    this.#stepCommandIds = [];
    this.#stepWrites = [];
    this.#stepTiming = null;
    this.#stepProfile = false;
    this.#stepNatives = [];
    this.#functionStep = undefined;
    this.#stepRejected.clear();
    this.#live.begin(turn, step, this.#sessionId, this.#agentRef);
    // P8-r1（S2-4）：tf-on 分支段是否参与解析由装配开关决定——关闭时 parser 不解析/不剥离
    //（tf-code 程序体保留字面量；tf-bash 配对正文回到 0.3.2 的 unexpected-body 语义）。
    const parser = new TfStreamParser({
      branchPrewrite: this.#cfg.branchPrewrite.enabled,
      // 解析器每步新建，幂等表跨步存在。匿名调用不能误命中上步的 cmd1。
      nextAutoId: () => {
        let id: string;
        do { id = 'cmd' + ++this.#autoCommandNumber; } while (this.#commands.has(id));
        return id;
      },
    });
    const controller = new AbortController();
    this.#activeControllers.add(controller);
    let reasoningChars = 0;
    const functions = this.#usingFunctions();
    const blocks = new StreamBlocks();
    let replayState: unknown;
    let finish: FinishReasonLike | null = null;
    // v0.6.6（41-47 归因）：本流是否因未闭合 DSML invoke 提前中止（>= 阈值的未知 invoke 包装）。
    let dsmlRunaway: { chars: number } | null = null;
    const streamStart = performance.now();
    let firstContentMs: number | undefined;
    let requestedMaxTokens = 0;
    const usage = new RequestUsage();

    // 看门狗：流空闲超时 → abort（fault-timeout 路径；消费方掐断面）
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let timeoutDetail = '';
    const armWatchdog = (phase: 'first-token' | 'idle', ms: number) => {
      clearTimeout(watchdog);
      if (ms > 0) watchdog = setTimeout(() => {
        if (controller.signal.aborted) return;
        timeoutDetail = `stream ${phase} beyond ${ms}ms (watchdog)`;
        controller.abort(new Error(timeoutDetail));
      }, ms);
    };

    const feed = (delta: string) => {
      const events: ParserEvent[] = parser.feed(delta);
      for (const event of events) this.#handleParserEvent(event, turn, step);
    };

    // v0.3.1 实时帧：流开始即发 start 帧（契约见 #frameEmit）。思考过程
    // （reasoning-delta）逐帧透传——桌面端思考区 live 渲染的数据源。正文不逐帧透传：
    // 流文本是协议标记（tf-*），实时显示会把标记闪成乱码；落盘后以纯 prose 消息呈现。
    // 发射异常即熔断（本会话不再发），任务不受影响（fail-open）。
    const frameStart = (): void => this.#live.startAttempt(turn, step);
    const frameEnd = (settlement: { eventType: string; seq?: number } | undefined): void =>
      this.#live.endAttempt(settlement);

    try {
      if (this.#cfg.provider === '' || this.#cfg.model === '') {
        // 无模型路由（桌面端未选择模型且无默认）：失败注入引导，不静默烧流
        this.#live.close();
        return {
          finish: {
            kind: 'error' as const,
            message: '未解析到可用模型路由（provider/model 为空）：请先在界面选择模型后重试',
            code: 'NO_MODEL_ROUTE',
          },
          usage: null,
          reasoningChars: 0,
          dsmlRunaway: false,
        };
      }
      // ---- wire 传输面（对齐 xuxiang provider.py 的请求装配语义）----
      // 数值全部来自生效 limits 的传输组（THINKFLOW_ALIGNED_LIMITS 默认，用户随时可改）：
      //   maxTokens>0 → max_tokens；streamUsage=1 → stream_options.include_usage；
      //   thinkingMode!=='disabled' 或 thinkingBudget>0 → thinking 字段；声明了原生工具
      //   → tool_choice='auto'；maxRetries/retryBackoffMs → 建立重试。0 值一律不发字段
      //   （xuxiang：None/0 委托给 provider）。
      const effLimits = this.#limitsFor(this.#cfg.channel, this.#cfg.tier);
      const baseOutput = limitOf(effLimits, 'maxTokens');
      const wireMaxTokens = baseOutput;
      requestedMaxTokens = wireMaxTokens;
      const wireThinkingBudget = limitOf(effLimits, 'thinkingBudget');
      const wireStreamUsage = limitOf(effLimits, 'streamUsage');
      const wireMaxRetries = limitOf(effLimits, 'maxRetries');
      const wireRetryBackoffMs = limitOf(effLimits, 'retryBackoffMs');
      const rawWireTools = functions ? FUNCTION_TOOLS : this.#cfg.assemblyPolicy === 'plan'
        ? (this.#lastPlan === null || this.#lastPlan.tools === null ? undefined : this.#lastPlan.tools)
        : (this.#cfg.nativeTools && this.#currentSurface !== undefined && this.#currentSurface.schemas.length > 0
          ? this.#currentSurface.schemas
          : undefined);
      // 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（nativeTools 通道；默认关 = 逐字节现状）。
      // plan 投影模式不套用——它的声明面本就 ≤7 名（RA-3），索引无增益。
      const wireTools = functions || rawWireTools === undefined || this.#cfg.assemblyPolicy === 'plan'
        ? rawWireTools
        : this.#toolIndexForWire(rawWireTools).tools as typeof rawWireTools;
      const wireThinkingMode = this.#cfg.thinkingMode;
      // xuxiang 默认 reasoning_effort='high'：思考开启且用户未显式给 effort 时补默认。
      const wireEffort = this.#cfg.reasoningEffort
        ?? (wireThinkingMode === 'enabled' ? 'high' : undefined);
      const wireOptions: StreamRequestOptions = {
        provider: this.#cfg.provider,
        model: this.#cfg.model,
        reasoningEffort: wireEffort,
        // 推理回传策略：drop-stale 剥离 replayState（回放状态不回传），provider-required 原样。
        messages: toWireMessages(messages, this.#cfg.reasoningStrategy, functions ? this.#functionHistory : undefined, this.modelSource()),
        ...(wireTools === undefined ? {} : { tools: wireTools, toolChoice: 'auto' as const }),
        ...(wireMaxTokens > 0 ? { maxTokens: wireMaxTokens } : {}),
        ...(wireStreamUsage === 1 ? { streamOptions: { includeUsage: true } } : {}),
        ...(wireThinkingMode === 'disabled' && wireThinkingBudget === 0
          ? {}
          : { thinking: { mode: wireThinkingMode, ...(wireThinkingBudget > 0 ? { budgetTokens: wireThinkingBudget } : {}) } }),
        ...(wireMaxRetries > 0 ? { maxRetries: wireMaxRetries } : {}),
        ...(wireRetryBackoffMs > 0 ? { retryBackoffMs: wireRetryBackoffMs } : {}),
        // 0.6.1 审计 P2：取消必须传导到本次请求——旧实现只挂本流内部 controller，
        // turn cancel 发生在 surface.resolve 期间时仍会发出一次完整 LLM 请求（纯计费）。
        signal: AbortSignal.any([controller.signal, this.#commandSignal()]),
        sessionId: this.#sessionId,
      };
      // v0.4.0（P1）：nativeTools 开启时携带冻结面 schema。
      // 0.6.0（RA-3）：plan 模式下 tools 声明面**只由投影决定**（首请求 0 schema、≤7 名），
      // 否则"A2 首请求不声明工具"这条不变量会被旧路径绕过。
      if (this.#aborted) throw new DOMException('turn cancelled before request', 'AbortError');
      this.#requestCount += 1;
      this.#taskRequestCount += 1;
      const stream = this.#ports.stream(wireOptions);
      if (process.env.STREAM_LOOP_DEBUG === '1') debugTrace('stream.call', {
        turn,
        step,
        provider: this.#cfg.provider,
        model: this.#cfg.model,
        messages: messages.length,
        sessionProbe: this.#sessionProbe(),
      });
      frameStart();
      armWatchdog('first-token', this.#cfg.streamFirstTokenTimeoutMs);

      for await (const chunk of stream) {
        if (((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length)
          || chunk.type === 'tool-call-delta' || chunk.type === 'block-end') {
          firstContentMs ??= Math.round(performance.now() - streamStart);
          armWatchdog('idle', this.#cfg.streamIdleTimeoutMs);
        }
        switch (chunk.type) {
          case 'text-delta':
            this.#live.textIndex = chunk.index;
            blocks.appendText(chunk.index, chunk.text);
            feed(chunk.text);
            // v0.6.6（41-47 归因）：未知 DSML invoke 包装持续增长且无闭合 → 提前中止。
            // 只对 `dsmlName === null`（没识别出具体 tf-* 命令）生效：已知命令的长正文
            // （tf-write 的大文件）是合法输出，不能被腰斩。
            if (dsmlRunaway === null) {
              const pendingDsml = parser.pendingDsmlChars();
              if (pendingDsml > DSML_RUNAWAY_ABORT_CHARS && !parser.pendingDsmlKnownCommand()) {
                dsmlRunaway = { chars: pendingDsml };
                finish = {
                  kind: 'aborted',
                  message: `dsml-runaway-abort：未闭合 DSML invoke ${pendingDsml} 字符`,
                  code: 'DSML_RUNAWAY',
                };
                this.#record({
                  seq: ++DRIVER_SEQ, kind: 'fault', fault: 'dsml-runaway-abort',
                  detail: `未闭合 DSML invoke 超过 ${DSML_RUNAWAY_ABORT_CHARS} 字符（${pendingDsml}）→ 中止本请求，改用 tf-* 标签纠正`,
                });
                this.#ledgerWrite('plugin:tf-agent/fault', {
                  fault: 'dsml-runaway-abort', chars: pendingDsml,
                  threshold: DSML_RUNAWAY_ABORT_CHARS, turn, step,
                });
              }
            }
            break;
          case 'reasoning-delta': {
            reasoningChars += chunk.text.length; // 思维链不进协议解析，只计体积
            // 0.5.1（2.1）：思考通道里出现的 `<tf-*>` 不执行，也不能静默丢弃——
            // 记 protocol-error:reasoning-channel，并（每回合一次）注入纠正。
            // 尾巴保留 4 字符：`<tf-` 可能被拆在两个 delta 里。
            if (!this.#reasoningHit) {
              const probe = this.#reasoningProbeTail + chunk.text;
              // 0.6.3（R54）：判据收窄到**真命令名**（旧判据只要出现 `<tf-` 就报——模型在思考里
              // 讨论协议写法、或读 xlsx 的 `<c r="G10">` 时会误命中，纠正块恰好落在最贵那一步之前）。
              // 台账仍记事实，但不为"想到了协议"注入噪声。
              if (/<tf-(final|write|edit|append|read|grep|glob|bash|peek|code|plan|call|ask|skill|changes|diff|revert|batch|verify|mv|rm|mkdir|stat|yield)\b/.test(probe)) {
                this.#reasoningHit = true;
                this.#reasoningNudge = functions
                  ? 'Tool text in reasoning did not run. Use the provided functions for actions.'
                  : REASONING_CHANNEL_NUDGE;
                this.#record({
                  seq: ++DRIVER_SEQ, kind: 'fault', fault: 'protocol-error:reasoning-channel',
                  detail: 'reasoning-delta 命中 <tf-：思考通道不解析命令（0 执行），注入一次纠正',
                });
                this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'protocol-error:reasoning-channel', turn, step });
              }
              this.#reasoningProbeTail = probe.slice(-24);
            }
            this.#live.pushReasoning(chunk.index, chunk.text);
            break;
          }
          case 'tool-call-delta':
            blocks.add(chunk, functions);
            break;
          case 'block-end':
            if (chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
              const tail = blocks.endText(chunk.index, chunk.block.text, this.#warn);
              if (tail) {
                this.#live.textIndex = chunk.index;
                feed(tail);
              }
            } else blocks.add(chunk, functions);
            break;
          case 'usage':
            usage.add(chunk.usage, this.#usage);
            this.#record({
              seq: ++DRIVER_SEQ, kind: 'usage', turn,
              inputTokens: chunk.usage.inputTokens, outputTokens: chunk.usage.outputTokens,
              ...(chunk.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: chunk.usage.cacheReadTokens }),
              ...(chunk.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: chunk.usage.cacheWriteTokens }),
            });
            break;
          case 'finish':
            finish = chunk.reason;
            if (functions) replayState=chunk.replayState;
            break;
          default:
            break;
        }
        // v0.6.6：DSML runaway 已在上面记过一次 → 立即停止消费本流（不等 max-tokens）。
        if (dsmlRunaway !== null) break;
      }
    } catch (error) {
      // 契约归一化（types.d.ts:456）：适配器异常 → 终止 error finish。
      // 真实宿主的 LlmRuntime 已归一化，这里兜底离线/直连适配器路径。
      if (finish === null) {
        finish = {
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
          code: 'ADAPTER_THROWN',
        };
      }
    } finally {
      if (watchdog !== undefined) clearTimeout(watchdog);
      // v0.6.6：runaway 早退后把网络流也掐断（break 只放弃消费者；宿主适配器按 signal 收尾，
      // 与空闲看门狗同一条路径）。
      if (dsmlRunaway !== null) {
        try {
          controller.abort(new Error('dsml-runaway-abort'));
        } catch {
          // 已中止：忽略
        }
      }
      this.#activeControllers.delete(controller);
    }

    if (timeoutDetail && !this.#aborted) finish = { kind: 'error', code: 'STREAM_TIMEOUT', message: timeoutDetail };
    if (finish === null) {
      finish = { kind: 'error', message: 'stream ended without a finish chunk', code: 'NO_FINISH' };
      this.#warn('流未以 finish chunk 终止（按契约这是异常，已归一为 error）');
    }
    const requestUsage = usage.totals;
    const streamMs = Math.round(performance.now() - streamStart);
    if (requestUsage !== null) {
      const requestPromptTokens = requestUsage.inputTokens + requestUsage.cacheReadTokens + requestUsage.cacheWriteTokens;
      if (requestPromptTokens > 0) this.#lastPromptTokens = requestPromptTokens;
    }
    if (firstContentMs !== undefined) {
      this.#lastTtftMs = firstContentMs;
      const decodeMs = Math.max(1, streamMs - firstContentMs);
      if (requestUsage !== null && requestUsage.outputTokens > 0) {
        this.#speedDecodeTokens += requestUsage.outputTokens;
        this.#speedDecodeMs += decodeMs;
        this.#lastTps = Math.round((requestUsage.outputTokens / (decodeMs / 1000)) * 10) / 10;
      }
    }
    debugTrace('stream.finish', finish);

    // 流终止：冲刷 parser（truncated / done）。
    // v0.6.6：runaway 时 parser.end() 会再吐一条 `unclosed-dsml-invoke`——那次事实已经由
    // `dsml-runaway-abort` 记过账，这里抑制重复的 truncated-command。
    for (const event of parser.end()) this.#handleParserEvent(event, turn, step);
    const incoming = blocks.calls();
    const natives = functions || this.#functionFallback ? [] : blocks.hostCalls(turn, step);
    if (blocks.invalid || (this.#functionFallback && incoming.length)) this.#invalidInvoke = true;
    // Incomplete or ambiguous native batches never reach the host executor.
    if (functions && (finish.kind === 'tool-calls' || (finish.kind === 'stop' && incoming.length))) {
      const calls = parseFunctions(incoming);
      if (!calls?.length || this.#stepCommandIds.length || this.#invalidInvoke ||
          calls.some(c=>this.#commands.has(c.id))) {
        this.#invalidInvoke=true;
        this.#ledgerWrite('plugin:tf-agent/fault',{fault:'invalid-function-batch',turn,step,count:incoming.length});
      } else {

        this.#functionStep = new NativeFeedback(functionStep(calls, blocks.ordered(), replayState));
        for (const c of calls) this.#handleParserEvent({type:'command',command:c.cmd},turn,step);
      }
    }
    // v0.3.2：finish=max-tokens 本身就是"输出被截断"的硬信号（即使命令恰好闭合，
    // 正文也可能停在半句）。与 parser 的 truncated 事件合并成一次续写事由。
    if (finish.kind === 'max-tokens' && this.#truncation === null) {
      const onlyThought = reasoningChars > 0 && !this.#live.prose.trim()
        && !this.#stepCommandIds.length && !natives.length;
      this.#truncation = { reason: onlyThought ? 'reasoning-limit' : 'max-tokens', raw: this.#live.prose };
    }
    // v0.6.6：runaway 早退不用"盲续写"——清掉截断事由（续写只会让模型把同一段原生
    // DSML 再写一遍），改为一次格式纠正（每回合一次）驱动重入。
    if (dsmlRunaway !== null) {
      this.#truncation = null;
    }
    // 本步摘要：下一步请求装配前落追加区（#commitStepDigest）
    this.#stepNatives = (finish.kind === 'stop' || finish.kind === 'tool-calls')
      ? natives.map((c) => ({ id: c.id, name: c.name ?? 'unknown', arguments: c.arguments }))
      : [];
    this.#lastStepDigest = {
      turn,
      step,
      prose: this.#live.prose,
      cmdIds: [...this.#stepCommandIds],
      natives: [...this.#stepNatives],
    };

    // 会话落盘：assistant 消息（成功 → assistant/message；error/aborted → attempt / 中断消息）
    // v0.3.0：原生 tool_call 通道要在**同一条** assistant 消息里广告 tool-call 块，
    // 否则随后宿主写出的 tool/call 在 v4 格式校验里没有生命周期 → 历史加载被判 corrupt。
    // 只有确定会执行的批次才广告（error/aborted 的残缺调用如实丢弃，不能留下未解广告）。
    // v0.3.1：正文落盘从整段原文改为纯 prose（#streamProse，parser text 事件拼接）——
    // 协议标记（tf-*/DSML）留在台账与会话事实层，桌面端过程区只显示可读文本。
    const nativeCallsWillRun = (finish.kind === 'stop' || finish.kind === 'tool-calls') && natives.length > 0;
    const nativeAds: ToolCallAdvertisement[] = nativeCallsWillRun
      ? natives.map((c) => ({ id: c.id, name: c.name ?? 'unknown', arguments: c.arguments || '{}' }))
      : [];
    // 0.6.2（第四轮）：流中工具派发已把"本段思考/正文"随广告落盘（游标已推进）——
    // 流末消息只写尚未落盘的尾部，思考链不再整段重复出现（桌面端重复/错序的根因）。
    const { reasoning: liveReasoning, reasoningTail: reasoningText, proseTail } = this.#live.close();
    const repetitive = reasoningChars >= 8192 && repetitiveReasoning(liveReasoning);
    let settlement: { eventType: string; seq?: number } | undefined;
    try {
      // v0.3.2：落盘正文归一化（去纯空白消息 / 压缩连续空行）——0.3.1 常见 "\n\n\n\n"
      // 空气泡，桌面端过程区看起来就是"被截断的空白"。
      settlement = this.#ports.events?.assistantMessage(turn, step, proseTail, {
        finish,
        usage: usage.event(),
        toolCalls: nativeAds,
        ...(reasoningText !== '' ? { reasoning: reasoningText } : {}),
      });
    } catch (error) {
      this.#warn('assistant 事件写入失败', error);
    }
    frameEnd(settlement);
    this.#ledgerWrite('plugin:tf-agent/step', {
      turn, step, reasoningChars, request: this.#requestCount,
      ...(repetitive ? { reasoningRepetitive: true } : {}),
      finish: finish.kind, usageReported: requestUsage !== null,
      streamMs, firstContentMs, usageChunks: usage.chunks, requestedMaxTokens,
      ...(requestUsage === null ? {} : { requestUsage: { ...requestUsage } }),
      commandCount: this.#stepCommandIds.length, nativeCalls: natives.length,
      proseChars: this.#live.prose.length,
    });
    // 0.5.4-P8 批次二（H2-⑨）：捕获正文尾部的 [note: ...] 行（每次回复末尾；不进命令流、
    // 不算命令，只入会话级 L2 清单 + 台账）。noteLog.enabled=false 时零路径（逐字节现状）。
    this.#captureNotes(turn, step);

    // 原生 tool_call 通道（阻塞式回灌）：只在流正常终止时执行；中断/错误的残缺调用如实丢弃
    if (natives.length > 0) {
      if (finish.kind === 'stop' || finish.kind === 'tool-calls') {
        await this.#executeNativeCalls(turn, step, natives, controller.signal);
      } else {
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'native-calls-discarded', detail: `finish=${finish.kind} calls=${natives.length}` });
      }
    }

    return { finish, usage: requestUsage, reasoningChars, repetitive, dsmlRunaway: dsmlRunaway !== null };
  }

  // ------------------------------------------------------------------ parser 事件处理

  #handleParserEvent(event: ParserEvent, turn: number, step: number): void {
    switch (event.type) {
      case 'text':
        // v0.3.1：prose 累积（落盘 assistant/message 的正文；0.3.0 落整段原文，协议
        // 标记会在桌面端渲染成乱码）。命令本体已作为 command 事件处理，不进 prose。
        this.#live.pushText(event.text);
        break;
      case 'command':
        this.#streamParsedNames.add(event.command.name);
        this.#onCommand(event.command, turn, step);
        break;
      case 'malformed':
        // fail-soft：记 ledger，流继续（分派 06 硬性要求 + 05 号故障剧本口径）
        this.#record({ seq: ++DRIVER_SEQ, kind: 'malformed', raw: event.raw, reason: event.reason });
        // 0.6.2（110 题归因 P1，ISSUE-4）：DSML/原生特殊 token 的**纯包装行**
        //（`<｜｜DSML｜｜ calls>` / `</｜｜DSML｜｜ invoke>` / `</｜｜DSML｜｜ parameter>`）不是
        // 内容丢失——里面的命令已经按 invoke/parameter 语义解析过。旧实现把它们和
        // "真的没解析出命令"的残片一起算 `malformed-command` fault（v0.6.0 共 406 次），
        // 污染「faults/请求」指标。这里降级为 debug note；真正丢失内容的残片仍记 fault，
        // 且带原文片段（ISSUE-4 要求可定位变体）。
        {
          const wrapperName = dsmlWrapperTagName(event.raw);
          const benignWrapper = event.reason === 'dsml-wrapper'
            && wrapperName !== null && BENIGN_DSML_WRAPPERS.has(wrapperName)
            && isPureDsmlWrapper(event.raw);
          if (benignWrapper) {
            this.#ledgerWrite('plugin:tf-agent/note', {
              note: 'dsml-wrapper-ignored', level: 'debug', reason: event.reason,
              wrapper: wrapperName, raw: event.raw.slice(0, 120),
            });
          } else {
            this.#ledgerWrite('plugin:tf-agent/fault', {
              fault: 'malformed-command', reason: event.reason,
              raw: event.raw.slice(0, 200),
              detail: `${event.reason}: ${capText(event.raw, 120)}`,
            });
            // 带属性/内容的畸形 DSML 包装不是纯包装行：里面有未执行的调用，
            // 必须走协议纠错通道，不能静默丢弃后让空步自然结束。
            if (event.reason === 'dsml-wrapper' || event.reason === 'invalid-action-wrapper'
              || event.reason === 'invalid-write-body' || event.reason.startsWith('dsml-invoke:')
              || event.reason.startsWith('missing-attribute:')) this.#invalidInvoke = true;
          }
        }
        // P8-r1（S2-4）：branchPrewrite 关闭时 parser 不产出分支段（整段吞掉）——如实记
        // tf-on-ignored 台账 + 告警（不静默，也不把分支体漏成普通命令执行）。
        if (event.reason === 'tf-on-disabled') {
          this.#ledgerWrite('plugin:tf-agent/command', { kind: 'tf-on-ignored', reason: 'branchPrewrite-disabled' });
          this.#warn('[stream-loop] tf-on 分支段已忽略（branchPrewrite 未启用）：整段丢弃，不解析、不执行');
        }
        // v0.4.0（自 0.3.3 回流）：畸形/孤立闭合标签第一次出现时挂一条定向纠错注入
        // 下次实际发送时才消耗纠错提示。
        // 台账、无纠错信号——真机 2026-11-20：`</tf-*>` 同一会话两度落进正文，模型全程
        // 不知道这是错形态（桌面端正文里出现裸的 `</tf-*>`，会话无产出收场）。
        // 0.6.2（第二轮 R2-5）：同一回合同名 stray-close 超过阈值后停止逐条记 fault
        //（pov 单题 296 次把 faults/请求 指标冲爆）；聚合为一条 debug note，事实仍在
        // snapshot 的 malformed 记录里。阈值内的行为完全不变。
        if (event.reason.startsWith('stray-close-tag')) {
          const seen = (this.#strayCloseCounts.get(event.reason) ?? 0) + 1;
          this.#strayCloseCounts.set(event.reason, seen);
          if (seen > STRAY_CLOSE_LEDGER_CAP) {
            if (seen === STRAY_CLOSE_LEDGER_CAP + 1) {
              this.#record({
                seq: ++DRIVER_SEQ, kind: 'fault', fault: 'stray-close-flood',
                detail: `${event.reason} 超过 ${STRAY_CLOSE_LEDGER_CAP} 次/回合：后续只进 malformed 事实，不再逐条记 fault`,
              });
              this.#ledgerWrite('plugin:tf-agent/note', {
                note: 'stray-close-flood', level: 'debug', reason: event.reason, cap: STRAY_CLOSE_LEDGER_CAP,
              });
            }
            break;
          }
        }
        // 0.7.0：属性里有裸换行/未转义引号 → 整条命令被丢弃（模型以为已执行）。
        // 真机 office-ssb-47766：连续两次 `<tf-bash cmd="cd . && python -c "…多行…">`，
        // 两次 bad-attribute-syntax 之后直接收尾，output.xlsx 从未生成（v0.6.5 同题通过）。
        // 与畸形闭合共用一次性纠错注入通道。
        if (event.reason === 'dsml-unknown-invoke' || event.reason === 'unclosed-dsml-invoke') {
          this.#invalidInvoke = true;
          break;
        }
        if (event.reason.startsWith('bad-attribute-syntax') && !this.#attrSyntaxGuided) {
          this.#attrSyntaxGuided = true;
          this.#protocolNudges.push('[tf-stream:error cmd=protocol] 标签属性里有裸换行或未转义引号，'
            + '整条命令被丢弃（未执行、未占用 id）。多行代码可用 tf-write 成 .py 再 `python 文件.py`；'
            + '单行 python -c 用外层单引号：<tf-bash cmd=\'python -c "print(1)"\' id="b1"/>。');
          this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'bad-attribute-guidance', detail: event.reason });
          this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'bad-attribute-guidance', reason: event.reason });
        }
        if (event.reason.startsWith('stray-close-tag') && !this.#strayCloseGuided) {          // 0.6.1（110 题归因 P1）：自闭合命令后多写一个 `</tf-xxx>` 是同名命令的冗余闭合，
          // 信息未丢、命令已执行——再注入一次纠错只会白烧一个请求（评测里 362 次）。
          // 只有"本流从未解析过同名命令"的孤立闭合才值得定向纠错。
          const strayName = event.reason.slice('stray-close-tag:'.length).trim();
          if (strayName === '' || !this.#streamParsedNames.has(strayName)) {
            this.#strayCloseGuided = true;
            // 0.7.0：无正文命令（tf-stream/tf-final/tf-yield/tf-read/tf-bash 自闭合）的孤立闭合
            // 不可能吞掉写命令——只记台账，不注入（scale-generator 的 19k token 协议自省就是它引的）。
            if (NON_BODY_COMMANDS.has(strayName)) {
              this.#ledgerWrite('plugin:tf-agent/note', {
                note: 'stray-close-ignored', level: 'debug', reason: event.reason, name: strayName,
              });
            } else {
              this.#protocolNudges.push(malformedCloserNudge(event.raw));
              this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'malformed-closer-guidance', detail: `第一次畸形闭合（${event.reason}）→ 挂定向纠错注入` });
              this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'malformed-closer-guidance', reason: event.reason });
            }
          } else {
            this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'redundant-closer', detail: event.reason });
            this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'redundant-closer', reason: event.reason, ignored: true });
          }
        }
        break;
      case 'truncated':
        // v0.6.6：DSML runaway 已在流内以 `dsml-runaway-abort` 记过账——这次的
        // `unclosed-dsml-invoke` 是同一次事实，不重复记 fault、也不挂盲续写。
        if (event.reason === 'unclosed-dsml-invoke') {
          this.#invalidInvoke = true;
          this.#truncation = null;
          break;
        }
        this.#record({ seq: ++DRIVER_SEQ, kind: 'truncated', raw: event.raw, reason: event.reason });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'truncated-command', reason: event.reason });
        // v0.3.2：截断不再只是台账——本步结束前由 #turnLoop 强制一次续写注入。
        this.#truncation = { reason: event.reason, raw: event.raw };
        break;
      case 'cycle':
        // 环上的命令永不就绪 → 收束判定以结构化错误重入
        this.#record({ seq: ++DRIVER_SEQ, kind: 'cycle', cycle: event.cycle });
        for (const id of event.cycle) {
          const rec = this.#commands.get(id);
          if (rec !== undefined && rec.status === 'pending') {
            rec.status = 'failed';
            rec.detail = `depends_on 环：${event.cycle.join(' -> ')}`;
            this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
          }
        }
        break;
      case 'on':
        // 0.5.4-P8 批次二（H2-⑩）：tf-on 兄弟段（自闭合 barrier 命令之后）。附着到
        // afterId 命令（仅 tf-bash/tf-code 可附；孤儿段只记账不执行——不静默也不误执行）。
        // S2-5（P8-r1）：晚到的 tf-on（命令已落定）不能只记 attached——settle 时刻的预写钩子
        // 已经错过，分支会静默不执行而台账却写 attached（台账与事实不一致）。已落定且未处理
        // 过 → 立即补跑 prewrite；已处理过 → 记 tf-on-late（明确"晚到、不执行"）。
        {
          const target = event.afterId !== null ? this.#commands.get(event.afterId) : undefined;
          const attachable = target !== undefined
            && (target.cmd.name === 'tf-bash' || target.cmd.name === 'tf-code')
            && target.cmd.on === undefined;
          if (target !== undefined && attachable) {
            target.cmd = { ...target.cmd, on: { expect: event.expect, body: event.body } };
            const settled = target.status !== 'pending' && target.status !== 'dispatched';
            if (!settled) {
              this.#ledgerWrite('plugin:tf-agent/command', { cmdId: event.afterId, kind: 'tf-on-attached', expect: event.expect.slice(0, 80) });
            } else if (target.branchHandled === true) {
              this.#ledgerWrite('plugin:tf-agent/command', { cmdId: event.afterId, name: target.cmd.name, kind: 'tf-on-late', reason: 'already-handled' });
            } else {
              this.#ledgerWrite('plugin:tf-agent/command', { cmdId: event.afterId, name: target.cmd.name, kind: 'tf-on-late', reason: 'replay-now', expect: event.expect.slice(0, 80) });
              void this.#maybeRunBranchPrewrite(target, turn, step).catch((error) => {
                this.#warn(`[stream-loop] 晚到 tf-on 补跑分支预写失败（${event.afterId ?? ''}）`, error);
              });
            }
          } else if (target !== undefined && target.cmd.on !== undefined
            && (target.cmd.name === 'tf-bash' || target.cmd.name === 'tf-code')) {
            // 已有分支段：首个声明生效（不覆盖、不执行第二条），晚到重复段如实记账。
            this.#ledgerWrite('plugin:tf-agent/command', { cmdId: event.afterId, name: target.cmd.name, kind: 'tf-on-duplicate', expect: event.expect.slice(0, 80) });
          } else {
            this.#ledgerWrite('plugin:tf-agent/command', { cmdId: event.afterId ?? '', kind: 'tf-on-orphan', reason: 'no-barrier-command-to-attach' });
            this.#warn('[stream-loop] tf-on 分支段无附着目标（非 tf-bash/tf-code 或无前导命令）：已忽略');
          }
        }
        break;
      case 'done':
        break;
    }
  }

  #onCommand(cmd: TfCommand, turn: number, step: number, streamSeqOverride?: number): void {
    // Normalize before recording, admission, deduplication and dispatch so they see
    // the same command. Do not edit any file out of band.
    if (!this.#cfg.projection.enabled && (cmd.name === 'tf-read' || cmd.name === 'tf-peek')) {
      // Disabled selectors must not reappear in history or alter replay identity.
      // Keep peek's native line range. Read's synthesized range is projection-only.
      const attrs = { ...cmd.attrs };
      for (const key of ['select', 'head', 'count', 'lines', 'where', 'aggregate']) delete attrs[key];
      if (cmd.name === 'tf-read') {
        delete attrs['from_line'];
        delete attrs['to_line'];
      }
      cmd = { ...cmd, attrs };
    }
    if (cmd.name === 'tf-bash' && (this.#cfg.shellTool === 'streambash' || this.#cfg.shellTool === 'bash')) {
      const fixed = repairPythonArg(cmd.attrs['cmd'] ?? '');
      if (fixed !== null) {
        cmd = { ...cmd, attrs: { ...cmd.attrs, cmd: fixed } };
        this.#ledgerWrite('plugin:tf-agent/note', { note:'python-outer-quote-repaired', turn, step, cmdId:cmd.id });
      }
    }
    //  · preset 来源：完全不接管命令面（§5.3"输出解析 = 否"），任何 tf-* 标记记账丢弃；
    //  · bridge 来源：只放行 tf-code（受限窄桥，0.4.x 行为），其余 tf-* 记账丢弃。
    // 让位可验证：代码通道下本插件对命令的派发数为 0（preset）/ 仅 tf-code（bridge）。
    if (this.#cfg.channel === 'code') {
      const allowed = this.#codeSource === 'bridge' && cmd.name === 'tf-code';
      if (!allowed) {
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail: 'code-channel-yield: 代码通道下本插件不执行 tf-* 命令（让位 PTC，§5.3）' });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'code-channel-yield', source: this.#codeSource ?? 'preset' });
        return;
      }
    }
    this.#cmdOrder++;
    this.#turnCommandIds.add(cmd.id);
    // 0.6.2（第二轮，Change 1）：任务级命令集（失败证据 / 文件版本的事实来源）。
    this.#taskCommandIds.add(cmd.id);
    // v0.3.2：本步摘要（含重复 id 的命令——模型确实发过它们，历史要如实）
    this.#stepCommandIds.push(cmd.id);
    // 0.5.4-P8 批次二（H2-⑦）：模型声明使用某宿主工具 → 下一请求装配该工具的完整 schema
    //（工具定义按需展开；默认关 = 本段零路径）。
    if (cmd.name === 'tf-call' && this.#cfg.toolIndexing.enabled) {
      const callName = cmd.attrs['name'] ?? '';
      if (callName !== '' && !this.#toolIndexRevealed.has(callName)) {
        this.#toolIndexRevealed.add(callName);
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'tool-index-reveal', name: callName });
      }
    }
    let failureRetries = 0;
    const prev = this.#commands.get(cmd.id);
    if (prev !== undefined) {
      // ---- 重复 id 语义（对齐上游 ThinkFlow DESIGN.md：重复 id 不能伪造成功）----
      // ① 同 id 同内容且已有回执 → 幂等返回原回执（含句柄），不重复执行；
      // ② 同 id 不同内容 → 明确拒绝（换新 id）；
      // ③ 原命令仍在执行 → 拒绝；
      // ④ 原命令被拒绝（无副作用）→ 允许同 id 修正重发（上游："拒绝的命令没有副作用，
      //    可用原 id 修正重发，不因无效输入制造第二次重复编号错误"）。
      const fp = commandFingerprint(cmd);
      // Reusing an explicit end marker updates the answer without replaying a tool.
      if (prev.status === 'ok' && prev.cmd.name === cmd.name && (cmd.name === 'tf-final' || cmd.name === 'tf-yield')) {
        const unchanged = this.#cmdFingerprints.get(cmd.id) === fp;
        this.#cmdFingerprints.set(cmd.id, fp);
        prev.cmd = cmd;
        this.#acceptEndMarker(prev, turn, step, unchanged ? 'replay' : 'update');
        return;
      }
      if (prev.status === 'ok') {
        if ((this.#cmdFingerprints.get(cmd.id) ?? commandFingerprint(prev.cmd)) === fp) {
          this.#record({
            seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: prev.status,
            detail: `duplicate-idempotent: 返回原回执${prev.handle !== undefined ? `（handle=${prev.handle}）` : ''}`,
            handle: prev.handle,
          });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'duplicate-idempotent' });
          this.#queueReplay(cmd, prev);
        } else {
          const detail = 'duplicate-id: 同 id 已被不同内容占用，请换新 id';
          const target = cmd.attrs['path'] ?? cmd.attrs['cmd'] ?? cmd.attrs['handle'] ?? '';
          this.#stepRejected.set(cmd.id, { name: cmd.name, target, detail });
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: 'duplicate-id-different-content' });
        }
        return;
      }
      if (prev.status === 'failed') {
        // 0.6.1 审计 P1：失败（含回合取消 settle 的 cancelled）**不是**可幂等返回的回执。
        // 旧实现把 failed 也走 duplicate-idempotent，模型看到"返回原回执"后照常 final，
        // 而写命令其实一次都没执行。写/执行类必须换新 id；纯信息面命令可原 id 重试。
        if ((this.#cmdFingerprints.get(cmd.id) ?? commandFingerprint(prev.cmd)) !== fp) {
          // 同 id 换内容：明确拒绝，并让模型看见（可能此前已被 settle 标成 reported）。
          const firstSurface = prev.duplicateRejectionSurfaced !== true;
          prev.duplicateRejectionSurfaced = true;
          if (firstSurface) this.#reportedIssues.delete(cmd.id);
          else this.#reportedIssues.add(cmd.id);
          prev.detail = `duplicate-id: 同 id 已被不同内容占用，请换新 id（原状态：${prev.detail ?? 'failed'}）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail: 'duplicate-id: 同 id 已被不同内容占用，请换新 id' });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: 'duplicate-id-different-content-after-failure' });
          return;
        }
        if (!SAFE_RETRY_COMMANDS.has(cmd.name)) {
          const why = prev.detail !== undefined && prev.detail !== '' ? `（${prev.detail}）` : '';
          // 0.6.1 审计 P1：rejected/failed 都是模型可见的失败面。settle 曾把该 id 标为
          // reported（取消噪音抑制），这里必须撤销，否则拒绝回执被 #collectIssues 跳过，
          // 回合以 completed 收束而文件从未写入。只暴露第一次——脚本化模型持续原样重发
          // 时若每次都撤销抑制，会变成无界重入。
          const firstSurface = prev.duplicateRejectionSurfaced !== true;
          prev.duplicateRejectionSurfaced = true;
          if (firstSurface) this.#reportedIssues.delete(cmd.id);
          else this.#reportedIssues.add(cmd.id);
          prev.detail = `duplicate-id: 原命令已失败${why}，为避免重复副作用请换新 id 重发`;
          this.#record({
            seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected',
            detail: prev.detail,
          });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: 'duplicate-id-after-failure' });
          return;
        }
        // 纯信息面（读/搜/投影）：允许原 id 重试一次，避免瞬时失败逼模型换 id；
        // 但同一 id 连续失败不得无限重放（mock/脚本化模型会每请求原样重发 → 无界循环）。
        const tries = prev.failureRetries ?? 0;
        if (tries >= 1) {
          prev.detail = `已重试 ${tries + 1} 次仍失败；请换新 id 或先修正输入（最后一次：${prev.detail ?? 'failed'}）`;
          // 不再撤销 reported：同一失败已经可见过一次，继续重入只会无界烧请求
          //（脚本化模型每个请求都原样重发）。失败事实仍在台账与命令记录里。
          this.#reportedIssues.add(cmd.id);
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: prev.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: 'retry-exhausted' });
          return;
        }
        failureRetries = tries + 1;
        // 旧失败已注入过一次（reported）——清掉，保证重试结果仍能进入模型可见面。
        this.#commands.delete(cmd.id);
        this.#reportedIssues.delete(cmd.id);
      }
      if (prev.status === 'pending' || prev.status === 'dispatched') {
        const detail = 'duplicate-id: 命令执行中';
        const target = cmd.attrs['path'] ?? cmd.attrs['cmd'] ?? cmd.attrs['handle'] ?? '';
        this.#stepRejected.set(cmd.id, { name: cmd.name, target, detail });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: 'duplicate-id-in-flight' });
        return;
      }
      // prev.status === 'rejected'：登记位让给修正重发（记录历史保留在 #records）
      this.#commands.delete(cmd.id);
    }
    const record: CommandRecord = {
      cmd,
      status: 'pending',
      ...(failureRetries > 0 ? { failureRetries } : {}),
    };
    record.streamSeq = streamSeqOverride ?? ++this.#streamSeqCounter;
    this.#commands.set(cmd.id, record);
    // P8-r3（S3-4）：登记时固化指纹——任务边界会清空已完成命令的 cmd.body（释放
    // tf-write 全文 / tf-code 程序体），此后的"同 id 同内容"判定必须靠这份指纹。
    this.#cmdFingerprints.set(cmd.id, commandFingerprint(cmd));
    this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'pending' });
    if (cmd.name === 'tf-final' || cmd.name === 'tf-yield') {
      this.#acceptEndMarker(record, turn, step, 'new');
    } else this.#queue.add(record);
    this.#dispatchReady(turn, step);
  }

  /** End markers apply to this response only. A later marker replaces an earlier one. */
  #acceptEndMarker(record: CommandRecord, turn: number, step: number, kind: 'new' | 'update' | 'replay'): void {
    const { cmd } = record;
    const summary = cmd.attrs['summary'] ?? cmd.attrs['reason'] ?? '';
    record.status = 'ok';
    record.detail = summary;
    this.#stepFinal = summary;
    this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok',
      detail: kind === 'replay' ? 'duplicate-idempotent: 返回原回执' : summary });
    if (kind === 'replay') return;
    const partial = cmd.attrs['status'] === 'partial';
    const yielded = cmd.name === 'tf-yield' || partial;
    if (!yielded) this.#record({ seq: ++DRIVER_SEQ, kind: 'final', summary });
    this.#ledgerWrite('plugin:tf-agent/final', { summary, turn, step, cmdId: cmd.id,
      ...(kind === 'update' ? { superseded: true } : {}),
      ...(yielded ? { yielded: true } : {}), ...(partial ? { status: 'partial' } : {}),
    });
  }

  /**
   * v0.3.1 截断修复：重复命令的原结果回灌（幂等语义不变，不重执行）。
   *
   * 为什么需要：观测内容只在"易变尾"注入一次，跨请求即消失（历史里只剩句柄目录行）。
   * 模型丢失上下文后最自然的动作就是把同一条 read/glob 再发一次——0.3.1 只回
   * "duplicate-idempotent（handle=…）"，模型仍然一无所获，于是原地打转（真机会话
   * `session-84274277` 第 3–7 步连续 glob 同一 pattern），最后用 `summary="placeholder"`
   * 收场。这里把原观测按既有上限回灌一次，给模型一条低成本的恢复路径。
   */
  #queueReplay(cmd: TfCommand, prev: CommandRecord): void {
    if (prev.status !== 'ok') return;
    if (prev.handle === undefined || prev.handle === '') return;
    if (!REPLAYABLE_COMMANDS.has(cmd.name)) return;
    // 只登记意图：内容在真正装配进下一次请求时才 peek（收敛路径直接丢弃，
    // 不占 injected 计数——injected 口径是"确实进入模型上下文的观测负载"）。
    this.#pendingReplays.push({ cmdId: cmd.id, name: cmd.name, handle: prev.handle });
  }

  /** 把待回灌的重复命令物化成注入块（仅在轮到它们进入下一次请求时调用）。
   *  0.5.0：回灌侧上限 readFeedbackLimit 缺省 0 = 不截断（读取侧 maxReadChars 已控住，§7.5）；
   *  效果压缩（§5.6(1)）：被回灌命令的效果已落账、验证通过且不在最近 keepRecent 个效果内
   *  → 折叠为 [applied pN] 一行（丢弃原始输出正文，原文按句柄 tf-peek 可取回）。 */
  #materializeReplays(): RenderMessage[] {
    if (this.#pendingReplays.length === 0) return [];
    const limit = this.#cfg.readFeedbackLimit;
    const out: RenderMessage[] = [];
    for (const item of this.#pendingReplays) {
      // 效果折叠优先：旧效果不再重发原始输出（重复付费），一行效果 + 句柄取回路径
      const effectLine = this.#elidableEffectLineFor(item.cmdId);
      if (effectLine !== null) {
        const folded = `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n${effectLine}\n（原始输出已按效果压缩折叠；原文用 tf-peek handle="${item.handle}" from_line=.. to_line=.. 取回）`;
        this.#noteFeedback('dedup', folded);
        out.push({ role: 'user', content: folded });
        this.#record({
          seq: ++DRIVER_SEQ, kind: 'observation',
          handle: item.handle, key: `replay:${item.cmdId}`, infoGain: 'full', reason: 'duplicate-replay-folded',
        });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: item.cmdId, name: item.name, status: 'duplicate-replay-folded', handle: item.handle });
        continue;
      }
      const content = this.#obs.peek(item.handle, 1, Number.MAX_SAFE_INTEGER);
      if (content === null || content === '') continue;
      // P1-1：回灌同样受"任意工具结果"上限约束。此前只认 readFeedbackLimit（默认 0 = 不截断），
      // 于是幂等重发一条大输出命令会把原文整段重新灌回上下文——这是 tf-* 面最大的单块注入口。
      // 两个上限都在位时取较小值；都为 0 才是真的不限制。
      // 0.5.3 修复：tf-read 不叠加 toolResultChars——读取面有自己的双旋钮（maxReadChars /
      // readFeedbackLimit），且 limits.md 的口径就是"非 tf-read"。旧写法让模型重读大文件时
      // 只拿回 8192 字符却被告知"这是原结果"，据此改文件就会改错。
      const toolCap = item.name === 'tf-read' ? 0 : this.#cfg.toolResultChars;
      const effectiveCap = limit > 0 && toolCap > 0 ? Math.min(limit, toolCap) : Math.max(limit, toolCap);
      const cappedReplay = capFeedbackText(content, effectiveCap);
      const body = cappedReplay.text;
      // v0.6.3（R45 成本轮）：重复命令回灌同样过内容级去重——用同 id 重发同一条大读取时，
      // 原实现把整段原文再灌一次（tf-read 的 cap 为 0 = 不截断，最大单块注入口）。同一段
      // 正文已在上下文里时只发一行指针，内容没变就不必再付一次注意力成本。
      const replayRepeat = cappedReplay.truncated ? null : this.#repeatObservationNotice(body, item.handle);
      const replayContent = replayRepeat !== null
        ? `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n`
          + '这条命令与之前完全相同（幂等）：没有重复执行。\n'
          + `${replayRepeat}`
        : `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n`
          + '这条命令与之前完全相同（幂等）：没有重复执行，以下回灌它的原结果。\n'
          + `${body}\n（需要其它行段用 tf-peek handle="${item.handle}" from_line=.. to_line=..）`;
      if (replayRepeat === null && !cappedReplay.truncated) this.#markObservationDelivered(body, item.handle);
      // v0.4.3（P0-7①）：原结果完整回灌 = full；超限截断形态 = handle（头 + 句柄）。
      this.#noteFeedback(replayRepeat !== null ? 'dedup' : (cappedReplay.truncated ? 'handle' : 'full'), replayContent);
      if (cappedReplay.truncated) {
        this.#ledgerWrite('plugin:tf-agent/cache', {
          cause: 'tool-result-capped', cmdId: item.cmdId, tool: item.name, site: 'replay',
          omittedChars: cappedReplay.omitted, cap: effectiveCap,
        });
      }
      out.push({
        role: 'user',
        content: replayContent,
      });
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'observation',
        handle: item.handle, key: `replay:${item.cmdId}`, infoGain: 'full', reason: 'duplicate-replay',
      });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: item.cmdId, name: item.name, status: 'duplicate-replay', handle: item.handle, chars: content.length });
    }
    this.#pendingReplays = [];
    return out;
  }

  #commitFunctionStep(current: NativeFeedback, turn: number, step: number, advice?: string): void {
    const { results, cursor, failed } = current.finish(
      this.#commands, this.#stepRejected, this.#writeDiskById,
      this.#obs.directoryDelta(this.#deltaCursor),
      [this.#functionClock.note(performance.now()), advice],
    );
    this.#deltaCursor = Math.max(this.#deltaCursor, cursor);
    const block = this.#functionHistory.remember(current.step, this.modelSource(), results,
      this.#cfg.reasoningStrategy === 'provider-required', contentTokenWeight);
    this.#renderer.appendHistory(block);
    this.#ledgerWrite('plugin:tf-agent/note', { note: 'function-results', turn, step, count: results.length, failed });
    this.#functionStep = undefined;
  }

  /** Text-mode actions have no native tool-call block. Retain the action digest instead. */
  #commitStepDigest(): void {
    const digest = this.#lastStepDigest;
    this.#lastStepDigest = null;
    if (digest === null) return;
    const prose = normalizeProse(digest.prose);
    // 过滤旧版回执和被复述的内部记录，避免把它们重新写入助手历史。
    const committedProse = prose !== '' && !this.#invalidInvoke && !hasUnparsedInvoke(prose)
      && !startsWithProtocolEcho(prose) && !isPluginDigestProse(prose);
    const lines: string[] = [];
    const calls: string[] = [];
    const writes: string[] = [];
    const shown = new Set<string>();
    let historyBudget = STEP_PROSE_COMMIT_LIMIT + STEP_BODY_COMMIT_TOTAL_LIMIT;
    let bodyBudget = STEP_BODY_COMMIT_TOTAL_LIMIT;
    for (const id of digest.cmdIds) {
      const rejection = this.#stepRejected.get(id);
      if (rejection !== undefined) {
        const target = rejection.target !== '' ? ` ${capText(redactSecrets(rejection.target), 120)}` : '';
        lines.push(`- ${id} ${rejection.name}${target} → rejected · ${capText(rejection.detail, 120)}`);
        continue;
      }
      const rec = this.#commands.get(id);
      if (rec === undefined) continue;
      const target = rec.cmd.attrs['path'] ?? rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['pattern']
        ?? rec.cmd.attrs['handle'] ?? rec.cmd.attrs['summary'] ?? '';
      const disk = this.#writeDiskById.get(id);
      if (!committedProse && rec.status === 'ok' && !shown.has(id)) {
        const call = historyCall(rec.cmd, this.#cfg.selfReadFeedback === 'full', bodyBudget);
        if (call !== null && call.length <= historyBudget) {
          calls.push(call);
          historyBudget -= call.length + 1;
          bodyBudget -= rec.cmd.body?.length ?? 0;
          shown.add(id);
          if (disk) writes.push(JSON.stringify(capText(id, 80)) + ' ' + disk);
          continue;
        }
      }
      if (shown.has(id)) continue;
      const effect = this.#effects.find((e) => e.cmdId === id);
      const detail = rec.detail !== undefined && rec.detail !== '' ? ` · ${capText(rec.detail, 120)}` : '';
      lines.push(
        `- ${id} ${rec.cmd.name}${target !== '' ? ` ${capText(redactSecrets(target), 120)}` : ''} → ${rec.status}`
        + `${rec.handle !== undefined ? ` handle=${rec.handle}` : ''}${detail}${disk !== undefined ? ` · ${disk}` : ''}`
        + `${effect !== undefined ? ` · effect=${effect.effectId}` : ''}`,
      );
    }
    for (const native of digest.natives) {
      const args = native.arguments?.trim();
      const brief = args ? ' ' + capText(redactSecrets(args), 240) : '';
      lines.push(`- native ${native.name}${brief} (callId=${native.id})`);
    }

    // v0.6.3（R54-A）：把本步写入的正文回史。旧实现空正文步只落一句 ACK，模型下一请求
    // 看不到自己刚写的脚本正文 → 真机 needle 原话"I don't remember its content" → 读回/
    // 重写（19 次调用里 7 次）。写正文是模型自己的输出，回史成本主要是缓存读。
    const bodyChunks: string[] = [];
    if (this.#cfg.selfReadFeedback === 'receipt') bodyBudget = 0;
    const addBody = (label: string, body: string): void => {
      if (bodyBudget <= 0 || body.trim() === '') return;
      const limit = Math.min(STEP_BODY_COMMIT_FILE_LIMIT, bodyBudget);
      const shown = body.length > limit
        ? `${body.slice(0, limit)}\n……（原文 ${body.length} 字符，此处省略 ${body.length - limit} 字符；需要全文时 tf-read）`
        : body;
      bodyBudget -= Math.min(body.length, limit);
      bodyChunks.push(`--- ${label} ---\n${shown}`);
    };
    for (const id of digest.cmdIds) {
      if (this.#stepRejected.has(id) || shown.has(id)) continue;
      const rec = this.#commands.get(id);
      if (rec === undefined || rec.status !== 'ok' || !WRITE_BODY_COMMANDS.has(rec.cmd.name)) continue;
      addBody(rec.cmd.attrs['path'] ?? rec.cmd.name, rec.cmd.body ?? '');
    }
    // v0.6.3（R54-A2）：原生 write 通道同样回史。真机 lb2：模型用原生 write 落 ANSWER.txt
    //（content="C\n"），下一条 ACK 只有"2 字节 · 末字节 0x0A"——C 与 D 无法区分，模型花了
    // 6k 字符怀疑自己写的是 D。原生写入的参数正文在 digest.natives 里，可直接回史。
    for (const native of digest.natives) {
      const tool = native.name.toLowerCase();
      if (!NATIVE_WRITE_TOOLS.has(tool)) continue;
      let args: Record<string, unknown> | null = null;
      try { args = JSON.parse(native.arguments ?? '') as Record<string, unknown>; } catch { args = null; }
      if (args === null) continue;
      const text = String(args['content'] ?? args['file_text'] ?? args['text'] ?? '');
      const path = String(args['file_path'] ?? args['path'] ?? native.name);
      addBody(path, text);
    }
    // v0.6.3（R58-A）：内联 bash/code 的**代码本身**也回史。55085 的探查/计算几乎全是
    // 多行 python -c（13 次 bash）；旧实现只回史 tf-write 正文，模型每步都看不到自己上一步
    // 算过什么，只能从结果反推并重新推导（单步 8–22k 思考）。只回史"像脚本"的 cmd
    //（多行或 >300 字符），避免把 ls / hash 这类单行命令灌进历史。
    for (const id of digest.cmdIds) {
      if (this.#stepRejected.has(id) || shown.has(id)) continue;
      const rec = this.#commands.get(id);
      if (rec === undefined || rec.status !== 'ok') continue;
      if (rec.cmd.name !== 'tf-bash' && rec.cmd.name !== 'tf-code') continue;
      const cmdText = rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['command'] ?? rec.cmd.body ?? '';
      if (cmdText.length < 300 && !cmdText.includes('\n')) continue;
      addBody(`${rec.cmd.name} ${id}`, cmdText);
    }
    // Only model-authored prose or complete, replayable calls belong in an
    // assistant turn. Never insert a prose ACK, partial tag or history shorthand.
    const assistant = committedProse ? capText(prose, STEP_PROSE_COMMIT_LIMIT) : calls.join('\n');
    if (assistant) {
      this.#renderer.appendHistory({ role: 'assistant', content: assistant, source: this.modelSource() });
    }
    if (bodyChunks.length > 0) {
      this.#renderer.appendHistory({ role: 'user', content: '（本步的写入/代码内容，节选）\n' + bodyChunks.join('\n\n') });
    }
    if (lines.length > 0) {
      this.#renderer.appendHistory({ role: 'user', content: `（内部动作记录：第 ${digest.step} 步）\n${lines.join('\n')}` });
    }
    if (writes.length > 0) {
      this.#renderer.appendHistory({ role: 'user', content: '[tf-stream:write] ' + writes.join('\n') });
    }
  }

  /** v0.3.2：把已随请求发出的易变尾转正为追加区历史（下一请求仍可见，不再一次性蒸发）。
   *  只转正"事实类"块（观测/peek/原生结果/回灌）；nudge / degraded / error 这类
   *  瞬态指令不回灌历史——否则下一回合模型会把过期的"预算告急""final 被拒"当现状。
   *  v0.4.3：返回转正块数（诊断用）；承诺前缀基线（#lastRequest.promised）在调用方于本方法
   *  之后取 stableMessages()——v0.4.3.1 起与块序解耦（核查 §2.5）。 */
  #commitDeliveredTail(): number {
    const delivered = this.#deliveredTail;
    this.#deliveredTail = null;
    if (delivered === null) return 0;
    let promoted = 0;
    for (const block of delivered.blocks) {
      if (!isDurableBlock(block)) continue;
      this.#renderer.appendHistory({ role: block.role, content: block.content });
      promoted += 1;
    }
    return promoted;
  }

  // ------------------------------------------------------- v0.4.3 P0-6 wire 断言

  /**
   * 0.5.0（§8.3 判定表 + §8.5 配置）；0.6.1 修订：前缀不单调统一"接受继续"。
   * 返回 'ok'（放行——接受为缓存重置点）或 'fail'（fail-closed 收场，detail 供 blocked
   * 文案与中止说明）。比较与分类在内核 assertRequestPrefix：
   *   - stable-drift / append-drift / shrink（prefixPolicy ≠ 'fail'）：**发送前接受**——
   *     照常发送同一份 next（0 额外请求 / 0 重复计费 / 0 注入文本），基线随本请求推进，
   *     后续请求恢复单调（缓存恢复命中）。违约请求本就只有这一版可发：接受即物理最优，
   *     阻断与重发只会徒增中断与开销。不设限流（接受不产生任何额外 token），计数仅作观测。
   *   - prefixPolicy='fail'（显式回退面）：三类一律 fail-closed——绝不换基，违约必报错。
   *   - planned-rebase 永不进入本断言——压缩/通道切换在发送前已重置基线（#lastRequest=null）。
   */
  #assertWirePrefix(next: readonly RenderMessage[], turn: number, step: number): { verdict: 'ok' } | { verdict: 'fail'; detail: string } {
    const baseline = this.#lastRequest;
    if (baseline === null) return { verdict: 'ok' };
    try {
      assertRequestPrefix(baseline, next);
      return { verdict: 'ok' };
    } catch (error) {
      if (!(error instanceof PrefixBrokenError)) throw error;
      const cause = error.prefixCause;
      const diag = `index=${error.index} stablePrefixLen=${error.stablePrefixLen} cause=${cause} 期望="${capText(error.expected, 80)}" 实际="${capText(error.actual, 80)}"`;
      if (this.#cfg.prefixPolicy === 'fail') {
        const verdict = cause === 'append-drift'
          ? 'append-drift：prefixPolicy=fail 绝不换基（§12.4 回退面）'
          : cause === 'shrink'
            ? '承诺前缀收缩（prefixPolicy=fail：绝不换基，违约必报错）'
            : 'stable-drift（prefixPolicy=fail：绝不换基，违约必报错）';
        const full = this.#prefixFailClosed(error, turn, step, verdict);
        return { verdict: 'fail', detail: full };
      }
      // 0.6.1：接受为缓存重置点——记账后照常发送同一份 next（P0-6④用词，核查 §4.2：
      // 断言在发送前，"放行"= 0 额外请求；显式缓存重置点（下一请求基线 = 本次发送内容）。
      this.#prefixResendsTurn += 1;
      this.#prefixResendsSession += 1;
      this.#resetSeq += 1;
      this.#resetCause = 'prefix-reset';
      const detail = `前缀不单调（${cause}）→ 接受为缓存重置点，同一份 next 照常发送（0 额外请求；会话第 ${this.#prefixResendsSession} 次违约）：${diag}`;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'prefix-reset', detail });
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'prefix-reset', cause, index: error.index, stablePrefixLen: error.stablePrefixLen, turn });
      this.#warn(`P0-6 前缀不单调（${cause}）：接受为缓存重置点继续对话（${diag}）`, error);
      return { verdict: 'ok' };
    }
  }

  /**
   * v0.4.3（P0-6⑤）：前缀破坏的 fail-closed 收场事实链——prefix-broken 台账 + 账本 +
   * 开发者日志 + receipt 最小对账。返回 detail 供 blocked 文案与中止说明复用。
   * 异常上抛开发者日志（#warn），但不作为用户可见终态（runTurn 不再把它炸出去）。
   */
  #prefixFailClosed(error: PrefixBrokenError, turn: number, step: number, origin: string): string {
    const cause = error.prefixCause;
    const diag = `index=${error.index} stablePrefixLen=${error.stablePrefixLen} cause=${cause} 期望="${capText(error.expected, 80)}" 实际="${capText(error.actual, 80)}"`;
    const detail = `${origin}：${diag}`;
    this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'prefix-broken', detail });
    this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'prefix-broken', cause, index: error.index, stablePrefixLen: error.stablePrefixLen, expected: capText(error.expected, 80), actual: capText(error.actual, 80), turn, step });
    this.#warn(`P0-6 前缀破坏（fail-closed，拒绝发送不做静默修复）：${detail}`, error);
    // receipt 最小对账——pending 意图一律标 unknown（不重放、不声称回滚）。
    this.#reconcilePendingIntents('prefix-broken');
    return detail;
  }

  // ------------------------------------------------------ 0.6.0 请求装配（RA-1/RA-4/RA-5）

  /**
   * RA-1/RA-4：把当前渲染状态投影成 AssemblyPlan（kernel/assembly.ts 纯函数）。
   * 返回的 messages 就是本请求要发送的内容；同一状态连续投影逐字节一致。
   *  - 首请求（本任务第 1 个请求）不声明工具（RA-3：0 schema）；
   *  - 预算超限 → 'budget'（调用方 fail-closed，0 发送）；
   *  - 投影异常 → 回退 host（RA-5），本会话固定 host。
   */
  #projectAssembly(turn: number, step: number):
    | { kind: 'plan'; messages: RenderMessage[]; tailLen: number }
    | { kind: 'budget'; detail: string }
    | { kind: 'host' } {
    try {
      if (this.#cfg.assemblyFaultInject?.project === true) throw new Error('装配投影注入失败（assemblyFaultInject.project）');
      const snap = this.#renderer.assemblySnapshot();
      // 0.8.2：plan 投影是纯文本契约，无法携带图片/文件块；含附件时回退 host 装配。
      if (snap.append.some((b) => (b.media?.length ?? 0) > 0)) {
        this.#assemblyFallback('附件消息需要宿主装配（plan 投影仅支持文本）');
        this.#lastRequest = null;
        return { kind: 'host' };
      }
      const firstRequest = this.#taskRequestCount === 0;
      const surface = this.#currentSurface;
      const decls: AssemblyToolDecl[] | null = this.#cfg.nativeTools && !firstRequest && surface !== undefined && surface.schemas.length > 0
        // 0.6.0 复查修复（同 assemblyDryRun）：先按名字典序排序、再截断（assembly.ts 契约）。
        ? [...surface.schemas]
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .slice(0, MAX_DECLARED_TOOLS)
            .map((d) => ({ name: d.name, description: d.description, parameters: d.parameters }))
        : null;
      const asRole = (role: string): 'system' | 'user' | 'assistant' => (role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user');
      const tail = snap.tail.map((b) => ({ role: asRole(b.role), content: b.content }));
      const history = snap.append.map((b) => ({
        role: asRole(b.role),
        content: b.content,
        ...(b.source === undefined ? {} : { source: b.source }),
      }));
      const configuredMaxInput = this.effectiveLimits().maxInputTokens;
      const budgetLimit = this.#cfg.governance.enabled && this.#cfg.surfaceCompaction
        ? resolveRuntimeWindow({ model: this.#cfg.model, configuredMaxInput,
          highWater: this.#effectiveWatermarks().highWater, governance: this.#cfg.governance }).maxInput
        : configuredMaxInput;
      const plan = projectAssembly({
        channel: snap.parts.system,
        protocol: snap.parts.protocol,
        // 契约：system 的 tools 块是**说明文本**（恒定）；声明面只进请求的 tools 字段。
        // 两者混用会让"首请求 0 schema、后续声明 ≤7"改动 system 前缀 → 每次都被前缀断言拦下。
        toolsBlock: snap.parts.toolSchemas,
        tools: decls,
        invariants: snap.parts.invariants,
        // state 块留空：本插件的"状态"（计划差分 / 句柄目录增量 / 观测事实）走追加区与
        // 易变尾块——那是与 host 模式**同一份事实来源**。把它再抄进 system 会让 system
        // 每回合变化，直接击穿前缀缓存（§4.5 A3 的反面）。
        state: '',
        history,
        tail,
        reasoning: this.#cfg.reasoningStrategy,
        budgetLimit,
      });
      this.#lastPlan = plan;
      if (plan.budget.overBy > 0) {
        const detail = budgetRefusal(plan);
        const contributions = budgetContributions(plan, { maxItems: 5 });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'assembly-budget', detail: `${plan.budget.estimatedInputTokens}t > ${plan.budget.limit}t（超出 ${plan.budget.overBy}）` });
        this.#ledgerWrite('plugin:tf-agent/fault', {
          fault: 'assembly-budget', turn, step,
          estimated: plan.budget.estimatedInputTokens, limit: plan.budget.limit, overBy: plan.budget.overBy,
          contributions: contributions.map((c) => ({ label: c.label, tokens: c.tokens })),
        });
        return { kind: 'budget', detail };
      }
      const messages: RenderMessage[] = plan.messages.map((m) => ({
        role: asRole(m.role),
        content: m.content,
        ...(m.source === undefined ? {} : { source: m.source as RenderMessage['source'] }),
      }));
      return { kind: 'plan', messages, tailLen: tail.length };
    } catch (error) {
      this.#assemblyFallback(`投影异常：${error instanceof Error ? error.message : String(error)}`);
      // 本请求改用 host 内容发送：旧（plan）基线不再适用，否则会误报一次前缀破坏。
      this.#lastRequest = null;
      return { kind: 'host' };
    }
  }

  /** RA-5：回退到 host 路径（本会话固定），事件落 records + 台账（可检索）。 */
  #assemblyFallback(reason: string): void {
    if (this.#cfg.assemblyPolicy === 'host') return;
    this.#cfg.assemblyPolicy = 'host';
    this.#assemblyFallbacks += 1;
    this.#assemblyFallbackReason = reason;
    this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'assembly-fallback', detail: capText(reason, 200) });
    this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'assembly-fallback', reason: capText(reason, 200), fallbacks: this.#assemblyFallbacks });
    this.#warn(`RA-5 装配回退：plan → host（${capText(reason, 160)}）`);
  }

  /**
   * 0.6.0：前缀 fail-closed 后同轮自动续跑——不要求用户再发一条消息。
   * 失败已经记账并完成 pending 对账；这里只做三件事：重置渲染器与 wire 基线、写入
   * 一条模型可见的恢复事实、把同一回合推进到下一请求。每回合有上限，耗尽后走中止说明。
   */
  #tryPrefixAutoContinue(turn: number, step: number, detail: string): boolean {
    if (this.#cfg.autoContinueOnPrefixFail !== true) return false;
    if (this.#prefixAutoContinues >= MAX_PREFIX_AUTO_CONTINUES) {
      const exhausted = '前缀恢复失败，本回合已中止。';
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'prefix-auto-exhausted', detail: exhausted });
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'prefix-auto-exhausted', turn, step, attempts: this.#prefixAutoContinues, detail: capText(detail, 200),
      });
      return false;
    }
    this.#prefixAutoContinues += 1;
    try {
      // rebase 是唯一被允许的改写口：重置稳定段基线，下一次 render 不会再次撞同一条断言。
      this.#renderer.rebase({ reason: `前缀失败自动续跑（第 ${this.#prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次）` });
      markPlannedRebase(this.#sessionId);
    } catch (error) {
      // 换基失败 = 续跑不可能发生：必须留痕（否则"为什么没续跑"在台账里查不到）。
      const detail = error instanceof Error ? error.message : String(error);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'prefix-auto-rebase-failed', detail: capText(detail, 200) });
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'prefix-auto-rebase-failed', turn, step, attempt: this.#prefixAutoContinues, detail: capText(detail, 200) });
      this.#warn('前缀失败自动续跑：上下文换基失败', error);
      return false;
    }
    // wire 承诺基线一并重置——本次失败的那份 next 不发送，下一次是新时代第一条。
    this.#lastRequest = null;
    this.#resetSeq += 1;
    this.#resetCause = 'prefix-auto-continue';
    const recovery = [
      contextRebasedLine('prefix-auto-continue'),
      `[tf-stream:prefix-recovered] 上一请求未发送（前缀校验失败：${capText(detail, 200)}）。`,
      `已自动重建上下文基线（第 ${this.#prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次），不需要用户操作。`,
      '已记账的副作用意图标记为 unknown（未确认执行），不要假设它们成功；已确认成功的命令不要重复；',
      '继续完成原任务；需要原文时用 tf-peek 按句柄取回。',
    ].join('\n');
    this.#renderer.appendHistory({ role: 'user', content: recovery });
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'fault', fault: 'prefix-auto-continue',
      detail: `第 ${this.#prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次：${capText(detail, 160)}`,
    });
    this.#ledgerWrite('plugin:tf-agent/fault', {
      fault: 'prefix-auto-continue', turn, step, attempt: this.#prefixAutoContinues,
      maxAttempts: MAX_PREFIX_AUTO_CONTINUES, cause: 'prefix-broken', detail: capText(detail, 200),
    });
    return true;
  }

  // --------------------------------------------------- 0.6.0 TF-PEEK（PE-1/PE-3）

  // Derive candidate line numbers only from an already observed, exact file snapshot.
  // Never perform an edit, broaden replacement scope, or copy source into the fault log.
  #editConflictHint(cmd: TfCommand, count: number): string {
    const hint = '请把目标位置独有的上下文同时保留在 OLD 和 NEW 中，只替换目标位置。';
    const old = splitEditBody(cmd.body ?? '')?.old;
    const raw = cmd.attrs['path'];
    if (!raw || !old || count < 2 || count > 64) return hint;
    const path = this.#files.resolvePath(raw);
    for (const id of [...this.#turnCommandIds].reverse()) {
      const prior = this.#commands.get(id);
      if (prior?.status !== 'ok' || !prior.handle || prior.cmd.name !== 'tf-read') continue;
      const binding = this.#obs.fileBindingOf(prior.handle);
      if (!binding || binding.path !== path) continue;
      if (!binding.sha16 || this.#staleGuard(prior.handle)) break;
      const text = this.#obs.contentOf(prior.handle);
      if (!text || Buffer.byteLength(text) !== binding.size ||
          createHash('sha256').update(text).digest('hex').slice(0, 16) !== binding.sha16) break;
      const lines: number[] = [];
      let line = 1, start = 0;
      while (lines.length <= count) {
        const pos = text.indexOf(old, start);
        if (pos < 0) break;
        for (; start < pos; start++) if (text[start] === '\n') line++;
        lines.push(line);
        const end = pos + old.length;
        for (; start < end; start++) if (text[start] === '\n') line++;
      }
      if (lines.length !== count) break;
      return '最近读取快照中的候选起始行：' + lines.slice(0, 6).join(', ')
        + (lines.length > 6 ? ' 等' : '') + '。' + hint;
    }
    return hint;
  }

  /** PE-3：登记 tf-read 句柄的文件快照。stat 失败（宿主沙箱/虚拟路径）不登记——
   *  peek 端只在有快照时校验（fail-open：不因为拿不到 stat 就拒绝取回）。 */
  #registerFileBinding(cmd: TfCommand, handle: string | null): void {
    if (handle === null) return;
    const raw = cmd.attrs['path'] ?? '';
    if (raw === '') return;
    try {
      const abs = this.#files.resolvePath(raw);
      const info = statSync(abs);
      if (!info.isFile()) return;
      // v0.6.6 数据新鲜度：登记时算一次 sha16（≤1MiB；走 #diskShaCache，同文件不重复读）。
      // 拿不到（密钥/超大/IO 失败）就不写——[stale] 行降级为只报 mtime/size，不编造哈希。
      const detailed = info.size > 0 && info.size <= BINDING_SHA_MAX_BYTES
        ? this.#diskSha16Detailed(abs, BINDING_SHA_MAX_BYTES)
        : { sha: null as string | null };
      this.#obs.registerFileBinding(handle, {
        path: abs,
        mtimeMs: info.mtimeMs,
        size: info.size,
        ...(detailed.sha === null ? {} : { sha16: detailed.sha }),
      });
    } catch (error) {
      this.#warn(`PE-3 文件快照登记失败（${raw}）：peek 不做 stat 校验（fail-open）`, error);
    }
  }

  // ---------------- 0.5.4-P8 批次二（H2-⑥）：内容寻址（expect_sha / tf-verify / 状态块）

  /**
   * 磁盘内容 sha256 前 16 位（相对路径按 #fileRoot 解析；缺失 / 非文件 / 超大 → null，
   * 不编造哈希——与事实读取面同口径）。哈希源复用 node:crypto sha256（不重写第二份哈希）。
   *
   * S3-11（P8-r1）：与 tf-read 同闸——密钥路径**不**算哈希（此前状态块/expect_sha 会对
   * .env 之类的文件照样算摘要并把 sha 露进模型可见块；allowSensitivePaths !== true 时跳过，
   * 记 skipped-secret 台账）。
   * S3-4（P8-r1）：按 path + mtime + size 缓存（#diskShaCache）——压缩边界的 64 行状态块
   * 不再每次同步读满 ≤8MB × 64 个文件。
   */
  #diskSha16(rawPath: string): string | null {
    const detailed = this.#diskSha16Detailed(rawPath);
    return detailed.sha;
  }

  #diskSha16Detailed(
    rawPath: string,
    maxBytes = EXPECT_SHA_READ_CAP,
  ): { sha: string | null; reason?: 'secret' | 'missing' | 'too-large' | 'io-error'; size?: number } {
    try {
      const abs = this.#files.resolvePath(rawPath);
      if (this.#configRef.allowSensitivePaths !== true && isSecretPath(abs)) {
        // S3-11：密钥路径不计算、不暴露内容指纹（与 tf-read 同一套 isSecretPath）。
        this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'disk-sha', event: 'skipped-secret', path: rawPath });
        return { sha: null, reason: 'secret' };
      }
      const info = statSync(abs);
      if (!info.isFile()) return { sha: null, reason: 'missing' };
      if (info.size > maxBytes) return { sha: null, reason: 'too-large', size: info.size };
      const cached = this.#diskShaCache.get(abs);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return { sha: cached.sha };
      }
      const buf = readFileSync(abs);
      const sha = createHash('sha256').update(buf).digest('hex').slice(0, 16);
      this.#diskShaCache.set(abs, { mtimeMs: info.mtimeMs, size: info.size, sha });
      if (this.#diskShaCache.size > DISK_SHA_CACHE_MAX) {
        const oldest = this.#diskShaCache.keys().next();
        if (!oldest.done) this.#diskShaCache.delete(oldest.value);
      }
      return { sha };
    } catch {
      return { sha: null, reason: 'missing' };
    }
  }

  /**
   * expect_sha 的判定源（内容指纹口径，16-hex）：tf-read = 磁盘文件；tf-peek = 句柄原文
   * （obs 存储——与注入面同源，模型声明"我以为的内容"对照的就是它将看到的内容）。
   */
  #contentSha16For(cmd: TfCommand): string | null {
    if (cmd.name === 'tf-read') return this.#diskSha16(cmd.attrs['path'] ?? '');
    const handle = cmd.attrs['handle'] ?? '';
    if (handle === '') return null;
    for (const h of this.#obs.resolveHandleRef(handle)) {
      const content = this.#obs.contentOf(h);
      if (content !== null) return contentFingerprint(content);
    }
    return null;
  }

  /**
   * 0.5.4 调整批次：expect_sha 目标内容的**字节数**（大小门控判据）。
   * tf-read = 磁盘文件 stat 大小；tf-peek = 句柄原文 UTF-8 字节。null = 不可得
   * （缺失 / 非文件 / 超大 / 密钥路径无句柄）——此时维持既有行为（尝试匹配，失配即全文）。
   */
  #contentBytesFor(cmd: TfCommand): number | null {
    if (cmd.name === 'tf-read') {
      const raw = cmd.attrs['path'] ?? '';
      if (raw === '') return null;
      try {
        const abs = this.#files.resolvePath(raw);
        if (this.#configRef.allowSensitivePaths !== true && isSecretPath(abs)) return null;
        const info = statSync(abs);
        if (!info.isFile() || info.size > EXPECT_SHA_READ_CAP) return null;
        return info.size;
      } catch {
        return null;
      }
    }
    const handle = cmd.attrs['handle'] ?? '';
    if (handle === '') return null;
    for (const h of this.#obs.resolveHandleRef(handle)) {
      const content = this.#obs.contentOf(h);
      if (content !== null) return Buffer.byteLength(content, 'utf8');
    }
    return null;
  }

  /**
   * S3-10（P8-r1）：expect_sha 回执路径的**真实句柄**。
   *  - tf-peek：声明的句柄本身就是取回地址（原样回显）；
   *  - tf-read：登记一次 obs 观测（内容来自磁盘、≤1MB、非二进制）→ 取句柄，回执里的
   *    `tf-peek handle="…"` 才有可执行地址。拿不到（过大/二进制/读失败）返回 ''，回执文案
   *    如实说明"未登记句柄"。
   */
  #receiptObservationHandle(cmd: TfCommand, expectSha: string): string {
    if (cmd.name === 'tf-peek') return cmd.attrs['handle'] ?? '';
    const raw = cmd.attrs['path'] ?? '';
    if (raw === '') return '';
    let text: string;
    try {
      const abs = this.#files.resolvePath(raw);
      const info = statSync(abs);
      if (!info.isFile() || info.size > CONTENT_STATE_MAX_FILE_BYTES) return '';
      const buf = readFileSync(abs);
      if (buf.includes(0)) return ''; // 二进制：不登记（取回也是乱码，指引无意义）
      text = buf.toString('utf8');
    } catch {
      return '';
    }
    const observation = this.#obs.observe({
      tool: 'tf-read',
      ok: true,
      key: `receipt:${raw}:${expectSha}`,
      content: text,
      callId: cmd.id,
    });
    const handle = observation.handle ?? '';
    if (handle !== '') this.#registerFileBinding(cmd, handle);
    return handle;
  }

  /**
   * 压缩边界 durable 重放块（H2-⑥c + H2-⑨）：内容状态块 + 最近笔记块。
   * 只在 dropAppendHead / rebase 之后、下一请求 render 之前调用（durable 前缀一部分，
   * appendHistory 只追加——前缀不变量不破）。空条目不产生块（前缀逐字节不变）。
   */
  #appendDurableReplayBlocks(): void {
    // H2-⑥(c)：内容状态块（path → 当前 sha → 句柄，最近优先，上限 64 行）。
    // 哈希源 = 磁盘现状（tf-verify / expect_sha 同一口径）；句柄 = 该路径最近一次登记的观测。
    // S2-2（P8-r1）：与上次重放内容**相同则跳过**（连续压缩且文件未变 → 不重复追加；
    //   条目集变化/内容更新才重放）。S2-3（P8-r1）：path 渲染前归一到 projectDir 相对
    //   （与 tf-verify / tf-read 入参同口径；盘符/绝对前缀不进模型可见块）。
    if (this.#cfg.contentIdentity.enabled) {
      const entries: ContentStateEntry[] = [];
      // S3-4：单文件 > 1MB 不进状态块（同步读大文件会卡事件循环；跳过并记账，不静默）。
      // 哈希侧另有 path+mtime+size 缓存（#diskSha16Detailed），同文件跨边界不重复读。
      // P8-r3（S3-9）：单文件门之外再加**总字节上限**——64 条 × 1MB 的同步读同样是秒级卡顿；
      // 累计超过 CONTENT_STATE_TOTAL_BYTES 即停止（记账 skipped-byte-budget，不静默）。
      let skippedTooLarge = 0;
      let skippedByBudget = 0;
      let totalBytes = 0;
      for (const e of this.#obs.contentIdentityEntries(CONTENT_STATE_MAX_LINES)) {
        let size = 0;
        try {
          const info = statSync(e.path);
          size = info.size;
        } catch {
          continue; // 文件已消失：不进状态块（不编造哈希）
        }
        if (totalBytes + size > CONTENT_STATE_TOTAL_BYTES) {
          skippedByBudget += 1;
          continue;
        }
        totalBytes += size;
        const detailed = this.#diskSha16Detailed(e.path, CONTENT_STATE_MAX_FILE_BYTES);
        if (detailed.reason === 'too-large') {
          skippedTooLarge += 1;
          continue;
        }
        if (detailed.sha === null) continue; // 密钥路径：不进状态块（不编造哈希）
        entries.push({ path: this.#prefetchRelPathOf(e.path), sha: detailed.sha, handle: e.handle });
      }
      if (skippedTooLarge > 0) {
        this.#ledgerWrite('plugin:tf-agent/cache', {
          cause: 'content-state-replay', event: 'skipped-too-large', files: skippedTooLarge,
          maxBytes: CONTENT_STATE_MAX_FILE_BYTES,
        });
      }
      if (skippedByBudget > 0) {
        this.#ledgerWrite('plugin:tf-agent/cache', {
          cause: 'content-state-replay', event: 'skipped-byte-budget', files: skippedByBudget,
          totalBytes, maxTotalBytes: CONTENT_STATE_TOTAL_BYTES,
        });
      }
      const block = renderContentStateBlock(entries);
      const fingerprint = block === null ? null : contentFingerprint(block);
      if (block !== null && fingerprint !== this.#lastContentStateReplay) {
        this.#lastContentStateReplay = fingerprint;
        this.#renderer.appendHistory({ role: 'user', content: block });
        this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'content-state-replay', paths: entries.length });
      } else if (block !== null) {
        // 跳过也必须可复核（不静默）：事实是"状态未变，已在上次块中"。
        this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'content-state-replay', event: 'skipped-unchanged', paths: entries.length });
      }
    }
    // H2-⑨：最近 N 条笔记以紧凑块保留进 durable 区（检索索引——「哪一轮知道什么」）。
    // S2-2（P8-r1）：条目集（轮次+内容）未变则不重复重放。
    if (this.#noteSectionOn() && this.#noteLog.length > 0) {
      const recent = this.#noteLog.slice(-this.#cfg.noteLog.keepRecent);
      const lines = recent.map((n) => `t${n.turn}s${n.step}: ${n.text}`);
      const fingerprint = contentFingerprint(lines.join('\n'));
      if (fingerprint !== this.#lastNotesReplay) {
        this.#lastNotesReplay = fingerprint;
        const block = ['[tf-stream:notes] 压缩前最近笔记（轮次:内容；供检索，非命令）', ...lines].join('\n');
        this.#renderer.appendHistory({ role: 'user', content: block });
        this.#ledgerWrite('plugin:tf-agent/note', { event: 'compacted', kept: lines.length, total: this.#noteLog.length });
      } else {
        this.#ledgerWrite('plugin:tf-agent/note', { event: 'compacted-skipped-unchanged', kept: lines.length, total: this.#noteLog.length });
      }
    }
  }

  /**
   * S2-14（P8-r1）：分支 expect 的受预算正则匹配（按行求值 + 行截断 + 总行数上限）。
   * 超预算 → 结构化失败（调用方按 tf-on-refused 处理，不当作"不匹配"静默跳过）。
   */
  #matchBranchExpect(source: string, content: string): { ok: true; hit: boolean } | { ok: false; reason: string } {
    // P8-r2（S3-11）：`re:` 空源 = 空正则（匹配一切）——不是证据，按空 expect 同口径结构化拒绝。
    if (source.trim() === '') {
      return { ok: false, reason: 'expect 的 re: 正则源为空（空正则匹配一切，不能作为分支条件；请写具体模式或改用子串 expect）' };
    }
    const verdict = testTextBudgeted(content, source, '');
    return verdict.ok ? verdict : { ok: false, reason: verdict.reason };
  }

  /**
   * P8-r1（S2-2 补强）：压缩/段边界把上次重放的 durable 块丢出上下文时，作废指纹——
   * 否则"内容未变 → 跳过重放"会让状态块/笔记块从模型视图里彻底消失（事实不再可见）。
   */
  #forgetDurableReplayIfDropped(dropped: readonly string[]): void {
    if (dropped.length === 0) return;
    if (this.#lastContentStateReplay !== null && dropped.some((t) => t.startsWith('[tf-stream:content-state]'))) {
      this.#lastContentStateReplay = null;
    }
    if (this.#lastNotesReplay !== null && dropped.some((t) => t.startsWith('[tf-stream:notes]'))) {
      this.#lastNotesReplay = null;
    }
  }

  /**
   * P8-r3（结构件 A）+ 0.5.4 调整批次（L1 auto）：noteLog 两轴的单点判定。
   *  - `capture`：捕获（台账 + 清单）——'auto' = 本会话首次压缩边界后才开；
   *    `noteLog.enabled:false` 仍是总开关（既有回退语义）。
   *  - `section`：协议段 + durable 重放——'auto' 同上；显式 false 时只捕获不上协议/重放。
   *  auto 判据：`#compactionCount > 0`（R3 结构件 A 的无条件压缩计数；压缩/段边界都推进）。
   *  短任务（从未压缩）→ 全关：协议不追加 notes 段、零捕获、零台账（零税）。
   */
  #noteCaptureOn(): boolean {
    const axis = this.#cfg.noteLog.capture;
    return this.#cfg.noteLog.enabled && (axis === 'auto' ? this.#compactionCount > 0 : axis);
  }

  #noteSectionOn(): boolean {
    const axis = this.#cfg.noteLog.section;
    return this.#cfg.noteLog.enabled && (axis === 'auto' ? this.#compactionCount > 0 : axis);
  }

  /**
   * 0.5.4 调整批次：assembleChannelTexts 的 cfg 投影（noteLog.section 已按 auto 解析为布尔）。
   * 构造期 #compactionCount=0 → auto 解析为 false（不追加 notes 段）；压缩后换基时再解析。
   */
  #composeCfg(): Parameters<typeof composeChannelTexts>[2] {
    return {
      codeEnabled: this.#cfg.codeEnabled,
      callCommand: this.#cfg.callCommand,
      nativeTools: this.#cfg.nativeTools,
      enablePlan: this.#cfg.enablePlan,
      toolsHint: this.#cfg.toolsHint,
      shellTool: this.#cfg.shellTool,
      noteLog: { enabled: this.#cfg.noteLog.enabled, section: this.#noteSectionOn() },
      contentIdentity: { enabled: this.#cfg.contentIdentity.enabled },
    };
  }

  /**
   * 0.5.4 调整批次（L1 auto）：首次压缩边界后把 notes 段加进稳定前缀。
   *
   * 稳定前缀构造期冻结，唯一合法改写口是 rebase（§8.3 计划性换基）——压缩路径本身已在
   * 同一调用里 rebase，这里只额外提供 protocol 段（不产生第二次换基）。返回 undefined =
   * 无需改写（非 auto / 非首次 / 已开），调用方保持现状字节。
   */
  #noteSectionAutoProtocol(): string | undefined {
    if (!this.#cfg.noteLog.enabled || this.#cfg.noteLog.section !== 'auto') return undefined;
    if (this.#compactionCount !== 1) return undefined; // 只在首次压缩边界那一次开
    const texts = composeChannelTexts(this.#channel, this.#codeSource, this.#composeCfg(), this.#protocolConfig(), this.#ptcDescriptor);
    this.#ledgerWrite('plugin:tf-agent/note', {
      event: 'auto-section-on', compactionCount: this.#compactionCount, capture: this.#cfg.noteLog.capture,
    });
    return texts.protocol;
  }

  /**
   * H2-⑨：捕获正文尾部的 [note: ...] 行（流末调用；不进命令流、不算命令）。
   * P8-r3：捕获轴（capture）——section 关掉时仍捕获（只是不上协议/不重放）。
   * 台账 plugin:tf-agent/note 附轮次号。
   */
  #captureNotes(turn: number, step: number): void {
    if (!this.#noteCaptureOn()) return;
    const m = /\[note: ([^\]\n]{1,120})\]\s*$/.exec(this.#live.prose);
    if (m === null) return;
    // S3-5（P8-r1）：笔记正文是模型 prose，可能夹带密钥——台账与内存清单都过 redactSecrets
    //（不变量 6：所有模型可见输出/台账过脱敏；此前台账原文直写，是唯一不过脱敏的正文面）。
    const text = redactSecrets(m[1]!.trim());
    if (text === '') return;
    this.#noteLog.push({ turn, step, text });
    if (this.#noteLog.length > NOTE_LOG_MAX) this.#noteLog.shift();
    this.#ledgerWrite('plugin:tf-agent/note', { turn, step, chars: text.length, text });
  }

  /**
   * H2-⑩：barrier 结果落定后的分支预写（形态 B）。口径（主控已定）：
   *  - expect 匹配（子串或 re: 正则）→ 分支体命令由 harness 权威执行（走 #onCommand 正常
   *    派发/账本/脱敏/写序——模型手笔、机器可审计，绝不伪造）；
   *  - 不匹配 / barrier 失败 → 分支体丢弃、照常边界回灌（fail-safe）；
   *  - 嵌套或解析失败时整体拒绝，避免执行不完整的分支。
   *  branchPrewrite=false → tf-on 忽略 + 告警（不执行、不注入）。
   */
  async #maybeRunBranchPrewrite(rec: CommandRecord, turn: number, step: number): Promise<void> {
    const cmd = rec.cmd;
    if (cmd.on === undefined) return;
    if (cmd.name !== 'tf-bash' && cmd.name !== 'tf-code') return;
    // S2-5（P8-r1）：幂等闸——同一条命令的分支预写只处理一次。settle 钩子与晚到补跑
    // 都可能到达这里；二次触发只记 tf-on-late（不重复执行分支，不重复记账 attached）。
    if (rec.branchHandled === true) {
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-late', reason: 'already-handled' });
      return;
    }
    rec.branchHandled = true;
    if (!this.#cfg.branchPrewrite.enabled) {
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-ignored', reason: 'branchPrewrite-disabled' });
      this.#warn(`[stream-loop] tf-on 分支段已忽略（branchPrewrite 未启用）：${cmd.id}`);
      return;
    }
    if (rec.status !== 'ok') {
      // fail-safe：barrier 失败时分支体一律丢弃（不做谓词判定——失败结果不预写）。
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-skip', reason: 'barrier-failed' });
      return;
    }
    // P8-r2（S3-10）：expect 匹配用**未截断原文**（obs 观测正文——注入面才截断/head 投影）；
    // 仅在观测正文不可得时退回 rec.output（此时可能已被 codeLoop head 截断，显式记台账，
    // 不让"截断导致静默 miss"）。
    const obsHandle = rec.observation?.handle ?? null;
    const obsText = obsHandle !== null ? this.#obs.contentOf(obsHandle) : null;
    const content = obsText ?? rec.output ?? '';
    if (obsText === null && rec.output !== undefined && rec.output.includes('（内环投影：')) {
      this.#ledgerWrite('plugin:tf-agent/command', {
        cmdId: cmd.id, name: cmd.name, kind: 'tf-on-expect-truncated', chars: rec.output.length,
      });
    }
    let matched = false;
    if (cmd.on.expect.startsWith('re:')) {
      // S2-14（P8-r1）：分支 expect 也是模型可控正则——过预算（源长/嵌套量词/输入按行截断/
      // 总行数上限）；超限按结构化拒绝（fail-closed，不当作不匹配静默跳过）。
      const verdict = this.#matchBranchExpect(cmd.on.expect.slice(3), content);
      if (!verdict.ok) {
        this.#branchRefusals.push({ cmdId: cmd.id, reason: `branch-bad-expect-regex: ${verdict.reason}` });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-refused', reason: 'bad-expect-regex', detail: verdict.reason.slice(0, 200) });
        return;
      }
      matched = verdict.hit;
    } else {
      matched = content.includes(cmd.on.expect);
    }
    if (!matched) {
      // 不匹配 → 分支体丢弃、照常边界回灌（无执行、无额外注入——fail-safe）。
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-skip', reason: 'expect-miss', expect: cmd.on.expect.slice(0, 80) });
      return;
    }
    // 0.5.4 调整批次（形态 B 分支体限长）：解析/执行前统计分支体字符数（tf-on 段正文 =
    // 所有分支命令正文的拼接）。> 500 → 结构化拒绝 `branch-body-too-large`：不执行、不部分
    // 执行、[tf-stream:error] 可见并附实际长度。分支体只适合短动作——大段写文件请直接声明
    //（写正文留在主线里可审计，也不会被当作"预写"绕过模型亲见结果）。
    const branchBodyChars = cmd.on.body.length;
    if (branchBodyChars > BRANCH_MAX_BODY_CHARS) {
      this.#branchRefusals.push({
        cmdId: cmd.id,
        reason: `branch-body-too-large: 分支体 ${branchBodyChars} 字符 > ${BRANCH_MAX_BODY_CHARS}（分支体只适合短动作；大段写文件请直接在主线声明）`,
      });
      this.#ledgerWrite('plugin:tf-agent/command', {
        cmdId: cmd.id, name: cmd.name, kind: 'tf-on-refused', reason: 'body-too-large',
        chars: branchBodyChars, max: BRANCH_MAX_BODY_CHARS,
      });
      return;
    }
    // 解析分支体（独立 parser 实例；分支体是 tf-* 命令文本）。S2-7：分支体内**一律**
    // 禁嵌套 tf-on（分支体只承载"确定性命令"，再嵌分支 = 谓词套谓词，深度无护栏且失败面
    // 不可枚举）。tf-on 无深度配对语义（第一个 </tf-on> 即收口），嵌套段在外层只能表现为
    // "半截 span"——所以以 **parser 产出的 `on` 事件**为唯一判据（P8-r2/S3-9：不再用原文
    // 正则扫 `<tf-on`——分支体正文里出现这串字面量（如 echo 文本、字符串常量）会被误拒）。
    const branchParser = new TfStreamParser({ branchPrewrite: true });
    const events = [...branchParser.feed(cmd.on.body), ...branchParser.end()];
    const branchCmds: TfCommand[] = [];
    let parseError: string | null = null;
    let nestedOn = false;
    for (const ev of events) {
      if (ev.type === 'command') { branchCmds.push(ev.command); continue; }
      if (ev.type === 'text' || ev.type === 'done') continue; // 分支体内的散文/空白不是命令
      if (ev.type === 'on') { nestedOn = true; continue; }
      // P8-r2（S3-9）：parser 把"命令体位置的完整 tf-on 段"以 malformed(unexpected-body)
      // 报出（raw 就是该段）——这是嵌套的结构证据（分支体内的 tf-on 无合法位置）。
      // 只判 parser 已识别出的段起点，不扫原文里的任意字面量。
      if (ev.type === 'malformed' && /^\s*<tf-on(?=[\s/>])/.test(ev.raw)) { nestedOn = true; continue; }
      // S2-6（P8-r1）：任何非 command 事件（malformed / truncated / cycle）→ **整体拒绝**，
      // 不部分执行。此前只认 malformed：截断的分支体（半截命令）与依赖环会被静默忽略，
      // 已解析出的前几条命令照常执行 —— 半截分支被执行比不执行更危险。
      parseError ??= `${ev.type}:${'reason' in ev ? ev.reason : 'cycle' in ev ? ev.cycle.join('->') : 'unknown'}`;
    }
    if (nestedOn || branchCmds.some((c) => c.on !== undefined)) {
      this.#branchRefusals.push({ cmdId: cmd.id, reason: 'branch-nested-on: 分支体内不得再声明 tf-on（嵌套分支无深度护栏，整体拒绝、零执行）' });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-refused', reason: 'nested-on' });
      return;
    }
    if (parseError !== null) {
      this.#branchRefusals.push({ cmdId: cmd.id, reason: `branch-parse-error: ${parseError}` });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-refused', reason: 'parse-error', detail: parseError.slice(0, 120) });
      return;
    }
    if (branchCmds.length === 0) {
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-skip', reason: 'empty-branch' });
      return;
    }
    // expect 命中 → 分支命令真实执行（正常命令派发/账本/写序；id = <barrier id>#on<n>，
    // 与重试/批 op 的 id 后缀同构，不撞号）。无额外模型请求：分支命令在本边界内落定，
    // delayed 写成功零回执、失败走既有失败可见路径（不变量 3）。
    this.#ledgerWrite('plugin:tf-agent/command', {
      cmdId: cmd.id, name: cmd.name, kind: 'tf-on-run', expect: cmd.on.expect.slice(0, 80),
      commands: branchCmds.map((c) => c.name),
    });
    for (let i = 0; i < branchCmds.length; i++) {
      const bc = branchCmds[i]!;
      const branch: TfCommand = {
        name: bc.name,
        id: `${cmd.id}#on${i + 1}`,
        attrs: bc.attrs,
        ...(bc.body !== undefined ? { body: bc.body } : {}),
        ...(bc.on !== undefined ? { on: bc.on } : {}),
        depends_on: [],
        seq: 0,
      };
      // P8-r2（S2-5）：分支命令**继承 barrier 的 streamSeq 序位**（+ 小数偏移保持分支内
      // 顺序），且必须在登记时（#onCommand 内 → #dispatchReady 之前）就生效——否则同一次
      // 派发循环里后续读先看到"没有待写"，读仍可能先于分支写（不变量 2 破）。
      this.#onCommand(
        branch, turn, step,
        rec.streamSeq === undefined ? undefined : rec.streamSeq + (i + 1) * 0.001,
      );
    }
  }

  /**
   * H2-⑦：本请求的工具定义按需展开（nativeTools 通道；默认关 = 逐字节现状）。
   * 返回进请求的 tools 数组（full 模式 = 原数组）与索引行（index 模式；进易变尾）。
   */
  #toolIndexForWire(schemas: readonly unknown[]): { tools: readonly unknown[] | undefined; indexLine: string | null } {
    if (!this.#cfg.toolIndexing.enabled || !this.#cfg.nativeTools) return { tools: schemas, indexLine: null };
    const plan = planToolIndex(schemas as ToolDeclLike[], [...this.#toolIndexRevealed], this.#cfg.toolIndexing);
    if (plan.mode === 'full') return { tools: schemas, indexLine: null };
    // S2-15（P8-r1）：kept 为空（还没有任何工具被 tf-call 声明使用过）→ **不传 tools 字段**。
    // `tools: []` 会被宿主 400（请求体校验要求非空数组），而索引行仍然要进尾块（否则模型
    // 无法得知有哪些工具可声明）。调用点的 spread 条件同时管住 toolChoice（不传 tools 就不传）。
    return { tools: plan.schemas.length === 0 ? undefined : plan.schemas, indexLine: plan.indexLine };
  }

  loadChangeReceipts(entries: readonly ChangeEntry[]): { loaded: number; rejected: number } {
    return this.#changes.load(entries);
  }

  /** PE-3：取回前的 stat 校验。返回 null = 未变更（或该句柄无文件绑定）；否则返回
   *  `[stale]` 一行——调用方必须把它当作**取回结果**，不得再返回旧文。
   *
   *  v0.6.6 数据新鲜度：先查写后 tombstone（path 纪元）——插件写过该路径就判 stale，
   *  不依赖 mtime/size 是否变化，也不依赖绑定是否还在 512 条表内；stat 只用于补当前
   *  mtime/size/sha 证据。stat 失败（文件已删）仍按 stale 处理。 */
  #staleGuard(handle: string): { binding: FileBinding; line: string } | null {
    const binding = this.#obs.fileBindingOf(handle);
    const invalidatedPath = this.#obs.invalidatedPathOf(handle);
    const path = invalidatedPath ?? binding?.path;
    if (path === undefined) return null;
    let stat: { mtimeMs: number; size: number } | null = null;
    try {
      const info = statSync(path);
      if (!info.isFile()) throw new Error('not a file');
      stat = { mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      stat = null;
    }
    const effective: FileBinding = binding ?? {
      path,
      mtimeMs: 0,
      size: 0,
    };
    // 判定只看 tombstone / mtime / size / 缺失——正常取回不读盘算哈希。
    const stale = invalidatedPath !== null || stat === null || isBindingStale(effective, stat);
    if (!stale) return null;
    // 已经 stale 才补当前 sha（≤1MiB；[stale] 行给"登记 sha vs 当前 sha"的证据）。
    let current: { mtimeMs: number; size: number; sha16: string | null } | null = null;
    if (stat !== null) {
      const disk = stat.size > 0 && stat.size <= BINDING_SHA_MAX_BYTES
        ? this.#diskSha16Detailed(path, BINDING_SHA_MAX_BYTES)
        : { sha: null as string | null };
      current = { ...stat, sha16: disk.sha };
    }
    const reason = invalidatedPath !== null ? 'written' : current === null ? 'missing' : 'stat';
    return { binding: effective, line: staleLine(effective, current, reason) };
  }

  /** PE-3：批量候选的 stale 判定——只要还有未变更的候选就放行（同名文件多句柄场景）；
   *  全部变更/缺失时返回第一条 `[stale]` 文案。
   *  0.6.0 复查修复：返回结构从"是否放行"改为 (fresh, staleLine)——fresh = 通过守卫的
   *  候选（保序）。此前守卫"任一新鲜即放行"，而正文固定取 handleCandidates[0]：多句柄
   *  候选（request:N 段句柄）下第一个候选 stale、第二个新鲜时，守卫放行、返回的却是
   *  第一个候选的旧文且无标注（违反 PE-3"旧文不得冒充当前内容"）。取回点必须从 fresh
   *  取内容——返回的正文一定来自未变更句柄。 */
  #filterFreshHandles(handles: readonly string[]): { fresh: string[]; staleLine: string | null } {
    if (handles.length === 0) return { fresh: [], staleLine: null };
    const fresh: string[] = [];
    let staleLine: string | null = null;
    for (const h of handles) {
      const verdict = this.#staleGuard(h);
      if (verdict === null) fresh.push(h);
      else if (staleLine === null) staleLine = verdict.line;
    }
    return { fresh, staleLine: fresh.length === 0 ? staleLine : null };
  }

  /** PE-4：取回预算的拒绝文案——必须同时给出**已用 / 上限 / 剩余**与可执行建议窗口，
   *  否则模型只能盲试（"再试一次说不定就过了"）。 */
  #peekBudgetLine(suggested: number): string {
    const cap = this.#cfg.peekBudgetChars;
    const used = this.#peekBudgetUsed;
    const remaining = Math.max(0, cap - used);
    if (remaining === 0) {
      return `[budget] 本回合取回已达上限：已用 ${used} / 上限 ${cap} 字符，剩余 0。`
        + '本回合无法再取回正文：请下回合继续，或先用 tf-grep/tf-glob 把范围缩到下一次够用的窗口。';
    }
    const want = suggested > 0 ? suggested : remaining;
    const window = Math.max(1, Math.min(want, remaining));
    return `[budget] 本次取回会超预算：已用 ${used} / 上限 ${cap} 字符，剩余 ${remaining}。`
      + `建议：把本次取回窗口缩到 ≤${window} 字符（from_line..to_line），或先用 tf-grep/tf-glob 缩小范围，或下回合继续。`;
  }

  /** v0.4.3（P0-6⑤）：最小对账——把 pending 意图整批标 unknown（ack 语义写死：
   *  只解除恢复锁，不重放工具、不声称回滚）。IO 失败 fail-open + 告警（意图保持 pending,
   *  恢复锁不解除——宁可多一次人工核对，不可虚报已对账）。 */
  #reconcilePendingIntents(cause: string): void {    try {
      const result = this.#ports.reconcilePendingIntents?.(cause);
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'intent-reconciled',
        detail: `${cause}：pending 意图整批标记 unknown（acked=${result?.acked ?? 0}；只解除恢复锁，不重放工具，不声称回滚）`,
      });
    } catch (error) {
      this.#warn('P0-6⑤ 最小对账失败（fail-open：意图保持 pending，恢复锁不解除）', error);
    }
  }

  /** v0.4.3（离线探针，faultPrefixDrift 专用）：篡改上一请求承诺前缀基线的一个字节，模拟
   *  "历史被改写"——真实世界只因未来装配回归而发生；探针让 P0-6 三类处置可离线复演。
   *  kind='stable' 篡改稳定段（index 1，task 块）；kind='append' 篡改承诺前缀内的第一个
   *  转正块（index = stableLen；承诺前缀无转正块时该请求跳过）。oncePerTurn=true
   *  时每回合只注入一次。只改基线快照（发送原文与 renderHash 不受影响）。
   *  v0.4.3.1：基线 = promised（转正后 stable），篡改点语义不变。 */
  #faultDriftBaseline(turn: number): void {
    const cfg = this.#cfg.faultPrefixDrift;
    if (cfg === undefined) return;
    // 0.6.0（§0 A4/A5）：rearm=true —— 基线为空（通常是刚自动续跑换基过）时合成一条
    // 基线继续注入，复演"前缀持续失败直到续跑耗尽"；默认 false 保持 0.4.x 探针语义。
    const synthetic = cfg.rearm === true
      ? { promised: this.#renderer.stableMessages(), stableLen: Math.min(2, this.#renderer.stableMessages().length) }
      : null;
    const baseline = this.#lastRequest ?? synthetic;
    if (baseline === null) return;
    const promised = [...baseline.promised];
    // shrink：给承诺前缀补一条多余消息 → 下一请求必然比承诺短（next.length < promised.length）。
    if (cfg.kind === 'shrink') {
      if (promised.length === 0) return;
      if (cfg.oncePerTurn === true) {
        if (this.#faultDriftTurns.has(turn)) return;
        this.#faultDriftTurns.add(turn);
      }
      // 补两条多余承诺（下一条请求被截掉 1 条尾块后，必然比承诺短 → shrink）
      promised.push({ role: 'user', content: '（探针：多余承诺块 A）' });
      promised.push({ role: 'user', content: '（探针：多余承诺块 B）' });
      this.#lastRequest = { promised, stableLen: Math.min(baseline.stableLen, promised.length) };
      return;
    }
    let index: number;
    if (cfg.kind === 'stable') {
      if (baseline.stableLen < 2) return; // 没有可篡改的稳定段（system 之下）
      index = 1;
    } else {
      if (promised.length <= baseline.stableLen) return; // 无转正块可篡改
      index = baseline.stableLen;
    }
    // oncePerTurn 标记放在"确认可篡改"之后——否则首个无法篡改的请求会把整个回合
    // 的探针名额消耗掉（0.5.0 修正：探针在多请求剧本里第一次到位时才生效）。
    if (cfg.oncePerTurn === true) {
      if (this.#faultDriftTurns.has(turn)) return;
      this.#faultDriftTurns.add(turn);
    }
    promised[index] = { ...promised[index]!, content: `${promised[index]!.content}（探针篡改）` };
    this.#lastRequest = { promised, stableLen: baseline.stableLen };
  }

  /** 0.5.1（2.2）：反馈字节分类累计（注入位点调用；request 记录写入时快照清零）。
   *  三桶与 info_gain 三档逐字一致、可外部复算：
   *  'full' = 全量回灌；'dedup' = 去重形态（[unchanged] / 部分重叠只补新增 / 效果折叠行）；
   *  'handle' = 句柄/骨架/回执（超限、自写回验、native/code 降级）。 */
  #noteFeedback(kind: 'full' | 'dedup' | 'handle', content: string): void {
    this.#feedbackBytes[kind] += content.length;
  }

  /**
   * 0.6.1（110 题归因 P0 回退面）：Windows 上 tf-bash 实际落到 pwsh、模型按 POSIX 写命令
   * 导致解析错误时，挂一次方言纠正（下个请求携带）。
   * 0.6.2（ISSUE-1）：判定不再依赖路由名（`bash` 工具可能实际是 pwsh 执行器）——
   * 以**工具输出特征**识别方言；每回合首次方言错误都纠正（#shellDialectGuided 在
   * runTurn 开头重置），而不是整个会话只纠正一次。
   */
  #noteShellDialectError(cmdName: string, shellName: string, text: string): void {
    if (cmdName !== 'tf-bash') return;
    const detected = detectShellDialect(text);
    if (detected !== null) this.#shellDialectActual = detected;
    if (this.#shellDialectGuided || !SHELL_DIALECT_ERROR_RE.test(text)) return;
    if (detected === 'posix') return; // POSIX shell 的普通失败（command not found）不是方言错配
    this.#shellDialectGuided = true;
    const dialect = detected ?? this.#shellDialectActual
      ?? (process.platform === 'win32' ? 'pwsh' : null);
    this.#shellDialectNudge = shellDialectNudge(dialect);
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'fault', fault: 'shell-dialect-guidance',
      detail: `${dialect === 'cmd' ? 'cmd.exe' : dialect === 'posix' ? 'POSIX' : 'PowerShell'} 解析错误 → 挂方言纠正（本回合一次）`,
    });
    this.#ledgerWrite('plugin:tf-agent/fault', {
      fault: 'shell-dialect-guidance', dialect, routedAs: shellName,
      raw: capText(text, 200), turn: this.#turnCounter,
    });
  }

  /**
   * v0.6.6 冒烟归因：Windows 上没有 `python3`（只有 `python`）时，命令会以 exit 9009 /
   * "not recognized" 静默失败。模型看不到解释，容易连续重试几十次（41-47：175 次失败读）。
   * 这里把一条可执行的纠正直接拼进本步观测（模型当步就能改），并记一次台账（每回合一次）。
   */
  #notePython3AliasError(cmd: TfCommand, text: string): string | null {
    if (process.platform !== 'win32' || cmd.name !== 'tf-bash') return null;
    const command = cmd.attrs['cmd'] ?? '';
    if (!/(^|[\s;&|(])python3(?=\s|$)/.test(command)) return null;
    if (!/(exit code:\s*9009|command not found|not recognized as an internal or external command)/i.test(text)) return null;
    const line = '（本机没有 python3：请改用 `python …`；.py 脚本用 `python file.py`。）';
    if (!this.#python3AliasHinted) {
      this.#python3AliasHinted = true;
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'shell-python3-alias',
        detail: 'Windows 无 python3（exit 9009）→ 本步观测附改用 python 的纠正（本回合一次）',
      });
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'shell-python3-alias', turn: this.#turnCounter, raw: capText(command, 200),
      });
    }
    return line;
  }

  /**
   * v0.7.2 冒烟归因：`.tf-tmp/inspect.py` 等辅助脚本与 Python 标准库同名时，运行时
   * `sys.path[0]` 会遮蔽标准库（openpyxl 导入 inspect 失败）。写入成功时直接把警告
   * 附在该步观测后，让模型在第一次运行之前改文件名。
   */
  #noteStdlibShadowScript(path: string): string | null {
    const rel = normalizeTaskPath(path).replace(/^\.\//, '');
    if (!/\.py$/i.test(rel)) return null;
    if (!rel.split('/').some((seg) => seg === '.tf-tmp')) return null;
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const stem = base.slice(0, -3).toLowerCase();
    if (!PY_STDLIB_SHADOW_MODULES.has(stem)) return null;
    if (this.#stdlibShadowWarned.has(rel)) return null;
    this.#stdlibShadowWarned.add(rel);
    const line = `（命名警告：${rel} 与 Python 标准库模块 ${stem} 同名。同目录其他脚本也可能受影响。若需改名可用 task_${stem}.py，复制后保留原文件仍可能遮蔽导入。）`;
    this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'script-name-stdlib-shadow', detail: `${rel} 遮蔽标准库 ${stem}` });
    this.#ledgerWrite('plugin:tf-agent/fault', {
      fault: 'script-name-stdlib-shadow', path: rel, module: stem, turn: this.#turnCounter,
    });
    return line;
  }

  /** Match only a known scratch-file write and actual import diagnostics.
   * Do not assume the previous file is still present or rename it here. */
  #shadowDiagnostic(output: string): string {
    if (!this.#stdlibShadowWarned.size) return '';
    const tail = output.slice(-16384).replaceAll('\\', '/');
    if (!/Traceback \(most recent call last\):/.test(tail)) return '';
    for (const path of this.#stdlibShadowWarned) {
      const stem = path.slice(path.lastIndexOf('/') + 1, -3).toLowerCase();
      const named = tail.includes(`'${stem}' is not a package`);
      const circular = /circular import|partially initialized module/.test(tail)
        && tail.includes(path + '"');
      if (named || circular) {
        return `本轮曾在 .tf-tmp 下写入 ${stem}.py。若仍在导入路径中，它可能遮蔽标准库 ${stem}，也会影响同目录其他脚本。\n`;
      }
    }
    return '';
  }

  /**
   * v0.6.6 冒烟归因：`python -c "…"` 的 Python 代码里再写未转义的双引号（常见：
   * `wb="openpyxl.load_workbook(...)"`）在 POSIX 壳里必然 `unexpected '('`。模型看不到
   * 可执行的纠正时会在同一形态上反复重试（41-47 / 55085 实测）。本步观测直接给出正确写法。
   */
  #noteShellQuotingError(cmd: TfCommand, text: string): string | null {
    if (cmd.name !== 'tf-bash') return null;
    const command = cmd.attrs['cmd'] ?? '';
    if (this.#shellQuotingHinted || !/\bpython[0-9.]*\s+-c\s+(?:&quot;|\\?["'])/i.test(command)) return null;
    if (!/(unexpected ['`]?\(|syntax error|unexpected token|unexpected EOF|unterminated)/i.test(text)) return null;
    const line = '单行用 python -c \'print("ok")\'（外层单引号，Python 代码里的双引号不要用反斜杠嵌套）；多行用 tf-write 写 .tf-tmp/<非标准库名>.py（不要命名 inspect.py 等），同流用 depends_on 引用写入 id 后运行。';
    if (!this.#shellQuotingHinted) {
      this.#shellQuotingHinted = true;
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'fault', fault: 'shell-quoting-guidance',
        detail: 'python -c 引号解析失败，提示单行或脚本写法',
      });
      this.#ledgerWrite('plugin:tf-agent/fault', {
        fault: 'shell-quoting-guidance', turn: this.#turnCounter, cmdId: cmd.id,
      });
    }
    return line;
  }

  /** 首步工具能力提示（只在每个任务的首请求注入一次）。 */
  #toolsHint(): string | null {
    if (!this.#cfg.toolsHint) return null;
    if (this.#toolsHintTask === this.#turnCounter) return null;
    this.#toolsHintTask = this.#turnCounter;
    const parts: string[] = [
      '[tf-stream:tools] tf-mkdir path=、tf-mv from= to=（overwrite="true" 可覆盖）、'
      + 'tf-rm path=（recursive="true" 删目录）、tf-stat path=。tf-glob 可用 recursive 和 max。',
      '[tf-stream:writing] tf-read 行首的 `N: ` 是行号。按字符取片段用 tf-read offset_chars= limit_chars= 或 tf-peek 同名参数。'
      + 'JSON 字段可用 select_key="a.b"。工具标签使用真实尖括号。',
    ];
    const names = this.#currentSurface?.names ?? [];
    const hasStream = names.includes('streambash');
    const hasShell = hasStream || names.includes('pwsh') || names.includes('bash') || names.includes('cmd');
    const shell = process.platform !== 'win32'
      ? 'bash'
      : hasStream || this.#cfg.shellTool === 'streambash'
        ? 'bash'
        : this.#cfg.shellTool === 'bash'
          ? 'bash'
          : (this.#cfg.shellTool as string) === 'cmd'
            ? 'cmd.exe'
            : 'PowerShell 5.1';
    const dialect = shell === 'bash'
      ? '可用分隔符：; && || | 与重定向。'
      : shell === 'cmd.exe'
        ? '可用分隔符：& && | 与重定向。'
        : '分隔符用 ;（不支持 && 和 &）；管道传对象而非文本；需要 cmd 语法时用 cmd /d /s /c "..."。';
    parts.push(`[tf-stream:shell] tf-bash 由 ${shell} 执行：${dialect}${hasShell ? '' : '（工具面没有 pwsh/bash：tf-bash 不可用）'}`);
    if (this.#cfg.codeEnabled) {
      parts.push('[tf-stream:code] tf-code 可用（PTC 通道）。');
    }
    if (!hasShell && !this.#cfg.codeEnabled) {
      parts.push('[tf-stream:warning] 当前没有可用的 shell 或 tf-code。');
    }
    try {
      // 0.6.4：临时目录固定在工作区内（`.tf-tmp`）——任务常约束"只在当前目录"，
      // 指向系统 tmp 会让模型 cd 出去后找不到任务文件（585/105-24 真机）。
      const dir = join(this.#files.root, '.tf-tmp');
      mkdirSync(dir, { recursive: true });
      if (this.#usingFunctions()) return 'Shell: '+shell+'. Workspace scratch directory: .tf-tmp. Use a prefix such as task_ for Python helpers to avoid standard library collisions.';
      parts.push('[tf-stream:tmp] 工作区内可写临时目录：.tf-tmp。Python 辅助脚本可用 .tf-tmp/task_probe.py 这类带前缀的名称，避免遮蔽标准库。'
        + '插件自己的 .tf-py 是内联 python 的运行目录，不要删除或清理它。');
    } catch {
      // 临时目录不可用：不阻断，提示里省略。
    }
    return parts.join('\n');
  }

  #shellToolTarget(fallback: string): string {
    if (this.#cfg.shellTool === 'custom') return fallback;
    const names = this.#currentSurface?.names ?? [];
    if (names.length === 0) {
      // 工具面还没解析出来：显式选择可信；auto/cmd 只能回退到映射层给的名字。
      return this.#cfg.shellTool === 'auto' || this.#cfg.shellTool === 'cmd' ? fallback : this.#cfg.shellTool;
    }
    const hasStream = names.includes('streambash');
    const hasBash = names.includes('bash');
    const hasPwsh = names.includes('pwsh');
    const pick = (preferred: string[]): string => preferred.find((candidate) => names.includes(candidate)) ?? fallback;
    const explicit = this.#cfg.shellTool;
    if (explicit === 'streambash') return pick(['streambash', 'pwsh', 'bash']);
    if (explicit === 'bash') return pick(['bash', 'streambash', 'pwsh']);
    if (explicit === 'pwsh') return pick(['pwsh', 'streambash', 'bash']);
    if (explicit === 'cmd') return pick(['pwsh', 'streambash', 'bash']);
    if (hasStream) return 'streambash';
    const wantBash = (this.#shellDialectActual === 'posix' && hasBash) || (hasBash && this.#bashSurfaceLooksPosix());
    return wantBash ? 'bash' : (hasPwsh ? 'pwsh' : (hasBash ? 'bash' : fallback));
  }
  /** 0.6.2（ISSUE-1）：工具面里的 `bash` 定义是否明确是 POSIX 实现。
   *  宿主把 `bash` 名字映射到 PowerShell 时（v0.6.1 探针实测），描述里通常带
   *  PowerShell/pwsh 线索；只有正向证据（Git Bash / POSIX / bash）且无 PowerShell
   *  线索才走 bash，否则 auto 保持 pwsh（与执行器一致）。 */
  #bashSurfaceLooksPosix(): boolean {
    const def = this.#currentSurface?.definitions.get('bash');
    const desc = def?.description ?? '';
    if (desc === '') return false; // 无描述 = 无证据，按 pwsh 处理（安全默认）
    if (/powershell|pwsh|Get-ChildItem|PS >/i.test(desc)) return false;
    return /\bgit\s+bash\b|\bposix\b|\bbash\b/i.test(desc);
  }

  #turnProgress(): { information: number; fileMutations: number } {
    let information = 0, fileMutations = 0;
    for (const id of this.#turnCommandIds) {
      const rec = this.#commands.get(id);
      if (rec?.status !== 'ok') continue;
      if (this.#isMutationOk(rec)) fileMutations++;
      else if (this.#isInformative(rec)) information++;
    }
    return { information, fileMutations };
  }

  #productiveOkCount(): number {
    const progress = this.#turnProgress();
    return progress.information + progress.fileMutations;
  }

  /** v0.6.3（B 组）：单条 ok 命令是否改写了文件**内容**（删除/建目录/移动不算）。 */
  #isContentMutation(rec: CommandRecord): boolean {
    if (CONTENT_MUTATING_COMMANDS.has(rec.cmd.name)) return true;
    if (rec.cmd.name !== 'tf-call') return false;
    const tool = rec.cmd.attrs['name'] ?? 'tf-call';
    return !PLAN_ONLY_CALL_TOOLS.has(tool.toLowerCase()) && CONTENT_CALL_FAMILIES.has(classifyTool(tool));
  }

  #isInformative(rec: CommandRecord): boolean {
    if (DECLARATIVE_COMMANDS.has(rec.cmd.name)) return false;
    // 自写回验：原文是本任务 tf-write 写的，读它不产生新事实（与修复限制 1 同判据）。
    if (rec.cmd.name === 'tf-read' && this.#cfg.selfReadFeedback !== 'full'
      && typeof rec.cmd.attrs['path'] === 'string'
      && this.#writtenPaths.has(normalizeTaskPath(rec.cmd.attrs['path']))) return false;
    return rec.observation?.info_gain === 'full';
  }

  /** 声明式待办不会改变工作区。 */
  #isMutationOk(rec: CommandRecord): boolean {
    if (MUTATING_COMMANDS.has(rec.cmd.name)) return true;
    if (rec.cmd.name !== 'tf-call') return false;
    const tool = rec.cmd.attrs['name'] ?? 'tf-call';
    return !PLAN_ONLY_CALL_TOOLS.has(tool.toLowerCase()) && MUTATING_CALL_FAMILIES.has(classifyTool(tool));
  }

  #deliverFallbackFinal(turn: number, step: number, detail: string): void {
    if (this.#fallbackFinalDelivered) return;
    const text = '本回合已中止。';
    this.#fallbackFinalDelivered = true;
    try {
      this.#ports.events?.finalAnswer?.(turn, step, text);
    } catch (error) {
      this.#warn('中止说明写入失败', error);
    }
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'fault', fault: 'fallback-final',
      detail: capText(detail, 120),
    });
    this.#ledgerWrite('plugin:tf-agent/fault', {
      fault: 'fallback-final', detail, turn, step, commands: this.#productiveOkCount(),
    });
  }

  #dropStreamWrite(rec: CommandRecord, reason: 'failed' | 'exception'): void {
    if (this.#queue.settleWrite(rec)) {
      this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'stream-write-settled-unready', cmdId: rec.cmd.id, reason });
    }
  }

  /** 派发所有就绪命令（依赖全部 ok、未派发），并发上限 maxParallelToolCalls。
   *  隐式写序（上游 ThinkFlow 语义）：任何命令隐式等待同流内先闭合且尚未 ok 的 tf-write——
   *  先写后读不会读到旧内容；写族自身按 FIFO 排队（同流多写不再并发竞态）。 */
  #dispatchReady(turn: number, step: number, phase: 'inline' | 'drain' = 'inline'): void {
    if (this.#aborted) return;
    for (const rec of this.#queue.ready(this.#commands)) {
      if (this.#inFlight.size >= this.#cfg.maxParallelToolCalls) return;
      // P8-r2（S2-5）：同流后声明的命令不得越过"尚未落定且带 tf-on 分支"的 barrier——
      // 分支写要到 barrier 落定时才登记，此刻写序闸看不见它；等它落定后再判（届时分支写
      // 已带继承序位进队列，读会继续等）。
      if (this.#awaitingBranchBarrierBefore(rec)) continue;
      this.#queue.dispatch(rec);
      if (this.#isContentMutation(rec)) this.#stepWrites.push(rec);
      // 0.5.4（P2）：登记本命令所属派发波（批次台账 + 合批反馈分组）。
      // 峰值在 task 入 #inFlight 之前算 → +1 即"此刻同时在途"。
      const batch = this.#openBatch(turn, step, phase);
      batch.cmdIds.push(rec.cmd.id);
      batch.maxParallel = Math.max(batch.maxParallel, this.#inFlight.size + 1);
      rec.batchId = batch.batchId;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'dispatched' });
      const task: Promise<void> = this.#executeCommand(rec, turn, step)
        .catch((error) => {
          // 驱动器自身异常（fail-open）：结构化失败 + 告警，不静默吞
          rec.status = 'failed';
          rec.detail = error instanceof Error ? error.message : String(error);
          // P8-r3（S2-1）：写异常同样从写序表移除，否则同流读被永久挡住。
          this.#dropStreamWrite(rec, 'exception');
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
          this.#warn(`命令 ${rec.cmd.id} 执行异常`, error);
        })
        // 0.5.4-P8 批次二（H2-⑩）：barrier 结果落定后处理 tf-on 分支预写（默认关 = 零路径；
        // expect 命中 → 分支命令经 #onCommand 正常派发执行，不匹配 → 丢弃照常回灌）。
        // P8-r2（S2-4）：预写**单独** catch——预写内部异常此前与命令异常共用同一个 catch，
        // 把已成功的 barrier 改判 failed（台账与 wire 矛盾）。现在只记 fault 台账；
        // 分支体自身的拒绝走 #branchRefusals（结构化注入），不改 barrier 结论。
        .then(async () => {
          try {
            await this.#maybeRunBranchPrewrite(rec, turn, step);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'branch-prewrite-error', detail: redactSecrets(detail).slice(0, 300) });
            this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'branch-prewrite-error', cmdId: rec.cmd.id, detail: detail.slice(0, 200) });
            this.#warn(`命令 ${rec.cmd.id} 的分支预写异常（barrier 结论不变）`, error);
          }
        })
        .finally(() => {
          this.#queue.settleWrite(rec);
          this.#inFlight.delete(task);
          this.#ports.onToolSettled?.();
          // 0.5.4（P2）：窗口归零 = 本派发波落定 → 落批次台账（再派发开新波）。
          if (this.#inFlight.size === 0) this.#closeBatch();
          // S3-4（R2）：后续波 phase 来源透传——inline 波派发的后续波继承 'inline'
          // （台账字节不变）；drain 兜底波触发的后续波标 'drain'（台账可区分）。
          // 0.6.1 审计 P3：回合已切换时不得用旧 step 兜底派发（取消后晚落定的在途命令
          // 会把下一回合的 pending 命令记到旧回合/旧批次）。新回合自己的循环负责派发。
          if (this.#turnCounter === turn) this.#dispatchReady(turn, step, phase);
        });
      this.#inFlight.add(task);
    }
  }

  /**
   * P8-r2（S2-5）：本条待派发命令之前，是否有一个**尚未落定**的 tf-on 分支 barrier？
   * 是 → 推迟派发（分支命令尚未登记，写序闸此刻不可见；见 #maybeRunBranchPrewrite 的
   * 序位继承）。只判 tf-bash / tf-code（分支只允许附着在它们上）。
   */
  #awaitingBranchBarrierBefore(rec: CommandRecord): boolean {
    if (!this.#cfg.branchPrewrite.enabled) return false;
    const seq = rec.streamSeq;
    if (seq === undefined) return false;
    for (const other of this.#commands.values()) {
      if (other.cmd.on === undefined) continue;
      if (other.cmd.name !== 'tf-bash' && other.cmd.name !== 'tf-code') continue;
      if (other.status !== 'pending' && other.status !== 'dispatched') continue;
      if (other.streamSeq === undefined || other.streamSeq >= seq) continue;
      return true;
    }
    return false;
  }

  /**
   * 0.5.4（P2）：开一个派发波（若已有则复用）。batchId 形如 `b<turn>-<step>-<n>`，n 单调。
   * 只做记账，不改变派发/并发/写序任何语义。
   */
  #openBatch(turn: number, step: number, phase: 'inline' | 'drain' = 'inline'): DispatchBatch {
    if (this.#currentBatch !== null) return this.#currentBatch;
    this.#currentBatch = {
      batchId: `b${turn}-${step}-${++this.#batchSeq}`,
      turn,
      step,
      cmdIds: [],
      dispatchedAtMs: Date.now(),
      maxParallel: 0,
      phase,
    };
    return this.#currentBatch;
  }

  /**
   * 0.5.4（P2）：关波并落 `plugin:tf-agent/batch` 台账。
   * 记录的是**实测**：cmdIds 为波内命令，maxParallel 为同时 in-flight 的峰值，
   * waitedMs = 落定时刻 - 首次派发时刻（含非工具等待，只作观测，不作 SLA）。
   * 空波不记（批内 ≥1 条才记）。
   */
  #closeBatch(): void {
    const batch = this.#currentBatch;
    if (batch === null) return;
    this.#currentBatch = null;
    if (batch.cmdIds.length === 0) return;
    const settledAtMs = Date.now();
    this.#ledgerWrite('plugin:tf-agent/batch', {
      batchId: batch.batchId,
      turn: batch.turn,
      step: batch.step,
      cmdIds: [...batch.cmdIds],
      dispatchedAtMs: batch.dispatchedAtMs,
      settledAtMs,
      maxParallel: batch.maxParallel,
      waitedMs: settledAtMs - batch.dispatchedAtMs,
      // S3-7：drain 兜底派发开的波补 phase 标记（inline 波不带，台账面保持现状字节）。
      ...(batch.phase === 'drain' ? { phase: 'drain' } : {}),
    });
    // 0.5.4（P7a）：批次读落定 → 按置信源预取下一步高概率读取（默认关；关闭时零代码路径）。
    this.#maybePrefetchBatch(batch);
  }

  /**
   * 0.5.4（P7a）：批次读（tf-batch 或带 tf-read 的批次）落定后的投机预取。
   *
   * 置信源：本波成功 tf-read 的命中文件正文；tf-batch 则取**批内成功 tf-read op 的
   * 路径集合**（S2-5 修正：此前取聚合观测的 `src.path` 恒空 → posixDirname('') →
   * 恒零候选，best-effort 是死路径），每个成功 path 独立做一次 best-effort import
   * 提取（仍受 ≤4 文件/批总上限）。提取 import/require 目标
   * （相对路径与 `@/` 别名；裸包名不收），解析成 projectDir 相对候选，存在且非密钥路径
   * 才读（上限 maxFiles ≤4 / 批、单文件 ≤ maxCharsPerFile）。
   *
   * 0.5.4-P8（H1-①）：import 链**多跳**解析——深度 ≤2（a.ts → b.ts → c.ts）：
   * 第一跳候选读到的正文继续提取其 import 目标（第二跳），总候选仍受同一
   * ≤4 文件/批硬上限；队列广度优先（先近后远：全部第一跳候选先于第二跳），
   * 门控、静默失败、台账口径全部不变。写失效（#invalidatePrefetchForWrite /
   * #prefetchWritten）作用于同一 #prefetchCache，对多跳条目同样生效。
   *
   * 投机失败**静默丢弃**（记 `plugin:tf-agent/prefetch` 台账，不进 [tf-stream:error]——
   * 预取不是模型声明的命令，不违反不变量 3 的"失败可见"）。读到的内容进 `#prefetchCache`。
   */
  #maybePrefetchBatch(batch: DispatchBatch): void {
    const cfg = this.#cfg.speculativePrefetch;
    if (!cfg.enabled) return;
    const projectDir = this.#workspaceRoot;
    if (projectDir === undefined) return;
    // 多跳硬上限（plan §6.6-H1-①：深度 ≤2）；hop=0 是批次命中的源文件本身。
    const maxHops = 2;
    type FrontierSource = { path: string; content: string; hop: number };
    const queue: FrontierSource[] = [];
    for (const cmdId of batch.cmdIds) {
      const rec = this.#commands.get(cmdId);
      if (rec === undefined || rec.status !== 'ok') continue;
      if (rec.cmd.name === 'tf-batch') {
        // S2-5：批内成功 tf-read op 的真实路径集合作候选源（含 forEach 展开的每个文件）
        for (const src of rec.batchReadSources ?? []) queue.push({ ...src, hop: 0 });
        continue;
      }
      if (rec.cmd.name !== 'tf-read') continue;
      const handle = rec.observation?.handle ?? null;
      if (handle === null) continue;
      const content = this.#obs.contentOf(handle);
      if (content === null) continue;
      // S3-6/S2-3（R2）：源路径同样归一到 projectDir 相对根（与 batchReadSources 一致）——
      // sessionCwd ≠ projectDir 时按声明路径直接当 projectDir 相对会错根（候选落空）。
      queue.push({ path: this.#prefetchRelPathOf(rec.cmd.attrs['path'] ?? ''), content, hop: 0 });
    }
    let stored = 0;
    const storedPaths: string[] = [];
    const storedHops: number[] = [];
    let attempted = 0;
    const expanded = new Set<string>();
    while (queue.length > 0 && stored < cfg.maxFiles) {
      const src = queue.shift()!;
      if (src.hop >= maxHops) continue; // 第二跳条目不再展开（深度 ≤2 硬上限）
      if (expanded.has(src.path)) continue; // 同一文件不重复展开（环与去重）
      expanded.add(src.path);
      for (const spec of extractImportSpecifiers(src.content)) {
        if (stored >= cfg.maxFiles) break;
        for (const rel of resolvePrefetchCandidates(spec, src.path)) {
          if (stored >= cfg.maxFiles) break;
          const key = normalizePrefetchKey(rel);
          if (key === '' || this.#prefetchCache.has(key) || storedPaths.includes(key) || expanded.has(key)) continue;
          attempted += 1;
          // 密钥路径拒读（与 tf-read 同一套 isSecretPath；预取不豁免安全面——静默跳过并记台账）
          if (this.#configRef.allowSensitivePaths !== true && isSecretPath(key)) {
            this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'miss', path: key, reason: 'secret-path', batchId: batch.batchId });
            continue;
          }
          try {
            const abs = resolve(projectDir, rel);
            // 工作区边界（硬约束）：解析结果必须仍在 projectDir 内（`../` 逃逸候选直接放弃）
            const relCheck = relative(resolve(projectDir), abs);
            if (relCheck.startsWith('..') || isAbsolute(relCheck)) continue;
            const stat = statSync(abs);
            if (!stat.isFile()) continue;
            // S3-3（R2）：有界读——只读 maxCharsPerFile 的字节上界（UTF-8 每字符 ≤4 字节
            // + 少量余量），超大文件不再 readFileSync 全量进内存；超界内容按截断处理。
            // ≤maxCharsPerFile 的文件整个落在读界内，逐字节不变。读失败照旧静默 miss。
            const byteLimit = (cfg.maxCharsPerFile + 64) * 4;
            const fileHandle = openSync(abs, 'r');
            let text: string;
            try {
              const buf = Buffer.alloc(byteLimit);
              const bytesRead = readSync(fileHandle, buf, 0, byteLimit, 0);
              text = buf.subarray(0, bytesRead).toString('utf8');
            } finally {
              closeSync(fileHandle);
            }
            // 0.6.1 审计 P3：截断快照可以继续省 token（行为保持），但消费时不得按
            // "已读全文"登记 revision——否则 tf-edit 守卫会放行基于半截内容的修改。
            // 条目带 truncated 标记，命中路径按实际覆盖的行段登记读范围。
            const truncated = stat.size > byteLimit || text.length > cfg.maxCharsPerFile;
            if (text.length > cfg.maxCharsPerFile) text = text.slice(0, cfg.maxCharsPerFile);
            this.#prefetchCache.set(key, { path: key, content: text, seenAssembly: false, truncated });
            storedPaths.push(key);
            storedHops.push(src.hop + 1);
            stored += 1;
            // 多跳：新读到的正文入队（其 import 目标成为下一跳候选；受同一总上限约束）
            queue.push({ path: key, content: text, hop: src.hop + 1 });
          } catch {
            // 解析不到/读不到就放弃（plan §3-P7a：不强求）；候选继续
            continue;
          }
        }
      }
    }
    if (stored > 0 || attempted > 0) {
      this.#ledgerWrite('plugin:tf-agent/prefetch', {
        event: 'batch', batchId: batch.batchId, turn: batch.turn, step: batch.step,
        stored, paths: storedPaths, capFiles: cfg.maxFiles, capCharsPerFile: cfg.maxCharsPerFile,
        // H1-①：逐路径跳深（1=第一跳 / 2=第二跳；台账口径只增不改，旧行为缺省即全 1）
        ...(storedHops.length > 0 ? { hops: storedHops } : {}),
      });
    }
  }

  /**
   * 0.5.4（P7a）：置信门控命中消费——模型声明的 tf-read 命中投机缓存时，结果直接取自
   * 预取内容（**不走宿主工具执行**，省一次 executeTools），观测/句柄/文件绑定/revision
   * 事实全部按正常 tf-read 同口径登记（注入面零特判）。命中记 `plugin:tf-agent/prefetch
   * event=hit` 并入 `#prefetchHits`（下一请求装配时出指针块）。未命中返回 false（照常执行）。
   *
   * S2-B（R3）：命中判定与 #invalidatePrefetchForWrite 同款——两侧 resolve 成绝对路径后
   * 比较（声明路径按**工具解析根** `#sessionCwd ?? projectDir` resolve；缓存键按
   * projectDir 根 resolve）。此前只 normalizePrefetchKey(声明路径) 字符串比较、未对齐根：
   * sessionCwd ≠ projectDir 时声明 `path="a.ts"`（语义 sessionCwd/a.ts）会假命中缓存键
   * `'a.ts'`（= projectDir/a.ts），把错文件当 tf-read 结果注入（R2 修了写侧失效，消费侧漏了）。
   * S3-G（R3）：win32 两侧统一 case 归一（NTFS 不区分大小写），posix 保持敏感。
   */
  #consumePrefetch(rec: CommandRecord): boolean {
    const raw = rec.cmd.attrs['path'] ?? '';
    if (raw === '') return false;
    // S2-3：范围读（offset/limit）不走预取——缓存条目是**全文**快照，行段语义必须
    // 真实执行（声明形状 > 投机快照；否则行段结果会被全文冒充）。
    if (rec.cmd.attrs['offset'] !== undefined || rec.cmd.attrs['limit'] !== undefined) return false;
    const projectDir = this.#workspaceRoot;
    if (projectDir === undefined) return false;
    const toolBase = this.#sessionCwd ?? projectDir;
    let declaredAbs: string;
    try {
      declaredAbs = resolve(toolBase, raw);
    } catch {
      return false;
    }
    const declaredKey = prefetchAbsKey(declaredAbs);
    let matchedKey: string | undefined;
    let matched: { path: string; content: string; seenAssembly: boolean; truncated?: boolean } | undefined;
    for (const [key, entry] of this.#prefetchCache) {
      let entryAbs: string;
      try {
        entryAbs = resolve(projectDir, entry.path);
      } catch {
        continue;
      }
      if (prefetchAbsKey(entryAbs) !== declaredKey) continue;
      matchedKey = key;
      matched = entry;
      break;
    }
    if (matched === undefined || matchedKey === undefined) return false;
    // S2-2 兜底闸（不变量 2）：本任务内该路径已有成功写记录 → 缓存条目必然过期，
    // 删除并照常执行（写序不破；主闸是写成功落定处的 #invalidatePrefetchForWrite）。
    if (this.#prefetchWritten.has(declaredKey)) {
      this.#prefetchCache.delete(matchedKey);
      return false;
    }
    this.#prefetchCache.delete(matchedKey);
    this.#prefetchHits.push(matched.path);
    const entry = matched;
    const observation = this.#obs.observe({
      tool: 'tf-read',
      ok: true,
      key: observationKey(rec.cmd),
      content: entry.content,
      callId: rec.cmd.id,
    });
    rec.observation = observation;
    if (observation.handle !== null) this.#registerFileBinding(rec.cmd, observation.handle);
    // revision 事实镜像（与正常 tf-read 同口径——后续 tf-edit/append 的守卫语义不因预取而缺位）
    if (this.#ports.revisionFacts !== undefined) {
      const readPath = rec.cmd.attrs['path'] ?? '';
      const rev = this.#ports.revisionFacts.revision(readPath);
      if (rev !== null) {
        const off = rec.cmd.attrs['offset'];
        const lim = rec.cmd.attrs['limit'];
        const hasRange = off !== undefined || lim !== undefined;
        const start = off !== undefined && /^\d+$/.test(off) ? Number(off) : 1;
        const end = lim !== undefined && /^\d+$/.test(lim) ? start + Number(lim) : Number.MAX_SAFE_INTEGER;
        // 预取快照被 maxCharsPerFile 截断时，只按实际覆盖的行段登记读范围——
        // 不能让截断正文冒充全文读授权（后续 tf-edit 会写到未读区域）。
        if (entry.truncated === true) {
          this.#revisionGuard.observeRead(readPath, rev, { start: 1, end: Math.max(1, countLines(entry.content)) });
        } else {
          this.#revisionGuard.observeRead(readPath, rev, hasRange ? { start, end } : undefined);
        }
      }
    }
    rec.status = 'ok';
    rec.handle = observation.handle ?? undefined;
    rec.detail = `prefetch ${entry.content.length} chars（投机预取命中，未执行宿主工具）`;
    // 预取命中与宿主 tf-read 共用效果记录。
    this.#recordEffect(rec.cmd, rec, entry.content);
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'observation',
      handle: observation.handle, key: observationKey(rec.cmd),
      infoGain: observation.info_gain, reason: observation.reason,
    });
    this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'ok', handle: observation.handle ?? undefined, detail: rec.detail });
    this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'ok', handle: observation.handle ?? undefined, prefetch: true });
    this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'hit', cmdId: rec.cmd.id, path: entry.path, chars: entry.content.length });
    return true;
  }

  /**
   * S3-6/S2-3（R2）：把一个工具声明的路径（按**工具解析根** = `#sessionCwd ?? projectDir`
   * 解析，与 loop.ts 批次 baseDir / bash cwd 口径一致）归一到 **projectDir 相对** posix 路径。
   * 预取候选解析（resolvePrefetchCandidates）与缓存键统一以 projectDir 为根；解析越界
   * （逃出 projectDir）或无 projectDir 时原样返回（best-effort：预取面的工作区边界闸会放弃）。
   * sessionCwd === projectDir（常见装配）时为恒等变换，零行为差。
   */
  #prefetchRelPathOf(rawPath: string): string {
    const projectDir = this.#workspaceRoot;
    if (projectDir === undefined || rawPath === '') return rawPath;
    try {
      const toolRoot = this.#sessionCwd ?? projectDir;
      const abs = resolve(toolRoot, rawPath);
      const rel = relative(resolve(projectDir), abs);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return rawPath;
      return rel;
    } catch {
      return rawPath;
    }
  }

  /**
   * S2-2/S2-3（不变量 2）：写族命令成功落定 → 预取缓存中"解析后同路径"的条目立即失效。
   * 缓存条目是落定时刻的正文快照；写之后它的内容不再是文件事实，继续被置信门控命中
   * 会让"后声明的读"读到旧文（写序被预取破坏）。两侧各自 resolve 成绝对路径后相等才删
   * （大小写/相对/绝对形态等价），并写 `plugin:tf-agent/prefetch event=invalidated
   * reason=written` 台账；同时登记 #prefetchWritten 供 #consumePrefetch 兜底。
   *
   * S2-3（R2）：解析基准修正——写路径按**工具解析根**（`#sessionCwd ?? projectDir`）解析
   * （工具相对路径实际按它解析）；缓存键在存入侧已统一为 projectDir 相对（#prefetchRelPathOf）
   * → 按 projectDir 解析。此前两侧都用 projectDir：sessionCwd ≠ projectDir 时写后预取
   * 漏失效（写序可被预取破坏）。
   * S3-G（R3）：两侧比较前统一 case 归一（win32 lowercase——NTFS 不区分大小写；
   * posix 保持敏感）。#prefetchWritten 键空间同步改为归一绝对路径，与 #consumePrefetch
   * 的兜底闸同基准。
   */
  #invalidatePrefetchForWrite(rawPath: string): void {
    if (!this.#cfg.speculativePrefetch.enabled) return;
    if (rawPath === '') return;
    const projectDir = this.#workspaceRoot;
    if (projectDir === undefined) return;
    const toolBase = this.#sessionCwd ?? projectDir;
    let absTarget: string;
    try {
      absTarget = resolve(toolBase, rawPath);
    } catch {
      return;
    }
    const targetKey = prefetchAbsKey(absTarget);
    this.#prefetchWritten.add(targetKey);
    if (this.#prefetchCache.size === 0) return;
    for (const [key, entry] of this.#prefetchCache) {
      let absEntry: string;
      try {
        absEntry = resolve(projectDir, entry.path);
      } catch {
        continue;
      }
      if (prefetchAbsKey(absEntry) !== targetKey) continue;
      this.#prefetchCache.delete(key);
      this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'invalidated', reason: 'written', path: key });
    }
  }

  /**
   * P8-r2（S2-6 + S3-5）：插件自身写入成功后的一切"写后失效"统一入口——
   *  ① 预取缓存同路径条目（#invalidatePrefetchForWrite，写序主闸）；
   *  ② #diskShaCache 同路径条目（S3-5：插件写后 mtime 精度不足/同 ms 同 size 双写时，
   *     mtime+size 判定会命中旧哈希——直接删条目，下次数磁盘现算）。
   */
  #noteFileMutation(rawPath: string): void {
    if (rawPath === '') return;
    this.#invalidatePrefetchForWrite(rawPath);
    try {
      const abs = this.#files.resolvePath(rawPath);
      this.#diskShaCache.delete(abs);
      // v0.6.6 数据新鲜度：该路径的旧句柄全部判 stale（即使绑定被淘汰 / mtime 粒度不足）。
      // keepHandle = 本次写入产生的新句柄（写句柄在写入前已登记绑定）——它的纪元跟到新值。
      const keep = this.#writeHandleByPath.get(normalizeTaskPath(rawPath));
      this.#obs.invalidatePath(abs, keep);
    } catch {
      // 路径不可解析 → 缓存键也不存在，无需处理。
    }
  }

  /** P8-r2（S2-6）：tf-call 的写族落定 → 按参数路径失效；路径不可得 → 整表失效（保守）。 */
  #noteCallMutation(args: Record<string, unknown> | undefined): void {
    const pathKeys = ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'];
    let invalidated = 0;
    if (args !== undefined) {
      for (const key of pathKeys) {
        const value = args[key];
        if (typeof value === 'string' && value !== '') {
          this.#noteFileMutation(value);
          invalidated += 1;
        }
      }
    }
    if (invalidated > 0) return;
    // 内环/写类工具改的是未知路径 → 预取与 sha 缓存整表失效（宁可重读，不读旧文）。
    // v0.6.6 数据新鲜度：路径不可枚举的写入 → 所有已登记句柄判 stale（保守）。
    // 只在"确实写了文件但拿不到路径"时用；tf-code 不在此列（代码可能只读，若也整表
    // 失效会让后续每个 peek 都要求重读——41-47 冒烟实测会把上下文放大 5 倍）。
    this.#obs.invalidateAllPaths();
    this.#clearWriteDependentCaches('unknown-path-write-tool');
  }

  /** P8-r2（S2-6）：写路径不可枚举（tf-code 内环写 / tf-call 无路径参数）→ 整表失效。 */
  #clearWriteDependentCaches(reason: string): void {
    const hadPrefetch = this.#prefetchCache.size > 0;
    const hadSha = this.#diskShaCache.size > 0;
    this.#prefetchCache.clear();
    this.#diskShaCache.clear();
    if (hadPrefetch || hadSha) {
      this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'write-invalidation', event: 'cleared-all', reason });
    }
  }

  /**
   * 0.5.4-P8（H1-④）：瞬时失败重试决策 + 簿记。失败二分与幂等面见 kernel/transient.ts。
   * 允许重试时：闭合**上一次尝试**的 wire 生命周期（repairToolCall——广告-执行-result
   * 三段齐全）、落 `plugin:tf-agent/dispatch phase=retry` 台账，并返回下一次尝试序号
   * （调用方按 TRANSIENT_RETRY_BACKOFF_MS 退避后以 `<id>#r<n>` 重派）。不重试返回 null
   * （调用方走既有失败簿记——只把**持续失败**送过边界，不变量 3）。
   */
  #planTransientRetry(cmd: TfCommand, attempt: number, detail: string, turn: number, step: number): number | null {
    const plan = transientRetryPlan(cmd.name, cmd.attrs, detail, this.#cfg.transientRetry);
    if (plan === null || attempt >= plan.retries) return null;
    const next = attempt + 1;
    try {
      this.#ports.events?.repairToolCall?.(turn, step, attempt === 0 ? cmd.id : `${cmd.id}#r${attempt}`);
    } catch (repairError) {
      this.#warn('重试前闭合工具生命周期失败（fail-open：重试照常）', repairError);
    }
    this.#ledgerWrite('plugin:tf-agent/dispatch', {
      phase: 'retry',
      cmdId: cmd.id,
      name: cmd.name,
      attempt: next,
      maxRetries: this.#cfg.transientRetry.maxRetries,
      delayMs: TRANSIENT_RETRY_BACKOFF_MS[Math.min(attempt, TRANSIENT_RETRY_BACKOFF_MS.length - 1)],
      detail: detail.slice(0, 200),
    });
    return next;
  }

  /**
   * 0.6.2 修复（Bug B）：路径是否为本任务自写（tf-write/edit/append/mv/mkdir 落定）。
   * 自写路径的整文件改写不应再被 read_required 拦住；比较时忽略 `./` 前缀（与
   * RevisionGuard 的归一化口径保持等价）。
   */
  #isSelfWrittenPath(path: string): boolean {
    const key = normalizeTaskPath(path).replace(/^\.\//, '');
    for (const written of this.#writtenPaths) {
      if (written.replace(/^\.\//, '') === key) return true;
    }
    return false;
  }

  /**
   * 0.6.4（迭代 2）：`python -c '<code>'` 在 PowerShell 5.1 下会被二次剥引号
   *（`input.xlsx` → `input . xlsx`；`&quot;` 解码后同样失效），真机 10 题 24 次失败。
   * 不做提示词改写，直接把单条 python -c 的代码落成工作区 `.tf-py/*.py` 再执行——
   * 机械、幂等、不影响思考链。含其它 shell 组合的命令保持原样。
   */
  #inlinePythonCommand(command: string): string | null {
    // streambash / 真 POSIX bash 不会二次剥引号：保持模型原始 `python -c '...'`，
    // 不再额外落 .tf-py 文件（少一次写盘与 cwd/sys.path 变化）。
    if (this.#cfg.shellTool === 'custom' || this.#cfg.shellTool === 'bash' || this.#cfg.shellTool === 'streambash') return null;
    const m = /^\s*(?:python|py)(?:\.exe)?\s+-c\s+([\s\S]+?)\s*$/.exec(command);
    if (m === null) return null;
    let code = m[1].trim();
    const q = code[0];
    if ((q !== "'" && q !== '"') || code[code.length - 1] !== q) return null;
    code = code.slice(1, -1);
    // 0.6.5（失败归因）：属性可能已被解码一次，代码里仍残留 `&quot;` 这类实体
    //（55085 第 1 步的 .tf-py 脚本因此 SyntaxError）。这里对已知实体再解一遍；
    // Python 代码需要这些字面量的场景可以忽略不计。
    code = code.replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    if (code.trim() === '') return null;
    const dir = join(this.#files.root, '.tf-py');
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `inline-${process.pid}-${++this.#inlinePySeq}.py`);
      // 0.6.5（失败归因）：`python <file>` 的 sys.path[0] 是脚本目录（.tf-py），
      // `from solution import ...` / `import pov` 全部 ModuleNotFoundError（3733/paasio/pov
      // 各烧 1–2 步）。落盘时在源代码前插一行把任务根放进 sys.path；`__future__`
      // 导入必须保持文件首语句，前置注释/空行与 future 行都原样保留在其前。
      writeFileSync(file, this.#inlinePythonSource(code), 'utf8');
      this.#ledgerWrite('plugin:tf-agent/note', {
        note: 'inline-python-materialized', level: 'debug', file, chars: code.length,
      });
      return `python "${file}"`;
    } catch {
      return null;
    }
  }

  /** 0.6.5：给 `.tf-py` 内联脚本加一行 sys.path 引导（见 #inlinePythonCommand）。 */
  #inlinePythonSource(code: string): string {
    const rootPath = this.#files.root.split(String.fromCharCode(92)).join('/');
    const preamble = `import sys as _tf_sys; _tf_sys.path.insert(0, ${JSON.stringify(rootPath)})`;
    const lines = code.split('\n');
    let at = 0;
    while (at < lines.length && /^\s*(?:#.*)?$/.test(lines[at]!)) at += 1;
    while (at < lines.length && /^\s*from\s+__future__\s+import\s+/.test(lines[at]!)) at += 1;
    return [...lines.slice(0, at), preamble, ...lines.slice(at)].join('\n');
  }

  async #executeCommand(rec: CommandRecord, turn: number, step: number): Promise<void> {
    let cmd = rec.cmd;
    if (cmd.name === 'tf-bash') {
      const command = cmd.attrs['cmd'] ?? '';
      const inline = this.#inlinePythonCommand(command);
      if (inline !== null) cmd = { ...cmd, attrs: { ...cmd.attrs, cmd: inline } };
    }

    // ---- 准入（kernel/gate.ts 的 admit 面；缺省无门）----
    if (this.#gate !== undefined) {
      const verdict = await this.#gate.admit({
        action: cmd.name,
        taskId: this.#taskId,
        detail: cmd.name === 'tf-write' ? `path=${cmd.attrs['path'] ?? ''}` : cmd.attrs['cmd'] ?? cmd.attrs['description'] ?? cmd.attrs['path'] ?? '',
      });
      if (verdict.verdict === 'deny') {
        rec.status = 'rejected';
        rec.detail = `${verdict.reason}: ${verdict.detail}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: rec.detail });
        return;
      }
    }

    // ---- 4.1：文件版本冲突守卫（edit/append 派发前；revisionFacts 在位才启用）----
    if ((cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') && this.#ports.revisionFacts !== undefined) {
      const targetPath = cmd.attrs['path'] ?? '';
      // 0.6.2 修复（Bug B）：本任务自写文件再次改写被 read_required 误拒（写后 noteWrite
      // 在无读观察时是空操作）——自写即视为已读，在守卫判定前按当前 revision 登记全文读
      // 观察。只对自写路径生效：模型没写过的已有文件仍必须先 tf-read（read_required 不变）。
      if (targetPath !== '' && this.#isSelfWrittenPath(targetPath)) {
        const rev = this.#ports.revisionFacts.revision(targetPath);
        if (rev !== null) this.#revisionGuard.observeRead(targetPath, rev);
      }
      const verdict = this.#revisionGuard.guardEdit(targetPath, this.#ports.revisionFacts, {
        exactEdit: cmd.name === 'tf-edit',
        targetRange: cmd.attrs['offset'] !== undefined && /^\d+$/.test(cmd.attrs['offset'])
          ? { start: Number(cmd.attrs['offset']), end: Number(cmd.attrs['offset']) + 1 }
          : undefined,
      });
      // 0.6.4（模式 A / 复核关闭）：整文件 tf-write 是显式覆盖，不再要求先读；
      // 记一次当前 revision 观察后放行（省一个"先读再写"请求；edit/append 仍受保护）。
      // 0.6.5（失败归因）：这里的旁路原先只记 note、不改 verdict，紧接着仍走 reject——
      // modeA 承诺的"整文件覆盖不要求先读"实际从未生效（code-lcb-abc390_f 第 1 步先
      // read-required-bypassed、后 w1 rejected:read_required，随后三次重试把正文写成
      // `...`）。现在旁路自成一个 allow 分支，reject 只对未旁路的 deny 生效。
      const readRequiredBypassed = verdict.verdict === 'deny' && this.#cfg.review === false
        && cmd.name === 'tf-write' && verdict.reason === 'read_required';
      if (readRequiredBypassed) {
        const rev = this.#ports.revisionFacts.revision(targetPath);
        if (rev !== null) this.#revisionGuard.observeRead(targetPath, rev);
        this.#ledgerWrite('plugin:tf-agent/note', {
          note: 'read-required-bypassed', level: 'debug', path: targetPath, rev: rev ?? 'null', turn, step,
        });
      }
      if (verdict.verdict === 'deny' && !readRequiredBypassed) {
        rec.status = 'rejected';
        rec.detail = `${verdict.reason}: ${verdict.detail}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', reason: verdict.reason, detail: verdict.detail });
        return;
      }
    }

    // ---- 0.6.2（第十一轮 B）：空正文覆盖守卫（benchmark long-chain-18-4）。----
    // 真机形态：模型本想用干净 JSON 重写 config.json，工具调用参数在流中途被截断，
    // 实际到达的 content 只有 "\n"；插件照常执行，把有效配置抹成空文件，回合随即收尾
    //（判分 frac 0.875 = config 检查掉分）。判据刻意收窄：只在 tf-write + body 去空白后
    // 为空 + 目标已存在且**非空**时拒绝；新建空文件（目标缺失 / size=0）照常放行，
    // stat 失败 fail-open（守卫绝不能误伤正常写入）。
    if (cmd.name === 'tf-write' && (cmd.body ?? '').trim() === '') {
      const rawPath = cmd.attrs['path'] ?? '';
      const existingBytes = rawPath === '' ? null : this.#files.nonEmptyTargetBytes(rawPath);
      if (existingBytes !== null && existingBytes > 0) {
        const reason = '目标文件已有内容';
        rec.status = 'failed';
        rec.detail = `empty-overwrite-rejected: ${rawPath} ${reason}，本次正文为空，未改动。参数可能缺失或被截断。`
          + '写入时请在开始与结束标签之间提供原文，例如 <tf-write path="demo.py">\nprint(42)\n</tf-write>。修正后使用新 id。';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', {
          cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'empty-overwrite', path: rawPath, bytes: existingBytes,
        });
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'empty-overwrite-guard', detail: `${rawPath}（${existingBytes} 字节）` });
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'empty-overwrite-guard', path: rawPath, bytes: existingBytes, turn, step });
        return;
      }
    }

    // ---- 0.6.0 正式版（security 缺口）：默认密钥文件拒读（对齐 [TF]/security.py:193-199）。
    // fail-closed 但给出明确出路（装配 allowSensitivePaths 或改用脱敏副本），不是死路。----
    // 读族（tf-read / tf-grep / tf-glob）同一闸：grep/glob 同样会把匹配行/路径灌进上下文；
    // `include` 也按 basename 过密钥模式（`include="*.key"` / `path=".env"` 都拒绝）。
    if (this.#configRef.allowSensitivePaths !== true
      && (cmd.name === 'tf-read' || cmd.name === 'tf-grep' || cmd.name === 'tf-glob')) {
      const pathAttr = cmd.attrs['path'] ?? '';
      const includeAttr = cmd.attrs['include'] ?? '';
      const secretHit = isSecretPath(pathAttr)
        ? pathAttr
        : (includeAttr !== '' && isSecretPath(includeAttr) ? includeAttr : null);
      if (secretHit !== null) {
        rec.status = 'failed';
        rec.detail = secretReadRefusalDetail(secretHit);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'secret-path', detail: rec.detail.slice(0, 200) });
        return;
      }
    }

    // ---- 0.5.4-P8 批次二（H2-⑥）：内容寻址 expect_sha（tf-read / tf-peek）。执行前算内容
    // 哈希（tf-read = 磁盘文件；tf-peek = 句柄原文），匹配 → 一行回执零正文（反馈按 handle
    // 类计）；失配 → 照常执行（正文照给，不做 delta_only——保持简单，失配 = 全文）。
    // 开关关（contentIdentity.enabled=false）= 属性忽略，逐字节现状。----
    if (this.#cfg.contentIdentity.enabled && (cmd.name === 'tf-read' || cmd.name === 'tf-peek') && cmd.attrs['expect_sha'] !== undefined) {
      // 0.5.4 调整批次：expect_sha 大小门控（用户 2026-12-03 裁决）——目标内容 < 2048 字节时
      // 属性被忽略（按普通读取全文返回）；小文件走"一行回执"省不下字节，反而多一次哈希/台账。
      // ≥ 2048 维持现行为（匹配 → 一行回执零正文）。不可得（缺失/超大/密钥）→ 维持现行为。
      const targetBytes = this.#contentBytesFor(cmd);
      if (targetBytes !== null && targetBytes < EXPECT_SHA_MIN_BYTES) {
        this.#ledgerWrite('plugin:tf-agent/command', {
          cmdId: cmd.id, name: cmd.name, kind: 'expect-sha-skipped-too-small',
          bytes: targetBytes, minBytes: EXPECT_SHA_MIN_BYTES,
        });
      } else {
        const expectSha = normalizeSha16(cmd.attrs['expect_sha'] ?? '');
        if (expectSha === null) {
          rec.status = 'failed';
          rec.detail = `bad-expect-sha: "${cmd.attrs['expect_sha']}" 不是 16 位十六进制（sha256 截断口径）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'bad-expect-sha', detail: rec.detail.slice(0, 200) });
          return;
        }
        const actual = this.#contentSha16For(cmd);
        if (actual !== null && actual === expectSha) {
          rec.status = 'ok';
          // S3-10（P8-r1）：回执里给出的 tf-peek 指引必须有真实句柄——回执路径登记一次 obs
          // 观测（tf-read = 磁盘正文；tf-peek = 声明的句柄本身）。此前文案恒说"用 tf-peek"，
          // 但模型手里没有任何句柄可指（指引与事实不一致）。
          const receiptHandle = this.#receiptObservationHandle(cmd, expectSha);
          rec.output = renderReceiptUnchangedLine(expectSha, receiptHandle, cmd.name === 'tf-peek' ? 'handle' : 'disk');
          rec.detail = 'unchanged-sha: 内容与 expect_sha 一致（零正文回执）';
          // 0.6.1 审计 P2：expect_sha 命中是"确认过当前内容"的读取，必须与普通 tf-read
          // 同口径登记读观察——否则紧随的 tf-edit 被 revision guard 判 read_required。
          if (cmd.name === 'tf-read' && this.#ports.revisionFacts !== undefined) {
            const readPath = cmd.attrs['path'] ?? '';
            const rev = this.#ports.revisionFacts.revision(readPath);
            if (rev !== null) this.#revisionGuard.observeRead(readPath, rev);
          }
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', kind: 'unchanged-sha', sha: expectSha, handle: receiptHandle !== '' ? receiptHandle : null });
          return;
        }
        // 失配 / 哈希不可得（文件缺失、超大）→ 照常执行（正文照给）。
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'expect-sha-miss', expected: expectSha, actual: actual ?? null });
      }
    }

    // ---- 0.5.4-P8 批次二（H2-⑥）：tf-verify（内容寻址校验，blocking）——只回一行匹配/
    // 失配结果，不回正文。开关关 = 命令级结构化失败（协议不声明一个会被静默忽略的命令）。----
    if (cmd.name === 'tf-verify') {
      if (!this.#cfg.contentIdentity.enabled) {
        rec.status = 'failed';
        rec.detail = 'content-identity-disabled: tf-verify 未启用（contentIdentity.enabled=false）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'content-identity-disabled' });
        return;
      }
      const declared = normalizeSha16(cmd.attrs['sha'] ?? '');
      if (declared === null) {
        rec.status = 'failed';
        rec.detail = `bad-sha: "${cmd.attrs['sha'] ?? ''}" 不是 16 位十六进制（sha256 截断口径）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'bad-sha', detail: rec.detail.slice(0, 200) });
        return;
      }
      const verifyPath = cmd.attrs['path'] ?? '';
      if (this.#configRef.allowSensitivePaths !== true && isSecretPath(verifyPath)) {
        rec.status = 'failed';
        rec.detail = secretReadRefusalDetail(verifyPath);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'secret-path', detail: rec.detail.slice(0, 200) });
        return;
      }
      const actual = this.#diskSha16(verifyPath);
      const match = actual !== null && actual === declared;
      rec.status = 'ok';
      rec.output = renderVerifyLine(verifyPath, match ? declared : (actual ?? declared), match);
      rec.detail = match ? 'verify: match' : `verify: mismatch（磁盘哈希 ${actual ?? 'unavailable'}）`;
      // P8-r1（S2-候选）：tf-verify 是"内容已核对"的证据，同口径标验收（零正文不等于零证据）。
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', kind: 'verify', path: verifyPath, match, sha: declared, actual: actual ?? null });
      return;
    }

    // ---- 0.5.4（P7c）：投影属性预校验（tf-read / tf-peek）。非法 `re:` 正则在这里就结构化失败
    // （不变量 3：失败可见；与 tf-batch 逐操作投影的 bad-select-regex 同口径），而不是等注入面
    // 才发现。开关关（projection.enabled=false）= 属性忽略，不校验不报错（逐字节现状）。
    if (cmd.name === 'tf-read' || cmd.name === 'tf-peek') {
      const verdict = projectionSpecFromAttrs(this.#projectionAttrsOf(cmd), this.#cfg.projection.enabled);
      if (verdict.error !== null) {
        rec.status = 'failed';
        rec.detail = `${verdict.error}（投影属性来自本 ${cmd.name} 的 select/head/count 声明；修正或去掉 select 后重发）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'bad-select-regex', detail: rec.detail.slice(0, 200) });
        return;
      }
    }

    // ---- 0.5.4（P7a）：投机预取消费（默认关 = 零代码路径）。模型声明的 tf-read 命中
    // 投机缓存 → 结果直接取自预取（不走宿主工具执行），观测/句柄按正常 tf-read 同口径
    // 登记；未命中返回 false，照常执行。开关关时不进本分支（回退点：逐字节现状）。----
    if (cmd.name === 'tf-read' && this.#cfg.speculativePrefetch.enabled) {
      if (this.#consumePrefetch(rec)) return;
    }

    if (cmd.name === 'tf-changes' || cmd.name === 'tf-diff' || cmd.name === 'tf-revert') {
      const result = this.#changes.execute(cmd);
      Object.assign(rec, result);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status:result.status, detail:result.detail });
      if (cmd.name === 'tf-revert' && result.status === 'failed') {
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId:cmd.id, name:cmd.name, status:result.status, detail:result.detail.slice(0,200) });
      }
      return;
    }

    // ---- v0.6.6（P1-3）：tf-history —— 已压缩区间的 BM25F 回查（零模型、确定性）。
    // queries[] 多查询命中；chronological=true 按回合序；handle + [L#] 行号读归档原文。
    if (cmd.name === 'tf-history') {
      if (!this.#cfg.governance.enabled || !this.#cfg.governance.history) {
        rec.status = 'failed';
        rec.detail = 'history-disabled（compactionGovernance.enabled/history 已关闭）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const handle = cmd.attrs['handle'];
      if (handle !== undefined && handle !== '') {
        const doc = this.#historyDocs.find((d) => d.handle === handle)
          ?? (this.#sessionId !== undefined && this.#cfg.governance.wal
            ? recoverHistoryDocument(this.#files.root, this.#cfg.governance.archiveDir, this.#sessionId, handle)
            : null);
        if (doc === null) {
          rec.status = 'failed';
          rec.detail = `unknown-history-handle:${handle}（已归档 ${this.#historyDocs.length} 条；先用 queries 检索）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          return;
        }
        const fromRaw = cmd.attrs['from_line'];
        const toRaw = cmd.attrs['to_line'];
        const columnRaw = cmd.attrs['from_col'];
        if ([fromRaw, toRaw, columnRaw].some((value) => value !== undefined
          && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))))) {
          rec.status = 'failed';
          rec.detail = 'invalid-line-range: from_line、to_line、from_col 须为安全整数';
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          return;
        }
        const from = Number(fromRaw ?? '1');
        const to = toRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(toRaw);
        const read = readHistoryLines(doc, from, to, { maxLines: 80, maxChars: 6_000, fromColumn: Number(columnRaw ?? '1') });
        rec.status = 'ok';
        const next = read.nextLine === undefined ? ''
          : `\n续读: <tf-history handle="${doc.handle}" from_line="${read.nextLine}"${toRaw === undefined ? '' : ` to_line="${Math.max(from, to)}"`}${read.nextColumn === undefined ? '' : ` from_col="${read.nextColumn}"`}/>`;
        rec.output = `[tf-history ${historyLineRef(doc.handle, read.from, read.to)} / ${read.totalLines} lines]\n${read.text}${next}`;
        rec.detail = `${read.text.length} chars（L${read.from}-${read.to}/${read.totalLines}）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle: doc.handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', handle: doc.handle, from: read.from, to: read.to });
        return;
      }
      const raw = cmd.attrs['queries'] ?? cmd.attrs['query'] ?? '';
      const queries = raw.slice(0, 2_000).split(/[,;|\n]/).map((s) => s.trim()).filter((s) => s !== '').slice(0, 8);
      if (queries.length === 0) {
        rec.status = 'failed';
        rec.detail = 'queries-required（tf-history queries="报错关键词,文件路径" 或 query="…"）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const limitRaw = cmd.attrs['limit'];
      if (limitRaw !== undefined && !/^\d+$/.test(limitRaw)) {
        rec.status = 'failed';
        rec.detail = `invalid-limit:${limitRaw}（limit 须为正整数）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      this.#restoreHistoryIndex();
      const hits = searchHistory(this.#historySearchIndex(), queries, {
        chronological: cmd.attrs['chronological'] === 'true',
        limit: limitRaw === undefined ? 10 : Math.min(20, Math.max(1, Number(limitRaw))),
      });
      rec.status = 'ok';
      const historyHeader = `[tf-history hits=${hits.length}]`;
      if (hits.length === 0) {
        rec.output = `${historyHeader} 无命中：${queries.join(' / ')}（已归档 ${this.#historyDocs.length} 条；可用更短关键词或 handle 直接读）`;
        rec.detail = 'no-hits';
      } else {
        rec.output = `${historyHeader}\n${hits.map((hit) => {
          const attrs = [`[L${hit.line}]`, `handle=${hit.handle}`];
          if (hit.tool !== undefined) attrs.push(`tool=${hit.tool}`);
          if (hit.target !== undefined && hit.target !== '') attrs.push(`target=${hit.target}`);
          attrs.push(`score=${hit.score}`);
          return `${attrs.join(' ')}\n  ${hit.snippet}`;
        }).join('\n')}\n（用 tf-history handle=<h> from_line=<L#> to_line=<L#> 读原文）`;
        rec.detail = `${hits.length} hits`;
      }
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', queries, hits: hits.length });
      return;
    }

    // ---- 0.5.4（P6）：声明式批量执行（tf-batch）。一次工具调用承载 N 个只读操作：
    // 内部把 ops 映射成宿主工具调用、单次 executeTools 并行分发，逐操作投影后合成
    // **一个**观测块返回（注入走 #buildInjections 第 3 段的 need_result 通道）。
    // 账本口径：本命令只落 **1 条** plugin:tf-agent/command（不变量 4，不虚报 injected）。
    if (cmd.name === 'tf-batch') {
      await this.#executeBatchCommand(rec, cmd, turn, step);
      return;
    }

    // ---- tf-peek：内核 obs 直接取回（need_result 通道；0.5.0 走 span 账本 + 回合预算）----
    if (cmd.name === 'tf-peek') {
      const handle = cmd.attrs['handle'] ?? '';
      const symbol = cmd.attrs['symbol'];
      const from = Number(cmd.attrs['from_line'] ?? '1');
      const to = cmd.attrs['to_line'] === undefined ? Number.MAX_SAFE_INTEGER : Number(cmd.attrs['to_line']);
      // 0.5.2（审计 C-6）：receipt:N 引用空间——回执是"已发生事实"的最小凭证（路径 + 行数 +
      // 指纹），0.5.1 只把它闪一次就没了：模型跨几步后想确认"我到底写过什么"只能重读文件。
      const receiptRef = /^receipt:(\d+)$/.exec(handle.trim());
      if (receiptRef !== null) {
        const stored = this.#receipts.get(Number(receiptRef[1]));
        if (stored === undefined) {
          rec.status = 'ok';
          // S3-E（R3）：文案与实际行为一致——回执表会话级有界（保留最近 RECEIPT_TABLE_MAX
          // 条，超限淘汰最旧），不存在或已被淘汰都落在这条消息里。
          rec.output = `receipt:${receiptRef[1]} 不存在或已被淘汰（回执表保留最近 ${RECEIPT_TABLE_MAX} 条；可能序号超范围或已被淘汰）`;
          rec.detail = 'unknown-receipt';
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          return;
        }
        rec.status = 'ok';
        rec.output = stored;
        rec.detail = `${stored.length} chars（receipt 引用取回）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', receipt: Number(receiptRef[1]) });
        return;
      }
      // 0.6.0 审查 P2：from_line/to_line 非数字时 Number() → NaN，行段取回会静默返回空串
      // （看似成功的空结果）。显式校验并结构化失败，与 offset 的失败口径一致。
      const fromRaw = cmd.attrs['from_line'];
      const toRaw = cmd.attrs['to_line'];
      if ((fromRaw !== undefined && !/^\d+$/.test(fromRaw)) || (toRaw !== undefined && !/^\d+$/.test(toRaw))) {
        rec.status = 'failed';
        rec.detail = `invalid-line-range: from_line=${fromRaw ?? '-'} to_line=${toRaw ?? '-'}（tf-peek 行号须为非负整数）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      // 0.5.0（§5.2）：handle 支持 request:N 别名（长上下文压缩段的取回地址）
      const handleCandidates = this.#obs.resolveHandleRef(handle);
      // 0.6.0（PE-3）：取回前 stat 校验（文件被外部改动 → [stale] + 新 mtime/size + 重读建议）。
      // 必须发生在任何正文返回之前：旧文不得冒充当前内容。
      // 0.6.0 复查修复：取回点一律使用 fresh（通过守卫的候选），不再直接用 handleCandidates。
      const { fresh: freshCandidates, staleLine: staleVerdict } = this.#filterFreshHandles(handleCandidates);
      if (staleVerdict !== null) {
        rec.status = 'ok';
        rec.output = staleVerdict;
        rec.detail = 'peek-stale';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle, detail: 'peek-stale' });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'peek-stale', handle });
        return;
      }
      // v1.1.0（2.3）：offset（字符级起点）/query（字面续搜）优先于 symbol/行段。
      // 对齐 thinkflow recall.py:34：命中返回 continuation=next offset=N，未命中结构化失败。
      const charOffset = cmd.attrs['offset_chars'] ?? cmd.attrs['offset'];
      const charLimitRaw = cmd.attrs['limit_chars'] ?? cmd.attrs['limit'];
      const query = cmd.attrs['query'];
      // 再评估修正：offset/offset_chars 显式给出但非法（负号/非数字）时结构化失败，
      // 不静默降级到行段取回。
      if (charOffset !== undefined && !/^\d+$/.test(charOffset)) {
        rec.status = 'failed';
        rec.detail = `invalid-offset:${charOffset}（tf-peek offset/offset_chars 须为非负整数字符位置）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      if (charLimitRaw !== undefined && !/^\d+$/.test(charLimitRaw)) {
        rec.status = 'failed';
        rec.detail = `invalid-limit:${charLimitRaw}（tf-peek limit/limit_chars 须为正整数字符数）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const charLimit = charLimitRaw === undefined ? undefined : Math.max(1, Number(charLimitRaw));
      if ((charOffset !== undefined && /^\d+$/.test(charOffset)) || (query !== undefined && query !== '')) {
        // 审查修正：预算耗尽时明确发 [budget] 并 ledger，不静默返回空成功。
        // 0.5.2：peekBudgetChars 未设（0）= 不限制——不再有隐藏的 8000 字符单次上限
        //（那是插件替用户决定"一次能取多少"）。
        const effectiveLimit = this.#cfg.peekBudgetChars > 0
          ? Math.max(0, this.#cfg.peekBudgetChars - this.#peekBudgetUsed)
          : Number.MAX_SAFE_INTEGER;
        if (effectiveLimit <= 0) {
          rec.status = 'ok';
          // PE-4：拒绝文案带"已用/上限/剩余 + 建议窗口"，不让模型盲试。
          rec.output = this.#peekBudgetLine(0);
          rec.detail = 'peek-budget-exhausted';
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          return;
        }
        const picked = freshCandidates
          .map((h) => this.#obs.recallText(h, {
            offset: charOffset === undefined ? undefined : Number(charOffset),
            query,
            limit: charLimit === undefined ? effectiveLimit : Math.min(effectiveLimit, charLimit),
          }))
          .find((r) => r !== null) ?? null;
        if (picked === null) {
          // 0.5.2（审计 C-7）：query 未命中是**正常检索结果**，不是命令失败。
          // 走 failed 会让它进 [tf-stream:error] 通道（被当成协议/执行错误计账、触发重入判定），
          // 而模型实际需要的只是"没找到，换个 offset/先用 tf-grep"。handle 不存在才是失败。
          if (query !== undefined && query !== '') {
            rec.status = 'ok';
            // 0.6.0（PE-1）：未命中必须给候选行段（行号 + 首行，≤2000 字符），按查询词命中数
            // 排序；没有候选就真的只能盲试——这是 0.5.x 的失败点。
            const candidates = freshCandidates
              .flatMap((h) => this.#obs.queryCandidates(h, query, { limit: 3, maxChars: 2000 }))
              .sort((a, b) => (b.score - a.score) || (a.line - b.line))
              .slice(0, 3);
            const candidateText = candidates.length === 0
              ? ''
              : `\n候选行段（按查询词命中数排序，≤3 条）：\n${candidates
                .map((c) => `L${c.line} ${c.text}${c.score === 0 ? '（无查询词命中，文件头部行）' : `（命中 ${c.score} 次）`}`)
                .join('\n')}`;
            rec.output = `query 未命中：${query}（handle=${handle} 中不存在该字面量）。先按候选行段用 from_line/to_line 取回，或改用 offset=<字符位置> / symbol=<符号名>。${candidateText}`;
            // 响应预算：PE-1 要求整条响应 ≤2000 字符（含提示行）。
            if (rec.output.length > 2000) rec.output = `${rec.output.slice(0, 1990)}…（已截断）`;
            rec.detail = 'query-not-found';
            this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
            this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail, query, candidates: candidates.map((c) => c.line) });
            return;
          }
          rec.status = 'failed';
          rec.detail = `unknown-handle:${handle}（offset 取回）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          return;
        }
        rec.status = 'ok';
        rec.output = `chars ${picked.start}-${picked.end}${picked.continuation === null ? '' : `（${picked.continuation}）`}\n${picked.text}`;
        rec.detail = `${picked.text.length} chars（offset/query 字符级取回）`;
        this.#peekBudgetUsed += picked.text.length;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle: freshCandidates[0] ?? handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', handle, offset: charOffset, query, chars: picked.text.length });
        return;
      }
      // 0.5.0（Appendix B）：symbol 属性 → 符号定位取回（±40 行窗口；§7.2 问题 1 修复）。
      // 符号命中按窗口区间走 span 账本（recordDelivered 由 peek 结果注入时统一登记）。
      if (symbol !== undefined && symbol !== '') {
        const symbolHit = freshCandidates
          .map((h) => this.#obs.peekBySymbol(h, symbol, this.#requestCount))
          .find((r) => r !== null) ?? null;
        if (symbolHit === null) {
          const workInFlight = [...this.#commands.values()].some(
            (r) => r.cmd.name !== 'tf-peek' && (r.status === 'pending' || r.status === 'dispatched'),
          );
          if (workInFlight) {
            rec.status = 'dispatched';
            rec.detail = 'deferred: handle/symbol 未就绪，流末重试';
            this.#deferredPeeks.push({ rec, turn, step });
            this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'dispatched', detail: rec.detail });
            return;
          }
          rec.status = 'failed';
          rec.detail = `unknown-symbol:${symbol}（handle=${handle}）——用 tf-grep 先定位符号所在文件，或核对 handle`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          return;
        }
        if (this.#cfg.peekBudgetChars > 0 && symbolHit.text.length > this.#cfg.peekBudgetChars - this.#peekBudgetUsed) {
          // PE-4：同样的"已用/上限/剩余 + 建议窗口"口径（符号窗口可用 from_line 收窄）。
          const budgetLine = this.#peekBudgetLine(symbolHit.text.length);
          rec.status = 'ok';
          rec.output = budgetLine;
          rec.detail = 'peek-budget-exhausted';
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          return;
        }
        rec.status = 'ok';
        rec.output = `L${symbolHit.from}-${symbolHit.to}（符号 ${symbol} 定义于 L${symbolHit.line}，±40 行窗口）\n${symbolHit.text}`;
        rec.detail = `${symbolHit.text.length} chars（symbol=${symbol} → L${symbolHit.line}）`;
        this.#peekBudgetUsed += symbolHit.text.length;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle: freshCandidates[0] ?? handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', handle, symbol: symbol, line: symbolHit.line, chars: symbolHit.text.length });
        return;
      }
      const spanResult = freshCandidates.length > 0 ? this.#obs.peekWithLedger(freshCandidates[0]!, from, to, this.#requestCount) : null;
      const content = spanResult === null
        ? (freshCandidates.length > 1 ? freshCandidates.map((h) => this.#obs.peek(h, from, to)).find((c) => c !== null) ?? null : null)
        : (spanResult.kind === 'unchanged' ? spanResult.line : spanResult.text);
      if (spanResult === null && content === null) {
        // 同流乐观 peek（句柄所在命令还在执行）：延迟到流末 drain 后重试一次（上游语义
        // "信息工具先等之前的写入"的驱动器侧实现）；流末仍无此句柄才按失败注入。
        const workInFlight = [...this.#commands.values()].some(
          (r) => r.cmd.name !== 'tf-peek' && (r.status === 'pending' || r.status === 'dispatched'),
        );
        if (workInFlight) {
          rec.status = 'dispatched';
          rec.detail = 'deferred: handle 未就绪，流末重试';
          this.#deferredPeeks.push({ rec, turn, step });
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'dispatched', detail: rec.detail });
          return;
        }
        rec.status = 'failed';
        rec.detail = `unknown-handle:${handle}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      // 0.5.0（§7.3(3)）：回合取回预算——超预算返回 [budget] 一行（不允许静默继续）。
      // 0.6.0（PE-4）：`[unchanged]` 是"不重发正文"的一行指针，只计命令数、不占正文预算
      // （它本身就是省正文的产物——再拿它扣预算等于惩罚去重）。
      const unchangedSpan = spanResult !== null && spanResult.kind === 'unchanged';
      rec.status = 'ok';
      // v0.6.6（P1-4 / P0-3）：记录取回与"被引用过的句柄"——重读率指标的数据源，
      // 也是大观测退役"被后续步骤引用过"的判据。
      if (this.#cfg.governance.enabled && content !== null) {
        const refHandle = freshCandidates[0] ?? handle;
        this.#peekedHandles.add(refHandle);
        if (this.#peekedHandles.size > 512) {
          const oldest = this.#peekedHandles.values().next().value;
          if (oldest !== undefined) this.#peekedHandles.delete(oldest);
        }
        const rereadKey = `tf-peek|${refHandle}|${from}-${to}`;
        const repeated = this.#governance.recordRetrieval(rereadKey);
        if (repeated) {
          this.#ledgerWrite('plugin:tf-agent/command', {
            event: 'reread-repeat', cmdId: cmd.id, handle: refHandle, from, to,
          });
        }
      }
      // 0.5.4（P7c）：投影属性在结果进入注入面前应用（复用 tf-batch 的 projectOutput，同一
      // 固定次序）。投影生效时：正文 = 投影结果（count=true 时纯数字）；预算与台账按**实际
      // 注入字节**计（判定与记账同一个数——PE-4 口径）；且**不登记 span 投递**（过滤行 ≠ 原文
      // 行区间，登记会污染 span 账本）。bad-select-regex 已在执行入口结构化失败，此处防御性
      // 回退为原文。
      const peekProjSpec = this.#projectionSpecFor(cmd);
      const peekProjAttempt = peekProjSpec !== null && content !== null && content !== '' && !unchangedSpan
        ? projectOutput(content, peekProjSpec, this.#cfg.toolBatch.defaultHead)
        : null;
      const peekProjected = peekProjAttempt !== null && !('error' in peekProjAttempt);
      const peekBody = peekProjAttempt !== null && !('error' in peekProjAttempt) ? peekProjAttempt.text : (content ?? '');
      rec.output = peekBody;
      rec.detail = `${(peekBody ?? '').length} chars${spanResult?.kind === 'unchanged' ? '（span 命中：不重发正文）' : spanResult?.kind === 'partial' ? `（${spanResult.note}）` : ''}`;
      // 0.6.0（PE-4）：判定与记账用**同一个数**（实际注入块长度）——此前判定看正文、
      // 记账看整块，会出现"判定放行、记账超限"的口径漂移。
      if (!unchangedSpan && this.#cfg.peekBudgetChars > 0 && rec.output.length > 0) {
        const remaining = this.#cfg.peekBudgetChars - this.#peekBudgetUsed;
        if (rec.output.length > remaining) {
          const budgetLine = this.#peekBudgetLine(rec.output.length);
          rec.output = budgetLine;
          rec.detail = `peek-budget-exhausted: ${budgetLine}`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'peek-budget', handle, used: this.#peekBudgetUsed, cap: this.#cfg.peekBudgetChars });
          return;
        }
      }
      // 0.6.2：同区间重复 peek 的内容去重（不依赖 spanLedger）。真机里同一句柄同一行段
      // 被循环取回 6 次，每次整段重发；命中未变化时只回一行 [unchanged] + 下一步命令。
      // 放在预算判定之后：超限窗口仍按预算拒绝（PE-4a 口径），未超限才回 unchanged。
      if (content !== null && spanResult?.kind !== 'unchanged') {
        const windowKey = `${handle}|L${from}-${to}`;
        const windowHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
        const seenWindow = this.#peekWindowSeen.get(windowKey);
        if (seenWindow !== undefined && seenWindow.hash === windowHash) {
          rec.status = 'ok';
          rec.output = `[unchanged] ${handle} L${from}-${to}（与 req#${seenWindow.request} 投递内容一致，未变化）。`
            + '要找别的内容：先 tf-grep 定位行号，或用 tf-peek offset=<字符位置>（offset_chars 不是行号）。';
          rec.detail = 'unchanged（同区间重复 peek）';
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle, detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', kind: 'peek-unchanged', handle, from, to });
          return;
        }
        this.#peekWindowSeen.set(windowKey, { hash: windowHash, request: this.#requestCount });
      }
      if (content !== null && spanResult !== undefined && spanResult !== null && spanResult.kind !== 'unchanged' && !peekProjected) {
        // 投递记账（span 账本）：本次正文进入上下文，登记已投递区间。
        // P7c：投影形态不登记（进入上下文的是过滤行，不是 from-to 区间的原文）。
        this.#obs.recordDelivered(spanResult.handle, spanResult.from, spanResult.to, this.#requestCount);
      }
      if (content !== null && !unchangedSpan) this.#peekBudgetUsed += rec.output.length;
      // 与口径一致：预算与台账都记整块长度（正文长度单列，便于对账）
      const outputChars = rec.output.length;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', handle, detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'ok', handle, chars: outputChars, bodyChars: (content ?? '').length, spanKind: spanResult?.kind ?? 'content' });
      return;
    }

    // Optional checklist. Item text is opaque, including any '::' suffix.
    if (cmd.name === 'tf-plan') {
      if (!this.#cfg.enablePlan) {
        rec.status = 'failed';
        rec.detail = 'plan-disabled: 任务清单未启用（enablePlan: false）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const items = parsePlanItems(cmd.body ?? '');
      const activeDup = planActiveDuplicates(cmd.body ?? '');
      if (activeDup > 0) {
        this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'plan-active-duplicate', detail: `${activeDup} 条额外活动项声明被忽略：一次最多一个活动项（对齐上游 in_progress 唯一约束）` });
        this.#ledgerWrite('plugin:tf-agent/plan', { revision: (this.#plan?.revision ?? 0) + 1, fault: 'plan-active-duplicate', ignored: activeDup });
      }
      if (items.length === 0) {
        rec.status = 'failed';
        rec.detail = 'bad-plan: tf-plan body 需要至少一行清单项（格式：- [id] 描述）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const next = new Map<string, ChecklistItem>();
      for (const item of items) {
        next.set(item.id, { text: item.text, status: item.active ? 'in_progress' : 'open' });
      }
      const revision = (this.#plan?.revision ?? 0) + 1;
      this.#plan = { revision, items: next };
      rec.status = 'ok';
      rec.detail = `plan v${revision}: ${items.length} 个清单项`;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
      this.#record({ seq: ++DRIVER_SEQ, kind: 'plan', revision, open: [...next.values()].filter((i) => i.status === 'open').length, total: next.size });
      this.#ledgerWrite('plugin:tf-agent/plan', { revision, cmdId: cmd.id, items: items.map((i) => ({ id: i.id, text: i.text, status: next.get(i.id)!.status })) });
      return;
    }

    // ---- tf-code：程序化工具调用（PTC 桥接；缺端口或未显式开启 → 命令级失败并引导改道）----
    if (cmd.name === 'tf-code') {
      const executor = this.#ports.executeCode;
      if (executor === undefined || !this.#cfg.codeEnabled) {
        rec.status = 'failed';
        rec.detail = 'no-code-channel: tf-code 未开启（K1 默认关闭；需显式 enableCode: true 且宿主提供 ctx.ptcRuntime 服务缝（@deepseek-ai/dsh-ptc-runtime）后才可用），改道 tf-bash/tf-write';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        return;
      }
      const timeoutAttr = cmd.attrs['timeout'];
      const timeoutMs = timeoutAttr !== undefined && /^\d+$/.test(timeoutAttr) ? Number(timeoutAttr) : this.#cfg.codeTimeoutMs;
      // b 通道 PTC 对齐（第 2 轮）：解析 format/state/sandbox 属性 → PTC resolve 扩展。
      const formatAttr = cmd.attrs['format'];
      const programFormat = formatAttr === 'function-body' || formatAttr === 'repl' || formatAttr === 'script' ? formatAttr : undefined;
      if (formatAttr !== undefined) {
        // 再评估修正：format 请求必须落 ledger（可复算），且如实标注"实际形态由宿主决定"。
        this.#ledgerWrite('plugin:tf-agent/code', {
          cmdId: cmd.id, requestedFormat: formatAttr, accepted: programFormat !== undefined,
          note: '实际执行形态由宿主 runtime.programFormat 决定，插件不改写 resolve',
        });
        if (programFormat === undefined) {
          this.#warn(`tf-code ${cmd.id} 的 format=${formatAttr} 非法（应 function-body|repl|script），已忽略`);
        }
      }
      const stateAttr = cmd.attrs['state'];
      // 审查修正：release 判断必须在 owner 创建之前——否则"释放一个从未建立的状态域"
      // 会先被创建再释放，永远不报 state-not-found（隐藏拼写错误）。
      if (cmd.attrs['release'] === 'true') {
        const releaseState = stateAttr ?? '';
        const known = this.#codeStateOwners.get(releaseState);
        if (known === undefined) {
          rec.status = 'failed';
          rec.detail = `state-not-found:${releaseState || '(未指定 state)'}（无保留态可释放；用 tf-code state="名" 先建立状态域）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { release: releaseState, cmdId: cmd.id, status: 'failed', reason: 'state-not-found' });
          return;
        }
        const runtime = this.#ports.ptcRuntimeRelease;
        // 再评估修正：无释放端口时不得"什么都没释放却报成功"——判 failed 并保留身份映射。
        if (runtime === undefined) {
          rec.status = 'failed';
          rec.detail = `release-unavailable:${releaseState}（宿主未提供 ptcRuntimeRelease，无法清空保留态；身份映射保留供重试）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { release: releaseState, cmdId: cmd.id, status: 'failed', reason: 'release-unavailable' });
          return;
        }
        try {
          // 0.5.3 修复：这里此前写的是 `runtime(owner)`，而 `owner` 在该作用域里从未声明
          // （`let owner` 在下方 state 分支的块内）——运行时抛 ReferenceError 被 catch 吞成
          // "release-failed"，于是 release=true 永远释放不了宿主保留态。
          await runtime(known.owner);
          this.#codeStateOwners.delete(releaseState);
          rec.status = 'ok';
          rec.detail = `state released: ${releaseState}`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { release: releaseState, cmdId: cmd.id, status: 'ok' });
        } catch (error) {
          rec.status = 'failed';
          rec.detail = `release-failed:${releaseState}（${error instanceof Error ? error.message : String(error)}）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { release: releaseState, cmdId: cmd.id, status: 'failed', reason: 'release-failed' });
          this.#warn(`tf-code release ${releaseState} 失败`, error);
        }
        return; // 只释放，不执行程序体
      }
      let stateOwner: object | undefined;
      // 0.5.2（审计 M5）：stateOwner 的"策略未变"门——宿主按对象身份保留内存态，
      // 若本次 sandbox 策略与建立该状态域时不同，继续传同一个 owner 等于让旧程序在
      // **更宽的**沙箱里带着旧内存继续跑。策略一旦变化就换身份（旧态自然失效）。
      const sandboxAttr = cmd.attrs['sandbox'];
      const requestedMode = sandboxAttr === undefined ? undefined : normalizeSandboxMode(sandboxAttr);
      if (sandboxAttr !== undefined && requestedMode === undefined) {
        rec.status = 'failed';
        rec.detail = `invalid-attribute: sandbox="${sandboxAttr}" 不在白名单内（read-only | workspace-write | danger-full-access）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, status: 'failed', reason: 'invalid-sandbox-mode' });
        return;
      }
      // ---- 0.5.3：单次提权（宿主 run_code 的 sandbox_permissions/justification 同构）----
      // 宿主语义（dsh-tool-executor-ptc/src/ptc.ts）：两个参数必须成对出现；审批只覆盖**本次**
      // 程序执行；提权后的这次执行**不携带 stateOwner**（旧内存态不得在更宽策略里复活）。
      const escalationAttr = cmd.attrs['sandbox_permissions'];
      const justificationAttr = cmd.attrs['justification'];
      let escalated: { policy: unknown; mode: string } | undefined;
      if ((escalationAttr === undefined) !== (justificationAttr === undefined)) {
        rec.status = 'failed';
        rec.detail = 'invalid-attribute: sandbox_permissions 与 justification 必须成对出现（提权需要一句理由给用户看）';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, status: 'failed', reason: 'escalation-pair-missing' });
        return;
      }
      if (escalationAttr !== undefined) {
        const target = normalizeSandboxMode(escalationAttr);
        if (target === undefined || target === 'read-only') {
          rec.status = 'failed';
          rec.detail = `invalid-attribute: sandbox_permissions="${escalationAttr}" 不是合法的提权目标（只允许 workspace-write | danger-full-access）`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, status: 'failed', reason: 'invalid-escalation-target' });
          return;
        }
        const standing = this.#ports.resolveSandboxPolicy?.();
        const approve = this.#ports.approveEscalation;
        const standingMode = (standing as { mode?: unknown } | undefined)?.mode;
        if (standing === undefined || approve === undefined || typeof standingMode !== 'string') {
          rec.status = 'failed';
          rec.detail = 'escalation-unavailable: 宿主未提供沙箱策略/审批服务，无法提权（不要绕过沙箱；改道声明能力或请用户调整策略）';
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, status: 'failed', reason: 'escalation-unavailable' });
          return;
        }
        try {
          const approvedMode = await approve(
            {
              requestedMode: target,
              justification: justificationAttr ?? '',
              effectiveMode: standingMode,
              subject: 'program',
            },
            {
              ...(this.#agentRef === undefined ? {} : { agent: this.#agentRef }),
              callId: cmd.id,
              toolName: 'tf-code',
              signal: this.#commandSignal(),
            },
          );
          escalated = { policy: { ...(standing as Record<string, unknown>), mode: approvedMode }, mode: approvedMode };
          this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, escalation: 'approved', from: standingMode, to: approvedMode, note: '单次生效，不落盘' });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rec.status = 'failed';
          rec.detail = `escalation-denied: ${detail}`;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
          this.#ledgerWrite('plugin:tf-agent/code', { cmdId: cmd.id, status: 'failed', reason: 'escalation-denied', detail: detail.slice(0, 200) });
          return;
        }
      }
      if (stateAttr !== undefined && stateAttr !== '' && escalated !== undefined) {
        // 宿主同构：提权执行不携带 stateOwner——旧内存态不得在新策略下复活。
        this.#ledgerWrite('plugin:tf-agent/code', {
          cmdId: cmd.id, state: stateAttr, dropped: true, reason: 'sandbox 单次提权：本次执行不携带 stateOwner',
        });
        this.#warn(`tf-code state="${stateAttr}" 在提权执行中不生效（宿主契约：策略变化后的执行使用全新环境）`);
      }
      if (stateAttr !== undefined && stateAttr !== '' && escalated === undefined) {
        const known = this.#codeStateOwners.get(stateAttr);
        if (known !== undefined && known.mode !== requestedMode) {
          this.#ledgerWrite('plugin:tf-agent/code', {
            cmdId: cmd.id, state: stateAttr, dropped: true,
            reason: `sandbox 策略变化（${known.mode ?? 'default'} → ${requestedMode ?? 'default'}）`,
          });
          this.#warn(`tf-code state="${stateAttr}" 的沙箱策略已变化（${known.mode ?? 'default'} → ${requestedMode ?? 'default'}）：保留态按宿主契约作废（不跨策略复用内存）`);
          this.#codeStateOwners.delete(stateAttr);
        }
        let owner = this.#codeStateOwners.get(stateAttr)?.owner;
        if (owner === undefined) {
          owner = {};
          this.#codeStateOwners.set(stateAttr, { owner, ...(requestedMode === undefined ? {} : { mode: requestedMode }) });
        }
        stateOwner = owner;
      }
      const sandboxPolicy = escalated !== undefined
        ? escalated.policy
        : (requestedMode !== undefined && this.#ports.resolveSandboxPolicy !== undefined
          ? this.#ports.resolveSandboxPolicy(requestedMode)
          : undefined);
      // errorClass：对齐宿主 ptc.ts:691 的 ToolCallError 契约（bindings namespace 类型化拒绝）。
      // 插件不改宿主语义，只在启用 PTC 扩展时带上同一契约值。
      const errorClass = stateOwner !== undefined || sandboxPolicy !== undefined
        ? { name: 'ToolCallError', memberNameProperty: 'toolName' }
        : undefined;
      const ptc: import('../entry/ptc-bridge.ts').PtcResolveExtensions | undefined =
        stateOwner === undefined && sandboxPolicy === undefined && errorClass === undefined
          ? undefined
          : { ...(stateOwner === undefined ? {} : { stateOwner }), ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }), errorClass };
      let outcome;
      try {
        outcome = await executor({
          ...(ptc === undefined ? {} : { ptc }),
          callId: cmd.id,
          // 宿主契约：子调用审计事件带 rootCallId（缺省时宿主取 callId；这里显式给出）。
          rootCallId: cmd.id,
          code: cmd.body ?? '',
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          // K4：回合 signal 直通（cancel 传导到 runtime；不再用独立且永不触发的 controller）
          signal: this.#commandSignal(),
          // K2：会话工作区（与 tf-write/tf-read 同一解析语义；未解析到则由宿主取默认目录）
          ...(this.#sessionCwd === undefined ? {} : { cwd: this.#sessionCwd }),
          ...(this.#agentRef === undefined ? {} : { agent: this.#agentRef }),
        });
      } catch (error) {
        // 执行器自身异常（fail-open）：结构化失败 + 告警，不静默吞
        rec.status = 'failed';
        rec.detail = `code-executor-error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail.slice(0, 200) });
        this.#warn(`tf-code ${cmd.id} 执行异常`, error);
        return;
      }
      // 观测登记（code 族：成功 full 首次/变化注骨架；失败一律 full）
      // 0.5.2（审计 M10）：观测正文 = logs + result 并列（宿主体裁），句柄取回也能拿到日志。
      const codeOutput = joinCodeOutput(outcome.valueJson, outcome.logs);
      const observation = this.#obs.observe({
        tool: 'tf-code',
        ok: outcome.ok,
        key: observationKey(cmd),
        content: outcome.ok ? codeOutput : joinCodeOutput(undefined, outcome.logs, outcome.error ?? 'unknown'),
        callId: cmd.id,
      });
      rec.observation = observation;
      rec.handle = observation.handle ?? undefined;
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'observation',
        handle: observation.handle, key: observationKey(cmd),
        infoGain: observation.info_gain, reason: observation.reason,
      });
      // K2 沙箱事实记账（成功与失败都记；enforcement=partial 必须显式可见）
      const sandbox = outcome.sandbox;
      if (sandbox !== undefined) {
        this.#record({
          seq: ++DRIVER_SEQ, kind: 'sandbox',
          cmdId: cmd.id, mode: sandbox.mode, enforcement: sandbox.enforcement,
          denied: sandbox.denied === true,
        });
        this.#ledgerWrite('plugin:tf-agent/command', {
          cmdId: cmd.id, name: cmd.name, sandbox: true,
          mode: sandbox.mode, enforcement: sandbox.enforcement, denied: sandbox.denied,
          cwd: outcome.cwd ?? this.#sessionCwd ?? null,
        });
      }
      if (!outcome.ok) {
        rec.status = 'failed';
        // K3 结构化失败注入：kind + 可重试结论 + 诊断（含沙箱事实）+ 程序日志正文。
        // 0.5.2（审计 M10）：宿主把一次运行的输出渲染成 {logs, sandbox, result} 并列三元组
        //（`logs.join("\n")` 与 `result` 同块回给模型）。0.5.1 只回 200 字符 "logs tail"，
        // 于是程序自己打印的诊断被丢弃——模型看到 "exit 1" 却看不到原因，只能盲改。
        const kind = outcome.kind ?? 'exception';
        const retryable = outcome.retryable === true;
        const head = `[kind=${kind} retry=${retryable ? 'yes' : 'no'}] ${outcome.error ?? 'unknown'}`;
        const logsBody = codeLogsBody(outcome.logs, this.#cfg.codeValueInjectLimit);
        // P8-r2（S1-2）：失败 detail 过 redactSecrets——程序 print 密钥再 throw 时，
        // 这段（error 诊断 + logs 正文）经 #collectIssues 进 [tf-stream:error]（不变量 6）。
        rec.detail = redactSecrets(logsBody === null ? head : `${head}\n${logsBody}`);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', {
          cmdId: cmd.id, name: cmd.name, status: 'failed', kind, retryable,
          logsChars: (outcome.logs ?? '').length,
          detail: (outcome.error ?? '').slice(0, 200),
        });
        return;
      }
      rec.status = 'ok';
      // P8-r2（S2-2）：barrier 成功 = 代码/环境事实变化 → run 谓词缓存键推进（下一 verdict 必重跑）。
      // P8-r3（S2-3）：tf-code 是任意程序，静态不可判 → 仍一律推进（保守方向）。
      // P8-r2（S2-6）：程序可改任意路径——写路径不可枚举，预取/sha 缓存整表失效
      // （不变量 2/3：写后读必须看到新内容）。
      // P8-r3（S3-8）：失效条件此前只覆盖"内环开启且 allowWrite"——**默认桥接通道**
      // （codeLoop 关、绑定面仍带 tools.write）成功写完文件后缓存完全不失效，随后 tf-read /
      // 预取会读到旧内容。现在：①内环允许写 → 失效；②内环关闭（默认桥接，写绑定在）→ 失效；
      // 只有"内环开启且写族被过滤掉"这一种（写不可能发生）才跳过。
      if (!this.#cfg.codeLoop.enabled || this.#cfg.codeLoop.allowWrite) {
        this.#clearWriteDependentCaches('code-loop-write');
      }
      const valueJson = outcome.valueJson ?? '';
      const logsBody = codeLogsBody(outcome.logs, this.#cfg.codeValueInjectLimit);
      rec.detail = `${valueJson.length} chars${logsBody === null ? '' : ` + logs ${(outcome.logs ?? '').length} chars`}`;
      // F3：首成功/变化结果完整注入——值在上限内时挂到 rec.output（need_result 通道），
      // 超限保持骨架 + 句柄形态（中间结果不回灌的红线不破）。
      // 0.5.2：上限 0 = 不限制；logs 与 result 并列注入，超预算只截 logs、不吞 result。
      //（P8-r3 S3-9：上两行此前重复出现两份，已删。）
      // 0.5.4-P8（H1-②）：codeLoop 开启时**只回投影结果**——无论首成功（full）还是骨架，
      // 注入值一律过 head 行截断（默认 40 行；原文完整在观测句柄里，tf-peek 可取回）。
      // 关闭时逐字节现状（仅骨架路径注入）。
      const inject = joinCodeOutput(valueJson, outcome.logs, undefined, this.#cfg.codeValueInjectLimit);
      if (inject.trim() !== '') {
        if (this.#cfg.codeLoop.enabled) {
          rec.output = headTruncateText(inject, this.#cfg.codeLoop.headLines);
        } else if (observation.payload.kind === 'skeleton') {
          rec.output = inject;
        }
      }
      // 0.5.0（§5.6(1)）：效果落账（标准通道折叠单元 = 单次工具调用）
      this.#recordEffect(cmd, rec, valueJson);
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok',
        handle: rec.handle, infoGain: observation.info_gain, detail: rec.detail,
      });
      this.#ledgerWrite('plugin:tf-agent/command', {
        cmdId: cmd.id, name: cmd.name, status: 'ok',
        handle: rec.handle, infoGain: observation.info_gain, chars: valueJson.length,
        valueInjected: rec.output !== undefined,
        enforcement: sandbox?.enforcement,
      });
      return;
    }

    // ---- tf-write / tf-read / tf-edit / tf-append / tf-grep / tf-glob / tf-bash / tf-call：映射原生工具，单命令批执行 ----
    let mapped: { name: string; arguments: Record<string, unknown> } | null = null;
    let result: ToolBatchResultLike | undefined;
    // 0.6.2：驱动器内部完成的操作（追加 / 字符级读 / 文件原语 / 递归 glob）用一个本地
    // 结果走同一条观测与记账路径——不伪造宿主工具调用，也不复制成功/失败簿记。
    let localResult: { content: string; isError?: boolean } | null = null;
    // v0.4.0（P2/G2）：tf-call 通用调用通道——name 在冻结工具面内校验（unknown-tool 结构化
    // 失败 + 前缀建议），body 必须是 JSON 对象（bad-json-arguments 结构化失败）。校验不占
    // 请求 token（错误只进下一请求注入）；工具面缺席（L2）时引导回 tf-* 命令。
    if (cmd.name === 'tf-call') {
      const toolName = cmd.attrs['name'] ?? '';
      let nameError = this.#surface.validateCallName(toolName);
      // 0.6.2：宿主没有 delete_file/move_file 时给出本插件原语，而不是只说 unknown-tool。
      const alias = TOOL_NAME_ALIASES[toolName.toLowerCase()];
      if (nameError !== null && alias !== undefined) nameError = `${nameError}；改用 ${alias}`;
      let args: unknown;
      let argsError: string | undefined;
      if (nameError === null) {
        try {
          args = JSON.parse((cmd.body ?? '').trim());
          if (args === null || typeof args !== 'object' || Array.isArray(args)) {
            argsError = 'tf-call body 必须是 JSON 对象（键值参数表），不是数组或标量';
          }
        } catch {
          argsError = 'tf-call body 不是合法 JSON：核对引号转义（属性值内的 " 要写成 \\"）后重发';
        }
      }
      if (nameError !== null || argsError !== undefined) {
        rec.status = 'failed';
        rec.detail = (nameError ?? argsError)!.slice(0, 500);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: nameError !== undefined ? 'unknown-tool' : 'bad-json-arguments', detail: rec.detail.slice(0, 200) });
        return;
      }
      mapped = { name: toolName, arguments: args as Record<string, unknown> };
    } else if (this.#files.isAppendCommand(cmd)) {
      // 0.6.2（P0）：tf-append 无 anchor / anchor="eof" / tf-edit mode="append" 不再映射
      // 不存在的宿主 apply_patch——直接 fs.appendFileSync；失败回退 read→write（宿主 write）。
      const local = this.#files.localAppend(cmd);
      if (local.ok) {
        localResult = { content: local.detail };
        mapped = { name: LOCAL_TOOL_NAME, arguments: {} };
      } else {
        const fallback = this.#files.appendViaWrite(cmd);
        if ('error' in fallback) {
          localResult = { content: `${local.detail}\n${fallback.error}`, isError: true };
          mapped = { name: LOCAL_TOOL_NAME, arguments: {} };
        } else {
          mapped = fallback;
        }
      }
    } else if (this.#files.isLocalReadCommand(cmd)) {
      const local = this.#files.localRead(cmd);
      localResult = local;
      mapped = { name: LOCAL_TOOL_NAME, arguments: {} };
    } else if (cmd.name === 'tf-mv' || cmd.name === 'tf-rm' || cmd.name === 'tf-mkdir' || cmd.name === 'tf-stat') {
      localResult = this.#files.localFsPrimitive(cmd);
      mapped = { name: LOCAL_TOOL_NAME, arguments: {} };
    } else if (cmd.name === 'tf-glob' && cmd.attrs['recursive'] !== undefined) {
      localResult = this.#files.localGlob(cmd);
      mapped = { name: LOCAL_TOOL_NAME, arguments: {} };
    } else {
      mapped = this.#cfg.toolMapping.toToolCall(cmd);
    }
    // 0.6.1（110 题归因 P0）：Windows 默认宿主只有 pwsh，但模型按 POSIX 写命令
    //（ls -la / && / python3），115/1337 条工具结果是方言解析错误。
    // 0.6.2（ISSUE-1）：**不再「有 bash 工具名就当 bash」**——v0.6.1 探针证明宿主把
    // `bash` 工具路由到 pwsh 执行器（输出带 $OutputEncoding 前导、报 Get-ChildItem 参数
    // 错误）。
    // v0.6.6：工具面里注册了本插件的 `streambash`（真 Git Bash，见 src/entry/streambash.ts）
    // 时**优先它**——名字与执行器一一对应，不再依赖输出特征猜方言。显式
    // `shellTool: bash|pwsh|streambash` 仍然优先，但目标工具缺席时按
    // 首选 > streambash > pwsh > bash 回退（不把 tf-bash 打到不存在的工具上）。
    if (mapped !== null && cmd.name === 'tf-bash' && this.#cfg.shellTool !== 'custom') {
      const target = this.#shellToolTarget(mapped.name);
      if (mapped.name !== target) mapped = { name: target, arguments: mapped.arguments };
    }
    // 0.6.2：显式 shellTool="cmd" —— 仍走宿主 shell 工具，但命令由 cmd.exe /d /s /c 执行
    //（Windows 原生语法：& && | 重定向合法，node -e 双引号最稳）。内层双引号按 PowerShell
    // 规则用反引号转义；复杂脚本建议先 tf-write 成 .cmd/.ps1 再执行。
    if (mapped !== null && cmd.name === 'tf-bash' && this.#cfg.shellTool === 'cmd') {
      const rawCmd = cmd.attrs['cmd'] ?? '';
      const escaped = rawCmd.replace(/"/g, '`"');
      mapped = {
        name: mapped.name,
        arguments: { ...mapped.arguments, command: `cmd.exe /d /s /c "${escaped}"` },
      };
    }
    // 0.6.2：shellSandbox=off / DSH_SANDBOX=off 的逃生门——在宿主支持 sandbox_permissions 时
    // 预请求 danger-full-access（需用户在宿主的批准提示里确认）。默认 inherit 不动策略。
    if (mapped !== null && cmd.name === 'tf-bash' && this.#cfg.shellSandbox === 'off') {
      const args = mapped.arguments as Record<string, unknown>;
      if (args['sandbox_permissions'] === undefined) {
        args['sandbox_permissions'] = 'danger-full-access';
        args['justification'] = '用户显式设置 shellSandbox=off / DSH_SANDBOX=off：tf-bash 需要绕过沙箱初始化失败以继续任务。';
        this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'shell-sandbox-escape-hatch', cmdId: cmd.id, turn });
      }
    }
    // ---- 0.6.0 收口（核验 P1-1）：tf-call 旁路封堵——通用调用体的路径参数命中密钥模式即拒
    //（tf-read 拒读不能是纸面闸门：模型改用 tf-call name="read" {"path":".env"} 即可绕过）。
    // 判定用与 tf-read 同一套 isSecretPath；出路文案一致（allowSensitivePaths / 脱敏副本）。---
    if (cmd.name === 'tf-call' && this.#configRef.allowSensitivePaths !== true && mapped !== null) {
      const argsRecord = mapped.arguments as Record<string, unknown> | undefined;
      let hitPath: string | null = null;
      if (argsRecord !== null && typeof argsRecord === 'object' && !Array.isArray(argsRecord)) {
        for (const key of PATH_ARG_KEYS) {
          const value = argsRecord[key];
          if (typeof value === 'string' && value !== '' && isSecretPath(value)) { hitPath = value; break; }
        }
      }
      if (hitPath !== null) {
        rec.status = 'failed';
        rec.detail = secretReadRefusalDetail(hitPath);
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'secret-path-via-call', detail: rec.detail.slice(0, 200) });
        return;
      }
    }
    // F6 写前意图：变更类命令（tf-write/tf-edit/tf-append）在派发到宿主工具**之前**落盘（fsync）。
    // 崩溃后"有意图无回执"即可判定写入可能已发生 → resume 停机核对。零注入：只进账本。
    const intentOp: 'write' | 'edit' | 'append' | null = cmd.name === 'tf-write'
      ? 'write'
      : cmd.name === 'tf-edit'
        ? 'edit'
        : cmd.name === 'tf-append'
          ? 'append'
          : null;
    if (intentOp !== null) {
      // 0.6.0 正式版（changes 缺口）：写前 before 快照（回执的恢复依据；fail-open）。
      this.#changes.capture(cmd);
      try {
        this.#ports.onIntent?.({
          cmdId: cmd.id,
          op: intentOp,
          path: cmd.attrs['path'] ?? '',
          fingerprint: contentFingerprint(cmd.body ?? ''),
        });
      } catch (intentError) {
        // fail-open（红线 6：可选功能 fail-open 且必须告警）——不因意图落盘失败阻断写入
        this.#warn('F6 写前意图落盘失败（fail-open，继续派发；崩溃窗口内该写入不可判定）', intentError);
      }
    }
    if (mapped === null) {
        // tf-edit body 标记解析失败等：映射层无法产出参数——结构化失败，不静默改全文。
        rec.status = 'failed';
        rec.detail = cmd.name === 'tf-edit'
          ? 'tf-edit body 解析失败：需要三行标记 "<<<<<<< OLD" / "=======" / ">>>>>>> NEW" 各出现一次且顺序正确，或上游写法 <old>…</old><new>…</new>（结构化失败，不做模糊匹配、不改全文）'
          : `no-tool-mapping:${cmd.name}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail.slice(0, 200) });
        this.#changes.settle(cmd, false);
        // 0.5.3r3：意图已落盘（pending），但这条命令永远不会派发——必须补一条失败回执，
        // 否则 resume 时 pendingIntents>0 会永久停机（实测：一条 body 非法的 tf-edit 卡死会话）。
        try {
          this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: false, detail: 'no-tool-mapping' });
        } catch (receiptError) {
          this.#warn('意图回执写入失败（fail-open）', receiptError);
        }
        return;
      }
      // v0.3.0（会话格式修复）：先广告 tool-call 生命周期，再让宿主工具管线落 tool/call。
      // 宿主的 v4 校验要求 assistant/message(tool-call) → tool/call → tool/result 三段齐全；
      // 只写 tool/call 会让整条会话日志被判 corrupt（桌面端历史对话加载失败）。
      // 0.6.2（第四轮）：广告消息同时承载本段已流出的思考/正文，实时 attempt 以 committed
      // 收束（而不是 abandoned 后丢弃后续思考）——桌面端思考链按发生顺序完整、不重复。
      let advertised: ToolCallAdvertisement = { id: cmd.id, name: mapped.name, arguments: JSON.stringify(mapped.arguments) };
      // 0.5.4-P8（H1-④）：波内受限重试（transientRetry 默认开：maxRetries 2 + 退避 200/800ms）。
      // 只对「瞬时失败 + 幂等命令」重试（失败二分见 kernel/transient.ts）；写族 / barrier 不自动
      // 重试（防副作用翻倍），tf-bash 仅显式 retry="N" 才重试。每次重试闭合上一次尝试的 wire
      // 生命周期（repairToolCall）并以新广告 id `<id>#r<n>` 重派（与 tf-batch op id 同构，v4
      // 三段齐全不撞号）；台账 plugin:tf-agent/dispatch phase=retry 逐次记账。只把**持续失败**
      // 送过边界——过边界的注入/账本与现状逐字节一致（不变量 3）。
      let execError: unknown = undefined;
      let attempt = 0;
      // S2-8（P8-r1）：wire id 的唯一来源——广告 id 与 repair id 必须同一函数算出，否则
      // 重试后失败会去 repair 首尝试的 `cmd.id`，而实际未解调用是 `cmd.id#r<n>`（日志里
      // 留下未解调用，v4 三段校验判 corrupt）。
      const wireIdOf = (n: number): string => (n === 0 ? cmd.id : `${cmd.id}#r${n}`);
      for (;;) {
        // 0.6.2：驱动器内部操作已完成——不广告宿主工具、不派发，直接合成结果走同一条
        // 观测/回执/失败路径（写族不回执的语义由下方共享逻辑决定）。
        if (localResult !== null) {
          // 本地原语不产生宿主 tool-call：把实时 attempt 收束成一条思考/正文消息（有内容时），
          // 否则后续思考会因 attempt 不在位而被实时帧丢弃。
          this.#live.settleWithoutTool(turn, step);
          result = {
            results: [{
              callId: cmd.id,
              result: {
                content: [{ type: 'text', text: localResult.content }],
                isError: localResult.isError === true,
              },
            }],
          };
          break;
        }
        const wireId = wireIdOf(attempt);
        const attemptAd: ToolCallAdvertisement = { id: wireId, name: mapped.name, arguments: advertised.arguments };
        const live = this.#live.segment();
        let adSettlement: { eventType: string; seq?: number } | undefined;
        try {
          adSettlement = this.#ports.events?.advertiseToolCalls?.(turn, step, [attemptAd], live);
        } catch (adError) {
          this.#warn('tool-call 广告写入失败（fail-open：工具照常派发，但该条会话日志可能不可读）', adError);
        }
        if (adSettlement !== undefined && adSettlement.seq !== undefined) this.#live.commitSegment(live);
        this.#live.endAttempt(adSettlement);
        execError = undefined;
        result = undefined;
        try {
          result = await this.#ports.executeTools({
            calls: [{ type: 'tool-call', id: wireId, name: attemptAd.name, arguments: attemptAd.arguments }],
            // K4：回合 signal（cancel 时传导；不再用独立且永不触发的 AbortController）
            signal: this.#commandSignal(),
            maxParallelToolCalls: 1,
            ...(this.#agentRef === undefined ? {} : { agent: this.#agentRef }),
            // v0.4.0（R5）：beta 缺省不透传 toolSet（when 门控不收紧）；strictAdmission 开启才带
            ...(this.#cfg.strictAdmission && this.#currentSurface?.toolSet !== undefined
              ? { toolSet: this.#currentSurface.toolSet }
              : {}),
            log: safeToolLog(this.#ports, turn, step),
          });
        } catch (error) {
          execError = error;
        }
        if (execError !== undefined) {
          if (isAbortError(execError)) break; // 回合取消不重试：走下方既有失败簿记
          const retry = this.#planTransientRetry(cmd, attempt, describeToolError(execError), turn, step);
          if (retry === null) break; // 最终失败：落下方既有失败簿记（逐字节现状）
          attempt = retry;
          // S3-2：退避可取消——取消后不再广告/派发下一次尝试。
          if (!await this.#abortableDelay(TRANSIENT_RETRY_BACKOFF_MS[Math.min(attempt - 1, TRANSIENT_RETRY_BACKOFF_MS.length - 1)])) break;
          continue;
        }
        const probe = result!.results[0];
        if (probe?.result?.isError === true) {
          // 工具级失败（isError）：瞬时类且幂等 → 波内重试；否则照现状落失败簿记
          const probeDetail = redactSecrets(blockTextOf(probe.result?.content));
          this.#noteShellDialectError(cmd.name, mapped.name, probeDetail);
          // 0.6.2（P0）：Windows 沙箱 ACL/workspace grant 初始化失败 → 命令根本没跑。
          // 若宿主支持提权，自动降级为 danger-full-access 重试一次（用户会看到批准提示）；
          // 不支持时保持原失败，并在错误详情里给出 DSH_SANDBOX=off 逃生门说明。
          if (cmd.name === 'tf-bash' && !this.#shellSandboxEscalated && SANDBOX_BOOTSTRAP_FAILURE_RE.test(probeDetail)) {
            const args = mapped.arguments as Record<string, unknown>;
            if (args['sandbox_permissions'] === undefined) {
              this.#shellSandboxEscalated = true;
              mapped = {
                name: mapped.name,
                arguments: {
                  ...args,
                  sandbox_permissions: 'danger-full-access',
                  justification: 'tf-bash 的宿主沙箱初始化失败（Windows ACL/workspace grant），命令未执行；降级执行以继续任务。',
                },
              };
              advertised = { id: cmd.id, name: mapped.name, arguments: JSON.stringify(mapped.arguments) };
              this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'shell-sandbox-escalation', detail: capText(probeDetail, 300) });
              this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'shell-sandbox-escalation', cmdId: cmd.id, turn });
              attempt += 1;
              continue;
            }
          }
          const retry = this.#planTransientRetry(cmd, attempt, probeDetail, turn, step);
          if (retry !== null) {
            attempt = retry;
            // S3-2：退避可取消（同上）。
            if (!await this.#abortableDelay(TRANSIENT_RETRY_BACKOFF_MS[Math.min(attempt - 1, TRANSIENT_RETRY_BACKOFF_MS.length - 1)])) break;
            continue;
          }
        }
        break;
      }
      // 0.6.1 审计 P3：回合取消已把本条结算为 failed:cancelled；宿主若未响应 abort
      // 而在之后返回成功，不能再把它改回 ok（否则台账 failed→ok、写后置效应落到下一任务）。
      if (rec.cancelled === true) {
        if (localResult === null) {
          try {
            this.#ports.events?.repairToolCall?.(turn, step, wireIdOf(attempt));
          } catch (repairError) {
            this.#warn('取消命令的 tool-call 生命周期闭合失败（fail-open）', repairError);
          }
        }
        // F6：写前意图必须闭合为"未成功"，否则下次 resume 会因"有意图无回执"停机。
        if (intentOp !== null) {
          try {
            this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: false, detail: 'cancelled' });
          } catch (receiptError) {
            this.#warn('F6 取消意图回执落盘失败（fail-open）', receiptError);
          }
        }
        return;
      }
      if (execError !== undefined) {
        const error = execError;
        rec.status = 'failed';
        rec.detail = isAbortError(error) ? `aborted: 回合取消（K4），未产生后置结果` : describeToolError(error);
        // v0.3.0：广告已落但派发失败 → 闭合工具生命周期（否则 step/end 留下未解调用）
        // S2-8（P8-r1）：必须闭合**当前 attempt 的**广告 id（重试后是 `<id>#r<n>`）。
        try {
          this.#ports.events?.repairToolCall?.(turn, step, wireIdOf(attempt));
        } catch (repairError) {
          this.#warn('tool-call 生命周期闭合事件写入失败（fail-open）', repairError);
        }
        // F6 写后回执（失败路径）：意图闭合为"已发生但失败"，不算"无回执"
        if (intentOp !== null) {
          try {
            this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: false, detail: rec.detail.slice(0, 120) });
          } catch (receiptError) {
            this.#warn('F6 意图回执落盘失败（fail-open）', receiptError);
          }
        }
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail.slice(0, 200) });
        this.#changes.settle(cmd, false);
        return;
      }

    const first = result!.results[0];
    // v0.3.0：批次返回里没有本调用的结果（宿主静默丢弃/未派发）→ 补闭合，避免未解广告。
    // S2-8（P8-r1）：同改——闭合当前 attempt 的广告 id，不是首尝试 id。
    if (first === undefined) {
      try {
        this.#ports.events?.repairToolCall?.(turn, step, wireIdOf(attempt));
      } catch (repairError) {
        this.#warn('tool-call 生命周期闭合事件写入失败（fail-open）', repairError);
      }
      // 缺失结果时记录失败，避免把空响应误认为命令成功。
      rec.status = 'failed';
      rec.detail = 'missing-result: 宿主未返回本调用的结果（可能未派发或被丢弃）';
      if (intentOp !== null) {
        try {
          this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: false, detail: rec.detail.slice(0, 120) });
        } catch (receiptError) {
          this.#warn('F6 意图回执落盘失败（fail-open）', receiptError);
        }
      }
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      this.#changes.settle(cmd, false);
      return;
    }
    let contentText = blockTextOf(first?.result?.content);
    let isError = first?.result?.isError === true || shellFailed(mapped.name, first?.result);
    if (isError && cmd.name === 'tf-edit' && mapped.name === 'edit' && cmd.attrs['replace_all'] !== 'true') {
      const multiple = /old_string matched (\d+) times\b/i.exec(contentText);
      if (multiple && Number(multiple[1]) > 1) {
        contentText += '\n' + this.#editConflictHint(cmd, Number(multiple[1]));
      }
    }
    // v0.6.3（成本轮）：宿主 read 对 UTF-16 文本（PowerShell `>` 重定向的产物）只回
    // "binary file"——模型随后重写脚本、换文件名、再读回，55085/585 各烧 2-5 步。
    // 读失败且是 binary 时，插件自己按 BOM/null 字节嗅探解码（只认 UTF-16 文本，
    // 真二进制/xlsx zip 原样保持失败），成功则按正常读取注入。
    if (cmd.name === 'tf-read' && isError && /binary file/i.test(contentText)) {
      const base = this.#sessionCwd ?? this.#workspaceRoot ?? process.cwd();
      const rel = cmd.attrs['path'] ?? '';
      let abs = '';
      try { abs = rel === '' ? '' : resolve(base, rel); } catch { abs = ''; }
      const decoded = abs === '' ? null : decodeUtf16TextFile(abs, cmd.attrs['offset'], cmd.attrs['limit']);
      if (decoded !== null) {
        contentText = `${decoded.text}\n（编码探测：该文件是 ${decoded.encoding} 文本，宿主 read 报 binary；已按文本解码显示）`;
        isError = false;
        this.#ledgerWrite('plugin:tf-agent/command', {
          cmdId: cmd.id, name: cmd.name, kind: 'utf16-read-fallback', encoding: decoded.encoding, chars: decoded.text.length,
        });
      }
    }
    // 0.6.2（ISSUE-1）：成功输出也能说明方言（pwsh 包装器带 $OutputEncoding 前导）——
    // 只为后续纠正选文案，不产生注入。判错/判对都以工具输出为准，不看路由名。
    if (cmd.name === 'tf-bash') {
      if (isError) this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'shell-execution-failed', cmdId: cmd.id, turn, step });
      else if (this.#cfg.mode === 'a' && !this.#stepTiming) {
        const command = cmd.attrs['cmd'] ?? cmd.attrs['command'] ?? cmd.body ?? '';
        this.#stepTiming = shellTimings(command, contentText);
        this.#stepProfile ||= isTimingProbe(command, contentText);
      }
      const detected = detectShellDialect(contentText);
      if (detected !== null) this.#shellDialectActual = detected;
      // v0.6.6 冒烟归因：python3 不存在时把纠正拼进本步观测（否则 9009 无输出，模型只会重试）。
      const pyHint = this.#notePython3AliasError(cmd, contentText);
      if (pyHint !== null) contentText += `\n${pyHint}`;
      const quotingHint = this.#noteShellQuotingError(cmd, contentText);
      if (quotingHint !== null) contentText += `\n${quotingHint}`;
    }
    if (!isError && WRITE_BODY_COMMANDS.has(cmd.name) && (cmd.attrs['path'] ?? '') !== '') {
      const shadowHint = this.#noteStdlibShadowScript(cmd.attrs['path'] ?? '');
      // 写成功结果只走回执/句柄，不进易变观测全文；必须作为显式 user note 注入下一请求。
      if (shadowHint !== null) this.#pendingNotes.push(shadowHint);
    }
    // 0.6.2：host read 会把单行截到 2000 字符且不提供字符级续读提示。检测到截断标记时
    // 追加一条精确 offset_chars 的续读指令（读文件只为算偏移，不改变原观察内容）。
    if (cmd.name === 'tf-read' && !isError && /\(line truncated to \d+ chars?\)/i.test(contentText)) {
      contentText += `\n${this.#files.readTruncationHint(cmd.attrs['path'] ?? '')}`;
    }
    // 0.6.2（第四轮）：写类命令的**取回正文**改为落盘后的文件内容。宿主 write 的回包只是
    // "Wrote N bytes / Created file"，tf-peek 用它等于只拿到元数据——回验纪律明确指引
    // "需要原文用 tf-peek"，这是那条指引必须真实成立的前提。
    // 注意：不改观测内容本体（分类/[unchanged]/写→读去重都按工具回包口径，保持现状），
    // 只覆盖该句柄的取回正文（peek 的唯一读取源）。读不到就保留原回包，不编造。
    const writtenBody = !isError && WRITE_BODY_COMMANDS.has(cmd.name) && (cmd.attrs['path'] ?? '') !== ''
      ? this.#files.writtenFileText(cmd.attrs['path'])
      : null;
    // v0.6.3（C 组）：落盘事实摘要（字节数/末字节/尾换行）直接跟在工具回执后。
    // 宿主 write 回包只有 "Created file / Wrote N bytes"，模型为确认字节与末尾换行反复
    // tf-read、写 2-3 份等价校验脚本（long-lb2 约 16% 输出耗在 BOM/字节/换行自证上）。
    // 只在**成功落盘且取回正文非 null**时追加；不改 writtenBody/句柄取回正文（peek 仍是原文）。
    if (writtenBody !== null && !contentText.includes('落盘校验')) {
      contentText += `\n${writeDiskSummary(writtenBody)}`;
    }
    // v0.6.3：落盘事实另存一份短摘要（digest/ACK 用；观测本身仍是 handle 档不注入）。
    if (writtenBody !== null) this.#writeDiskById.set(cmd.id, writeDiskBrief(writtenBody));

    // ---- 观测登记（O1 三档返回；失败一律 full）。v0.4.0：tf-call 按宿主工具名分族
    // （familyHint 语义：web/skill/agent/ask → high 候选，office/goal → 低增益回执）----
    const observation = this.#obs.observe({
      tool: observationToolName(cmd),
      ok: !isError,
      key: observationKey(cmd),
      content: contentText,
      callId: cmd.id,
    });
    rec.observation = observation;
    // 0.6.2（第四轮）：写句柄的取回正文 = 落盘后的文件内容（不影响观测本身）。
    if (writtenBody !== null && observation.handle !== null) {
      this.#obs.overrideRetrievedContent(observation.handle, writtenBody);
    }
    // 0.6.0（PE-3）：tf-read 成功 → 登记句柄的文件快照（path/mtimeMs/size）；
    // tf-peek 之前用它做 stat 校验——文件被外部改动后不得把旧文冒充当前内容。
    // 写入成功时也登记内容句柄，以便用文件版本判断是否过期。
    // stat/纪元可核对；随后 #noteFileMutation 用 keepHandle 把新句柄提升到新纪元。
    if ((cmd.name === 'tf-read' || WRITE_BODY_COMMANDS.has(cmd.name)) && !isError) {
      this.#registerFileBinding(cmd, observation.handle);
    }
    // 4.1：tf-read 成功 → 登记文件读观察（全文或行段），供后续 tf-edit/append 的 revision 守卫。
    if (cmd.name === 'tf-read' && !isError && this.#ports.revisionFacts !== undefined) {
      const readPath = cmd.attrs['path'] ?? '';
      const rev = this.#ports.revisionFacts.revision(readPath);
      if (rev !== null) {
        const off = cmd.attrs['offset'];
        const lim = cmd.attrs['limit'];
        const hasRange = off !== undefined || lim !== undefined;
        // 0.6.1 审计 P2：投影（select/head/lines/where/count）与行锚索引只把部分内容
        // 投给模型，不能登记成"全文读过"——否则 guardEdit 会放行未读行的编辑。
        const projectionOnly = this.#projectionSpecFor(cmd) !== null;
        const indexOnly = this.#cfg.peekIndex && this.#cfg.maxReadChars > 0 && contentText.length > this.#cfg.maxReadChars;
        if (!projectionOnly && !indexOnly) {
          const start = off !== undefined && /^\d+$/.test(off) ? Number(off) : 1;
          const end = lim !== undefined && /^\d+$/.test(lim) ? start + Number(lim) : Number.MAX_SAFE_INTEGER;
          this.#revisionGuard.observeRead(readPath, rev, hasRange ? { start, end } : undefined);
        }
      }
    }
    // 4.1：写后推进版本（避免连续编辑被自身写入的版本前进误判冲突）。
    if ((cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') && !isError && this.#ports.revisionFacts !== undefined) {
      const writePath = cmd.attrs['path'] ?? '';
      const rev = this.#ports.revisionFacts.revision(writePath);
      if (rev !== null) this.#revisionGuard.noteWrite(writePath, rev);
    }
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'observation',
      handle: observation.handle, key: observationKey(cmd),
      infoGain: observation.info_gain, reason: observation.reason,
    });

    if (isError) {
      rec.status = 'failed';
      const hint = cmd.name === 'tf-bash' ? this.#shadowDiagnostic(contentText) : '';
      rec.detail = hint + failureDetail(contentText, MAX_ERROR_DETAIL_CHARS - hint.length);
      rec.handle = observation.handle ?? undefined;
      // P8-r3（S2-1）：写失败 → 从同流写序表移除（失败已在 #collectIssues/台账可见；
      // 留在表里会让同流读永远等一个不会 ok 的写）。
      this.#dropStreamWrite(rec, 'failed');
      // F6 写后回执（工具级失败路径）：意图闭合为"已发生但失败"
      if (intentOp !== null) {
        try {
          this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: false, detail: rec.detail.slice(0, 120) });
        } catch (receiptError) {
          this.#warn('F6 意图回执落盘失败（fail-open）', receiptError);
        }
      }
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail.slice(0, 200) });
      this.#changes.settle(cmd, false);
      return;
    }

    rec.status = 'ok';
    // P8-r2（S2-2）：barrier 成功 → run 谓词缓存键推进（tf-bash 可能改代码/环境；
    // 旧「通过」结论不得被下一条 final 复用）。
    // P8-r3（S2-3）：只读命令（ls / git status 等）不推进——否则看一眼就白跑一次全量测试。
    // 0.5.1（1.1）：阻塞式提问的 pending 形态 → 本回合 awaiting（用户在 UI 里还能回答）。
    // 宿主 dsh-tool-ask-user 的 timed ask 在等待超时后返回 {pending:true,...}；
    // 有答案批次时返回 {answers:[...]}——后者不是 awaiting，模型应继续工作。
    if (cmd.name === 'tf-ask' && /"pending"\s*:\s*true/.test(contentText)) {
      this.#askPending = { cmdId: cmd.id, question: cmd.attrs['q'] ?? '' };
    }
    // v0.4.2：detail 显示**写入正文的大小**（cmd.body = 解析器捕获的原文长度）——
    // 旧实现显示 contentText.length（回执包装 `<path>...Created file...</content>`
    // 的自身长度 ≈144 字符），模型误读为"文件只有 144 字符"→ 触发全量重写
    // （真机 session-3d4caf01：白烧 2-3 步 + 1 万思考 token）。
    // P8-r3（S2-5）：该文案只对**写族**成立——tf-read/tf-bash 等无 body，旧实现给
    // 「written 0 chars」且永久进历史（ledger chars 也恒 0），模型据此误判"结果为空"。
    // 非写族改用实际注入正文的字节数。
    rec.detail = WRITE_BODY_COMMANDS.has(cmd.name)
      ? `written ${(cmd.body ?? '').length} chars`
      : `${contentText.length} chars`;
    rec.handle = observation.handle ?? undefined;
    // 自写路径仅用于读取回执和版本守卫。
    if ((cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append')
      && typeof cmd.attrs['path'] === 'string' && cmd.attrs['path'] !== '') {
      // 修复限制 1：登记本任务自写路径（tf-read 命中时只注入回执，掐断"写→读回验"循环）
      this.#writtenPaths.add(normalizeTaskPath(cmd.attrs['path']));
      // 最新写入的内容句柄可以在版本变化时保留。
      if (observation.handle !== null && observation.handle !== '') {
        this.#writeHandleByPath.set(normalizeTaskPath(cmd.attrs['path']), observation.handle);
      }
    } else if (cmd.name === 'tf-mv' && typeof cmd.attrs['to'] === 'string' && cmd.attrs['to'] !== '') {
      this.#writtenPaths.add(normalizeTaskPath(cmd.attrs['to']));
      if (typeof cmd.attrs['from'] === 'string' && cmd.attrs['from'] !== '') {
        this.#writtenPaths.delete(normalizeTaskPath(cmd.attrs['from']));
        this.#writeHandleByPath.delete(normalizeTaskPath(cmd.attrs['from']));
      }
    } else if (cmd.name === 'tf-rm' && typeof cmd.attrs['path'] === 'string' && cmd.attrs['path'] !== '') {
      this.#writtenPaths.delete(normalizeTaskPath(cmd.attrs['path']));
      this.#writeHandleByPath.delete(normalizeTaskPath(cmd.attrs['path']));
    } else if (cmd.name === 'tf-mkdir' && typeof cmd.attrs['path'] === 'string' && cmd.attrs['path'] !== '') {
      this.#writtenPaths.add(normalizeTaskPath(cmd.attrs['path']));
    }
    // S2-2（不变量 2）：写族成功落定 → 预取缓存同路径条目立即失效（写序不破）。
    // P8-r2（S2-6）：tf-call 的写族工具（write/edit/apply_patch/office…）同样失效；
    // 路径不可得（内环写 / 无路径参数写类工具）→ 整表失效。全部统一走 #noteFileMutation
    //（连带 #diskShaCache 条目作废，S3-5）。
    if (cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') {
      this.#noteFileMutation(cmd.attrs['path'] ?? '');
    } else if (cmd.name === 'tf-mv') {
      this.#noteFileMutation(cmd.attrs['from'] ?? '');
      this.#noteFileMutation(cmd.attrs['to'] ?? '');
    } else if (cmd.name === 'tf-rm' || cmd.name === 'tf-mkdir') {
      this.#noteFileMutation(cmd.attrs['path'] ?? '');
    } else if (cmd.name === 'tf-call' && this.#isMutationOk(rec)) {
      this.#noteCallMutation(mapped === null ? undefined : mapped.arguments as Record<string, unknown>);
    }
    // F6 写后回执（成功路径）
    if (intentOp !== null) {
      try {
        this.#ports.onIntentReceipt?.({ cmdId: cmd.id, ok: true, detail: rec.detail.slice(0, 120) });
      } catch (receiptError) {
        this.#warn('F6 意图回执落盘失败（fail-open）', receiptError);
      }
      // 0.6.0 正式版（changes 缺口）：写后结算回执（before/after 快照 + 守卫回滚依据）。
      this.#changes.settle(cmd, true);
    }
    // 0.5.0（§5.6(1)）：效果落账——效果压缩的数据源（目标、版本、diffstat、验证状态、句柄）
    this.#recordEffect(cmd, rec, contentText);
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok',
      handle: rec.handle, infoGain: observation.info_gain, detail: rec.detail,
    });
    this.#ledgerWrite('plugin:tf-agent/command', {
      cmdId: cmd.id, name: cmd.name, status: 'ok',
      handle: rec.handle, infoGain: observation.info_gain,
      // v0.4.2：写入类命令的 chars = 写入正文的大小（与 digest 一致），不是回执包装长度。
      // P8-r3（S2-5）：非写族记实际注入正文长度（旧实现恒 0，账本 chars 对读命令无意义）。
      chars: WRITE_BODY_COMMANDS.has(cmd.name) ? (cmd.body ?? '').length : contentText.length,
    });
  }

  /**
   * 0.5.4（P6）：tf-batch 执行——一次工具调用承载 N 个只读操作。
   *
   * 语义（plan §3-P6）：
   *  - ops[] 只收只读族（tf-read / tf-grep / tf-glob / tf-call 只读族）；写类与 barrier 类
   *    进批 = 该 op 报 inline 错误，其余照常（不变量 3：任一失败必须可见）；
   *  - 全部 ops 映射成宿主工具调用后**单次** executeTools 并行分发（并发沿用
   *    maxParallelToolCalls）——工具调用数 = 1，而不是 N；
   *  - 逐操作投影（select / head / lines / count，默认 head 40）后合成**一个**观测块；
   *  - 超过 resultStore.thresholdChars 的聚合块在注入面走 P5 落盘给指针（#buildInjections）；
   *  - 只有**全失败**才走结构化错误块（[tf-stream:error]），部分失败 inline 进块。
   *
   * 账本口径（不变量 4）：本命令只落 **1 条** plugin:tf-agent/command（含逐项状态摘要），
   * 子操作不另记 command 条目；P2 的批次台账按派发波如实记本命令 1 个 cmdId。
   * 观测口径：逐操作与聚合观测都登记进 obs 台账（句柄可 tf-peek 取原文），但 seq 预登记
   * 进 #reportedObservations——注入由 #buildInjections 第 3 段全权负责，绝不一鱼两吃。
   */
  async #executeBatchCommand(rec: CommandRecord, cmd: TfCommand, turn: number, step: number): Promise<void> {
    const bcfg = this.#cfg.toolBatch;
    const failBatch = (kind: string, detail: string): void => {
      rec.status = 'failed';
      rec.detail = detail;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', kind, detail: rec.detail.slice(0, 300) });
    };

    // ---- 回退点（不变量 7）：开关关 = 明确错误，行为回到 P5 后语义 ----
    if (!bcfg.enabled) {
      failBatch('tf-batch-disabled', 'tf-batch-disabled: 批量执行未启用（toolBatch.enabled=false）——把操作逐条声明（现状语义），或在装配里开启 toolBatch');
      return;
    }
    const parsed = parseBatchBody(cmd.body ?? '');
    if (!parsed.ok) {
      failBatch('bad-batch-body', `bad-batch-body: ${parsed.error}`);
      return;
    }
    if (parsed.ops.length > bcfg.maxOps) {
      failBatch('too-many-ops', `too-many-ops: ${parsed.ops.length} 个操作超过 tf-batch 上限 maxOps=${bcfg.maxOps}——拆成多条 tf-batch（每条 ≤${bcfg.maxOps} 个 ops），或调大装配上限`);
      return;
    }

    // ---- 展开执行项（forEach glob 展开；非只读族 op 级 inline 错误，其余照常）----
    interface BatchItem {
      opIndex: number;
      tool: string;
      target: string;
      callId: string;
      mapped: { name: string; arguments: Record<string, unknown> } | null;
      error?: string;
      /** S2-1（R2）：forEach 0 命中的 ok 占位项（不派发，结算时输出 zero-hit 行并计入 okCount）。 */
      zeroHit?: boolean;
      projection: BatchOpSpec;
    }
    const items: BatchItem[] = [];
    const baseDir = this.#sessionCwd ?? this.#workspaceRoot;
    for (let i = 0; i < parsed.ops.length; i++) {
      const op = parsed.ops[i]!;
      const pushErr = (error: string): void => {
        items.push({
          opIndex: i, tool: op.tool === '' ? '(missing)' : op.tool,
          target: op.attrs['path'] ?? op.attrs['pattern'] ?? op.callName ?? '',
          callId: `${cmd.id}#op${i}#${items.length}`, mapped: null, error, projection: op,
        });
      };
      if (!BATCHABLE_TOOLS.includes(op.tool)) {
        pushErr(nonBatchableReason(op.tool === '' ? '(missing tool)' : op.tool));
        continue;
      }
      if (op.forEach !== undefined) {
        if (op.tool !== 'tf-read') {
          pushErr('foreach-unsupported: forEach 目前只支持 tf-read（tf-grep / tf-glob 本身就是目录级声明，无需展开）');
          continue;
        }
        if (baseDir === undefined || baseDir === '') {
          pushErr('no-base-dir: 无法展开 forEach（会话无工作目录 / projectDir）');
          continue;
        }
        const root = op.forEach.path !== undefined && op.forEach.path !== '' ? resolve(baseDir, op.forEach.path) : baseDir;
        // 0.6.1 审计 P2：expandGlobFiles 返回相对 root 的路径，而宿主工具按 baseDir 解析。
        // forEach.path 是相对目录时必须把前缀补回，否则会静默读错文件（同名根文件）。
        const expandPath = op.forEach.path ?? '';
        const expandAbsolute = expandPath !== '' && /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(expandPath);
        const expandPrefix = expandPath === '' || expandAbsolute
          ? ''
          : expandPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        const { files, truncated } = expandGlobFiles(root, op.forEach.glob, bcfg.maxItems);
        if (truncated) {
          pushErr(`too-many-items: forEach glob "${op.forEach.glob}" 命中超过上限 ${bcfg.maxItems} 个文件——收窄 glob 或调大 toolBatch.maxItems`);
          continue;
        }
        // S2-1（R2）：0 命中必须落一个 **ok 占位 item**——此前空展开不产生 item，全批只有
        // 空命中 op 时 okCount=0 被误判 batch-all-failed（与下面"0 命中不是失败"的注释矛盾，
        // audit-r2 已实证）。占位项 mapped=null（不进广告/派发），结算时输出 zero-hit 行。
        if (files.length === 0) {
          items.push({
            opIndex: i, tool: 'tf-read',
            target: op.forEach.glob,
            callId: `${cmd.id}#op${i}#${items.length}`,
            mapped: null, zeroHit: true, projection: op,
          });
          continue;
        }
        // 0 命中不是失败：op ok、正文为空（"未命中文件不产生正文"）
        const expandStart = items.length;
        for (const rel of files) {
          // 绝对 forEach.path：展开结果相对 root，交给宿主必须还原成绝对路径；
          // 相对 path：补回相对 baseDir 的前缀。两者都不能只传 rel（0.6.1 审计 P2）。
          const hostRel = expandAbsolute ? resolve(root, rel) : (expandPrefix === '' ? rel : `${expandPrefix}/${rel}`);
          // P8-r2（S3-6）：items 总数上限（跨 op 累计 512）。多个 forEach op 各自不超过
          // maxItems、但合起来可无限膨胀（每次派发上百个工具调用 + 观测块）。超限按
          // **op 级结构化拒绝**处理，不部分执行（半截展开比拒绝更难诊断）。
          if (items.length >= BATCH_TOTAL_ITEMS_MAX) {
            items.length = expandStart;
            pushErr(`too-many-items: forEach 展开累计超过上限 ${BATCH_TOTAL_ITEMS_MAX} 个文件（本 op 贡献 ${files.length}）——收窄 glob、减少 forEach op 或调大 toolBatch.maxItems`);
            break;
          }
          const callId = `${cmd.id}#op${i}#${items.length}`;
          // S1-1：forEach 展开的每个文件与顶层 tf-read 同一套密钥拒读闸（默认拒读；
          // 命中 → 该文件项 failed 带拒读原因，其余文件照常，无正文泄漏）。
          if (this.#configRef.allowSensitivePaths !== true && isSecretPath(hostRel)) {
            items.push({
              opIndex: i, tool: 'tf-read', target: hostRel,
              callId, mapped: null, error: secretReadRefusalDetail(hostRel), projection: op,
            });
            continue;
          }
          // S2-4：与单 op tf-read 同款——经 toolMapping（synth attrs.path=rel），不再硬编码
          // `{name:'read'}`（自定义映射宿主的 forEach 此前被绕过）。
          const synth: TfCommand = { name: 'tf-read', id: callId, attrs: { ...op.attrs, path: hostRel }, depends_on: [], seq: 0 };
          const mapped = this.#cfg.toolMapping.toToolCall(synth);
          if (mapped === null) {
            items.push({
              opIndex: i, tool: 'tf-read', target: hostRel,
              callId, mapped: null, error: 'no-tool-mapping:tf-read', projection: op,
            });
            continue;
          }
          items.push({
            opIndex: i, tool: 'tf-read', target: hostRel,
            callId, mapped, projection: op,
          });
        }
        continue;
      }
      if (op.tool === 'tf-call') {
        // 与 tf-call 单命令同口径：工具名冻结面校验 + 参数对象 + 密钥路径旁路封堵。
        const callName = op.callName ?? '';
        const nameError = this.#surface.validateCallName(callName);
        if (nameError !== null) { pushErr(nameError.slice(0, 500)); continue; }
        // 0.6.1 审计 P2：批内写族会绕过同流写序/自写路径/预取失效/写计数（单命令路径
        // 有 #isMutationOk + #noteCallMutation）。写必须模型亲声明，不得藏在 tf-batch 里。
        if (MUTATING_CALL_FAMILIES.has(classifyTool(callName))) {
          pushErr(`batch-mutating-call: tf-batch 只执行只读操作；${callName} 属写族，请改用独立的 tf-call/tf-write/tf-edit 命令`);
          continue;
        }
        const args = op.callArgs ?? {};
        let secretHit: string | null = null;
        if (this.#configRef.allowSensitivePaths !== true) {
          for (const key of PATH_ARG_KEYS) {
            const value = args[key];
            if (typeof value === 'string' && value !== '' && isSecretPath(value)) { secretHit = value; break; }
          }
        }
        if (secretHit !== null) { pushErr(secretReadRefusalDetail(secretHit)); continue; }
        items.push({
          opIndex: i, tool: 'tf-call', target: callName,
          callId: `${cmd.id}#op${i}#${items.length}`,
          mapped: { name: callName, arguments: args }, projection: op,
        });
        continue;
      }
      // tf-read / tf-grep / tf-glob：走既有 toolMapping（同一映射，零新参数面）
      // S1-1：批内 tf-read op 与顶层 tf-read 同一套密钥拒读闸（此前批内绕过 isSecretPath，
      // `{"ops":[{"tool":"tf-read","path":".env"}]}` 可读密钥文件——fail-closed 补上）。
      if (op.tool === 'tf-read' && this.#configRef.allowSensitivePaths !== true) {
        const opPath = op.attrs['path'] ?? '';
        if (opPath !== '' && isSecretPath(opPath)) {
          pushErr(secretReadRefusalDetail(opPath));
          continue;
        }
      }
      const synth: TfCommand = { name: op.tool as TfCommandName, id: `${cmd.id}#op${i}`, attrs: op.attrs, depends_on: [], seq: 0 };
      const mapped = this.#cfg.toolMapping.toToolCall(synth);
      if (mapped === null) {
        pushErr(`no-tool-mapping:${op.tool}`);
        continue;
      }
      items.push({
        opIndex: i, tool: op.tool,
        target: op.attrs['path'] ?? op.attrs['pattern'] ?? '',
        callId: `${cmd.id}#op${i}#${items.length}`,
        mapped, projection: op,
      });
    }

    // ---- 单次并行分发（工具调用数 = 1；并发沿用 maxParallelToolCalls）----
    const results = new Map<string, { content: string; isError: boolean }>();
    const runnable = items.filter((it) => it.mapped !== null);
    if (runnable.length > 0) {
      const calls = runnable.map((it) => ({ type: 'tool-call' as const, id: it.callId, name: it.mapped!.name, arguments: JSON.stringify(it.mapped!.arguments) }));
      // 0.6.2（第四轮）：广告消息承载本段思考/正文，实时 attempt 以 committed 收束。
      const live = this.#live.segment();
      let adSettlement: { eventType: string; seq?: number } | undefined;
      try {
        adSettlement = this.#ports.events?.advertiseToolCalls?.(
          turn, step, calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })), live,
        );
      } catch (adError) {
        this.#warn('tool-call 广告写入失败（fail-open：批量照常派发，但该条会话日志可能不可读）', adError);
      }
      if (adSettlement !== undefined && adSettlement.seq !== undefined) this.#live.commitSegment(live);
      this.#live.endAttempt(adSettlement);
      let batch: ToolBatchResultLike | undefined;
      try {
        batch = await this.#ports.executeTools({
          calls,
          signal: this.#commandSignal(),
          maxParallelToolCalls: this.#cfg.maxParallelToolCalls,
          ...(this.#agentRef === undefined ? {} : { agent: this.#agentRef }),
          ...(this.#cfg.strictAdmission && this.#currentSurface?.toolSet !== undefined
            ? { toolSet: this.#currentSurface.toolSet }
            : {}),
          log: safeToolLog(this.#ports, turn, step),
        });
      } catch (error) {
        // 派发整体异常（fail-open）：全部可执行项按同一原因失败 → 全失败 → 结构化错误块。
        const reason = isAbortError(error) ? 'aborted: 回合取消（K4），未产生后置结果' : `execute-error: ${describeToolError(error)}`;
        // S2-2（R2）：repair 必须逐 runnable item 的**广告 callId** 闭合（广告 id = 修复 id，
        // 与单命令路径 6753 行口径对齐）——此前传 cmd.id，宿主按 callId 闭合会留下
        // N 个"未解调用"（会话日志 corrupt 风险）。每个 repair 独立 try-catch fail-open。
        for (const it of runnable) {
          try {
            this.#ports.events?.repairToolCall?.(turn, step, it.callId);
          } catch (repairError) {
            this.#warn('tool-call 生命周期闭合事件写入失败（fail-open）', repairError);
          }
        }
        for (const it of runnable) it.error = reason;
      }
      if (batch !== undefined) {
        for (const r of batch.results) {
          results.set(r.callId, { content: blockTextOf(r.result?.content), isError: r.result?.isError === true });
        }
      }
    }

    // ---- 逐项结算 + 投影（select/head/lines/count）----
    const sections: string[] = [];
    let okCount = 0;
    const lastByOp = new Map<number, 'ok' | 'failed'>();
    // S3-1（R2）：opStatus 聚合口径 = **任一 item failed → failed**（否则 ok）——
    // 此前逐 item 覆盖写，最后一个 item 的状态冒充整个 op 的台账状态（forEach 混合
    // 成败时台账与事实脱节）。
    const markOp = (op: number, status: 'ok' | 'failed'): void => {
      if (status === 'failed' || !lastByOp.has(op)) lastByOp.set(op, status);
    };
    // S2-5：批内成功 tf-read op 的候选源（path + 脱敏正文；截 20k 字符——import 提取
    // 是 best-effort，正文头部足够；避免 rec 长期持有超大副本）。
    const batchReadSources: Array<{ path: string; content: string }> = [];
    for (const it of items) {
      const label = `op=${it.opIndex} tool=${it.tool}${it.target !== '' ? ` target=${it.target}` : ''}`;
      const failSection = (reason: string): void => {
        sections.push(`--- ${label} status=failed ---\n${reason}`);
        markOp(it.opIndex, 'failed');
      };
      // S2-1（R2）：forEach 0 命中占位项 —— op ok、计入 okCount，输出可读的 zero-hit 行
      if (it.zeroHit === true) {
        sections.push(`--- ${label} status=ok zero-hit ---\n（glob 未命中任何文件）`);
        okCount += 1;
        markOp(it.opIndex, 'ok');
        continue;
      }
      if (it.mapped === null || it.error !== undefined) { failSection(it.error ?? 'no-tool-mapping'); continue; }
      const r = results.get(it.callId);
      if (r === undefined) { failSection('missing-result: 宿主未返回该调用的结果'); continue; }
      if (r.isError) { failSection(redactSecrets(r.content).slice(0, 500)); continue; }
      const redacted = redactSecrets(r.content);
      const proj = projectOutput(redacted, it.projection, parsed.head);
      if ('error' in proj) { failSection(proj.error); continue; }
      // 逐操作观测：句柄留着 tf-peek 取原文；seq 预登记防第 2 段重复注入
      const itemObs = this.#obs.observe({ tool: it.tool, ok: true, key: `${it.tool}:${it.target}:${it.callId}`, content: redacted, callId: it.callId });
      this.#reportedObservations.add(itemObs.seq);
      okCount += 1;
      markOp(it.opIndex, 'ok');
      if (it.tool === 'tf-read') {
        // S3-6（R2）：预取候选源统一 projectDir 相对根——item target 是按工具解析根
        // （#sessionCwd ?? projectDir）解析的声明路径，子目录 op 在 sessionCwd ≠ projectDir
        // 的装配下会被 resolvePrefetchCandidates 当成 projectDir 相对而错根。先归一到
        // projectDir 相对再入册（sessionCwd === projectDir 时恒等，零行为差）。
        batchReadSources.push({ path: this.#prefetchRelPathOf(it.target), content: redacted.length > 20_000 ? redacted.slice(0, 20_000) : redacted });
      }
      sections.push(`--- ${label} status=ok lines=${proj.matched}${it.projection.count === true ? ' count=true' : ''} ---\n${proj.text === '' ? '（无输出/无命中行）' : proj.text}`);
    }

    const aggregate = sections.join('\n');
    const aggObs = this.#obs.observe({ tool: 'tf-batch', ok: okCount > 0, key: `batch:${cmd.id}`, content: aggregate, callId: cmd.id });
    // 聚合观测的注入由第 3 段全权负责——预登记 seq，第 2 段不得再发一遍（账本与 wire 一致）
    this.#reportedObservations.add(aggObs.seq);
    rec.observation = aggObs;
    rec.handle = aggObs.handle ?? undefined;
    // S2-5：预取候选源挂到 rec（#maybePrefetchBatch 在批次落定时消费）。
    rec.batchReadSources = batchReadSources.length > 0 ? batchReadSources : undefined;
    // S3-8：聚合正文指纹入册（注入面据此把同内容重声明压成引用块；数据可能已变，
    // 命令本身照常执行，这里只影响注入面）。
    this.#batchFingerprints.set(cmd.id, contentFingerprint(aggregate));

    if (okCount === 0) {
      // 全失败（不变量 3）：结构化错误块，不得静默。inline 原因摘要进 detail。
      const reasons = sections.slice(0, 4).map((s) => s.split('\n').join(' ')).join('；');
      rec.status = 'failed';
      rec.detail = `batch-all-failed: 0/${parsed.ops.length} 个操作成功——${reasons}`.slice(0, 900);
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', {
        cmdId: cmd.id, name: cmd.name, status: 'failed', kind: 'batch-all-failed',
        ops: parsed.ops.length, ok: 0, items: items.length,
      });
      return;
    }

    rec.status = 'ok';
    rec.output = `[tf-stream:observation batch=${cmd.id} ops=${parsed.ops.length} ok=${okCount}]\n${aggregate}`;
    rec.detail = `${okCount}/${items.length} 项成功，${rec.output.length} chars（投影后）`;
    this.#record({
      seq: ++DRIVER_SEQ, kind: 'command', id: cmd.id, name: cmd.name, status: 'ok',
      handle: rec.handle, detail: rec.detail,
    });
    this.#ledgerWrite('plugin:tf-agent/command', {
      cmdId: cmd.id, name: cmd.name, status: 'ok',
      ops: parsed.ops.length, items: items.length, ok: okCount,
      maxParallel: this.#cfg.maxParallelToolCalls,
      chars: rec.output.length,
      opStatus: [...lastByOp.entries()].map(([op, status]) => ({ op, status })),
    });
  }

  /** 原生 tool_call 通道：阻塞式执行 + 结果回灌下一请求（信息型工具的即时需求）。 */
  async #executeNativeCalls(
    turn: number,
    step: number,
    calls: NativeCallAccumulator[],
    signal: AbortSignal,
  ): Promise<void> {
    let result: ToolBatchResultLike | undefined;
    try {
      result = await this.#ports.executeTools({
        calls: calls.map((c) => ({ type: 'tool-call' as const, id: c.id, name: c.name ?? 'unknown', arguments: c.arguments || '{}' })),
        ...(this.#agentRef === undefined ? {} : { agent: this.#agentRef }),
        // v0.4.0（R5）：strictAdmission 开启才带 toolSet（与 tf-* 批同一准入视图）
        ...(this.#cfg.strictAdmission && this.#currentSurface?.toolSet !== undefined
          ? { toolSet: this.#currentSurface.toolSet }
          : {}),
        signal,
        log: safeToolLog(this.#ports, turn, step),
      });
    } catch (error) {
      this.#record({ seq: ++DRIVER_SEQ, kind: 'fault', fault: 'native-tool-batch-error', detail: error instanceof Error ? error.message : String(error) });
    }
    // v0.3.0：广告已随 assistant 消息落盘；批次异常/缺项时逐个闭合，避免未解工具生命周期。
    for (const call of calls) {
      if (result !== undefined && result.results.some((r) => r.callId === call.id)) continue;
      try {
        this.#ports.events?.repairToolCall?.(turn, step, call.id);
      } catch (repairError) {
        this.#warn('原生 tool-call 生命周期闭合事件写入失败（fail-open）', repairError);
      }
    }
    const results = (result?.results ?? []).map((r) => ({
      callId: r.callId,
      name: calls.find((c) => c.id === r.callId)?.name ?? 'unknown',
      // 0.6.0 收口（核验 P1-2）：原生通道结果直接整段回灌（tool-result 注入块）——
      // 全文面必须先脱敏；句柄化路径的 observe() 会再跑一次幂等 redact，不叠加副作用。
      content: redactSecrets(blockTextOf(r.result?.content)),
      isError: r.result?.isError === true,
    }));
    // P8-r2（S3-1）：原生 tool_call 成功 = 该工具已被真实使用 → 同样"揭示"（下一请求保留
    // 完整 schema）。此前只有 tf-call 声明面记 reveal，原生调用成功后被索引展开撤回——
    // 模型刚用过的工具下一请求只剩一行索引（自相矛盾，且再调用只能走 tf-call）。
    if (this.#cfg.toolIndexing.enabled) {
      for (const r of results) {
        if (r.isError || r.name === 'unknown' || r.name === 'run_code') continue;
        if (this.#toolIndexRevealed.has(r.name)) continue;
        this.#toolIndexRevealed.add(r.name);
        this.#ledgerWrite('plugin:tf-agent/surface', { event: 'tool-index-reveal', name: r.name, via: 'native-call' });
      }
    }
    for (const _call of calls) this.#ports.onToolSettled?.();
    // 0.5.0（§5.6(1)）：代码通道的效果压缩单元 = run_code 整次调用（一次 = 一条效果）。
    // 记录来自程序的返回值声明（返回值文本长度），不来自子调用事件（§5.5：子调用不产生
    // 模型可见事件）。
    for (const r of results) {
      if (r.name !== 'run_code' || r.isError || !this.#cfg.effectElision) continue;
      this.#effectCounter += 1;
      this.#effects.push({
        effectId: `p${this.#effectCounter}`,
        cmdId: r.callId,
        action: 'run_code',
        target: 'run_code',
        verify: 'pass',
        digestIndex: this.#cmdOrder,
      });
    }
    if (results.length === 0) return;

    // 原生通道结果即需求（阻塞语义）：注入易变尾，下一请求立即可见。
    // F4：仅在声明了 nativeToolSchemas（原生通道显式启用）时执行上限策略——
    // 首成功/短结果完整注入；超限块登记 obs 并转"骨架 + 句柄"，杜绝全量回灌。
    const capped = this.#cfg.nativeToolSchemasEnabled === true;
    const nativeCap = this.#cfg.nativeResultLimit;
    const blocks = results.map((r) => {
      // 0.5.2：cap = 0 → 不限制（不句柄化，全文注入）。
      if (!capped || r.isError || nativeCap <= 0 || r.content.length <= nativeCap) {
        const nativeFull = `[tf-stream:tool-result callId=${r.callId} tool=${r.name}${r.isError ? ' isError=true' : ''}]\n${r.content}`;
        // v0.4.3（P0-7①）：上限内/未启用上限策略 = full（错误块如实计 full——它是实发内容）
        this.#noteFeedback('full', nativeFull);
        return {
          role: 'user' as const,
          content: nativeFull,
        };
      }
      const observation = this.#obs.observe({
        tool: r.name,
        ok: true,
        key: `native:${r.name}:${r.callId}`,
        content: r.content,
        callId: r.callId,
      });
      const skeleton = observation.payload.kind === 'skeleton' ? observation.payload.rendered : '';
      this.#record({
        seq: ++DRIVER_SEQ, kind: 'observation',
        handle: observation.handle, key: `native:${r.name}:${r.callId}`,
        infoGain: observation.info_gain, reason: `${observation.reason}:native-capped`,
      });
      const nativeCapped = `[tf-stream:tool-result callId=${r.callId} tool=${r.name}] ${r.content.length} 字符超出原生通道注入上限（${nativeCap}），已句柄化：${skeleton}\n（原文用 tf-peek handle="${observation.handle ?? ''}" from_line=.. to_line=.. 取回）`;
      // v0.4.3（P0-7①）：超限句柄化 = handle
      this.#noteFeedback('handle', nativeCapped);
      return {
        role: 'user' as const,
        content: nativeCapped,
      };
    });
    this.#injectedChars += blocks.reduce((n, b) => n + b.content.length, 0);
    this.#pendingNativeBlocks.push(...blocks);
  }

  #pendingNativeBlocks: Array<{ role: 'user'; content: string }> = [];

  /** 下一请求带入的工具诊断。 */
  #pendingNotes: string[] = [];
  async #drain(step: number): Promise<void> {
    // 0.5.4（P1）纪律：**必须等全部在途命令落定**（含 delayed 的写/改/追加/回滚），
    // 下一个请求才允许构造。delayed 省掉的是"成功回执"，不是"落定"——不等待就构造下一
    // 请求，会把未落定的写当成成功（写可能晚些失败），违反"失败可见"（不变量 3）。
    // P2（批量反馈）同样不得越过这条线：延迟的是反馈文本，不是完成态。
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight]);
      // 全部落定后再开一轮派发（依赖在 drain 期间满足的命令）
      // S3-7：传 drain 时刻的真实步号（此前恒 0）；runTurn 的收尾清理无步号上下文，传 0。
      // drain 兜底轮开的波在批次台账补 phase:'drain'（#closeBatch），与 inline 波可区分。
      this.#dispatchReady(this.#turnCounter, step, 'drain');
    }
  }

  /** 流末重试延迟的 peek（同流乐观 peek；句柄已由 drain 期间完成的命令注册）。
   *  仍无此句柄才按失败注入——上游"信息工具先等之前的写入"的驱动器侧闭环。 */
  async #resolveDeferredPeeks(): Promise<void> {
    const deferred = this.#deferredPeeks;
    this.#deferredPeeks = [];
    for (const { rec } of deferred) {
      if (rec.status !== 'dispatched') continue; // 已被其它路径终结
      const handle = rec.cmd.attrs['handle'] ?? '';
      const fromRaw = rec.cmd.attrs['from_line'];
      const toRaw = rec.cmd.attrs['to_line'];
      if ((fromRaw !== undefined && !/^\d+$/.test(fromRaw)) || (toRaw !== undefined && !/^\d+$/.test(toRaw))) {
        rec.status = 'failed';
        rec.detail = `invalid-line-range: from_line=${fromRaw ?? '-'} to_line=${toRaw ?? '-'}（tf-peek 行号须为非负整数）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        continue;
      }
      const from = Number(fromRaw ?? '1');
      const to = toRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(toRaw);
      const { fresh, staleLine } = this.#filterFreshHandles(this.#obs.resolveHandleRef(handle));
      if (staleLine !== null) {
        rec.status = 'ok';
        rec.output = staleLine;
        rec.detail = 'peek-stale';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'ok', handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'peek-stale', handle });
        continue;
      }
      if (fresh.length === 0) {
        rec.status = 'failed';
        rec.detail = `unknown-handle:${handle}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        continue;
      }
      // 0.6.1 审计 P2：延迟项必须保留原始取回模式。旧实现一律按整段 peek 回退：
      // symbol 不存在也报 ok、返回整文件，且绕过 peek 预算。
      const symbol = rec.cmd.attrs['symbol'];
      const offset = rec.cmd.attrs['offset'];
      const query = rec.cmd.attrs['query'];
      const remaining = this.#cfg.peekBudgetChars > 0 ? this.#cfg.peekBudgetChars - this.#peekBudgetUsed : Number.MAX_SAFE_INTEGER;
      if (remaining <= 0) {
        rec.status = 'ok';
        rec.output = this.#peekBudgetLine(0);
        rec.detail = 'peek-budget-exhausted';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'ok', detail: rec.detail });
        continue;
      }
      if (offset !== undefined && !/^\d+$/.test(offset)) {
        rec.status = 'failed';
        rec.detail = `invalid-offset:${offset}（tf-peek offset 须为非负整数字符位置）`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        continue;
      }

      if (symbol !== undefined && symbol !== '') {
        const hit = fresh.map((h) => this.#obs.peekBySymbol(h, symbol, this.#requestCount)).find((r) => r !== null) ?? null;
        if (hit === null) {
          rec.status = 'failed';
          rec.detail = `unknown-symbol:${symbol}（handle=${handle}）——用 tf-grep 先定位符号所在文件，或核对 handle`;
        } else if (hit.text.length > remaining) {
          rec.status = 'ok';
          rec.output = this.#peekBudgetLine(hit.text.length);
          rec.detail = 'peek-budget-exhausted';
        } else {
          rec.status = 'ok';
          rec.output = `L${hit.from}-${hit.to}（符号 ${symbol} 定义于 L${hit.line}，±40 行窗口）\n${hit.text}`;
          rec.detail = `${hit.text.length} chars（symbol=${symbol} → L${hit.line}）`;
          this.#peekBudgetUsed += hit.text.length;
        }
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: rec.status, handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: rec.status, handle, symbol, chars: rec.output?.length ?? 0 });
        continue;
      }

      if ((offset !== undefined && /^\d+$/.test(offset)) || (query !== undefined && query !== '')) {
        const picked = fresh
          .map((h) => this.#obs.recallText(h, {
            offset: offset === undefined ? undefined : Number(offset),
            query,
            limit: remaining === Number.MAX_SAFE_INTEGER ? undefined : Math.max(0, remaining),
          }))
          .find((r) => r !== null) ?? null;
        if (picked === null) {
          if (query !== undefined && query !== '') {
            rec.status = 'ok';
            const candidates = fresh
              .flatMap((h) => this.#obs.queryCandidates(h, query, { limit: 3, maxChars: 2000 }))
              .sort((a, b) => (b.score - a.score) || (a.line - b.line))
              .slice(0, 3);
            rec.output = `query 未命中：${query}（handle=${handle} 中不存在该字面量）。先按候选行段用 from_line/to_line 取回，或改用 offset=<字符位置> / symbol=<符号名>。${
              candidates.length === 0 ? '' : `\n候选行段（按查询词命中数排序，≤3 条）：\n${candidates
                .map((c) => `L${c.line} ${c.text}${c.score === 0 ? '（无查询词命中，文件头部行）' : `（命中 ${c.score} 次）`}`)
                .join('\n')}`
            }`;
            if (rec.output.length > 2000) rec.output = `${rec.output.slice(0, 1990)}…（已截断）`;
            rec.detail = 'query-not-found';
          } else {
            rec.status = 'failed';
            rec.detail = `unknown-handle:${handle}（offset 取回）`;
          }
        } else if (picked.text.length > remaining) {
          rec.status = 'ok';
          rec.output = this.#peekBudgetLine(picked.text.length);
          rec.detail = 'peek-budget-exhausted';
        } else {
          rec.status = 'ok';
          rec.output = `chars ${picked.start}-${picked.end}${picked.continuation === null ? '' : `（${picked.continuation}）`}\n${picked.text}`;
          rec.detail = `${picked.text.length} chars（offset/query 字符级取回）`;
          this.#peekBudgetUsed += picked.text.length;
        }
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: rec.status, handle, detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: rec.status, handle, offset, query, chars: rec.output?.length ?? 0 });
        continue;
      }

      const span = this.#obs.peekWithLedger(fresh[0]!, from, to, this.#requestCount);
      const content = span === null
        ? (fresh.length > 1 ? fresh.map((h) => this.#obs.peek(h, from, to)).find((c) => c !== null) ?? null : null)
        : (span.kind === 'unchanged' ? span.line : span.text);
      if (content === null) {
        rec.status = 'failed';
        rec.detail = `unknown-handle:${handle}`;
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
        continue;
      }
      const unchanged = span !== null && span.kind === 'unchanged';
      // 0.6.1 审计 P2：延迟回退路径也必须应用投影（count/head/select），否则形状与正常
      // 路径不一致、还会按整文件扣预算。投影生效时不登记 span 投递。
      let outText = content;
      let projected = false;
      if (!unchanged) {
        const spec = this.#projectionSpecFor(rec.cmd);
        if (spec !== null) {
          const attempt = projectOutput(content, spec, this.#cfg.toolBatch.defaultHead);
          if (attempt !== null && !('error' in attempt)) {
            outText = attempt.text;
            projected = true;
          }
        }
      }
      if (!unchanged && outText.length > remaining) {
        rec.status = 'ok';
        rec.output = this.#peekBudgetLine(outText.length);
        rec.detail = 'peek-budget-exhausted';
        this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'ok', detail: rec.detail });
        continue;
      }
      if (!unchanged && span !== null && !projected) this.#obs.recordDelivered(span.handle, span.from, span.to, this.#requestCount);
      rec.status = 'ok';
      rec.output = outText;
      rec.detail = `${outText.length} chars${projected ? '（投影）' : ''}`;
      rec.handle = handle;
      if (!unchanged) this.#peekBudgetUsed += outText.length;
      this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'ok', handle, detail: rec.detail });
      this.#ledgerWrite('plugin:tf-agent/command', { cmdId: rec.cmd.id, name: rec.cmd.name, status: 'ok', handle, chars: content.length });
    }
  }

  /**
   * 结构化重入事由收集（仅三种：失败/拒绝、依赖未满足）。
   * S2-A（R3）：**只收集、不登记**——「收集即上报」改为「确认发送才上报」：#reportedIssues
   * 的登记随注入块进 #buildInjections 的 commit（与 #pendingNotes/#reportedObservations 同纪律）。
   * 此前收集时即登记：本步有新失败且撞 hardCap 且无下一请求 → ending break 不发请求，
   * 错误块从未进请求但已被标记 → 该失败本会话后续永不可见（不变量 3 边缘）。
   * 同一命令只注入一次的语义不变（登记发生在确认发送点；未发送的装配丢弃后，
   * 失败在下一装配重新收集并注入）。
   */
  #collectIssues(): StructuredIssue[] {
    const issues: StructuredIssue[] = [];
    for (const rec of this.#commands.values()) {
      if (rec.status === 'failed' || rec.status === 'rejected') {
        if (this.#reportedIssues.has(rec.cmd.id)) continue;
        issues.push({
          cmdId: rec.cmd.id,
          name: rec.cmd.name,
          target: redactSecrets(rec.cmd.attrs['path'] ?? rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['handle'] ?? ''),
          // P8-r2（S1-2）：出口双保险——任何失败 detail 进模型可见错误块前统一脱敏
          //（不变量 6：错误块是模型可见面；局部拼装可能漏过 redactSecrets）。
          reason: redactSecrets(rec.detail ?? 'unknown'),
          suggestion: suggestFor(rec.cmd),
        });
      } else if (rec.status === 'pending') {
        // drain 后仍 pending：依赖永不满足（依赖失败 / 依赖 id 不存在）
        const missing = rec.cmd.depends_on.filter((d) => {
          const dep = this.#commands.get(d);
          return dep === undefined || dep.status !== 'ok';
        });
        if (missing.length > 0) {
          rec.status = 'failed';
          rec.detail = `依赖未满足：${missing.join(', ')}`;
          if (this.#reportedIssues.has(rec.cmd.id)) continue;
          this.#record({ seq: ++DRIVER_SEQ, kind: 'command', id: rec.cmd.id, name: rec.cmd.name, status: 'failed', detail: rec.detail });
          issues.push({
            cmdId: rec.cmd.id,
            name: rec.cmd.name,
            target: rec.cmd.attrs['path'] ?? rec.cmd.attrs['cmd'] ?? '',
            reason: redactSecrets(rec.detail),
            suggestion: `依赖 ${missing.join(', ')} 未成功（失败或不存在）。请检查依赖 id 是否正确，或改道重发本命令。`,
          });
        }
      }
    }
    for (const [cmdId, rejection] of this.#stepRejected) {
      if (this.#reportedIssues.has(cmdId)) continue;
      issues.push({
        cmdId,
        name: rejection.name,
        target: rejection.target,
        reason: redactSecrets(rejection.detail),
        suggestion: '请换一个新的命令 id 重发；同 id 已被不同内容或正在执行的命令占用。',
      });
    }
    return issues;
  }

  /**
   * 0.5.4（P1）：这条命令的结果是否属于"delayed 成功"——模型可见面应当对它保持沉默。
   *
   * 语义（kernel/tool-flow.ts）：写/改/追加/回滚（tf-write/tf-edit/tf-append/tf-revert）
   * 成功即完成动作，正文/回执对模型是零信息增量——回执反而诱发"写→读回验→再写"循环。
   * 因此**不构造观测块、不 #noteFeedback、不记 #reportedObservations**（三者同进同退，
   * 否则账本与 wire 脱节）。
   *
   * 三条硬约束：
   *  1. **只作用于 ok**：失败一律走结构化错误块（不变量 3），绝不静默；
   *  2. **只在 auto 下生效**：`toolFlow: 'barrier-all'` = 0.5.3 语义，逐字节等价；
   *  3. **只影响"回执面"**：意图回执（onIntentReceipt）、effect 账本、`#writtenPaths`、
   *     `#settleChange`、命令记录与 ledger 全部照旧——静默的是模型可见块，不是事实记录。
   *
   * 注意与"等待"无关：下一个请求构造之前 `#drain()` 仍等**全部**在途命令（含 delayed 写）
   * 落定——静默的是成功回执，不是落定本身。否则会把未落定的写当成功（竞态）。
   */
  #silentDelayedSuccess(rec: CommandRecord): boolean {
    if (rec.status !== 'ok') return false;
    const flow: ToolFlow = toolFlowOf(rec.cmd.name, this.#cfg.toolFlow);
    return !shouldInjectResult(flow, true);
  }

  /**
   * 0.5.4（P1）：饥饿防线升格出来的这条观测，是不是"delayed 成功"命令的观测。
   * 用 seq 反查命令（noteStep 返回的就是该 low 观测的 seq），拿到命令名再走同一条 flow 判定。
   * 未知来源（找不到命令）→ false（保守：照旧注入）。
   */
  #promotedDelayedSuccess(promoted: ObservationResult): boolean {
    if (this.#cfg.toolFlow === 'barrier-all') return false;
    for (const rec of this.#commands.values()) {
      if (rec.observation?.seq === promoted.seq) return this.#silentDelayedSuccess(rec);
    }
    return false;
  }

  /**
   * 0.5.4（P7c）：tf-read / tf-peek 的投影属性面。
   *  - tf-read：四个投影属性全量进入规格。`lines="a-b"` 在 tf-read 上没有其它消费者
   *    （DEFAULT_TOOL_MAPPING 只透传 offset/limit；parser 归一出的 from_line/to_line 无人读），
   *    由投影算子接管 = 行段投影生效，无双重切片。
   *  - tf-peek：剔除 `lines`——它的行段语义由 parser 归一为 from_line/to_line 消费
   *    （0.4.2 修复，现状语义）；若再进投影规格，同一窗口会被取回与投影各切一次（读错行）。
   *    select/head/count 不与任何既有属性冲突，原样进入规格。
   */
  #projectionAttrsOf(cmd: TfCommand): Record<string, string> {
    const attrs = { ...(cmd.attrs as Record<string, string>) };
    if (cmd.name === 'tf-peek') delete attrs['lines'];
    return attrs;
  }

  /** 0.5.4（P7c）：本命令的投影规格（开关关或无投影属性 → null = 行为与现状逐字节一致）。 */
  #projectionSpecFor(cmd: TfCommand): ProjectionSpec | null {
    if (this.#cfg.projection.enabled !== true) return null;
    return projectionSpecFromAttrs(this.#projectionAttrsOf(cmd), true).spec;
  }

  /**
   * v0.6.3（R45 成本轮）：内容级重复观测判定——同一段正文本任务内第二次出现时返回一行
   * 指针（含首发请求号 / 首发句柄 / 规模），首次出现返回 null（调用方照常注入）。
   *
   * 判据只有一条：**这段文字已经在上下文里**（sha256 指纹命中）。重复回灌不改变任何事实，
   * 只增加上下文长度与模型注意力开销；模型需要局部再看时按给出的 handle + from_line/to_line
   * 走 tf-peek（原文仍在句柄目录里，逐字节可取）。
   *
   * 判定与登记分离（#markObservationDelivered）：只有**真的把整段正文注入上下文**的形态才
   * 登记。被预算降级成预览、被索引上限换成行号表的形态不登记——模型并没有拿到那段正文，
   * 下一次读取必须照常回灌，不能只收到一个"已投递"的指针。
   */
  #repeatObservationNotice(text: string, handle: string | null): string | null {
    if (!this.#cfg.spanLedger || text.length < REPEAT_OBSERVATION_MIN_CHARS) return null;
    const seen = this.#deliveredContentSeen.get(contentFingerprint(text));
    if (seen === undefined) return null;
    const notice = `（同一段正文已在 req#${seen.request} 投递过，本次不重复回灌；handle=${handle ?? seen.handle}）`;
    if (notice.length >= text.length || !(handle || seen.handle)) return null;
    this.#ledgerWrite('plugin:tf-agent/cache', {
      cause: 'repeat-observation',
      handle: handle ?? '',
      firstHandle: seen.handle,
      firstRequest: seen.request,
      chars: text.length,
      savedChars: text.length - notice.length,
    });
    return notice;
  }

  /** 登记"这段正文已进上下文"（只对整段注入形态调用，见 #repeatObservationNotice）。 */
  #markObservationDelivered(text: string, handle: string | null): void {
    if (!this.#cfg.spanLedger || text.length < REPEAT_OBSERVATION_MIN_CHARS) return;
    this.#deliveredContentSeen.set(contentFingerprint(text), {
      handle: handle ?? '',
      request: this.#requestCount,
      chars: text.length,
      lines: text.split('\n').length,
    });
  }

  /**
   * v0.6.3（R46 成本轮）：整文件重写 churn 提示（任务级、每路径一次）。
   *
   * 判据（全部是事实，来自本任务已落定的命令记录）：
   *   - 同一路径成功整写（tf-write/tf-append）≥ CHURN_WRITE_THRESHOLD 次；
   *   - 点名该文件（命令文本含 basename）的 tf-bash / tf-code 运行失败 ≥ CHURN_FAIL_THRESHOLD 次。
   * 符合条件的路径返回一段提示：把"整写 N 次 / 失败 M 次"与"只改几行用 tf-edit（只发 OLD/NEW）"
   * 一起给出，并允许两条出路（继续、或先收尾/把剩余验证压成一次）。不做任何强制中止——
   * 生产性调试（每次改动修掉一个新异常）不应被打断，插件只负责让 churn 可见。
   */
  #churnNotices(): Array<{ path: string; text: string }> {
    if (!this.#cfg.review) return [];
    const writes = new Map<string, number>();
    for (const id of this.#taskCommandIds) {
      const rec = this.#commands.get(id);
      if (rec === undefined || rec.status !== 'ok') continue;
      if (rec.cmd.name !== 'tf-write' && rec.cmd.name !== 'tf-append') continue;
      const raw = rec.cmd.attrs['path'];
      if (typeof raw !== 'string' || raw === '') continue;
      const key = normalizeTaskPath(raw);
      writes.set(key, (writes.get(key) ?? 0) + 1);
    }
    const out: Array<{ path: string; text: string }> = [];
    for (const [path, writeCount] of writes) {
      if (writeCount < CHURN_WRITE_THRESHOLD) continue;
      if (this.#churnNotified.has(path)) continue;
      const base = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
      let fails = 0;
      for (const id of this.#taskCommandIds) {
        const rec = this.#commands.get(id);
        if (rec === undefined || rec.status !== 'failed') continue;
        if (rec.cmd.name !== 'tf-bash' && rec.cmd.name !== 'tf-code') continue;
        // tf-bash 的命令文本在 attr `cmd`；tf-code 的程序体在 body/attr `cmd`——两处都看。
        const text = `${rec.cmd.attrs['cmd'] ?? ''}\n${rec.cmd.attrs['command'] ?? ''}\n${rec.cmd.body ?? ''}`.toLowerCase();
        if (base !== '' && text.includes(base)) fails += 1;
      }
      if (fails < CHURN_FAIL_THRESHOLD) continue;
      this.#ledgerWrite('plugin:tf-agent/fault', { fault: 'rewrite-churn', path, writes: writeCount, fails });
      out.push({
        path,
        text: `[tf-stream:churn path="${path}" writes=${writeCount} fails=${fails}]\n`
          + `（事实：本任务你已把该路径整文件重写 ${writeCount} 次，点名它的运行失败 ${fails} 次。`
          + '局部修改可用 tf-edit，只发 OLD/NEW 两段。）',
      });
    }
    return out;
  }

  /**
   * 组装易变尾注入块（结构化错误 / high 骨架 / peek 结果 / 原生工具结果）。
   *
   * S3-5（R2）/ S3-C（R3）：本方法**只做只读视图组装**——全部状态消费副作用
   * （#reportedIssues / #reportedObservations / #reportedPeeks / #pendingNativeBlocks /
   * #pendingNotes / #planAnnounced / #noteFeedback 反馈字节 / span 投递记账 / 回执编号入册 /
   * #lastDigestInjected / S5 快照推送）延迟进返回的 `commit()`，由调用方在
   * **确认发送下一请求**时执行一次。块字节两种模式逐字节一致。
   * 背景：装配结果会被不发请求的收束分支（final 成功/blocked/aborted/awaiting）丢弃——
   * 此前状态在装配时即被消费，块却从未进请求（跨回合续跑时 plan 差分 / 原生结果 /
   * 观测反馈可能永不注入；反馈字节虚报，账本与 wire 不一致——不变量 4）。
   * S3-C（R3）：`willSend` 参数已删——确认发送点 commit 是**唯一**路径（唯一调用点
   * 恒传 false，willSend=true 分支为死代码）。不删 commit 机制本身。
   * S2-A（R3）：#reportedIssues 的登记同样随 commit 延迟（collect 只收集）。
   * 唯一例外：#storeResultIfLarge（P5 落盘）保持装配时执行——它是内容物化而非一次性
   * 状态消费（落盘文件按句柄幂等，且延迟提交会让块正文在装配期不可知）；已加
   * handle 级缓存防跨装配重复写盘/重复台账（S3-F：缓存只存小字段引用，块经文件重渲染）。
   */
  /**
   * v0.6.3（R57-A）：本步写了 check/test 脚本却还没运行 → 插件**替它运行一次**，把真实输出
   * 注入下一请求。依据（code-lcb 真机）：产物已落地，模型写了 check.py 但被"去跑吧"的回执
   * 打断；它没有执行，转而心算重推公式，单步 33,896 字符（占该题 74%）。同一模型在 lean
   * 臂拿到一次真实失败输出后，用 674 字符就修好了——**给出事实**比催它更强。
   *
   * 边界：只跑本步新写、名字像 check/test/verify/validate 的脚本；每路径每任务一次；
   * 工作区内且文件仍在；只用宿主已有的 shell 工具；任何失败 fail-open（不阻塞回合）。
   */
  #buildInjections(issues: readonly StructuredIssue[]): {
    blocks: Array<{ role: 'user'; content: string }>;
    highInjected: boolean;
    /** 确认发送时执行一次的延迟状态提交（按装配序）。 */
    commit: () => void;
    /** 供调用方（纠错块等装配期追加）把状态消费登记进同一 commit。 */
    stage: (fn: () => void) => void;
  } {
    const blocks: Array<{ role: 'user'; content: string }> = [];
    let highInjected = false;
    const staged: Array<() => void> = [];
    const stage = (fn: () => void): void => {
      staged.push(fn);
    };

    // 结构化失败、拒绝与依赖错误。
    {
      for (const issue of issues) {
        if (!this.#functionStep?.take(issue.cmdId, issue.reason)) blocks.push({
          role: 'user',
          content: `[tf-stream:error id=${issue.cmdId} cmd=${issue.name}${issue.target ? ` target=${issue.target}` : ''}] ${issue.reason}\n建议：${issue.suggestion}`,
        });
        // S2-A（R3）：登记随确认发送延迟（collect 不再即登记）——不发请求的收束装配
        // 丢弃块时，失败在下一装配重新收集并注入（不变量 3：失败必须可见）。
        stage(() => this.#reportedIssues.add(issue.cmdId));
      }
    }

    // 分支拒绝时回灌实际原因。
    {
      for (const refusal of this.#branchRefusals) {
        const block = `[tf-stream:error id=${refusal.cmdId} cmd=tf-on] branch-refused: ${refusal.reason}`;
        blocks.push({ role: 'user', content: block });
        // S3-5 纪律：状态消费随确认发送延迟（不发请求的收束装配不吞块、不虚报反馈字节）。
        stage(() => this.#noteFeedback('handle', block));
      }
      if (this.#branchRefusals.length > 0) {
        const consumed = this.#branchRefusals.length;
        stage(() => { this.#branchRefusals.splice(0, consumed); });
      }
    }

    // 完整观测反馈。
    //    v0.2 语义对齐上游 ThinkFlow："成功结果按序完整反馈一次"（省 token 的主因是消灭回合数，
    //    不是骨架——2026-11-15 真连证据：模型不 peek 直接幻觉确认，R2/R4/C1 因此失败）。
    //    tf-read 成功 → 注入完整原文；超过 READ_FEEDBACK_LIMIT 截断为中段省略 + 头尾保留，
    //    并提示 tf-peek 精确取回；骨架只作为超大文件的替代形态。
    {
      // v0.6.3（R46 成本轮）：整文件重写 churn 提示（每路径任务级一次）。放在观测块之前：
      // 它是关于"你正在怎么做"的事实，读在结果前面才有决策价值。
      for (const notice of this.#churnNotices()) {
        blocks.push({ role: 'user', content: notice.text });
        stage(() => {
          this.#churnNotified.add(notice.path);
          this.#noteFeedback('dedup', notice.text);
        });
      }
      // v0.4.0（自 0.3.3 回流）：单请求读注入预算（按本请求新注入的正文累减；已注入过的
      // 不占额度）。≤0 = 关闭预算（回退点：行为等价 0.4.0 之前的逐文件上限）。
      let readBudget = this.#cfg.readFeedbackBudgetPerRequest > 0
        ? this.#cfg.readFeedbackBudgetPerRequest
        : Number.POSITIVE_INFINITY;
      const configuredInput = this.effectiveLimits().maxInputTokens;
      const readInputLimit = configuredInput > 0 && this.#cfg.governance.enabled && this.#cfg.surfaceCompaction
        ? resolveRuntimeWindow({
            model: this.#cfg.model, configuredMaxInput: configuredInput,
            highWater: this.#effectiveWatermarks().highWater, governance: this.#cfg.governance,
          }).maxInput
        : 0;
      // 0.5.4（P2）：先收集、后发块——关闭合批时逐条原样发（逐字节 = P1）。
      const entries: ObservationEntry[] = [];
      // S3-E（R3）：回执编号计数器提升到装配级——同一装配内多条自写回验各自递增编号
      //（此前每条都重置为 receiptSeq+1：同装配多条回执撞号，#receipts 同键覆盖只剩
      // 一条，S3-E 的有界上限永不触发，模型按编号复读取错回执）。
      let receiptAlloc = this.#receiptSeq;
      for (const rec of this.#commands.values()) {
        const obs = rec.observation;
        if (obs === undefined || obs.info_gain !== 'full') continue;
        // 失败命令的 obs 也是 high，但失败走结构化错误块，这里跳过（避免双重注入）
        if (rec.status !== 'ok') continue;
        // 0.5.4（P1）：delayed（写/改/追加/回滚）成功 → 零回执。必须在
        // #reportedObservations / #noteFeedback 之前 return，三者同进同退。
        // （写族当前 info_gain=handle，本循环本就到不了这里；这条守卫保证
        //  契约不依赖 obs 分类的偶然取值——分类或被扩族改变时语义仍然成立。）
        if (this.#silentDelayedSuccess(rec)) continue;
        if (obs.payload.kind !== 'skeleton') continue;
        // v0.4.3（P0-7①）：反馈分类（full=全量回灌 / handle=骨架或截断+句柄 / dedup=不重发正文）
        let feedbackClass: 'full' | 'handle' | 'dedup';
        if (this.#reportedObservations.has(obs.seq)) continue;
        // S3-5（R2）：状态消费延迟到确认发送（willSend=false 时只组装，不标记）。
        stage(() => this.#reportedObservations.add(obs.seq));
        // 回执编号：装配期用本地计数器定号（块字节确定），提交时统一落 #receiptSeq。
        // S3-E（R3）：计数器提升到**装配级**——同一装配内多条自写回验各自递增编号。
        // 此前 `receiptAlloc` 每条命令重置为 receiptSeq+1：同装配多条回执全部撞同一编号
        //（#receipts 同键覆盖只剩一条，S3-E 的有界上限永不触发，模型按编号复读取错回执）。
      let body: string;
      let incomplete = false;
        if (rec.cmd.name === 'tf-read') {
          // 0.5.0：读取统一走 span 感知取回（一次取回一个计数——口径与 0.4.x 的"自动 peek
          // 1 次"对齐）。spanLedger=false（回退点）时 peekWithLedger 恒 content 分支，
          // 行为与 plain peek 逐字节一致。
          const readHandle = obs.handle ?? '';
          const spanView = this.#cfg.spanLedger && readHandle !== ''
            ? this.#obs.peekWithLedger(readHandle, 1, Number.MAX_SAFE_INTEGER, this.#requestCount, { countRequest: false })
            : null;
          const full = spanView !== null
            ? (spanView.kind === 'unchanged' ? null : spanView.text)
            : this.#obs.peek(readHandle, 1, Number.MAX_SAFE_INTEGER);
          // 修复限制 1：自写回验 receipt——tf-read 命中本任务 tf-write 已写过的路径时，
          // 全文就在模型上下文里，不再重复回灌（掐断"写→读回验"循环，写批任务的主要 token 开销）。
          const selfWritten = this.#cfg.selfReadFeedback !== 'full'
            && typeof rec.cmd.attrs['path'] === 'string'
            && this.#writtenPaths.has(normalizeTaskPath(rec.cmd.attrs['path']));
          if (selfWritten) {
            const lines = full === null ? 'unknown' : String(full.split('\n').length);
            const fp = full === null ? 'unavailable' : contentFingerprint(full);
            // 0.5.2（审计 C-6）：回执编号入册，模型此后可用 `tf-peek handle="receipt:N"` 复读。
            // S3-5（R2）：编号在装配期分配（本地计数器），入册延迟到确认发送。
            const receiptNo = ++receiptAlloc;
            const receiptContent = `[tf-stream:receipt handle=${obs.handle ?? ''} path=${rec.cmd.attrs['path']} lines=${lines} sha256=${fp} receipt=${receiptNo}]`
              + `\n该路径由你本任务的 tf-write 写入，写入成功（写失败会有 [tf-stream:error]；没有错误注入即写成功）。`
              + `本次 tf-read 不回灌正文（装配策略 selfReadFeedback="receipt"）——你当前上下文里未必有原文。`
              + `需要原文时：tf-peek handle="${obs.handle}" 取回（句柄正文 = 落盘后的文件内容，可按行段取）；`
              + `或把 selfReadFeedback 切回 "full" 后 tf-read 将与其他文件一样回灌全文。需要复读本回执用 tf-peek handle="receipt:${receiptNo}"。`;
            stage(() => {
              this.#receiptSeq = receiptAlloc;
              this.#receipts.set(receiptNo, receiptContent);
              // S3-E（R3）：回执表有界——超限淘汰最旧（插入序），台账可见。
              while (this.#receipts.size > RECEIPT_TABLE_MAX) {
                const oldest = this.#receipts.keys().next().value;
                if (oldest === undefined) break;
                this.#receipts.delete(oldest);
                this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'receipt-table-trimmed', receipt: oldest, kept: RECEIPT_TABLE_MAX });
              }
            });
            // v0.4.2 文案修正：写入正文不回灌——跨流步骤后"全文已在你的上下文中"是假的
            // （真机 session-8f22c7a0：模型自述 "I don't have the exact text visible"，被迫全量重写）。
            // v0.4.3（P0-7①）：回执 = handle 类反馈（指针，不是全文；dedup 语义 P0-4 再分）
            // 0.5.4（P2）：回执是独立形态，不参与合批（逐字节 = P1）。
            entries.push({ cmdId: rec.cmd.id, content: receiptContent, kind: 'handle' });
            highInjected = true;
            continue;
          }
          // 0.5.0（§7.3(2)）：span 去重的回灌面——命中已投递且未变化 → 一行 [unchanged]
          //（跨回合工作集，§5.6(3)）；部分重叠 → 只补新增区间（spanView.text 已是新增部分）。
          if (spanView !== null && spanView.kind === 'unchanged') {
            // v0.6.3（R45）：[unchanged] 必须自带"下一步怎么做"。真机 lb2 连续 9 次无参整读同一
            // 150KB 文件，每次都收到 [unchanged] 一行，却仍然重发整读（该题 32 次调用 / 97k 字符
            // thinking = 301% lean）。一行的"未变化"只说明了事实，没说"别再整读、要哪段用 peek"。
            const unchanged = this.#functionStep?.observation(rec.cmd.id, null, spanView.line)
              ?? `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${spanView.line}`
                + `\n（这段正文已在你上文，不要重复整读同一范围；定位用 tf-grep pattern=.. path=..，`
                + `要具体行段用 tf-peek handle="${obs.handle ?? ''}" from_line=.. to_line=..）`;
            entries.push({ cmdId: rec.cmd.id, content: unchanged, kind: 'dedup' });
            highInjected = true;
            continue;
          }
          if (spanView !== null && spanView.kind === 'partial') {
            // 部分重叠：只补新增区间（span 账本剪掉已投递部分），原文按句柄仍可取回
            const partialBody = `${spanView.text}\n（${spanView.note}）`;
            const partialContent = this.#functionStep?.observation(rec.cmd.id, obs.handle, partialBody)
              ?? `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${partialBody}\n（细节用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 取回）`;
            if (obs.handle !== null) {
              stage(() => this.#obs.recordDelivered(obs.handle!, spanView.from, spanView.to, this.#requestCount));
            }
            entries.push({ cmdId: rec.cmd.id, content: partialContent, kind: 'dedup' });
            highInjected = true;
            continue;
          }
          // 0.5.0（§7.3(1) + §7.5 双旋钮）：读取侧超上限（maxReadChars）→ 行锚索引 +
          // 未投递区间（D4 修复：头部截断策略本身制造取回）；peekIndex=false（回退点）→
          // 回到 0.4.x 头部截断形态。
          // 0.5.4（P7c）：投影属性在读取上限判定之前应用（模型声明形状 > 宿主上限；投影后
          // 正文通常已收敛）。复用 tf-batch 的 projectOutput——同一算子、同一固定次序
          //（lines → select → head → count），不重写第二份投影逻辑。投影生效时：
          //  - 正文 = 投影结果（count=true 时纯数字；无命中 = 空正文）；
          //  - 原文不进上下文 → 反馈按 handle 类计（可 tf-peek 取原文），不虚报 full；
          //  - **不登记 span 投递**（投的是过滤行/计数，不是原文行区间——登记会污染 span
          //    账本，使后续整读被误判 [unchanged]）。
          //  - bad-select-regex 已在执行入口结构化失败（#executeCommand），此处投影不会出错；
          //    万一出错（防御性）按未投影原文走，不让失败静默变形。
          const projSpec = this.#projectionSpecFor(rec.cmd);
          const projAttempt = projSpec !== null && full !== null
            ? projectOutput(full, projSpec, this.#cfg.toolBatch.defaultHead)
            : null;
          const projected = projAttempt !== null && !('error' in projAttempt);
          const effectiveFull = projAttempt !== null && !('error' in projAttempt) ? projAttempt.text : full;
          // v0.6.3（R45 成本轮）：同一段正文跨 callId 重复读取 → 只发一行指针。
          // 必须在索引/预算/span 记账之前判定：命中时正文根本不进上下文，也不得把行区间
          // 记成"已投递"（那会让模型此后的 tf-peek 拿到 [unchanged] 却看不到内容）。
        const readRepeat = full === null || projected ? null : this.#repeatObservationNotice(full, obs.handle);
          if (readRepeat !== null) {
            body = readRepeat;
            feedbackClass = 'dedup';
          } else if (this.#cfg.peekIndex && this.#cfg.maxReadChars > 0 && effectiveFull !== null && effectiveFull.length > this.#cfg.maxReadChars) {
            const spans = this.#obs.deliveredSpanList(obs.handle ?? '')
              .map((s) => ({ from: s.from, to: s.to }));
            const indexText = renderReadIndex(effectiveFull, { delivered: spans, anchorEvery: this.#cfg.peekAnchorEvery });
            body = `${indexText}\n（正文超过读取上限 ${this.#cfg.maxReadChars} 字符：只投索引；用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 按窗口取回）`;
            feedbackClass = 'handle';
          } else {
            const readLimit = this.#cfg.readFeedbackLimit;
            body = effectiveFull !== null && readLimit > 0
              ? readFeedbackBody(effectiveFull, obs.payload.rendered, readLimit)
              : (effectiveFull ?? obs.payload.rendered);
            // v0.4.0（自 0.3.3 回流）单请求读注入预算：一次读多文件时不再把每个文件的全文都
            // 塞进同一请求（真机 13 步会话 step 3：单请求 5916 个未缓存 token，占全会话未缓存
            // 输入的 47%）。预算内给全文，超出给"头 800 字符 + 句柄"，下一请求用 tf-peek 精确
            // 补全——把大块新内容摊平到多个请求，每个请求只新增它这一步真正要看的那份。
            let previewed = false;
            if (body.length > readBudget) {
              body = readPreviewBody(effectiveFull, obs.payload.rendered, READ_PREVIEW_CHARS);
              previewed = true;
            }
            const overWindow = !previewed && obs.handle !== null && readInputLimit > 0
              && contentTokenWeight(body) > readInputLimit * 0.8;
            if (overWindow) {
              const beforeChars = body.length;
              const evidence = compactObservationEvidence(`observation\n${body}`);
              const preview = capFeedbackText(body, Math.max(2, Math.min(8_000, Math.floor(readInputLimit * 0.45)))).text;
              body = `${preview}\n${evidence}\n（原文超出单次上下文预算；用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 分段取回）`;
              previewed = true;
              this.#ledgerWrite('plugin:tf-agent/cache', {
                cause: 'oversized-read-preview', cmdId: rec.cmd.id, beforeChars, afterChars: body.length, readInputLimit,
              });
            }
            readBudget = Math.max(0, readBudget - body.length);
            // v0.4.3（P0-7①）：与 readFeedbackBody 同分支的分类——全文 ≤ 上限且未因预算降级
            // = full；取不到原文（骨架）、超限截断或预算降级 = handle（指针 + 句柄）。
            // P7c：投影形态恒为 handle（进入上下文的是声明形状，不是原文——不虚报 full）。
            feedbackClass = projected
              ? 'handle'
              : (!previewed && effectiveFull !== null && (readLimit <= 0 || effectiveFull.length <= readLimit) ? 'full' : 'handle');
            // 投递记账（span 账本）：只登记**实际进入上下文**的行区间——预算降级（preview）
            // 只投了头部，账本不得把整个文件记为已投递（否则未投递部分的 peek 会被误判
            // [unchanged]）。0.4.x 截断形态（readFeedbackLimit>0 且超限）同理只记实际发送的头尾？——
            // 头尾保留是"中段省略"，区间不连续，span 账本按区间记账不适用（不登记，回退点行为）。
            // P7c：投影形态不登记（过滤行 ≠ 原文行区间；原文仍可 tf-peek 按行段取回）。
          const fitsObservation = this.#cfg.observationMaxChars <= 0 || body.length <= this.#cfg.observationMaxChars;
          if (fitsObservation && !projected && effectiveFull !== null && obs.handle !== null && !previewed && (readLimit <= 0 || effectiveFull.length <= readLimit)) {
              const handle1 = obs.handle;
              const toLine = effectiveFull.split('\n').length;
              stage(() => this.#obs.recordDelivered(handle1, 1, toLine, this.#requestCount));
          } else if (fitsObservation && !projected && effectiveFull !== null && obs.handle !== null && previewed && !overWindow) {
              const deliveredLines = effectiveFull.slice(0, READ_PREVIEW_CHARS).split('\n').length - 1;
              if (deliveredLines > 0) {
                const handle2 = obs.handle;
                stage(() => this.#obs.recordDelivered(handle2, 1, deliveredLines, this.#requestCount));
              }
            }
            // v0.6.3（R45）：只有整段正文真的进了上下文才登记去重账（预览/截断/投影不登记）。
          if (fitsObservation && full !== null && feedbackClass === 'full') this.#markObservationDelivered(full, obs.handle);
          }
        } else if (rec.cmd.name === 'tf-code' && rec.output !== undefined) {
          // F3：code 结果可见性——上限内的首成功/变化值完整注入（省一次 tf-peek 往返）；
          // 句柄仍然有效，需要原文行段时照常 tf-peek。仅 tf-code 显式开启时此路径可达。
          // 0.5.3r3b：代码输出同样可能带密钥（脚本打印 env / 连接串），此前原文直进请求
          // 与台账——与工具失败/观测通道口径不一致。注入前统一脱敏。
          body = redactSecrets(rec.output);
          feedbackClass = 'full';
        } else {
          // 0.5.4（P5）：先尝试"结果落文档"——超阈值的原文写文件，注入只给预览 + 指针。
          // 为什么放在裁剪之前：裁剪丢中段（模型只能盲试 tf-peek），落盘一行不丢且能 tf-grep。
          // 返回 null = 未落盘（开关关 / 未超阈值 / 写失败 / 无工作区）→ 走下面的既有裁剪面。
          // 该形态是**整块**（自带头），与回执/[unchanged]/部分重叠同样直发，不参与合批。
          const storedContent = this.#storeResultIfLarge(rec, obs);
          if (storedContent !== null) {
            entries.push({ cmdId: rec.cmd.id, content: storedContent, kind: 'handle' });
            highInjected = true;
            continue;
          }
          // P1-1：非文件读取类结果（tf-bash / tf-grep / tf-glob / tf-call / tf-skill …）
          // 统一走注入上限。原文仍完整存在句柄里，这里只决定"这次请求付多少"。
          // 0.5.3 修复：这段此前按 `kind !== 'skeleton'` 决定是否截断，而本循环上游已把
          // 非 skeleton 全部 `continue`——即 capHere 恒为 0，上限是死分支（实测 39k 的
          // bash 输出照样整块注入 45k 字符）。骨架**不是**有界形态：它把每条命中行的全文
          // 都带上，全 error 的输出骨架比原文还大，所以骨架同样要截。
          // 0.6.2（第二轮，Change 2）：先做**确定性投影 + 自适应保留**——测试失败保留
          // 断言/关键栈，搜索保留匹配行，原文按句柄取回；预计省下的量覆盖不了索引+取回
          // 成本时退回既有 cap（不改变旧行为）。
          const rawForProjection = obs.handle !== null
            ? (this.#obs.contentOf(obs.handle) ?? obs.payload.rendered)
            : obs.payload.rendered;
          // 只对「测试/命令/搜索」类结果做确定性投影；office/tf-call 等结构化结果
          // 保持既有裁剪面（head/tail 投影会破坏其字段结构）。
          const projectable = rec.cmd.name === 'tf-bash' || rec.cmd.name === 'tf-code'
            || rec.cmd.name === 'tf-grep' || rec.cmd.name === 'tf-glob';
          let projection = projectable
            ? projectToolResult({
                tool: rec.cmd.name,
                ok: rec.status === 'ok',
                text: rawForProjection,
                handle: obs.handle ?? '',
                policy: this.#cfg.resultProjection,
              })
            : { projected: false as const, text: rawForProjection, reason: 'not-projectable', savedChars: 0 };
          if (projectable && this.#cfg.resultProjection.enabled && obs.handle && rawForProjection.length >= this.#cfg.resultProjection.thresholdChars) {
            const folded = foldRuns(rawForProjection);
            const cap = this.#cfg.toolResultChars || Infinity;
            if (folded && folded.length + 96 < cap && (!projection.projected || folded.length < projection.text.length)) {
              const text = '[tf-stream:projection handle=' + obs.handle + ' runs]\n' + folded;
              projection = { projected: true, text, reason: 'run-length', savedChars: rawForProjection.length - text.length };
            } else if (projection.projected) {
              const terms = focusWords([...this.#activeSteerBlocks, this.#taskPromptText].join('\n'));
              const extra = evidenceLines(rawForProjection, terms, 4)
                .filter(row => !projection.text.includes(row.slice(row.indexOf(' ') + 1)));
              const text = [projection.text, ...extra].join('\n');
              if (text.length <= cap && text.length < rawForProjection.length * .8)
                projection = { ...projection, text, savedChars: rawForProjection.length - text.length };
            }
          }
          if (projection.projected) {
          incomplete = true;
          body = projection.text;
            feedbackClass = 'handle';
            this.#ledgerWrite('plugin:tf-agent/cache', {
              cause: 'result-projection', cmdId: rec.cmd.id, tool: rec.cmd.name,
              reason: projection.reason, savedChars: projection.savedChars,
              beforeChars: rawForProjection.length, afterChars: projection.text.length,
            });
          } else {
            // v0.6.3（成本轮）：投影不划算时注入**原文（按 toolResultChars 裁剪）**，
            // 不再退回 3 行骨架。旧实现把 obs.payload.rendered（骨架 = 前 3 条非空行 +
            // 关键行）当兜底：105-24 的 bash 首结果 5250 字符、结果本身是 23 行数据，
            // 模型只看到 3 行，于是用 20,268 字符反推行号（单步占该题 thinking 50%）。
            // 原文按同一上限裁剪后至少头尾完整、有省略标记，且句柄仍可 tf-peek 分段取回。
            const capHere = this.#cfg.toolResultChars;
            const capped = capFeedbackText(rawForProjection, capHere);
            body = capped.text;
            feedbackClass = 'handle';
          if (capped.truncated) {
            incomplete = true;
              this.#ledgerWrite('plugin:tf-agent/cache', {
                cause: 'tool-result-capped', cmdId: rec.cmd.id, tool: rec.cmd.name,
                omittedChars: capped.omitted, cap: this.#cfg.toolResultChars,
              });
            }
          }
        }
        // v0.6.3（R57-B）：单次观察硬上限——对确定性投影后的文本同样生效。投影把 32k 压到
        // 6k 仍然太大：观察堆一过 ~10KB，后续每步都要重读并重推导（55085 单步 8–22k 思考）。
        // 超限走头尾裁剪；原文完整保留在句柄（tf-peek）与落盘文件（tf-read/tf-grep）里。
        const obsCap = this.#cfg.observationMaxChars;
      if (obsCap > 0 && body.length > obsCap) {
          const hardCapped = capFeedbackText(body, obsCap);
          if (hardCapped.truncated) {
          incomplete = true;
          body = hardCapped.text;
            this.#ledgerWrite('plugin:tf-agent/cache', {
              cause: 'observation-capped', cmdId: rec.cmd.id, tool: rec.cmd.name,
              omittedChars: hardCapped.omitted, cap: obsCap,
            });
          }
        }
        // v0.6.3（成本轮）：grep 的否定结果补足"对什么、在哪、扫了多少"——旧回执只有
        // "No matches found"，模型无法确认这是哪个 pattern 的结果，同一 Samuelson 重发
        // 10 次（lb2）。只在否定结果上加一行，不改变命中结果。
        if (rec.cmd.name === 'tf-grep' && /^no matches\b/i.test(body.trim())) {
          const pat = rec.cmd.attrs['pattern'] ?? '';
          const p = rec.cmd.attrs['path'] ?? '';
          body = `未命中：pattern="${pat}"${p !== '' ? ` path="${p}"` : ''}（整份目标已扫描；默认区分大小写，忽略大小写用 (?i)）\n${body}`;
        } else if (rec.cmd.name === 'tf-grep' || rec.cmd.name === 'tf-glob') {
          // v0.6.3（成本轮）：命中结果同样回显 pattern/path，模型不必凭记忆把结果对上调用
          //（lb2 的十次盲 grep 主因；key 已绑定 pattern，这里再给出人类可读的一行）。
          const pat = rec.cmd.attrs['pattern'] ?? rec.cmd.attrs['query'] ?? '';
          const p = rec.cmd.attrs['path'] ?? rec.cmd.attrs['include'] ?? '';
          body = `pattern="${pat}"${p !== '' ? ` path="${p}"` : ''}\n${body}`;
        }
        // v0.6.3（R45 成本轮）：非读取类结果的内容级去重——判据放在 grep/glob 头之后（同一段
        // 输出配不同 pattern 时，pattern 头本身是新信息，不该被去重压掉）。重复的成段输出
        // （lb2 的十次同 pattern 检索、55085 的重复表段）与重复读取同样只买来注意力开销。
      if (!incomplete && rec.cmd.name !== 'tf-read' && rec.cmd.name !== 'tf-peek' && rec.cmd.name !== 'tf-history') {
          const repeat = this.#repeatObservationNotice(body, obs.handle);
          if (repeat !== null) {
            body = repeat;
            feedbackClass = 'dedup';
          } else {
            this.#markObservationDelivered(body, obs.handle);
          }
        }
        const observationContent = this.#functionStep?.observation(rec.cmd.id, obs.handle, body)
          ?? `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${body}`
            + (feedbackClass === 'dedup' ? '' : `\n（细节用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 取回）`);
        // 0.5.4（P2）：标准观测块 = 唯一可合批形态（块头/正文/尾指引可无损重组）。
        // v0.4.3（P0-7①）：按整块实发字节计入其分类（关闭合批时逐条计，开启时按合并块计一次）。
        entries.push({
          cmdId: rec.cmd.id,
          content: observationContent,
          kind: feedbackClass,
          ...(rec.batchId === undefined
            ? {}
            : { merge: { batchId: rec.batchId, family: classifyTool(observationToolName(rec.cmd)), handle: obs.handle ?? '', key: observationKey(rec.cmd), body } }),
        });
        highInjected = true;
      }
      // S3-5（R2）：反馈字节计数随确认发送延迟（块字节本身不受影响）。
      const noteFeedback = (kind: 'full' | 'dedup' | 'handle', content: string): void => {
        stage(() => this.#noteFeedback(kind, content));
      };
      const remaining=entries.filter(entry=>{
        if (!entry.cmdId || !this.#functionStep?.take(entry.cmdId,entry.content)) return true;
        noteFeedback(entry.kind,entry.content);
        return false;
      });
      this.#emitObservationEntries(blocks, remaining, noteFeedback);
    }

    // 按需取回的结果。
    // 0.6.0 正式版：tf-changes/tf-diff/tf-revert 的结果走同一 need_result 通道
    //（插件侧命令，不经宿主工具观测；结果必须模型可见，否则回执目录/差分/回滚回执全是死信息）。
    {
      // S3-5（R2）：装配期 dedup 本地视图（正式落册延迟到确认发送）。
      const dedupLocal = new Map<string, string>();
      for (const rec of this.#commands.values()) {
        if (rec.status !== 'ok') continue;
        // 0.5.4-P8 批次二（H2-⑥）：expect_sha 匹配回执 / tf-verify 结果——一行块，零正文
        // （反馈按 handle 类计：账本口径 [tf-stream:receipt] / verify 行都是指针形态）。
        if ((rec.cmd.name === 'tf-read' || rec.cmd.name === 'tf-peek') && (rec.output ?? '').startsWith('[tf-stream:receipt] unchanged')) {
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          const content = rec.output ?? '';
          if (!this.#functionStep?.take(rec.cmd.id,content)) blocks.push({ role: 'user', content });
          stage(() => this.#noteFeedback('handle', content));
          continue;
        }
        if (rec.cmd.name === 'tf-verify') {
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          const content = rec.output ?? '';
          blocks.push({ role: 'user', content });
          stage(() => this.#noteFeedback('handle', content));
          continue;
        }
        // 0.5.4（P1）：delayed 成功不回执。本通道承载 tf-peek / tf-changes / tf-diff（blocking，
        // 结果决定下一步，必须可见）与 tf-revert（delayed：回滚成功 = 动作已生效；
        // 失败走结构化错误块，不在这里）。barrier-all 时本守卫不生效（= 0.5.3 语义）。
        if (this.#silentDelayedSuccess(rec)) continue;
        if (rec.cmd.name === 'tf-peek') {
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          // S3-5（R2）：状态消费延迟到确认发送。
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          const peekContent = `[tf-stream:peek handle=${rec.cmd.attrs['handle'] ?? ''} lines=${rec.cmd.attrs['from_line'] ?? 1}-${rec.cmd.attrs['to_line'] ?? 'end'}]\n${rec.output ?? ''}`;
          if (!this.#functionStep?.take(rec.cmd.id,peekContent)) blocks.push({
            role: 'user',
            content: peekContent,
          });
          // 0.5.1（2.2）：peek 是模型的显式取回请求——正常回灌记 full；
          // 命中已投递区间（[unchanged] 一行）记 dedup，字节口径可复算。
          stage(() => this.#noteFeedback(rec.output?.startsWith('[unchanged]') === true ? 'dedup' : 'full', peekContent));
        } else if (rec.cmd.name === 'tf-history') {
          // v0.6.6（P1-3）：历史检索结果是模型下一步的决策依据——与 tf-peek 同走
          // need_result 通道（只注入一次；命中行带 [L#] 与 handle）。
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          const historyContent = `[tf-stream:history id=${rec.cmd.id}]\n${rec.output ?? ''}`;
          blocks.push({ role: 'user', content: historyContent });
          stage(() => this.#noteFeedback('full', historyContent));
        } else if (rec.cmd.name === 'tf-changes' || rec.cmd.name === 'tf-diff' || rec.cmd.name === 'tf-revert') {
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          const changeContent = `[tf-stream:${rec.cmd.name.slice(3)} id=${rec.cmd.id}]\n${rec.output ?? ''}`;
          blocks.push({ role: 'user', content: changeContent });
          stage(() => this.#noteFeedback('full', changeContent));
        } else if (rec.cmd.name === 'tf-batch') {
          // 0.5.4（P6）：批量观测块整块注入（execute 阶段已合成投影正文）。
          // 超过 resultStore.thresholdChars → P5 落盘，注入只给 store 指针 + 预览。
          // 字节口径：投影正文是"模型声明形状"的部分回灌，按 handle 类计一次（不虚报 full）。
          if (this.#reportedPeeks.has(rec.cmd.id)) continue;
          stage(() => this.#reportedPeeks.add(rec.cmd.id));
          // S3-8：同内容重声明去重——聚合正文哈希与**已全文注入过的**批次一致 → 注入面
          // 改为紧凑引用块（handle + 指涉首注入批次），不重灌全文；命令照常执行（数据
          // 可能已变），哈希不同（内容真变了）照常全文。复用 0.5.3r3 dedup 记忆同款模式
          //（指纹 → 首注入 id 的索引表）。
          // S3-5（R2）：dedupIndex 落册延迟到确认发送；装配期用本地视图保持同一装配内
          // 同内容多批次的去重语义（第 2 批照样压成引用块，字节与旧行为一致）。
          const fp = this.#batchFingerprints.get(rec.cmd.id);
          const prevId = fp !== undefined ? (dedupLocal.get(fp) ?? this.#batchDedupIndex.get(fp)) : undefined;
          if (fp !== undefined && prevId !== undefined && prevId !== rec.cmd.id) {
            const refContent = `[tf-stream:observation batch=${rec.cmd.id} dedup=${prevId}]`
              + ` 与批次 ${prevId} 的聚合结果相同（sha256 一致，不重灌全文）；`
              + `原文行段用 tf-peek handle="${rec.handle ?? ''}" 取回`;
            blocks.push({ role: 'user', content: refContent });
            stage(() => this.#noteFeedback('handle', refContent));
            continue;
          }
          if (fp !== undefined) {
            dedupLocal.set(fp, rec.cmd.id);
            stage(() => this.#batchDedupIndex.set(fp, rec.cmd.id));
          }
          const stored = rec.observation !== undefined ? this.#storeResultIfLarge(rec, rec.observation) : null;
          // 0.6.1 审计 P2：无 projectDir / resultStore=false / 落盘失败时，聚合块此前整块
          // 直入请求，绕过 toolResultChars。与第 2 段同口径兜底截断。
          const batchContent = stored ?? capFeedbackText(rec.output ?? '', this.#cfg.toolResultChars).text;
          blocks.push({ role: 'user', content: batchContent });
          stage(() => this.#noteFeedback('handle', batchContent));
        }
      }
    }

    // Checklist updates are informational and only sent when another step is needed.
    if (this.#cfg.enablePlan && this.#plan !== null) {
      const plan = this.#plan;
      const announced = this.#planAnnounced;
      const planBlock = renderPlanDiff(plan.revision, plan.items, announced);
      if (planBlock !== null) blocks.push({ role: 'user', content: planBlock });
      stage(() => { this.#planAnnounced = plan.items; });
    }

    // Expose an optional checklist count to the host only.
    const digest = this.stateDigestLine();
    if (digest && digest !== this.#lastDigestInjected) {
      stage(() => { this.#lastDigestInjected = digest; this.#pushRuntimeContext(digest); });
    }

    // 仅在下一请求实际发送时消费工具诊断。
    if (this.#pendingNotes.length > 0) {
      const consumedNotes = this.#pendingNotes.length;
      for (const note of this.#pendingNotes) blocks.push({ role: 'user', content: note });
      stage(() => { this.#pendingNotes.splice(0, consumedNotes); });
    }

    // 5. 原生 tool_call 结果（阻塞通道回灌，任意档都注入——它们是模型的即时需求）
    if (this.#pendingNativeBlocks.length > 0) {
      // S3-5（R2）：消费延迟到确认发送——收束装配白烧原生结果是 R2 点名的核心形态
      //（块被丢弃但队列已清空，跨回合续跑时原生结果永不注入）。
      const consumedNative = this.#pendingNativeBlocks.length;
      blocks.push(...this.#pendingNativeBlocks);
      stage(() => { this.#pendingNativeBlocks.splice(0, consumedNative); });
    }

    // 6. 0.5.4（P7a）：投机预取指针块 —— S2-6/S3-9：窗口消费已移出 #buildInjections，
    // 改在**实际发请求**的装配路径执行（#consumePrefetchWindow，#turnLoop 重入段调用）。
    // 理由：#buildInjections 的装配结果会被不发请求的收束分支（final/awaiting/blocked）
    // 与非 normal 档白烧——hits 被清、缓存条目被标 seenAssembly，指针块却从未进请求。
    // （H2-⑦ 工具索引行同纪律：在 #turnLoop 发送路径注入，不构成额外重入事由。）

    return {
      blocks,
      highInjected,
      commit: () => {
        for (const fn of staged) fn();
      },
      stage,
    };
  }

  /** 在实际发送下一请求前消费预取窗口。 */
  #consumePrefetchWindow(): Array<{ role: 'user'; content: string }> {
    if (!this.#cfg.speculativePrefetch.enabled) return [];
    const blocks: Array<{ role: 'user'; content: string }> = [];
    const hits = this.#prefetchHits;
    this.#prefetchHits = [];
    if (hits.length > 0) {
      const pointer = renderPrefetchPointer(hits);
      blocks.push({ role: 'user', content: pointer });
      this.#noteFeedback('handle', pointer);
      this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'pointer', hits, chars: pointer.length });
    }
    for (const [key, entry] of this.#prefetchCache) {
      if (!entry.seenAssembly) {
        entry.seenAssembly = true;
        continue;
      }
      this.#prefetchCache.delete(key);
      this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'drop', path: key, reason: 'gating-miss（模型未声明读取，零干扰丢弃）' });
    }
    return blocks;
  }

  /**
   * S2-6：回合收尾（final/awaiting/blocked/error——所有 break 收束分支的汇合点）：
   * 仍留存的预取缓存**条目**写台账 `event=dropped reason=ended` 后清空——条目不再跨
   * 回合滞留（一次消费窗口以回合为最长期限）。deferred 的 **hits** 不在此清空（S2-6：
   * 留到下一次 normal 发送装配注入指针块——同一任务内档位单调不回落，下一 normal
   * 装配在收束后的后续发送点出现）；它们在指针注入时消费。
   */
  #dropPrefetchAtTurnEnd(): void {
    if (!this.#cfg.speculativePrefetch.enabled) return;
    for (const [key] of this.#prefetchCache) {
      this.#ledgerWrite('plugin:tf-agent/prefetch', { event: 'dropped', reason: 'ended', path: key });
    }
    this.#prefetchCache.clear();
  }

  #storeResultIfLarge(rec: CommandRecord, obs: ObservationResult): string | null {
    if (this.#cfg.contextRaw || !obs.handle) return null;
    const native = this.#functionStep?.owns(rec.cmd.id) ?? false;
    const text = this.#storedResults.store(rec.cmd, obs.handle, this.#obs, this.#cfg.resultStore, this.#workspaceRoot, native);
    if (native && text) this.#functionStep?.stored(obs.handle);
    return text;
  }

  /**
   * 0.5.4（P2）：把观测中间形态发成块。
   *
   * - `mergeBatchFeedback=false`（默认）：逐条 push + 逐条 `#noteFeedback`——与 P1 **逐字节一致**
   *   （块的顺序、块头、尾指引全部原样）。
   * - `true`：同批（batchId 相同）+ 同 family + 都成功 + 都要注入的**标准观测块**（≥2 条）
   *   合成一块，块内含逐条 `handle=`/`key=` 与正文，末尾一条统一 tf-peek 指引；
   *   合并块整体字符按**一次** `#noteFeedback` 计入（块的分类：成员同类取该类，混合记 handle）。
   *   非标准形态（回执 / [unchanged] / 部分重叠 / peek / changes）保持逐条，位置不变。
   *
   * 为什么按 batchId 而不按"本条流"：批次 = 实测同批（同一在途窗口），跨流步骤的同族命令
   * 本来就不该被拼成一块（那是两个请求两次反馈，模型已经看过了）。
   *
   * 读注入预算（readFeedbackBudgetPerRequest）**不受合并影响**：成员正文在收集阶段就按原预算
   * 逐个累减（合并只省掉块头/尾的包装字符），所以预算口径 = "合并块正文一次计入"，既不少扣
   * （不会超发）也不虚增（合并块实发字符 ≤ 已扣字符）。
   */
  #emitObservationEntries(
    blocks: Array<{ role: 'user'; content: string }>,
    entries: readonly ObservationEntry[],
    noteFeedback: (kind: 'full' | 'dedup' | 'handle', content: string) => void,
  ): void {
    if (!this.#cfg.mergeBatchFeedback) {
      for (const entry of entries) {
        blocks.push({ role: 'user', content: entry.content });
        noteFeedback(entry.kind, entry.content);
      }
      return;
    }
    const consumed = new Set<number>();
    for (let i = 0; i < entries.length; i += 1) {
      if (consumed.has(i)) continue;
      const entry = entries[i]!;
      const group: number[] = [i];
      const merge = entry.merge;
      if (merge !== undefined) {
        for (let j = i + 1; j < entries.length; j += 1) {
          if (consumed.has(j)) continue;
          const other = entries[j]!.merge;
          if (other === undefined) continue;
          if (other.batchId !== merge.batchId || other.family !== merge.family) continue;
          group.push(j);
        }
      }
      if (group.length <= 1) {
        blocks.push({ role: 'user', content: entry.content });
        noteFeedback(entry.kind, entry.content);
        continue;
      }
      for (const idx of group) consumed.add(idx);
      const members = group.map((idx) => entries[idx]!.merge!);
      const first = members[0]!;
      const parts = members.map((m) => `--- handle=${m.handle} key=${m.key} ---\n${m.body}`);
      const merged = `[tf-stream:observation batch=${first.batchId} family=${first.family} count=${members.length}]\n`
        + `${parts.join('\n')}\n`
        + '（细节用 tf-peek handle="<上列任一句柄>" from_line=.. to_line=.. 取回）';
      blocks.push({ role: 'user', content: merged });
      // 分类口径：成员同类取该类；混合（部分是全文、部分被截断/预算降级）记 handle
      // ——合并块里只要有一条是"指针形态"，整块就不能吹成全量回灌（字节口径可复算）。
      const kinds = new Set(group.map((idx) => entries[idx]!.kind));
      noteFeedback(kinds.size === 1 ? entry.kind : 'handle', merged);
    }
  }

  /**
   * 0.5.0（§5.6(1)）：给定命令 id，若其效果已落账、验证通过、且不在最近
   * effectElisionKeepRecent 个效果内 → 返回 [applied pN] 一行（效果压缩的折叠形态）；
   * 否则 null（原始输出照常回灌）。
   */
  #elidableEffectLineFor(cmdId: string): string | null {
    if (this.#cfg.effectElision === false) return null;
    const index = this.#effects.findIndex((e) => e.cmdId === cmdId);
    if (index < 0) return null;
    return this.#effectLineIfElidable(this.#effects[index]!, index);
  }

  /**
   * 0.5.0（§5.6(1)）：块内容级的效果折叠判定（压缩路径）——块内容含某已折叠效果的
   * 句柄（观测块 / 回灌块 / digest 行）→ 该块折叠为 [applied pN] 一行。
   */
  #elidableEffectLineForBlock(content: string): string | null {
    if (this.#cfg.effectElision === false) return null;
    for (const [index, effect] of this.#effects.entries()) {
      if (effect.handle === undefined) continue;
      if (!content.includes(effect.handle)) continue;
      const line = this.#effectLineIfElidable(effect, index);
      if (line !== null) return line;
    }
    return null;
  }

  #effectLineIfElidable(effect: EffectEntry, index: number): string | null {
    // 0.5.2：折叠门槛由用户定义——未设（0）= 不折叠（保留全部效果行）。
    if (this.#cfg.effectElisionKeepRecent <= 0) return null;
    const recencyFromNewest = this.#effects.length - 1 - index;
    if (!shouldElideEffect(effect.verify, recencyFromNewest, this.#cfg.effectElisionKeepRecent)) return null;
    return renderEffectLine({
      effectId: effect.effectId,
      action: effect.action,
      target: effect.target,
      ...(effect.version !== undefined ? { version: effect.version } : {}),
      verify: effect.verify,
      ...(effect.handle !== undefined ? { handle: effect.handle } : {}),
    });
  }

  // ------------------------------------------------------------------ 账本

  /**
   * 0.5.0 S5 快照贡献（§2.4 接缝 5 / §5.6(2)）：systemPrompt.context 由宿主 loop 渲染成
   * runtime-context 快照消息并 supersede 旧快照——语义自带版本替换，不造成前缀无限增长。
   * 端口缺席（离线/宿主未接）时静默跳过（标准通道的摘要已走回灌通道）；同文本不重发。
   */
  #pushRuntimeContext(text: string): void {
    if (this.#runtimeContextPort === undefined) return;
    if (this.#lastDigestSent === text) return;
    this.#lastDigestSent = text;
    try {
      this.#runtimeContextPort(text);
      this.#ledgerWrite('plugin:tf-agent/cache', { kind: 's5-context', chars: text.length });
    } catch (error) {
      this.#warn('S5 runtime context 贡献失败（fail-open：标准通道回灌不受影响）', error);
    }
  }

  #record(record: DriverRecord): void {
    // P8-r3（S3-5）：**单出口脱敏**——记录面（snapshot/控制栏/eval dump）此前只有部分
    // 路径记得脱敏，`branch-prewrite-error` / `native-tool-batch-error` / `driver-error`
    // 等裸串直接落进记录。这里对全部字符串字段统一过 redactSecrets（幂等：已 [REDACTED]
    // 的值不再二次命中），新增记录点自动继承。
    this.#records.push(redactRecord(record));
    // 0.6.0 审查 P2：request 记录进缓存聚合累计（跨 records 滚动窗口不丢失）。
    if (record.kind === 'request') {
      this.#cacheRequests += 1;
      // usage 在流末回填；这里只有已带值时才累计，回填路径再补一次（不重复）。
      if (typeof record.providerInputTokens === 'number') this.#cacheProviderInputSum += record.providerInputTokens;
      this.#cacheResetCount = Math.max(this.#cacheResetCount, record.resetSeq ?? 0);
    }
    // P8-r3（S3-4）：records 滚动上限（超限丢最旧；台账仍是全量事实面）。
    if (this.#records.length > RECORDS_MAX) {
      this.#records.splice(0, this.#records.length - RECORDS_MAX);
      if (!this.#recordsTrimNoted) {
        this.#recordsTrimNoted = true;
        this.#ledgerWrite('plugin:tf-agent/cache', { cause: 'records-trimmed', kept: RECORDS_MAX });
      }
    }
  }

  /** b 通道：子调用审计的私有 ledger 写入口（装配层在 driver 建好后挂接 dispatchWriter）。 */
  writeDispatchLedger(event: PtcDispatchEvent): void {
    this.#ledgerWrite('plugin:tf-agent/dispatch', { ...event, at: Date.now() });
  }

  #ledgerWrite(type: TfAgentRecordType, data: unknown): void {
    if (this.#ledger === undefined) return;
    try {
      // P8-r3（S3-5）：台账同一出口脱敏（模型可见值才要求脱敏，但台账会被人读/被导出——
      // 统一在出口做，幂等，允许重复脱敏）。
      this.#ledger.record(type, redactLedgerData(data));
    } catch (error) {
      // 账本落盘失败不毁任务：内存 records 已有全量事实，告警出口保证不静默（红线 5）
      this.#warn(`ledger 落盘失败（${type}），事实已保留在内存 records`, error);
    }
  }
}
