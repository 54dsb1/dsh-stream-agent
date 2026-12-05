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
//
// ## 双账本口径（H2-⑧③，文档化）
//
// 「客户端完整历史」与「模型视图」自本模块起是两个刻意分离的账本：
//  - 客户端完整历史 = policyLog / obs 台账 / P5 落盘文件 / DriverRecord——**永不因降冷
//    丢失任何事实**：原文在 obs store / 落盘文件里原样保留，台账逐条可复算；
//  - 模型视图 = 追加区（请求装配面）——降冷只改写这里的字节（占位行 + 取回指引），
//    是前缀不变量下唯一合法的压缩边界改写。
// 二者的一致性由句柄保证：模型视图里的占位行 handle/path/sha 都能从完整历史侧复核
// （tf-peek / tf-verify / 台账），账本与 wire 不脱节（不变量 4）。

/** P7b 生效常量（normalize 后的形态）。 */
export interface ResultLifecycleOptions {
  /** 总开关（默认 false）。false = 不分层，历史只在既有压缩边界按现状改写（回退点）。 */
  enabled: boolean;
  /** 结果块存活过多少次压缩边界后降冷（默认 2；最小 1）。 */
  coldAfterCompactions: number;
  /**
   * 0.5.4-P8 批次二（H2-⑧）：clear_at_least 摊销阈值（默认 2000 字符；0 = 现状逐次清理）。
   * 压缩边界触发生命周期清理时，若本批可清字节 < 阈值 → **整批推迟**到下一压缩边界
   * （避免「每次清一点 → 缓存反复失效」——每降冷一块都是一次历史改写，前缀缓存写成本
   * 摊不下来）。龄期判定照常推进（推迟不冻结龄期），阈值达到后一次清够。
   */
  minClearChars: number;
}

export const RESULT_LIFECYCLE_DEFAULTS: Readonly<ResultLifecycleOptions> = Object.freeze({
  enabled: false,
  coldAfterCompactions: 2,
  minClearChars: 2000,
});

/**
 * S3-3（P8-r1）：单块降冷的最小字节收益。占位行可能比原块还长（短观测块）——那类块
 * 降冷是**负收益**（历史字节反涨、renderer 的 savedChars 变负），必须跳过（调用方记
 * ledger skipped-too-short）。
 */
export const COLD_MIN_GAIN_CHARS = 64;

/** 单块降冷收益（原块长 − 占位行长；可为负）。 */
export function coldRewriteGain(before: string, after: string): number {
  return before.length - after.length;
}

/** 是否值得降冷（收益 ≥ 余量）；不值得的块一律保持原样。 */
export function isColdGainWorthwhile(before: string, after: string, minGain = COLD_MIN_GAIN_CHARS): boolean {
  return coldRewriteGain(before, after) >= minGain;
}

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
  if (src['minClearChars'] !== undefined) {
    const v = src['minClearChars'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) out.minClearChars = v;
    else warnings.push(`resultLifecycle.minClearChars 必须是 ≥ 0 的整数，实际 ${fmt(v)}；已按默认 ${RESULT_LIFECYCLE_DEFAULTS.minClearChars} 处理`);
  }
  return { options: out, warnings };
}

// ---------------------------------------------------------------------------
// 冷指针行（cold = 仅指针 + 取回指引）
// ---------------------------------------------------------------------------

/**
 * 0.5.4-P8 批次二（H2-⑧）：占位行协议化——降冷/清除后的占位行统一为
 * `[cleared tool-result handle=… path=… sha=…（可用 tf-peek 取回原文）]`
 * （对齐 Anthropic context editing 语义：模型知道被清了什么、如何恢复）。
 * sha = 被清原文的内容指纹（sha256 前 16 位），path = 该结果关联的文件路径（可得时）。
 * 旧格式标记（cold=1）保留识别——跨版本 resume 的历史块仍按已冷幂等跳过。
 */
export const COLD_RESULT_MARKER = ' cold=1]';
export const CLEARED_RESULT_MARKER = '[cleared tool-result';

/** 冷指针行（**整行替换原块**，不保留任何预览/正文）。meta.path / meta.sha 可得时写入——
 * 模型可用 tf-verify path=.. sha=.. 校验后再决定是否重读（H2-⑥ 联动）。 */
export function coldResultLine(
  handle: string,
  meta: { path?: string; sha?: string; key?: string; store?: string },
): string {
  const parts = [`handle=${handle}`];
  if (meta.path !== undefined && meta.path !== '') parts.push(`path=${meta.path}`);
  if (meta.sha !== undefined && meta.sha !== '') parts.push(`sha=${meta.sha}`);
  if (meta.key !== undefined && meta.key !== '') parts.push(`key=${meta.key}`);
  if (meta.store !== undefined && meta.store !== '') parts.push(`store=${meta.store}`);
  return `${CLEARED_RESULT_MARKER} ${parts.join(' ')}（可用 tf-peek handle="${handle}" 取回原文）]`;
}

/** 已是冷指针行 / 清除占位行（幂等判据——不再二次改写，杜绝字节抖动）。 */
export function isColdResultLine(content: string): boolean {
  if (content.startsWith(CLEARED_RESULT_MARKER)) return true;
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
 * 返回 null 调用方保持原样）。同时识别清除占位行（`[cleared tool-result`，H2-⑧）。
 *
 * S3-10：头界与 key 解析不再以**第一个** `]` 截断——key 值（命令签名，如 tf-peek 的
 * symbol/行段签名）可含 `]`。改为：头界取**首行**（块头恒在第一行；单行形态的冷行
 * 描述尾注不含 `]`），key 取 `key=` 之后**贪婪到最后一个 `]`**、再从段尾回推已知的
 * 尾随属性（store/lines/bytes=<token>、cold=1）——属性值均不含空白，回推是确定的。
 */
const TRAILING_ATTR_RE = /\s+(?:store|lines|bytes)=\S+$|\s+cold=1$|\s*（可用 tf-peek handle=\S+ 取回原文）$/;

export function extractObservationFields(content: string): ObservationBlockFields | null {
  if (!content.startsWith('[tf-stream:observation') && !content.startsWith(CLEARED_RESULT_MARKER)) return null;
  const nl = content.indexOf('\n');
  let head = (nl === -1 ? content : content.slice(0, nl));
  // 清除占位行（H2-⑧）：尾注 `（可用 tf-peek handle="..." 取回原文）` 与属性值之间无空白
  // 分隔——剥掉尾注文本但**保留终结 `]`**（S3-10 的头界/回推启发式依赖它），再解析属性
  //（否则 store= 的 `[^\s\]]+` 会把 `（可用` 一起吞进来）。
  if (content.startsWith(CLEARED_RESULT_MARKER)) {
    head = head.replace(/\s*（可用 tf-peek handle=[^ ]+ 取回原文）\]$/, ']');
  }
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
  opts: { resolveMeta?: (handle: string) => { path?: string; sha?: string } | undefined } = {},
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
    // 只记**首次**存活序号：每次边界都覆盖会让龄期恒为 2，coldAfterCompactions>2 永不触发。
    if (prev === undefined) marks.set(fields.handle, seq);
    if (age >= Math.max(1, coldAfterCompactions)) {
      // H2-⑧：占位行协议化——path/sha 由调用方按句柄解析（obs 绑定 + 内容指纹），
      // 模型可用 tf-verify 校验后再决定是否重读（H2-⑥ 联动）；解析失败时字段缺省。
      const meta = opts.resolveMeta?.(fields.handle);
      out.push(coldResultLine(fields.handle, {
        path: meta?.path,
        sha: meta?.sha,
        key: fields.key !== '' ? fields.key : undefined,
        store: fields.store,
      }));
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
