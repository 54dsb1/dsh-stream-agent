/**
 * kernel/obs.ts —— 观测登记与信息增益分类（M2）
 *
 * 内核层纪律：零框架依赖（不 import 任何 @deepseek-ai/*）、无 IO 副作用、
 * 全部依赖走构造注入（BlobSink 是唯一 IO 出口，默认内存实现）。
 * 本文件不 import 任何模块（连 node:crypto 都不用）——内容寻址（sha256）
 * 归 state.ts 管，这里只需要一个"内容是否变化"的判定哈希（FNV-1a 足够）。
 *
 * info_gain 三档反馈形态（0.5.1 / 2.2 对齐上游 max_content_chars=0：默认全文回灌）：
 * | info_gain | 触发条件                                       | 处理                     |
 * |-----------|-----------------------------------------------|--------------------------|
 * | full      | read/grep/glob/web/test/build 的首次或变化输出；| 放行注入（全文/骨架）     |
 * |           | 一切执行失败                                   |                          |
 * | handle    | write/append/mkdir/office/goal 的成功回执       | 句柄化，不注入            |
 * | dedup     | 重复观测、内容哈希未变、空输出                   | 只记 ledger，回灌去重字面量 |
 *
 * 命名与 request 记录的 feedbackBytes 三桶（full/dedup/handle）逐字一致——字节可外部复算。
 *
 * 计数器口径（对齐 08 号任务书 eval/METRICS.md：injected_ratio = injected / produced）：
 * - produced：observe() 收到的每一条观测（含 none）；
 * - injected：实际交给装配器进入模型上下文的观测负载条数——
 *   high 首次骨架、饥饿升级骨架、tf-peek 取回片段、以及 none 时回灌的
 *   "内容未变化"字面量（它同样占请求体积，如实计入）；
 * - peeked：peek() 调用次数（peek 的产出同时计入 injected，见上）。
 * 口径若变，只改上报层，不改本文件逻辑。
 */

import { redactSecrets } from './security.js';

/** 工具族：分类器的输入粒度 */
                        
                                                                   
                                                                                          
                                                                                             
                                                                   
                                                                                      
                                                                                             
                                                          // 未识别工具：默认按 low（默认不回灌）

                                                   

                                   
                                                          
               
                              
              
                                                  
              
                  
                  
                                                     
                  
 

                                 
                      
                              
                 
 

                                        
                                        
                    
                                                            
                       
 

// ---------------------------------------------------------------------------
// 分类器（纯函数）
// ---------------------------------------------------------------------------

const HIGH_GAIN_FAMILIES                          = new Set([
  'read', 'grep', 'glob', 'web', 'test', 'build', 'code',
  'skill', 'agent', 'job', 'ask',
  // 0.5.2（审计 C1）：bash 成功输出必须可见——上游 thinkflow 把 shell stdout 原样回给模型；
  // 只记回执时模型跑完 `npm test`/`git status` 看不到任何内容，只能重跑或凭空猜。
  // 走 high 族语义：首次或内容变化 → full，重复且未变 → dedup（不会重复烧 token）。
  'bash',
]);
const LOW_RECEIPT_FAMILIES                          = new Set([
  'write', 'append', 'mkdir', 'office', 'goal',
]);

/** 工具名 → 工具族。tf-* 命令名与其同族名一一对应；未知工具归 other。 */
export function classifyTool(tool        )             {
  const t = tool.toLowerCase();
  if (t === 'tf-read' || t === 'read' || t === 'read_file' || t === 'cat' || t === 'read_image' || t === 'tf-stat' || t === 'stat_file') return 'read';
  if (t === 'tf-write' || t === 'write' || t === 'write_file' || t === 'edit' || t === 'tf-edit' || t === 'apply_patch'
    || t === 'tf-mv' || t === 'tf-rm' || t === 'move_file' || t === 'rename_file' || t === 'delete_file' || t === 'remove_file') return 'write';
  // P8-r3（S3-8）：别名对称——写入族此前只认 write_file/read_file，`edit_file` /
  // `append_file` / `delete_file` / `move_file` / `rename` / `copy_file` 全部落到 other，
  // 结果被当成「低增益回执」或（更糟）在 tf-call 写族判定里漏掉（预取/缓存不失效）。
  if (t === 'edit_file' || t === 'patch_file' || t === 'delete_file' || t === 'remove_file'
    || t === 'move_file' || t === 'rename' || t === 'rename_file' || t === 'copy_file' || t === 'create_file') return 'write';
  if (t === 'tf-peek' || t === 'peek') return 'read';
  if (t === 'tf-bash' || t === 'bash' || t === 'shell') return 'bash';
  if (t === 'tf-code' || t === 'run_code') return 'code';
  if (t === 'tf-append' || t === 'append' || t === 'append_file') return 'append';
  if (t === 'mkdir' || t === 'tf-mkdir') return 'mkdir';
  if (t === 'tf-grep' || t === 'grep' || t === 'search' || t === 'grep_search') return 'grep';
  if (t === 'tf-glob' || t === 'glob' || t === 'list' || t === 'ls') return 'glob';
  if (t.startsWith('web') || t === 'fetch' || t === 'http') return 'web';
  // v0.4.0：tf-call 透传的宿主工具名归类（standard/ptc 面的对等工具）。familyHint 优先级
  // 高于前缀猜测：ask_user_question 是阻塞交互，回答必须可见（high）；skill 装载改变会话
  // 行为；subagent 的产出就是报告本体；job/schedule 的 listing/output 是内容型。
  if (t === 'ask_user_question' || t.startsWith('ask')) return 'ask';
  if (t === 'skill' || t.endsWith('_skill')) return 'skill';
  if (t === 'subagent' || t === 'subagent_fork' || t === 'workflow' || t === 'task' || t === 'agent') return 'agent';
  if (t.startsWith('job_')) return 'job';
  if (t.startsWith('schedule_')) return 'job';
  // 0.3.0：office_* 工具更名为 document_*（dsh-tool-document）；两代同名族归类一致。
  if (t.startsWith('office_') || t.startsWith('document_') || t === 'present') return 'office';
  if (t.startsWith('goal') || t.endsWith('_goal')) return 'goal';
  if (t === 'todo_write') return 'write';
  if (t === 'exit_plan_mode') return 'ask';
  if (t === 'test' || t === 'run_tests') return 'test';
  if (t === 'build' || t === 'compile') return 'build';
  // P8-r3（S3-8）：保守兜底——名字里带写族动词的工具一律归 write（宁可当"低增益回执"、
  // 并让预取/缓存失效，也不要把一个真实写入当成 other 只回执）。放在所有具体规则之后，
  // 不改变任何已登记工具的分类。
  if (/(^|[_\-. ])(write|edit|append|patch|delete|remove|move|rename|copy|truncate|replace)([_\-. ]|$)/.test(t)) return 'write';
  return 'other';
}

/**
 * 规则式分类。规则表见文件头注释，顺序即优先级：
 * 失败 > 空输出 > 族别（high 族结合"是否首次/内容是否变化"判定）。
 */
export function classify(input                  , ctx                        )                 {
  if (!input.ok) {
    return { info_gain: 'full', reason: 'execution-failure' };
  }
  if (input.content === '') {
    return { info_gain: 'dedup', reason: 'empty-output' };
  }
  const family = classifyTool(input.tool);
  if (LOW_RECEIPT_FAMILIES.has(family)) {
    return { info_gain: 'handle', reason: 'successful-write-receipt' };
  }
  if (HIGH_GAIN_FAMILIES.has(family)) {
    const hash = ctx?.contentHash ?? hashContent(input.content);
    // 首次（无历史）或内容已变化（新版本）→ high；重复且哈希未变 → none
    if (ctx?.lastHash === undefined) {
      return { info_gain: 'full', reason: `first-observation:${family}` };
    }
    if (ctx.lastHash === hash) {
      return { info_gain: 'dedup', reason: 'duplicate-observation' };
    }
    return { info_gain: 'full', reason: `content-changed:${family}` };
  }
  // other：未知工具，保守处理为低增益回执（默认不回灌哲学）
  return { info_gain: 'handle', reason: 'unknown-tool-receipt' };
}

// ---------------------------------------------------------------------------
// 行骨架（O1：观测三档返回）
// ---------------------------------------------------------------------------

                                                                          

                          
               
               
                  
 

                               
                     
                                 
                                                           
                                   
                                                 
                                                         
 

// 关键行匹配规则。同一行命中多类时按 error > class > def > import > heading 取主标签。
const KEY_LINE_RULES                                               = [
  ['error', /error|fail/i],
  ['class', /^\s*(export\s+)?(abstract\s+)?class\b|\bclass\b/],
  ['def', /^\s*(export\s+)?(async\s+)?function\b|^\s*(pub\s+|pub(?:\(crate\))?\s+)?def\s|^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s*)?\(/],
  ['import', /^\s*(import\b|from\s+\S+\s+import\b)|\brequire\s*\(|^\s*#include\b|^\s*using\s+/],
  ['heading', /^#{1,6}\s+/],
];

function matchKeyLine(line        )                    {
  for (const [tag, re] of KEY_LINE_RULES) {
    if (re.test(line)) return tag;
  }
  return null;
}

/** 行骨架渲染：信息密度优先于字符截断（O1）。 */
export function renderSkeleton(text        )               {
  const lines = text.split('\n');
  // 去掉末尾因换行产生的空行（"a\n" → ['a', ''] 的最后一个空行不计入总行数）
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const nonEmptyRanges                          = [];
  let start                = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== '') {
      if (start === null) start = i + 1;
    } else if (start !== null) {
      nonEmptyRanges.push([start, i]);
      start = null;
    }
  }
  if (start !== null) nonEmptyRanges.push([start, lines.length]);
  const keyLines            = [];
  const samples                                        = [];
  for (let i = 0; i < lines.length; i++) {
    const tag = matchKeyLine(lines[i]);
    if (tag !== null) keyLines.push({ line: i + 1, text: lines[i], tag });
    if (samples.length < 3 && lines[i].trim() !== '') samples.push({ line: i + 1, text: lines[i] });
  }
  return { totalLines: lines.length, nonEmptyRanges, keyLines, samples };
}

/** 骨架 → 确定性文本（装配器注入用；同一骨架渲染结果逐字节一致）。 */
export function skeletonToText(s              )         {
  const ranges = s.nonEmptyRanges
    .map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`))
    .join(', ');
  const keys = s.keyLines
    .map((k) => `  L${k.line} [${k.tag}] ${k.text}`)
    .join('\n');
  const samples = s.samples
    .map((k) => `  L${k.line} ${k.text.length > 200 ? `${k.text.slice(0, 200)}…` : k.text}`)
    .join('\n');
  return `[骨架] 共 ${s.totalLines} 行\n非空区间: ${ranges || '(空)'}\n关键行:\n${keys || '  (无)'}\n样本（前 3 行）:\n${samples || '  (空)'}`;
}

// ---------------------------------------------------------------------------
// 句柄目录与差分（O3）
// ---------------------------------------------------------------------------

                                                      

                              
                 
              
                  
                                           
              
                    
 

                                 
                       
                         
                       
 

/** 自 sinceSeq 以来的目录增量（O3：装配器只注入增量，不重注入整段目录）。 */
                                    
                 
              
                     
                  
              
                      
                 
 

                                
                                                                  
                                                        
                                         

                                    
                        
                      
                 
                                                     
              
                              
 

                              
                   
                   
                 
 

/** none 档回灌的字面量（README O1：返回字面量"内容未变化"） */
export const UNCHANGED_TEXT = '内容未变化'         ;

/**
 * BlobSink：唯一 IO 出口（红线）。与 state.ts 的 BlobSink 结构兼容——
 * 02 号工作包落地后由适配层（07）把它的实现注入进来；缺省用内存实现。
 */
                           
                                          
 

export class InMemoryBlobSink                     {
          map = new Map                ();
  put(ref        , content        )       {
    this.map.set(ref, content);
  }
  get(ref        )                     {
    return this.map.get(ref);
  }
}

                                   
                                                        
                               
                         
                  
     
                                                   
                                                   
     
                       
     
                                            
                                                                     
                                               
                            
     
                   
 

                            
                 
              
                  
                   
                  
                 
 

                     
                 
              
                  
              
 

const DEFAULT_STARVATION_THRESHOLD = 5;

/**
 * 观测账本：登记 + 分类 + 骨架 + 目录差分 + 计数器 + 饥饿防线。
 * 0.5.0 增：已投递 span 账本（§7.3(2)，D5 修复——重复取回同一区间不再重复付费）、
 * request:N 句柄别名（§7.6）、取回度量（§7.4）。
 * 每个任务一个实例（reset() 或直接 new）。
 */
/**
 * 0.6.0（PE-1）：query 未命中时的候选行段。命中率不足的主因是"只能盲试"——
 * 未命中必须给出可执行线索（行号 + 首行），且不调模型、不改参数。
 *
 * 排序：按查询词在该行的命中次数降序，行号升序兜底；零命中也给候选（文件头部若干行），
 * 绝不返回空（"未命中 100% 有候选"）。总长受 maxChars 约束（默认 2000）。
 */
                                 
               
               
                
 

export function queryCandidates(
  content        ,
  query        ,
  opts                                        = {},
)                   {
  const lines = content.split('\n');
  const maxChars = Math.max(120, opts.maxChars ?? 2000);
  const limit = Math.max(1, opts.limit ?? 3);
  // 查询词：整串 + 按非字母数字切分出的词（中文按整串，避免把"配置项"切成单字）
  const whole = query.trim();
  const terms = new Set        ();
  if (whole !== '') terms.add(whole);
  for (const t of whole.split(/[^\p{L}\p{N}_]+/u)) {
    if (t !== '' && t !== whole) terms.add(t);
  }
  const scored                   = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i] ;
    if (text.trim() === '') continue;
    let score = 0;
    for (const term of terms) {
      if (term === '') continue;
      let from = 0;
      while (true) {
        const hit = text.indexOf(term, from);
        if (hit < 0) break;
        score += 1;
        from = hit + Math.max(1, term.length);
      }
    }
    scored.push({ line: i + 1, text: text.trim().slice(0, 120), score });
  }
  const ranked = scored
    .filter((c) => c.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.line - b.line));
  const picked                   = [];
  const seenLines = new Set        ();
  const push = (c                )       => {
    if (picked.length >= limit || seenLines.has(c.line)) return;
    picked.push(c);
    seenLines.add(c.line);
  };
  for (const c of ranked) push(c);
  // 零命中/命中不足：用文件头部行补足（候选必须有，但不冒充"命中"）
  if (picked.length < limit) {
    for (const c of scored) {
      if (picked.length >= limit) break;
      push({ ...c, score: 0 });
    }
  }
  // 总长上限：逐条裁剪（宁可少一条也不超预算）
  const out                   = [];
  let used = 0;
  for (const c of picked) {
    const cost = `L${c.line} ${c.text}`.length + 1;
    if (used + cost > maxChars) {
      // 0.6.0 复查修复（O2）：头注释承诺"绝不返回空"——此前第一条即超预算时整体
      // break 返回 []。现在至少保留一条（裁剪到剩余预算内），契约成立。
      if (out.length === 0) {
        const room = Math.max(1, maxChars - used - 1);
        out.push({ line: c.line, text: c.text.slice(0, room), score: c.score });
      }
      break;
    }
    out.push(c);
    used += cost;
  }
  return out;
}

/** 0.6.0（PE-3）：句柄的外部文件绑定——read 时登记的快照（path + mtimeMs + size + 可选 sha16）。
 *
 * v0.6.6 数据新鲜度：`sha16` 是登记时磁盘内容的 sha256 前 16 位（能算则算，算不到不编造）。
 * 它不改变"是否 stale"的判定主路径（mtime+size 仍然最便宜且足够），只给 `[stale]` 行
 * 提供**可核对的内容证据**：模型能看到"句柄登记时是哪个版本、现在磁盘是哪个版本"。
 */
                              
               
                  
               
                 
 

/** 快照与当前 stat 是否不一致（mtime / size / 已知 sha16 任一变化 = 文件已变）。纯函数。 */
export function isBindingStale(binding             , current                                                          )          {
  if (binding.mtimeMs !== current.mtimeMs || binding.size !== current.size) return true;
  // sha16 只有两边都真实可得时才比较：拿不到哈希（过大/密钥/IO 失败）不制造结论。
  return binding.sha16 !== undefined && current.sha16 !== undefined && current.sha16 !== null
    && binding.sha16 !== current.sha16;
}

/** `[stale]` 的触发来源：stat 变化 / 插件写入后 tombstone / 文件已不存在。 */
                                                         

/** 0.6.0（PE-3）：`[stale]` 一行文案（模型必须知道"内容变了"，不许静默替换旧文）。
 *
 * v0.6.6：带登记时 sha 与当前 sha（可得时）——模型/审核者不用只信 mtime；
 * `written` 表示同一路径在本句柄登记后发生过写入（tombstone），即使 stat 未变也判 stale。
 */
export function staleLine(
  binding             ,
  current                                                                 ,
  reason              = 'stat',
)         {
  const reg = `登记时 mtime=${Math.round(binding.mtimeMs)} size=${binding.size}`
    + (binding.sha16 !== undefined && binding.sha16 !== '' ? ` sha=${binding.sha16}` : '');
  if (current === null) {
    return `[stale] handle 对应的文件已不存在（${binding.path}）：${reg}。请重新 tf-read 或核对路径。`;
  }
  const cur = `当前 mtime=${Math.round(current.mtimeMs)} size=${current.size}`
    + (current.sha16 !== undefined && current.sha16 !== null && current.sha16 !== '' ? ` sha=${current.sha16}` : '');
  const what = reason === 'written'
    ? `handle 对应的文件在本句柄登记后已被写入（${binding.path}）`
    : `handle 对应的文件已变更（${binding.path}）`;
  return `[stale] ${what}：${reg}，${cur}。旧文本不代表当前内容——请重新 tf-read 该文件后再取回。`;
}

export class ObservationLedger {
                   threshold        ;
                   sink          ;
           spanLedgerEnabled         ;
                   redactEnabled         ;

          seqCounter = 0;
                   contentByHandle = new Map                ();
                   lastHashByKey = new Map                ();
                   versionByKey = new Map                ();
                   handleByKey = new Map                ();
  /**
   * 0.6.1（issue：`tf-peek obs:glob:gl2@v1` → unknown-handle，而实际登记的是 @v2）：
   * handle = `obs:<family>:<callId>@v<version>`，其中 callId 是工具调用的唯一 id。
   * version 记的是**同一 key** 的第几次产出（key 可能是 path/tool 名，跨调用共享），
   * 所以模型从上一个调用 `gl1@v1` 类推 `gl2@v1` 会取不回来。callId 唯一 ⇒ 任一
   * 版本后缀都指向同一次调用，按前缀回退到最新版本是安全且符合意图的。
   */
                   latestByCallPrefix = new Map                ();
                   dirByKey = new Map                          ();
                   lowRecords              = [];
                   ledger                      = [];

  // ---- 0.5.0：span 账本与取回度量（§7.3/§7.4）----
  /** 已投递区间账本：handle → [{from,to,req,contentHash}]。spanLedger=false 时不写入（回退点）。 */
                   deliveredSpans = new Map                         ();
  /** handle → 最近一次投递时的全文哈希（变化检测：正文变了就不能说 [unchanged]）。 */
                   hashByHandle = new Map                ();
  /** request:N → 该请求句柄化的段句柄（长上下文压缩段的取回别名）。 */
                   handlesByRequest = new Map                  ();
  /** 取回请求计数（tf-peek 语义的调用数；§7.4 peek_requests_per_task 分子）。 */
          peekRequestTotal = 0;
  /** 命中已投递且未变化的取回数（redundant_peek_ratio 分子；命中即省一次正文投递）。 */
          redundantHits = 0;
  /** 取回原文累计字节（deref_bytes）。 */
          derefBytes = 0;
  /** 产出原文累计字节（produced_bytes：observe() 收到的内容字节合计）。 */
          producedBytes = 0;
  /** 每 handle 取回次数（k_mean 用）。 */
                   peekCountByHandle = new Map                ();

          injectedTotal = 0;
          producedTotal = 0;
          peekedTotal = 0;
          drySteps = 0;
  /** 0.6.0（PE-3）：句柄 → 外部文件绑定（read 时登记的 mtime+size 快照）。 */
                   fileBindings = new Map                     ();
  /**
   * P8-r2（S3-8）：fileBindings 的**容量上限**（512）。绑定随 tf-read 增长、生命周期横跨
   * 整个会话——不设上限时长会话会无限积累。超限按登记序淘汰最旧（LRU 近似：重登记即回尾）。
   */
  static          FILE_BINDINGS_MAX = 512;
  /** 登记序（handle，最近登记在尾）——contentIdentityEntries 倒序遍历用，不整表拷贝。 */
                   fileBindingOrder           = [];
  /** 0.6.0 审查 P2：任务纪元。绑定保留给 PE-3 的 stat 校验（跨任务仍须判 stale），
   *  但内容状态块只取**本任务**登记的文件（旧任务的 path 不得进入新任务）。 */
          taskEpoch = 0;
                   fileBindingEpoch = new Map                ();

  // ---- v0.6.6 数据新鲜度：写后 tombstone（绑定被淘汰后仍能判 stale）----
  /**
   * 句柄 → 轻量登记戳（path + 登记时 stat + 登记时的路径纪元）。**独立于 512 条的
   * fileBindings 上限**：即使绑定被淘汰，取回时仍能按 path 判"本句柄登记后该路径是否被写过"。
   * 上限 2048（远大于单任务实际读文件数；超限淘汰最旧，且淘汰后仍有 stat 校验兜底）。
   */
                   bindingStamps = new Map                                                                  ();
                   bindingStampOrder           = [];
  static          BINDING_STAMPS_MAX = 2048;
  /** path → 写入纪元（每次插件写入 +1）。读到旧纪元的句柄 = 文件在登记后被写过。 */
                   pathEpoch = new Map                ();
                   pathEpochOrder           = [];
  static          PATH_EPOCH_MAX = 4096;
  /** 未知路径写入（tf-code / 无路径写类工具）→ 全局纪元 +1：所有已登记句柄判 stale。 */
          globalEpoch = 0;

  constructor(options                   = {}) {
    const t = options.starvationThreshold ?? DEFAULT_STARVATION_THRESHOLD;
    if (!Number.isInteger(t) || t < 1) {
      throw new RangeError(`starvationThreshold must be an integer >= 1, got ${options.starvationThreshold}`);
    }
    this.threshold = t;
    this.sink = options.sink ?? new InMemoryBlobSink();
    this.spanLedgerEnabled = options.spanLedger !== false;
    this.redactEnabled = options.redact !== false;
  }

  // ------------------------------------------------------------------
  // 0.5.0 span 账本（§7.3(2)）：已投递区间去重（D5 修复）
  // ------------------------------------------------------------------

  /**
   * 登记一次"已投递"（read/peek 的正文进入模型上下文时调用）。
   * spanLedger=false（回退点）时只计数不记账（行为等价 0.4.0）。
   */
  recordDelivered(handle        , fromLine        , toLine        , requestSeq        )       {
    if (!this.spanLedgerEnabled) return;
    handle = this.resolveHandle(handle);
    const content = this.contentByHandle.get(handle);
    if (content === undefined) return;
    const lines = content.split('\n');
    const from = Math.max(1, Math.floor(fromLine));
    const to = Math.min(lines.length, Math.floor(toLine));
    if (from > to) return;
    const contentHash = this.hashByHandle.get(handle) ?? hashContent(content);
    const spans = this.deliveredSpans.get(handle) ?? [];
    spans.push({ from, to, req: requestSeq, contentHash });
    this.deliveredSpans.set(handle, spans);
  }

  /**
   * 0.5.3r3：历史被收缩（压缩 / 段边界）后，**已投递**的区间不再在上下文里。
   * 不清账会让 `peekWithLedger` 对已丢内容回 `[unchanged] "与 req#N 投递内容一致"`——
   * 模型据此以为内容还在，实际要靠 request:N 冷门通道才取得回。这里整体失效（保守：
   * 宁可重新投递一次，也不谎报"已在上下文"）。
   * 返回清掉的记录条数，供台账记账（不静默）。
   */
  invalidateDelivered(reason        )         {
    let dropped = 0;
    for (const spans of this.deliveredSpans.values()) dropped += spans.length;
    this.deliveredSpans.clear();
    // 0.5.3r3b：**dedup 记忆也要清**。否则压缩丢了正文之后，模型重读同一文件仍被判
    // dedup（hash 相同）→ 装配器 continue → 连一行 [unchanged] 都没有，模型零反馈、
    // 只能继续猜。清掉后重读会作为新版本入库并完整注入一次。
    this.lastHashByKey.clear();
    this.ledger.push({
      handle: '', key: `invalidate:${reason}`, family: 'read', version: 0,
      seq: ++this.seqCounter, info_gain: 'dedup', reason: `delivered-invalidated:${reason}:${dropped}`,
    });
    return dropped;
  }

  /** 查询某句柄的已投递区间（账本只读视图；测试/审计用）。 */
  deliveredSpanList(handle        )                           {
    return this.deliveredSpans.get(this.resolveHandle(handle)) ?? [];
  }

  /**
   * span 感知取回（§7.3(2)）：tf-peek 与回灌通道共用。
   *  - 命中已投递且内容哈希未变 → { kind:'unchanged', line }（一行 ~20 token，不返回正文）；
   *  - 部分重叠（同内容哈希的已投递段与请求区间相交但不覆盖）→ 只返回**新增**区间正文 + 一行说明；
   *  - 无重叠（或账本关闭）→ 正常返回正文；
   *  - 未知句柄 → null（调用方上报，内核不静默吞）。
   */
  peekWithLedger(handle        , fromLine        , toLine        , _requestSeq        , options                                                        )                        {
    handle = this.resolveHandle(handle);
    const content = this.contentByHandle.get(handle);
    if (content === undefined) return null;
    this.peekedTotal++;
    // countRequest=false：自动完整反馈（非模型主动取回）不进取回度量——§7.4 的
    // peek_requests_per_task / k_mean 度量的是"由取回引起的"请求（模型 tf-peek）。
    if (options?.countRequest !== false) {
      this.peekRequestTotal++;
      this.peekCountByHandle.set(handle, (this.peekCountByHandle.get(handle) ?? 0) + 1);
    }
    const lines = content.split('\n');
    const from = Math.max(1, Math.floor(fromLine));
    const to = Math.min(lines.length, Math.floor(toLine));
    if (from > to) return { kind: 'content', handle, from, to, text: '', note: '空区间' };
    const currentHash = this.hashByHandle.get(handle) ?? hashContent(content);
    // 有效账本 = 同内容哈希的投递记录（正文已变化的历史投递不算数）
    const spans = this.spanLedgerEnabled && !options?.ignoreDelivered
      ? (this.deliveredSpans.get(handle) ?? []).filter((s) => s.contentHash === currentHash)
      : [];
    const fullyCovered = spans.some((s) => s.from <= from && s.to >= to);
    if (fullyCovered) {
      this.redundantHits++;
      const lastReq = spans
        .filter((s) => s.from <= from && s.to >= to)
        .reduce((m, s) => Math.max(m, s.req), 0);
      return {
        kind: 'unchanged',
        handle,
        from,
        to,
        line: `[unchanged] ${handle} L${from}-${to}（与 req#${lastReq} 投递内容一致，未变化）`,
      };
    }
    const missing = subtractSpans(from, to, spans);
    // 0.6.0 审查 P3：spans/from/to 都是**行号**，此前把交集行数当"字符"写进说明（单位错误）；
    // 且跨 span 求和会重复计数。省略量 = 请求区间总行数 − 新增行数。
    const requestedLines = to - from + 1;
    const missingLines = missing.reduce((n, [a, b]) => n + (b - a + 1), 0);
    const overlapLines = requestedLines - missingLines;
    // 0.6.1 审计 P3：请求区间可能由多段相邻投递拼满（1-5 + 6-10）。旧实现只认
    // 单 span 全覆盖，missing 为空却落入"无重叠→正文"整段重发。missing 为空即未变化。
    if (missing.length === 0 && overlapLines > 0) {
      this.redundantHits++;
      const lastReq = spans
        .filter((s) => s.to >= from && s.from <= to)
        .reduce((m, s) => Math.max(m, s.req), 0);
      return {
        kind: 'unchanged',
        handle,
        from,
        to,
        line: `[unchanged] ${handle} L${from}-${to}（与 req#${lastReq} 投递内容一致，未变化）`,
      };
    }
    if (missing.length > 0 && overlapLines > 0) {
      // 部分重叠：仅返回新增区间并附一行说明（§7.3(2)）
      const text = missing.map(([a, b]) => lines.slice(a - 1, b).join('\n')).join('\n');
      const missingDesc = missing.map(([a, b]) => (a === b ? `L${a}` : `L${a}-${b}`)).join(', ');
      this.derefBytes += Buffer.byteLength(text, 'utf8');
      this.injectedTotal++;
      return { kind: 'partial', handle, from, to, text, note: `已投递区间不重发（${overlapLines} 行省略）；新增区间 ${missingDesc}` };
    }
    // 无重叠：正常返回正文
    const text = lines.slice(from - 1, to).join('\n');
    this.derefBytes += Buffer.byteLength(text, 'utf8');
    this.injectedTotal++; // peek 产出进入上下文，按口径计入 injected
    return { kind: 'content', handle, from, to, text };
  }

  /**
   * request:N 句柄别名（§7.6 长上下文取回）：压缩段句柄化后按请求序号登记，
   * `resolveHandleRef('request:12')` → 该请求句柄化的段句柄列表。
   */
  registerRequestHandle(requestSeq        , handle        )       {
    const list = this.handlesByRequest.get(requestSeq) ?? [];
    if (!list.includes(handle)) list.push(handle);
    this.handlesByRequest.set(requestSeq, list);
  }

  /**
   * 0.6.0 正式版（conversation 缺口）：用户请求原文句柄化 + request:N 别名登记
   *（对齐 [TF]/conversation.py:25-36）。**不走 observe() 的工具观测口径**——
   * 请求原文不是工具产出，不进 produced/injected 度量（否则每个任务凭空多一条
   * "写观测"，污染 §7.4 指标）；只进句柄目录与存储，tf-peek handle="request:N" 可取回。
   */
  registerRequestText(requestSeq        , text        )         {
    const content = this.redactEnabled ? redactSecrets(text) : text;
    const key = `request:${requestSeq}:task`;
    const version = (this.versionByKey.get(key) ?? 0) + 1;
    const handle = `obs:request:req-t${requestSeq}@v${version}`;
    const hash = hashContent(content);
    this.contentByHandle.set(handle, content);
    this.sink.put(handle, content);
    this.hashByHandle.set(handle, hash);
    this.versionByKey.set(key, version);
    this.lastHashByKey.set(key, hash);
    this.handleByKey.set(key, handle);
    this.registerRequestHandle(requestSeq, handle);
    return handle;
  }

  /**
   * 0.5.0（Appendix B："peek 增符号定位与 span 去重"）：按符号定位取回——
   * 在句柄内容中查找**顶层符号**定义行（TOP_LEVEL_SYMBOL_RE），返回 ±window 行窗口。
   * 模型不再需要按行号猜测（§7.2 问题 1 的直接修复）；找不到返回 null（调用方按
   * unknown-symbol 结构化上报，不静默）。计数口径与 peekWithLedger 一致
   * （countRequest 由调用方决定——模型主动 tf-peek symbol 计入度量）。
   */
  peekBySymbol(handle        , symbol        , _requestSeq        , options                                              )                                                                  {
    handle = this.resolveHandle(handle);
    const content = this.contentByHandle.get(handle);
    if (content === undefined) return null;
    this.peekedTotal++;
    if (options?.countRequest !== false) {
      this.peekRequestTotal++;
      this.peekCountByHandle.set(handle, (this.peekCountByHandle.get(handle) ?? 0) + 1);
    }
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    // 0.6.0 复查修复（O1）：JS \b 只在 ASCII 词字符（[\w]）边界成立——纯中文符号两侧
    // 无 ASCII 词字符交界，\b 恒不成立，中文符号定位 100% 失败（unknown-symbol）。
    // 改用显式 lookaround：两侧不得是 ASCII 词字符（字母/数字/下划线）。对 ASCII 符号
    // 语义与 \b 一致；对中文符号，两侧是中文/空白/标点均可命中（中文本身非词字符）。
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(symbol)}(?![A-Za-z0-9_])`);
    let found = -1;
    for (let i = 0; i < lines.length; i++) {
      if (TOP_LEVEL_SYMBOL_RE.test(lines[i] ) && re.test(lines[i] )) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    const window = Math.max(1, options?.window ?? 40);
    const from = Math.max(1, found + 1 - window);
    const to = Math.min(lines.length, found + 1 + window);
    const text = lines.slice(from - 1, to).join('\n');
    this.derefBytes += Buffer.byteLength(text, 'utf8');
    this.injectedTotal++;
    return { from, to, text, line: found + 1 };
  }

  /** 解析 handle 引用：'request:N' → 段句柄数组；普通句柄 → 原样单元素。 */
  resolveHandleRef(ref        )           {
    const m = /^request:(\d+)$/.exec(ref.trim());
    if (m !== null) return [...(this.handlesByRequest.get(Number(m[1])) ?? [])];
    return [ref];
  }

  /** 取回度量（§7.4）：peek_requests_per_task / redundant_peek_ratio / deref/produced / k_mean。 */
  peekMetrics()              {
    let kSum = 0;
    for (const n of this.peekCountByHandle.values()) kSum += n;
    const kHandles = this.peekCountByHandle.size;
    return {
      peekRequests: this.peekRequestTotal,
      redundantHits: this.redundantHits,
      redundantPeekRatio: this.peekRequestTotal > 0 ? this.redundantHits / this.peekRequestTotal : 0,
      derefBytes: this.derefBytes,
      producedBytes: this.producedBytes,
      derefRatio: this.producedBytes > 0 ? this.derefBytes / this.producedBytes : 0,
      kMean: kHandles > 0 ? kSum / kHandles : 0,
    };
  }

  /** 登记一条工具产出观测，返回三档结果（O1）。 */
  observe(input                  )                    {
    // 0.6.0 正式版：脱敏先于一切登记/落盘/回灌（密钥赋值 → [REDACTED]）。
    if (this.redactEnabled) input = { ...input, content: redactSecrets(input.content) };
    this.producedTotal++;
    this.producedBytes += Buffer.byteLength(input.content, 'utf8');
    const family = classifyTool(input.tool);
    const contentHash = hashContent(input.content);
    const cls = classify(input, { lastHash: this.lastHashByKey.get(input.key), contentHash });
    const seq = ++this.seqCounter;

    if (cls.info_gain === 'dedup') {
      // none：连句柄目录都不更新，只记 ledger。
      // 0.5.3r3：**不计 injected**——装配器对 dedup 一律 `continue`（不注入任何块），
      // 计入会让 injected_ratio 虚高（实测 1.5 > 验收线 0.2），统计口径与 wire 相反。
      this.ledger.push({
        handle: this.handleByKey.get(input.key) ?? '',
        key: input.key,
        family,
        version: this.versionByKey.get(input.key) ?? 0,
        seq,
        info_gain: 'dedup',
        reason: cls.reason,
      });
      return {
        handle: this.handleByKey.get(input.key) ?? null,
        info_gain: 'dedup',
        reason: cls.reason,
        seq,
        payload: { kind: 'unchanged', text: UNCHANGED_TEXT },
      };
    }

    // high / low：新版本入库（内容哈希变化才到这里）
    const version = (this.versionByKey.get(input.key) ?? 0) + 1;
    const callId = input.callId ?? `c${seq}`;
    const handle = `obs:${family}:${callId}@v${version}`;
    const hash = contentHash;

    this.contentByHandle.set(handle, input.content);
    this.sink.put(handle, input.content);
    this.hashByHandle.set(handle, hash);
    this.latestByCallPrefix.set(`obs:${family}:${callId}`, handle);
    this.versionByKey.set(input.key, version);
    this.lastHashByKey.set(input.key, hash);
    this.handleByKey.set(input.key, handle);

    const prev = this.dirByKey.get(input.key);
    if (prev) {
      prev.handle = handle;
      prev.version = version;
      prev.lastSeq = seq;
      prev.stale = false;
    } else {
      this.dirByKey.set(input.key, {
        handle, key: input.key, version, firstSeq: seq, lastSeq: seq, stale: false,
      });
    }

    this.ledger.push({
      handle, key: input.key, family, version, seq,
      info_gain: cls.info_gain, reason: cls.reason,
    });

    if (cls.info_gain === 'full') {
      const skeleton = renderSkeleton(input.content);
      this.injectedTotal++;
      return {
        handle,
        info_gain: 'full',
        reason: cls.reason,
        seq,
        payload: { kind: 'skeleton', skeleton, rendered: skeletonToText(skeleton) },
      };
    }

    // low：句柄化，不注入；登记进 lowRecords 供饥饿防线升级
    this.lowRecords.push({ handle, key: input.key, content: input.content, seq });
    return {
      handle,
      info_gain: 'handle',
      reason: cls.reason,
      seq,
      payload: { kind: 'receipt', handle, note: '句柄化，不注入' },
    };
  }

  /**
   * 0.5.4（P5）：句柄原文的**只读**访问——不计数、不记账、不影响 span 账本。
   *
   * 只给「结果落盘」用：落盘要的是工具原文，而注入面拿到的是骨架（`payload.rendered`）。
   * 走 peek() 会把"写文件"记成一次模型取回（injected/peeked 虚增），破坏"账本与 wire
   * 一致"不变量；所以单开一条零副作用的读口。
   * 未知句柄返回 null（调用方决定降级，不静默吞）。
   */
  contentOf(handle        )                {
    return this.contentByHandle.get(this.resolveHandle(handle)) ?? null;
  }

  /**
   * 0.6.2（第四轮）：覆盖已登记句柄的**取回正文**（tf-peek 的唯一读取源）。
   *
   * 只用于"工具回包 ≠ 工具产出"的形态：写类命令的宿主回包是 `Wrote N bytes`，而模型
   * 需要的是落盘后的文件内容。观测分类和目录沿用回执，取回哈希与投递区间跟随可见正文。
   * 未知句柄（未登记/已淘汰）直接忽略，不制造内容。
   */
  overrideRetrievedContent(handle        , content        )       {
    const resolved = this.resolveHandle(handle);
    const previous = this.contentByHandle.get(resolved);
    if (previous === undefined) return;
    const visible = this.redactEnabled ? redactSecrets(content) : content;
    if (visible === previous) return;
    this.contentByHandle.set(resolved, visible);
    this.hashByHandle.set(resolved, hashContent(visible));
    this.deliveredSpans.delete(resolved);
  }

  /**
   * 0.6.1：句柄版本别名解析。精确命中优先；未命中且形如
   * `obs:<family>:<callId>@v<n>` 时，回退到同一 callId 已登记的**最新**版本。
   * 只用 callId 做键——它是工具调用的唯一 id，不同版本后缀必属同一次调用的
   * 同一次产出；未知 callId 仍返回原句柄，由调用方照常上报 unknown-handle。
   */
          resolveHandle(handle        )         {
    if (this.contentByHandle.has(handle)) return handle;
    const m = /^(obs:[^@]+)@v(\d+)$/.exec(handle);
    if (!m) return handle;
    const latest = this.latestByCallPrefix.get(m[1] );
    if (latest === undefined || !this.contentByHandle.has(latest)) return handle;
    // 只允许"过期版本 → 已产出的最新版本"；未来版本（@v99）不猜，照常上报 unknown-handle。
    const latestVersion = Number(/@v(\d+)$/.exec(latest)?.[1] ?? '0');
    return Number(m[2]) <= latestVersion ? latest : handle;
  }

  /**
   * tf-peek：按行段取回句柄内容（O2 内核侧支持）。1-based 闭区间，越界收敛。
   * 未知句柄返回 null（调用方决定如何上报，内核不静默吞）。
   */
  peek(handle        , fromLine        , toLine        )                {
    handle = this.resolveHandle(handle);
    const content = this.contentByHandle.get(handle);
    if (content === undefined) return null;
    this.peekedTotal++;
    this.injectedTotal++; // peek 产出进入上下文，按口径计入 injected
    const lines = content.split('\n');
    const from = Math.max(1, Math.floor(fromLine));
    const to = Math.min(lines.length, Math.floor(toLine));
    if (from > to) return '';
    return lines.slice(from - 1, to).join('\n');
  }

  /**
   * 2.3：字符级取回（对齐 thinkflow recall.py:34 recall_text）。
   * offset = 字符起点（UTF-16 索引，与 JS slice 一致）；limit = 最大字符数；
   * query = 字面续搜串——从 offset 起找首次出现，命中则从该处返回；未命中返回 null
   * （调用方上报 query-not-found，不静默）。返回 continuation 提示供模型续搜。
   */
  recallText(
    handle        ,
    opts                                                     ,
  )                                                                                   {
    handle = this.resolveHandle(handle);
    const content = this.contentByHandle.get(handle);
    if (content === undefined) return null;
    // 审查修正：limit<=0 明确返回空（预算耗尽时不得回退到 8000 绕过 peekBudgetChars）。
    const limit = opts.limit === undefined ? 8000 : Math.floor(opts.limit);
    if (limit <= 0) return { text: '', start: 0, end: 0, continuation: null };
    const rawOffset = Math.floor(opts.offset ?? 0);
    if (rawOffset < 0) return null; // 对齐 [TF]/recall.py:39 负 offset 拒绝
    if (rawOffset > content.length) return null; // 对齐 [TF]/recall.py:43 offset 越界拒绝
    const hasQuery = opts.query !== undefined && opts.query !== '';
    let start = rawOffset;
    let continueFrom                    ;
    if (hasQuery) {
      const found = content.indexOf(opts.query , start);
      if (found < 0) return null; // 调用方上报 query-not-found
      // 对齐 [TF]/recall.py:63-69：回退 min(200, limit//4) 字符并对齐行首。
      const back = Math.min(200, Math.floor(limit / 4));
      let queryStart = Math.max(0, found - back);
      const prefix = content.slice(queryStart, found);
      const lineBreak = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r'));
      if (lineBreak >= 0) queryStart += lineBreak + 1;
      start = queryStart;
      // 对齐 [TF]/recall.py:78：续搜锚点 = 命中位置 + query 长度（不是窗口末尾）。
      continueFrom = found + opts.query .length;
    }
    let end = Math.min(content.length, start + limit);
    let text = content.slice(start, end);
    if (hasQuery) {
      // 对齐 [TF]/recall.py:71-76：截到命中后的第一个行尾。
      const matchInText = content.indexOf(opts.query , start) - start;
      const cr = text.indexOf('\r', Math.max(0, matchInText));
      const lf = text.indexOf('\n', Math.max(0, matchInText));
      const lineEnd = Math.min(...[cr, lf].filter((p) => p >= 0), text.length);
      if (lineEnd < text.length) {
        text = text.slice(0, lineEnd);
        end = start + text.length;
      }
    }
    this.peekedTotal++;
    this.injectedTotal++;
    this.derefBytes += Buffer.byteLength(text, 'utf8');
    // 审查修正：与 peekWithLedger/peekBySymbol 一致计入 peekRequests 与 kMean。
    this.peekRequestTotal++;
    this.peekCountByHandle.set(handle, (this.peekCountByHandle.get(handle) ?? 0) + 1);
    return {
      text,
      start,
      end,
      // query 命中用续搜锚点；纯 offset 用窗口末尾。
      continuation: (() => {
        const from = continueFrom ?? end;
        return from < content.length ? (hasQuery ? `query=${opts.query} next offset=${from}` : `next offset=${from}`) : null;
      })(),
    };
  }

  /** 标记句柄失效（如文件被外部删除/覆盖）。返回新 seq 供装配器推进游标；未知 key 返回 null。 */
  markStale(key        )                {    const entry = this.dirByKey.get(key);
    if (!entry) return null;
    entry.stale = true;
    entry.lastSeq = ++this.seqCounter;
    return entry.lastSeq;
  }

  // ------------------------------------------------------- 0.6.0 TF-PEEK（PE-1/PE-3）

  /** PE-1：query 未命中时的候选行段（纯计算，不调模型；永不返回空）。 */
  queryCandidates(handle        , query        , opts                                        = {})                   {
    const content = this.contentByHandle.get(this.resolveHandle(handle));
    if (content === undefined) return [];
    return queryCandidates(content, query, opts);
  }

  /** PE-3：登记/更新句柄的文件绑定（tf-read 成功时调用；旧绑定被覆盖）。 */
  registerFileBinding(handle        , binding             )       {
    this.fileBindings.set(handle, binding);
    this.fileBindingEpoch.set(handle, this.taskEpoch);
    // v0.6.6：独立登记戳（不随 512 条绑定淘汰）——写后 tombstone 的判据。
    this.bindingStamps.set(handle, {
      ...binding,
      pathEpoch: this.pathEpoch.get(binding.path) ?? 0,
      globalEpoch: this.globalEpoch,
    });
    const stampAt = this.bindingStampOrder.indexOf(handle);
    if (stampAt !== -1) this.bindingStampOrder.splice(stampAt, 1);
    this.bindingStampOrder.push(handle);
    while (this.bindingStampOrder.length > ObservationLedger.BINDING_STAMPS_MAX) {
      const oldest = this.bindingStampOrder.shift();
      if (oldest !== undefined) this.bindingStamps.delete(oldest);
    }
    // P8-r2（S3-8）：登记序维护（重登记移到尾部）+ 上限淘汰最旧——绑定是加速/校验面，
    // 淘汰只影响内容状态块的来源清单，不影响任何正确性（哈希按磁盘现算）。
    const at = this.fileBindingOrder.indexOf(handle);
    if (at !== -1) this.fileBindingOrder.splice(at, 1);
    this.fileBindingOrder.push(handle);
    while (this.fileBindingOrder.length > ObservationLedger.FILE_BINDINGS_MAX) {
      const oldest = this.fileBindingOrder.shift();
      if (oldest !== undefined) {
        this.fileBindings.delete(oldest);
        this.fileBindingEpoch.delete(oldest);
      }
    }
  }

  /** PE-3：读取句柄的文件绑定（无绑定 = 该句柄不是文件读取产物，peek 不做 stat 校验）。
   *  v0.6.6：512 条绑定被淘汰后回退到独立登记戳——取回仍能判 stat/tombstone。 */
  fileBindingOf(handle        )                          {
    const resolved = this.resolveHandle(handle);
    const binding = this.fileBindings.get(resolved);
    if (binding !== undefined) return binding;
    const stamp = this.bindingStamps.get(resolved);
    if (stamp === undefined) return undefined;
    return {
      path: stamp.path,
      mtimeMs: stamp.mtimeMs,
      size: stamp.size,
      ...(stamp.sha16 === undefined ? {} : { sha16: stamp.sha16 }),
    };
  }

  /**
   * v0.6.6 数据新鲜度：登记"某路径被写入"（插件写族 / 移动目标 / 回滚 / 删除）。
   * 只推进纪元；不校验、不删除任何内容。`keepHandle` 是本次写入产生的新句柄——
   * 它在写入前已登记绑定，必须把它的登记纪元提升到新纪元，否则新句柄会被自己这次
   * 写入判成 stale（旧实现顺序：登记绑定在前、失效在后）。
   */
  invalidatePath(path        , keepHandle         )       {
    if (path === '') return;
    const next = (this.pathEpoch.get(path) ?? 0) + 1;
    this.pathEpoch.set(path, next);
    const at = this.pathEpochOrder.indexOf(path);
    if (at !== -1) this.pathEpochOrder.splice(at, 1);
    this.pathEpochOrder.push(path);
    while (this.pathEpochOrder.length > ObservationLedger.PATH_EPOCH_MAX) {
      const oldest = this.pathEpochOrder.shift();
      if (oldest !== undefined) this.pathEpoch.delete(oldest);
    }
    if (keepHandle !== undefined && keepHandle !== '') {
      const stamp = this.bindingStamps.get(this.resolveHandle(keepHandle));
      if (stamp !== undefined && stamp.path === path) stamp.pathEpoch = next;
    }
  }

  /** v0.6.6：路径不可枚举的写入（tf-code / 无路径写类工具）→ 所有已登记句柄判 stale。 */
  invalidateAllPaths()       {
    this.globalEpoch += 1;
  }

  /**
   * v0.6.6：该句柄是否因"登记后路径被写过"而失效。返回失效的 path（无失效 = null）。
   * 判据是纪元而非 stat：绑定被淘汰、或写入后 mtime/size 恰好未变时仍然有效。
   */
  invalidatedPathOf(handle        )                {
    const stamp = this.bindingStamps.get(this.resolveHandle(handle));
    if (stamp === undefined) return null;
    if (stamp.globalEpoch !== this.globalEpoch) return stamp.path;
    if ((this.pathEpoch.get(stamp.path) ?? 0) !== stamp.pathEpoch) return stamp.path;
    return null;
  }

  /** 0.6.0 审查 P2：进入新任务——内容状态块只看本任务登记（PE-3 的跨任务 stale 校验不受影响）。 */
  beginTaskEpoch()       {
    this.taskEpoch += 1;
  }

  /**
   * 0.5.4-P8 批次二（H2-⑥）：会话内已登记的文件绑定清单（path → 最近 handle）。
   * 按"最近登记优先"排序、上限 max 条——压缩边界内容状态块的数据源（哈希由调用方
   * 按磁盘现状计算，本方法只提供 path/handle 对照）。
   */
  contentIdentityEntries(max        )                                          {
    // Map 插入序 = 登记序；同路径重复登记时后者覆盖 → 取"最后出现的句柄"。
    // S3-4（P8-r1）：**惰性**取前 max 条——倒序遍历插入序，每路径首次遇到即它的最后登记
    //（= 原 lastPos 排序的降序口径），凑满 max 立即停。此前是对全部绑定 sort 再 slice，
    // 绑定多时压缩边界每次装配都要排一遍全表。
    // P8-r2（S3-8）：不再 `[...fileBindings.entries()]` 整表拷贝（长会话绑定数 = 观测数）；
    // 直接倒序遍历登记序数组（已受 FILE_BINDINGS_MAX 约束），逐条取 Map。
    const limit = Math.max(0, max);
    const out                                          = [];
    const seen = new Set        ();
    for (let i = this.fileBindingOrder.length - 1; i >= 0 && out.length < limit; i--) {
      const handle = this.fileBindingOrder[i] ;
      const binding = this.fileBindings.get(handle);
      if (binding === undefined) continue;
      // 只重放本任务登记的文件；旧任务绑定仍保留给 PE-3 的 stat 校验（stale 判定）。
      if ((this.fileBindingEpoch.get(handle) ?? 0) !== this.taskEpoch) continue;
      if (seen.has(binding.path)) continue;
      seen.add(binding.path);
      out.push({ path: binding.path, handle });
    }
    return out;
  }

  /** 句柄目录差分（O3）：added / changed / stale 三列表，按 seq 升序。 */
  directoryDelta(sinceSeq        )                 {
    const delta                 = { added: [], changed: [], stale: [] };
    // Only the delta needs ordering. Most calls add a single handle.
    const entries                     = [];
    for (const entry of this.dirByKey.values()) if (entry.lastSeq > sinceSeq) entries.push(entry);
    entries.sort((a, b) => a.lastSeq - b.lastSeq);
    for (const e of entries) {
      const out              = {
        handle: e.handle, key: e.key, version: e.version, seq: e.lastSeq,
        status: e.stale ? 'stale' : e.version === 1 ? 'added' : 'changed',
      };
      if (e.stale) delta.stale.push(out);
      else if (e.version === 1) delta.added.push(out);
      else delta.changed.push(out);
    }
    return delta;
  }

  /**
   * 饥饿防线（M2 关键防线）：每个 step 结束时由 loop 调用。
   * 连续 threshold 步没有任何 full 注入 → 把最近一条 handle 观测的骨架
   * 升格注入，防止模型在信息真空中瞎猜。触发后计数清零（再连续 N 步可再次触发）。
   * 无 handle 观测可升级时不触发、不清零（继续等待）。
   */
  noteStep(highInjectedThisStep         )                           {
    if (highInjectedThisStep) {
      this.drySteps = 0;
      return null;
    }
    this.drySteps++;
    if (this.drySteps < this.threshold || this.lowRecords.length === 0) return null;
    this.drySteps = 0;
    const rec = this.lowRecords[this.lowRecords.length - 1];
    const skeleton = renderSkeleton(rec.content);
    this.injectedTotal++;
    return {
      handle: rec.handle,
      info_gain: 'full',
      reason: 'starvation-promotion',
      seq: rec.seq,
      payload: { kind: 'skeleton', skeleton, rendered: skeletonToText(skeleton) },
    };
  }

  /**
   * 驱动器决定**不投递**这次升格（delayed 成功 / 已投递过 / final-only 档）时回退计数。
   *
   * `noteStep` 在返回升格时已经 `injectedTotal++`，但"内核想提醒"不等于"线上真发了一块"。
   * 不补偿会让 injected_ratio 与 wire 事实脱节（0.5.3 已有三处丢弃，P1 又新增一处）。
   * 计数下限 0，重复调用不会把账做成负数。
   */
  discardInjection()       {
    if (this.injectedTotal > 0) this.injectedTotal -= 1;
  }

  counters()              {
    return { injected: this.injectedTotal, produced: this.producedTotal, peeked: this.peekedTotal };
  }

  /** injected_ratio = injected / produced（08 号 METRICS.md 口径；produced=0 时为 0） */
  injectedRatio()         {
    if (this.producedTotal === 0) return 0;
    return this.injectedTotal / this.producedTotal;
  }

  /** 追加只读的观测流水（审计用，最旧在前） */
  records()                               {
    return this.ledger;
  }

  /** 任务结束/新任务开始：清空全部状态（计数器一并清零，口径为"每任务"） */
  reset()       {
    this.seqCounter = 0;
    this.contentByHandle.clear();
    this.lastHashByKey.clear();
    this.versionByKey.clear();
    this.handleByKey.clear();
    this.latestByCallPrefix.clear();
    this.dirByKey.clear();
    this.lowRecords.length = 0;
    this.ledger.length = 0;
    this.injectedTotal = 0;
    this.producedTotal = 0;
    this.peekedTotal = 0;
    this.drySteps = 0;
    // 0.5.0：span 账本与取回度量同口径清零（每任务）
    this.deliveredSpans.clear();
    this.hashByHandle.clear();
    this.handlesByRequest.clear();
    this.peekRequestTotal = 0;
    this.redundantHits = 0;
    this.derefBytes = 0;
    this.producedBytes = 0;
    this.peekCountByHandle.clear();
    // 0.6.0 审查 P2：文件绑定同属每任务状态——不清会把上一任务的 path/handle 带进
    // 新任务的内容状态块（陈旧来源），也会让 FILE_BINDINGS_MAX 的登记序失真。
    this.fileBindings.clear();
    this.fileBindingOrder.length = 0;
    this.fileBindingEpoch.clear();
    // v0.6.6：tombstone 戳与纪元同属每任务状态（跨任务不继承"写过"结论）。
    this.bindingStamps.clear();
    this.bindingStampOrder.length = 0;
    this.pathEpoch.clear();
    this.pathEpochOrder.length = 0;
    this.globalEpoch = 0;
  }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/**
 * FNV-1a 64bit，仅用于"内容是否变化"判定（碰撞概率对去重场景足够）。
 * 不做内容寻址——那归 state.ts 的 sha256。
 */
function hashContent(s        )         {
  // 0.6.1 审计 P2：BigInt 逐 UTF-16 单元乘 FNV 在大结果上同步阻塞（1MB ≈0.57s）。
  // 改为两条 32 位 FNV-1a（Math.imul，零依赖），拼成 16 hex——去重/变化检测用途足够。
  let a = 0x811c9dc5;
  let b = 0x9e3779b9 ^ s.length;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ (c + 0x9e37), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

// ---------------------------------------------------------------------------
// 0.5.0 span 账本类型与区间运算（§7.3(2)，D5 修复）
// ---------------------------------------------------------------------------

/** 已投递区间（1-based 闭区间；contentHash = 投递时的全文哈希，变化检测用）。 */
                                
               
             
                                                     
              
                      
 

/** span 感知取回结果（peekWithLedger 的返回；kind 决定调用方注入形态）。 */
                            
                                                                                 
                                                                                             
                                                                                               

/** 取回度量（§7.4 指标表）。 */
                              
                             
                       
                      
                        
                                       
                             
                 
                     
                 
                        
                                               
                     
                                    
                
 

/** 从 [from,to] 中减去已覆盖区间（区间并集裁剪；结果为未覆盖子区间，升序）。 */
function subtractSpans(from        , to        , covered                          )                          {
  const sorted = [...covered].filter((s) => s.to >= from && s.from <= to).sort((a, b) => a.from - b.from);
  const out                          = [];
  let cursor = from;
  for (const s of sorted) {
    if (s.from > cursor) out.push([cursor, Math.min(s.from - 1, to)]);
    cursor = Math.max(cursor, s.to + 1);
    if (cursor > to) break;
  }
  if (cursor <= to) out.push([cursor, to]);
  return out.filter(([a, b]) => a <= b);
}

// ---------------------------------------------------------------------------
// 0.5.0 read 索引（§7.3(1)）：截断改为"索引 + 请求窗 + 覆盖图"（D4 修复）
// ---------------------------------------------------------------------------

/** 行锚（每 anchorEvery 行一个；含顶层符号）。 */
                             
               
               
 

/** 顶层符号判定（索引锚点的"含顶层符号"要求；规则式，不调模型）。 */
const TOP_LEVEL_SYMBOL_RE = /^\s*(?:export\s+)?(?:abstract\s+)?(?:class|function|def|const|let|var|interface|type|enum|async\s+function|public|private|protected)\b|^#{1,6}\s+/;

                                   
                                
                       
                                    
                         
                          
                                                          
 

/**
 * 生成 read 索引（头信息 + 行锚 + 未投递区间）。索引成本约为文件体积的 1–3%；
 * 未投递区间显式列出，模型无需推断已读范围。
 */
export function renderReadIndex(content        , opts                   = {})         {
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const anchorEvery = Math.max(1, opts.anchorEvery ?? 200);
  const maxIndexChars = Math.max(200, opts.maxIndexChars ?? 2000);
  const bytes = Buffer.byteLength(content, 'utf8');
  const kb = bytes >= 1024 ? `${Math.round(bytes / 1024)}KB` : `${bytes}B`;
  const head = `[tf-stream:read] ${lines.length.toLocaleString('en-US')} 行 / ${kb}`;

  // 已投递覆盖图
  const delivered = opts.delivered ?? [];
  const deliveredDesc = delivered
    .map((s) => `L${s.from}-${s.to}`)
    .join(' + ');

  // 行锚：每 anchorEvery 行一个，且优先含顶层符号的行（若该窗口内有）
  const anchors               = [];
  for (let start = 0; start < lines.length; start += anchorEvery) {
    const window = lines.slice(start, Math.min(start + anchorEvery, lines.length));
    let picked = -1;
    for (let i = 0; i < window.length; i++) {
      if (TOP_LEVEL_SYMBOL_RE.test(window[i] )) {
        picked = start + i;
        break;
      }
    }
    if (picked === -1 && window.length > 0) picked = start;
    if (picked >= 0) anchors.push({ line: picked + 1, text: lines[picked] .trim().slice(0, 120) });
  }

  // 未投递区间 = [1, total] − 已投递
  const undelivered = subtractSpans(1, lines.length, delivered.map((s) => ({ from: s.from, to: s.to, req: 0, contentHash: '' })));
  const undeliveredDesc = undelivered.map(([a, b]) => (a === b ? `L${a}` : `L${a}-${b}`)).join(', ');

  // R9：索引本身超预算 → 只给符号名（丢锚文本，保留行号）
  let body = anchors.map((a) => `  L${a.line} ${a.text}`).join('\n');
  if (head.length + 1 + body.length > maxIndexChars) {
    body = anchors.map((a) => `  L${a.line} ${symbolNameOf(a.text)}`).join('\n');
    // 0.6.0（PE-2）：锚点可加密（peekAnchorEvery=100）→ 降级形态仍可能超上限；
    // 此时按行截断（保留前 N 个锚 + 一行省略说明），硬保证 ≤ maxIndexChars。
    if (head.length + 1 + body.length > maxIndexChars) {
      const keptLines           = [];
      let used = head.length + 1;
      for (const a of anchors) {
        const row = `  L${a.line} ${symbolNameOf(a.text)}`;
        if (used + row.length + 1 > maxIndexChars - 24) break;
        keptLines.push(row);
        used += row.length + 1;
      }
      const omitted = anchors.length - keptLines.length;
      body = [...keptLines, omitted > 0 ? `  …（其余 ${omitted} 个锚点已省略：读窗口请用 tf-grep 收窄）` : ''].join('\n');
    }
  }

  const parts = [head];
  if (deliveredDesc !== '') parts.push(`已投递 ${deliveredDesc}`);
  if (body !== '') parts.push(`索引（每 ${anchorEvery} 行一个锚，含顶层符号）：\n${body}`);
  if (undeliveredDesc !== '') {
    parts.push(`未投递区间：${undeliveredDesc} → 用 tf-peek handle=... from_line=.. to_line=.. 取回`);
  }
  const text = parts.join('\n');
  if (text.length <= maxIndexChars) return text;

  // 0.6.0（PE-2）：超上限时的**降级顺序**。导航信息优先：已投递区间是"历史账"，
  // 索引与未投递区间才是"接下来读哪里"——所以降级后把已投递放最后并截断，
  // 而不是让它在前面把索引整段挤掉（审查实测：40 个已投递区间就能挤掉索引）。
  // 默认（未超限）输出字节不变：上面已按 0.5.0 顺序返回。
  const mergedDelivered = mergeSpans(delivered);
  const deliveredShort = mergedDelivered.length === 0
    ? ''
    : `已投递 ${mergedDelivered.length} 段：${mergedDelivered.slice(-6).map((sp) => `L${sp.from}-${sp.to}`).join(' + ')}${mergedDelivered.length > 6 ? ' +…' : ''}`;
  const undeliveredLine = undeliveredDesc === ''
    ? ''
    : `未投递区间：${undeliveredDesc.length > 600 ? `${undeliveredDesc.slice(0, 600)}…` : undeliveredDesc} → 用 tf-peek 按窗口取回`;
  const anchorLines = anchors.map((a) => `  L${a.line} ${symbolNameOf(a.text)}`);
  const fixed = [head, undeliveredLine, deliveredShort].filter((x) => x !== '');
  const fixedChars = fixed.reduce((n, x) => n + x.length + 1, 0);
  const indexHeader = `索引（每 ${anchorEvery} 行一个锚；超限只给符号名）：`;
  const room = Math.max(0, maxIndexChars - fixedChars - indexHeader.length - 26);
  const kept           = [];
  let used = 0;
  for (const line of anchorLines) {
    if (used + line.length + 1 > room) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = anchorLines.length - kept.length;
  const tailNote = omitted > 0 ? `  …（其余 ${omitted} 个锚点已省略：用 tf-grep 收窄）` : '';
  const composed = [
    head,
    kept.length > 0 ? `${indexHeader}\n${kept.join('\n')}${tailNote === '' ? '' : `\n${tailNote}`}` : '',
    undeliveredLine,
    deliveredShort,
  ].filter((x) => x !== '').join('\n');
  return composed.slice(0, maxIndexChars);
}

/** 区间归一：排序 + 合并相邻/重叠（只用于超限降级路径，默认输出字节不受影响）。 */
function mergeSpans(spans                                             )                                      {
  const sorted = [...spans]
    .filter((sp) => sp.to >= sp.from)
    .sort((a, b) => (a.from - b.from) || (a.to - b.to));
  const out                                      = [];
  for (const sp of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && sp.from <= last.to + 1) {
      last.to = Math.max(last.to, sp.to);
    } else {
      out.push({ from: sp.from, to: sp.to });
    }
  }
  return out;
}

/** 从锚文本提取符号名（R9 降级形态：只给符号名不给行内容）。 */
function symbolNameOf(text        )         {
  const m = /(?:class|function|def|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(text);
  return m !== null ? m[1]  : text.split(/\s+/)[0]?.slice(0, 40) ?? '(空)';
}

/**
 * §7.5 双旋钮的读取侧投影：maxReadChars 之内投正文（带覆盖图），超出只投索引。
 * maxReadChars ≤ 0 = 关闭索引化（回退点：0.4.x 头部截断行为）。
 */
export function readFeedbackPlan(
  content        ,
  maxReadChars        ,
  delivered                                              = [],
)                                                                     {
  if (maxReadChars > 0 && content.length > maxReadChars) {
    return { kind: 'index', text: renderReadIndex(content, { delivered }) };
  }
  return { kind: 'inline', text: content };
}

/**
 * 0.5.0（Appendix B："peek 增符号定位与 span 去重"）：按符号定位取回——
 * 在句柄内容中查找顶层符号定义行（TOP_LEVEL_SYMBOL_RE），返回 ±window 行窗口。
 * 模型不再需要按行号猜测（§7.2 问题 1 的直接修复）；找不到返回 null（调用方按
 * unknown-symbol 结构化上报，不静默）。
 */
function escapeRegExp(s        )         {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * P1-1（对齐 dsh-flash-presets 0.3.4 `tool-result-pruner` 的 8192/4096/1024）：
 * 工具结果注入上限。头 50% + 尾 12.5%，中段省略并写明省略量——原文仍在观测句柄里
 * （`observe()` 存的是全文，截断只发生在**注入**这一步），所以信息不丢、只是不重复付费。
 * cap <= 0 = 不截断（回退点，与 maxReadChars/nativeResultLimit 的 0 语义一致）。
 */
export function capFeedbackText(text        , cap        )                                                        {
  if (cap <= 0 || text.length <= cap) return { text, truncated: false, omitted: 0 };
  const head = Math.max(1, Math.floor(cap * 0.5));
  const tail = Math.max(1, Math.floor(cap * 0.125));
  const omitted = text.length - head - tail;
  if (omitted <= 0) return { text, truncated: false, omitted: 0 };
  return {
    text: `${text.slice(0, head)}\n…（中段省略 ${omitted} 字符：注入上限 ${cap}，只保留头尾；原文用 tf-peek 取回）…\n${text.slice(text.length - tail)}`,
    truncated: true,
    omitted,
  };
}

/** A failed command only travels through the issue block. Preserve stderr and
 * the final exception even if stdout alone already filled the feedback cap.
 * Redact before slicing so a cut cannot separate a secret from its key. */
export function failureDetail(text        , cap        )         {
  const clean = redactSecrets(text);
  if (clean.length <= cap) return clean;
  const mark = '\n…（中段省略）…\n';
  if (cap <= mark.length) return cap > 0 ? clean.slice(-cap) : '';
  const room = cap - mark.length;
  const boundary = clean.lastIndexOf('\n[stderr]');
  if (boundary > 0 && room >= 512) {
    // When stdout is noisy, leave most of the space for the actual diagnostic.
    const stdout = clean.slice(0, Math.min(256, boundary));
    const err = clean.slice(boundary + 1);
    const left = room - stdout.length;
    if (err.length <= left) return stdout + mark + err;
    const start = Math.floor((left - mark.length) / 4);
    return stdout + mark + err.slice(0, start) + mark + err.slice(-(left - mark.length - start));
  }
  const head = Math.floor(room / 4);
  return clean.slice(0, head) + mark + clean.slice(-(room - head));
}
