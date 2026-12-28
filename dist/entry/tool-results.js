// Map actual host results to observations and feedback.
import { TfStreamParser,                                    } from '../kernel/parser.js';
import { DEFAULT_RESULT_PROJECTION_POLICY,                             } from '../kernel/projection.js';
import { redactSecrets } from '../kernel/security.js';
import { globMatch } from '../kernel/tool-batch.js';
                                                                                           
import { POSIX_PYTHON_HINT } from './stream-prompts.js';
import { MAX_ERROR_DETAIL_CHARS } from './tool-mapping.js';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';

import { join, resolve } from 'node:path';
/** v0.6.3（R54-A）：写入正文回史上限。
 *  真机 needle：19 次调用里 7 次是"自写脚本看不到内容 → tf-read 读回 / 重写"；
 *  R54 之前空正文步只落了一句 ACK，模型自己的写入正文从上下文里消失。写正文是后续
 *  修改的最低成本依据（已付过 output），回史只增加缓存读，远低于一次读回+重写。
 *  单文件 8k / 单步 12k 字符封顶；超限显式标注可 tf-read 取全文。 */
export const STEP_BODY_COMMIT_FILE_LIMIT = 8_000;

export const STEP_BODY_COMMIT_TOTAL_LIMIT = 12_000;

                                                                               


/**
 * 0.5.2（审计 M10）：把一次运行输出渲染成宿主 `{logs, result}` 的并列体裁。
 *
 * 为什么必须并列：宿主 tool-executor-ptc 回给模型的结果块就是三元组
 * `{logs, sandbox, result}`，渲染时 `logs.join("\n")` 与 `result` 同块出现
 *（HOST/dsh-tool-executor-ptc/lib/index.js:370-379 / 657-661）。插件 0.5.1 只把
 * `result.value` 序列化回注、logs 最多留 200 字符尾——于是"console.log 型"程序对
 * 模型完全不可见：程序成功，模型看到 0 信息，只能重跑或瞎猜。
 *
 * @param valueJson 返回值序列化（`undefined` / 空 = 没有 result 段）
 * @param logs 捕获输出（宿主 logs 展平）
 * @param fallback result 段缺失时的替代正文（失败路径传诊断）
 * @param logsLimit logs 段字符上限；0 = 不限制（用户未设 limits.codeValueInjectLimit）
 */
export function joinCodeOutput(
  valueJson                    ,
  logs                    ,
  fallback         ,
  logsLimit = 0,
)         {
  const parts           = [];
  const logsBody = codeLogsBody(logs, logsLimit);
  if (logsBody !== null) parts.push(logsBody);
  const value = valueJson === undefined || valueJson === 'undefined' ? '' : valueJson;
  if (value.trim() !== '') parts.push(`result:\n${value}`);
  else if (fallback !== undefined && fallback !== '') parts.push(fallback);
  return parts.join('\n');
}

/** logs 段（宿主体裁：`logs:` 前缀 + 正文；超预算只截 logs，并说明去哪儿看剩下的）。 */
export function codeLogsBody(logs                    , limit        )                {
  const text = logs ?? '';
  if (text.trim() === '') return null;
  if (limit > 0 && text.length > limit) {
    return `logs（前 ${limit} 字符／共 ${text.length} 字符）：\n${text.slice(0, limit)}\n`
      + `…（logs 已截断；需要剩下的部分请把关键值 return 出来，或写入文件后 tf-peek 取回）`;
  }
  return `logs:\n${text}`;
}

/**
 * v0.6.3：写命令成功落盘后附在工具回执后的**落盘事实摘要**（C 组）。
 *
 * 实测：宿主 write 只回「Created file / Wrote N bytes」，模型为确认字节数与末尾换行
 * 反复 tf-read、写 2-3 份等价校验脚本；long-lb2 约 16% 输出耗在 BOM/字节/换行自证上。
 * 摘要只陈述可复核的磁盘事实（字节数、末字节、是否有尾换行），不改变 observation 分类
 * 与句柄取回正文（peek 仍返回原文）。
 *
 * 口径：LF 只认 0x0A；CR(0x0D) 按"非换行"（CRLF 的末字节是 LF 时会显示 LF）。
 */
export function writeDiskSummary(body        )         {
  if (body === '') return '（落盘校验：0 字节）';
  const buf = Buffer.from(body, 'utf8');
  const bytes = buf.length;
  const last = buf[bytes - 1] ;
  const hex = last.toString(16).toUpperCase().padStart(2, '0');
  const kind = last === 0x0a ? 'LF' : '非换行';
  const tail = last === 0x0a ? '有' : '无';
  return `（落盘校验：${bytes} 字节；末字节=0x${hex}（${kind}）；文件结尾${tail}换行）`;
}

/** v0.6.3：落盘事实的**短**摘要（进 digest 明细行 / ACK，不占正文）。
 *  与 writeDiskSummary 同口径，只是去掉"落盘校验/文件结尾"等解释性词——digest 每行都带，
 *  长文案会按 120 字符截断且乘上每步块数。 */
export function writeDiskBrief(body        )         {
  if (body === '') return '0 字节';
  const buf = Buffer.from(body, 'utf8');
  const last = buf[buf.length - 1] ;
  const hex = last.toString(16).toUpperCase().padStart(2, '0');
  return `${buf.length} 字节 · 末字节 0x${hex}（${last === 0x0a ? 'LF' : '非换行'}）`;
}

export function safeToolLog(ports             , turn        , step        )                                             {
  try {
    return ports.events?.toolLog(turn, step);
  } catch {
    return undefined;
  }
}

/** 任务内路径规范化（自写回验判定用）：统一分隔符；大小写保留（不做平台猜测试）。 */
/**
 * S3-G（R3）：预取路径比较的 case 归一键——win32 文件系统（NTFS）不区分大小写，
 * 两侧绝对路径统一 lowercase 后比较；posix 保持大小写敏感。
 */
export function prefetchAbsKey(abs        )         {
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** S3-E（R3）：回执引用表（receipt:N → 正文）的会话级条目上限——超限淘汰最旧并落台账。 */
export const RECEIPT_TABLE_MAX = 200;

/**
 * v0.6.3（R45 成本轮）：内容级重复观测去重的最小正文阈值（字符）。
 * 小于此值的结果重复注入本身不贵（"No matches found" 之类 16 字符），换一行指针反而
 * 增加噪声；只对成段正文（大文件读回、命令输出）做去重。
 */
export const REPEAT_OBSERVATION_MIN_CHARS = 256;

/**
 * v0.6.3（R46 成本轮）：整文件重写 churn 阈值。
 * 同一路径本任务内成功整写（tf-write/tf-append）≥ 3 次、且点名它的运行（bash/code）失败 ≥ 2 次
 * → 一次性给出收敛事实与 tf-edit 提示。依据（smoke13 code-lcb）：24 请求 / 81.6k 输出 /
 * ¥0.70（896% lean）——模型把自建 verify.py 整文件重写 15 版、8 次运行 7 次失败，每版
 * 重发整份正文且每轮都要重新思考；其中 4 次失败的异常仍是同一类（自建断言）。
 * v0.6.3（R54-E）：4 → 3 次。smoke25 41-47 的 split.py 整写 3 次（含一次 bash 内重生成），
 * 旧阈值下 churn 从未触发；该题的病理正是"多次整写 + 少量失败"，3 次即应把事实摆出来。
 */
export const CHURN_WRITE_THRESHOLD = 3;

export const CHURN_FAIL_THRESHOLD = 2;

/** P8-r3（S3-4）：driver 内存 records 的滚动上限（超限丢最旧；台账是全量事实面）。 */
export const RECORDS_MAX = 5_000;

/**
 * P8-r3（S3-5）：记录面单出口脱敏——**原地**把字符串字段过 `redactSecrets`（幂等）。
 *
 * 必须原地改而不是拷贝：request 记录的 usage 计量是**流结束后回填**的
 * （`providerInputTokens` / `cacheRead` / `cacheWrite` 在 push 之后才写进同一个对象），
 * 拷贝会让回填丢失（v043 M2/M3 断言 providerInputTokens === undefined）。
 */
export function redactRecord(record              )               {
  const obj = record                           ;
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (typeof value === 'string') obj[key] = redactSecrets(value);
  }
  return record;
}

/** P8-r3（S3-5）：台账数据深脱敏（深度 ≤4；幂等）。 */
export function redactLedgerData(data         , depth = 0)          {
  if (typeof data === 'string') return redactSecrets(data);
  if (data === null || typeof data !== 'object' || depth >= 4) return data;
  // DSH snapshots plugin records before JSON encoding. Optional fields such as
  // firstContentMs and retryAfter must be absent when unknown, or the host
  // rejects the entire event. Keep array positions as JSON serialization does.
  if (Array.isArray(data)) return Array.from(data, item => item === undefined ? null : redactLedgerData(item, depth + 1));
  const out                          = {};
  for (const [key, value] of Object.entries(data                           )) {
    if (value !== undefined) out[key] = redactLedgerData(value, depth + 1);
  }
  return out;
}

/**
 * P8-r3（S3-3）：落盘结果块的**内存正文缓存**上限。
 *
 * 背景：S3-F（R3）把 `#resultStoreBlocks` 改成小字段引用 + 每次装配 `readFileSync` 重读原文，
 * 装配期同步 IO 随落盘块数线性增长（长会话每个请求都要把若干大文件重读一遍）。
 * 现在：块正文按句柄缓存（命中零 IO），但总量受字节上限约束——超过上限的块不缓存，
 * 退回"按需重读"（行为与 S3-F 一致，只是慢一点，不会挤爆内存）。
 */
export const RESULT_STORE_BLOCK_CACHE_MAX_BYTES = 262_144;

/** 引用表条目上限（超限淘汰最旧，落台账 `result-store-block-evict`）。 */
export const RESULT_STORE_BLOCKS_MAX = 512;

export function normalizeTaskPath(path        )         {
  return path.replace(/\\/g, '/');
}

// ---------------------------------------------------------------------------
// 0.5.0（§4.6）：任务级预算指令（消息首行 [tf-budget: 8steps/20k] + 结构化 source.tfBudget）
// ---------------------------------------------------------------------------
                                      
                    
                          
 

/** 结构化任务预算（§4.6：followup(message).source.tfBudget——followup 透传 message）。 */
export function readStructuredTaskBudget(message         )                             {
  if (message === null || typeof message !== 'object') return null;
  const source = (message                        ).source;
  if (source === null || typeof source !== 'object') return null;
  const tfBudget = (source                          ).tfBudget;
  if (tfBudget === null || typeof tfBudget !== 'object') return null;
  const raw = tfBudget                                                    ;
  const budget                      = {};
  if (typeof raw.maxSteps === 'number' && Number.isFinite(raw.maxSteps) && raw.maxSteps >= 0) {
    budget.maxSteps = Math.floor(raw.maxSteps);
  }
  if (typeof raw.maxInputTokens === 'number' && Number.isFinite(raw.maxInputTokens) && raw.maxInputTokens >= 0) {
    budget.maxInputTokens = Math.floor(raw.maxInputTokens);
  }
  return budget.maxSteps === undefined && budget.maxInputTokens === undefined ? null : budget;
}

/** 内容指纹（receipt 行）：sha256 前 16 位十六进制——够对账，不泄露内容。 */
export function contentFingerprint(content        )         {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/** Model-side history only. Preserve successful calls with explicit ids so that
 * copying them gives the original receipt. Non-round-trippable or oversized
 * calls use the ordinary user-side observation instead of partial instructions. */
export function historyCall(cmd           , full         , remaining        )                {
  if (cmd.on || (!REPLAYABLE_COMMANDS.has(cmd.name) && !WRITE_BODY_COMMANDS.has(cmd.name)
      && cmd.name !== 'tf-peek' && cmd.name !== 'tf-stat')) return null;
  const body = cmd.body;
  if (WRITE_BODY_COMMANDS.has(cmd.name) && (!full || !body?.trim()
      || body.length > Math.min(remaining, STEP_BODY_COMMIT_FILE_LIMIT))) return null;
  const shell = cmd.attrs['cmd'];
  if (shell && (shell.length >= 300 || shell.includes('\n'))) return null;
  const quote = (s        ) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const attrs = Object.entries({ ...cmd.attrs, id: cmd.id })
    .map(([key, value]) => `${key}="${quote(value)}"`).join(' ');
  const head = `<${cmd.name} ${attrs}`;
  const call = body === undefined ? head + '/>' : `${head}>\n${body}</${cmd.name}>`;
  if (call.length > STEP_BODY_COMMIT_TOTAL_LIMIT || redactSecrets(call) !== call) return null;
  // A body may contain embedded markup obtained through the DSML parameter path.
  // Never teach a command that the stream parser would split or modify.
  const parser = new TfStreamParser();
  const events = [...parser.feed(call), ...parser.end()].filter(e => e.type !== 'done');
  const only = events[0];
  return events.length === 1 && only?.type === 'command' && only.command.id === cmd.id
    && commandFingerprint(only.command) === commandFingerprint(cmd) ? call : null;
}

/** A command may outlive its body. The digest stays fixed in size and JSON
 * framing keeps adjacent attribute names and embedded delimiters unambiguous. */
export function commandFingerprint(cmd           )         {
  const attrs = Object.keys(cmd.attrs).sort().map(key => [key, cmd.attrs[key]]);
  return createHash('sha256')
    .update(JSON.stringify([cmd.name, attrs, cmd.depends_on]))
    .update(cmd.body ?? '', 'utf16le')
    .digest('hex');
}

/** tf-read 成功反馈的完整原文默认上限（字符）——超过则头尾保留、中段省略。
 *  8000 字符 ≈ 4k tokens：上游 ThinkFlow 实证"省 token 主因是消灭回合数"，完整反馈
 *  远省于基线的多回合重读；截断边界 lottery（恰好切掉答案行）在 2026-11-15 sanity 实测，
 *  故阈值取宽。 */
export const DEFAULT_READ_FEEDBACK_LIMIT = 8000;

/** v0.4.0（自 0.3.3 回流）：单请求 tf-read 完整正文注入预算（字符）。一次读五个文件时，
 *  旧实现把五份全文都塞进同一请求（真机 13 步会话 step 3：5916 个未缓存 token，占全会话
 *  未缓存输入的 47%）。预算内的文件给全文，超出部分给"头 800 字符 + 句柄"预览，下一请求
 *  可用 tf-peek 精确补全——把大块新内容摊平，避免一次请求把缓存命中率拉低。
 *  12000 字符 ≈ 3k tokens；按 8000/文件的单文件上限，通常可容 1-2 份全文。 */
export const DEFAULT_READ_FEEDBACK_BUDGET_PER_REQUEST = 12_000;

/** v0.4.0：超预算 tf-read 的预览长度（字符）。小文件（≤ 此值）照给全文。 */
export const READ_PREVIEW_CHARS = 800;

export function readFeedbackBody(full               , skeleton        , limit        )         {
  if (full === null) return `${skeleton}\n（原文不可取回，仅骨架；tf-peek 可按行段重试）`;
  if (full.length <= limit) return full;
  const headCut = Math.max(0, Math.floor(limit * 0.7));
  const tailCut = Math.max(0, Math.floor(limit * 0.2));
  const omitted = full.length - headCut - tailCut;
  return `${full.slice(0, headCut)}\n……（中段省略 ${omitted} 字符；tf-peek handle=<句柄> from_line=.. to_line=.. 精确取回）……\n${full.slice(full.length - tailCut)}`;
}

/** v0.4.0（自 0.3.3 回流）：本请求读注入预算已满时的降级正文——头 N 字符 + 取回路径。
 *  小文件（≤ N 字符）照给全文：它几乎不占额度，没必要为省几百字符把模型推去额外 peek。 */
export function readPreviewBody(full               , skeleton        , previewChars        )         {
  if (full === null) return `${skeleton}\n（原文不可取回，仅骨架；tf-peek 可按行段重试）`;
  if (full.length <= previewChars) return full;
  const lines = full.split('\n').length;
  return `${full.slice(0, previewChars)}\n……（本请求读注入预算已满：共 ${lines} 行 / ${full.length} 字符，此处只给前 ${previewChars} 字符；`
    + `余下用 tf-peek handle=<句柄> from_line=.. to_line=.. 精确取回）……`;
}

/** v0.3.1 截断修复：可回灌原结果的重复命令（信息类，无副作用）。
 *  模型把同一条读/搜/命令又发一次时，原实现只回"duplicate-idempotent（handle=…）"——
 *  上下文里已没有内容（观测只在易变尾注入一次），模型拿不到任何事实，只能再猜再读，
 *  直到用占位 final 收场。幂等语义不变（不重复执行），但把原结果回灌一次。 */
export const REPLAYABLE_COMMANDS                      = new Set(['tf-read', 'tf-grep', 'tf-glob', 'tf-bash']);

/**
 * v0.5.1（真机取证）：产出基准的"声明/取回"类命令——成功也不代表推进任务。
 * tf-final 是声明、tf-plan 是计划、tf-ask 是等待、tf-peek 是把**已有观测**再取回一次
 * （信息面零新增，旧口径却把它计成一条产出）。
 */
export const DECLARATIVE_COMMANDS                      = new Set(['tf-final', 'tf-plan', 'tf-ask', 'tf-peek', 'tf-history']);

/** v0.5.1：产物面命令——成功即改写工作区，无需再看信息增益。 */
export const MUTATING_COMMANDS                      = new Set([
  'tf-write', 'tf-edit', 'tf-append', 'tf-revert', 'tf-mv', 'tf-rm', 'tf-mkdir',
]);

/** P8-r3（S2-5）：命令正文即"写入正文"的命令（digest/ledger 的 `written N chars` 只对它们成立）。 */
export const WRITE_BODY_COMMANDS                      = new Set(['tf-write', 'tf-edit', 'tf-append']);

/** v0.5.1：tf-call 透传的宿主工具里，改写产物/工作区的族（todo_write 是计划面，不算交付）。 */
export const MUTATING_CALL_FAMILIES                      = new Set(['write', 'append', 'mkdir', 'office']);

export const PLAN_ONLY_CALL_TOOLS                      = new Set(['todo_write']);

// 识别伪造写回执时，只统计实际修改文件内容的命令。
export const CONTENT_MUTATING_COMMANDS                      = new Set(['tf-write', 'tf-edit', 'tf-append', 'tf-revert']);

export const CONTENT_CALL_FAMILIES                      = new Set(['write', 'append', 'office']);

/** 失败后允许原 id 重试的纯信息面命令（无副作用）；其余一律要求换 id，杜绝重复写入。 */
export const SAFE_RETRY_COMMANDS                      = new Set([
  'tf-read', 'tf-grep', 'tf-glob', 'tf-peek', 'tf-history', 'tf-diff', 'tf-changes', 'tf-plan', 'tf-ask', 'tf-skill',
]);

/** 0.6.1（110 题归因 P0）：PowerShell 方言/解析错误的特征串。只有命中才注入一次纠正，
 *  不把方言说明塞进稳定前缀（那会让所有请求多付 token）。 */
export const SHELL_DIALECT_ERROR_RE = /(ParserError|TerminatorExpectedAtEndOfString|A parameter cannot be found|is not recognized as the name of a cmdlet|not recognized as an internal or external command|The token '&&' is not a valid statement separator|Cannot find path)/i;

/** 0.6.2（第二轮 R2-5）：同一回合同名 stray-close 的 fault 记账上限（超过只留 malformed 事实）。 */
export const STRAY_CLOSE_LEDGER_CAP = 8;

/** 0.6.2（第二轮归因）：结果投影策略归一（对象逐项覆盖；auto = 跟随 no-final 臂）。 */
export function shellFailed(name        , result         )          {
  if (name !== 'streambash') return false;
  const meta = (result                                                                )?.meta;
  return meta?.timedOut === true || (typeof meta?.exitCode === 'number' && meta.exitCode !== 0);
}

export function normalizeResultProjection(
  raw                                        ,
  autoOn         ,
)                         {
  const base                         = { ...DEFAULT_RESULT_PROJECTION_POLICY };
  if (raw === false) return { ...base, enabled: false };
  if (raw === true) return base;
  if (raw === undefined || raw === 'auto') return { ...base, enabled: autoOn };
  const enabled = raw.enabled ?? autoOn;
  const num = (v         , fallback        )         => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback);
  return {
    enabled,
    thresholdChars: num(raw.thresholdChars, base.thresholdChars),
    maxLines: Math.max(4, Math.floor(num(raw.maxLines, base.maxLines))),
    expectedReuse: Math.max(1, Math.floor(num(raw.expectedReuse, base.expectedReuse))),
    requestCostChars: num(raw.requestCostChars, base.requestCostChars),
  };
}

/** 0.6.2（ISSUE-1）：从工具输出识别真实执行器方言（路由名不可信）。 */
export function detectShellDialect(text        )                                  {
  if (/(\$OutputEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]|ParserError|TerminatorExpectedAtEndOfString|A parameter cannot be found|is not recognized as the name of a cmdlet|Cannot find path|CategoryInfo|FullyQualifiedErrorId|The token '&&' is not a valid statement separator)/i.test(text)) {
    return 'pwsh';
  }
  if (/is not recognized as an internal or external command|The system cannot find the path specified/i.test(text)) return 'cmd';
  if (/(^|\n)(?:bash|sh|zsh): .*command not found|command not found:/i.test(text)) return 'posix';
  return null;
}

/** 0.6.2（ISSUE-1）：按检测到的方言给一条可执行纠正（不再假定 PWsh）。 */
export function shellDialectNudge(dialect                                 )         {
  if (dialect === 'cmd') {
    return '[tf-stream:error cmd=protocol] 宿主 shell 是 cmd.exe，不是 bash。'
      + '请用 cmd 语法：多条命令用 `&&` 或分行；目录列表用 `dir /b`；删除用 `del`；'
      + 'Python 用 `python`（不要用 python3）；不要用 `ls -la` / `cat` / `2>/dev/null`。';
  }
  if (dialect === 'posix') {
    return '[tf-stream:error cmd=protocol] 宿主 shell 是 POSIX（bash）。'
      + `请用 POSIX 语法（\`ls -la\` / \`&&\` 可用；Python 用 ${POSIX_PYTHON_HINT}）；Windows 路径用正斜杠或在单引号内。`;
  }
  return '[tf-stream:error cmd=protocol] 宿主 shell 是 PowerShell，不是 bash。'
    + '请改用 PowerShell 语法：不要用 `ls -la` / `dir /b` / `python3` / `cat ... 2>/dev/null`；'
    + '命令分隔用 `;`；Python 用 `python`；复杂脚本先 tf-write 成 .py 再 `python file.py`。';
}

/** K4：识别取消类错误（AbortError / DOMException AbortError / 显式 abort 消息），与超时分账。 */
export function isAbortError(error         )          {
  if (error instanceof Error) {
    return error.name === 'AbortError'
      || (error                ).code === 20
      || /(^|\b)(abort|aborted)(\b|$)/i.test(error.message);
  }
  return false;
}

/** 工具批失败取因：ToolBatchExecutionError 把真实错误包在 cause/partial 里（dsh-tools
 *  shared-DTdn5dXO.js），只记 message 会把根因吞掉（2026-11-15 真连 W1 教训）。 */
export function describeToolError(error         )         {
  const top = error instanceof Error ? error.message : String(error);
  const cause = (error                       )?.cause;
  const parts           = [top];
  let cur = cause;
  for (let depth = 0; cur !== undefined && depth < 4; depth += 1) {
    if (cur instanceof Error) {
      parts.push(`cause: ${cur.message}`);
      cur = (cur                       ).cause;
    } else if (cur !== null && typeof cur === 'object') {
      const partial = (cur                         ).partial ?? cur;
      parts.push(`cause: ${JSON.stringify(partial).slice(0, 400)}`);
      cur = (cur                       ).cause;
    } else {
      parts.push(`cause: ${String(cur)}`);
      cur = undefined;
    }
  }
  return parts.join(' | ').slice(0, MAX_ERROR_DETAIL_CHARS);
}

export function suggestFor(cmd           )         {
  if (cmd.name === 'tf-write') return '请换一个可写的路径重发（可换新 id 避免冲突），或修正文件内容后重试。';
  if (cmd.name === 'tf-bash') return '可根据报错定位原因。命令引用的文件和依赖以实际环境为准。';
  if (cmd.name === 'tf-read') return '请确认路径存在（可先用 tf-bash ls 查看），或改用其他来源。';
  if (cmd.name === 'tf-peek') return 'handle 必须来自句柄目录增量（obs:<family>:<callId>@v<version>），请核对后重发。';
  if (cmd.name === 'tf-code') {
    return '请按错误诊断修复程序体（语法/绑定参数/超时），换新 id 重发；简单场景可改道 tf-bash 或 tf-write。';
  }
  return '请根据失败原因修正后重发该命令（可换新 id）。';
}

/**
 * 0.5.4（P2）：命令 → 观测登记用的工具名（tf-call/tf-ask/tf-skill 是透传/别名，按宿主工具名归类）。
 * 与 #executeCommand 的 observe({tool}) 同一口径；合批反馈的 family 标签取它的 classifyTool。
 */
export function observationToolName(cmd           )         {
  return cmd.name === 'tf-call' ? (cmd.attrs['name'] ?? 'tf-call')
    : cmd.name === 'tf-ask' ? 'ask_user_question'
      : cmd.name === 'tf-skill' ? 'skill'
        : cmd.name;
}

/** 写族命令：同流隐式写序对 write/edit/append/revert 一视同仁（0.6.1 审计 P2）。 */
export function isStreamWriteCommand(name               )          {
  return name === 'tf-write' || name === 'tf-edit' || name === 'tf-append' || name === 'tf-revert'
    || name === 'tf-mv' || name === 'tf-rm' || name === 'tf-mkdir';
}

export function observationKey(cmd           )         {
  // v0.6.3（成本轮）：tf-grep/tf-glob 的稳定目标在 pattern（不是 path/cmd/handle）。
  // 旧实现让所有 grep 观测的 key 都退化成 "tf-grep"，模型在历史里无法把结果与
  // pattern 对应（lb2：同一 "Samuelson" grep 重发 10 次，每次结果都只写
  // "No matches found"，模型自述"我不知道这是哪个 pattern 的结果"）。
  const base = cmd.attrs['path'] ?? cmd.attrs['cmd'] ?? cmd.attrs['handle']
    ?? cmd.attrs['pattern'] ?? cmd.attrs['query'];
  if (base !== undefined) return base;
  // v0.4.0：tf-call 的稳定目标 = 工具名 + 参数指纹（同参数幂等归并，不同参数各自成 key）
  if (cmd.name === 'tf-call') {
    return `${cmd.attrs['name'] ?? 'unknown'}:${contentFingerprint(cmd.body ?? '')}`;
  }
  // tf-code 没有稳定目标：description 优先，缺省用程序体指纹（同 id 重复才归并，不同程序各自成 key）
  if (cmd.name === 'tf-code') {
    return cmd.attrs['description'] !== undefined
      ? `code:${cmd.attrs['description']}`
      : `code:${contentFingerprint(cmd.body ?? '')}`;
  }
  return cmd.name;
}

export function renderPlanDiff(
  revision        , items                                    ,
  announced                                           ,
)                {
  if (items === announced) return null;
  const lines           = [];
  for (const [id, item] of items) {
    const prev = announced?.get(id);
    if (prev?.text === item.text && prev.status === item.status) continue;
    const mark = item.status === 'in_progress' ? '（进行中）' : '';
    lines.push('- [' + id + '] ' + item.text + mark);
  }
  for (const id of announced?.keys() ?? []) if (!items.has(id)) lines.push('移除 [' + id + ']');
  if (!lines.length) return null;
  const label = announced ? 'plan-diff' : 'plan';
  return '[tf-stream:' + label + ' v' + revision + '] 可选任务清单\n' + lines.join('\n');
}

/**
 * 0.5.4（P6）：forEach glob 展开——遍历 root 目录，返回命中 glob 的相对路径（posix 分隔）。
 * 纯 fs 机械遍历：跳过 .git / node_modules / .dsh-stream（会话中间产物与依赖目录不该进批）；
 * 命中数超过 cap 即停并标 truncated（调用方作 op 级 inline 错误，不静默截断）。
 */
export function expandGlobFiles(root        , glob        , cap        )                                          {
  // 0.6.1 审计 P2：不用 globToRegExp（多个 ** 会形成 .* 回溯；模型可控 glob 可冻结主线程）。
  const files           = [];
  let truncated = false;
  const walk = (abs        , rel        )       => {
    if (truncated) return;
    let entries                            ;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // 不可读目录（权限等）：跳过，不中断整批
    }
    for (const entry of entries) {
      if (truncated) return;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.dsh-stream') continue;
        walk(join(abs, entry.name), childRel);
      } else if (entry.isFile() && globMatch(glob, childRel)) {
        if (files.length >= cap) {
          truncated = true;
          return;
        }
        files.push(childRel);
      }
    }
  };
  walk(root, '');
  return { files, truncated };
}

export function blockTextOf(content         )         {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block;
      if (block !== null && typeof block === 'object' && 'text' in block && typeof (block                      ).text === 'string') {
        return (block                    ).text;
      }
      return JSON.stringify(block);
    }).join('\n');
  }
  return String(content);
}

/**
 * v0.6.3（成本轮）：UTF-16 文本嗅探解码（宿主 read 报 binary 时的回退读）。
 * 只认 BOM（FF FE / FE FF）或强弱明显的 null 字节分布；xlsx/zip 等真二进制返回 null。
 * 上限 512KB，避免把大文件整段读进内存。
 */
export function decodeUtf16TextFile(absPath        , offsetLine         , limitLines         )                                                             {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) return null;
    const buf = readFileSync(absPath);
    let encoding                                 = null;
    let offset = 0;
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
      encoding = 'utf-16le'; offset = 2;
    } else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
      encoding = 'utf-16be'; offset = 2;
    } else {
      // 无 BOM：统计前 4KB 的 0x00 位置。UTF-16LE 文本的高字节为 0（奇数位），BE 相反。
      const n = Math.min(buf.length, 4096);
      let evenZeros = 0; let oddZeros = 0;
      for (let i = 0; i < n; i++) if (buf[i] === 0) (i % 2 === 0 ? evenZeros++ : oddZeros++);
      if (oddZeros > evenZeros * 3 && oddZeros > 8) encoding = 'utf-16le';
      else if (evenZeros > oddZeros * 3 && evenZeros > 8) encoding = 'utf-16be';
    }
    if (encoding === null || buf.length % 2 !== 0) return null;
    // A BOM alone is insufficient evidence, e.g. UTF-32LE begins with FF FE.
    const text = new TextDecoder(encoding, { fatal: true }).decode(buf.subarray(offset));
    if (text.trim() === '' || text.includes('\0')) return null;
    if (offsetLine === undefined && limitLines === undefined) return { text, encoding };
    // Match the host read tool's one-based line offset and line count.
    const start = offsetLine === undefined ? 1 : Number(offsetLine);
    const count = limitLines === undefined ? Number.MAX_SAFE_INTEGER : Number(limitLines);
    if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1) return null;
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (start > lines.length) return null;
    return { text: lines.slice(start - 1, start - 1 + count).join('\n'), encoding };
  } catch {
    return null;
  }
}

/** 宿主沙箱模式白名单（dsh-sandbox-policy 的三档；其余一律结构化拒绝，不静默降级）。 */
const SANDBOX_MODES                      = new Set(['read-only', 'workspace-write', 'danger-full-access']);

/** 归一 sandbox 属性；不在白名单 → undefined（调用方按 invalid-attribute 拒绝）。 */
export function normalizeSandboxMode(value        )                     {
  const trimmed = value.trim();
  return SANDBOX_MODES.has(trimmed) ? trimmed : undefined;
}

/** sha256 计算上限（字节）：超大文件跳过摘要（返回 undefined，不编造）。 */
const FS_FACT_HASH_LIMIT = 64 * 1024 * 1024;

/** Disk facts used only by the revision guard. */
function createFsFacts(root                    )   
                                                                                                 
  {
  // 0.6.0 收口（核验 P2）：node:path resolve 归一相对段——与 #changePath 同一口径，
  // 谓词事实与守卫事实对同一文件必须给同一身份。
  const abs = (path        )         => resolve(root ?? process.cwd(), path);
  return {
    stat(path) {
      let file        ;
      try {
        file = abs(path);
      } catch {
        return { exists: false };
      }
      let info                             ;
      try {
        info = statSync(file);
      } catch {
        return { exists: false };
      }
      if (!info.isFile()) return { exists: true, bytes: info.size };
      const out                                                                      = { exists: true, bytes: info.size };
      if (info.size > FS_FACT_HASH_LIMIT) return out;
      try {
        const buf = readFileSync(file);
        out.sha256 = createHash('sha256').update(buf).digest('hex');
      } catch {
        return { exists: true, bytes: info.size };
      }
      return out;
    },
  };
}

/** 版本冲突守卫用的事实面（对齐上游 content_revision：sha256；不存在 = null）。 */
export function createFsRevisionFacts(root                    )                                            {
  const facts = createFsFacts(root);
  return {
    revision(path) {
      const stat = facts.stat(path);
      if (stat === null || !stat.exists) return null;
      return stat.sha256 ?? `bytes:${stat.bytes ?? 0}`;
    },
  };
}
