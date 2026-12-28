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

                                                             

                                 
                                        
                         
                               
                   
                                                     
                                        
                                                          
                        
                                                                     
                                    
 

// ---------------------------------------------------------------------------
// 0.5.4 调整批次：压缩区间（高水位触发 / 低水位停）
// ---------------------------------------------------------------------------

/**
 *  - `feedback`（默认）：配置的高水位是上限，按实际用量校准下一请求的估算。
 *      · 大输入连续出现时提前压缩，避免慢增长会话反复读取大段历史；
 *      · 压缩后的首个实际占用率参与决定下一次目标；
 *      · 模型侧报告上下文溢出（context_length_exceeded / too many tokens 等）→ 立即压缩，
 *        并把高水位回退到溢出点之下（下次更早压）。
 *  - `fixed`：0.5.4 的固定区间语义（输入估算 ≥ highWater 触发，压到 ≤ lowWater 停）。
 *    显式给 highWater/lowWater 而未写 mode 时自动落到本模式（旧配置逐字节兼容）。
 */
                                                  

/**
 * 压缩区间（用户可配，暴露两层：StreamDriverConfig.compaction + 插件入口 LoopConfig.compaction）。
 *  - mode：`feedback`（默认）/ `fixed`；显式 highWater/lowWater 且未写 mode → `fixed`。
 *  - highWater：fixed 的触发阈值，feedback 的触发上限。
 *  - lowWater：fixed 的压缩目标，feedback 的初始目标及目标上限。
 * 两值均须满足 0 < low < high ≤ 1；非法（low ≥ high / > 1 / 非数）回默认 + 告警。
 */
                                       
                        
                    
                   
 

export const DEFAULT_COMPACTION_WATERMARKS                                 = Object.freeze({
  mode: 'feedback',
  highWater: 0.45,
  lowWater: 0.2,
});

/** 只切换模式时沿用同一组默认水位。 */
export const FIXED_COMPACTION_WATERMARKS                                 = Object.freeze({
  ...DEFAULT_COMPACTION_WATERMARKS,
  mode: 'fixed',
});

                                       
                                
                     
 

/**
 * 压缩区间配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警）。
 *
 * 模式判定（0.6.0）：
 *  - 未写 `mode` 且未写任何水位键 → `feedback`（新默认：水位由模型反馈决定）；
 *  - 未写 `mode` 但显式写了 highWater / lowWater → `fixed`（旧配置零迁移，逐字节兼容）；
 *  - 显式 `mode` 优先；非法 mode → 按上述规则推断 + 告警。
 * 非法水位值：fixed 模式回 `FIXED_COMPACTION_WATERMARKS`，feedback 模式回
 * `DEFAULT_COMPACTION_WATERMARKS`。
 */
export function normalizeCompactionWatermarks(raw         )                       {
  const warnings           = [];
  if (raw === undefined) return { options: { ...DEFAULT_COMPACTION_WATERMARKS }, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`compaction 必须是对象 { mode?, highWater?, lowWater? }，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认 ${DEFAULT_COMPACTION_WATERMARKS.mode} 模式处理`);
    return { options: { ...DEFAULT_COMPACTION_WATERMARKS }, warnings };
  }
  const src = raw                           ;
  const explicitWatermarks = src['highWater'] !== undefined || src['lowWater'] !== undefined;
  let mode                ;
  if (src['mode'] === 'feedback' || src['mode'] === 'fixed') {
    mode = src['mode'];
  } else {
    if (src['mode'] !== undefined) {
      warnings.push(`compaction.mode 必须是 'feedback' 或 'fixed'，实际 ${String(src['mode'])}；已按${explicitWatermarks ? ' fixed（显式水位键）' : '默认 feedback'}处理`);
    }
    mode = explicitWatermarks ? 'fixed' : 'feedback';
  }
  const base = mode === 'fixed' ? FIXED_COMPACTION_WATERMARKS : DEFAULT_COMPACTION_WATERMARKS;
  const read = (key                          )         => {
    const v = src[key];
    if (v === undefined) return base[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
    warnings.push(`compaction.${key} 必须是 (0, 1] 之间的数，实际 ${String(v)}；已按${mode}模式默认 ${base[key]} 处理`);
    return base[key];
  };
  const out                       = { mode, highWater: read('highWater'), lowWater: read('lowWater') };
  // 单独配置的合法水位不应因另一端的默认值变化而丢失。双端显式冲突仍告警。
  if (out.lowWater >= out.highWater && src['lowWater'] === undefined) {
    out.lowWater = out.highWater * (base.lowWater / base.highWater);
  } else if (out.lowWater >= out.highWater && src['highWater'] === undefined && out.lowWater < 1) {
    out.highWater = (1 + out.lowWater) / 2;
  }
  if (!(out.lowWater < out.highWater)) {
    warnings.push(`compaction 必须满足 0 < lowWater < highWater ≤ 1，实际 lowWater=${out.lowWater} ≥ highWater=${out.highWater}；两值已回${mode}模式默认 ${base.lowWater}/${base.highWater}`);
    return { options: { ...base }, warnings };
  }
  return { options: out, warnings };
}

/** 触发压缩的填充率阈值（按 aggressiveness 分档）。 */
const COMPACT_TRIGGER_RATIO                                        = {
  aggressive: 0.5,
  balanced: 0.7,
  conservative: 0.9,
};

                                  
                   
                                                      
                    
                         
                       
                                                                         
                       
                          
                    
                
                   
                                              
                        
                                                                                     
                                                 
                 
 

/**
 * 压缩判定（纯函数）：estimatedTokens ≥ highWater × maxInputTokens 时触发，
 * 压缩目标 = lowWater × maxInputTokens。
 * 未配置 compaction 时沿用 aggressiveness 分档（0.5/0.7/0.9，目标 = 阈值 × 0.8）——
 * 兼容旧调用面与既有单测。
 * maxInputTokens = 0 → 永不压缩（回退点：`maxInputTokens` 取消 = 无上限仅观测）。
 */
export function shouldCompact(estimatedTokens        , limits                )                  {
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

export const FEEDBACK_SAFETY_HIGH_WATER = DEFAULT_COMPACTION_WATERMARKS.highWater;
export const FEEDBACK_INITIAL_LOW_WATER = DEFAULT_COMPACTION_WATERMARKS.lowWater;
/** 仅连续的大请求才提前触发。一次突增仍可用满配置水位。 */
const SUSTAINED_REQUESTS = 8;
const SUSTAINED_FRACTION = 0.8;
/** 实测占用率 → 高水位的余量（实际用到 60% → 高水位 70%，涨满 10 个百分点才压）。 */
export const FEEDBACK_HIGH_MARGIN = 0.1;
/** 模型报告溢出后，高水位回退到溢出点之下的幅度。 */
export const FEEDBACK_OVERFLOW_BACKOFF = 0.05;

/** 会话级反馈，只维护常数个计数器，不留存历史消息。 */
                                          
                         
                  
                                   
                            
                                      
                                  
                                
                                    
                                                  
                           
                   
                          
                       
                    
                                       
                           
                                                  
                                  
                              
                           
                                 
                          
                                                             
                            
 

export function createCompactionFeedback()                          {
  return {
    samples: 0,
    sustainedRequests: 0,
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

                                       
                                                                          
                              
                                      
                                 
                         
                                        
                                    
                            
                    
 

function round3(n        )         {
  return Math.round(n * 1000) / 1000;
}

function clamp(n        , lo        , hi        )         {
  return Math.min(hi, Math.max(lo, n));
}

function sustainedThreshold(high        )         {
  return round3(high * SUSTAINED_FRACTION);
}

/** 每个已发出的请求采样一次。仅真实 usage 参与校准及压缩效果学习。 */
export function observeCompactionUsage(
  state                         ,
  input                      ,
)                          {
  const next                          = { ...state };
  if (input.overflow) {
    next.overflows += 1;
    next.overflowPending = true;
  }
  const maxInput = input.maxInputTokens;
  const watermarks = input.watermarks ?? DEFAULT_COMPACTION_WATERMARKS;
  const ceiling = Math.min(watermarks.highWater, 0.95);
  // 分母（maxInputTokens）是任务/限额可变的：旧 ratio 不能跨分母复用，否则 0.7 在
  // 10k→100k 时变成"70k 才压"、反向则 2% 就压。分母变了只清水位，保留校准（绝对量）。
  if (maxInput > 0 && next.ratioBasis !== null && next.ratioBasis !== maxInput) {
    next.sustainedRequests = 0;
    next.highWater = null;
    next.lowWater = null;
    next.lastRatio = null;
    next.maxRatio = null;
    // 0.6.0 审查 P2：分母变化只清"比率类"学习值；overflowPending 是硬信号，
    // 不能被同一次调用清掉（否则换预算后的首个溢出不会强制压缩）。
    next.awaitingPostCompaction = false;
  }
  if (maxInput > 0) next.ratioBasis = maxInput;
  // 宿主未上报 usage 时，用同口径的请求估算维持计数，不制造校准样本。
  const measured = input.promptTokens !== null && input.promptTokens > 0 ? input.promptTokens : null;
  const fill = measured !== null && maxInput > 0
    ? measured / maxInput
    : feedbackFillRatio(next, input.estimatedTokens ?? 0, maxInput);
  next.sustainedRequests = watermarks.mode === 'feedback' && !input.overflow
    && fill >= sustainedThreshold(watermarks.highWater)
    ? Math.min(SUSTAINED_REQUESTS, next.sustainedRequests + 1)
    : 0;
  if (measured !== null && maxInput > 0) {
    const ratio = clamp(fill, 0, 1.2);
    next.samples += 1;
    next.lastPromptTokens = measured;
    // 实测与估算必须成对：缺估算时清空旧值，避免把新实测与更早的估算配成假校准系数。
    next.lastEstimateTokens = input.estimatedTokens !== null && input.estimatedTokens > 0
      ? input.estimatedTokens
      : null;
    next.lastRatio = round3(ratio);
    next.maxRatio = next.maxRatio === null ? next.lastRatio : round3(Math.max(next.maxRatio, ratio));
    if (next.awaitingPostCompaction && !input.overflow) {
      // 低水位 = 压缩后首个**成功**请求的真实占用率（这是"压缩效果"的模型侧反馈）。
      // 若该请求本身又溢出，不能把溢出点学成低水位（否则目标=溢出点，压了等于没压）。
      const high = next.highWater ?? ceiling;
      next.lowWater = round3(clamp(ratio, 0.1, Math.max(0.15, high - 0.05)));
      next.awaitingPostCompaction = false;
    }
    if (input.overflow) {
      // 溢出只会让水位**更早**触发：取旧高水位与"溢出点 - 余量"的较小值
      // （旧实现直接覆盖，learned 0.5 遇溢出反而抬到 0.95——方向错误）。
      const prevHigh = next.highWater ?? ceiling;
      next.highWater = round3(clamp(
        Math.min(prevHigh, ratio - FEEDBACK_OVERFLOW_BACKOFF),
        0.4,
        ceiling,
      ));
      // 目标至少比溢出点低 40 个点；已有更低的低水位则保留更低者。
      const overflowLow = clamp(ratio - 0.4, 0.1, Math.max(0.15, next.highWater - 0.05));
      next.lowWater = round3(Math.min(next.lowWater ?? overflowLow, overflowLow));
      // 溢出样本已提供"压缩后反馈"（虽然是否定的）：不再等下一个样本改写低水位。
      next.awaitingPostCompaction = false;
    } else {
      const candidate = clamp(ratio + FEEDBACK_HIGH_MARGIN, FEEDBACK_SAFETY_HIGH_WATER, ceiling);
      next.highWater = next.highWater === null
        ? round3(candidate)
        : round3(Math.max(next.highWater, candidate));
    }
  } else if (input.overflow) {
    const prev = next.highWater ?? ceiling;
    next.highWater = round3(clamp(prev - 0.1, 0.4, ceiling));
  }
  return next;
}

/** 压缩发生后调用：清溢出旗标，并等待"压缩后首个 usage"学习低水位。 */
export function markCompactionPerformed(state                         )                          {
  return { ...state, sustainedRequests: 0, overflowPending: false, awaitingPostCompaction: true };
}

/** 持续高占用只降低当前周期的触发点，不把它写成永久的学习值。 */
export function feedbackEffectiveWatermarks(
  state                         ,
  options                      ,
)                                          {
  const cap = state.sustainedRequests >= SUSTAINED_REQUESTS
    ? sustainedThreshold(options.highWater)
    : options.highWater;
  const high = Math.min(cap, state.highWater ?? 1);
  const low = Math.min(options.lowWater, state.lowWater ?? options.lowWater, high / 2);
  return { highWater: high, lowWater: low };
}

/** 估算校准系数 = 实际 prompt token / 本地估算（0.5–2 夹逼；无数据 = null）。 */
export function feedbackCalibration(state                         )                {
  if (state.lastPromptTokens === null || state.lastEstimateTokens === null || state.lastEstimateTokens <= 0) return null;
  return clamp(state.lastPromptTokens / state.lastEstimateTokens, 0.5, 2);
}

/**
 * 反馈模式的"预计占用率"：本地估算 × 校准系数（无反馈时 = 原始估算比率）。
 * 判定用的是**下一个请求的预计体积**，而不是上一次的实测值——否则高水位永远比实测高
 * 一个余量，压缩永不触发（实测值只在学习水位时使用）。
 */
export function feedbackFillRatio(
  state                         ,
  estimatedTokens        ,
  maxInputTokens        ,
)         {
  if (maxInputTokens <= 0) return 0;
  const calibration = feedbackCalibration(state);
  const calibrated = calibration === null ? estimatedTokens : estimatedTokens * calibration;
  return calibrated / maxInputTokens;
}

/** 按下一请求的校准估算与生效高水位判定。模型明确报告溢出时立即压缩。 */
export function shouldCompactByFeedback(
  state                         ,
  estimatedTokens        ,
  limits                ,
)                  {
  const maxInput = Math.max(0, limits.maxInputTokens);
  const options = limits.compaction ?? DEFAULT_COMPACTION_WATERMARKS;
  const { highWater, lowWater } = feedbackEffectiveWatermarks(state, options);
  // 用"下一请求的预计占用"（估算 × 校准）比较反馈学习出的高水位。
  const fillRatio = feedbackFillRatio(state, estimatedTokens, maxInput);
  const basedOn                                       = state.overflowPending
    ? 'overflow'
    : state.samples > 0 ? 'feedback' : 'estimate';
  const compact = maxInput > 0
    && (state.overflowPending || fillRatio >= highWater);
  const pct = (n        )         => `${Math.round(n * 1000) / 10}%`;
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
          : `估算占用 ${pct(fillRatio)} ≥ 动态高水位 ${pct(highWater)} → 压缩到 ≤${pct(lowWater)}`
      : basedOn === 'feedback'
        ? `预计占用 ${pct(fillRatio)} < 模型反馈高水位 ${pct(highWater)}`
        : `估算占用 ${pct(fillRatio)} < 动态高水位 ${pct(highWater)}`,
  };
}

/** 迟滞判据的比率版（feedback 模式没有可靠的 token 估算时用占用率）。 */
export function compactionArmedRatio(ratio        , watermarks                      )          {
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
export function compactionArmed(estimatedTokens        , maxInputTokens        , watermarks                      )          {
  if (maxInputTokens <= 0) return true;
  return estimatedTokens <= Math.floor(maxInputTokens * watermarks.lowWater)
    || estimatedTokens >= Math.ceil(maxInputTokens * watermarks.highWater);
}

                                                                   
                   
                                             
                    
                 
 

/** 步数判定：stepsTaken ≥ maxSteps → 触顶（收束而非硬杀）。maxSteps = 0 → 无上限。 */
export function shouldStopForSteps(stepsTaken        , limits                )               {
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
export function observeBudget(spentTokens        , budgetTokens                    )                                          {
  if (budgetTokens === undefined || budgetTokens <= 0) return null;
  const ratio = spentTokens / budgetTokens;
  return { warn: ratio >= 0.9, ratio: Math.round(ratio * 100) / 100 };
}

// ---------------------------------------------------------------------------
// 下限保护（§4.5.3 / R11）
// ---------------------------------------------------------------------------

/** 前缀估算的安全倍率：任务级预算必须 ≥ 3×前缀估算，否则任务必然失败。 */
export const TASK_BUDGET_FLOOR_RATIO = 3;

                                  
              
                                                   
                             
                 
 

/**
 * 任务启动前的预算下限检查。
 * @param prefixEstimateTokens 前缀（稳定段）token 估算（estimatePromptTokens 口径）
 * @param maxInputTokens 任务级/会话级 C 上限（0 = 无上限 → 不拦截）
 */
export function checkTaskBudgetFloor(prefixEstimateTokens        , maxInputTokens        )                  {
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
