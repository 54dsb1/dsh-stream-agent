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

import { compileBudgetedRegex, judgeRegexSource, RegexLineBudget } from './regex-budget.ts';

/** tf-batch 生效常量（normalize 后的形态；loop.ts 只读不写）。 */
export interface ToolBatchOptions {
  /** 总开关（默认 true）。false = tf-batch 命令级失败并给出明确出路（回退点）。 */
  enabled: boolean;
  /** 单条 tf-batch 的 ops 数上限（默认 16）。超限整条拒绝（结构化失败，不静默截断）。 */
  maxOps: number;
  /** 单个 forEach 展开的文件数上限（默认 64）。超限该 op 报 inline 错误，其余照常。 */
  maxItems: number;
  /** 逐操作投影的默认 head（前 N 行；默认 40）。 */
  defaultHead: number;
}

export const TOOL_BATCH_DEFAULTS: Readonly<ToolBatchOptions> = Object.freeze({
  enabled: true,
  maxOps: 16,
  maxItems: 64,
  defaultHead: 40,
});

/** 只读族白名单：写类与 barrier 类一律不进批（plan §3-P6，硬约束）。 */
export const BATCHABLE_TOOLS: readonly string[] = Object.freeze(['tf-read', 'tf-grep', 'tf-glob', 'tf-call']);

/** 非 batchable 工具的 inline 错误文案（"该 op 报 inline 错误，其余照常"的那一半）。 */
export function nonBatchableReason(tool: string): string {
  return `non-readonly-tool: ${tool} 不是只读族（tf-batch 只收 tf-read / tf-grep / tf-glob / tf-call 只读族）；`
    + '写类走 tf-write/tf-edit/tf-append（delayed，不进批），命令类（tf-bash / tf-code / tf-ask）单独声明。';
}

// ---------------------------------------------------------------------------
// body 解析（正文 JSON → ops 规格）
// ---------------------------------------------------------------------------

/** 单个 op 的声明规格（JSON 键已归一；attrs 只保留宿主映射需要的键）。 */
export interface BatchOpSpec {
  tool: string;
  /** tf-read：path / offset / limit；tf-grep：pattern / path / include；tf-glob：pattern / path。 */
  attrs: Record<string, string>;
  /** tf-call：宿主工具名与参数对象（body 是 JSON 对象，不再是字符串）。 */
  callName?: string;
  callArgs?: Record<string, unknown>;
  select?: string;
  head?: number;
  lines?: string;
  count?: boolean;
  /** 0.5.4-P8（H2-⑤）：单行纯表达式过滤（line.contains/startsWith/matches 三种原子与/或组合）。 */
  where?: string;
  /** 0.5.4-P8（H2-⑤）：聚合输出（count / csv / json / join:分隔符）。 */
  aggregate?: string;
  forEach?: { glob: string; path?: string };
}

export type ParsedBatch =
  | { ok: true; ops: BatchOpSpec[]; head: number }
  | { ok: false; error: string };

const OP_TOOL_KEYS = ['path', 'pattern', 'include', 'offset', 'limit'] as const;

/**
 * 解析 tf-batch body（JSON）。失败返回结构化 error（调用方走结构化错误块，不静默）。
 * 宽容项：ops 元素的未知键忽略（与协议属性"未知降级丢弃"同纪律）；tool 缺失/非白名单
 * 不是解析失败——它是**逐操作**的 inline 错误（其余操作照常），由调用方判。
 */
export function parseBatchBody(body: string, defaultHead = TOOL_BATCH_DEFAULTS.defaultHead): ParsedBatch {
  const trimmed = body.trim();
  if (trimmed === '') return { ok: false, error: 'body 为空：tf-batch 正文必须是 JSON 对象（含非空 ops 数组）' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, error: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}（核对引号转义）` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'body 必须是 JSON 对象（{"ops":[...]}），不是数组或标量' };
  }
  const src = parsed as Record<string, unknown>;
  const rawOps = src['ops'];
  if (rawOps === undefined || rawOps === null) return { ok: false, error: '缺少 ops 数组（{"ops":[{"tool":"tf-read","path":"a.ts"}]}）' };
  if (!Array.isArray(rawOps)) return { ok: false, error: 'ops 必须是数组' };
  if (rawOps.length === 0) return { ok: false, error: 'ops 不能为空数组（一次批量至少声明 1 个操作）' };

  let head = Number.isSafeInteger(defaultHead) && defaultHead > 0 ? defaultHead : TOOL_BATCH_DEFAULTS.defaultHead;
  if (src['head'] !== undefined) {
    const h = src['head'];
    if (typeof h === 'number' && Number.isInteger(h) && h > 0) head = h;
    // 非法 head 不拒整条：逐操作投影回落默认值（与协议属性降级同纪律），但 op 显式 head 为非法值时同样回落。
  }

  const ops: BatchOpSpec[] = [];
  for (let i = 0; i < rawOps.length; i++) {
    const raw = rawOps[i];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `ops[${i}] 必须是对象` };
    }
    const o = raw as Record<string, unknown>;
    const tool = typeof o['tool'] === 'string' ? o['tool'].trim() : '';
    const attrs: Record<string, string> = {};
    for (const key of OP_TOOL_KEYS) {
      const v = o[key];
      if (typeof v === 'string' && v !== '') attrs[key] = v;
      else if ((key === 'offset' || key === 'limit') && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
        attrs[key] = String(v);
      }
    }
    const op: BatchOpSpec = { tool, attrs };
    if (typeof o['select'] === 'string' && o['select'] !== '') op.select = o['select'];
    if (typeof o['head'] === 'number' && Number.isInteger(o['head']) && o['head'] > 0) op.head = o['head'];
    if (typeof o['lines'] === 'string' && /^\d+\s*-\s*\d+$/.test(o['lines'])) op.lines = o['lines'];
    if (o['count'] === true) op.count = true;
    // 0.5.4-P8（H2-⑤）：where / aggregate 进 op 规格。where 在解析期静态验证（非法即整条
    // 拒绝——结构化 error，不静默）；aggregate 的合法性在投影期判定（与 select 的 re: 同口径）。
    if (typeof o['where'] === 'string' && o['where'].trim() !== '') {
      const where = parseWhereExpr(o['where']);
      if (!where.ok) return { ok: false, error: `bad-where-expr (ops[${i}]): ${where.error}` };
      op.where = o['where'].trim();
    }
    if (typeof o['aggregate'] === 'string' && o['aggregate'] !== '') op.aggregate = o['aggregate'];
    if (tool === 'tf-call') {
      const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
      if (name !== '') op.callName = name;
      const args = o['args'] ?? o['arguments'];
      if (args !== undefined && args !== null && typeof args === 'object' && !Array.isArray(args)) {
        op.callArgs = args as Record<string, unknown>;
      }
    }
    if (o['forEach'] !== undefined && o['forEach'] !== null && typeof o['forEach'] === 'object' && !Array.isArray(o['forEach'])) {
      const fe = o['forEach'] as Record<string, unknown>;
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

export interface ProjectionSpec {
  select?: string;
  head?: number;
  lines?: string;
  count?: boolean;
  /** 0.5.4-P8（H2-⑤）：单行纯表达式过滤（静态验证的表达式，见 parseWhereExpr）。 */
  where?: string;
  /** 0.5.4-P8（H2-⑤）：聚合输出——`count`（=count 别名）/ `join:<分隔符>` / `csv` / `json`。 */
  aggregate?: string;
}

export interface ProjectionResult {
  /** 投影正文（count=true 或聚合形态时不是逐行列表）。 */
  text: string;
  /** select 命中行数（无 select 时 = 总行数；投影后计入 head 截断**之前**）。 */
  matched: number;
}

// ---------------------------------------------------------------------------
// H2-⑤：where 单行纯表达式（静态验证的解析器；无循环、无赋值、无任意代码）
// ---------------------------------------------------------------------------

/** where 表达式的解析结果：ok=true 给出可直接调用的谓词；ok=false 给出结构化错误。 */
export type WhereParse =
  | {
    ok: true;
    test: (line: string) => boolean;
    /** S2-14：本表达式的正则求值预算耗尽原因（null = 未耗尽）。调用方在过滤后检查，
     *  非 null → 结构化失败（不静默截断结果集）。 */
    exhausted: () => string | null;
  }
  | { ok: false; error: string };

/**
 * where 表达式（0.5.4-P8 H2-⑤）——**解析期静态验证**的纯表达式过滤器。
 *
 * 只允许三种原子形式与/或组合（无括号、无循环、无赋值、无函数定义、无任意代码）：
 *   line.contains("子串")        —— 字面子串（引号可省：line.contains(ERROR)）
 *   line.startsWith("前缀")      —— 字面前缀
 *   line.matches(re:正则)        —— re: 前缀正则（正则源非法 = 结构化错误）
 * 组合词：`&&` / `and`、`||` / `or`（大小写不敏感）；优先级 and > or，与主流语言一致。
 * 任何不符合上述文法的输入（括号组合、赋值、分号、未知函数、循环……）一律解析失败，
 * 返回结构化 error——绝不 eval、绝不静默放行。
 */
export function parseWhereExpr(expr: string): WhereParse {
  const src = expr.trim();
  if (src === '') return { ok: false, error: 'where 表达式为空' };
  // 引号感知 tokenizer：产出 ATOM 原子串与操作符（&& / ||）序列。
  const tokens: Array<{ kind: 'atom'; text: string } | { kind: 'op'; op: '&&' | '||' }> = [];
  let i = 0;
  while (i < src.length) {
    // 跳过空白
    while (i < src.length && /\s/.test(src[i]!)) i += 1;
    if (i >= src.length) break;
    if (src.startsWith('&&', i)) { tokens.push({ kind: 'op', op: '&&' }); i += 2; continue; }
    if (src.startsWith('||', i)) { tokens.push({ kind: 'op', op: '||' }); i += 2; continue; }
    // 词面 and / or（大小写不敏感；必须独立成词——两侧是空白或端点）
    const rest = src.slice(i);
    const wordOp = /^(and|or)(?=[\s(]|$)/i.exec(rest);
    if (wordOp !== null && i > 0 && /\s/.test(src[i - 1]!)) {
      tokens.push({ kind: 'op', op: wordOp[1]!.toLowerCase() === 'and' ? '&&' : '||' });
      i += wordOp[1]!.length;
      continue;
    }
    if (!rest.startsWith('line.')) {
      return { ok: false, error: `非法片段「${rest.slice(0, 24)}」：只允许 line.contains(...) / line.startsWith(...) / line.matches(re:...) 三种原子与 && / || 组合` };
    }
    // 原子读取：到**配对的**右括号为止（S3-9：非引号内的括号也要按深度跳过——`line.matches(re:^(a|b)$)`
    // 此前会在 `re:` 原子内部的 `)` 处截断，原子变成 `re:^(a|b`，合法正则反被判非法）。
    // 引号内任意内容（含括号）原样保留；反斜杠转义跳过下一个字符（正则/字符串里都适用）。
    const open = src.indexOf('(', i);
    if (open === -1) return { ok: false, error: '原子缺少左括号：line.xxx(...)' };
    let j = open + 1;
    let inQuote: string | null = null;
    let depth = 1;
    for (;;) {
      if (j >= src.length) return { ok: false, error: '原子缺少右括号（引号感知扫描到结尾仍未闭合）' };
      const c = src[j]!;
      if (inQuote !== null) {
        if (c === '\\') { j += 2; continue; }
        if (c === inQuote) inQuote = null;
        j += 1;
        continue;
      }
      if (c === '\\') { j += 2; continue; }
      if (c === '"' || c === '\'') { inQuote = c; j += 1; continue; }
      if (c === '(') { depth += 1; j += 1; continue; }
      if (c === ')') {
        depth -= 1;
        j += 1;
        if (depth === 0) break;
        continue;
      }
      j += 1;
    }
    tokens.push({ kind: 'atom', text: src.slice(i, j) });
    i = j;
  }
  if (tokens.length === 0) return { ok: false, error: 'where 表达式不含任何原子' };
  // 相邻两个原子之间必须有操作符；首尾不得是操作符；两个操作符不得相邻。
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === 'op') {
      if (k === 0 || k === tokens.length - 1) return { ok: false, error: '操作符不能出现在表达式首尾' };
      if (tokens[k - 1]!.kind === 'op' || tokens[k + 1]!.kind === 'op') return { ok: false, error: '操作符相邻（缺原子）' };
    }
  }
  // 编译原子 → 谓词（非法原子/非法正则 = 结构化错误，绝不 eval）
  // S2-14：where 里的 `re:` 也是模型可控正则——统一过预算（源长/嵌套量词/行截断/总行数），
  // 一个表达式的所有原子共享同一行计数窗口。
  const regexBudget = new RegexLineBudget();
  const compileAtom = (atom: string): { ok: true; test: (line: string) => boolean } | { ok: false; error: string } => {
    const m = /^line\.(contains|startsWith|matches)\(([\s\S]*)\)$/.exec(atom);
    if (m === null) return { ok: false, error: `非法原子「${atom.slice(0, 40)}」：只允许 line.contains / line.startsWith / line.matches` };
    const fn = m[1]!;
    const rawArg = m[2]!.trim();
    const unquote = (s: string): { quoted: boolean; value: string } => {
      if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('\'') && s.endsWith('\'')))) {
        return { quoted: true, value: s.slice(1, -1).replace(/\\(["'\\])/g, '$1') };
      }
      return { quoted: false, value: s };
    };
    if (fn === 'matches') {
      const { value } = unquote(rawArg);
      if (!value.startsWith('re:')) return { ok: false, error: `line.matches 参数必须以 re: 前缀开头（实际「${value.slice(0, 24)}」）` };
      const compiled = compileBudgetedRegex(value.slice(3), '', regexBudget);
      if (!compiled.ok) {
        return { ok: false, error: compiled.reason.startsWith('invalid-regex') ? `bad-where-regex: ${compiled.reason.slice('invalid-regex: '.length)}` : compiled.reason };
      }
      return { ok: true, test: compiled.test };
    }
    const { value } = unquote(rawArg);
    if (value === '') return { ok: false, error: `line.${fn} 参数不能为空` };
    if (fn === 'contains') return { ok: true, test: (line) => line.includes(value) };
    return { ok: true, test: (line) => line.startsWith(value) };
  };
  const atoms: Array<(line: string) => boolean> = [];
  for (const t of tokens) {
    if (t.kind !== 'atom') continue;
    const compiled = compileAtom(t.text);
    if (!compiled.ok) return compiled;
    atoms.push(compiled.test);
  }
  // 求值树：and 优先于 or（左结合）。op 序列夹在原子之间。
  const ops: Array<'&&' | '||'> = tokens.filter((t): t is { kind: 'op'; op: '&&' | '||' } => t.kind === 'op').map((t) => t.op);
  const evalGroup = (start: number, end: number): ((line: string) => boolean) => {
    // [start, end) 原子区间全为 &&
    return (line) => {
      for (let k = start; k < end; k++) if (!atoms[k]!(line)) return false;
      return true;
    };
  };
  const orGroups: Array<(line: string) => boolean> = [];
  let groupStart = 0;
  for (let k = 0; k < ops.length; k++) {
    if (ops[k] === '||') {
      orGroups.push(evalGroup(groupStart, k + 1));
      groupStart = k + 1;
    }
  }
  orGroups.push(evalGroup(groupStart, atoms.length));
  return {
    ok: true,
    test: (line) => orGroups.some((g) => g(line)),
    // S2-14：预算耗尽 → 结构化失败（由 projectOutput / 调用方检查；不静默当作未命中）。
    exhausted: () => regexBudget.exceeded,
  };
}

// ---------------------------------------------------------------------------
// H2-⑤：aggregate 聚合输出（count / csv / json / join:分隔符）
// ---------------------------------------------------------------------------

/**
 * 把命中行组织为聚合输出（而非逐行列表）。合法取值：
 *  - `count`      —— count 的别名（行数）；
 *  - `join:<sep>` —— 命中行用分隔符连接（sep 可为空串 = 直接拼接）；
 *  - `csv`        —— 每个命中行作为一个 CSV 字段行（RFC 4180 引号转义，一行一字段）；
 *  - `json`       —— 命中行的 JSON 字符串数组。
 * 非法取值 → 结构化 error（不静默回退）。
 */
export function applyAggregate(lines: readonly string[], aggregate: string): { text: string } | { error: string } {
  if (aggregate === 'count') return { text: String(lines.length) };
  if (aggregate === 'csv') {
    return { text: lines.map((l) => `"${l.replace(/"/g, '""')}"`).join('\n') };
  }
  if (aggregate === 'json') {
    return { text: JSON.stringify([...lines]) };
  }
  if (aggregate.startsWith('join:')) {
    return { text: lines.join(aggregate.slice(5)) };
  }
  return { error: `bad-aggregate: "${aggregate.slice(0, 24)}"（只允许 count / csv / json / join:<分隔符>）` };
}

/**
 * 对一段工具输出做投影。行切分口径与 result-store.countLines 一致（末尾换行不算空行）。
 * select：字面子串，或 `re:` 前缀的正则（正则源非法时返回 error，由调用方作 op 失败处理）。
 * 0.5.4-P8（H2-⑤）：次序固定 **lines → where → select → head → aggregate**——
 * where 在 select 之前（先按表达式收窄行集，select 再按子串/正则过滤），aggregate 在
 * head 之后（截断后的行集整体聚合成一份输出，不再是逐行列表）。
 */
export function projectOutput(text: string, spec: ProjectionSpec, defaultHead: number): ProjectionResult | { error: string } {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  // S2-4（R3）：按 `\n` 切行后**剥掉行尾 `\r`**（与 kernel/state.ts 的 splitLines 同口径）。
  // 此前只剥末尾 `\n`：Windows 文件（CRLF）每行都带 `\r`，`re:TODO$` 恒 0 命中、
  // 投影正文里也残留 `\r`——win32 与 linux 行为不一致。
  let lines = body === '' ? [] : body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (spec.lines !== undefined) {
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(spec.lines);
    if (m !== null) {
      const from = Math.max(1, parseInt(m[1]!, 10));
      const to = parseInt(m[2]!, 10);
      lines = from > to ? [] : lines.slice(from - 1, to);
    }
  }
  if (spec.where !== undefined && spec.where !== '') {
    const where = parseWhereExpr(spec.where);
    if (!where.ok) return { error: `bad-where-expr: ${where.error}` };
    lines = lines.filter(where.test);
    const exhausted = where.exhausted();
    if (exhausted !== null) return { error: `regex-budget-exceeded: where ${exhausted}（按结构化失败处理，不静默截断结果）` };
  }
  let matcher: ((line: string) => boolean) | null = null;
  let selectBudget: RegexLineBudget | null = null;
  if (spec.select !== undefined && spec.select !== '') {
    if (spec.select.startsWith('re:')) {
      // S2-14：select 的正则同样过预算（源长/嵌套量词/行截断/总行数上限）。
      selectBudget = new RegexLineBudget();
      const compiled = compileBudgetedRegex(spec.select.slice(3), '', selectBudget);
      if (!compiled.ok) return { error: compiled.reason.startsWith('invalid-regex') ? `bad-select-regex: ${compiled.reason}` : compiled.reason };
      matcher = compiled.test;
    } else {
      const needle = spec.select;
      matcher = (line) => line.includes(needle);
    }
  }
  if (matcher !== null) lines = lines.filter(matcher);
  if (selectBudget !== null && selectBudget.exceeded !== null) {
    return { error: `regex-budget-exceeded: select ${selectBudget.exceeded}（按结构化失败处理，不静默截断结果）` };
  }
  // S3-1（R3）：超长行 + 行尾锚点源 → 该行按不匹配处理并给出原因（不静默）。
  const overlongNote = selectBudget !== null && selectBudget.overlongSkipped > 0
    ? `\n（注：另有 ${selectBudget.overlongSkipped} 行超长未参与正则判定——${selectBudget.overlongReason ?? '行尾锚点在截断输入上不可判定'}）`
    : '';
  const matched = lines.length;
  if (spec.count === true) return { text: String(matched), matched };
  const headN = spec.head !== undefined && spec.head > 0 ? spec.head : (Number.isInteger(defaultHead) && defaultHead > 0 ? defaultHead : TOOL_BATCH_DEFAULTS.defaultHead);
  if (lines.length > headN) lines = lines.slice(0, headN);
  // 0.5.4-P8（H2-⑤）：aggregate 在 head 之后（对截断后的行集聚合）。
  if (spec.aggregate !== undefined && spec.aggregate !== '') {
    const agg = applyAggregate(lines, spec.aggregate);
    if ('error' in agg) return agg;
    return { text: agg.text, matched };
  }
  return { text: `${lines.join('\n')}${overlongNote}`, matched };
}

// ---------------------------------------------------------------------------
// P7c：单命令投影配置归一 + 属性 → 投影规格（tf-read / tf-peek 的 select/head/count）
// ---------------------------------------------------------------------------

/** P7c 生效常量（normalize 后的形态）。 */
export interface ProjectionOptions {
  /** 总开关（默认 true）。false = 投影属性被忽略、行为与 P6 后现状逐字节一致（回退点）。 */
  enabled: boolean;
}

export const PROJECTION_DEFAULTS: Readonly<ProjectionOptions> = Object.freeze({ enabled: true });

export interface NormalizedProjection {
  options: ProjectionOptions;
  warnings: string[];
}

/**
 * P7c 配置归一（与 normalizeToolBatchOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。
 * 接受 `projection: { enabled: boolean }`；`false` 是显式关断的简写；其余非法形态回默认。
 */
export function normalizeProjectionOptions(raw: unknown): NormalizedProjection {
  const warnings: string[] = [];
  const out: ProjectionOptions = { ...PROJECTION_DEFAULTS };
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
  const enabled = (raw as Record<string, unknown>)['enabled'];
  if (enabled === undefined) return { options: out, warnings };
  if (typeof enabled === 'boolean') out.enabled = enabled;
  else warnings.push(`projection.enabled 必须是布尔值，实际 ${fmt(enabled)}；已按默认 ${PROJECTION_DEFAULTS.enabled} 处理`);
  return { options: out, warnings };
}

export interface ProjectionAttrsResult {
  /** 属性解析出的投影规格；null = 无投影属性（或开关关 → 属性忽略）。 */
  spec: ProjectionSpec | null;
  /** 非法 `re:` 正则的结构化错误（调用方作命令级失败处理，失败可见）；无错误为 null。 */
  error: string | null;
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
export function projectionSpecFromAttrs(attrs: Readonly<Record<string, string>>, enabled: boolean): ProjectionAttrsResult {
  if (!enabled) return { spec: null, error: null };
  const spec: ProjectionSpec = {};
  const select = attrs['select'];
  if (typeof select === 'string' && select !== '') {
    if (select.startsWith('re:')) {
      // S2-14：源级预算在**解析期**就判（长度/嵌套量词），与执行期同一函数。
      const judged = judgeRegexSource(select.slice(3));
      if (judged !== null) return { spec: null, error: `regex-budget-exceeded: ${judged}` };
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
  // 0.5.4-P8（H2-⑤）：where / aggregate 属性（两面同步：tf-batch op 与 tf-read/tf-peek 属性
  // 共用同一投影规格）。where 解析期静态验证——非法表达式立即结构化失败（不静默）。
  const where = attrs['where'];
  if (typeof where === 'string' && where.trim() !== '') {
    const parsed = parseWhereExpr(where);
    if (!parsed.ok) return { spec: null, error: `bad-where-expr: ${parsed.error}` };
    spec.where = where.trim();
  }
  const aggregate = attrs['aggregate'];
  if (typeof aggregate === 'string' && aggregate !== '') spec.aggregate = aggregate;
  const hasAny = spec.select !== undefined || spec.head !== undefined || spec.lines !== undefined
    || spec.count === true || spec.where !== undefined || spec.aggregate !== undefined;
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
const GLOB_META: ReadonlySet<string> = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']);

export function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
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

/**
 * 0.6.1 审计 P2：线性 glob 匹配（DP + memo）。
 *
 * `globToRegExp` 把每个 `**` 译成 `.*`，多个 `**` 会形成连续 `.*` 的锚定回溯：
 * `'**a'.repeat(13)+'Z'` 对 26 字符输入实测 1.1s，再加几段就是分钟级；而 forEach.glob
 * 来自模型 JSON，不经过 regex-budget。这里按字符 DP 求值，最坏 O(len(pattern)·len(path))。
 * 语义与 globToRegExp 一致：`**` 跨任意字符（含 `/`），`**\/` 匹配 0 层或多层目录，
 * `*` 不跨 `/`，`?` 匹配单个非 `/` 字符。
 */
export function globMatch(pattern: string, path: string): boolean {
  const memo = new Map<number, boolean>();
  const pLen = pattern.length;
  const sLen = path.length;
  const rec = (i: number, j: number): boolean => {
    if (i === pLen) return j === sLen;
    const key = i * (sLen + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let out = false;
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          // **/：0 层目录，或吃掉任意字符（含 '/'）后继续
          out = rec(i + 3, j) || (j < sLen && rec(i, j + 1));
        } else {
          out = rec(i + 2, j) || (j < sLen && rec(i, j + 1));
        }
      } else {
        out = rec(i + 1, j) || (j < sLen && path[j] !== '/' && rec(i, j + 1));
      }
    } else if (c === '?') {
      out = j < sLen && path[j] !== '/' && rec(i + 1, j + 1);
    } else {
      out = j < sLen && path[j] === c && rec(i + 1, j + 1);
    }
    memo.set(key, out);
    return out;
  };
  return rec(0, 0);
}

// ---------------------------------------------------------------------------
// 配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警，不抛错不静默）
// ---------------------------------------------------------------------------

export interface NormalizedToolBatch {
  options: ToolBatchOptions;
  warnings: string[];
}

export function normalizeToolBatchOptions(raw: unknown): NormalizedToolBatch {
  const warnings: string[] = [];
  const out: ToolBatchOptions = { ...TOOL_BATCH_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) {
      out.enabled = false;
      return { options: out, warnings };
    }
    warnings.push(`toolBatch 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw as Record<string, unknown>;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`toolBatch.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${TOOL_BATCH_DEFAULTS.enabled} 处理`);
  }
  const takeInt = (key: 'maxOps' | 'maxItems' | 'defaultHead', min: number): void => {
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

function fmt(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
