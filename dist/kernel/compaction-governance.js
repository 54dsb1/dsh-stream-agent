// kernel/compaction-governance.ts —— v0.6.6+ 上下文治理（路线图 P0/P1/P2 的纯函数半边）
//
// 设计不变量（roadmap §2）：
//   · 默认路径零模型：本模块只做确定性提取/判定/记账，不调模型、不做 IO；
//   · 删文本不删状态：所有"退役/掩码"产物都带 handle，原文恒可 tf-peek 取回；
//   · 先记账后压缩：判定与记账分离，调用方在真正改写历史前先取到决策与预算；
//   · fail-open：任何输入不合法 → 返回"不压缩/保持原文"的安全结论，并给出原因。
//
// 内核层纪律：零框架依赖、确定性（同输入同字节；时间戳由调用方注入）。

import { estimateCharsToTokens } from './assembly.js';

// ---------------------------------------------------------------------------
// P0-1 平均水位 / P95 / 地板
// ---------------------------------------------------------------------------

                                    
                               
                  
            
               
                                     
              
                                         
                
                
               
 

/**
 * 汇总逐请求 prompt token 序列。空序列返回全 0（不是 NaN——台账/面板要能直接渲染）。
 * `floorSamples` 缺省 = 全部样本；调用方传"压缩后第一段请求"的样本更贴 roadmap 定义。
 */
export function summarizeContextWater(
  samples                   ,
  floorSamples                    ,
)                    {
  const clean = samples.filter((n) => Number.isFinite(n) && n >= 0);
  if (clean.length === 0) return { samples: 0, mean: 0, p95: 0, floor: 0, last: 0 };
  const sorted = [...clean].sort((a, b) => a - b);
  const sum = clean.reduce((acc, n) => acc + n, 0);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const floors = (floorSamples ?? clean).filter((n) => Number.isFinite(n) && n >= 0);
  const floor = floors.length === 0 ? 0 : Math.min(...floors);
  return {
    samples: clean.length,
    mean: Math.round(sum / clean.length),
    p95: Math.round(sorted[rank] ),
    floor: Math.round(floor),
    last: Math.round(clean[clean.length - 1] ),
  };
}

// ---------------------------------------------------------------------------
// P0-2 地板按 token 预算（不再只按 keepRecent 条数）
// ---------------------------------------------------------------------------

                                 
                                         
                        
                          
                      
                                                                                
                       
                                                           
                        
 

/**
 * P0-2：地板从"条数"改成"token 预算 + 条数上限"。
 *
 *   budget = clamp(0.5 × lowWater × maxInputTokens, minFloorTokens, maxFloorTokens)
 *   floorMessages = min(keepRecentMessages, 按预算从尾部能装下的条数)
 *
 * 风险登记（roadmap §7）要求地板不低于 8k，因此 minFloorTokens 缺省 8192；
 * 上限 32k 防止大窗口模型把地板锁死。`messageTokens` 为追加区逐块估算（旧→新）。
 */
export function planTokenFloor(input   
                                   
                             
                   
                         
                          
                          
 )                 {
  const keepRecent = Math.max(0, Math.floor(input.keepRecentMessages));
  const minFloor = Math.max(0, Math.floor(input.minFloorTokens ?? 8_192));
  const maxFloor = Math.max(minFloor, Math.floor(input.maxFloorTokens ?? 32_768));
  const raw = Math.max(0, Math.floor(input.lowWater * input.maxInputTokens * 0.5));
  const budget = Math.min(maxFloor, Math.max(minFloor, raw));
  let used = 0;
  let count = 0;
  for (let i = input.messageTokens.length - 1; i >= 0 && count < keepRecent; i -= 1) {
    const t = Math.max(0, Math.floor(input.messageTokens[i] ?? 0));
    if (count > 0 && used + t > budget) break;
    used += t;
    count += 1;
  }
  return { floorMessages: count, floorTokens: used, budgetTokens: budget, clampedByMin: raw < minFloor };
}

// ---------------------------------------------------------------------------
// P0-3 / P0-4 大观测退役与 Stage-1 掩码（零模型）
// ---------------------------------------------------------------------------

                                       
                  
                         
                    
                                             
                       
 

                                       
                                           
                         
                                
                        
                               
                             
                         
                     
                            
                        
 

                                      
                                 
                                 
                       
                         
                     
                        
 

export const OBSERVATION_MASK_DEFAULTS                                           = Object.freeze({
  maskMinTokens: 2_048,
  retireTokens: 4_096,
  retireAfterBlocks: 8,
  keepLines: 2,
  maxLineChars: 320,
});

const OBS_HEADER_RE = /^\[tf-stream:observation([^\n]*)\]/;
const RETIRED_MARKER = '[retired tool-result';

/** 解析观测块头里的 handle/key/bytes（缺省字段为空串）。 */
export function parseObservationHead(content        )                                                        {
  const head = OBS_HEADER_RE.exec(content);
  if (head === null) return null;
  const attrs = head[1] ?? '';
  const handle = /\bhandle=([^\s\]]+)/.exec(attrs)?.[1] ?? '';
  const keyAt = attrs.indexOf('key=');
  let key = '';
  if (keyAt !== -1) {
    let seg = attrs.slice(keyAt + 4).trim();
    // key 值可含空格（命令签名）——从尾部回推已知属性，而不是按第一个空白截断。
    for (;;) {
      const trailing = /\s+(?:store|lines|bytes|cold|retired|masked)=\S+$/.exec(seg);
      if (trailing === null) break;
      seg = seg.slice(0, trailing.index).trim();
    }
    key = seg;
  }
  const bytesRaw = /\bbytes=(\d+)/.exec(attrs)?.[1];
  const bytes = bytesRaw === undefined ? 0 : Number(bytesRaw);
  return { handle, key, bytes: Number.isFinite(bytes) ? bytes : 0 };
}

/** 已是退役/冷指针块（幂等：不再二次改写）。 */
export function isRetiredObservation(content        )          {
  const head = OBS_HEADER_RE.exec(content)?.[1];
  return content.startsWith(RETIRED_MARKER) || content.startsWith('[cleared tool-result')
    || (head !== undefined && /(?:^|\s)(?:cold|retired|masked)=1(?:\s|$)/.test(head));
}

const DIAGNOSTIC_LINE = /\b(?:error|failed|failure|exception|fatal|traceback|timeout|timed out|panic|assertion)\b|报错|异常|超时|失败|错误/i;

function clipEvidence(line        , limit        )         {
  if (line.length <= limit) return line;
  if (limit <= 0) return '';
  const end = /[\uDC00-\uDFFF]/.test(line[limit - 1] ?? '') ? limit - 2 : limit - 1;
  return `${line.slice(0, Math.max(0, end))}…`;
}

/** Record the first and last distinct diagnostics inside the omitted span. */
function observationDiagnostics(lines                   , from        , to        , maxChars        )           {
  let first = '';
  let last = '';
  let firstBody = '';
  for (let i = from; i < to; i += 1) {
    const body = lines[i] .trim();
    if (!DIAGNOSTIC_LINE.test(body)) continue;
    const evidence = `L${i + 1} ${clipEvidence(body, maxChars)}`;
    if (first === '') {
      first = evidence;
      firstBody = body;
    } else if (body !== firstBody) last = evidence;
  }
  return [first, last].filter((line) => line !== '');
}

/** Useful evidence for the summary of an actual observation, with the original handle kept by the caller. */
export function compactObservationEvidence(content        )         {
  const start = content.indexOf('\n');
  if (start < 0) return '';
  const lines = content.slice(start + 1).trimEnd().split('\n');
  const diagnostics = observationDiagnostics(lines, 0, lines.length, 120);
  if (diagnostics.length > 0) return diagnostics.join(' · ');
  const first = lines.find((line) => line.trim() !== '') ?? '';
  const last = lines.findLast((line) => line.trim() !== '') ?? '';
  return first === last ? clipEvidence(first, 240) : `${clipEvidence(first, 120)} … ${clipEvidence(last, 120)}`;
}

/**
 * P0-4 Stage-1：水位触发时先做一轮零模型掩码，不 rebase。
 *
 * 判定（确定性）：
 *   · 只处理 `[tf-stream:observation` 旧块（blocksAgo ≥ 1），已有句柄才可改写；
 *   · `estimate > maskMinTokens` 即进入掩码（水位触发的第一道闸）；
 *   · `estimate > retireTokens` 且（被引用过 或 blocksAgo ≥ retireAfterBlocks）→ 退役
 *     （句柄 + 状态 + 字节 + 首尾 N 行），否则仍按普通掩码处理；
 *   · 已退役/清除块跳过（幂等）。
 */
export function planObservationMasking(
  blocks                                 ,
  rules                       = {},
)                      {
  const cfg = { ...OBSERVATION_MASK_DEFAULTS, ...rules };
  const rewrites                       = [];
  let savedChars = 0;
  let maskedBlocks = 0;
  let retiredBlocks = 0;
  for (const block of blocks) {
    const content = block.content;
    const parsed = parseObservationHead(content);
    if (parsed === null || parsed.handle === '' || isRetiredObservation(content)) {
      rewrites.push(null);
      continue;
    }
    // 块头之后才是正文；首尾行只取正文，避免把协议头当内容重复。
    const body = content.slice((OBS_HEADER_RE.exec(content)?.[0].length ?? 0)).replace(/^\n/, '');
    const tokens = estimateCharsToTokens(body);
    const old = block.blocksAgo >= 1;
    const retire = cfg.retireTokens > 0 && tokens >= cfg.retireTokens
      && (block.referenced === true || block.blocksAgo >= cfg.retireAfterBlocks);
    const mask = old && tokens >= cfg.maskMinTokens;
    if (!retire && !mask) {
      rewrites.push(null);
      continue;
    }
    const replacement = renderObservationPlaceholder(parsed, body, {
      retired: retire,
      keepLines: cfg.keepLines,
      maxLineChars: cfg.maxLineChars,
      reason: retire ? 'retired' : 'masked',
    });
    if (replacement.length >= content.length) {
      // 负收益：占位行不比原文短就不改写（roadmap §2 的"删文本不删状态"不是"删了更长"）。
      rewrites.push(null);
      continue;
    }
    rewrites.push(replacement);
    maskedBlocks += 1;
    if (retire) retiredBlocks += 1;
    savedChars += content.length - replacement.length;
  }
  return { rewrites, maskedBlocks, savedChars, retiredBlocks };
}

function renderObservationPlaceholder(
  parsed                                                ,
  body        ,
  opts                                                                                             ,
)         {
  const lines = body.split('\n').filter((line, index, all) => !(index === all.length - 1 && line === ''));
  const keep = Math.max(0, Math.floor(opts.keepLines));
  const head = lines.slice(0, keep);
  const tail = keep === 0 ? [] : lines.length > keep * 2 ? lines.slice(-keep) : lines.slice(keep);
  const preview           = [];
  for (const line of head) preview.push(clipEvidence(line, opts.maxLineChars));
  if (lines.length > head.length + tail.length) {
    preview.push('…', ...observationDiagnostics(lines, head.length, lines.length - tail.length, opts.maxLineChars));
  }
  for (const line of tail) preview.push(clipEvidence(line, opts.maxLineChars));
  const attrs = [`handle=${parsed.handle}`];
  if (parsed.key !== '') attrs.push(`key=${clipEvidence(parsed.key, 160)}`);
  if (parsed.bytes > 0) attrs.push(`bytes=${parsed.bytes}`);
  const marker = opts.retired ? '[retired tool-result' : '[masked tool-result';
  const state = opts.retired ? 'retired=1' : 'masked=1';
  const note = `（首尾各 ${keep} 行及诊断摘录；原文用 tf-peek 取回）`;
  return `${marker} ${attrs.join(' ')} ${state}]${note}\n${preview.join('\n')}`;
}

// ---------------------------------------------------------------------------
// P0-5 要求保留审计（确定性）
// ---------------------------------------------------------------------------

                                                                            

                                       
             
                        
               
 

                                 
                                
                                  
                  
                    
 

function normalizeForMatch(text        )         {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * P0-5：压缩后逐条比对要求是否仍在摘要（或已有 Pin）中。
 * 匹配口径 = 归一空白/大小写后整段包含；id 命中也算（摘要行可能只带 id）。
 */
export function auditRequirementRetention(
  summary        ,
  requirements                                 ,
)                 {
  const hay = normalizeForMatch(summary);
  const missing                         = [];
  const present           = [];
  for (const req of requirements) {
    const needle = normalizeForMatch(req.text);
    const byText = needle !== '' && hay.includes(needle);
    const byId = req.id !== '' && new RegExp(`(^|[\\s\\[(,])${escapeRegExp(req.id)}([\\s\\],)]|$)`).test(summary);
    if (byText || byId) present.push(req.id);
    else missing.push(req);
  }
  return { missing, present };
}

function escapeRegExp(text        )         {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把缺失要求原样 Pin 到摘要头部（超出 maxChars 只截断尾部，不静默丢条目标题）。 */
export function pinnedRequirementsBlock(missing                                 , maxChars = 2_000)                {
  if (missing.length === 0) return null;
  const header = '[tf-stream:pinned] 压缩后要求保留审计：以下条目在摘要中缺失，已原样 Pin（不得因压缩丢弃）：';
  const lines = missing.map((req) => `- ${req.kind}:${req.id !== '' ? `[${req.id}] ` : ''}${req.text}`);
  let text = `${header}\n${lines.join('\n')}`;
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 30))}…（Pin 超长截断，完整要求见台账/计划）`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// P0-6 有效窗口解析（provider/model → window；阈值不得高于宿主窗口）
// ---------------------------------------------------------------------------

                                   
                                       
                 
                                      
                   
                                      
                          
                                                  
                                                        
                                  
                   
 

/**
 * 常见模型窗口表（保守值；仅用于"防止阈值高于宿主窗口"，不是能力声明）。
 * 匹配规则：模型名小写后包含 key（最长 key 优先），因此 `deepseek-v4.1` 命中 deepseek。
 */
export const MODEL_CONTEXT_WINDOWS                                   = Object.freeze({
  'claude': 200_000,
  'gpt-4.1': 1_000_000,
  'gpt-4o': 128_000,
  'o3': 200_000,
  'o4': 200_000,
  'deepseek': 1_000_000,
  'gemini': 1_000_000,
  'qwen': 131_072,
  'glm': 128_000,
  'kimi': 256_000,
  'moonshot': 128_000,
  'grok': 131_072,
});

export function inferModelWindow(model                    , table                                   = MODEL_CONTEXT_WINDOWS)         {
  if (model === undefined || model === '') return 0;
  const lower = model.toLowerCase();
  let bestKey = '';
  for (const key of Object.keys(table)) {
    if (lower.includes(key.toLowerCase()) && key.length > bestKey.length) bestKey = key;
  }
  return bestKey === '' ? 0 : table[bestKey] ;
}

export function resolveEffectiveWindow(input   
                 
                             
                    
                                      
                          
                        
                                             
 )                   {
  const modelWindow = inferModelWindow(input.model, input.windows ?? MODEL_CONTEXT_WINDOWS);
  const fallback = input.fallbackWindow !== undefined && input.fallbackWindow > 0 ? input.fallbackWindow : 0;
  const window = modelWindow > 0 ? modelWindow : fallback;
  const configured = input.configuredMaxInput > 0 ? input.configuredMaxInput : 0;
  const high = Math.min(1, Math.max(0.01, input.highWater));
  if (window <= 0) {
    if (configured <= 0) {
      return { window: 0, maxInput: 0, highWaterTokens: 0, source: 'unlimited' };
    }
    return {
      window: 0,
      maxInput: configured,
      highWaterTokens: Math.floor(configured * high),
      source: 'config',
    };
  }
  const effective = configured > 0 ? Math.min(configured, window) : window;
  const warning = configured > window
    ? `maxInputTokens=${configured} 高于模型窗口 ${window}（${input.model ?? 'unknown'}）：已收敛到窗口，避免阈值高于宿主上限`
    : undefined;
  return {
    window,
    maxInput: effective,
    highWaterTokens: Math.floor(effective * high),
    source: modelWindow > 0 ? 'model' : 'fallback',
    ...(warning === undefined ? {} : { warning }),
  };
}

// ---------------------------------------------------------------------------
// P1-1 切点选择 / P1-2 净收益门槛
// ---------------------------------------------------------------------------

                                                      

                               
                        
                                      
                      
                                      
                        
 

                              
                               
                              
                    
                                                        
 

/**
 * P1-1：按"剩余步数 × 省下 token − 重写 token × 单价"选成本最小的切点。
 * 两个候选都没有正收益 → null（调用方跳过压缩并记账）。
 */
export function chooseCutStrategy(
  candidates                         ,
  opts                                                                        ,
)              {
  const steps = Math.max(0, opts.remainingSteps);
  const price = opts.priceRatio !== undefined && opts.priceRatio > 0 ? opts.priceRatio : 1;
  const minNet = opts.minNetTokens ?? 1;
  let best                      = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.savedTokens) || !Number.isFinite(candidate.rewriteTokens)) continue;
    const score = steps * candidate.savedTokens - candidate.rewriteTokens * price;
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  if (best === null || bestScore < minNet) return { strategy: null, netTokens: Math.max(0, bestScore), reason: 'no-positive' };
  return { strategy: best.strategy, netTokens: Math.floor(bestScore), reason: 'chosen' };
}

/**
 * P1-2：净收益门槛——预估压缩后仍高于高水位 → 直接跳过并记账。
 * `projectedAfter` 是压缩后的真实投影（含摘要 + 保留块）；`highWaterTokens` 是阈值。
 */
export function compactionNetBenefitGate(input   
                    
                         
                          
                         
 )                                                                                               {
  const gain = input.estimated - input.projectedAfter;
  const minGain = input.minGainTokens ?? 256;
  if (input.projectedAfter >= input.highWaterTokens) {
    return { compact: false, reason: 'projected-above-high', gain };
  }
  if (gain < minGain) return { compact: false, reason: 'gain-too-small', gain };
  return { compact: true, reason: 'ok', gain };
}

// ---------------------------------------------------------------------------
// P1-4 重读率（重复读同一 path/span 的 tool call 占比）
// ---------------------------------------------------------------------------

                                 
                
                  
                               
               
 

/** 确定性重读跟踪器：键 = `tool|path|span`（调用方拼）。 */
export class RereadTracker {
                   seen = new Map                ();
          totalCount = 0;
          repeatCount = 0;

  record(key        )          {
    this.totalCount += 1;
    const n = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, n);
    if (n > 1) {
      this.repeatCount += 1;
      return true;
    }
    return false;
  }

  snapshot()                 {
    return {
      total: this.totalCount,
      repeats: this.repeatCount,
      rate: this.totalCount === 0 ? 0 : Number((this.repeatCount / this.totalCount).toFixed(4)),
    };
  }

  reset()       {
    this.seen.clear();
    this.totalCount = 0;
    this.repeatCount = 0;
  }
}

// ---------------------------------------------------------------------------
// P1-5 压缩决策记账
// ---------------------------------------------------------------------------

                                  
                                                 
                          
                         
                      
                        
                        
                       
                      
                                                 
                               
                  
             
 

                                          
                 
                      
                        
                    
                          
                          
                                   
                                     
 

export class CompactionLedger {
                   items                    = [];

  record(event                 )       {
    this.items.push(event);
  }

  get size()         {
    return this.items.length;
  }

  events()                             {
    return this.items;
  }

  summary()                          {
    const byStrategy                         = {};
    let saved = 0;
    let rewrite = 0;
    let lastFloor = 0;
    let lastDelta                = null;
    for (const event of this.items) {
      saved += event.savedTokens;
      rewrite += event.rewriteTokens;
      lastFloor = event.floorTokens;
      if (event.cacheHitDelta !== null) lastDelta = event.cacheHitDelta;
      byStrategy[event.strategy] = (byStrategy[event.strategy] ?? 0) + 1;
    }
    return {
      events: this.items.length,
      savedTokens: saved,
      rewriteTokens: rewrite,
      netTokens: saved - rewrite,
      meanSavedTokens: this.items.length === 0 ? 0 : Math.round(saved / this.items.length),
      lastFloorTokens: lastFloor,
      lastCacheHitDelta: lastDelta,
      byStrategy,
    };
  }
}

// ---------------------------------------------------------------------------
// P2-4 思考隔离（默认不把 reasoning 送摘要器）
// ---------------------------------------------------------------------------

const REASONING_BLOCK_RE = /<(reasoning|thinking)>[\s\S]*?<\/\1>/gi;
const REASONING_TAG_RE = /\[(reasoning|thinking)\][\s\S]*?\[\/\1\]/gi;

/** 去掉显式 reasoning/thinking 段（保留工具/命令/答案/计划产物）。 */
export function stripReasoning(text        )         {
  return text.replace(REASONING_BLOCK_RE, '').replace(REASONING_TAG_RE, '').trim();
}

/** 摘要输入选择：includeReasoning=false（默认）时剔除思考段。 */
export function summarizableText(
  item                                         ,
  opts                                 = {},
)         {
  if (opts.includeReasoning === true) return item.content;
  return stripReasoning(item.content);
}

// ---------------------------------------------------------------------------
// P2-1 语义检查点（严格 JSON schema + 台账交叉校验 + 失败回落）
// ---------------------------------------------------------------------------

                                     
                  
                      
                       
                            
                       
 

export const SEMANTIC_CHECKPOINT_KEYS = ['facts', 'decisions', 'invariants', 'failed_attempts', 'open_items']         ;

const CHECKPOINT_MAX_ITEMS = 40;
const CHECKPOINT_MAX_ITEM_CHARS = 500;

/** 严格解析：五个键必须都是 string[]；条目数/长度有界；非法 → null + 原因。 */
export function parseSemanticCheckpoint(raw         )                                                            {
  let value          = raw;
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try {
      value = JSON.parse(text);
    } catch {
      return { checkpoint: null, error: 'JSON 解析失败' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { checkpoint: null, error: '语义检查点必须是 JSON 对象' };
  }
  const obj = value                           ;
  const out                     = { facts: [], decisions: [], invariants: [], failed_attempts: [], open_items: [] };
  for (const key of SEMANTIC_CHECKPOINT_KEYS) {
    const field = obj[key];
    if (!Array.isArray(field)) return { checkpoint: null, error: `缺少数组字段 ${key}` };
    for (const entry of field) {
      if (typeof entry !== 'string') return { checkpoint: null, error: `${key} 含非字符串条目` };
      const text = entry.trim();
      if (text === '') continue;
      if (text.length > CHECKPOINT_MAX_ITEM_CHARS) return { checkpoint: null, error: `${key} 条目超过 ${CHECKPOINT_MAX_ITEM_CHARS} 字符` };
      if (out[key].length >= CHECKPOINT_MAX_ITEMS) return { checkpoint: null, error: `${key} 条目超过 ${CHECKPOINT_MAX_ITEMS} 条` };
      out[key].push(text);
    }
  }
  return { checkpoint: out };
}

                                   
                    
                            
                                        
                                  
                   
                                  
 

                                  
                                 
                                  
                         
                    
                    
 

/**
 * P2-1：与台账交叉校验。策略：
 *   · schema 已在 parse 阶段严格校验；
 *   · 台账的未完成计划项 id 必须出现在 open_items（可带描述）——缺失则补入；
 *   · 台账事实（若给出）至少一条需在 facts 中出现，否则视为语义层不可信 → accepted=false，
 *     调用方回落确定性摘要；
 *   · 不编造"已完成"：语义层声称完成的项与台账 open 冲突 → conflict。
 */
export function mergeCheckpointWithLedger(
  checkpoint                    ,
  ledger                  ,
)                  {
  const out                     = {
    facts: [...checkpoint.facts],
    decisions: [...checkpoint.decisions],
    invariants: [...checkpoint.invariants],
    failed_attempts: [...checkpoint.failed_attempts],
    open_items: [...checkpoint.open_items],
  };
  const supplemented           = [];
  const openText = out.open_items.join('\n');
  for (const id of ledger.openPlanIds ?? []) {
    if (id !== '' && !openText.includes(id)) {
      out.open_items.push(`计划项 ${id} 未完成（台账）`);
      supplemented.push(`open:${id}`);
    }
  }
  const ledgerFacts = (ledger.facts ?? []).filter((f) => f !== '');
  if (ledgerFacts.length > 0) {
    // 双向包含：标点/截断不应把正确事实判成幻觉。
    const intersects = ledgerFacts.some((f) => out.facts.some((c) => c.includes(f) || f.includes(c)));
    if (!intersects) {
      return { checkpoint: out, supplemented, accepted: false, conflict: 'facts 与台账无交集（疑似幻觉）' };
    }
  }
  // 语义层把台账 open 项写进 decisions/facts 视为"声称完成"——冲突，回落确定性摘要。
  const openIds = (ledger.openPlanIds ?? []).filter((id) => id !== '');
  for (const id of openIds) {
    const claimed = [...out.decisions, ...out.facts].some((line) => line.includes(`${id} 完成`) || line.includes(`${id}完成`));
    if (claimed) return { checkpoint: out, supplemented, accepted: false, conflict: `语义层声称 ${id} 完成，但台账仍 open` };
  }
  return { checkpoint: out, supplemented, accepted: true };
}

// ---------------------------------------------------------------------------
// P2-2 两层摘要（语义层 ≤1k token；日志层零模型）
// ---------------------------------------------------------------------------

                                       
                                         
                                       
                        
                                   
                        
                          
                                     
                            
 

function renderSemanticSection(cp                    )         {
  const section = (title        , items                   )         =>
    items.length === 0 ? '' : `${title}：\n${items.map((x) => `- ${x}`).join('\n')}`;
  return [
    section('事实', cp.facts),
    section('决策', cp.decisions),
    section('不变量', cp.invariants),
    section('失败尝试', cp.failed_attempts),
    section('未完成', cp.open_items),
  ].filter((s) => s !== '').join('\n');
}

/** 两层摘要：语义层在前（可校验），确定性日志层在后（零模型）。 */
export function renderTwoLayerSummary(input                      )         {
  const maxSemantic = input.maxSemanticChars ?? 4_000;
  const parts           = [];
  if (input.semantic !== null && input.semantic !== undefined) {
    let text = renderSemanticSection(input.semantic);
    if (maxSemantic > 0 && text.length > maxSemantic) {
      text = `${text.slice(0, Math.max(0, maxSemantic - 20))}…（语义层截断）`;
    }
    if (text !== '') parts.push(`[tf-stream:semantic]\n${text}`);
  }
  if (input.activityLines.length > 0) {
    parts.push(`[tf-stream:activity]\n${input.activityLines.join('\n')}`);
  }
  let text = parts.join('\n');
  if (input.maxSummaryChars > 0 && text.length > input.maxSummaryChars) {
    text = `${text.slice(0, Math.max(0, input.maxSummaryChars - 20))}…（摘要超限截断）`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// P2-3 断点续压（分页 + 检查点编解码）
// ---------------------------------------------------------------------------

                                             
             
               
                
                    
                        
                
                    
                 
                       
                      
                         
                      
                    
                                
                            
 

export function encodeCompactionCheckpoint(record                            )         {
  return JSON.stringify({
    version: 1,
    turn: record.turn,
    processed: record.processed,
    total: record.total,
    offset: record.offset,
    summaryHash: record.summaryHash,
    archivePath: record.archivePath,
    updatedAt: record.updatedAt,
    ...(record.archiveNamespace === undefined ? {} : { archiveNamespace: record.archiveNamespace }),
  });
}

export function decodeCompactionCheckpoint(raw        )                                                                {
  let value         ;
  try {
    value = JSON.parse(raw);
  } catch {
    return { record: null, error: '检查点不是合法 JSON' };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { record: null, error: '检查点必须是对象' };
  const obj = value                           ;
  const num = (v         )              => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (obj['version'] !== 1) return { record: null, error: '检查点版本不匹配' };
  if (!num(obj['turn']) || !num(obj['processed']) || !num(obj['total']) || !num(obj['offset'])) {
    return { record: null, error: '检查点数值字段非法' };
  }
  if (typeof obj['summaryHash'] !== 'string' || typeof obj['archivePath'] !== 'string' || typeof obj['updatedAt'] !== 'string') {
    return { record: null, error: '检查点字符串字段非法' };
  }
  if (obj['archiveNamespace'] !== undefined && typeof obj['archiveNamespace'] !== 'string') {
    return { record: null, error: '归档命名空间非法' };
  }
  return {
    record: {
      version: 1,
      turn: obj['turn'],
      processed: obj['processed'],
      total: obj['total'],
      offset: obj['offset'],
      summaryHash: obj['summaryHash'],
      archivePath: obj['archivePath'],
      updatedAt: obj['updatedAt'],
      ...(obj['archiveNamespace'] === undefined ? {} : { archiveNamespace: obj['archiveNamespace'] }),
    },
  };
}

/** 下一页（分页处理 + 偏移推进）；processed 不得倒退。 */
export function advanceCheckpoint(
  record                            ,
  page                                                                               ,
)                             {
  return {
    ...record,
    processed: Math.max(record.processed, Math.floor(page.processed)),
    offset: Math.max(record.offset, Math.floor(page.offset)),
    summaryHash: page.summaryHash,
    updatedAt: page.updatedAt,
  };
}

/** 分页切片（长压缩按页处理；最后一页可短）。 */
export function paginate   (items              , pageSize        , page        )      {
  const size = Math.max(1, Math.floor(pageSize));
  const start = Math.max(0, Math.floor(page)) * size;
  return items.slice(start, start + size);
}

// ---------------------------------------------------------------------------
// P2-5 单压缩所有者检测
// ---------------------------------------------------------------------------

                                         
                               
                      
                                  
                  
                                
                        
 

                                          
                                     
                                      
                  
                 
 

/**
 * P2-5：单一压缩所有者。任何外部压缩接管信号 → 本插件拒绝压缩并给出可诊断原因；
 * 绝不"两边都压"（roadmap §2.4 / §6）。
 */
export function detectCompactionOwner(signals                        )                          {
  if (signals.other !== null && signals.other !== undefined && signals.other !== '') {
    return { owner: 'other', refuse: true, detail: `检测到其它压缩器 "${signals.other}"：本插件拒绝压缩（单一所有者原则）` };
  }
  if (signals.weave === true) {
    return { owner: 'other', refuse: true, detail: '检测到 DSH Compaction Weave：本插件拒绝压缩（单一所有者原则）' };
  }
  if (signals.hostBasic === true) {
    return { owner: 'host', refuse: true, detail: '检测到宿主 basic 压缩接管：本插件拒绝压缩（单一所有者原则）' };
  }
  return { owner: 'plugin', refuse: false, detail: '本插件是唯一压缩所有者' };
}

// ---------------------------------------------------------------------------
// 组合：水位摘要 + 地板 + 阈值（面板/台账一行取数）
// ---------------------------------------------------------------------------

                                               
                           
                           
                        
 

export function composeGovernanceSnapshot(input   
                             
                                   
                 
                             
                    
                   
                             
                                   
                                             
                          
                          
                          
 )                               {
  const window = resolveEffectiveWindow({
    model: input.model,
    configuredMaxInput: input.configuredMaxInput,
    highWater: input.highWater,
    ...(input.windows === undefined ? {} : { windows: input.windows }),
    ...(input.fallbackWindow === undefined ? {} : { fallbackWindow: input.fallbackWindow }),
  });
  const minFloor = input.minFloorTokens ?? 8_192;
  const budgetInput = window.maxInput > 0 ? window.maxInput : input.configuredMaxInput;
  const floor = planTokenFloor({
    messageTokens: input.messageTokens,
    keepRecentMessages: input.keepRecentMessages,
    lowWater: input.lowWater,
    maxInputTokens: budgetInput,
    minFloorTokens: minFloor,
    ...(input.maxFloorTokens === undefined ? {} : { maxFloorTokens: input.maxFloorTokens }),
  });
  return {
    water: summarizeContextWater(input.samples, input.floorSamples),
    window,
    floor,
  };
}
