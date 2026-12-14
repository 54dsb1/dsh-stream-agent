// kernel/governor.ts —— 双旋钮预算治理（0.5.0 P3；计划书 §4.5）
//
// 控制变量由 1 个（累计 budgetTokens）改为 2 个正交上限（K4）：
//   · maxInputTokens（C 上限）：单请求上下文上限 → 触顶触发压缩（压缩旧段并记录 handle）；
//   · maxSteps（N 上限）：单任务请求数上限 → 触顶停止探索、注入收束指令要求 tf-final
//     （代码通道下为要求返回结果）。
// budgetTokens 降为**观测项**：超过阈值时写 warn 与报表，不改变执行行为（D7 修复：
// 缓存命中不再加速降级——缓存命中越好越早降级的方向性错误就此消除）。
// 上游 thinkflow 的分层与本节一致：C 管窗口（max_input_tokens）、N 管步数（max_run_turns）。
//
// 下限保护（§4.5.3 / R11）：任务级预算低于 3×前缀估算（estimatePromptTokens）时拒绝启动，
// 返回"至少需要 N"的明确提示——避免一个必然失败的任务烧掉整个前缀。
//
// 内核层纪律：纯函数、零 IO、无框架依赖。

import type { CompactAggressiveness } from './compaction.ts';

export interface GovernorLimits {
  /** 单请求上下文上限（token 估算；0 = 不压缩，仅观测）。 */
  maxInputTokens: number;
  /** 单任务请求数上限（0 = 无上限，仅观测）。 */
  maxSteps: number;
  /** 压缩强度：决定触发压缩的填充率阈值（仅 compaction 水位数缺省时的回落口径）。 */
  aggressiveness: CompactAggressiveness;
  /** 观测预算（token；0/undefined = 不告警）。超阈值写 warn 与报表，不改行为。 */
  budgetTokens?: number;
  /** 0.5.4 调整批次：压缩区间（用户可配；缺省 undefined = 沿用 aggressiveness 的旧口径）。 */
  compaction?: CompactionWatermarks;
}

// ---------------------------------------------------------------------------
// 0.5.4 调整批次：压缩区间（高水位触发 / 低水位停）
// ---------------------------------------------------------------------------

/**
 * 压缩水位模式（0.6.0）：
 *  - `feedback`（默认）：水位不写死，由**模型侧反馈**决定——
 *      · 静态 highWater 不再是压缩触发器（"高水位不压缩"）；
 *      · 高水位 = 已观测到的实际占用率 + 余量（usage 反馈学习），越界才压；
 *      · 低水位 = 上一次压缩后首个请求的实际占用率（压缩效果的反馈）；
 *      · 模型侧报告上下文溢出（context_length_exceeded / too many tokens 等）→ 立即压缩，
 *        并把高水位回退到溢出点之下（下次更早压）。
 *  - `fixed`：0.5.4 的固定区间语义（输入估算 ≥ highWater 触发，压到 ≤ lowWater 停）。
 *    显式给 highWater/lowWater 而未写 mode 时自动落到本模式（旧配置逐字节兼容）。
 */
export type CompactionMode = 'feedback' | 'fixed';

/**
 * 压缩区间（用户可配，暴露两层：StreamDriverConfig.compaction + 插件入口 LoopConfig.compaction）。
 *  - mode：`feedback`（默认）/ `fixed`；显式 highWater/lowWater 且未写 mode → `fixed`。
 *  - highWater：fixed 模式 = 触发阈值；feedback 模式 = **初始/上限参考值**（不直接触发，
 *    仅在还没有任何模型反馈时作为安全网参考，实际高水位由反馈学习）。
 *  - lowWater：fixed 模式 = 压缩目标；feedback 模式 = 初始目标（之后由压缩后实际占用率学习）。
 * 两值均须满足 0 < low < high ≤ 1；非法（low ≥ high / > 1 / 非数）回默认 + 告警。
 */
export interface CompactionWatermarks {
  mode?: CompactionMode;
  highWater: number;
  lowWater: number;
}

export const DEFAULT_COMPACTION_WATERMARKS: Readonly<CompactionWatermarks> = Object.freeze({
  mode: 'feedback',
  /** feedback 模式没有反馈前的安全网（约 95% 才压，避免硬溢出）。 */
  highWater: 0.95,
  lowWater: 0.25,
});

/** fixed 模式的旧默认区间（显式 highWater/lowWater 缺省时的回落值）。 */
export const FIXED_COMPACTION_WATERMARKS: Readonly<CompactionWatermarks> = Object.freeze({
  mode: 'fixed',
  highWater: 0.75,
  lowWater: 0.25,
});

export interface NormalizedCompaction {
  options: CompactionWatermarks;
  warnings: string[];
}

/**
 * 压缩区间配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警）。
 *
 * 模式判定（0.6.0）：
 *  - 未写 `mode` 且未写任何水位键 → `feedback`（新默认：水位由模型反馈决定）；
 *  - 未写 `mode` 但显式写了 highWater / lowWater → `fixed`（旧配置零迁移，逐字节兼容）；
 *  - 显式 `mode` 优先；非法 mode → 按上述规则推断 + 告警。
 * 非法水位值：fixed 模式回 `FIXED_COMPACTION_WATERMARKS`，feedback 模式回
 * `DEFAULT_COMPACTION_WATERMARKS`（安全网 0.95/0.25）。
 */
export function normalizeCompactionWatermarks(raw: unknown): NormalizedCompaction {
  const warnings: string[] = [];
  if (raw === undefined) return { options: { ...DEFAULT_COMPACTION_WATERMARKS }, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`compaction 必须是对象 { mode?, highWater?, lowWater? }，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认 ${DEFAULT_COMPACTION_WATERMARKS.mode} 模式处理`);
    return { options: { ...DEFAULT_COMPACTION_WATERMARKS }, warnings };
  }
  const src = raw as Record<string, unknown>;
  const explicitWatermarks = src['highWater'] !== undefined || src['lowWater'] !== undefined;
  let mode: CompactionMode;
  if (src['mode'] === 'feedback' || src['mode'] === 'fixed') {
    mode = src['mode'];
  } else {
    if (src['mode'] !== undefined) {
      warnings.push(`compaction.mode 必须是 'feedback' 或 'fixed'，实际 ${String(src['mode'])}；已按${explicitWatermarks ? ' fixed（显式水位键）' : '默认 feedback'}处理`);
    }
    mode = explicitWatermarks ? 'fixed' : 'feedback';
  }
  const base = mode === 'fixed' ? FIXED_COMPACTION_WATERMARKS : DEFAULT_COMPACTION_WATERMARKS;
  const read = (key: 'highWater' | 'lowWater'): number => {
    const v = src[key];
    if (v === undefined) return base[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
    warnings.push(`compaction.${key} 必须是 (0, 1] 之间的数，实际 ${String(v)}；已按${mode}模式默认 ${base[key]} 处理`);
    return base[key];
  };
  const out: CompactionWatermarks = { mode, highWater: read('highWater'), lowWater: read('lowWater') };
  if (!(out.lowWater < out.highWater)) {
    warnings.push(`compaction 必须满足 0 < lowWater < highWater ≤ 1，实际 lowWater=${out.lowWater} ≥ highWater=${out.highWater}；两值已回${mode}模式默认 ${base.lowWater}/${base.highWater}`);
    return { options: { ...base }, warnings };
  }
  return { options: out, warnings };
}

/** 触发压缩的填充率阈值（按 aggressiveness 分档）。 */
const COMPACT_TRIGGER_RATIO: Record<CompactAggressiveness, number> = {
  aggressive: 0.5,
  balanced: 0.7,
  conservative: 0.9,
};

export interface CompactDecision {
  compact: boolean;
  /** 当前估算 / maxInputTokens（maxInputTokens=0 时为 0）。 */
  fillRatio: number;
  /** 本档的触发阈值（被压缩的水位）。 */
  triggerRatio: number;
  /** 压缩目标：把估算压回该 token 数以下（低水位 × maxInputTokens；无 compaction 时沿用旧口径）。 */
  targetTokens: number;
  /** 生效的高水位（供台账/汇报核对）。 */
  highWater: number;
  /** 生效的低水位。 */
  lowWater: number;
  /** 生效模式（fixed = 固定区间；feedback = 模型反馈驱动）。 */
  mode?: CompactionMode;
  /** feedback 模式的判定依据（overflow = 模型报告溢出；feedback = usage 实测；estimate = 尚无反馈的安全网）。 */
  basedOn?: 'overflow' | 'feedback' | 'estimate';
  reason: string;
}

/**
 * 压缩判定（纯函数）：estimatedTokens ≥ highWater × maxInputTokens 时触发，
 * 压缩目标 = lowWater × maxInputTokens（0.5.4 调整批次：压缩区间用户可配，默认 0.75/0.25）。
 * 未配置 compaction 时沿用 aggressiveness 分档（0.5/0.7/0.9，目标 = 阈值 × 0.8）——
 * 兼容旧调用面与既有单测。
 * maxInputTokens = 0 → 永不压缩（回退点：`maxInputTokens` 取消 = 无上限仅观测）。
 */
export function shouldCompact(estimatedTokens: number, limits: GovernorLimits): CompactDecision {
  const maxInput = Math.max(0, limits.maxInputTokens);
  const legacyTrigger = COMPACT_TRIGGER_RATIO[limits.aggressiveness];
  const highWater = limits.compaction?.highWater ?? legacyTrigger;
  const lowWater = limits.compaction?.lowWater ?? legacyTrigger * 0.8;
  const triggerRatio = highWater;
  const fillRatio = maxInput > 0 ? estimatedTokens / maxInput : 0;
  const compact = maxInput > 0 && estimatedTokens >= Math.ceil(maxInput * triggerRatio);
  return {
    compact,
    fillRatio: Math.round(fillRatio * 1000) / 1000,
    triggerRatio,
    targetTokens: Math.floor(maxInput * lowWater),
    highWater,
    lowWater,
    mode: limits.compaction?.mode ?? 'fixed',
    basedOn: 'estimate',
    reason: compact
      ? `estimated ${estimatedTokens} tokens ≥ ${triggerRatio} × maxInputTokens ${maxInput}`
      : `estimated ${estimatedTokens} tokens below trigger ${Math.ceil(maxInput * triggerRatio)}`,
  };
}

// ---------------------------------------------------------------------------
// 0.6.0：模型反馈驱动水位（feedback 模式）
// ---------------------------------------------------------------------------

/** feedback 模式没有反馈前的安全网高水位（≈95% 才压，避免硬溢出）。 */
export const FEEDBACK_SAFETY_HIGH_WATER = 0.95;
/** feedback 模式无反馈时的初始低水位。 */
export const FEEDBACK_INITIAL_LOW_WATER = 0.25;
/** 实测占用率 → 高水位的余量（实际用到 60% → 高水位 70%，涨满 10 个百分点才压）。 */
export const FEEDBACK_HIGH_MARGIN = 0.1;
/** 模型报告溢出后，高水位回退到溢出点之下的幅度。 */
export const FEEDBACK_OVERFLOW_BACKOFF = 0.05;

/** 模型侧反馈状态（会话级；只由 usage / 溢出错误驱动，纯数据）。 */
export interface CompactionFeedbackState {
  /** 成功拿到 usage 的请求数。 */
  samples: number;
  /** 最近一次请求的实际 prompt token（未上报 = null）。 */
  lastPromptTokens: number | null;
  /** 最近一次请求发出前的本地估算（用于估算校准）。 */
  lastEstimateTokens: number | null;
  /** 最近一次实际占用率（promptTokens / maxInputTokens）。 */
  lastRatio: number | null;
  /** 历史最高实际占用率。 */
  maxRatio: number | null;
  /** 模型侧报告上下文溢出的次数。 */
  overflows: number;
  /** 最近一次请求报告了溢出，且尚未压缩 → 下一次装配立即压缩。 */
  overflowPending: boolean;
  /** 刚发生过压缩：下一次 usage 样本就是"压缩后实际占用率"（低水位的反馈源）。 */
  awaitingPostCompaction: boolean;
  /** 学习到的高水位（null = 尚无反馈）。 */
  highWater: number | null;
  /** 学习到的低水位（null = 尚无压缩后反馈）。 */
  lowWater: number | null;
  /** 水位 ratio 的分母（maxInputTokens）。分母变了 → 旧 ratio 失效，必须重学。 */
  ratioBasis: number | null;
}

export function createCompactionFeedback(): CompactionFeedbackState {
  return {
    samples: 0,
    lastPromptTokens: null,
    lastEstimateTokens: null,
    lastRatio: null,
    maxRatio: null,
    overflows: 0,
    overflowPending: false,
    awaitingPostCompaction: false,
    highWater: null,
    lowWater: null,
    ratioBasis: null,
  };
}

export interface CompactionUsageInput {
  /** 模型侧上报的实际 prompt token（input + cacheRead + cacheWrite）；未上报 = null。 */
  promptTokens: number | null;
  /** 本次请求发出前的本地估算（用于校准；未知 = null）。 */
  estimatedTokens: number | null;
  maxInputTokens: number;
  /** 模型/供应商是否明确报告了上下文溢出。 */
  overflow: boolean;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * 吸收一次模型侧反馈（纯函数）：
 *  - usage 可用：更新实测占用率；压缩后的首个样本 → 低水位 = 实际占用率；
 *    正常样本 → 高水位 = max(旧高水位, 实际占用率 + 余量)（上限 0.95）；
 *  - 溢出：overflowPending=true（下次装配强制压缩），高水位回退到溢出点之下；
 *  - 无 usage 但有溢出：保守回退 10 个百分点（不知道实际值，只能按经验后退）。
 */
export function observeCompactionUsage(
  state: CompactionFeedbackState,
  input: CompactionUsageInput,
): CompactionFeedbackState {
  const next: CompactionFeedbackState = { ...state };
  if (input.overflow) {
    next.overflows += 1;
    next.overflowPending = true;
  }
  const maxInput = input.maxInputTokens;
  // 分母（maxInputTokens）是任务/限额可变的：旧 ratio 不能跨分母复用，否则 0.7 在
  // 10k→100k 时变成"70k 才压"、反向则 2% 就压。分母变了只清水位，保留校准（绝对量）。
  if (maxInput > 0 && next.ratioBasis !== null && next.ratioBasis !== maxInput) {
    next.highWater = null;
    next.lowWater = null;
    next.lastRatio = null;
    next.maxRatio = null;
    // 0.6.0 审查 P2：分母变化只清"比率类"学习值；overflowPending 是硬信号，
    // 不能被同一次调用清掉（否则换预算后的首个溢出不会强制压缩）。
    next.awaitingPostCompaction = false;
  }
  if (maxInput > 0) next.ratioBasis = maxInput;
  if (input.promptTokens !== null && input.promptTokens > 0 && maxInput > 0) {
    const ratio = clamp(input.promptTokens / maxInput, 0, 1.2);
    next.samples += 1;
    next.lastPromptTokens = input.promptTokens;
    // 实测与估算必须成对：缺估算时清空旧值，避免把新实测与更早的估算配成假校准系数。
    next.lastEstimateTokens = input.estimatedTokens !== null && input.estimatedTokens > 0
      ? input.estimatedTokens
      : null;
    next.lastRatio = round3(ratio);
    next.maxRatio = next.maxRatio === null ? next.lastRatio : round3(Math.max(next.maxRatio, ratio));
    if (next.awaitingPostCompaction && !input.overflow) {
      // 低水位 = 压缩后首个**成功**请求的真实占用率（这是"压缩效果"的模型侧反馈）。
      // 若该请求本身又溢出，不能把溢出点学成低水位（否则目标=溢出点，压了等于没压）。
      const high = next.highWater ?? FEEDBACK_SAFETY_HIGH_WATER;
      next.lowWater = round3(clamp(ratio, 0.1, Math.max(0.15, high - 0.05)));
      next.awaitingPostCompaction = false;
    }
    if (input.overflow) {
      // 溢出只会让水位**更早**触发：取旧高水位与"溢出点 - 余量"的较小值
      // （旧实现直接覆盖，learned 0.5 遇溢出反而抬到 0.95——方向错误）。
      const prevHigh = next.highWater ?? FEEDBACK_SAFETY_HIGH_WATER;
      next.highWater = round3(clamp(
        Math.min(prevHigh, ratio - FEEDBACK_OVERFLOW_BACKOFF),
        0.4,
        FEEDBACK_SAFETY_HIGH_WATER,
      ));
      // 目标至少比溢出点低 40 个点；已有更低的低水位则保留更低者。
      const overflowLow = clamp(ratio - 0.4, 0.1, Math.max(0.15, next.highWater - 0.05));
      next.lowWater = round3(Math.min(next.lowWater ?? overflowLow, overflowLow));
      // 溢出样本已提供"压缩后反馈"（虽然是否定的）：不再等下一个样本改写低水位。
      next.awaitingPostCompaction = false;
    } else {
      const candidate = clamp(ratio + FEEDBACK_HIGH_MARGIN, 0.5, FEEDBACK_SAFETY_HIGH_WATER);
      next.highWater = next.highWater === null
        ? round3(candidate)
        : round3(Math.max(next.highWater, candidate));
    }
  } else if (input.overflow) {
    const prev = next.highWater ?? FEEDBACK_SAFETY_HIGH_WATER;
    next.highWater = round3(clamp(prev - 0.1, 0.4, FEEDBACK_SAFETY_HIGH_WATER));
  }
  return next;
}

/** 压缩发生后调用：清溢出旗标，并等待"压缩后首个 usage"学习低水位。 */
export function markCompactionPerformed(state: CompactionFeedbackState): CompactionFeedbackState {
  return { ...state, overflowPending: false, awaitingPostCompaction: true };
}

/** 生效水位：学习值优先，没有反馈时回落到配置值（feedback 默认 0.95/0.25）。 */
export function feedbackEffectiveWatermarks(
  state: CompactionFeedbackState,
  options: CompactionWatermarks,
): { highWater: number; lowWater: number } {
  // high 至少 0.1：否则 high/low 挤在 0.05，迟滞判据恒真、压缩可每装配重跑。
  const high = clamp(Math.min(options.highWater, state.highWater ?? 1), 0.1, 1);
  const lowRaw = Math.min(options.lowWater, state.lowWater ?? options.lowWater, high * .48);
  const low = clamp(lowRaw, 0.05, Math.max(0.05, high - 0.05));
  return { highWater: round3(high), lowWater: round3(low) };
}

/** 估算校准系数 = 实际 prompt token / 本地估算（0.5–2 夹逼；无数据 = null）。 */
export function feedbackCalibration(state: CompactionFeedbackState): number | null {
  if (state.lastPromptTokens === null || state.lastEstimateTokens === null || state.lastEstimateTokens <= 0) return null;
  return clamp(state.lastPromptTokens / state.lastEstimateTokens, 0.5, 2);
}

/**
 * 反馈模式的"预计占用率"：本地估算 × 校准系数（无反馈时 = 原始估算比率）。
 * 判定用的是**下一个请求的预计体积**，而不是上一次的实测值——否则高水位永远比实测高
 * 一个余量，压缩永不触发（实测值只在学习水位时使用）。
 */
export function feedbackFillRatio(
  state: CompactionFeedbackState,
  estimatedTokens: number,
  maxInputTokens: number,
): number {
  if (maxInputTokens <= 0) return 0;
  const calibration = feedbackCalibration(state);
  const calibrated = calibration === null ? estimatedTokens : estimatedTokens * calibration;
  return calibrated / maxInputTokens;
}

/**
 * feedback 模式的压缩判定（纯函数）。
 *
 * 与 fixed 模式的关键区别（用户 2026-12-05 要求）：
 *  - **静态高水位不触发压缩**：配置的 highWater 只是安全网/初始参考；真正的触发水位由
 *    模型侧反馈学习（实测占用率 + 余量）。
 *  - 模型明确报告上下文溢出 → 立即压缩（硬信号）。
 *  - 尚无任何 usage 反馈（默认 streamUsage=0 的宿主）→ 只有估算达到安全网 95% 才压，
 *    避免"永远不压 → 硬溢出"。
 */
export function shouldCompactByFeedback(
  state: CompactionFeedbackState,
  estimatedTokens: number,
  limits: GovernorLimits,
): CompactDecision {
  const maxInput = Math.max(0, limits.maxInputTokens);
  const options = limits.compaction ?? DEFAULT_COMPACTION_WATERMARKS;
  const { highWater, lowWater } = feedbackEffectiveWatermarks(state, options);
  // 用"下一请求的预计占用"（估算 × 校准）比较反馈学习出的高水位。
  const fillRatio = feedbackFillRatio(state, estimatedTokens, maxInput);
  const basedOn: 'overflow' | 'feedback' | 'estimate' = state.overflowPending
    ? 'overflow'
    : state.samples > 0 ? 'feedback' : 'estimate';
  const compact = maxInput > 0
    && (state.overflowPending || fillRatio >= highWater);
  const pct = (n: number): string => `${Math.round(n * 1000) / 10}%`;
  return {
    compact,
    fillRatio: round3(fillRatio),
    triggerRatio: highWater,
    targetTokens: Math.floor(maxInput * lowWater),
    highWater,
    lowWater,
    mode: 'feedback',
    basedOn,
    reason: compact
      ? basedOn === 'overflow'
        ? `模型侧报告上下文溢出（历史 ${state.overflows} 次）→ 立即压缩到 ≤${pct(lowWater)}`
        : basedOn === 'feedback'
          ? `预计占用 ${pct(fillRatio)} ≥ 模型反馈高水位 ${pct(highWater)} → 压缩到 ≤${pct(lowWater)}`
          : `尚无模型侧反馈，估算占用 ${pct(fillRatio)} ≥ 安全网 ${pct(highWater)} → 压缩到 ≤${pct(lowWater)}`
      : basedOn === 'feedback'
        ? `预计占用 ${pct(fillRatio)} < 模型反馈高水位 ${pct(highWater)}（高水位不压缩）`
        : `尚无模型侧反馈，估算占用 ${pct(fillRatio)} < 安全网 ${pct(highWater)}（高水位不压缩）`,
  };
}

/** 迟滞判据的比率版（feedback 模式没有可靠的 token 估算时用占用率）。 */
export function compactionArmedRatio(ratio: number, watermarks: CompactionWatermarks): boolean {
  if (!Number.isFinite(ratio)) return true;
  const high = watermarks.highWater;
  const low = watermarks.lowWater;
  return ratio <= low || ratio >= high;
}

/**
 * 迟滞判据（纯函数）：两个重新武装口——
 *  ① 估算已回落到低水位以下（压缩达成目标）→ 立即重新武装；
 *  ② 估算已涨回高水位以上（攒够一整段新内容）→ 重新武装（本次触顶即可再压）。
 * 迟滞带（lowWater ~ highWater 之间）保持解除武装：部分成功的压缩后，只有真的又涨满
 * 一段才允许二次压缩（防每请求 rebase、缓存反复重置），也不会因"没压到低水位"而
 * 永久卡死（上下文只增不减，只认低水位回落的重新武装口会让后续压缩永不发生）。
 */
export function compactionArmed(estimatedTokens: number, maxInputTokens: number, watermarks: CompactionWatermarks): boolean {
  if (maxInputTokens <= 0) return true;
  return estimatedTokens <= Math.floor(maxInputTokens * watermarks.lowWater)
    || estimatedTokens >= Math.ceil(maxInputTokens * watermarks.highWater);
}

export interface StepDecision {  /** true = 已达步数上限（停止探索，注入收束指令）。 */
  atLimit: boolean;
  /** 剩余步数（0 = 已触顶；maxSteps=0 → Infinity）。 */
  remaining: number;
  reason: string;
}

/** 步数判定：stepsTaken ≥ maxSteps → 触顶（收束而非硬杀）。maxSteps = 0 → 无上限。 */
export function shouldStopForSteps(stepsTaken: number, limits: GovernorLimits): StepDecision {
  const maxSteps = Math.max(0, limits.maxSteps);
  if (maxSteps === 0) {
    return { atLimit: false, remaining: Number.POSITIVE_INFINITY, reason: 'maxSteps=0（无上限，仅观测）' };
  }
  const atLimit = stepsTaken >= maxSteps;
  return {
    atLimit,
    remaining: Math.max(0, maxSteps - stepsTaken),
    reason: atLimit ? `本任务请求数已达上限 ${maxSteps}（maxSteps）` : `${stepsTaken}/${maxSteps} 请求`,
  };
}

/** 观测预算判定（budgetTokens 只告警不改行为——D7 修复的落点）。 */
export function observeBudget(spentTokens: number, budgetTokens: number | undefined): { warn: boolean; ratio: number } | null {
  if (budgetTokens === undefined || budgetTokens <= 0) return null;
  const ratio = spentTokens / budgetTokens;
  return { warn: ratio >= 0.9, ratio: Math.round(ratio * 100) / 100 };
}

// ---------------------------------------------------------------------------
// 下限保护（§4.5.3 / R11）
// ---------------------------------------------------------------------------

/** 前缀估算的安全倍率：任务级预算必须 ≥ 3×前缀估算，否则任务必然失败。 */
export const TASK_BUDGET_FLOOR_RATIO = 3;

export interface TaskBudgetCheck {
  ok: boolean;
  /** 需要的最小 maxInputTokens（3×前缀估算；ok=true 时为 0）。 */
  minimumInputTokens: number;
  reason: string;
}

/**
 * 任务启动前的预算下限检查。
 * @param prefixEstimateTokens 前缀（稳定段）token 估算（estimatePromptTokens 口径）
 * @param maxInputTokens 任务级/会话级 C 上限（0 = 无上限 → 不拦截）
 */
export function checkTaskBudgetFloor(prefixEstimateTokens: number, maxInputTokens: number): TaskBudgetCheck {
  if (maxInputTokens <= 0) {
    return { ok: true, minimumInputTokens: 0, reason: 'maxInputTokens=0（无上限）' };
  }
  const minimum = Math.ceil(prefixEstimateTokens * TASK_BUDGET_FLOOR_RATIO);
  if (maxInputTokens < minimum) {
    return {
      ok: false,
      minimumInputTokens: minimum,
      reason: `预算下限保护：maxInputTokens ${maxInputTokens} 低于 3×前缀估算 ${minimum}`
        + `（前缀 ${prefixEstimateTokens} tokens）——该任务必然触顶，拒绝启动。请提高档位（tier）`
        + `或用任务指令 [tf-budget: ...k] 显式放宽。`,
    };
  }
  return { ok: true, minimumInputTokens: 0, reason: `maxInputTokens ${maxInputTokens} ≥ 3×前缀估算 ${minimum}` };
}
