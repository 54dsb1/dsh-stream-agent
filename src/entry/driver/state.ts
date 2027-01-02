import type { StreamShell } from '../turn/stream-shell.ts';
import type { AssemblyPlan } from '../../kernel/assembly.ts';
import type { SemanticCheckpoint } from '../../kernel/compaction-governance.ts';
import { createCompactionFeedback, type CompactionFeedbackState } from '../../kernel/governor.ts';
import { NativeResultPages } from '../native-result-pages.ts';
import { StepEvidence } from '../../kernel/experiments.ts';
import type { RenderMessage, RequestBaseline } from '../../kernel/render.ts';
import { CommandQueue } from '../command-queue.ts';
import { GovernanceState } from '../compaction-runtime.ts';
import type { CommandRecord, EffectEntry } from './types.ts';
import type { StreamProbes } from '../turn/stream-probes.ts';
import { NativeFeedback } from '../native-feedback.ts';
import type { ChecklistItem } from '../tool-results.ts';

// Mutable data with explicit task, turn, step, command or conversation lifetimes.

export class TaskState {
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
  readonly nativePages = new NativeResultPages();
  deliveredContentSeen = new Map<string, { handle: string; request: number; chars: number; lines: number }>();
  /** 本任务请求数（控制栏"本任务 N"；pushUserTask 清零）。 */
  taskRequestCount = 0;
  /** 本任务换基次数（控制栏"换基"；pushUserTask 清零）。 */
  rebasesTask = 0;
  /** 任务起点取回度量快照（重复取回 0/0 的任务级口径）。 */
  peekMetricsBase = { hits: 0, total: 0 };
  /** 本任务起点计量快照（D1 修复：budgetLevel 用任务级差值，不再用会话累计）。 */
  usageBase = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  injectedCharsBase = 0;
  /** 任务级预算指令（[tf-budget: 8steps/20k] 解析结果；只覆盖本任务的 N/C 两旋钮）。 */
  taskBudget: { maxSteps?: number; maxInputTokens?: number } | null = null;
  /** 任务级观测告警已发（同任务只告警一次）。 */
  budgetWarned = false;
  /** 效果账（§5.6(1)：效果压缩的数据源；按时间序，最新在尾）。 */
  readonly effects: EffectEntry[] = [];
  /** 效果序号（p1、p2…）。 */
  readonly #effectIndex = new Map<string, number>();

  recordEffect(effect: Omit<EffectEntry, 'effectId'>): string {
    const index = this.effects.length;
    const effectId = 'p' + (index + 1);
    if (!this.#effectIndex.has(effect.cmdId)) this.#effectIndex.set(effect.cmdId, index);
    this.effects.push({ effectId, ...effect });
    return effectId;
  }

  effectIndex(id: string): number | undefined {
    return this.#effectIndex.get(id);
  }

  effectId(id: string): string | undefined {
    const index = this.#effectIndex.get(id);
    return index === undefined ? undefined : this.effects[index]?.effectId;
  }
  /** 本任务内 tf-write 已成功写过的路径（规范化分隔符；修复限制 1 的自写回验判定） */
  readonly writtenPaths = new Set<string>();
  /** 0.6.2（第四轮）：本任务写过的路径 → 写命令的观测句柄。
   *  写类成功时观测正文登记为**落盘后的文件内容**（而不是宿主回包 "Wrote N bytes"），
   *  文件内容变化时用它识别本次写入的新句柄。 */
  readonly writeHandleByPath = new Map<string, string>();
  /** v0.6.3：写命令 id → 落盘事实短摘要（字节数/末字节）。digest 明细与空正文步 ACK 用它
   *  给模型一次可见的"写成功"证据，避免模型为确认字节/尾换行反复读回或重写。 */
  readonly writeDiskById = new Map<string, string>();
  plan: { revision: number; items: Map<string, ChecklistItem> } | null = null;
  planAnnounced: Map<string, ChecklistItem> | null = null;
  /**
   * v0.6.3（R46 成本轮）：整文件重写 churn——已就"同一路径反复整写 + 运行失败"提示过的路径
   * （任务级一次性）。修与不改都由模型决定，插件只把"你已整写 N 次、失败 M 次"这个事实
   * 摆到台面上，并给出更省的写法（tf-edit 只发 OLD/NEW）。
   */
  churnNotified = new Set<string>();
  /** 0.6.2（第二轮 R2-5）：同一回合内 stray-close-tag 的计数（超过阈值后停止记 fault）。 */
  strayCloseCounts = new Map<string, number>();
  /** 0.6.2（第二轮，Change 1）：任务级命令 id（失败证据与文件版本的事实来源）。 */
  readonly taskCommandIds = new Set<string>();
  taskPromptText: string | null = null;
  activeSteerBlocks = new Set<string>();
  /** S3-8：tf-batch 聚合正文指纹（cmdId → sha256）；注入面据此把"同内容重声明"压成引用块。 */
  batchFingerprints = new Map<string, string>();
  /** S3-8：聚合正文哈希 → 首次全文注入的批次 id（dedup 引用块的指涉目标）。 */
  batchDedupIndex = new Map<string, string>();
  // ---- 0.5.4-P8 批次二 ----
  /** H2-⑨：会话级 L2 笔记清单（内存检索面；台账 plugin:tf-agent/note 是全量事实账）。
   *  每条 = { turn, step, text }（正文尾部的 [note: ...] 行，不进命令流）。
   *  S3-5（P8-r1）：任务边界清空（任务级检索面；跨任务残留会把旧任务的笔记重放进新任务）。 */
  noteLog: Array<{ turn: number; step: number; text: string }> = [];
  /** 条件分支解析失败或不符合结构限制时记录原因，下一请求可见。
   *  S3-6（P8-r1）：任务边界清空（拒绝是任务级事实；跨任务注入旧拒绝 = 假陈述）。 */
  branchRefusals: Array<{ cmdId: string; reason: string }> = [];
  /** H2-⑦：模型已声明使用（tf-call）的宿主工具名——下一请求装配这些工具的完整 schema。 */
  toolIndexRevealed = new Set<string>();
  strayCloseGuided = false;
  /** 0.7.0：`bad-attribute-syntax` 的一次性纠错是否已注入。 */
  attrSyntaxGuided = false;
  pendingNativeBlocks: Array<{ role: 'user'; content: string }> = [];

  /** 下一请求带入的工具诊断。 */
  pendingNotes: string[] = [];

  begin(text: string, counters: DriverCounters, peek: { redundantHits: number; peekRequests: number }): void {
    this.taskPromptText = text;
    this.taskCommandIds.clear();
    this.usageBase = { ...counters.usage };
    this.injectedCharsBase = counters.injectedChars;
    this.peekMetricsBase = { hits: peek.redundantHits, total: peek.peekRequests };
    this.taskRequestCount = 0;
    this.rebasesTask = 0;
    this.budgetWarned = false;
    this.effects.length = 0;
    this.#effectIndex.clear();
    this.writtenPaths.clear();
    this.writeHandleByPath.clear();
    this.writeDiskById.clear();
    this.churnNotified.clear();
    this.batchFingerprints.clear();
    this.batchDedupIndex.clear();
    this.deliveredContentSeen.clear();
    this.nativePages.clear();
    this.toolIndexRevealed.clear();
    this.activeSteerBlocks.clear();
    this.strayCloseCounts.clear();
    this.strayCloseGuided = false;
    this.attrSyntaxGuided = false;
    this.noteLog = [];
    this.branchRefusals = [];
    this.pendingNativeBlocks = [];
    this.pendingNotes = [];
    this.plan = null;
    this.planAnnounced = null;
  }
}

export class TurnState {
  /** 本回合换基次数（maxRebasesPerTurn 限流）。 */
  rebasesTurn = 0;
  /** 最近一次失败的 shell 命令签名与连续相同失败催改次数（每回合上限 2）。 */
  lastFailedCommandSig: string | null = null;
  repeatFailureNudges = 0;
  /** 本回合错误调用格式的纠正次数。 */
  invokeEchoNudges = 0;
  /** 0.6.5：正文复述"写回执"但本步没有成功写入的纠错次数（每回合上限 1）。 */
  fakeWriteNudges = 0;
  /** 0.6.2（第七轮）：模型复述系统回执的纠正次数（每回合上限 MAX_PROTOCOL_ECHO_NUDGES）。 */
  protocolEchoNudges = 0;
  /** 自由模式：整段正文只是括号动作旁白时的续行提示次数（每回合最多一次）。 */
  intentOnlyNudges = 0;
  /** 连续只思考次数，有行动或正文时复位。 */
  reasoningOnlyNudges = 0;
  /** 连续零产出重入数（本步没有新增生产性 ok 命令 → +1；有产出 → 清零）。 */
  stallReentries = 0;
  /** 产出水位基准（#productiveOkCount 的历史最高值）。 */
  progressOkMark = 0;
  /** 重复命令的原结果回灌队列（幂等重发不重执行，但把内容回灌给丢失上下文的模型） */
  pendingReplays: Array<{ cmdId: string; name: string; handle: string }> = [];
  /** 本回合前缀失败后已自动续跑的次数。 */
  prefixAutoContinues = 0;
  /** 中止说明在同一回合只写一次。 */
  fallbackFinalDelivered = false;
  /** 本回合命令集合，用于计算进展。 */
  readonly turnCommandIds = new Set<string>();
  /** 本步被截断的事实（parser truncated 事件 / finish=max-tokens）；非空即强制续写一次。 */
  truncation: { reason: string; raw: string } | null = null;
  /** 本回合是否已为 shell 沙箱失败申请过重试。 */
  shellSandboxEscalated = false;
  /** reasoning-delta 的协议探测尾巴（`<tf-` 可能被拆在两个 chunk 里）。 */
  reasoningProbeTail = '';
  reasoningHit = false;
  truncationRetries = 0;
  /** 0.5.1（1.1）：本回合成功发出的阻塞式提问（tf-ask）。非空即"等待用户回答"——
   *  回合以 awaiting 收束，0 nudge / 0 额外请求（不把提问当成未完成的收尾）。 */
  askPending: { cmdId: string; question: string } | null = null;

  // ------------------------------------------------------------------ 回合主循环
  begin(): void {
    this.rebasesTurn = 0;
    this.shellSandboxEscalated = false;
    this.reasoningOnlyNudges = 0;
    this.lastFailedCommandSig = null;
    this.repeatFailureNudges = 0;
    this.invokeEchoNudges = 0;
    this.fakeWriteNudges = 0;
    this.protocolEchoNudges = 0;
    this.intentOnlyNudges = 0;
    this.pendingReplays = [];
    this.truncationRetries = 0;
    this.truncation = null;
    this.reasoningHit = false;
    this.reasoningProbeTail = '';
    this.askPending = null;
    this.prefixAutoContinues = 0;
    this.fallbackFinalDelivered = false;
    this.turnCommandIds.clear();
    this.stallReentries = 0;
    this.progressOkMark = 0;
  }
}

export class StepState {
  begin(): void {
    this.streamSeqCounter = 0;
    this.lastCommand = undefined;
    this.stepFinal = undefined;
    this.invalidInvoke = false;
    this.streamParsedNames.clear();
    this.stepCommandIds = [];
    this.stepWrites = [];
    this.evidence = new StepEvidence();
    this.stepNatives = [];
    this.functionStep = undefined;
    this.probes = undefined;
    this.shell = undefined;
    this.stepRejected.clear();
  }

  lastCommand?: CommandRecord;
  functionStep?: NativeFeedback;
  probes?: StreamProbes;
  shell?: StreamShell;
  get streamResults() { return this.shell ?? this.probes; }
  /** 当前流内命令序号（隐式写序：后续命令等待先闭合的同流 tf-write —— 上游 ThinkFlow 语义） */
  streamSeqCounter = 0;
  /** Only the current response can explicitly end a step. */
  stepFinal: string | undefined;
  /** 0.6.1（110 题归因 P1）：本流已成功解析的命令名——用于识别"自闭合命令后又补了一个
   *  冗余闭合标签"的 stray-close（重复闭合不丢信息，不值得烧一次纠错重入）。 */
  streamParsedNames = new Set<string>();
  /** DSML/invoke 格式漂移，由回合循环统一纠正。 */
  invalidInvoke = false;
  /** 本步命令 id 与原生调用（摘要用；流开始时重置） */
  stepCommandIds: string[] = [];
  stepWrites: CommandRecord[] = [];
  evidence = new StepEvidence();
  stepNatives: Array<{ id: string; name: string; arguments?: string }> = [];
  /** 本步因同 id 不同内容/执行中而被拒绝的命令；不覆盖 #commands 里的原记录，
   *  仅用于错误可见面与 digest 如实渲染。 */
  stepRejected = new Map<string, { name: string; target: string; detail: string }>();
}

export class DriverCounters {
  /** 本会话换基次数（maxRebasesPerSession 限流 + 控制栏展示）。 */
  rebasesSession = 0;
  /** 摘要段数（压缩产生的摘要块数；控制栏 stats 用）。 */
  summaryBlocks = 0;
  requestCount = 0; // O3 directoryDelta 游标（obs seq 空间）
  /** v0.4.2：口径对齐宿主 dsh-llm Usage（types.d.ts:160-179）——inputTokens 只是**未命中缓存的
   *  输入**；cacheRead/cacheWrite 单列（计费输入 = 三者之和）。缺省 0 = 适配器未上报缓存字段
   *  （离线 mock / 旧宿主），此时行为与旧版完全一致。 */
  usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  get billedInput(): number {
    return this.usage.inputTokens + this.usage.cacheReadTokens + this.usage.cacheWriteTokens;
  }

  get cacheHitRatio(): number | null {
    if (this.usage.cacheReadTokens <= 0 || !this.billedInput) return null;
    return Math.round((this.usage.cacheReadTokens / this.billedInput) * 100) / 100;
  }
  /** 最近一次请求的 provider prompt token（input+cacheRead+cacheWrite；未上报 = null）。 */
  lastPromptTokens: number | null = null;
  /** 最近一次请求发送前的本地估算（上下文占比兜底/控制页展示；未发送 = null）。 */
  lastWireEstimate: number | null = null;
  /** 性能页口径：按 provider 回报输出 token / 解码墙钟（首 token 后到流末）累计。 */
  speedDecodeTokens = 0;
  speedDecodeMs = 0;
  lastTps: number | null = null;
  lastTtftMs: number | null = null;
  injectedChars = 0;
  stableHashes: string[] = [];
}

export class ConversationState {
  // Retain learned watermarks and history, but never let an earlier overflow
  // or a pending post-compaction measurement consume this task's first sample.
  beginTask(): void {
    this.compactionArmed = true;
    this.compactionNoProgressStreak = 0;
    this.compactionNoProgressLogged = false;
    this.deferCompactionForReasoning = false;
    this.compactionDeferredLogged = false;
    this.compactionFeedback.overflowPending = false;
    this.compactionFeedback.awaitingPostCompaction = false;
    this.overflowRetryEstimate = null;
    this.semanticCheckpoint = null;
    this.semanticAttemptAtCompaction = null;
  }

  deltaCursor = 0;
  /** F7：当前任务块在追加区的起始下标（pushUserTask 时刻的块数）——段丢弃只丢它之前的旧段。 */
  segmentKeepFrom = 0;
  /** P8-r3（结构件 A）：压缩边界**无条件**推进的次数（不受 resultLifecycle 开关影响；
   *  resultLifecycle 的 #compactionSeq 仍是它自己的龄期时钟）。L1 auto 的判据来源。 */
  compactionCount = 0;
  /** 0.6.0：模型反馈驱动水位的会话级状态（usage 实测占用率 / 溢出信号 / 学习到的
   *  高水位与压缩后低水位）。feedback 模式的唯一判定输入；fixed 模式不读。 */
  compactionFeedback: CompactionFeedbackState = createCompactionFeedback();
  overflowRetryEstimate: number | null = null;
  /** 0.6.0：上一次压缩判定的反馈依据（overflow / feedback / estimate；fixed = null）。 */
  lastCompactionBasis: 'overflow' | 'feedback' | 'estimate' | null = null;
  /** 0.5.4 调整批次：迟滞武装位——false = 上次压缩未把估算压回低水位，同一迟滞带内不再
   *  二次压缩（防每请求 rebase、缓存反复重置）；估算回落到 ≤lowWater 时重新武装。 */
  compactionArmed = true;
  /** 0.5.4 调整批次：连续"压缩无进展"（压缩后估算未下降）计数——**连续 ≥ 2 次**才停止本任务
   *  后续压缩尝试（任务边界重置）。容错一次边际性 rebase（摘要+换基开销 ≈ 被丢块体积的临界
   *  情形：ratio≈1.02 属噪声级），同时拦住"每次 rebase 都买不到任何缩小"的真病态（防每请求
   *  rebase、缓存反复重置）。 */
  compactionNoProgressStreak = 0;
  /** 0.5.4 调整批次：`compaction-no-progress`（droppable=0）台账本任务只落一次——
   *  否则每请求刷一条同样的台账（事实不变，只是噪声）。 */
  compactionNoProgressLogged = false;
  /** v0.7.5：上一请求以「纯思考 / 截断续写」结束——先让模型完成这一轮思考再压缩，
   *  避免把进行中的思考链/续写上下文压掉（硬溢出/到达窗口上限时仍放行）。 */
  deferCompactionForReasoning = false;
  compactionDeferredLogged = false;
  /** v0.6.6：治理运行时指标（水位样本 / 重读跟踪 / 压缩账本 / 预热缓存）。 */
  readonly governance = new GovernanceState();
  /** P2-1：最近一次通过 schema + 台账校验的语义检查点（仅显式开启时非空）。 */
  semanticCheckpoint: SemanticCheckpoint | null = null;
  semanticAttemptAtCompaction: number | null = null;
  /** P2-3：最近一次压缩归档的检查点相对路径（续压/恢复入口）。 */
  lastArchiveCheckpoint: string | null = null;
  /** P0-3：被 tf-peek 取回过的句柄（大观测退役的"被引用过"判据）。 */
  peekedHandles = new Set<string>();
  /**
   * v0.3.2 连续性问题（真机 session-e4b9a89c）：请求之间模型看不到自己上一步的正文、
   * 命令与命令结果——0.3.x 只把观测注入"易变尾"一次（#reportedObservations 永不重放），
   * 易变尾每请求重建、从不进追加区。于是第 2 个请求之后模型看到的只有 system + 任务 +
   * 句柄目录行，模型侧原话"history is truncated / I don't have their content in context"，
   * 随后重复读同一文件、用占位 final 收场。修复：每步的正文 + 命令摘要落进追加区
   *（assistant/message 语义），已发出的易变尾在下一请求装配后转正为历史（只追加，前缀单调）。
   */
  lastStepDigest: {
    turn: number;
    step: number;
    prose: string;
    cmdIds: readonly string[];
    natives: ReadonlyArray<{ id: string; name: string; arguments?: string }>;
  } | null = null;
  /** 已随请求发出、尚未转正进追加区的易变尾（含 step 归属，跨回合不转正）。 */
  deliveredTail: { turn: number; step: number; blocks: RenderMessage[] } | null = null;
  // ---- v0.4.3 P0-6：wire 边界承诺前缀断言（升级清单 §2.7 两个盲区的修复）----
  /** 上一请求收尾后的稳定段基线（承诺前缀快照 + stableLen 分类锚点）。
   *  render() 内置 preflight 只守装配时的 stable；本基线把守卫延伸到"上一请求收尾后的
   *  stable"——转正块逐字节一致性与追加区不被改写由此断言兜底，且与易变尾块序完全
   *  解耦（v0.4.3.1：混合尾 error 前置不再误报 append-drift，核查 §2）。
   *  段边界（dropAppendHead）显式重置为 null（唯一合法的历史收缩通道）。 */
  lastRequest: RequestBaseline | null = null;
  /** 0.6.0（RA-1）：最近一次成功投影的 plan（状态面可读；不影响发送）。 */
  lastPlan: AssemblyPlan | null = null;
  // ---- v0.4.3 P0-7①：尺子（request 记录的 resetSeq/resetCause/feedbackBytes）----
  /** 重置纪元（显式缓存重置点的单调计数）；resetCause = 最近一次成因。 */
  resetSeq = 0;
  resetCause: string | undefined = undefined;
}

export class CommandState {
  readonly commands = new Map<string, CommandRecord>();
  readonly queue = new CommandQueue<CommandRecord>();
  // The replay ledger is session-wide. Only uncommitted results belong in the next request.
  readonly pendingFeedback = new Set<CommandRecord>();

  register(record: CommandRecord): void {
    const id = record.cmd.id;
    const previous = this.commands.get(id);
    if (previous) {
      this.pendingFeedback.delete(previous);
      this.reportedIssues.delete(id);
      this.commands.delete(id);
    }
    this.commands.set(id, record);
    this.pendingFeedback.add(record);
  }

  // Retain replay fingerprints and handles, release only this task's bodies.
  releaseTask(ids: Iterable<string>): void {
    for (const id of ids) {
      const record = this.commands.get(id);
      if (!record || record.status === 'pending' || record.status === 'dispatched') continue;
      if (record.cmd.body !== undefined) record.cmd = { ...record.cmd, body: undefined };
      record.failureRetries = undefined;
      if (record.originalFailure !== undefined) {
        record.detail = record.originalFailure;
        record.originalFailure = undefined;
      }
      record.duplicateRejectionSurfaced = undefined;
    }
  }

  commitFeedback(): void {
    for (const record of this.pendingFeedback) {
      if (record.status !== 'pending' && record.status !== 'dispatched') this.pendingFeedback.delete(record);
    }
  }
  /** unknown-handle 的 peek（同流乐观 peek）：流末 drain 后重试一次，仍无此句柄才失败 */
  deferredPeeks: CommandRecord[] = [];
  /**
   * 0.5.2（审计 C-6）：回执引用空间——receipt:N → 回执正文（`tf-peek handle="receipt:N"`）。
   * S3-E（R3）：会话级有界——超过 RECEIPT_TABLE_MAX 条淘汰最旧（Map 插入序）并落台账
   * `plugin:tf-agent/cache cause=receipt-table-trimmed`；被淘汰的 receipt:N 取回时给
   * 「不存在或已被淘汰」文案（与实际行为一致）。
   */
  receipts = new Map<number, string>();
  /** 已上报的结构化问题（同一失败只注入一次；S2-A：登记随确认发送延迟，collect 只收集） */
  reportedIssues = new Set<string>();
  /** 已注入骨架的观测 key（driver seq 空间，避免重复注入） */
  reportedObservations = new Set<number>();
}
