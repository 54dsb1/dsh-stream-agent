// kernel/result-lifecycle.ts —— 0.5.4（P7b）：结果生命周期分层（纯函数半边）
//
// 内核层纪律（与 compaction.ts / tail-order.ts 同级）：零框架依赖、无 IO、无副作用。
// 历史改写 IO（renderer.rewriteAppendContents）由调用方（loop.ts）在**压缩边界**执行。
//
// ## 语义（plan §3-P7b）
//
// 结果块生命周期：hot（近期，全预览）→ warm（指针+摘要行，既有压缩产物）→ cold（仅指针）。
// 分层**只能在压缩边界重写历史**（前缀不变量的唯一合法重写点：dropAppendHead 重置基线
// 之后、rebase/render 之前）；未压缩请求的历史逐字节不变。
//
// 判定（纯函数）：历史观测结果块（`[tf-stream:observation` 头 + `handle=`）每存活一次
// 压缩边界记一次龄期；存活次数 ≥ coldAfterCompactions → 改写为冷指针行（只留 handle/key
// + tf-peek 取回指引）。原文在 obs store / P5 落盘文件里原样保留，tf-peek 恒可取回。
//
// ## 默认等价（plan 硬要求）
//
// `enabled: false`（默认）= 不做任何分层，行为与 P5 现状**逐字节等价**（默认分层不比
// 现状更激进）。显式 `{ enabled: true }` 才生效；`coldAfterCompactions` 缺省 2。

/** P7b 生效常量（normalize 后的形态）。 */
export interface ResultLifecycleOptions {
  /** 总开关（默认 false）。false = 不分层，历史只在既有压缩边界按现状改写（回退点）。 */
  enabled: boolean;
  /** 结果块存活过多少次压缩边界后降冷（默认 2；最小 1）。 */
  coldAfterCompactions: number;
}

export const RESULT_LIFECYCLE_DEFAULTS: Readonly<ResultLifecycleOptions> = Object.freeze({
  enabled: false,
  coldAfterCompactions: 2,
});

export interface NormalizedResultLifecycle {
  options: ResultLifecycleOptions;
  warnings: string[];
}

/**
 * P7b 配置归一（与 normalizeResultStoreOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。
 */
export function normalizeResultLifecycleOptions(raw: unknown): NormalizedResultLifecycle {
  const warnings: string[] = [];
  const out: ResultLifecycleOptions = { ...RESULT_LIFECYCLE_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) return { options: out, warnings };
    warnings.push(`resultLifecycle 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw as Record<string, unknown>;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`resultLifecycle.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${RESULT_LIFECYCLE_DEFAULTS.enabled} 处理`);
  }
  if (src['coldAfterCompactions'] !== undefined) {
    const v = src['coldAfterCompactions'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 1) out.coldAfterCompactions = v;
    else warnings.push(`resultLifecycle.coldAfterCompactions 必须是 ≥ 1 的整数，实际 ${fmt(v)}；已按默认 ${RESULT_LIFECYCLE_DEFAULTS.coldAfterCompactions} 处理`);
  }
  return { options: out, warnings };
}

// ---------------------------------------------------------------------------
// 冷指针行（cold = 仅指针 + 取回指引）
// ---------------------------------------------------------------------------

/** 冷行标记（写进块头，幂等改写的判据——已冷块不再二次改写，杜绝字节抖动）。 */
export const COLD_RESULT_MARKER = ' cold=1]';

/**
 * 冷指针行（**整行替换原块**，不保留任何预览/正文）：
 * `[tf-stream:observation handle=<h> key=<k> cold=1]（结果已按生命周期降冷：…tf-peek handle="<h>" …取回）`
 * tf-peek 的原文在 obs store / P5 落盘文件里原样保留——降冷只动历史字节，不动原文。
 */
export function coldResultLine(handle: string, key: string, store?: string): string {
  const storePart = store !== undefined && store !== '' ? ` store=${store}` : '';
  return `[tf-stream:observation handle=${handle} key=${key}${storePart}${COLD_RESULT_MARKER}`
    + `（结果已按生命周期降冷：预览不再保留；原文行段用 tf-peek handle="${handle}" from_line=.. to_line=.. 取回）`;
}

/** 已是冷指针行（幂等判据）。 */
export function isColdResultLine(content: string): boolean {
  return content.startsWith('[tf-stream:observation') && content.includes(COLD_RESULT_MARKER);
}

export interface ObservationBlockFields {
  handle: string;
  key: string;
  /** P5 落盘路径（原块带 store= 时保留——冷行仍可 tf-read store 文件取全文）。 */
  store?: string;
}

/**
 * 从历史观测块提取 handle/key（无句柄的观测块不可安全降冷——tf-peek 无取回地址，
 * 返回 null 调用方保持原样）。
 *
 * S3-10：头界与 key 解析不再以**第一个** `]` 截断——key 值（命令签名，如 tf-peek 的
 * symbol/行段签名）可含 `]`。改为：头界取**首行**（块头恒在第一行；单行形态的冷行
 * 描述尾注不含 `]`），key 取 `key=` 之后**贪婪到最后一个 `]`**、再从段尾回推已知的
 * 尾随属性（store/lines/bytes=<token>、cold=1）——属性值均不含空白，回推是确定的。
 */
const TRAILING_ATTR_RE = /\s+(?:store|lines|bytes)=\S+$|\s+cold=1$/;

export function extractObservationFields(content: string): ObservationBlockFields | null {
  if (!content.startsWith('[tf-stream:observation')) return null;
  const nl = content.indexOf('\n');
  const head = nl === -1 ? content : content.slice(0, nl);
  const handle = /\bhandle=([^\s\]]+)/.exec(head)?.[1];
  if (handle === undefined || handle === '') return null;
  // key 值可含空格（命令签名）：取 `key=` 之后到最后一个 `]` 的整段，回推尾随属性
  const keyAt = head.indexOf('key=');
  let key = '';
  if (keyAt !== -1) {
    const rest = head.slice(keyAt + 4);
    const lastBracket = rest.lastIndexOf(']');
    let seg = lastBracket === -1 ? rest : rest.slice(0, lastBracket);
    for (;;) {
      const t = TRAILING_ATTR_RE.exec(seg);
      if (t === null) break;
      seg = seg.slice(0, t.index);
    }
    key = seg.trim();
  }
  const store = /\bstore=([^\s\]]+)/.exec(head)?.[1];
  return store !== undefined ? { handle, key, store } : { handle, key };
}

/**
 * P7b 核心判定（纯函数）：给定追加区的一批块内容与本压缩边界的序号 `seq`，
 * 返回每块的改写结果（null = 保持原样）。`marks` 由调用方持有（handle → 首次存活
 * 记录的压缩序号），跨压缩边界累积。
 *
 * 龄期口径：块首次在压缩边界被看到存活 → 记龄期 1（marks 落 seq）；此后每次再存活
 * 龄期 +1；龄期 ≥ coldAfterCompactions → 冷。冷行幂等（isColdResultLine 直接跳过）。
 * 非观测块 / 无句柄 / 观测摘要块（`[tf-stream:summary`）一律 null——本模块只降冷
 * **结果块**，不碰摘要与其它事实块。
 */
export function lifecycleColdRewrites(
  contents: readonly string[],
  marks: Map<string, number>,
  seq: number,
  coldAfterCompactions: number,
): Array<string | null> {
  const out: Array<string | null> = [];
  for (const content of contents) {
    if (isColdResultLine(content)) {
      out.push(null);
      continue;
    }
    const fields = extractObservationFields(content);
    if (fields === null) {
      out.push(null);
      continue;
    }
    const prev = marks.get(fields.handle);
    const age = prev === undefined ? 1 : seq - prev + 1;
    marks.set(fields.handle, seq);
    if (age >= Math.max(1, coldAfterCompactions)) {
      out.push(coldResultLine(fields.handle, fields.key, fields.store));
    } else {
      out.push(null);
    }
  }
  return out;
}

function fmt(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
