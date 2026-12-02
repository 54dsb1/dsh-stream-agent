// kernel/tool-batch.ts —— 0.5.4（P6）：声明式批量执行（tf-batch）的纯函数半边
//
// 内核层纪律（与 tool-flow.ts / result-store.ts 同级）：零框架依赖、无 IO、无副作用。
// IO（glob 目录遍历、工具执行、落盘）全部由调用方（loop.ts）承担。
//
// ## 语法（正文 JSON，避免嵌套标签与 parser 冲突）
//
//   <tf-batch id="b1">{"ops":[
//     {"tool":"tf-read","path":"a.ts","select":"ERROR"},
//     {"tool":"tf-grep","pattern":"TODO","path":"src"}
//   ],"head":40}</tf-batch>
//
// ## 语义（plan §3-P6）
//
// - ops[] 只收只读族：tf-read / tf-grep / tf-glob / tf-call（只读族）；
//   写类与 barrier 类（tf-bash / tf-code / tf-ask / tf-final / tf-plan）不得进批。
// - 逐操作投影：select（字面子串或 `re:` 前缀正则，只留命中行）/ head（前 N 行）/
//   lines:"a-b"（1 基闭区间行段）/ count（只回命中数）。默认 head = 40。
// - forEach（tf-read）：一个 op 覆盖 N 个文件（glob 展开，上限 maxItems 默认 64）。
// - 上限：maxOps（默认 16）——超限整条拒绝并说明。
//
// 投影次序固定：lines → select → head → count（先定行段，再过滤命中，再截头部，
// 最后计数）。这个次序是"模型声明形状"的直接解释：lines 选范围，select 选行，
// head 防爆量，count 只要数字。

/** tf-batch 生效常量（normalize 后的形态；loop.ts 只读不写）。 */
                                   
                                                         
                   
                                                          
                 
                                                            
                   
                                    
                      
 

export const TOOL_BATCH_DEFAULTS                             = Object.freeze({
  enabled: true,
  maxOps: 16,
  maxItems: 64,
  defaultHead: 40,
});

/** 只读族白名单：写类与 barrier 类一律不进批（plan §3-P6，硬约束）。 */
export const BATCHABLE_TOOLS                    = Object.freeze(['tf-read', 'tf-grep', 'tf-glob', 'tf-call']);

/** 非 batchable 工具的 inline 错误文案（"该 op 报 inline 错误，其余照常"的那一半）。 */
export function nonBatchableReason(tool        )         {
  return `non-readonly-tool: ${tool} 不是只读族（tf-batch 只收 tf-read / tf-grep / tf-glob / tf-call 只读族）；`
    + '写类走 tf-write/tf-edit/tf-append（delayed，不进批），命令类（tf-bash / tf-code / tf-ask）单独声明。';
}

// ---------------------------------------------------------------------------
// body 解析（正文 JSON → ops 规格）
// ---------------------------------------------------------------------------

/** 单个 op 的声明规格（JSON 键已归一；attrs 只保留宿主映射需要的键）。 */
                              
               
                                                                                               
                                
                                                   
                    
                                     
                  
                
                 
                  
                                            
 

                         
                                                  
                                 

const OP_TOOL_KEYS = ['path', 'pattern', 'include', 'offset', 'limit']         ;

/**
 * 解析 tf-batch body（JSON）。失败返回结构化 error（调用方走结构化错误块，不静默）。
 * 宽容项：ops 元素的未知键忽略（与协议属性"未知降级丢弃"同纪律）；tool 缺失/非白名单
 * 不是解析失败——它是**逐操作**的 inline 错误（其余操作照常），由调用方判。
 */
export function parseBatchBody(body        )              {
  const trimmed = body.trim();
  if (trimmed === '') return { ok: false, error: 'body 为空：tf-batch 正文必须是 JSON 对象（含非空 ops 数组）' };
  let parsed         ;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, error: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}（核对引号转义）` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'body 必须是 JSON 对象（{"ops":[...]}），不是数组或标量' };
  }
  const src = parsed                           ;
  const rawOps = src['ops'];
  if (rawOps === undefined || rawOps === null) return { ok: false, error: '缺少 ops 数组（{"ops":[{"tool":"tf-read","path":"a.ts"}]}）' };
  if (!Array.isArray(rawOps)) return { ok: false, error: 'ops 必须是数组' };
  if (rawOps.length === 0) return { ok: false, error: 'ops 不能为空数组（一次批量至少声明 1 个操作）' };

  let head = TOOL_BATCH_DEFAULTS.defaultHead;
  if (src['head'] !== undefined) {
    const h = src['head'];
    if (typeof h === 'number' && Number.isInteger(h) && h > 0) head = h;
    // 非法 head 不拒整条：逐操作投影回落默认值（与协议属性降级同纪律），但 op 显式 head 为非法值时同样回落。
  }

  const ops                = [];
  for (let i = 0; i < rawOps.length; i++) {
    const raw = rawOps[i];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `ops[${i}] 必须是对象` };
    }
    const o = raw                           ;
    const tool = typeof o['tool'] === 'string' ? o['tool'].trim() : '';
    const attrs                         = {};
    for (const key of OP_TOOL_KEYS) {
      const v = o[key];
      if (typeof v === 'string' && v !== '') attrs[key] = v;
    }
    const op              = { tool, attrs };
    if (typeof o['select'] === 'string' && o['select'] !== '') op.select = o['select'];
    if (typeof o['head'] === 'number' && Number.isInteger(o['head']) && o['head'] > 0) op.head = o['head'];
    if (typeof o['lines'] === 'string' && /^\d+\s*-\s*\d+$/.test(o['lines'])) op.lines = o['lines'];
    if (o['count'] === true) op.count = true;
    if (tool === 'tf-call') {
      const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
      if (name !== '') op.callName = name;
      const args = o['args'] ?? o['arguments'];
      if (args !== undefined && args !== null && typeof args === 'object' && !Array.isArray(args)) {
        op.callArgs = args                           ;
      }
    }
    if (o['forEach'] !== undefined && o['forEach'] !== null && typeof o['forEach'] === 'object' && !Array.isArray(o['forEach'])) {
      const fe = o['forEach']                           ;
      if (typeof fe['glob'] === 'string' && fe['glob'] !== '') {
        op.forEach = { glob: fe['glob'] };
        if (typeof fe['path'] === 'string' && fe['path'] !== '') op.forEach.path = fe['path'];
      }
    }
    ops.push(op);
  }
  return { ok: true, ops, head };
}

// ---------------------------------------------------------------------------
// 逐操作投影（lines → select → head → count）
// ---------------------------------------------------------------------------

                                 
                  
                
                 
                  
 

                                   
                                 
               
                                                           
                  
 

/**
 * 对一段工具输出做投影。行切分口径与 result-store.countLines 一致（末尾换行不算空行）。
 * select：字面子串，或 `re:` 前缀的正则（正则源非法时返回 error，由调用方作 op 失败处理）。
 */
export function projectOutput(text        , spec                , defaultHead        )                                       {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let lines = body === '' ? [] : body.split('\n');
  if (spec.lines !== undefined) {
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(spec.lines);
    if (m !== null) {
      const from = Math.max(1, parseInt(m[1] , 10));
      const to = parseInt(m[2] , 10);
      lines = from > to ? [] : lines.slice(from - 1, to);
    }
  }
  let matcher                                     = null;
  if (spec.select !== undefined && spec.select !== '') {
    if (spec.select.startsWith('re:')) {
      let re        ;
      try {
        re = new RegExp(spec.select.slice(3));
      } catch (error) {
        return { error: `bad-select-regex: ${error instanceof Error ? error.message : String(error)}` };
      }
      matcher = (line) => re.test(line);
    } else {
      const needle = spec.select;
      matcher = (line) => line.includes(needle);
    }
  }
  if (matcher !== null) lines = lines.filter(matcher);
  const matched = lines.length;
  if (spec.count === true) return { text: String(matched), matched };
  const headN = spec.head !== undefined && spec.head > 0 ? spec.head : (Number.isInteger(defaultHead) && defaultHead > 0 ? defaultHead : TOOL_BATCH_DEFAULTS.defaultHead);
  if (lines.length > headN) lines = lines.slice(0, headN);
  return { text: lines.join('\n'), matched };
}

// ---------------------------------------------------------------------------
// P7c：单命令投影配置归一 + 属性 → 投影规格（tf-read / tf-peek 的 select/head/count）
// ---------------------------------------------------------------------------

/** P7c 生效常量（normalize 后的形态）。 */
                                    
                                                           
                   
 

export const PROJECTION_DEFAULTS                              = Object.freeze({ enabled: true });

                                       
                             
                     
 

/**
 * P7c 配置归一（与 normalizeToolBatchOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。
 * 接受 `projection: { enabled: boolean }`；`false` 是显式关断的简写；其余非法形态回默认。
 */
export function normalizeProjectionOptions(raw         )                       {
  const warnings           = [];
  const out                    = { ...PROJECTION_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === false) {
    out.enabled = false;
    return { options: out, warnings };
  }
  if (raw === true) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`projection 必须是对象、true 或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const enabled = (raw                           )['enabled'];
  if (enabled === undefined) return { options: out, warnings };
  if (typeof enabled === 'boolean') out.enabled = enabled;
  else warnings.push(`projection.enabled 必须是布尔值，实际 ${fmt(enabled)}；已按默认 ${PROJECTION_DEFAULTS.enabled} 处理`);
  return { options: out, warnings };
}

                                        
                                              
                              
                                                       
                       
 

/**
 * P7c：把单命令的投影属性（属性值都是字符串，解析时归一）转成投影规格。
 *  - select：字面子串，或 `re:` 前缀正则（正则源非法 → error，不静默）；
 *  - head：正整数字符串；非法值忽略（与协议属性"未知降级丢弃"同纪律）；
 *  - lines："a-b" 1 基闭区间行段；非法格式忽略；
 *  - count：仅字面 "true" 生效。
 * 无任何投影属性 → spec=null（行为与现状逐字节一致）。
 *
 * 注意（tf-read / tf-peek 的 `lines` 例外）：这两条命令的 `lines="a-b"` 由 parser 归一为
 * from_line/to_line 行段读取（0.4.2 修复，现状语义）——调用方在接线时必须先剔除 lines
 * 再调本函数，否则同一行段会被宿主读取和投影各切一次（双重切片 = 读错行）。
 */
export function projectionSpecFromAttrs(attrs                                  , enabled         )                        {
  if (!enabled) return { spec: null, error: null };
  const spec                 = {};
  const select = attrs['select'];
  if (typeof select === 'string' && select !== '') {
    if (select.startsWith('re:')) {
      try {
        new RegExp(select.slice(3));
      } catch (error) {
        return { spec: null, error: `bad-select-regex: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    spec.select = select;
  }
  const head = attrs['head'];
  if (head !== undefined && /^\d+$/.test(head) && Number(head) > 0) spec.head = Number(head);
  const lines = attrs['lines'];
  if (lines !== undefined && /^\d+\s*-\s*\d+$/.test(lines)) spec.lines = lines;
  if (attrs['count'] === 'true') spec.count = true;
  const hasAny = spec.select !== undefined || spec.head !== undefined || spec.lines !== undefined || spec.count === true;
  return hasAny ? { spec, error: null } : { spec: null, error: null };
}

// ---------------------------------------------------------------------------
// glob 匹配（forEach 展开；目录遍历 IO 在调用方，这里只做纯字符串匹配）
// ---------------------------------------------------------------------------

/**
 * glob → 全路径正则。支持"`**` 后跟 `/`"（任意深度含 0 层）、`**`（任意串）、`*`（单段内任意）、
 * `?`（单字符）；其余字符按字面量转义。路径分隔符统一 `/`（调用方负责归一）。
 * 注意：本注释不得出现"双星紧邻斜杠"的字面量——那会提前闭合块注释（真踩过）。
 */
const GLOB_META                      = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

export function globToRegExp(pattern        )         {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      // 字面量字符：元字符逐一反斜杠转义（不用字符类正则/模板内嵌元字符——与源码解析器兼容）
      out += GLOB_META.has(c) ? '\\' + c : c;
    }
  }
  return new RegExp(`^${out}$`);
}

// ---------------------------------------------------------------------------
// 配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警，不抛错不静默）
// ---------------------------------------------------------------------------

                                      
                            
                     
 

export function normalizeToolBatchOptions(raw         )                      {
  const warnings           = [];
  const out                   = { ...TOOL_BATCH_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) {
      out.enabled = false;
      return { options: out, warnings };
    }
    warnings.push(`toolBatch 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`toolBatch.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${TOOL_BATCH_DEFAULTS.enabled} 处理`);
  }
  const takeInt = (key                                       , min        )       => {
    const value = src[key];
    if (value === undefined) return;
    if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= min) {
      out[key] = value;
      return;
    }
    warnings.push(`toolBatch.${key} 必须是 ≥ ${min} 的整数，实际 ${fmt(value)}；已按默认 ${TOOL_BATCH_DEFAULTS[key]} 处理`);
  };
  takeInt('maxOps', 1);
  takeInt('maxItems', 1);
  takeInt('defaultHead', 1);
  return { options: out, warnings };
}

function fmt(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
