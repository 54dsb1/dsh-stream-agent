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
export function parseBatchBody(body: string): ParsedBatch {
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

  let head = TOOL_BATCH_DEFAULTS.defaultHead;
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
    }
    const op: BatchOpSpec = { tool, attrs };
    if (typeof o['select'] === 'string' && o['select'] !== '') op.select = o['select'];
    if (typeof o['head'] === 'number' && Number.isInteger(o['head']) && o['head'] > 0) op.head = o['head'];
    if (typeof o['lines'] === 'string' && /^\d+\s*-\s*\d+$/.test(o['lines'])) op.lines = o['lines'];
    if (o['count'] === true) op.count = true;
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
}

export interface ProjectionResult {
  /** 投影正文（count=true 时是纯数字串）。 */
  text: string;
  /** select 命中行数（无 select 时 = 总行数；投影后计入 head 截断**之前**）。 */
  matched: number;
}

/**
 * 对一段工具输出做投影。行切分口径与 result-store.countLines 一致（末尾换行不算空行）。
 * select：字面子串，或 `re:` 前缀的正则（正则源非法时返回 error，由调用方作 op 失败处理）。
 */
export function projectOutput(text: string, spec: ProjectionSpec, defaultHead: number): ProjectionResult | { error: string } {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  let lines = body === '' ? [] : body.split('\n');
  if (spec.lines !== undefined) {
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(spec.lines);
    if (m !== null) {
      const from = Math.max(1, parseInt(m[1]!, 10));
      const to = parseInt(m[2]!, 10);
      lines = from > to ? [] : lines.slice(from - 1, to);
    }
  }
  let matcher: ((line: string) => boolean) | null = null;
  if (spec.select !== undefined && spec.select !== '') {
    if (spec.select.startsWith('re:')) {
      let re: RegExp;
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
