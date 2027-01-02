// Typed entry options and input validation.
import type { CompactAggressiveness } from '../kernel/compaction.ts';
import type { ChannelId, TierId } from '../kernel/modes.ts';
import {
  PROTOCOL_SECTION_IDS, asProtocolLevel, type ProtocolLevel, type ProtocolSectionId,
} from '../kernel/protocol.ts';
import type { CodeQuota } from './ptc-bridge.ts';
import type { DriverPorts, StreamDriverConfig } from './stream-contracts.ts';
import type { ToolMapping } from './tool-mapping.ts';
import type { SurfacePolicy, SurfaceProfile } from './tool-surface.ts';

// ---------------------------------------------------------------------------
// ⑤ apply —— Cordis 函数插件入口（生产 preset 挂载；F1 路线接管）
// ---------------------------------------------------------------------------
export interface LoopEntryConfig {
  /** Local task checkpoints, explicit project memory and tracked file changes. */
  continuity?: boolean;
  dependencyRecall?: boolean;
  /** P0-3：只读工具的并发安全标记（默认开）。宿主调度器只认 `isConcurrencySafe === true`，
   *  而 dsh-tool-fs-search 未声明 → glob/grep 名义并行、实际串行。这里在调度决策点补标记；
   *  targets 缺省 ['glob','grep']，enabled:false 为回退点（保持宿主原判）。 */
  toolConcurrency?: { enabled?: boolean; targets?: string[] };
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  /**
   * 0.5.2：用户定义的行为上限（**不预设**）。未出现的键 = 不限制（0）。
   * 优先级：本字段 > 环境变量 `STREAM_AGENT_LIMITS` > control.json 的 limits。
   * 例：`limits: { maxSteps: 40, maxInputTokens: 48000, codeMaxWallMs: 600000 }`
   */
  limits?: unknown;
  /** 0.5.2：按执行通道覆盖（"各个模式"各自的轮数/token 上限）。 */
  limitsByChannel?: Partial<Record<ChannelId, unknown>>;
  /** 0.5.2：按上下文档位覆盖。 */
  limitsByTier?: Partial<Record<TierId, unknown>>;
  maxParallelToolCalls?: number;
  maxReentries?: number;
  streamIdleTimeoutMs?: number;
  streamFirstTokenTimeoutMs?: number;
  // b 通道 PTC 对齐（第 2 轮）：宿主注入的两个解析/释放端口（缺省 = 不启用对应能力）。
  /** tf-code sandbox=策略名 → 宿主 SandboxExecutionPolicy 对象（插件不自行构造策略）。 */
  resolveSandboxPolicy?: (name?: string) => unknown;
  /** tf-code state=... release=true 的宿主释放（async）；缺省时从 ptcRuntime.release 桥接。 */
  ptcRuntimeRelease?: (owner: object) => Promise<void>;
  /** 0.5.3：tf-code sandbox_permissions 单次提权审批（缺省 = 不支持，命令 fail-closed）。 */
  approveEscalation?: (
    request: { requestedMode: string; justification: string; effectiveMode: string; subject: 'program' },
    context: { agent?: unknown; callId: string; toolName: string; signal: AbortSignal },
  ) => Promise<string>;
  projectDir?: string;
  observationMaxChars?: number;
  revisionFacts?: DriverPorts['revisionFacts'];
  revisionGuard?: boolean;
  // ---- 0.5.0 两轴（§4.2）----
  /** 执行通道：'standard'（默认）/ 'code'。缺省读 control.json；旧 mode 值走别名映射。 */
  channel?: string;
  /** 上下文档位：'light' / 'standard'（默认）/ 'deep'——只改数值。旧 mode 值走别名映射。 */
  tier?: string;
  /** 0.6.4：三模式（a 精简 / b 复核 / c PTC兼容）。 */
  mode?: string;
  /** 0.6.4：复核层开关。 */
  review?: boolean;
  /** 0.6.4：压缩水位标量（面板可调；宿主合并不会丢）。 */
  compactionHighWater?: number;
  compactionLowWater?: number;
  compactionMode?: 'feedback' | 'fixed';
  /** 单任务请求数上限（N 上限；缺省档位值）。0 = 无上限。 */
  maxSteps?: number;
  stallReentries?: number;
  toolsHint?: 'auto' | boolean;
  /** 单请求上下文上限（C 上限，token 估算；缺省档位值）。0 = 不压缩。装配级不可逾越上限。 */
  maxInputTokens?: number;
  /** 压缩强度（档位默认；可显式覆盖） */
  compactAggressiveness?: CompactAggressiveness;
  /** 0.5.4 调整批次 / 0.6.0：压缩水位（两层暴露：本项与 StreamDriverConfig.compaction）。
   *  默认 `mode: 'feedback'`，校准估算，持续高占用时提前压缩。
   *  显式写 highWater/lowWater 且未写 mode → `fixed`（旧语义逐字节兼容）。
   *  须 0 < low < high ≤ 1，非法回默认 + 告警。 */
  compaction?: { mode?: 'feedback' | 'fixed'; highWater?: number; lowWater?: number };
  /** 压缩保留最近条数（档位默认） */
  keepRecent?: number;
  /** 摘要总长上限（字符，档位默认） */
  maxSummaryChars?: number;
  /** 每回合取回字符上限（档位默认；0 = 不限制） */
  peekBudgetChars?: number;
  /** 效果压缩（默认 true；false = 保留程序全文——§12.4 回退） */
  effectElision?: boolean;
  /** 最近 N 个效果不折叠（默认 3） */
  effectElisionKeepRecent?: number;
  /** 语义状态摘要一行注入（默认 true） */
  stateDigest?: boolean;
  /** 上下文压缩总开关（默认 true；false = 不压缩——§12.4 回退） */
  surfaceCompaction?: boolean;
  resultProjection?: StreamDriverConfig['resultProjection'];
  /** 0.6.0：上下文折叠总开关（压缩 + 效果折叠 + 段边界）。默认 true；
   *  false = 三者全停，超窗口由发送前预算明确拒绝，不静默截断。 */
  contextFold?: boolean;
  /** 0.6.0：前缀校验失败后是否在同一回合自动续跑（默认 true；每回合最多 2 次）。 */
  autoContinueOnPrefixFail?: boolean;
  /** 0.6.0 正式版：上下文"完全不处理"（默认 false；true = 压缩/折叠/段丢弃/去重/截断全停）。 */
  contextRaw?: boolean;
  /** 推理回传策略：'provider-required'（默认）/ 'drop-stale'（xuxiang 等价：回放状态不回传）。 */
  reasoningStrategy?: string;
  /** 思考形态（xuxiang: thinking_mode）：'disabled'（默认）/'enabled'/provider 特定 type。 */
  thinkingMode?: string;
  /** 0.6.0 正式版：允许读取疑似密钥文件（默认 false = 拒读，对齐 thinkflow security.py）。 */
  allowSensitivePaths?: boolean;
  /** 0.6.0 正式版：模型可见输出脱敏（默认 true；false = 回退点）。 */
  redactOutput?: boolean;
  /** 0.6.0 正式版：变更快照回执与守卫式回滚（tf-changes/tf-diff/tf-revert；默认 true）。 */
  changeReceipts?: boolean;
  /** 已投递 span 账本（默认 true；false = 无重复抑制——§12.4 回退） */
  spanLedger?: boolean;
  /** 0.5.4（P1）：工具三态分流。'auto'（默认）按 kernel/tool-flow.ts 分流；
   *  'barrier-all' = 全部按 barrier 处理（= 0.5.3 语义，逐字节等价的回退点）。
   *  失败不受影响：delayed 失败照常以 [tf-stream:error] 注入下一请求。 */
  toolFlow?: string;
  /** 0.5.4（P2）：批次反馈合并。默认 false（逐条观测块，逐字节 = P1）；
   *  true = 同批次同族成功结果合成一个 [tf-stream:observation … batch=…] 块。 */
  mergeBatchFeedback?: boolean;
  /** 0.5.4（P6）：声明式批量执行（tf-batch）。默认启用（maxOps 16 / maxItems 64 / head 40）；
   *  `enabled: false` = tf-batch 命令级失败并给出明确出路（回退点）。 */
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
  /** 0.5.4（P7a）：投机预取 + 置信门控（**默认关闭的实验特性**；默认零代码路径、逐字节现状）。
   *  显式 `{ enabled: true }` 开启：批次读落定时预取命中源文件的 import/require 目标
   *  （≤4 文件/批、单文件 ≤ maxCharsPerFile），模型下一消息声明读其中文件时直接取自缓存
   *  （省一次宿主工具执行）+ 下一请求尾部 <200 字符指针块；门控不命中零注入；投机失败
   *  静默（记 plugin:tf-agent/prefetch 台账，不进错误块）。 */
  speculativePrefetch?: {
    enabled?: boolean;
    maxFiles?: number;
    maxCharsPerFile?: number;
  };
  /** 0.5.4（P7b）：结果生命周期分层（默认 false = 与 P5 现状逐字节等价）。显式开启后，
   *  存活过 `coldAfterCompactions`（默认 2）次压缩边界的结果块在压缩边界内降冷为指针行
   *  （tf-peek 恒可取回原文）；未压缩请求的历史逐字节不变。 */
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
  /** 0.5.4-P8 批次二（H2-⑥）：内容寻址会话状态面（**0.6.0 起默认关**；显式
   *  `enabled:true` 才启用 expect_sha / tf-verify / 压缩边界内容状态块）。
   *  默认关的原因见 docs/cost-benefit-hash-prediction.md。 */
  contentIdentity?: { enabled?: boolean };
  /** 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（默认关；实验特性 opt-in）。 */
  toolIndexing?: { enabled?: boolean; maxChars?: number; maxDefs?: number };
  /** 0.5.4-P8 批次二（H2-⑩）：barrier 分支预写·形态 B（默认关；实验特性 opt-in）。 */
  branchPrewrite?: { enabled?: boolean };
  /** 0.5.4-P8 批次二（H2-⑨）：Folio L1 顺带笔记。0.5.4 调整批次：默认 **'auto'**——
   *  首次压缩前协议不追加、零捕获；首次压缩边界后（下一请求起）协议段与捕获自动开。
   *  true = 首次请求即开（既有语义）；false = 全程关（逐字节现状，回退点）。
   *  对象形态可按轴覆盖：{ enabled?, capture?: boolean | 'auto', section?: boolean | 'auto', keepRecent? }。 */
  noteLog?: 'auto' | boolean | { enabled?: boolean; capture?: boolean | 'auto'; section?: boolean | 'auto'; keepRecent?: number };
  /** 0.5.4-P8（H1-④）：瞬时失败重试墙（默认开 maxRetries 2；false = 逐字节现状）。
   *  瞬时类失败（超时/win32 文件锁/网络抖动）幂等读族波内重试；写族/barrier 不自动重试；
   *  tf-bash 仅显式 retry="N" 才重试。 */
  transientRetry?: { enabled?: boolean; maxRetries?: number };
  /** 0.5.4-P8（H1-②）：tf-code 内环（默认关；实验特性 opt-in）。开启后程序可用
   *  ctx.read/ctx.grep/ctx.glob 在沙箱内循环调用只读工具，只回投影结果（head 截断）；
   *  总步数/总读入字符硬上限；写族默认禁入。 */
  codeLoop?: { enabled?: boolean; maxCalls?: number; maxReadChars?: number; headLines?: number; allowWrite?: boolean; allowShell?: boolean };
  /** read 行锚索引（默认 true；false = 头部截断——§12.4 回退） */
  peekIndex?: boolean;
  /** 单次 read 返回上限（字符；缺省 32k，超出转索引） */
  maxReadChars?: number;
  /** 回灌侧单次 read 注入上限（字符；缺省 0 = 不截断；8000 = 0.4.x 行为） */
  readFeedbackLimit?: number;
  /** 前缀策略（§8.5）：'auto'（默认）/ 'rebase' / 'fail'（绝不换基——§12.4 回退） */
  prefixPolicy?: 'auto' | 'rebase' | 'fail';
  /** 允许自动换基的剩余预算倍率（默认 1.5） */
  rebaseBudgetRatio?: number;
  maxRebasesPerTurn?: number;
  maxRebasesPerSession?: number;
  /** 0.6.1/0.6.6（110 题归因 P0）：Windows 上 tf-bash 的宿主 shell 选择。
   *  `auto`（默认）= 工具面里有 `streambash`（本插件注册的真 Git Bash）就用它，否则保持
   *  宿主判定（pwsh / 明确 POSIX 的 bash）；`bash`/`pwsh`/`cmd`/`streambash` 强制指定；
   *  自定义 `toolMapping` 时按 custom 处理、不再改写工具名。 */
  shellTool?: 'auto' | 'bash' | 'pwsh' | 'cmd' | 'streambash';
  /** 自定义 tf-* → 宿主工具映射（设置后 shellTool 视为 custom）。 */
  toolMapping?: ToolMapping;
  /** 工具面策略（§6.3）：'reserved-only'（默认，第三方工具透传）/ 'profile'（0.4.x 行为，
   *  已弃用，仅回退演练——§12.4） */
  surfacePolicy?: string;
  /** profile 策略下的档位（'core' | 'standard' | 'full'；'off' 已删除——D2 修复） */
  toolSurface?: string;
  /** loop 接管优先级（默认 100；诊断展示用） */
  takeoverPriority?: number;
  /** setFactory 冲突处置：'degrade'（默认，转 sidecar）/ 'refuse'（抛错） */
  takeoverOnConflict?: 'degrade' | 'refuse';
  /** 代码通道来源（§5.2）：'auto'（默认，按探测）/ 'preset' / 'bridge'（显式绕过探测） */
  codeChannelSource?: 'auto' | 'preset' | 'bridge';
  /** 0.5.0（§6.4 C4）：配置键命名空间——具名写法 `streamAgent: { channel, tier, lang, ... }`。
   *  根级别键（channel/tier/lang/mode）保留一个 minor 作别名（0.6.0 移除根级歧义键）；
   *  命名空间键与根级键同时出现时，根级显式值优先（与"显式压过别名"一致）。 */
  streamAgent?: {
    channel?: string;
    tier?: string;
    lang?: string;
    /** 旧模式值别名（同根级 mode） */
    mode?: string;
  };
  /** 0.5.0（附录 A）：任务级便捷写法的会话级默认（{ maxSteps?, maxInputTokens? }）。
   *  null/缺省 = 用档位值；任务指令与 setBudget 可收窄（不可突破装配上限）。 */
  taskBudget?: { maxSteps?: number; maxInputTokens?: number } | null;
  /** Alias for observeBudgetTokens. Only affects telemetry. */
  budgetTokens?: number;
  /** 观测预算阈值（token；默认 60k；仅告警与报表——D7） */
  observeBudgetTokens?: number;
  nativeToolSchemas?: string;
  systemPrompt?: string;
  protocolText?: string;
  /** v0.4.1 不变量段：string = 整段替换；false = 整段不注入（省 242 字符；回退点） */
  invariants?: string | false;
  /** v0.4.1 协议档位：'full'（默认，0.4.0 原文逐字节 + 0.5.0 peek 段）| 'lean' | 'minimal'。
   *  显式 protocolText 压过本项。未知值归一 full 并告警。 */
  protocolLevel?: string;
  /** v0.4.1 段级增删（宽松表：未知段 id 告警丢弃，不阻断装载） */
  protocolSections?: Record<string, boolean>;
  /** v0.4.1 自定义追加：追加在协议末尾（call 段之后）进稳定前缀；不用抄默认文本 */
  protocolAppend?: string;
  /** 自写回验策略：'full'（0.5.1 默认）| 'receipt'（0.4.x 回退点）—— 见 StreamDriverConfig.selfReadFeedback */
  selfReadFeedback?: 'receipt' | 'full';
  /** tf-code 程序化通道（PTC 桥接）。0.5.0：由 channel='code' + 来源判定取代；
   *  显式 true 仍强制开启（0.4.x 装配兼容）。 */
  enableCode?: boolean;
  /** K5：tf-code 配额三项硬限制（maxSubcalls / maxOutputBytes / maxWallMs；缺省 DEFAULT_CODE_QUOTA） */
  codeQuota?: CodeQuota;
  /** F3：tf-code 结果完整注入上限（字符；缺省 DEFAULT_CODE_VALUE_INJECT_LIMIT，仅 opt-in 生效） */
  codeValueInjectLimit?: number;
  /** F4：原生 tool_call 结果单块注入上限（字符；缺省 DEFAULT_NATIVE_RESULT_LIMIT，
   *  仅声明 nativeToolSchemas 时生效） */
  nativeResultLimit?: number;
  /** P1-1：任意工具结果（非 tf-read）注入上限（字符；0 = 不截断，缺省取 limits 层 8192） */
  toolResultChars?: number;
  /** 0.5.4（P5）：结果落文档。超 `thresholdChars` 的工具结果写进 `<projectDir>/<dir>`，
   *  注入只给预览 + 指针（tf-read / tf-grep / tf-peek 按需取回）。默认 enabled；
   *  `enabled: false` = 回到头尾裁剪（回退点）；写失败自动降级并记 `result-store-failed`。 */
  resultStore?: {
    enabled?: boolean;
    dir?: string;
    thresholdChars?: number;
    previewLines?: number;
    previewChars?: number;
  };
  enablePlan?: boolean;
  /** F6：写前意图日志开关（默认 true；false = 不落盘、不做 resume 核对——回退点） */
  enableIntents?: boolean;
  /** F6：resume 时"有意图无回执"的策略：'halt'（默认，停机核对）/ 'ignore'（只告警不阻断） */
  resumeIntentPolicy?: 'halt' | 'ignore';
  /** F7：长会话段边界阈值（追加区字符数；0/负数关闭；缺省 DEFAULT_SEGMENT_MAX_CHARS） */
  segmentMaxChars?: number;
  /** tf-code 默认超时（毫秒）；缺省 = 宿主 provider 默认 */
  codeTimeoutMs?: number;
  /** v0.4.0 原生通道开关（默认 false——§15 默认文本；schema token 成本见 StreamDriverConfig.nativeTools） */
  nativeTools?: boolean;
  /** A mode function transport. Auto for DeepSeek V4, false for text protocol only. */
  functionTools?: boolean;
  /** Opt-in, scoped desktop PTC only. true enables explicit directives. 'adaptive' enables listing. 'native' uses only validated SDK lookups. */
  streamProbes?: boolean | 'adaptive' | 'native';
  /** Experimental PTC-only transport. Only explicit streaming StreamBash actions can run. */
  streamBashOnly?: boolean;
  /** Offer the Standard file/shell schemas over a scoped native PTC step. */
  programShortcuts?: boolean;
  /** v0.4.0 tf-call 通用调用通道（默认 true） */
  callCommand?: boolean;
  /** v0.4.0 toolSet 准入收紧（R5：beta 默认 false；P6 复跑后再默认开） */
  strictAdmission?: boolean;
  /** v0.4.0 模式切换（P4）：控制页/CLI 暴露 PresetRouter（空白会话三向切换；已开回合具名失败） */
  presetRouter?: boolean;
  /** 修复限制 3/4：宿主缺 storage/sessionPersistence/plugin record 模块时的本地文件持久化兜底
   *  （JSONL 会话日志 + 文件台账 + 本地 KvUnit）。默认开启；false = 维持 v0.1 内存降级行为。 */
  persistFallback?: boolean;
  /** 本地持久化状态根目录（缺省 env STREAM_AGENT_STATE_DIR → $DSH_HOME/stream-agent → ~/.dsh-stream-agent） */
  stateDir?: string;
  /** 控制栏语言：zh / en（只影响控制栏文案，不影响协议） */
  lang?: string;
  /** 接管自证：注册成功后向 stderr 打一行横幅（探针 A 实测 preset 激活对 CLI 静默，排障只能靠插件自证日志） */
  announceTakeover?: boolean;
}

/**
 * v0.4.0 → 0.5.0：装配 config 的工具面档位归一（未知值回 standard）。
 * 0.5.0 D2 修复：'off' 档**已删除**——它曾把第三方工具砍到完全不可达（§4.3）；
 * 工具面策略走 surfacePolicy（reserved-only 默认 = 透传），'off' 值由调用方告警。
 */
export function asSurfaceProfile(value: string | undefined): SurfaceProfile {
  return value === 'core' || value === 'standard' || value === 'full' ? value : 'standard';
}

/** 0.5.0：surfacePolicy 归一（'profile' 仅回退演练保留；未知值归一 reserved-only）。 */
export function asSurfacePolicy(value: string | undefined): SurfacePolicy {
  return value === 'profile' ? 'profile' : 'reserved-only';
}

/**
 * v0.4.1：装配 config 的段级增删表 → 类型化协议段配置。
 * 宽松键（拼写错误/前端字段）在这里告警并丢弃——不阻断装载，但绝不静默（红线 5）；
 * 驱动器构造期对非法值 fail-fast（composeProtocolText 抛错），所以必须在入口先洗净。
 */
export function sanitizeProtocolSections(
  value: Record<string, boolean> | undefined,
  warn?: (message: string) => void,
): Partial<Record<ProtocolSectionId, boolean>> | undefined {
  if (value === undefined) return undefined;
  const cleaned: Partial<Record<ProtocolSectionId, boolean>> = {};
  for (const [key, flag] of Object.entries(value)) {
    if ((PROTOCOL_SECTION_IDS as readonly string[]).includes(key) && typeof flag === 'boolean') {
      cleaned[key as ProtocolSectionId] = flag;
    } else {
      warn?.(`[stream-loop] protocolSections 未知段或非布尔值已忽略: ${key}=${String(flag)}（可用: ${PROTOCOL_SECTION_IDS.join(', ')}）`);
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/** v0.4.1：协议档位（字符串形态）归一 + 未知值告警（归一 full 是 fail-open，告警是红线 5）。 */
export function resolveProtocolLevel(value: string | undefined, warn?: (message: string) => void): ProtocolLevel {
  if (value === undefined) return 'full';
  const level = asProtocolLevel(value);
  if (level !== value) warn?.(`[stream-loop] protocolLevel 未知档位 "${value}"，归一为 full（可用: full|lean|minimal）`);
  return level;
}
