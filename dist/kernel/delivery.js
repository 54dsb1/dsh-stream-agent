/**
 * kernel/delivery.ts —— 交付物机器判定（1.2，对齐 thinkflow delivery.py）
 *
 * 内核纪律：零 IO、零框架依赖、纯函数。判定所需的文件事实由调用方通过
 * `DeliveryFacts` 注入；命令序列只产出 `VerificationCommand[]`，由驱动器经
 * executeTools 端口派发（不自建进程/文件系统访问）。
 *
 * 对齐依据：[TF]/delivery.py
 *   - verify_delivery(:120)：无 node_modules 时先 npm install，再 npm run build；任一步失败即短路。
 *   - DeliveryChecks.observe(:141)：记录每个成功写操作的 revision；脚本文件待验证。
 *   - script_feedback(:159)：提示逐个直接运行可运行脚本。
 *
 * 验收谓词语法（tf-plan 验收项文本尾部 `:: <predicate>`，见 §2.4）：
 *   exists(path)              文件存在
 *   sha256(path, hex...)      sha256 摘要精确匹配（大小写不敏感）
 *   bytes(path, op, n)        op ∈ {min,max,eq}；字节数比较
 *   regex(path, /pattern/)    文件内容正则命中（flags 由 /.../flags 给出）
 *
 * 0.5.4-P8 批次一（H1-③）：**run 类运行谓词**（预言式收尾·形态 A；`propheticFinal.enabled`
 * 才解析，默认关——关闭时 `:: run(...)` 后缀不剥离、谓词恒 null，行为与现状逐字节一致）：
 *   run(cmd, exit=0)                代跑白名单幂等命令，退出码等于 exit 才通过
 *   run_output_contains(cmd, sub, exit=0)  代跑且输出含子串才通过
 * 代跑由驱动器经 executeTools + toolMapping 走宿主 shell（同一写序/脱敏/并发上限）；
 * 退出码经每次代跑随机 nonce 的标记回读（appendExitMarker / parseExitMarker）；超时
 * RUN_PREDICATE_TIMEOUT_MS。非白名单命令（写命令/管道/重定向/注入面）结构化拒绝——
 * 代跑**通过**才允许 completed（不变量 5：机器谓词是验收证据，不是伪造交付）。
 */

import { testTextBudgeted } from './regex-budget.js';

                                
                                  
                                                                                                 
 

                                 
                                    
                                                  
                                                                        
                                                                   
                                                                                 
                                              
                                                                      

                                      
                                                   
               
              
               
                             
                                          
 

                                  
              
                                            
                 
 

const PREDICATE_RE = /::\s*(exists|sha256|bytes|regex)\((.*)\)\s*$/;
/** H1-③：扩展谓词面（含 run 类）。只在 `propheticFinal.enabled` 时使用——关闭时沿用
 *  PREDICATE_RE，`:: run(...)` 后缀不剥离（解析结果与现状逐字节一致）。 */
const EXTENDED_PREDICATE_RE = /::\s*(exists|sha256|bytes|regex|run|run_output_contains)\((.*)\)\s*$/;

/** run 类谓词代跑超时（毫秒；propheticFinal.timeoutMs 未显式给时的缺省值）。 */
export const RUN_PREDICATE_TIMEOUT_MS = 60_000;

/**
 * H1-③：run 类谓词的**幂等白名单**（测试运行器/构建检查类）。显式白名单 + 单条简单命令
 * ——出现任何 shell 组合/管道/重定向/注入面即拒（写命令进不了收束期代跑）。
 * 白名单外的命令一律拒（fail-closed）：加白 = 显式改这份表，不静默放行。
 *
 * S2-13（P8-r1）：条目一律是**固定参数形态**，且判定改为**整条精确匹配**（不再整词前缀）。
 * 此前的"前缀放行"等于把 target 选择权交给模型（`npx tsc <任意路径>` / `pytest <任意文件>`
 * 都能执行——`node --test evil.js` 更是任意代码执行）。现在：
 *  - 删 `make`（任意 Makefile target = 任意命令）；`npx tsc` 收窄为 `npx tsc --noEmit`；
 *  - `node --test` / `npx jest` / `pytest` / `cargo test` 等只接受**无参数**形态
 *    （跑默认发现，不接模型自选 target/文件）；
 *  - `go test/build/vet` 固定为 `./...`；`npx eslint .` 固定为当前目录。
 */
export const DEFAULT_RUN_COMMAND_WHITELIST                    = Object.freeze([
  'npm test',
  'npm run build',
  'npm run lint',
  'npm run check',
  'npm run typecheck',
  'npx tsc --noEmit',
  'node --test',
  'npx vitest run',
  'npx jest',
  'npx eslint .',
  'npx mocha',
  'pytest',
  'python -m pytest',
  'cargo check',
  'cargo test',
  'go test ./...',
  'go build ./...',
  'go vet ./...',
  'mvn test',
  'gradle test',
  'dotnet test',
  'dotnet build',
]);

/**
 * H1-③：run 谓词命令白名单判定（纯函数）。
 *  - 出现引号 / 反引号 / `#` / `\` / `$` / `;` `&&` `||` `|` `>` `<` / 换行 → 拒
 *    （组合命令可能夹带写副作用；`#` 可截断注释、`$` 可注入变量、`\` 可转义绕过词边界）；
 *  - 命令（小写化后）必须与白名单条目**完全一致**（S2-13：不允许附加参数/自选 target）。
 */
export function isRunCommandWhitelisted(
  cmd        ,
  whitelist                    = DEFAULT_RUN_COMMAND_WHITELIST,
)                                   {
  if (/[\r\n]/.test(cmd)) return { ok: false, reason: '包含换行（只允许单条简单命令）' };
  const trimmed = cmd.replace(/\s+/g, ' ').trim();
  if (trimmed === '') return { ok: false, reason: '空命令' };
  // S2-12①：字符白名单（含空格分隔参数里的）——`#` 注释截断、`$` 变量注入、`\` 转义绕过。
  if (/["'`\\#$;&|<>]/.test(trimmed)) {
    return { ok: false, reason: '包含引号/反引号/#/\\/$/组合/管道/重定向字符（只允许单条简单命令，参数不得夹带）' };
  }
  const lowered = trimmed.toLowerCase();
  for (const entry of whitelist) {
    if (lowered === entry.toLowerCase()) return { ok: true };
  }
  return { ok: false, reason: `不在白名单内（必须与白名单条目完全一致，不允许附加参数/自选 target；可用：${whitelist.slice(0, 6).join(' / ')} …）` };
}

/**
 * H1-③：给 run 谓词命令追加退出码标记（代跑后由 parseExitMarker 回读）。
 * 方言按宿主 shell 平台取（win32 → pwsh / 其它 → sh）；追加的只是**输出标记**，
 * 不改变命令本身的语义（幂等性由白名单保证）。
 *
 * S2-12③（P8-r1）：标记名带**每次代跑随机的 nonce**（`__TF_EXIT_<nonce>=`）——
 * 固定标记名可被命令输出伪造（`echo __TF_EXIT=0` 是白名单外命令做不到，但任何被跑
 * 的测试/构建脚本都能往 stdout 写固定串），nonce 让"命令输出伪造标记"不可行：
 * 解析只认该 nonce 的最后一次出现。
 */
export function appendExitMarker(cmd        , dialect               , nonce = '')         {
  const marker = nonce === '' ? '__TF_EXIT' : `__TF_EXIT_${nonce}`;
  return dialect === 'pwsh'
    ? `${cmd}; Write-Output "${marker}=$LASTEXITCODE"`
    : `${cmd}; echo "${marker}=$?"`;
}

/** H1-③：从代跑输出回读退出码（取该 nonce 的**最后一次**出现；无标记返回 null）。 */
export function parseExitMarker(output        , nonce = '')                {
  const marker = nonce === '' ? '__TF_EXIT' : `__TF_EXIT_${nonce}`;
  const re = new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=(-?\\d+)`, 'g');
  const matches = [...output.matchAll(re)];
  const last = matches[matches.length - 1];
  return last === undefined ? null : Number(last[1]);
}

/**
 * S2-12④（P8-r1）：剔除退出码标记行——`run_output_contains` 的 needle 绝不能命中
 * 标记行本身（否则 `needle="0"` 之类的声明会被标记文本"满足"，等于拿 harness 自己的
 * 记账当证据）。只剔除**标记形态**行（`__TF_EXIT...=`），不动其它输出。
 */
export function stripExitMarkerLines(output        , nonce = '')         {
  const marker = nonce === '' ? '__TF_EXIT' : `__TF_EXIT_${nonce}`;
  return output
    .split('\n')
    .filter((line) => !line.includes(`${marker}=`))
    .join('\n');
}

/**
 * 从验收项文本解析尾部谓词。无谓词返回 null（该验收项仍走回执语义）。
 * `options.extended`（H1-③，默认 false）：允许 run / run_output_contains——**只在
 * propheticFinal.enabled 时开启**；关闭时未知谓词后缀不剥离（与现状逐字节一致）。
 */
export function parseAcceptancePredicate(
  text        ,
  options                         ,
)                                                          {
  const m = (options?.extended === true ? EXTENDED_PREDICATE_RE : PREDICATE_RE).exec(text);
  if (m === null) return { text: text.trim(), predicate: null };
  const base = text.slice(0, m.index).trim();
  const kind = m[1] ;
  const args = splitArgs(m[2] ?? '');
  try {
    switch (kind) {
      case 'exists':
        if (args.length !== 1 || args[0] .trim() === '') return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'exists', path: args[0] .trim() } };
      case 'sha256':
        if (args.length !== 2 || !/^[0-9a-f]{64}$/i.test(args[1] .trim())) return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'sha256', path: args[0] .trim(), hash: args[1] .trim().toLowerCase() } };
      case 'bytes': {
        if (args.length !== 3) return { text: base, predicate: null };
        const op = args[1] .trim();
        if (op !== 'min' && op !== 'max' && op !== 'eq') return { text: base, predicate: null };
        if (!/^\d+$/.test(args[2] .trim())) return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'bytes', path: args[0] .trim(), op, n: Number(args[2] .trim()) } };
      }
      case 'regex': {
        // 语法 regex(path, /pattern/flags)：args[0]=path，其余拼回正则（pattern 内可含逗号）。
        if (args.length < 2) return { text: base, predicate: null };
        const path = args[0] .trim();
        const spec = args.slice(1).join(',').trim();
        const rm = /^\/(.*)\/([gimsuy]*)$/.exec(spec);
        if (rm === null || path === '') return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'regex', path, pattern: rm[1] , flags: rm[2] ?? '' } };
      }
      case 'run': {
        // 语法 run(cmd, exit=0)：末参数若为 `exit=N` 或纯数字则视为期望退出码，
        // 其余拼回 cmd（cmd 内可含逗号）。
        if (args.length < 1) return { text: base, predicate: null };
        const last = args[args.length - 1] .trim();
        const exitMatch = args.length >= 2 ? /^(?:exit=)?(\d+)$/.exec(last) : null;
        const cmd = unquoteArg((exitMatch !== null ? args.slice(0, -1) : args).join(',').trim());
        if (cmd === '') return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'run', cmd, exit: exitMatch !== null ? Number(exitMatch[1]) : 0 } };
      }
      case 'run_output_contains': {
        // 语法 run_output_contains(cmd, needle, exit=0)：末参数 `exit=N`/纯数字且长度 ≥3 时
        // 视为 exit，中段拼回 needle（子串内可含逗号）。
        if (args.length < 2) return { text: base, predicate: null };
        const last = args[args.length - 1] .trim();
        const exitMatch = args.length >= 3 ? /^(?:exit=)?(\d+)$/.exec(last) : null;
        // P8-r2（S3-4）：参数剥引号（与 where 的 unquote 同口径）——`run("npm test", exit=0)`
        // 此前把引号留在 cmd 里，白名单恒不命中（模型写法明明正确却被拒）。
        const cmd = unquoteArg(args[0] .trim());
        const needle = unquoteArg((exitMatch !== null ? args.slice(1, -1) : args.slice(1)).join(',').trim());
        if (cmd === '' || needle === '') return { text: base, predicate: null };
        return { text: base, predicate: { kind: 'run-output', cmd, needle, exit: exitMatch !== null ? Number(exitMatch[1]) : 0 } };
      }
    }
  } catch {
    return { text: base, predicate: null };
  }
}

/**
 * P8-r2（S3-4）：参数剥引号——成对的首尾单/双引号去掉并解转义（与 tool-batch.ts 的
 * where 参数 unquote 同口径）。不对未成对的引号做任何猜测（保持原文）。
 */
function unquoteArg(raw        )         {
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith('\'') && raw.endsWith('\'')))) {
    return raw.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return raw;
}

/**
 * 逗号分词：路径含 `/`（dist/x.js）是合法值，不能把每个 `/` 当正则定界符。
 * 只有"参数起始处的 `/`"才开启 regex 模式（前面是逗号/左括号/空白且已跳过空白）；
 * regex 内的第二个 `/` 后跟 flags 时结束。regex 内的逗号不切分。
 */
function splitArgs(raw        )           {
  const out           = [];
  let cur = '';
  let depth = 0;
  let inRegex = false;
  let regexClosed = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ;
    const prev = i === 0 ? '' : raw[i - 1] ;
    if (ch === '/' && !inRegex && !regexClosed && (prev === '' || prev === ',' || prev === ' ' || prev === '(')) {
      inRegex = true;
      cur += ch;
      continue;
    }
    if (ch === '/' && inRegex) {
      inRegex = false;
      regexClosed = true;
      cur += ch;
      continue;
    }
    if (!inRegex && ch === '(') depth++;
    if (!inRegex && ch === ')') depth--;
    if (ch === ',' && depth === 0 && !inRegex) {
      out.push(cur);
      cur = '';
      regexClosed = false;
    } else {
      cur += ch;
    }
  }
  if (cur !== '' || raw.endsWith(',')) out.push(cur);
  return out;
}

/** 求值一条谓词。文件事实缺失一律判 false（fail-closed），不猜测。 */
export function evaluatePredicate(predicate                     , facts               )                  {
  // 0.6.0 审查 P2：run 类谓词没有 path 字段，必须先分流——否则 predicate.path 为
  // undefined 时 facts.stat 抛 TypeError（驱动器侧虽已过滤，内核入口仍应自守）。
  if (predicate.kind === 'run' || predicate.kind === 'run-output') {
    return { ok: false, detail: `${describePredicate(predicate)}：运行谓词由驱动器代跑，不能按文件事实求值` };
  }
  const stat = facts.stat(predicate.path);
  const label = describePredicate(predicate);
  if (stat === null || !stat.exists) {
    return { ok: false, detail: `${label}：文件不存在或不可读（${predicate.path}）` };
  }
  switch (predicate.kind) {
    case 'exists':
      return { ok: true, detail: `${label}：存在` };
    case 'sha256': {
      const actual = (stat.sha256 ?? '').toLowerCase();
      const ok = actual === predicate.hash;
      return { ok, detail: ok ? `${label}：匹配` : `${label}：摘要不符（实际 ${actual || '未知'}，期望 ${predicate.hash}）` };
    }
    case 'bytes': {
      const actual = stat.bytes;
      if (actual === undefined) return { ok: false, detail: `${label}：无法取得字节数` };
      const ok = predicate.op === 'min' ? actual >= predicate.n : predicate.op === 'max' ? actual <= predicate.n : actual === predicate.n;
      const opText = predicate.op === 'min' ? '≥' : predicate.op === 'max' ? '≤' : '=';
      return { ok, detail: ok ? `${label}：${actual} ${opText} ${predicate.n}` : `${label}：实际 ${actual} 不满足 ${opText} ${predicate.n}` };
    }
    case 'regex': {
      if (stat.text === undefined) return { ok: false, detail: `${label}：无法读取文本` };
      // S2-14（P8-r1）：模型可控正则必须过预算（源长/嵌套量词/输入行截断/总行数上限）。
      // 超限 = 结构化失败（fail-closed：不判通过，详细原因进 verification.detail 回灌）。
      const verdict = testTextBudgeted(stat.text, predicate.pattern, predicate.flags);
      if (!verdict.ok) return { ok: false, detail: `${label}：${verdict.reason}` };
      return { ok: verdict.hit, detail: verdict.hit ? `${label}：命中` : `${label}：未命中` };
    }
  }
}

export function describePredicate(predicate                     )         {
  switch (predicate.kind) {
    case 'exists': return `exists(${predicate.path})`;
    case 'sha256': return `sha256(${predicate.path})`;
    case 'bytes': return `bytes(${predicate.path}, ${predicate.op}, ${predicate.n})`;
    case 'regex': return `regex(${predicate.path}, /${predicate.pattern}/${predicate.flags})`;
    case 'run': return `run(${predicate.cmd}, exit=${predicate.exit})`;
    case 'run-output': return `run_output_contains(${predicate.cmd}, ${JSON.stringify(predicate.needle)}, exit=${predicate.exit})`;
  }
}

/**
 * H1-③ 配置归一（与 normalizePrefetchOptions 同纪律：非法值回默认 + 告警）。
 * 默认 `{ enabled: false, timeoutMs: 60000 }`——实验特性必须显式 `{ enabled: true }` 才开。
 */
export function normalizePropheticFinalOptions(raw         )   
                                                   
                     
  {
  const warnings           = [];
  const out = { enabled: false, timeoutMs: RUN_PREDICATE_TIMEOUT_MS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) return { options: out, warnings };
    warnings.push(`propheticFinal 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw                           ;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`propheticFinal.enabled 必须是布尔值，实际 ${fmtOf(src['enabled'])}；已按默认 false 处理`);
  }
  if (src['timeoutMs'] !== undefined) {
    const v = src['timeoutMs'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) out.timeoutMs = v;
    else warnings.push(`propheticFinal.timeoutMs 必须是 ≥ 0 的整数，实际 ${fmtOf(v)}；已按默认 ${RUN_PREDICATE_TIMEOUT_MS} 处理`);
  }
  return { options: out, warnings };
}

function fmtOf(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}

/**
 * 交付构建步骤（对齐 verify_delivery:120）：无 package.json 时无需构建；有则
 * 无 node_modules 时先 npm install，再 npm run build。调用方按序执行，任一步失败短路。
 * 纯函数：不检查真实文件存在性，`hasPackageJson` / `hasNodeModules` 由注入事实给出。
 */
export function buildVerificationPlan(opts   
                          
                          
               
 )                        {
  if (!opts.hasPackageJson) return [];
  const out                        = [];
  if (!opts.hasNodeModules) out.push({ name: 'bash', cmd: 'npm install', cwd: opts.cwd, purpose: 'install' });
  out.push({ name: 'bash', cmd: 'npm run build', cwd: opts.cwd, purpose: 'build' });
  return out;
}

/** 可运行脚本的验证提示（对齐 script_feedback:159）：路径逐条、每次一个、失败即修。 */
export function scriptFeedback(paths                   )         {
  if (paths.length === 0) return '';
  const list = paths.map((p) => `- ${p}`).join('\n');
  return `[THINKFLOW 等价] 可运行脚本等待验证：\n${list}\n请用 tf-bash 逐个直接运行，每次一条；失败后修复并重新运行。`;
}
