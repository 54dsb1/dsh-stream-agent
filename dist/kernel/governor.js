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
 * 压缩区间（用户可配，暴露两层：StreamDriverConfig.compaction + 插件入口 LoopConfig.compaction）。
 *  - highWater：输入估算 ≥ highWater × maxInputTokens **才**触发压缩（默认 0.75）；
 *  - lowWater：压缩目标 = 把估算压回 ≤ lowWater × maxInputTokens（默认 0.25；
 *    0.25 参考 flash-presets 惯例，作为默认下限）。
 * 两值均须满足 0 < low < high ≤ 1；非法（low ≥ high / > 1 / 非数）回默认 + 告警
 * （不静默改语义，也不因拼错拒载）。
 */
                                       
                    
                   
 

export const DEFAULT_COMPACTION_WATERMARKS                                 = Object.freeze({
  highWater: 0.75,
  lowWater: 0.25,
});

                                       
                                
                     
 

/** 压缩区间配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警）。 */
export function normalizeCompactionWatermarks(raw         )                       {
  const warnings           = [];
  const out                       = { ...DEFAULT_COMPACTION_WATERMARKS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`compaction 必须是对象 { highWater?, lowWater? }，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认 ${DEFAULT_COMPACTION_WATERMARKS.highWater}/${DEFAULT_COMPACTION_WATERMARKS.lowWater} 处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;
  const read = (key                          )         => {
    const v = src[key];
    if (v === undefined) return DEFAULT_COMPACTION_WATERMARKS[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
    warnings.push(`compaction.${key} 必须是 (0, 1] 之间的数，实际 ${String(v)}；已按默认 ${DEFAULT_COMPACTION_WATERMARKS[key]} 处理`);
    return DEFAULT_COMPACTION_WATERMARKS[key];
  };
  out.highWater = read('highWater');
  out.lowWater = read('lowWater');
  if (!(out.lowWater < out.highWater)) {
    warnings.push(`compaction 必须满足 0 < lowWater < highWater ≤ 1，实际 lowWater=${out.lowWater} ≥ highWater=${out.highWater}；两值已回默认 ${DEFAULT_COMPACTION_WATERMARKS.lowWater}/${DEFAULT_COMPACTION_WATERMARKS.highWater}`);
    return { options: { ...DEFAULT_COMPACTION_WATERMARKS }, warnings };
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
 * 压缩目标 = lowWater × maxInputTokens（0.5.4 调整批次：压缩区间用户可配，默认 0.75/0.25）。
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
    reason: compact
      ? `estimated ${estimatedTokens} tokens ≥ ${triggerRatio} × maxInputTokens ${maxInput}`
      : `estimated ${estimatedTokens} tokens below trigger ${Math.ceil(maxInput * triggerRatio)}`,
  };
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
