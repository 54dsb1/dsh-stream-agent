// kernel/tool-index.ts —— 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（纯函数半边）
//
// 内核层纪律：零框架依赖、无 IO、无副作用。
//
// ## 核实结论（H2-⑦ 第一步，如实记录）
//
// DSH 宿主请求的 tools 数组**由本插件装配**：`StreamDriverConfig.nativeTools === true` 时，
// loop.ts 请求装配面把 `#currentSurface.schemas`（来自宿主 tools.schemas()，经 ToolSurface
// 会话首请求冻结）直接放进 StreamRequestOptions.tools（loop.ts wireTools 装配点）。即：
// **插件控制面包含「进请求的宿主工具定义列表」**（仅 nativeTools 通道；默认 false 时
// 请求不带 tools 数组，本特性无对象）。因此 Anthropic Tool Search Tool 模式可移植：
// 定义总量超阈值时，请求内只放被模型声明使用过的完整 schema + 一行式索引（进易变尾），
// 模型用 tf-call 声明某工具后，下一请求装配该工具的完整 schema。
//
// ## 缓存纪律
//
// deferred 定义不破坏 prompt cache：schema 的**原始顺序保持不变**（过滤保序，不重排），
// 索引行是纯内容函数（同一冻结面 + 同一 revealed 集合 → 同一字节），会话内恒定。

/** H2-⑦ 生效常量（normalize 后的形态；enabled 默认 false——实验特性）。 */
                                   
                   
                                                     
                   
                                         
                  
 

export const TOOL_INDEX_DEFAULTS                             = Object.freeze({
  enabled: false,
  maxChars: 10000,
  maxDefs: 15,
});

                                      
                            
                     
 

export function normalizeToolIndexOptions(raw         )                      {
  const warnings           = [];
  const out                   = { ...TOOL_INDEX_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === false) {
    out.enabled = false;
    return { options: out, warnings };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`toolIndexing 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`toolIndexing.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${TOOL_INDEX_DEFAULTS.enabled} 处理`);
  }
  for (const key of ['maxChars', 'maxDefs']         ) {
    const v = src[key];
    if (v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) out[key] = v;
    else warnings.push(`toolIndexing.${key} 必须是 ≥ 0 的整数，实际 ${fmt(v)}；已按默认 ${TOOL_INDEX_DEFAULTS[key]} 处理`);
  }
  return { options: out, warnings };
}

/** 声明面的最小形状（宿主 schema 条目；只读 name 字段与 JSON 序列化）。 */
                               
                 
 

                           
                    
     
                    
                                                        
                              
                           
                              
                                                    
                        
      

/**
 * 工具定义按需展开判定（纯函数）。总量（JSON 字符）≤ maxChars 且条数 ≤ maxDefs → full
 * （不索引）；超阈值 → deferred = 未被声明使用过的定义，请求只携带 revealed 子集
 * （保序过滤）+ 索引行；全部被声明使用过 → full（无需索引）。
 */
export function planToolIndex(
  schemas                         ,
  revealed                   ,
  opts                  ,
)                {
  if (!opts.enabled || schemas.length === 0) return { mode: 'full' };
  // 0 = 该阈值不启用（0.6.0 审查 P3）：maxChars/maxDefs 任一为 0 时只按另一维判定；
  // 两者都为 0 则没有可触发索引的条件（始终 full），避免 0 被当成"必超阈值"。
  const charsActive = opts.maxChars > 0;
  const defsActive = opts.maxDefs > 0;
  if (!charsActive && !defsActive) return { mode: 'full' };
  const totalChars = JSON.stringify(schemas).length;
  const overChars = charsActive && totalChars > opts.maxChars;
  const overDefs = defsActive && schemas.length > opts.maxDefs;
  if (!overChars && !overDefs) return { mode: 'full' };
  const revealedSet = new Set(revealed);
  const deferredNames           = [];
  const kept                 = [];
  for (const s of schemas) {
    const name = typeof s?.name === 'string' ? s.name : '';
    if (name !== '' && revealedSet.has(name)) kept.push(s);
    else if (name !== '') deferredNames.push(name);
    else kept.push(s); // 无 name 的畸形条目不过索引（原样保留，不静默丢弃）
  }
  if (deferredNames.length === 0) return { mode: 'full' };
  // S2-15（P8-r1）：`kept` 可能为空（尚无工具被 tf-call 声明使用过）。返回空数组是合法形态，
  // 但**调用方不得把空数组放进请求的 tools 字段**——宿主会 400。装配侧（loop.ts
  // #toolIndexForWire）在 `schemas.length === 0` 时省略 tools/toolChoice，索引行照常进尾块。
  return { mode: 'index', schemas: kept, deferredNames, indexLine: renderToolIndexLine(deferredNames) };
}

/** 一行式索引 + tf-call 检索声明（纯内容函数：同输入同字节；长度上限防御性截断）。 */
export function renderToolIndexLine(deferredNames                   )         {
  const names = deferredNames.join(', ');
  const trimmed = names.length > 2000 ? `${names.slice(0, 2000)}…` : names;
  return `[tf-tool-index] 本请求只携带你已声明使用的工具完整定义；其余可用工具（${deferredNames.length} 个）：${trimmed}。`
    + ` 要使用其中某个工具：用 <tf-call name="工具名"> 声明调用，下一个请求会自动带上它的完整定义。`;
}

function fmt(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
