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
//  - 输入按行长度 ≤ 2000 截断后再匹配（防单行超长时的组合爆炸）；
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
   *  此类源的歧义交替使回溯按输入长度指数增长（实测 `(a|a)+$` 对 24 字符 ≈33.8s），
   *  2000 字符输入等于必然卡死——压到 256 字符，超限结构化拒绝（不静默不匹配）。 */
  maxRiskyLineLength: 256,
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

export interface RegexBudgetFailure {
  ok: false;
  code: typeof REGEX_BUDGET_EXCEEDED;
  reason: string;
}

/** 单次评估的行计数窗口（一次 op / 一条命令 / 一个谓词共享一个窗口）。 */
export class RegexLineBudget {
  readonly maxLines: number;
  #used = 0;
  #exceeded: string | null = null;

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
 * 源级静态判定：长度上限 + 嵌套量词/超大重复启发式。
 * 通过返回 null；不通过返回人可读原因（调用方包装为结构化错误）。
 */
export function judgeRegexSource(source: string, limits: RegexBudgetLimits = REGEX_BUDGET): string | null {
  if (source.length > limits.maxSourceLength) {
    return `正则源长度 ${source.length} > ${limits.maxSourceLength}（模型可控正则必须有界）`;
  }
  // 嵌套量词：一个分组（普通/非捕获/命名）整体被 + 或 *（含 {n,m}）再量化。
  // `(x+)+` / `(x*)*` / `(?:ab+)*` / `(a{2,})+` 全部命中。
  if (/\((?:[^()\\]|\\.)*[*+][^()]*\)\s*(?:[*+]|\{\d+(?:,\d*)?\})/.test(source)) {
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
  return {
    ok: true,
    test(line: string): boolean {
      if (!budget.tick()) return false;
      if (risky && line.length > limits.maxRiskyLineLength) {
        budget.reject(`regex-budget-exceeded: 风险源（量化组内含 alternation，如 (a|a)+）单行输入 ${line.length} > ${limits.maxRiskyLineLength}`
          + '——歧义交替使回溯按输入长度指数增长（ReDoS），已结构化拒绝；请收窄正则或先缩短输入（select/head 投影后再匹配）');
        return false;
      }
      return re.test(truncateRegexInput(line, limits));
    },
  };
}

/**
 * 整段文本的受预算匹配（按行求值；`.test()` 语义 = 任一行命中）。
 * 多行正则（跨行匹配）不支持——按行是"输入行长度 ≤ 2000"这条预算的直接落点。
 * 超行数上限 → 结构化失败（调用方 fail-closed，不静默截断结果）。
 */
export function testTextBudgeted(
  text: string,
  source: string,
  flags = '',
  limits: RegexBudgetLimits = REGEX_BUDGET,
): { ok: true; hit: boolean } | RegexBudgetFailure {
  const budget = new RegexLineBudget(limits.maxLinesPerEvaluation);
  const compiled = compileBudgetedRegex(source, flags, budget, limits);
  if (!compiled.ok) return compiled;
  // 行切分与 result-store.countLines 同口径：末尾换行不算空行。
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body === '' ? [] : body.split('\n');
  for (const line of lines) {
    if (compiled.test(line)) return { ok: true, hit: true };
  }
  if (budget.exceeded !== null) {
    return { ok: false, code: REGEX_BUDGET_EXCEEDED, reason: `regex-budget-exceeded: ${budget.exceeded}` };
  }
  return { ok: true, hit: false };
}

/** 便捷：源级判定结果的文案（无问题返回 null）。 */
export function regexSourceProblem(source: string, limits: RegexBudgetLimits = REGEX_BUDGET): string | null {
  return judgeRegexSource(source, limits);
}
