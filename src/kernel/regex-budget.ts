// kernel/regex-budget.ts —— P8-r1（S2-14）：模型可控正则的预算面（纯函数）
//
// 内核层纪律（与 delivery.ts / tool-batch.ts 同级）：零框架依赖、零 IO、无副作用。
//
// ## 问题
//
// 模型可以在三处给出任意正则源：
//   ① tf-batch op 的 `select: "re:<正则>"`（tool-batch.ts projectOutput / projectionSpecFromAttrs）；
//   ② tf-batch op 的 `where: 'line.matches(re:<正则>)'`（tool-batch.ts parseWhereExpr）；
//   ③ tf-batch op 的 `expect: "re:<正则>"`（loop.ts 分支预写）+ 验收谓词 `regex(path, /…/)`（delivery.ts）。
// JavaScript 的正则引擎没有超时：`(a+)+$` 之类的嵌套量词对一条 30 字符的输入即可指数回溯，
// 整个事件循环被占死（不只是那一步，是**所有**流）。
//
// ## 对策（启发式 + 限额，如实申报残留风险）
//
//  - 源长度 ≤ 200（`REGEX_BUDGET.maxSourceLength`）——超限结构化失败，不编译；
//  - 拒绝嵌套量词形态（`(x+)+` / `(x*)*` / `(x+)*` / `(?:…)+` / `x++` / `x{2,}*`）与
//    超大重复 `{n}`（n ≥ 1000）——静态启发式，**不是**完备判定；
//  - 跨行源（含 `\n` / `\r` / `(?s)`）一律结构化拒绝（`regex-multiline-unsupported`）：
//    求值面是**逐行**的，跨行源在这里恒 0 命中——静默 miss 比拒绝更糟（S3-2 R3）；
//  - 输入按行长度 ≤ 2000 截断后再匹配（防单行超长时的组合爆炸）；**截断哨兵只对
//    "不约束行尾"的源成立**——源含行尾锚点（`$`/`\Z`/`\z`）时截断会让行中段冒充行尾，
//    `ERROR\S*$` / `ERROR.$` / `ERROR[^ ]$` 都会误命中。此类源遇超长行**整行判不匹配**
//    并记结构化原因（只记不杀，仍返回 hit=false——S3-1 R3，与 R2 `foo$` 口径一致）；
//  - 单次评估总行数上限（默认 20000）——超限返回结构化错误（调用方按 op 失败处理），
//    **不静默截断结果集**。
//
// 残留风险（报告写明）：没有真超时（JS 无同步正则中断），启发式挡不住所有灾难形态
// （例如 `(a|aa)+$` 的歧义交替）；限额只把"可评估输入规模"压到有界。真正的兜底是把
// 正则求值移出主线程（worker），本期不做。

/** 预算常量（可注入覆盖以便测试收紧）。 */
export const REGEX_BUDGET = Object.freeze({
  maxSourceLength: 200,
  maxLineLength: 2_000,
  maxLinesPerEvaluation: 20_000,
  /** `{n}` / `{n,m}` 的 n 上限（≥ 该值视为拒绝：一次重复上千次足以放大回溯）。 */
  maxRepeatCount: 1_000,
  /** P8-r2：风险源（量化组内含 alternation，如 `(a|a)+`）的单行输入上限。
   *  0.6.1 审计 P1：旧值 256 与实测严重不符——`(a|a)+b` 对 24 字符已耗时 11s，
   *  28 字符超 20s。输入在进入正则**之前**按此上限拒绝，压到 16 字符（2^16 量级，
   *  毫秒级）；风险源本身几乎无正常用途，短输入仍可用。 */
  maxRiskyLineLength: 16,
});

export interface RegexBudgetLimits {
  maxSourceLength: number;
  maxLineLength: number;
  maxLinesPerEvaluation: number;
  maxRepeatCount: number;
  /** 风险源（alternation 量化组）的单行输入上限。 */
  maxRiskyLineLength: number;
}

/** 预算失败的结构化错误码（调用方原样进 op/命令错误，不静默）。 */
export const REGEX_BUDGET_EXCEEDED = 'regex-budget-exceeded';
/** S3-2（R3）：跨行正则源的结构化错误码（逐行求值面不支持跨行匹配）。 */
export const REGEX_MULTILINE_UNSUPPORTED = 'regex-multiline-unsupported';

export type RegexBudgetCode = typeof REGEX_BUDGET_EXCEEDED | typeof REGEX_MULTILINE_UNSUPPORTED;

export interface RegexBudgetFailure {
  ok: false;
  code: RegexBudgetCode;
  reason: string;
}

/** 单次评估的行计数窗口（一次 op / 一条命令 / 一个谓词共享一个窗口）。 */
export class RegexLineBudget {
  readonly maxLines: number;
  #used = 0;
  #exceeded: string | null = null;
  /** S3-1（R3）：超长行因源含行尾锚点被跳过（结构化原因，**不**杀整次求值）。 */
  #overlongSkipped = 0;
  #overlongReason: string | null = null;

  constructor(maxLines: number = REGEX_BUDGET.maxLinesPerEvaluation) {
    this.maxLines = maxLines;
  }

  /** 记一行；超限后恒 false 并给出结构化原因（`exceeded`）。 */
  tick(): boolean {
    if (this.#exceeded !== null) return false;
    this.#used += 1;
    if (this.#used > this.maxLines) {
      this.#exceeded = `单次评估行数 ${this.#used} > ${this.maxLines}`;
      return false;
    }
    return true;
  }

  get exceeded(): string | null {
    return this.#exceeded;
  }

  /** P8-r2：源级/输入级风险拒绝（与行数超限同一条结构化失败通道，不静默）。 */
  reject(reason: string): void {
    if (this.#exceeded === null) this.#exceeded = reason;
  }

  /**
   * S3-1（R3）：超长行因源含行尾锚点被跳过——**只记账，不杀整次求值**。
   * 与 `reject` 的区别：`reject` = 整次求值作废（fail-closed 返回结构化错误），
   * `noteOverlongSkip` = 该行按不匹配处理、其余行照常判定（结果与 R2 的 `foo$` 口径一致：
   * 超长行永远不命中，但不会让整个 op 失败）。
   */
  noteOverlongSkip(reason: string): void {
    this.#overlongSkipped += 1;
    if (this.#overlongReason === null) this.#overlongReason = reason;
  }

  get overlongSkipped(): number {
    return this.#overlongSkipped;
  }

  /** 首条超长跳过原因（调用方并入投影注记/台账；无跳过为 null）。 */
  get overlongReason(): string | null {
    return this.#overlongReason;
  }

  get used(): number {
    return this.#used;
  }
}

/**
 * P8-r2：风险源判定——**量化组内含 alternation**（`(a|a)+` / `(?:foo|bar)*` / `(x|y){2,}`）。
 * 这是 ReDoS 的经典形态：交替让同一子串有多条分解路径，配合外层量词指数回溯。
 * 注意：**不拒绝**该类源（`(foo|bar)+` 对短输入完全可用），只把输入上限压到
 * `maxRiskyLineLength`——超限由编译后的 test() 结构化拒绝。
 */
export function isAlternationQuantifiedSource(source: string): boolean {
  // 组内允许嵌套一层括号与转义；组后紧跟量词（+ / * / {n,m}）。
  return /\((?:[^()\\]|\\.|\([^()]*\))*\|(?:[^()\\]|\\.|\([^()]*\))*\)\s*(?:[*+]|\{\d+(?:,\d*)?\})/.test(source);
}

/**
 * S3-2（R3）：跨行源判定。求值面是逐行的（`testTextBudgeted` / `projectOutput` 都按行），
 * 源里出现换行转义（`\n`/`\r`）或 dotall（`(?s)` / `(?s:…)`）时**恒 0 命中**——静默 miss
 * 会让模型以为"没有匹配"而不是"这条正则不支持"。返回原因（null = 可用）。
 */
export function judgeRegexMultiline(source: string): string | null {
  if (/\\[nr]|[\r\n]|\(\?s[:)]/.test(source)) {
    return 're: 源含跨行构造（\\n / \\r / (?s)）——本执行面按行求值，跨行匹配恒 0 命中，已结构化拒绝；请改用单行正则或先合行（aggregate/join）';
  }
  return null;
}

/**
 * S3-1（R3）：源是否约束行尾（`$` / `\Z` / `\z`）。这类源遇到超长行时**不能**用
 * "截断 + `\u0000` 哨兵"求值——截断把行中段变成了逻辑行尾，`ERROR\S*$` / `ERROR.$` /
 * `ERROR[^ ]$` 会误命中（R2 的哨兵只救了字面量 + `$`）。此类源遇超长行整行判不匹配。
 * 保守包含已转义的 `\$`（字面量美元符也按敏感处理，只增加跳过面、不制造命中）。
 */
export function isLineEndSensitiveSource(source: string): boolean {
  // 0.6.1 审计 P2：截断点的 NUL 哨兵会**制造**词边界/前瞻起点（`abc\b` 对
  // 1997×x + abcd 被截成 ...abc\0 后误命中）。\b/\B/lookaround 与 $ 同类：
  // 超长行必须整行跳过，不能拿截断结果求值。
  return /[$]|\\[zZ](?![\w])|\\[bB]|\(\?<?[=!]/.test(source);
}

/**
 * 源级静态判定：长度上限 + 嵌套量词/超大重复启发式。
 * 通过返回 null；不通过返回人可读原因（调用方包装为结构化错误）。
 */
export function judgeRegexSource(source: string, limits: RegexBudgetLimits = REGEX_BUDGET): string | null {
  if (source.length > limits.maxSourceLength) {
    return `正则源长度 ${source.length} > ${limits.maxSourceLength}（模型可控正则必须有界）`;
  }
  // 嵌套量词：一个分组（普通/非捕获/命名）整体被 + 或 *（含 {n,m}）再量化。
  // `(x+)+` / `(x*)*` / `(?:ab+)*` / `(a{2,})+` 全部命中。
  // 0.6.0 审查 P3：组内量词检测补上无界 `{n,}`（此前只有 * / +，`(a{2,})+` 漏判）。
  if (/\((?:[^()\\]|\\.)*(?:[*+]|\{\d+,\})[^()]*\)\s*(?:[*+]|\{\d+(?:,\d*)?\})/.test(source)) {
    return '检测到嵌套量词形态（(...+)+ / (...*)* 等）：指数回溯面，拒绝';
  }
  // 连续量词（`a++` / `a**` / `a+*` / `a{2,}+`）——同样是无界回溯的典型写法。
  if (/(?:[*+]|\{\d+(?:,\d*)?\})\s*[*+]/.test(source)) {
    return '检测到连续量词形态（如 a++ / a+* / a{2,}+）：拒绝';
  }
  // 超大重复计数：`a{5000}` / `(ab){2000,}`。
  const rep = /\{\s*(\d+)(?:,\d*)?\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = rep.exec(source)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= limits.maxRepeatCount) {
      return `重复计数 ${n} ≥ ${limits.maxRepeatCount}：一次重复足以放大回溯，拒绝`;
    }
  }
  return null;
}

/**
 * P8-r2：截断哨兵——超出上限的行截断后补一个 `\u0000`。
 *
 * 为什么需要：截断后的行"看起来在截断点结束"，`foo$` 会对一条实际还在继续的行误判命中
 * （实测：2004 字符行中段的 foo + `re:foo$` → 命中）。哨兵让 `$` 不再成立；
 * `\b` 类源同样走这条（哨兵是非词字符，截断点的"词边界"不再冒充行尾/真实边界）。
 * 哨兵不会出现在真实文本里（JSON/文件内容不含 NUL），不会制造命中。
 */
export function truncateRegexInput(line: string, limits: RegexBudgetLimits = REGEX_BUDGET): string {
  return line.length > limits.maxLineLength ? `${line.slice(0, limits.maxLineLength)}\u0000` : line;
}

export interface BudgetedRegex {
  ok: true;
  /** 逐行匹配：先记预算再按截断后的行求值（超限行恒 false，原因由 budget.exceeded 给出）。 */
  test(line: string): boolean;
}

/**
 * 编译一条受预算约束的正则。失败 = 结构化错误（长度/嵌套量词/语法）。
 * 调用方把 `reason` 原样并进 `regex-budget-exceeded:` / `bad-…-regex:` 文案。
 */
export function compileBudgetedRegex(
  source: string,
  flags = '',
  budget: RegexLineBudget = new RegexLineBudget(),
  limits: RegexBudgetLimits = REGEX_BUDGET,
): BudgetedRegex | RegexBudgetFailure {
  // S3-2（R3）：跨行源在逐行求值面上恒 0 命中——结构化拒绝（不静默 miss）。
  const multiline = judgeRegexMultiline(source);
  if (multiline !== null) {
    return { ok: false, code: REGEX_MULTILINE_UNSUPPORTED, reason: `${REGEX_MULTILINE_UNSUPPORTED}: ${multiline}` };
  }
  const judged = judgeRegexSource(source, limits);
  if (judged !== null) {
    return { ok: false, code: REGEX_BUDGET_EXCEEDED, reason: `regex-budget-exceeded: ${judged}` };
  }
  let re: RegExp;
  try {
    re = new RegExp(source, flags);
  } catch (error) {
    return { ok: false, code: REGEX_BUDGET_EXCEEDED, reason: `invalid-regex: ${error instanceof Error ? error.message : String(error)}` };
  }
  // P8-r2：风险源（量化组含 alternation）→ 输入上限压到 maxRiskyLineLength，超限结构化拒绝。
  const risky = isAlternationQuantifiedSource(source);
  // S3-1（R3）：行尾锚点源 → 超长行整行跳过（截断会使行中段冒充行尾，见头注）。
  const endSensitive = isLineEndSensitiveSource(source);
  return {
    ok: true,
    test(line: string): boolean {
      if (!budget.tick()) return false;
      if (risky && line.length > limits.maxRiskyLineLength) {
        budget.reject(`regex-budget-exceeded: 风险源（量化组内含 alternation，如 (a|a)+）单行输入 ${line.length} > ${limits.maxRiskyLineLength}`
          + '——歧义交替使回溯按输入长度指数增长（ReDoS），已结构化拒绝；请收窄正则或先缩短输入（select/head 投影后再匹配）');
        return false;
      }
      if (endSensitive && line.length > limits.maxLineLength) {
        // 只记不杀：该行按不匹配处理，其余行照常求值（调用方把原因并入注记/台账）。
        budget.noteOverlongSkip(`单行输入 ${line.length} > ${limits.maxLineLength} 且源含行尾锚点（$ / \\Z）`
          + '——截断会让行中段冒充行尾（误命中），本行已按不匹配处理；请先缩短输入（head/lines 投影）');
        return false;
      }
      return re.test(truncateRegexInput(line, limits));
    },
  };
}

/**
 * 整段文本的受预算匹配（按行求值；`.test()` 语义 = 任一行命中）。
 * 多行正则（跨行匹配）不支持——**S3-2（R3）起改为结构化拒绝**（`regex-multiline-unsupported`），
 * 不再静默 0 命中。超行数上限 → 结构化失败（调用方 fail-closed，不静默截断结果）。
 * 超长行在源含行尾锚点时按不匹配处理（`overlongSkipped` 计数，见 compileBudgetedRegex）。
 */
export function testTextBudgeted(
  text: string,
  source: string,
  flags = '',
  limits: RegexBudgetLimits = REGEX_BUDGET,
): { ok: true; hit: boolean; overlongSkipped?: number; overlongReason?: string } | RegexBudgetFailure {
  const budget = new RegexLineBudget(limits.maxLinesPerEvaluation);
  const compiled = compileBudgetedRegex(source, flags, budget, limits);
  if (!compiled.ok) return compiled;
  // 行切分与 result-store.countLines 同口径：末尾换行不算空行。
  // 0.6.1 审计 P2：CRLF 文本按 '\n' 切会留下行尾 '\r'，`ERROR$` 等行尾锚点永远不命中
  // （机器验收在 Windows 上恒失败）。切分与去尾都按 CRLF 处理。
  const body = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body === '' ? [] : body.split(/\r?\n/);
  for (const line of lines) {
    if (compiled.test(line)) return { ok: true, hit: true };
  }
  if (budget.exceeded !== null) {
    return { ok: false, code: REGEX_BUDGET_EXCEEDED, reason: `regex-budget-exceeded: ${budget.exceeded}` };
  }
  const skipped = budget.overlongSkipped;
  const reason = budget.overlongReason;
  return skipped > 0
    ? { ok: true, hit: false, overlongSkipped: skipped, ...(reason === null ? {} : { overlongReason: reason }) }
    : { ok: true, hit: false };
}

/** 便捷：源级判定结果的文案（无问题返回 null）。 */
export function regexSourceProblem(source: string, limits: RegexBudgetLimits = REGEX_BUDGET): string | null {
  return judgeRegexSource(source, limits);
}
