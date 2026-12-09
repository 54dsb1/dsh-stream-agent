// kernel/limits.ts —— 用户自定义行为上限（0.5.2）
//
// 设计前提（用户要求）：**插件不预设任何行为上限**。轮数上限、上下文 token 上限、
// 取回预算、压缩保留、换基次数、重入次数、tf-code 配额等"会截断/终止工作"的数值，
// 一律由用户显式定义；未定义 = 不限制（0）。
//
// 为什么不是"给一组更宽松的默认值"：任何默认值都是插件替用户决定"干到哪算够"，
// 在长任务上必然表现为"任务干到一半被硬杀"（0.4.x 真机 session-7fbfef8f/2079562e）。
// 因此这里只有两档语义：
//   · `0` = 不限制（该项不生效；压缩类阈值不触发，配额类不拦截）；
//   · `> 0` = 用户设定的硬上限。
//
// 三层来源（优先级由低到高，后层覆盖前层）：
//   参考档位（用户显式启用时） → control.json 的 limits → 装配显式 config.limits。
// 环境变量 `STREAM_AGENT_LIMITS="maxSteps=40;maxInputTokens=48000"` 插在
// control.json 之前（便于一次性试跑，不写盘）。
//
// 内核层纪律：纯函数、零 IO、无框架依赖。

/** 行为上限的键集合（全部可配；未列出的数值不是"行为上限"，见 §调度常量）。 */
export const LIMIT_KEYS = [
  // —— 预算（N/C 双旋钮）——
  'maxSteps',
  'maxInputTokens',
  'observeBudgetTokens',
  // —— 取回与回灌 ——
  'peekBudgetChars',
  'peekAnchorEvery',
  'maxReadChars',
  'readFeedbackLimit',
  'readFeedbackBudgetPerRequest',
  'codeValueInjectLimit',
  'nativeResultLimit',
  'toolResultChars',
  // —— 压缩 ——
  'keepRecent',
  'maxSummaryChars',
  'segmentMaxChars',
  'effectElisionKeepRecent',
  // 0.6.4：压缩水位（百分比；高/低都设 = fixed 模式，便于面板/CLI 调频）
  'compactionHighPercent',
  'compactionLowPercent',
  // —— 换基与重入 ——
  'maxRebasesPerTurn',
  'maxRebasesPerSession',
  'maxReentries',
  'stallReentries',
  'closeOutRequests',
  // —— 并行与执行 ——
  'maxParallelToolCalls',
  'maxParallelBindings',
  // —— 传输（wire；xuxiang-thinkflow 出厂预设为默认，用户可随时覆盖）——
  'maxTokens',
  'thinkingBudget',
  'streamUsage',
  'maxRetries',
  'retryBackoffMs',
  // —— tf-code 配额（PTC 对齐：默认交给宿主，用户可收紧）——
  'codeMaxSubcalls',
  'codeMaxOutputBytes',
  'codeMaxWallMs',
] as const;

export type LimitKey = (typeof LIMIT_KEYS)[number];

export type LimitUnit = 'count' | 'tokens' | 'chars' | 'bytes' | 'ms';

export interface LimitSpec {
  key: LimitKey;
  unit: LimitUnit;
  /** 分组（CLI/控制栏按组展示） */
  group: 'budget' | 'retrieval' | 'compaction' | 'rebase' | 'execution' | 'transport' | 'code';
  zh: string;
  en: string;
  /** 历史字段别名（读旧配置时归一） */
  aliases?: readonly string[];
}

export const LIMIT_SPECS: readonly LimitSpec[] = [
  { key: 'maxSteps', unit: 'count', group: 'budget', zh: '单任务请求数上限（轮数）', en: 'Max requests per task (rounds)' },
  { key: 'maxInputTokens', unit: 'tokens', group: 'budget', zh: '单请求上下文上限（触顶压缩）', en: 'Max input tokens per request (compacts)' },
  { key: 'observeBudgetTokens', unit: 'tokens', group: 'budget', zh: '预算观测阈值（只告警）', en: 'Observed budget threshold (warn only)' },
  { key: 'peekBudgetChars', unit: 'chars', group: 'retrieval', zh: '每回合取回字符上限', en: 'Retrieval chars per turn' },
  // 0.6.0（PE-2）：行锚间隔（行）。未设 = 200（0.5.0 默认行为不变）；100 = 更密的锚。
  { key: 'peekAnchorEvery', unit: 'count', group: 'retrieval', zh: '索引行锚间隔（行，未设 = 200）', en: 'Read-index anchor spacing (lines; unset = 200)' },
  { key: 'maxReadChars', unit: 'chars', group: 'retrieval', zh: '单次读取字符上限', en: 'Chars per read' },
  { key: 'readFeedbackLimit', unit: 'chars', group: 'retrieval', zh: '回灌截断（0 = 不截断）', en: 'Feedback truncation (0 = none)' },
  { key: 'readFeedbackBudgetPerRequest', unit: 'chars', group: 'retrieval', zh: '单请求回灌预算', en: 'Per-request feedback budget' },
  { key: 'codeValueInjectLimit', unit: 'chars', group: 'retrieval', zh: 'tf-code 结果注入上限', en: 'tf-code value inject cap' },
  { key: 'nativeResultLimit', unit: 'chars', group: 'retrieval', zh: '原生工具结果注入上限', en: 'Native tool result cap' },
  { key: 'toolResultChars', unit: 'chars', group: 'retrieval', zh: '任意工具结果注入上限（0 = 不截断）', en: 'Tool result inject cap (0 = none)' },
  { key: 'keepRecent', unit: 'count', group: 'compaction', zh: '压缩保留最近条数', en: 'Kept recent messages when compacting' },
  { key: 'maxSummaryChars', unit: 'chars', group: 'compaction', zh: '摘要总长上限', en: 'Summary length cap' },
  { key: 'segmentMaxChars', unit: 'chars', group: 'compaction', zh: '段投影字符上限', en: 'Segment projection cap' },
  { key: 'effectElisionKeepRecent', unit: 'count', group: 'compaction', zh: '效果折叠保留最近条数', en: 'Effects kept unfolded' },
  { key: 'compactionHighPercent', unit: 'count', group: 'compaction', zh: '压缩高水位（百分比 0–100；任一项显式即 fixed）', en: 'Compaction high watermark (%)' },
  { key: 'compactionLowPercent', unit: 'count', group: 'compaction', zh: '压缩低水位（百分比 0–100）', en: 'Compaction low watermark (%)' },
  { key: 'maxRebasesPerTurn', unit: 'count', group: 'rebase', zh: '每回合换基上限', en: 'Rebases per turn' },
  { key: 'maxRebasesPerSession', unit: 'count', group: 'rebase', zh: '每会话换基上限', en: 'Rebases per session' },
  { key: 'maxReentries', unit: 'count', group: 'rebase', zh: '重入上限', en: 'Max re-entries' },
  { key: 'stallReentries', unit: 'count', group: 'rebase', zh: '停滞重入上限（未设 = 不限制）', en: 'Stall re-entries (unset = no cap)' },
  { key: 'closeOutRequests', unit: 'count', group: 'rebase', zh: '收束期请求数（未设 = 按事由去重）', en: 'Close-out requests (unset = dedup by reason)' },
  { key: 'maxParallelToolCalls', unit: 'count', group: 'execution', zh: '同批工具并行度', en: 'Parallel tool calls' },
  { key: 'maxParallelBindings', unit: 'count', group: 'execution', zh: 'tf-code 绑定并行度（未设 = 跟随宿主）', en: 'Parallel PTC bindings (unset = host default)' },
  { key: 'maxTokens', unit: 'tokens', group: 'transport', zh: '输出预算 max_tokens（0 = 委托给 provider）', en: 'Output budget max_tokens (0 = provider default)' },
  { key: 'thinkingBudget', unit: 'tokens', group: 'transport', zh: '思考预算 budget_tokens（0 = 关闭；≥1024 才生效）', en: 'Thinking budget_tokens (0 = off; ≥1024 to enable)' },
  { key: 'streamUsage', unit: 'count', group: 'transport', zh: 'stream_options.include_usage（0 = 关 1 = 开）', en: 'stream_options.include_usage (0 = off 1 = on)' },
  { key: 'maxRetries', unit: 'count', group: 'transport', zh: '请求建立重试次数（0 = 不重试）', en: 'Request setup retries (0 = no retry)' },
  { key: 'retryBackoffMs', unit: 'ms', group: 'transport', zh: '重试退避（毫秒）', en: 'Retry backoff (ms)' },
  { key: 'codeMaxSubcalls', unit: 'count', group: 'code', zh: 'tf-code 子调用次数上限', en: 'tf-code subcall cap' },
  { key: 'codeMaxOutputBytes', unit: 'bytes', group: 'code', zh: 'tf-code 输出字节上限', en: 'tf-code output bytes cap' },
  { key: 'codeMaxWallMs', unit: 'ms', group: 'code', zh: 'tf-code 墙钟上限（毫秒）', en: 'tf-code wall clock cap (ms)' },
];

const SPEC_BY_KEY = new Map<string, LimitSpec>();
for (const spec of LIMIT_SPECS) {
  SPEC_BY_KEY.set(spec.key, spec);
  for (const alias of spec.aliases ?? []) SPEC_BY_KEY.set(alias, spec);
}

/** 历史字段/口语写法 → 规范键（复用 LoopEntryConfig 的旧名）。 */
const LIMIT_ALIASES: Readonly<Record<string, LimitKey>> = {
  maxRequests: 'maxSteps',
  budgetTokens: 'observeBudgetTokens',
  maxRebases: 'maxRebasesPerSession',
  peekBudget: 'peekBudgetChars',
  maxSubcalls: 'codeMaxSubcalls',
  maxOutputBytes: 'codeMaxOutputBytes',
  maxWallMs: 'codeMaxWallMs',
};

export function limitSpecOf(key: string): LimitSpec | undefined {
  return SPEC_BY_KEY.get(key);
}

export function isLimitKey(value: unknown): value is LimitKey {
  return typeof value === 'string' && LIMIT_SPECS.some((s) => s.key === value);
}

/** 用户显式设定的上限集合（缺省键 = 用户未定义 = 不限制）。 */
export type LimitValues = Partial<Record<LimitKey, number>>;

export interface LimitSanitizeResult {
  values: LimitValues;
  warnings: string[];
}

/**
 * 校验并归一一份用户输入：接受对象（control.json / config）或字符串
 * （`"a=1;b=2"`）。未知键、非数值、负数一律丢弃并给出告警——绝不静默。
 */
export function sanitizeLimitPatch(input: unknown, source = 'limits'): LimitSanitizeResult {
  const values: LimitValues = {};
  const warnings: string[] = [];
  const assign = (rawKey: string, rawValue: unknown): void => {
    const key = (LIMIT_ALIASES[rawKey] ?? rawKey) as LimitKey;
    const spec = limitSpecOf(key);
    if (spec === undefined) {
      warnings.push(`${source}: 未知上限键 "${rawKey}"（已忽略；可用键见 dsh-stream-agent limits）`);
      return;
    }
    const num = typeof rawValue === 'number'
      ? rawValue
      : typeof rawValue === 'string' && rawValue.trim() !== ''
        ? Number(rawValue.trim())
        : Number.NaN;
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      warnings.push(`${source}: ${spec.key} 的值 ${JSON.stringify(rawValue)} 非法（需 ≥0 的整数；0 = 不限制），已忽略`);
      return;
    }
    values[spec.key] = num;
  };
  if (input === undefined || input === null) return { values, warnings };
  if (typeof input === 'string') {
    for (const chunk of input.split(/[;\n,]/)) {
      const trimmed = chunk.trim();
      if (trimmed === '') continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        warnings.push(`${source}: 无法解析 "${trimmed}"（应为 key=value），已忽略`);
        continue;
      }
      assign(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1));
    }
    return { values, warnings };
  }
  if (typeof input !== 'object') {
    warnings.push(`${source}: 期望对象或 "k=v;k=v" 字符串，实际是 ${typeof input}，已忽略`);
    return { values, warnings };
  }
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    assign(key, value);
  }
  return { values, warnings };
}

/** 合并多层（后层覆盖前层；后层的显式 0 也算覆盖）。 */
export function mergeLimits(...layers: ReadonlyArray<LimitValues | undefined>): LimitValues {
  const merged: LimitValues = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const spec of LIMIT_SPECS) {
      const value = layer[spec.key];
      if (typeof value === 'number') merged[spec.key] = value;
    }
  }
  return merged;
}

/** 读取生效值：未定义 → 0（不限制）。 */
export function limitOf(values: LimitValues | undefined, key: LimitKey): number {
  const value = values?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 是否用户显式设过（0 也算显式：用户明确选择"不限制"）。 */
export function hasLimit(values: LimitValues | undefined, key: LimitKey): boolean {
  return typeof values?.[key] === 'number';
}

/**
 * 三项派生规则（只在用户未显式定义时使用，且只做"同一份用户意图"的换算，
 * 不引入新上限）：
 *   · stallReentries 缺省 = maxReentries（用户只设一个就够）；
 *   · codeMaxWallMs 缺省 = 宿主 PTC runtime.timeout.maxMs（跟随宿主，不预设）。
 */
export function deriveLimits(values: LimitValues, hostMaxWallMs?: number): LimitValues {
  const out: LimitValues = { ...values };
  if (out.stallReentries === undefined && out.maxReentries !== undefined) out.stallReentries = out.maxReentries;
  if (out.codeMaxWallMs === undefined && hostMaxWallMs !== undefined && Number.isFinite(hostMaxWallMs) && hostMaxWallMs > 0) {
    out.codeMaxWallMs = Math.floor(hostMaxWallMs);
  }
  return out;
}

export interface LimitParseResult {
  patch: LimitValues;
  errors: string[];
}

/** CLI 参数解析：`['maxSteps=40', 'codeMaxWallMs=0']` → patch。 */
export function parseLimitAssignments(args: readonly string[]): LimitParseResult {
  const patch: LimitValues = {};
  const errors: string[] = [];
  for (const arg of args) {
    const eq = arg.indexOf('=');
    if (eq <= 0) {
      errors.push(`无法解析 "${arg}"（应为 key=value）`);
      continue;
    }
    const key = arg.slice(0, eq).trim();
    const raw = arg.slice(eq + 1).trim();
    const parsed = sanitizeLimitPatch({ [key]: raw }, 'cli');
    errors.push(...parsed.warnings);
    Object.assign(patch, parsed.values);
  }
  return { patch, errors };
}

/** 数值展示：`0` 的语义按键解释（传输组 0 = 关闭/委托，不是"不限制"）。 */
const ZERO_LABELS: Partial<Record<LimitKey, string>> = {
  maxTokens: '委托 provider',
  thinkingBudget: '关闭',
  streamUsage: '关闭',
  maxRetries: '不重试',
  retryBackoffMs: '0ms',
  maxInputTokens: '不压缩',
  maxRebasesPerTurn: '禁止换基',
  maxRebasesPerSession: '禁止换基',
  // 0.6.0 审查 P2：这两个键运行期 `pick(...) || default`，0 不是“不限制”而是回默认。
  maxParallelToolCalls: '默认 3',
  peekAnchorEvery: '默认 200',
};

export function formatLimitValue(key: LimitKey, value: number | undefined): string {
  const spec = limitSpecOf(key);
  const unit = spec?.unit ?? 'count';
  if (value === undefined) return '—';
  if (value === 0) return ZERO_LABELS[key] ?? '不限制';
  // 负数只出现在展示默认（maxRebases* = -1）；sanitize 不接受用户输入负数。
  if (value < 0) return '不限制';
  if (unit === 'ms') return value >= 60_000 ? `${Math.round(value / 1000)}s` : `${value}ms`;
  if (unit === 'bytes') return value >= 1024 * 1024 ? `${Math.round(value / (1024 * 1024))}MiB` : `${Math.round(value / 1024)}KiB`;
  if (unit === 'tokens') return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
  if (unit === 'chars') return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
  return String(value);
}

/** 一行摘要（控制栏/状态面/`limits` 子命令共用同一份投影）。 */
export function formatLimitsLine(values: LimitValues | undefined, lang: 'zh' | 'en' = 'zh'): string {
  const parts: string[] = [];
  const pick = (key: LimitKey, label: string): void => {
    const raw = values?.[key];
    const shown = raw === undefined ? (lang === 'zh' ? '未设' : 'unset') : formatLimitValue(key, raw);
    parts.push(`${label} ${shown}`);
  };
  pick('maxSteps', lang === 'zh' ? '轮数' : 'rounds');
  pick('maxInputTokens', lang === 'zh' ? '上下文' : 'context');
  pick('peekBudgetChars', lang === 'zh' ? '取回' : 'peek');
  return parts.join(' · ');
}

/**
 * 面板/CLI 展示用的"未设时实际生效值"（只用于展示，不参与 resolve）。
 * thinkflow 对齐层之外的插件内置数值默认：`peekAnchorEvery` 未设 = 200、
 * `maxParallelToolCalls` 未设 = 3（调度常量）。0/undefined 一律表示"不限制"。
 */
const LIMIT_DISPLAY_DEFAULTS: Partial<Record<LimitKey, number>> = {
  peekAnchorEvery: 200,
  maxParallelToolCalls: 3,
  // 运行期默认 -1 = 不限制（与 drivers 的 cfg.maxRebases* 初值一致；0 是"禁止换基"）。
  maxRebasesPerTurn: -1,
  maxRebasesPerSession: -1,
  // 未设 = 不限制（运行时 0）。
  stallReentries: 0,
};

/**
 * 无数字默认、但语义不是"0 = 不限制"的键，给一条可读注记。
 * （面板必须能解释"留空时到底跟随谁/是几"，不能显示 0 就算完。）
 */
const LIMIT_NOTES: Partial<Record<LimitKey, { zh: string; en: string }>> = {
  maxParallelBindings: {
    zh: '未设 = 跟随宿主 maxParallelSubCalls（宿主默认 10）',
    en: 'unset = host maxParallelSubCalls (host default 10)',
  },
  codeMaxSubcalls: { zh: '未设 = 交给宿主 maxPendingCalls（默认 128）', en: 'unset = host maxPendingCalls (default 128)' },
  codeMaxOutputBytes: { zh: '未设 = 交给宿主（默认 64 MiB）', en: 'unset = host (default 64 MiB)' },
  codeMaxWallMs: { zh: '未设 = 跟随宿主 runtime.timeout.maxMs（宿主上限 600000）', en: 'unset = host runtime.timeout.maxMs (cap 600000)' },
  closeOutRequests: { zh: '未设 = 按撞墙事由去重（不是 0 次）', en: 'unset = dedup by wall reason (not zero)' },
  stallReentries: { zh: '未设 = 不限制（有产出即清零）', en: 'unset = unlimited (any productive step resets)' },
  maxRebasesPerTurn: { zh: '未设 = 不限制；0 = 本回合禁止换基', en: 'unset = unlimited; 0 = no rebase this turn' },
  maxRebasesPerSession: { zh: '未设 = 不限制；0 = 本会话禁止换基', en: 'unset = unlimited; 0 = no rebase this session' },
  maxSteps: { zh: '未设/0 = 不限制', en: 'unset/0 = unlimited' },
  maxInputTokens: { zh: '未设/0 = 不压缩（仅观测）', en: 'unset/0 = no compaction (observe only)' },
};

export function defaultLimitValue(key: LimitKey): number | undefined {
  return THINKFLOW_ALIGNED_LIMITS[key] ?? LIMIT_DISPLAY_DEFAULTS[key];
}

export function limitNote(key: LimitKey, lang: 'zh' | 'en' = 'zh'): string | null {
  return LIMIT_NOTES[key]?.[lang] ?? null;
}

/**
 * 结构化投影（CLI --json / 控制页 / 台账）。
 *
 * 0.6.0（面板显式化）：除用户值外同时给出 `default`（未设时实际生效值）、
 * `effective`（三层合并后的生效值）与 `note`（无数字默认的语义说明）。
 * 控制面板据此把"留空 = 默认值"变成**显式可见的默认值**（输入框 placeholder +
 * 默认值/生效值行），用户不用去翻文档才知道留空等于多少。
 * `value` 仍是用户层原样（undefined = 未定义，0 = 显式不限制）——写回语义不变。
 */
export function publicLimitCatalog(
  values: LimitValues | undefined,
  options?: { defaults?: LimitValues; effective?: LimitValues },
) {
  const defaults = options?.defaults ?? THINKFLOW_ALIGNED_LIMITS;
  const effective = options?.effective;
  return LIMIT_SPECS.map((spec) => ({
    key: spec.key,
    unit: spec.unit,
    group: spec.group,
    label: { zh: spec.zh, en: spec.en },
    /** undefined = 用户未定义（不限制）；0 = 用户显式选择不限制 */
    value: values?.[spec.key],
    configured: values?.[spec.key] !== undefined,
    /** 未设时实际生效值：对齐层 > 插件展示默认 > 0。 */
    default: defaults[spec.key] ?? LIMIT_DISPLAY_DEFAULTS[spec.key],
    /** 三层合并后的生效值（含默认层；undefined 与 0 都表示不限制）。 */
    effective: effective?.[spec.key] ?? defaults[spec.key] ?? LIMIT_DISPLAY_DEFAULTS[spec.key],
    /** 无数字默认/需要解释的键给一条注记（无则 null）。 */
    note: LIMIT_NOTES[spec.key] ?? null,
  }));
}

// ---------------------------------------------------------------------------
// thinkflow 对齐默认层：插件自带的唯一默认数值面。
//
// 来源 = xuxiang-thinkflow 出厂预设（config.example.json / provider.py），逐项映射：
//   · keepRecent: 30        ← compaction.keep_recent_messages: 30
//   · maxSummaryChars: 16000 ← compaction.max_summary_chars: 16000
//   · maxReadChars: 200000  ← max_read_chars: 200000
//   · maxReentries: 8       ← max_auto_continues: 8（stallReentries 由 deriveLimits 跟随）
//   —— wire 传输面（provider.py ProviderConfig / output_budget_options / openai_thinking_options）：
//   · maxTokens: 0          ← max_tokens: null（0 = 委托给 provider，不发 max_tokens 字段）
//   · thinkingBudget: 0     ← thinking_budget: 0（思考关闭；>0 时按 provider 语义组装 thinking 字段）
//   · streamUsage: 0        ← stream_options_include_usage: false
//   · maxRetries: 2         ← max_retries: 2
//   · retryBackoffMs: 1000  ← retry_backoff_seconds: 1
//
// 两个刻意的"不对齐"：
//   · **没有 maxSteps**——轮数上限一律不预设（0 = 不限制）；thinkflow 的
//     max_run_turns=40 只作用于一次性 run 命令，不进本插件默认面。
//   · **没有 maxInputTokens**——thinkflow 的 compaction.max_input_tokens=0（token
//     口径压缩关闭），本插件的压缩由 keepRecent/maxSummaryChars 字符口径承担。
//
// 层级：THINKFLOW_ALIGNED_LIMITS（本层）→ control.json 的 limits → 环境变量 →
// 装配 config.limits（后层覆盖前层）。用户显式写 0 = 主动选择"不限制"，同样压过本层。
// 传输五键随时可在控制面板 / `limits --set` / 装配里改——thinkflow 预设只是默认，不是锁。
// ---------------------------------------------------------------------------

export const THINKFLOW_ALIGNED_LIMITS: LimitValues = {
  keepRecent: 30,
  // P1-1（对齐 dsh-flash-presets 0.3.4 tool-result-pruner 8192/4096/1024）：非文件读取类工具
  // 结果（tf-bash / tf-grep / tf-glob / tf-call …）的注入上限。之前这类结果全量进上下文，
  // 单次 bash 跑测试就能灌进几十 KB，靠压缩事后补救。原文仍在句柄里，tf-peek 可取回。
  toolResultChars: 8_192,
  maxSummaryChars: 16_000,
  maxReadChars: 200_000,
  maxReentries: 8,
  maxTokens: 0,
  thinkingBudget: 0,
  streamUsage: 0,
  maxRetries: 2,
  retryBackoffMs: 1_000,
};
