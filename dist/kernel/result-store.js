// kernel/result-store.ts —— 0.5.4（P5）：工具结果落文档，模型按需读取
//
// 问题：非 tf-read 的工具结果（tf-bash / tf-grep / tf-glob / tf-call …）超注入上限时
// 现行做法是 `capFeedbackText`（头 50% + 尾 12.5% + 中段省略量，对齐 dsh-flash-presets
// 0.3.4 tool-result-pruner）。头尾裁剪单价最低，但**中段整段丢失**——模型要中段只能
// 逐段 tf-peek 盲试。
//
// 本模块走的是另一条路（对齐 xuxiang-thinkflow `PROTOCOL.md` L223：短结果原样反馈，
// 长输出只给预览 + 原文引用与长度）：**原文写文件，注入只给预览与指针**。
//  - 中段一行不丢（文件是完整原文）；
//  - 模型可 `tf-read` 取全文、`tf-grep` 按字面定位、`tf-peek handle=…` 取行段；
//  - 单请求注入字节有界（预览行数/字符双上限）。
//
// 本文件是**纯函数 + 极小的路径/渲染逻辑**：IO 全部由调用方（loop.ts）注入，
// 内核零 fs 依赖（与 tool-flow.ts 同纪律）。

/** 结果落盘的生效常量（normalize 后的形态；loop.ts 只读不写）。 */
                                     
                                                 
                   
                                                  
              
                                                  
                         
                            
                       
                              
                       
 

export const RESULT_STORE_DEFAULTS                               = Object.freeze({
  enabled: true,
  dir: '.dsh-stream/obs',
  thresholdChars: 8192,
  previewLines: 40,
  previewChars: 2000,
});

/** 文件名（含扩展名）长度上限：win32 下压测常踩 255 字节限制，80 足够且可读。 */
export const RESULT_STORE_FILE_NAME_MAX = 80;

const FILE_EXTENSION = '.txt';

/**
 * 句柄 → 文件名。
 *
 * `obs:bash:b1@v1` → `obs-bash-b1-v1-<8hex>.txt`（只保留 `[A-Za-z0-9._-]`，其余字符段
 * 替换为单个 `-`，整体小写；清洗后为空 → `result-<8hex>.txt`；总长上限 80，超出截断
 * 基名；尾部 8 位哈希保证清洗/截断后仍单射）。
 *
 * 为什么不用句柄原文做文件名：句柄含 `:` `@`（win32 非法）与 `/`（路径分隔），
 * 直接落盘会把文件写进子目录或失败。
 */
export function storeFileName(handle        )         {
  const raw = String(handle);
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // 0.6.1 审计 P2：清洗 + 截断不是单射（`obs:read:A@v1` 与 `obs:read:a@v1`、或前缀
  // 相同的长 id 会落到同一文件，后写覆盖前写）。尾部固定附原句柄 8 位哈希。
  const suffix = `-${handleHash8(raw)}`;
  const stemBase = base === '' ? 'result' : base;
  const room = RESULT_STORE_FILE_NAME_MAX - FILE_EXTENSION.length - suffix.length;
  const stem = stemBase.length > room ? stemBase.slice(0, room) : stemBase;
  return `${stem}${suffix}${FILE_EXTENSION}`;
}

/** FNV-1a 32 位（零依赖、确定性；仅用于文件名去重，不作安全哈希）。 */
function handleHash8(text        )         {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

                                            
                   
                                           
                 
                                            
              
                                                         
                
                       
               
               
                       
               
                       
 

/**
 * 生成注入块正文（**整块**，含块头）。
 *
 * 首行保持 `[tf-stream:observation` 前缀：既有解析/测试按这个前缀识别观测块。
 * 与标准观测块的差别只在块头多三个字段（`store=` / `lines=` / `bytes=`）——
 * 它们是"原文在哪、多大"的事实，模型据此决定要不要取回。
 */
export function renderStoredResult(opts                           )         {
  const header = (opts.native ? `[handle=${opts.handle}` : `[tf-stream:observation handle=${opts.handle} key=${opts.key}`)
    + ` store=${opts.store} lines=${countLines(opts.text)} bytes=${utf8Bytes(opts.text)}]`;
  const preview = buildPreview(opts.text, opts.previewLines, opts.previewChars);
  if (opts.native) return header + '\n' + preview.text + (preview.complete ? '' : '\n… (full output in store)');
  const hint = `（按需取回：tf-read path="${opts.store}"；`
    + `定位用 tf-grep pattern="..." path="${opts.store}"；`
    + `行段用 tf-peek handle="${opts.handle}" from_line=.. to_line=..）`;
  const omitted = preview.complete
    ? ''
    // 全文已在文件里：这里给的是"省了多少"的事实，不是 capFeedbackText 的
    // 「中段省略 N 字符」——那条文案属于头尾裁剪回退面，两者必须可区分。
    : `\n…（中段省略：全文已落盘，共 ${countLines(opts.text)} 行 / ${utf8Bytes(opts.text)} 字节）`;
  return `${header}\n${preview.text}${omitted}\n${hint}`;
}

/** 行数口径：与文件一致（末尾换行不额外算一行空行）。 */
export function countLines(text        )         {
  if (text === '') return 0;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n').length;
}

/** UTF-8 字节数（不用 Buffer：内核零 node 依赖，TextEncoder 在浏览器/Node 一致）。 */
export function utf8Bytes(text        )         {
  return new TextEncoder().encode(text).length;
}

/** 前 `previewLines` 行、且不超过 `previewChars` 字符的预览；`complete` = 已覆盖全文。 */
export function buildPreview(text        , previewLines        , previewChars        )                                      {
  const lineLimit = Number.isFinite(previewLines) && previewLines > 0 ? Math.floor(previewLines) : RESULT_STORE_DEFAULTS.previewLines;
  const charLimit = Number.isFinite(previewChars) && previewChars > 0 ? Math.floor(previewChars) : RESULT_STORE_DEFAULTS.previewChars;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body.split('\n');
  const head = lines.slice(0, lineLimit).join('\n');
  const complete = head === body && head.length <= charLimit;
  if (head.length <= charLimit) return { text: head, complete };
  // 字符上限先到：截断到字符边界（\n 处回退，避免把一行切成半截看不懂）
  const cut = head.slice(0, charLimit);
  const at = cut.lastIndexOf('\n');
  const clipped = at > 0 ? cut.slice(0, at) : cut;
  return { text: `${clipped}\n…`, complete: false };
}

/** 归一结果：`options` 恒有效，`warnings` 必须由调用方告警（不得静默改语义）。 */
                                        
                              
                     
 

/**
 * 配置归一（宽松表）：未知/非法值一律回默认值并给出告警——不抛错（装配期不因一个
 * 拼错的开关拒载），也不静默（告警文案进 onWarning 通道）。
 *
 * 目录只接受**相对路径且不含 `..`**：落盘根必须是 projectDir 内部，否则一次配置
 * 失误就会往工作区外写文件（用户工作区边界是硬约束）。
 */
export function normalizeResultStoreOptions(raw         )                        {
  const warnings           = [];
  const out                     = { ...RESULT_STORE_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`resultStore 必须是对象，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;

  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`resultStore.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${RESULT_STORE_DEFAULTS.enabled} 处理`);
  }

  if (src['dir'] !== undefined) {
    const dir = typeof src['dir'] === 'string' ? src['dir'].trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    if (dir === '') {
      warnings.push(`resultStore.dir 必须是非空字符串，实际 ${fmt(src['dir'])}；已按默认 "${RESULT_STORE_DEFAULTS.dir}" 处理`);
    } else if (isAbsolutePath(dir) || dir.split('/').includes('..')) {
      warnings.push(`resultStore.dir 必须是 projectDir 内的相对路径（不得绝对路径/含 ".."），实际 "${dir}"；已按默认 "${RESULT_STORE_DEFAULTS.dir}" 处理`);
    } else {
      out.dir = dir;
    }
  }

  const takeInt = (key                                                    , min        )       => {
    const value = src[key];
    if (value === undefined) return;
    if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= min) {
      out[key] = value;
      return;
    }
    warnings.push(`resultStore.${key} 必须是 ≥ ${min} 的整数，实际 ${fmt(value)}；已按默认 ${RESULT_STORE_DEFAULTS[key]} 处理`);
  };
  takeInt('thresholdChars', 1);
  takeInt('previewLines', 1);
  takeInt('previewChars', 1);

  return { options: out, warnings };
}

function isAbsolutePath(dir        )          {
  return dir.startsWith('/') || /^[A-Za-z]:/.test(dir);
}

function fmt(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
