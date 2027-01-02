// Host-neutral stream, driver and tool contracts. No runtime imports from DSH.
import type { ChangeEntry } from '../kernel/change-store.ts';
import type { CompactAggressiveness } from '../kernel/compaction.ts';
import type { FunctionMessage } from '../kernel/function-tools.ts';
import type { LimitValues } from '../kernel/limits.ts';
import type { AgentMode, ChannelId, TierId } from '../kernel/modes.ts';
import type { ProtocolLevel, ProtocolSectionId } from '../kernel/protocol.ts';
import type { ToolFlowMode } from '../kernel/tool-flow.ts';
import type { CodeExecutor, CodeQuota, PtcRuntimeDescriptor } from './ptc-bridge.ts';
import type { AgentMessage } from './session/agent-inbox.ts';
import type { FinishReasonLike } from './stream-recovery.ts';
import type { ToolMapping } from './tool-mapping.ts';
import type { SurfacePolicy, SurfaceProfile, ToolsServiceLike } from './tool-surface.ts';

/** 镜像 types.d.ts:458-488 StreamChunk（本驱动消费的全部变体） */
export type StreamChunkLike =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: { type: string; text?: string; id?: string; name?: string; arguments?: string } }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } }
  | { type: 'finish'; reason: FinishReasonLike; replayState?: unknown };

/** 镜像 types.d.ts:538-580 GenerateOptions（驱动器发出的请求形状）+ wire 传输面。
 *  传输字段对齐 xuxiang-thinkflow provider.py 的请求装配语义（max_tokens / stream_options /
 *  thinking / tool_choice / retries）——由 limits 传输组（THINKFLOW_ALIGNED_LIMITS 默认，
 *  用户可随时覆盖）逐请求组装；宿主 llm 服务可识别即落到 HTTP body，不识别则忽略（透传面）。 */
export type StreamWireContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: unknown; offloaded?: true }
  | { type: 'file'; attachment: unknown };

export interface StreamRequestOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  messages: readonly (FunctionMessage | {
    role: string;
    content: readonly StreamWireContentBlock[];
    source?: { kind: 'model'; provider: string; model: string; replayState?: unknown };
  })[];
  /** v0.4.0 原生通道（P1）：nativeTools 开启时携带冻结工具面的 schema（GenerateOptions.tools 直通）。
   *  默认关闭（§15：默认文本）——可达性走 tf-call，不为 schema 付每请求 token。 */
  tools?: readonly { name: string; description: string; parameters: Record<string, unknown> }[];
  /** 原生工具声明在面内 → 'auto'（xuxiang: tools 且 enable_native_tools → tool_choice="auto"）。 */
  toolChoice?: 'auto' | 'none';
  /** 输出预算（xuxiang: max_tokens；0/未设 = 委托给 provider，不发字段）。 */
  maxTokens?: number;
  /** 流式用量上报（xuxiang: stream_options={"include_usage":true}）。 */
  streamOptions?: { includeUsage: boolean };
  /** 思考形态（xuxiang: thinking_mode/thinking_budget → thinking 字段；disabled 且 0 预算 = 不发）。 */
  thinking?: { mode: string; budgetTokens?: number };
  /** 请求建立重试次数与退避（xuxiang: max_retries/retry_backoff_seconds；仅覆盖连接建立失败）。 */
  maxRetries?: number;
  retryBackoffMs?: number;
  signal?: AbortSignal;
  sessionId?: string;
}

/** 镜像 executor.d.ts:16-45 ToolBatchInput（probe B 实测形状；单命令批 = calls 长度 1） */
export interface ToolBatchInputLike {
  toolStep?: unknown;
  calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[];
  signal: AbortSignal;
  maxParallelToolCalls?: number;
  /** 当前 agent（fs 工具的路径解析读 exec.agent.session；独立批不带 agent 会
   * "Cannot read properties of undefined (reading 'session')"——2026-11-15 真连 W1 教训） */
  agent?: unknown;
  toolSet?: unknown;
  log?: { turn: number; step: number };
}

/** 镜像 executor.d.ts:47-56 ToolBatchResult（probe B 实测返回结构） */
export interface ToolBatchResultLike {
  results: readonly { callId: string; result: { content: unknown; isError: boolean; meta?: { exitCode?: number; timedOut?: boolean } } }[];
  additionalContexts?: readonly unknown[];
  concluded?: boolean;
}

export interface ProgramPosition {
  turn: number;
  step: number;
  messages: readonly AgentMessage[];
}

export interface ProgramStep {
  sdk?: string;
  projection?: Pick<ProgramStep, 'tools' | 'prompt'>;
  additions?: readonly AgentMessage[];
  step: unknown;
  tools: NonNullable<StreamRequestOptions['tools']>;
  prompt: string;
  context: string;
}

export interface StreamDriverConfig {
  projectDir?: string;
  callCommand?: boolean;
  codeSource?: 'preset' | 'bridge' | 'none';
  dependencyRecall?: boolean;
  /** 续写既有会话日志时的起始 turn（= 既有事件最大 turn；缺省 0）。 */
  initialTurn?: number;
  provider: string;
  model: string;
  reasoningEffort?: string;
  /**
   * 0.5.2：用户定义的行为上限（一层合并结果；未出现的键 = 不限制）。
   * 装配层把 control.json / env / 显式 config 合并后交进来——驱动器**不预设任何数值**。
   * 键见 kernel/limits.ts；`0` 表示用户显式选择"不限制"。
   */
  limits?: LimitValues;
  /**
   * 0.6.0 复查修复（replace 语义拆分）：`limits` 里的**装配层原始值**（显式 config.limits）。
   * 预设 `replace: true` 清用户层（control.json / session）但**保留装配层**——
   * "装配里显式写的配置永远压过面板选择"的层级不因预设应用而破坏。
   * 缺省 = 空（老调用方只传合并形态时，replace 清整个 global 层——语义等同"全是用户层"）。
   */
  assemblyLimits?: LimitValues;
  /** 0.5.2：按执行通道（standard/code）覆盖的上下限（"各个模式"各自的轮数/token 上限）。 */
  limitsByChannel?: Partial<Record<ChannelId, LimitValues>>;
  /** 0.5.2：按上下文档位（light/standard/deep）覆盖的上下限。 */
  limitsByTier?: Partial<Record<TierId, LimitValues>>;
  /** 独立命令并行度上限（可配；未定义 = 宿主调度默认 3，不是插件的任务上限） */
  maxParallelToolCalls?: number;
  /** 兼容旧配置，仅作为 stallReentries 的别名。 */
  maxReentries?: number;
  /** 连续无进展重入上限，未配置或为 0 时不限制。 */
  stallReentries?: number;
  /** Legacy alias for maxSteps. */
  maxRequests?: number;
  /** Explicit request limit. Zero or unset allows unlimited requests. */
  maxSteps?: number;
  /** 单请求输入窗口。默认 1,000,000，显式 0 关闭按窗口压缩。 */
  maxInputTokens?: number;
  /** 0.5.0：压缩强度（档位值 aggressive/balanced/conservative）——决定触发压缩的填充率。
   *  0.5.4 调整批次：配了 `compaction` 时触发/目标改由压缩区间决定，本项只影响摘要强度。 */
  compactAggressiveness?: CompactAggressiveness;
  /** 压缩水位。
   *  - `mode: 'feedback'`（默认）：按校准后的估算触发，默认上限 45%，持续高占用时提前。
   *  - `mode: 'fixed'`（显式写 highWater/lowWater 且未写 mode 时自动落到这里）：旧语义——
   *    输入估算 ≥ highWater × maxInputTokens 触发，压到 ≤ lowWater × maxInputTokens。
   *  两值须 0 < low < high ≤ 1；非法回默认 + 告警。
   *  迟滞：压到 ≤lowWater（达成目标）或涨回 ≥highWater（攒够一段新内容）前不二次压缩；
   *  压缩无进展（估算未下降）**连续 ≥ 2 次** → 记 `compaction-no-progress` 台账并停止本任务
   *  后续压缩尝试。 */
  compaction?: { mode?: 'feedback' | 'fixed'; highWater?: number; lowWater?: number };
  /** 0.5.0（§7.6）：压缩保留最近条数（档位值 12/30/60）。 */
  keepRecent?: number;
  /** 0.5.0（§7.6）：摘要总长上限（字符；档位值 8k/16k/32k）。 */
  maxSummaryChars?: number;
  /** 0.5.0（§7.3(3)）：每回合取回字符上限（tf-peek/span 通道；0 = 不限制）。缺省档位值。 */
  peekBudgetChars?: number;
  /** 0.6.0（PE-2）：read 索引行锚间隔（行；未设 = 200，可设 100）。 */
  peekAnchorEvery?: number;
  /** 0.5.0（§5.6）：效果压缩开关（默认 true）。false = 保留程序全文（回退点：
   *  上下文 hash 对比 0.4.0）。 */
  effectElision?: boolean;
  /** 0.5.0（§5.6）：最近 N 个效果不折叠（默认 3）。 */
  effectElisionKeepRecent?: number;
  /** 0.5.0（§5.6）：语义状态摘要一行注入（默认 true）。false = 不注入。 */
  stateDigest?: boolean;
  /** 0.5.0（§7.6）：上下文压缩总开关（两个通道共用一条路径：dropAppendHead 整块丢弃
   *  + 确定性摘要 + 原文句柄化 + planned-rebase）。false = 不压缩（回退点：消息序列逐字节一致）。
   *  名称沿用 `surfaceCompaction` 以兼容配置与附录 A；实际不使用 `surfaceOp: replace`
   *  （宿主侧未验证，见 docs/channel-matrix.md「压缩路径」一行）。 */
  surfaceCompaction?: boolean;
  /** 0.5.0（§7.3）：已投递 span 账本（默认 true）。false = 无重复抑制（行为等价 0.4.0）。 */
  spanLedger?: boolean;
  /** 0.5.4（P1）：工具三态分流。'auto'（默认）= 按 kernel/tool-flow.ts 的表分流——
   *  delayed（写/改/追加/回滚）成功不回执，blocking 同批一次反馈，barrier 现状语义；
   *  'barrier-all' = 全部按 barrier（= 0.5.3 语义，逐字节等价的回退点）。
   *  失败不受影响：delayed 失败照常走结构化错误块（不变量 3）。 */
  toolFlow?: ToolFlowMode;
  /** 0.5.4（P2）：批次反馈合并。默认 **false**——每条命令一个 `[tf-stream:observation …]` 块，
   *  与 P1 逐字节一致（硬要求）。true = 同批次、同 family、都成功的注入结果合成**一个**
   *  `[tf-stream:observation … batch=<id> family=<f> count=<n>]` 块（块内逐条保留 handle/key，
   *  末尾统一 tf-peek 指引）；观测登记仍逐条、反馈字节按合并块计一次。 */
  mergeBatchFeedback?: boolean;
  /** 0.5.4（P6）：声明式批量执行（tf-batch）。默认启用（enabled: true，maxOps 16 / maxItems 64 /
   *  defaultHead 40）；`enabled: false` = tf-batch 命令级失败并给出明确出路（回退点：
   *  所有行为回到 P5 后语义，tf-batch 不再执行）。 */
  toolBatch?: {
    enabled?: boolean;
    maxOps?: number;
    maxItems?: number;
    defaultHead?: number;
  };
  /** 0.5.4（P7c）：单命令投影——tf-read / tf-peek 的 select/head/count 属性复用 tf-batch 的
   *  投影算子（同一 projectOutput、同一固定次序），在结果进入注入面前应用。默认启用
   *  （enabled: true）；`enabled: false` 或 `projection: false` = 属性忽略、行为与现状
   *  逐字节一致（回退点）。`lines="a-b"` 沿用既有行段读取语义（不作为投影算子二次切片）。 */
  projection?: { enabled?: boolean };
  /** 0.5.4（P7d）：缓存感知装配。默认 true = 注入尾块按「稳定 → 易变」分层排序
   *  （批次观测/合并块 → 取回/结果面 → 错误/交互块；同层保序，规则会话内恒定）；
   *  false = v0.4.0 二分（durable 前置）现状，请求文本逐字节一致（回退点）。 */
  cacheAwareAssembly?: boolean;
  /** 0.5.4（P7a）：投机预取 + 置信门控（**默认关闭的实验特性**）。开启（显式
   *  `{ enabled: true }`）后，批次读落定时从命中源文件的 import/require 目标预取
   *  下一步高概率读取（每批次 ≤4 个文件、单文件 ≤ maxCharsPerFile=resultStore 预览
   *  量级）进投机缓存；模型下一消息真的声明读其中文件时直接取自缓存（省一次宿主工具
   *  执行）并在下一请求尾部给 <200 字符「预取可用」指针块。门控不命中 → 零注入零开销
   *  （条目静默丢弃，只落台账）。投机失败静默（记台账，不进 [tf-stream:error]）。
   *  默认 false = 零代码路径，逐字节现状（回退点）。 */
  speculativePrefetch?: {
    enabled?: boolean;
    maxFiles?: number;
    maxCharsPerFile?: number;
  };
  /** 0.5.4（P7b）：结果生命周期分层（默认关闭）。显式 `{ enabled: true }` 后，结果块
   *  存活过 `coldAfterCompactions`（默认 2）次压缩边界即降冷——历史中只留指针行
   *  （handle/key + tf-peek 取回指引），tf-peek 恒可取回原文。**只能在压缩边界重写**
   *  （前缀不变量的合法重写点）；未压缩请求的历史逐字节不变。默认 false = 与 P5 现状
   *  逐字节等价（默认分层不比现状更激进）。 */
  resultLifecycle?: {
    enabled?: boolean;
    coldAfterCompactions?: number;
    /** 0.5.4-P8 批次二（H2-⑧）：clear_at_least 摊销阈值（默认 2000 字符；0 = 现状逐次
     *  清理）。低于阈值 → 本批清理整批推迟到下一压缩边界（台账 reason=deferred-below-threshold）。 */
    minClearChars?: number;
  };
  /** v0.6.6（上下文治理路线图 P0/P1/P2）：压缩治理。false = v0.6.5 行为（回退点）。
   *  缺省全开（stage1Mask / token 地板 / 要求保留 / WAL / 历史索引 / 重读率 / 记账），
   *  语义检查点与预热默认关（零模型默认路径）。 */
  compactionGovernance?: false | {
    enabled?: boolean;
    stage1Mask?: boolean;
    retireTokens?: number;
    retireAfterBlocks?: number;
    maskMinTokens?: number;
    floorMinTokens?: number;
    floorMaxTokens?: number;
    netBenefitGate?: boolean;
    cutStrategy?: 'auto' | 'head-drop' | 'tail-retire';
    requirementAudit?: boolean;
    wal?: boolean;
    archiveDir?: string;
    history?: boolean;
    prewarm?: boolean;
    semanticCheckpoint?: boolean;
    maxSemanticChars?: number;
    resumable?: boolean;
    reasoningIsolation?: boolean;
    owner?: { hostBasic?: boolean; weave?: boolean; other?: string | null };
    windowFallback?: number;
    modelWindows?: Record<string, number>;
    archivePageSize?: number;
  };
  /** 0.5.0（§7.3）：read 输出带行锚索引（默认 true）。false = 回到头部截断（0.4.x 行为）。 */
  peekIndex?: boolean;
  /** 0.5.0（§7.5 双旋钮·读取侧）：单次 read 返回上限（字符），超出转索引。缺省 32k。 */
  maxReadChars?: number;
  /** P1-1：任意工具结果（非 tf-read）注入上限（字符）。0 = 不截断。缺省 8192
   *  （对齐 dsh-flash-presets 0.3.4 tool-result-pruner：8192/4096/1024）。 */
  toolResultChars?: number;
  /** v0.6.3（R57-B）：单次观察注入的**硬上限**（字符；0 = 不设，缺省 0）。
   *  与 toolResultChars 的区别：本上限对"确定性投影后的文本"同样生效——投影可能把 32k
   *  压到 6k，但 6k 仍足以让后续每步重新阅读并重推导（55085：观察堆 >10KB 后单步思考
   *  8–22k）。超限走 capFeedbackText 头尾裁剪，原文仍在句柄/落盘文件里可 peek/read。
   *  建议实验档 3000；默认关闭以免改变既有回退面。 */
  observationMaxChars?: number;
  /** 0.5.4（P5）：工具结果落文档。超过 `thresholdChars` 的结果写进
   *  `<projectDir>/<dir>`（默认 `.dsh-stream/obs`），注入块只给前 `previewLines` 行
   *  （≤ `previewChars` 字符）+ 文件路径/行数/字节数，模型按需 tf-read / tf-grep / tf-peek。
   *  默认启用；`enabled: false` = 回到 `capFeedbackText` 头尾裁剪（回退点）。
   *  写失败自动降级为裁剪并记 `fault: result-store-failed`（不静默）。 */
  resultStore?: {
    enabled?: boolean;
    dir?: string;
    thresholdChars?: number;
    previewLines?: number;
    previewChars?: number;
  };
  /** 0.5.0（§7.5 双旋钮·回灌侧）：单次 read 注入多少（回灌侧）。0 = 不截断（默认；
   *  读取侧已控住）；8000 = 0.4.x 行为（回退点）。 */
  readFeedbackLimit?: number;
  /** 0.5.0（§8.5）：前缀策略。0.6.1：'auto'（默认）与 'rebase' = 前缀不单调（stable-drift /
   *  append-drift / shrink）一律**发送前接受为缓存重置点**——同一份 next 照常发送（0 额外
   *  请求 / 0 重复计费 / 0 注入文本），对话不中断，后续请求恢复单调（缓存恢复命中）；
   *  'fail' = 绝不换基，违约必报错（§12.4 显式回退面，唯一保留 fail-closed 的取值）。 */
  prefixPolicy?: 'auto' | 'rebase' | 'fail';
  /** 0.5.0（§8.4）：允许自动换基的剩余预算倍率（默认 1.5）。 */
  rebaseBudgetRatio?: number;
  /** 0.5.0（§8.5）：每回合换基限流（默认 2）。 */
  maxRebasesPerTurn?: number;
  /** 0.5.0（§8.5）：每会话换基限流（默认 8）。 */
  maxRebasesPerSession?: number;
  /** 0.5.0（§6.3）：工具面策略。'reserved-only'（默认）= 只管 tf-* 前缀，其余透传；
   *  'profile' = 0.4.x 过滤行为（仅回退演练，已弃用）。 */
  surfacePolicy?: SurfacePolicy;
  /** v0.4.0 工具面档位（仅 surfacePolicy='profile' 时生效；'off' 已删除——D2） */
  toolSurface?: SurfaceProfile;
  /** 0.5.0（§6.2）：loop 接管优先级（默认 100；数值大者优先——仅用于诊断展示）。 */
  takeoverPriority?: number;
  /** 0.5.0（§6.2）：setFactory 冲突处置。'degrade'（默认）= 不接管转 sidecar（控制栏
   *  状态 + 诊断，上下文治理全部关闭）；'refuse' = 抛错明确冲突。 */
  takeoverOnConflict?: 'degrade' | 'refuse';
  /** 0.5.0（§5.2）：代码通道来源。'auto'（默认）= 按 §5.2 判定（preset 探针 → bridge →
   *  不可用回退标准）；显式 'preset'/'bridge' 绕过探测。 */
  codeChannelSource?: 'auto' | 'preset' | 'bridge';
  /** 0.6.1：代码通道来源**惰性探针**（每次调用现取宿主 tools/ptcRuntime 服务重新判定）。
   *  apply() 装载期探测可能早于宿主 PTC preset 挂载（preset 按会话/窗口选择）——驱动器
   *  构造与会话级 setChannel('code') 时调用本探针补判，PTC 后到也能进入。 */
  codeSourceProbe?: () => 'preset' | 'bridge' | null;
  /** 推理回传策略（RA 契约的两个实值都真实生效）：
   *  'provider-required'（默认）= assistant 消息原样携带 source（含 replayState——宿主
   *  provider 会话续传状态按宿主原样回传）；'drop-stale' = 保留 source 壳、**剥离
   *  replayState**——推理/回放状态绝不回传（xuxiang 等价：请求纯文本、每请求无状态，
   *  靠前缀单调续缓存）。 */
  reasoningStrategy?: 'provider-required' | 'drop-stale';
  /** 思考形态（xuxiang: thinking_mode）：'disabled'（默认，不发 thinking 字段）/'enabled'
   *  /或 provider 特定 type 直传。'enabled' 时 reasoningEffort 未显式给出则取 'high'
   *  （xuxiang 默认 reasoning_effort）。 */
  thinkingMode?: string;
  /** 执行通道（0.5.0 §4.2）：'standard'（默认）/ 'code'。通道切换在任务边界生效
   *  （计划性换基）。 */
  channel?: ChannelId;
  /** 上下文档位（0.5.0 §4.2）：light / standard / deep——只改数值。 */
  tier?: TierId;
  /** User mode selects transport, protocol and context defaults. */
  mode?: AgentMode | string;
  /** Read-before-edit guard and repeated failure diagnostics. */
  review?: boolean;
  /** 0.6.4：压缩水位可调（标量，宿主配置合并不会丢；优先于 compaction 对象）。 */
  compactionHighWater?: number;
  compactionLowWater?: number;
  compactionMode?: 'feedback' | 'fixed';
  /** v0.4.0（自 0.3.3 回流）：单请求 tf-read 完整正文注入预算（字符）。超出部分转"预览 +
   *  句柄"，下一请求再按需补全——把新内容摊平，避免一次读五个文件造成缓存大块 miss。
   *  0/负数 = 关闭（回退点）；缺省 DEFAULT_READ_FEEDBACK_BUDGET_PER_REQUEST。 */
  readFeedbackBudgetPerRequest?: number;
  /** 首个内容块后，相邻有效内容块的最长间隔。 */
  streamIdleTimeoutMs?: number;
  /** Time to first content delta, including provider queueing. Zero disables. */
  streamFirstTokenTimeoutMs?: number;
  /** Alias for observeBudgetTokens. Only affects telemetry. */
  budgetTokens?: number;
  /** 0.5.0：观测预算阈值（token；默认 60,000）。任务级花费（严格口径，不含 cacheRead）
   *  超阈值写 warn 与报表，**不改变执行行为**（D7 修复落点）。 */
  observeBudgetTokens?: number;
  /** 0.5.0（附录 A）：taskBudget = 任务级便捷写法的会话级初始预算。 */
  taskBudget?: { maxSteps?: number; maxInputTokens?: number } | null;
  /** 饥饿防线阈值（透传 obs.ts） */
  starvationThreshold?: number;
  /** 原生工具 schema 文本（双通道：声明给模型的可用原生工具；缺省 = 协议独占） */
  nativeToolSchemas?: string;
  /** 系统提示 / 协议文本 / 不变量覆盖（测试注入用；生产用默认） */
  systemPrompt?: string;
  protocolText?: string;
  /** v0.4.1 不变量段：string = 整段替换；false = 整段不注入（省 242 字符；回退点）。 */
  invariants?: string | false;
  /** v0.4.1 协议档位（缺省 full = 0.4.0-beta.1 原文逐字节）：lean = 全段压缩说明文字；
   *  minimal = 语法铁律面（selfread/timing 落选）。显式 protocolText 压过本项。 */
  protocolLevel?: ProtocolLevel;
  /** v0.4.1 段级增删（与 protocolLevel 叠加）：false = 落选，true = 本档未含的段加回。
   *  未知段 id 抛错（fail-fast，装配错别字不静默）。 */
  protocolSections?: Partial<Record<ProtocolSectionId, boolean>>;
  /** v0.4.1 自定义追加（内容可自定义的主入口）：追加在协议末尾（call 段之后），
   *  不用抄默认文本；进稳定前缀（构造期冻结）。 */
  protocolAppend?: string;
  toolMapping?: ToolMapping;
  /** 自写回验策略（0.5.1 / 2.2：默认由 'receipt' 改为 'full'，对齐上游
   *  max_content_chars=0 的"回灌方向 = 全文"）。'full'（默认）= 完整反馈；
   *  'receipt' = 0.4.x 回退点：tf-read 命中本任务 tf-write 已写路径时只注入回执
   *  （行数 + 内容指纹），不重复回灌全文（写→读回验循环的省 token 形态）。 */
  selfReadFeedback?: 'receipt' | 'full';
  /** tf-code 程序化通道（PTC 桥接）。0.5.0：由执行通道（channel）与来源判定取代——
   *  channel='code' 且来源=bridge 时启用；显式 true 仍强制开启（兼容旧装配）。 */
  enableCode?: boolean;
  /** tf-code 默认超时（毫秒）；缺省 = 宿主 provider 默认（Node 后端 120s，上限 600s）。 */
  codeTimeoutMs?: number;
  /** tf-code 协议段覆盖（缺省 DEFAULT_CODE_PROTOCOL_SECTION；仅通道启用时追加） */
  codeProtocolText?: string;
  /** v0.4.0 原生通道（P1）：请求携带 tools schema。默认 false（§15 默认文本）——
   *  schema 的每请求 token 成本 > tf-call 的逐调用成本；开启场景 = 模型对原生
   *  tool_call 的结构化收益优先（provider 原生并行/错误形状）。 */
  nativeTools?: boolean;
  /** A mode function transport. Auto for DeepSeek V4, false for text protocol only. */
  functionTools?: boolean;
  /** Opt-in, scoped desktop PTC only. true enables explicit directives. 'adaptive' enables listing. 'native' uses only validated SDK lookups. */
  streamProbes?: boolean | 'adaptive' | 'native';
  /** Experimental PTC-only transport. Only explicit streaming StreamBash actions can run. */
  streamBashOnly?: boolean;
  /** 0.6.0（RA-5）：请求装配策略。`host`（默认）= 沿用 0.5.x 渲染器直发；`plan` = 由
   *  AssemblyPlan 纯函数投影生成请求内容（dry-run 可对账），异常/前缀违规自动回退 host。
   *  回退后本会话固定 host（不来回抖动），事件落台账可检索。 */
  assemblyPolicy?: 'host' | 'plan';
  /** **离线测试专用**（生产不得设置）：让投影抛错，复演 RA-5 回退路径。 */
  assemblyFaultInject?: { project?: boolean };
  /** v0.4.0 tf-call 协议段覆盖（缺省 DEFAULT_CALL_PROTOCOL_SECTION；仅通道启用时追加） */
  callProtocolText?: string;
  /** v0.4.0 toolSet 准入（R5：beta 缺省 false——toolSet 只用于 schemas 视图，不传 execute）。
   *  true = execute 带 toolSet（when 门控收紧，P6 复跑后再默认开）。 */
  strictAdmission?: boolean;
  /** K5：tf-code 配额三项硬限制（子调用次数 / 输出字节 / 墙钟毫秒）；缺省 DEFAULT_CODE_QUOTA。 */
  codeQuota?: CodeQuota;
  /** F3：tf-code 首成功/变化结果的完整注入上限（字符）；≤ 上限整值注入，超限转骨架 + 句柄。
   *  仅通道显式开启时生效；缺省 DEFAULT_CODE_VALUE_INJECT_LIMIT。 */
  codeValueInjectLimit?: number;
  /** F4：原生 tool_call 结果的单块注入上限（字符）；仅声明了 nativeToolSchemas 时生效。
   *  超限块转骨架 + 句柄（obs 登记，可 tf-peek 取回）；缺省 DEFAULT_NATIVE_RESULT_LIMIT。 */
  nativeResultLimit?: number;
  /** Enable the optional tf-plan checklist. */
  enablePlan?: boolean;
  /** F7 长会话段边界：追加区超过该字符数时，在新回合开始处整块丢弃旧段（保留当前任务块起
   *  的所有块），被丢弃原文句柄化可回取。0/负数 = 关闭（回退点）。缺省 DEFAULT_SEGMENT_MAX_CHARS。 */
  segmentMaxChars?: number;
  /** v0.4.3（P0-6 探针，**离线测试专用——生产不得设置**）：在 wire 承诺前缀断言前篡改上一请求
   *  基线的一个字节，模拟"历史被改写"（真实世界里这只因未来装配回归而发生）。kind='stable'
   *  篡改稳定段（index < stableLen → stable-drift）；kind='append' 篡改承诺前缀内的尾部
   *  durable 块（index ≥ stableLen → append-drift；基线无 durable 尾块时该请求跳过）。
   *  oncePerTurn=true 时每回合只注入一次（跨回合探针用）。探针结果走 prefix-broken /
   *  prefix-reset 台账，与真实漂移同一条处置路径。 */
  faultPrefixDrift?: { kind: 'append' | 'stable' | 'shrink'; oncePerTurn?: boolean; rearm?: boolean };
  /** 0.6.0：上下文折叠总开关（压缩 / 效果折叠 / 段边界；默认 true）。 */
  contextFold?: boolean;
  /** Tool result projection. */
  resultProjection?: 'auto' | boolean | {
    enabled?: boolean;
    thresholdChars?: number;
    maxLines?: number;
    expectedReuse?: number;
    requestCostChars?: number;
  };
  /** 0.6.1（110 题归因 P0）：Windows 上 tf-bash 的宿主 shell 选择。
   *  0.6.2（ISSUE-1）：`auto`（默认）= 只有工具面里的 `bash` 定义**明确是 POSIX 实现**
   *  时才路由到 bash（Git Bash 等），否则一律 `pwsh`（与宿主实际执行器一致——v0.6.1
   *  探针证明名为 `bash` 的宿主工具仍由 pwsh 执行）；`bash`/`pwsh` 强制指定；自定义
   *  toolMapping 时不改写。 */
  shellTool?: 'auto' | 'bash' | 'pwsh' | 'cmd' | 'streambash' | 'custom';
  /** 0.6.2：tf-bash 的沙箱逃生门。`off`（或环境变量 `DSH_SANDBOX=off`）= 在宿主支持
   *  `sandbox_permissions` 时每次 tf-bash 都显式请求 `danger-full-access`（需用户批准）。
   *  默认 `inherit`：先按宿主策略执行；沙箱 ACL/runner 失败时自动提权重试一次。
   *  仅影响 tf-bash（tf-code 仍用自身的 sandbox/sandbox_permissions 属性）。 */
  shellSandbox?: 'inherit' | 'off';
  /** 0.6.2：任务首请求的工具/通道提示（文件原语、字符级续读、shell 方言、tf-code 可用性）。
   *  可通过 toolsHint 显式配置。 */
  toolsHint?: 'auto' | boolean;
  /** 0.6.0：前缀 fail-closed 后同轮自动续跑（默认 true；每回合最多 2 次）。
   *  0.6.1：只覆盖 render() 内置 preflight 失败与 prefixPolicy='fail' 的显式回退面——
   *  默认策略下 wire 断言的前缀不单调已改为"接受继续"，不再走到这里。 */
  autoContinueOnPrefixFail?: boolean;
  /** 0.6.0 正式版：上下文"完全不处理"（默认 false）。true 时强制：折叠关、span 去重关、
   *  效果折叠关、读取/回灌/原生结果/tf-code 注入截断全部为 0（内容原样进请求）。
   *  用户 limits 的预算类上限（peekBudgetChars 等）仍生效——那是预算，不是内容处理。 */
  contextRaw?: boolean;
  /** 0.6.0 正式版：允许读取疑似密钥文件（默认 false = 拒读，对齐 thinkflow security.py）。 */
  allowSensitivePaths?: boolean;
  /** 0.6.0 正式版：模型可见输出脱敏（默认 true；false = 回退点）。 */
  redactOutput?: boolean;
  /** 0.6.0 正式版：变更快照回执与守卫式回滚（tf-changes / tf-diff / tf-revert）。
   *  默认 true（revisionFacts 在位时接线）；false = 关闭（回退点）。 */
  changeReceipts?: boolean;
  /** 0.5.4-P8（H1-④）：瞬时失败重试墙。默认 `{ enabled: true, maxRetries: 2 }`（幂等读零
   *  副作用）；`enabled: false` = 回退点，逐字节现状。瞬时类（超时 / win32 文件锁 /
   *  网络抖动）幂等读族波内重试（退避 200/800ms）；写族 / barrier 不自动重试（防副作用
   *  翻倍）；tf-bash 仅显式 `retry="N"` 才重试。只把持续失败送过边界（不变量 3）。 */
  transientRetry?: { enabled?: boolean; maxRetries?: number };
  /** 0.5.4-P8（H1-②）：tf-code 程序化执行内环（**默认关闭的实验特性**，opt-in）。开启后
   *  tf-code 程序可在沙箱内用受限只读 API（ctx.read/ctx.grep/ctx.glob）循环调用工具，
   *  依赖链在程序内用变量接住，只回投影结果（return 值 head 截断，默认 40 行）；内环
   *  子调用复用同一 executeTools / 写序 / 脱敏 / 并发上限，账本=wire（1 条 command，
   *  子调用只记 dispatch 台账）；总步数/总读入字符上限防死循环；写族默认禁止进内环。 */
  codeLoop?: { enabled?: boolean; maxCalls?: number; maxReadChars?: number; headLines?: number; allowWrite?: boolean; allowShell?: boolean };
  /** 0.5.4-P8 批次二（H2-⑥）：内容寻址会话状态面。**0.6.0 起默认关**（成本审计：
   *  状态块在每个压缩边界重放，模型不主动用哈希时是纯经常性支出，见
   *  docs/cost-benefit-hash-prediction.md）。显式 enabled:true 后：tf-read/tf-peek 可带
   *  expect_sha（16-hex；匹配 → 一行回执零正文，失配 → 全文照给）、tf-verify 命令可用、
   *  压缩边界重放内容状态块；false = 属性忽略、无状态块、tf-verify 命令级结构化失败。 */
  contentIdentity?: { enabled?: boolean };
  /** 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（**默认关闭的实验特性**）。仅 nativeTools
   *  通道有意义（请求携带 tools 数组时）：定义总量超阈值（默认 10K 字符或 15 个定义）→
   *  请求内只放「模型已声明使用过的完整 schema + 一行式索引」，模型用 tf-call 声明某工具
   *  后下一请求装配其完整 schema（Anthropic Tool Search Tool 模式移植；schema 保序不破坏
   *  prompt cache）。false = 请求 tools 数组逐字节现状（回退点）。 */
  toolIndexing?: { enabled?: boolean; maxChars?: number; maxDefs?: number };
  /** 可选条件分支。tf-bash / tf-code 的实际结果匹配 expect 时执行，默认关闭。 */
  branchPrewrite?: { enabled?: boolean };
  /** 0.5.4-P8 批次二（H2-⑨）：Folio L1 顺带笔记。默认开（enabled: true）——协议追加
   *  [note: ...] 说明、parser 捕获正文尾部的笔记行（不进命令流）入会话级 L2 清单、
   *  压缩折叠时把最近 keepRecent（默认 8）条以紧凑块保留进 durable 区；
   *  false = 协议段不追加、不捕获（逐字节现状，回退点）。
   *  P8-r3（结构件 A）：单布尔拆成两轴（为 L1 auto 铺路）——
   *   · `capture`：捕获笔记（台账 + 清单）；`enabled:false` 仍是总开关；
   *   · `section`：协议段 + durable 重放。
   *  0.5.4 调整批次：`noteLog` 支持 `'auto' | true | false`（**默认 'auto'**）——
   *   `auto` = 本会话 `#compactionCount === 0`（尚未发生任何压缩）时 section 关、capture 关
   *   （协议不追加 notes 段、无任何捕获/台账，短任务零税）；首次压缩边界后（下一请求起）
   *   两轴自动开。显式 true/false 保持既有语义（true = 首次请求即有段 + 捕获）。
   *   对象形态可按轴覆盖：`{ enabled?, capture?: boolean | 'auto', section?: boolean | 'auto', keepRecent? }`。 */
  noteLog?: 'auto' | boolean | { enabled?: boolean; capture?: boolean | 'auto'; section?: boolean | 'auto'; keepRecent?: number };
}

export interface DriverPorts {
  continuity?: import('./continuity/task-continuity.ts').TaskContinuity;
  /** 发起一次流式请求（真实宿主 = ctx.llm.stream；离线 = normalizeStreamShim 包裹的 mock adapter） */
  stream(options: StreamRequestOptions): AsyncIterable<StreamChunkLike>;
  /** 工具执行（真实宿主 = ctx.tools.execute 单命令批；离线 = 沙箱执行器） */
  executeTools(input: ToolBatchInputLike): Promise<ToolBatchResultLike>;
  /** 每个工具调用落定（成功或失败）后回调一次 —— mock waitTools 的回灌信号源（05 号交接 §7.1） */
  onToolSettled?: () => void;
  onDispose?: () => void;
  /** 会话事件写入（真实宿主才提供；离线测试缺省） */
  events?: TurnEventWriter;
  /** 动作门（kernel/gate.ts 的 ActionGate；缺省 = 不做准入） */
  gate?: GatePort;
  /** tf-code 程序化执行通道（PTC 桥接；缺省 = tf-code 命令级失败并引导改道） */
  executeCode?: CodeExecutor;
  /** F6 恢复意图：写前意图落盘（实现在 fsync 意图日志；缺省 = 不落盘，F6 关闭——回退点）。
   *  在变更类命令（tf-write/tf-edit/tf-append）派发到宿主工具**之前**调用。 */
  onIntent?: (intent: { cmdId: string; op: 'write' | 'edit' | 'append'; path: string; fingerprint: string }) => void;
  /** F6 写后回执：变更类命令落定（成功或失败）即调用；与 onIntent 按 cmdId 关联。 */
  onIntentReceipt?: (receipt: { cmdId: string; ok: boolean; detail?: string }) => void;
  /** v0.4.3（P0-6⑤）：最小对账——前缀破坏收场时把 pending 意图整批标记 unknown
   *  （ack 语义：只解除恢复锁，不重放工具、不声称回滚；实现在装配层，持有意图日志文件；
   *  完整三态在 P0-8/0.5.1）。缺省 = 无意图日志（no-op）。 */
  reconcilePendingIntents?: (cause: string) => { acked: number };
  /** v0.3.1 思考过程实时帧：向宿主事件总线发 agent/assistant-stream 帧（桌面端
   *  思考过程 live 显示的数据源；真实宿主 = ctx.emit）。缺省 = 不发（headless/离线），
   *  桌面端只看落盘消息（0.3.0 行为）。发射异常由驱动器捕获并熔断（fail-open）。 */
  emitHostEvent?: (event: string, payload: unknown) => void;
  /** v0.4.0 工具面（P1）：宿主 tools 服务的完整面（resolve/schemas/execute）。
   *  缺省 = 无宿主面 → ToolSurfaceHolder 返回 undefined（L2 protocol-only，0.3.x 行为）。 */
  toolsService?: ToolsServiceLike;
  /** Desktop agents can have a scoped PTC root even when the host root is native. */
  programStep?(agent: unknown, signal: AbortSignal, selection: { provider: string; model: string; reasoningEffort?: string },
    position: ProgramPosition): Promise<ProgramStep | undefined>;
  /** 驱动器自身异常/账本落盘失败的告警出口（红线 5：不许静默） */
  onWarning?: (message: string, detail?: unknown) => void;
  /** v0.6.6（P2-1）：语义检查点端口——仅在 compactionGovernance.semanticCheckpoint=true
   *  时调用；返回严格 JSON（facts/decisions/invariants/failed_attempts/open_items）。
   *  缺省 = 不调用（确定性摘要路径）；失败/幻觉 → 回落确定性摘要。 */
  semanticCheckpoint?: (input: {
    reason: string;
    facts: readonly string[];
    openItems: readonly string[];
    evidence: string;
    signal: AbortSignal;
  }) => Promise<string | null>;
  /** 4.1：文件 revision 守卫的事实面（宿主 = fs sha256 只读）。缺省 = 不做版本检查（0.4.x 回退）。 */
  revisionFacts?: { revision(path: string): string | null };
  /** 0.6.0 正式版（changes 缺口）：变更回执持久化端口（装配层写 stateDir/changes/<id>.json——
   *  模型输入之外的私有目录）。缺省 = 只存内存（离线测试/无状态目录时），告警一次。 */
  onChangeReceipt?: (entry: ChangeEntry) => void;
  /** b 通道 PTC 对齐（第 2 轮）：把 tf-code sandbox 属性名解析为宿主 SandboxExecutionPolicy。
   *  缺省 = 不传 sandboxPolicy（宿主保持自身默认；不自行构造策略对象）。
   *  0.5.3：无参调用 = 取会话的**常驻**策略（单次提权的 effectiveMode 判据）。 */
  resolveSandboxPolicy?: (name?: string) => unknown;
  /** b 通道：宿主 PTC runtime.release(owner)（async，需 await），供 tf-code state=... release=true 清空保留态。 */
  ptcRuntimeRelease?: (owner: object) => Promise<void>;
  /** b 通道（0.5.3）：单次提权审批（宿主 @deepseek-ai/dsh-sandbox 的 approveEscalation）。
   *  缺省 = 不支持 `sandbox_permissions`，命令按 escalation-unavailable 失败（fail-closed）。 */
  approveEscalation?: (
    request: { requestedMode: string; justification: string; effectiveMode: string; subject: 'program' },
    context: { agent?: unknown; callId: string; toolName: string; signal: AbortSignal },
  ) => Promise<string>;
  /** 0.5.2（审计 M17）：PTC 运行时描述符（language / programFormat / sandboxMode /
   *  executionInstructions / timeout）——装配层在构造执行器时取得，进协议段与状态面。 */
  ptcDescriptor?: PtcRuntimeDescriptor;
}

/**
 * 会话事件写入面（真实宿主路径专用；事件形状逐字段镜像 dsh-agent-loop/lib/index.js
 * 的 append 调用 :731/:757/:781/:819/:891-955，turn/end reason 形状镜像 :747-821）。
 */
export interface ToolCallAdvertisement {
  id: string;
  name: string;
  arguments: string;
}

export interface TurnEventWriter {
  turnStart(turn: number): void;
  stepStart(turn: number, step: number): void;
  /** v0.7.5：请求路由/窗口元数据（宿主 `request/context`）——context meter 依赖它拿到
   *  `contextWindow`；宿主侧本身也按变化去重，这里再按同值去重避免重复写事件。 */
  requestContext?(context: { provider: string; model: string; contextWindow?: number }): void;
  /** v0.3.1：返回落盘结算信息（事件类型 + seq），供 assistant-stream end 帧配对。
   *  无落盘（写入失败/无会话）返回 undefined —— 驱动器按 abandoned 收束实时帧。 */
  assistantMessage(turn: number, step: number, text: string, info: {
    finish: FinishReasonLike;
    /** v0.4.2：口径对齐 dsh-llm Usage——inputTokens 是未命中缓存的输入，缓存读/写单列
     *  （可选；适配器未上报时缺省）。随 assistant/message 落盘，桌面端/回放可对账。 */
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
    /** v0.3.1：模型思考过程（reasoning delta 拼接）。非空时随本条消息落成
     *  `{type:'reasoning', text}` 内容块（块序 = assistant 消息首位，镜像内建
     *  BlockAssembler 输出序），桌面端据此渲染思考过程行。 */
    reasoning?: string;
    /** 原生 tool_call 通道（v0.3.0）：随本条 assistant 消息一并广告的 tool-call 块。
     *  v4 会话格式要求每个 tool/call 都能在同一 turn/step 的 assistant/message 里
     *  找到同名同参的 tool-call 块，缺失会让整条日志在读取时被判 corrupt。 */
    toolCalls?: readonly ToolCallAdvertisement[];
  }): { eventType: 'assistant/message' | 'assistant/attempt'; seq?: number } | undefined;
  stepEnd(turn: number, step: number): void;
  turnEnd(turn: number, reason: TurnEndReason): void;
  /** 回合回答来自本步显式摘要或普通正文。 */
  finalAnswer?(turn: number, step: number, text: string): void;
  /** 原生工具批次执行时传给 executeTools 的 log（tools 管线用它落 tool/call + tool/result） */
  toolLog(turn: number, step: number): { turn: number; step: number } | undefined;
  /** v0.3.0（会话格式修复）：把即将派发的工具调用**先**广告成同步骤 assistant/message 的
   *  tool-call 块，再让宿主工具管线落 tool/call。宿主的 v4 格式校验要求
   *  `assistant/message(content: tool-call) → tool/call → tool/result` 三段齐全；
   *  只有 tool/call 的日志在读取时抛 `tool/call <id> has no advertised tool lifecycle`
   *  → 整个会话被判 corrupt → 桌面端"历史加载失败"。
   *
   *  0.6.2（第四轮）：广告消息同时承载**本工具调用之前**已流出的思考与正文（`extra`），
   *  并返回落盘结算。驱动器据此把实时 attempt 以 committed 收束（而不是 abandoned 后
   *  丢弃后续思考）——桌面端思考链按发生顺序完整可见。无会话/写入失败返回 undefined
   *  （驱动器按 abandoned 收束）。 */
  advertiseToolCalls?(turn: number, step: number, calls: readonly ToolCallAdvertisement[], extra?: {
    reasoning?: string;
    text?: string;
  }): { eventType: 'assistant/message' | 'assistant/attempt'; seq?: number } | undefined;
  /** v0.3.0：广告已落、派发却没产出 tool/call + tool/result 时补一条闭合事件，
   *  否则 step/end 会留下未解调用（同样 corrupt）。未开始的调用写宿主唯一接受的
   *  TOOL_NOT_STARTED 修复形状；已开始但无结果的写普通错误结果。已有 result 不重复写。 */
  repairToolCall?(turn: number, step: number, callId: string): void;
}

/** kernel/gate.ts ActionGate.admit 的 duck-type 面（04 号对接面备忘） */
export interface GatePort {
  admit(req: { action: string; taskId?: string; detail?: string }): Promise<
    { verdict: 'allow'; reversibility: string } | { verdict: 'deny'; reason: string; detail: string }
  >;
}

export type TurnEndReason =
  | { kind: 'completed' }
  | { kind: 'blocked'; detail?: string }
  /** 0.5.1（1.1）：等待用户回答（tf-ask 返回 pending）——不是失败，0 nudge / 0 额外请求。
   *  命名对齐清单 1.1 的 `awaiting:user`（同 `protocol-error:reasoning-channel` 的冒号具名惯例）。 */
  | { kind: 'awaiting:user'; detail?: string }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; reason?: string }
  | { kind: 'error'; error: { message: string; code: string } };

// ---------------------------------------------------------------------------
// ledger 记录（探针 C 定案：tf-* 协议状态落 plugin:tf-agent/<record> 私有记录）
// ---------------------------------------------------------------------------

/**
 * v0.4.3（P0-7①）：request 事件的尺子字段。聚合三元组 **ΣproviderInput / N / resetCount**
 * 全部可从 request 记录外部复算：
 *  - ΣproviderInput = Σ providerInputTokens（计费输入 = 未命中 input + cacheRead + cacheWrite，
 *    口径对齐 dsh-llm Usage；适配器未上报的请求该字段缺省——不写 0 噪声）；
 *  - N = kind==='request' 的记录数（= requestCount）；
 *  - resetCount = 记录序列里 resetSeq 相对上一条递增的次数（= 最后一条的 resetSeq）。
 * 命名映射：cacheRead = dsh-llm Usage.cacheReadTokens；cacheWrite = cacheWriteTokens；
 * output = outputTokens；providerInputTokens = inputTokens + cacheRead + cacheWrite。
 * prefixTokensEst 是本地估算（0.5.2 起：ASCII 按 4 字符/token、CJK 按 0.7 token/字符，
 * 另加 tools schema 字节/4；与 estimatePromptTokens 同一启发式），
 * 只做交叉校验——权威值是 providerInputTokens（E9：估算与 provider 回报差 10-20%）。
 * feedbackBytes：本请求注入的**反馈类**字节（full=全量回灌 / dedup=字节级去重（P0-4 前恒 0）/
 * handle=句柄+骨架/回执）；指令类块（nudge/error/degraded/truncated）与计划差分不计入。
 * resetSeq/resetCause：当前重置纪元与最近一次成因（'segment-drop' | 'prefix-reset'；
 * 纪元 0 无 cause）。cacheHitRatio 是 diagnostic-only（分母随总量压缩收缩，比值不可跨实验比较）。
 */
export type ToolTransport = 'functions' | 'tf-text' | 'host-native' | 'ptc' | 'plan';

export interface RequestRecord {
  seq: number;
  kind: 'request';
  turn: number;
  step: number;
  provider: string;
  model: string;
  transport?: ToolTransport;
  transportReason?: string;
  level: BudgetLevel;
  stableHash: string;
  renderHash: string;
  injectionBlocks: number;
  prefixTokensEst?: number;
  providerInputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  resetSeq?: number;
  resetCause?: string;
  feedbackBytes?: { full: number; dedup: number; handle: number };
}

export type DriverRecord =
  | RequestRecord
  | { seq: number; kind: 'usage'; turn: number; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  | { seq: number; kind: 'command'; id: string; name: string; status: 'pending' | 'dispatched' | 'ok' | 'failed' | 'rejected'; detail?: string; handle?: string; infoGain?: string }
  | { seq: number; kind: 'malformed'; raw: string; reason: string }
  | { seq: number; kind: 'truncated'; raw: string; reason: string }
  | { seq: number; kind: 'cycle'; cycle: readonly string[] }
  | { seq: number; kind: 'final'; summary?: string }
  | { seq: number; kind: 'fault'; fault: string; detail?: string }
  | { seq: number; kind: 'observation'; handle: string | null; key: string; infoGain: string; reason: string }
  /** 0.5.0（§8.6）：cache-reset 事件——cause / contextTokens / estimatedColdCost */
  | { seq: number; kind: 'cache-reset'; cause: string; contextTokens: number; estimatedColdCost: number }
  /** K2 沙箱事实记账（tf-code 每次运行一条；宿主未报告的字段缺省） */
  | { seq: number; kind: 'sandbox'; cmdId: string; mode?: string; enforcement?: string; denied: boolean }
  | { seq: number; kind: 'plan'; revision: number; open: number; total: number }
  | { seq: number; kind: 'turn-end'; reason: TurnEndReason };

/** plugin record 通道（真实宿主）。类型语法 plugin:tf-agent/<record>（dsh-session types.d.ts:527）。 */
export type TfAgentRecordType =
  | 'plugin:tf-agent/command'
  | 'plugin:tf-agent/final'
  | 'plugin:tf-agent/fault'
  | 'plugin:tf-agent/step'
  | 'plugin:tf-agent/plan'
  | 'plugin:tf-agent/intent'
  | 'plugin:tf-agent/surface'
  | 'plugin:tf-agent/cache'
  | 'plugin:tf-agent/dispatch'
  | 'plugin:tf-agent/batch'
  | 'plugin:tf-agent/prefetch'
  | 'plugin:tf-agent/change'
  | 'plugin:tf-agent/code'
  | 'plugin:tf-agent/compaction'
  | 'plugin:tf-agent/context'
  | 'plugin:tf-agent/note';

export interface LedgerSink {
  record(type: TfAgentRecordType, data: unknown): void;
}

export type BudgetLevel = 'normal';
