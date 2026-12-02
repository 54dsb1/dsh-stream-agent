// kernel/prefetch.ts —— 0.5.4（P7a）：投机预取 + 置信门控（纯函数半边）
//
// 内核层纪律（与 tool-batch.ts / tail-order.ts 同级）：零框架依赖、无 IO、无副作用。
// IO（文件存在性探测、读文件）全部由调用方（loop.ts）承担；本模块只产出
// 「候选路径的纯字符串解析」与「指针块文本」。
//
// ## 语义（plan §3-P7a）
//
// 批次读（tf-batch 或带读的批次）落定后，从命中文件的正文里提取 import/require 目标
// （相对路径与 `@/` 别名；解析不到就放弃，不强求），按候选解析出 projectDir 内的
// 高概率下一步读取（每批次 ≤ maxFiles=4 个文件、单文件 ≤ maxCharsPerFile=resultStore
// 预览量级），读到的内容进投机缓存（内存，会话生命周期）。
//
// ## 置信门控与零干扰（plan 验收口径）
//
// 门控命中 = 模型下一消息**真的声明了**读某个被预取的文件——此时该读取直接取自
// 预取缓存（省一次宿主工具执行），并在下一请求尾部固定位置给一个 <200 字符的
// 「预取可用」指针块（不灌全文；句柄可 tf-peek 取回）。
// 门控不命中（模型没声明读、内容没被用到）→ 零注入零开销：条目在下一个装配边界
// 静默丢弃，只落台账（plugin:tf-agent/prefetch event=drop），不进任何请求。
//
// ## 投机失败静默（plan 硬约束）
//
// 预取不是模型声明的命令——它失败（import 目标不存在 / 读不到 / 命中密钥路径拒读）
// 一律静默放弃并记台账，**不进** [tf-stream:error]（不变量 3 的"失败可见"只针对
// 模型声明的命令）。

/** P7a 生效常量（normalize 后的形态；loop.ts 只读不写）。 */
                                             
                                                       
                   
                                              
                   
                                                            
                          
 

export const PREFETCH_DEFAULTS                                       = Object.freeze({
  enabled: false,
  maxFiles: 4,
  maxCharsPerFile: 2000,
});

/** spec 硬上限：每批次 ≤4 个文件（配置再大也被钳住）。 */
export const PREFETCH_MAX_FILES_HARD_CAP = 4;

                                     
                                      
                     
 

/**
 * P7a 配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。
 * 只有显式 `{ enabled: true }` 才开启；未定义/拼错/false 一律默认关闭（回退点：
 * 逐字节现状，预取零代码路径）。
 */
export function normalizePrefetchOptions(raw         )                     {
  const warnings           = [];
  const out                             = { ...PREFETCH_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) return { options: out, warnings };
    warnings.push(`speculativePrefetch 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`speculativePrefetch.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${PREFETCH_DEFAULTS.enabled} 处理`);
  }
  if (src['maxFiles'] !== undefined) {
    const v = src['maxFiles'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 1) {
      // 硬上限钳制：spec 承诺每批次 ≤4 个文件，超配只告警不越界
      if (v > PREFETCH_MAX_FILES_HARD_CAP) {
        out.maxFiles = PREFETCH_MAX_FILES_HARD_CAP;
        warnings.push(`speculativePrefetch.maxFiles=${v} 超过硬上限 ${PREFETCH_MAX_FILES_HARD_CAP}，已钳制（plan §3-P7a 承诺 ≤4 文件/批次）`);
      } else {
        out.maxFiles = v;
      }
    } else {
      warnings.push(`speculativePrefetch.maxFiles 必须是 ≥ 1 的整数，实际 ${fmt(v)}；已按默认 ${PREFETCH_DEFAULTS.maxFiles} 处理`);
    }
  }
  if (src['maxCharsPerFile'] !== undefined) {
    const v = src['maxCharsPerFile'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 1) out.maxCharsPerFile = v;
    else warnings.push(`speculativePrefetch.maxCharsPerFile 必须是 ≥ 1 的整数，实际 ${fmt(v)}；已按默认 ${PREFETCH_DEFAULTS.maxCharsPerFile} 处理`);
  }
  return { options: out, warnings };
}

// ---------------------------------------------------------------------------
// import/require 目标提取（纯文本扫描；不解析 AST——预取是启发式，够用即可）
// ---------------------------------------------------------------------------

const SPECIFIER_PATTERNS                    = [
  /(?:import|export)\s+(?:type\s+)?[^'"()]*?\bfrom\s+['"]([^'"\n]+)['"]/g,
  /\bimport\s+['"]([^'"\n]+)['"]/g, // 副作用 import 'x'
  /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g, // 动态 import('x')
  /\brequire\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g, // require('x')
];

/**
 * 从源码正文提取 import/require 目标（保序、去重）。
 * 只返回**可本地解析**的说明符：相对路径（`./` `../`）与 `@/` 别名；
 * 裸包名（`node:fs`、`lodash` 等）不在 projectDir 内，直接不返回（不强求）。
 */
export function extractImportSpecifiers(source        )           {
  const out           = [];
  const seen = new Set        ();
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let m                        ;
    while ((m = pattern.exec(source)) !== null) {
      const spec = m[1] .trim();
      if (spec === '' || seen.has(spec)) continue;
      if (!isPrefetchableSpecifier(spec)) continue;
      seen.add(spec);
      out.push(spec);
    }
  }
  return out;
}

/** 只有相对路径与 `@/` 别名可预取（裸包名 / node: 协议 / 动态形态一律放弃）。 */
export function isPrefetchableSpecifier(spec        )          {
  return spec.startsWith('./') || spec.startsWith('../') || spec === '@' || spec.startsWith('@/');
}

/** 预取候选的扩展名试探面（依次拼在说明符解析结果之后）。 */
const EXT_CANDIDATES                    = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];

/**
 * 把一个 import 说明符解析成**projectDir 相对的 posix 候选路径列表**（纯字符串代数，
 * 不碰文件系统；存在性由调用方探测）。
 *
 *  - 相对路径：相对**源文件所在目录**解析（`./util` 在 `src/a.ts` 里 → `src/util`）；
 *  - `@/x`：按 projectDir 根别名解析（→ `x`）；
 *  - 逐个扩展名/目录索引候选展开（`src/util` → `src/util.ts` / `src/util/index.ts` …）。
 * 输出已归一（无 `.`/`..` 段、统一 `/`）；源路径无法定位时返回空（解析不到就放弃）。
 */
export function resolvePrefetchCandidates(specifier        , sourceRelPath        )           {
  const sourceDir = posixDirname(normalizePosix(sourceRelPath));
  if (sourceDir === null) return []; // 源文件路径未知 → 无法解析相对目标（放弃，不强求）
  let base        ;
  if (specifier.startsWith('@/')) {
    base = normalizePosix(specifier.slice(2));
  } else {
    const joined = `${sourceDir === '' ? '' : `${sourceDir}/`}${specifier}`;
    base = normalizePosix(joined);
  }
  if (base === '' || base.startsWith('..') || base.startsWith('/')) return [];
  const out           = [];
  const seen = new Set        ();
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${base}${ext}`;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

/** 投机缓存键：路径归一（反斜杠 → `/`，剥开头 `./`，`..` 段收敛）。 */
export function normalizePrefetchKey(rawPath        )         {
  const norm = normalizePosix(rawPath);
  return norm.startsWith('./') ? norm.slice(2) : norm;
}

// ---------------------------------------------------------------------------
// 指针块渲染（门控命中才注入；<200 字符预算）
// ---------------------------------------------------------------------------

/** 指针块字符预算（选型依据见模块头注与验收报告：极小、进请求 token 代价可忽略）。 */
export const PREFETCH_POINTER_BUDGET = 200;

/**
 * 「预取可用」指针块（门控命中才注入，格式对齐既有 `[tf-stream:*` 块风格）。
 *
 * 形态：`[tf-stream:prefetch hits=N]（…paths…；原文行段用 tf-peek handle="<观测块内句柄>" 取回）`
 * ——不灌全文；句柄在**上方观测块**里（观测块是层 0、指针块是层 2，tail-order 保证
 * 指针块永远排在观测块之后，"上方"指涉恒成立）。
 * 超预算时按路径逐个收缩到 `…`，**块头与取回指引永不省略**（可操作性 > 路径细节）。
 */
export function renderPrefetchPointer(paths                   )         {
  let shown = 0;
  while (shown < paths.length && buildPointerBody(paths.slice(0, shown + 1), paths.length).length <= PREFETCH_POINTER_BUDGET) {
    shown += 1;
  }
  if (shown === 0) {
    // 一条路径都放不下（极端长路径）：收缩为计数形态——取回指引仍然完整
    return `[tf-stream:prefetch hits=${paths.length}]（命中投机预取；原文行段用 tf-peek 取回）`;
  }
  return buildPointerBody(paths.slice(0, shown), paths.length);
}

function buildPointerBody(shown                   , total        )         {
  const omitted = shown.length < total ? ` …（其余 ${total - shown.length} 个）` : '';
  return `[tf-stream:prefetch hits=${total}]（命中投机预取：这些读取未执行宿主工具——${shown.join(', ')}${omitted}；原文行段用 tf-peek handle="<上方观测块内句柄>" 取回）`;
}

function normalizePosix(p        )         {
  const unified = p.replace(/\\/g, '/');
  const segments           = [];
  for (const seg of unified.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      // 弹栈；栈空则保留（调用方会因 `..` 开头放弃）
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else segments.push('..');
    } else {
      segments.push(seg);
    }
  }
  return segments.join('/');
}

function posixDirname(p        )                {
  const at = p.lastIndexOf('/');
  if (p === '' || p.includes('..')) return null;
  return at === -1 ? '' : p.slice(0, at);
}

function fmt(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
