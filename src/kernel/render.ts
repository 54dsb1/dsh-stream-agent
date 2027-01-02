/**
 * kernel/render.ts —— 三段式上下文装配 + 前缀校验器（04 号任务书目标 B）。
 *
 * 装配模型：
 *   [ 稳定前缀 ]  system 提示 + tf-* 协议说明 + 工具 schema + 任务不变量
 *                 —— 构造期冻结，逐请求字节不变（结构性保证：只读，无任何写入路径）
 *   [ 追加区   ]  历史 assistant 消息 + 句柄目录增量（O3 差分注入）+ 回合冻结动态段（O4）
 *                 —— 只追加，永不改写（唯一的例外是显式记录的整块尾部丢弃 / 计划性换基）
 *   [ 易变尾   ]  高增益观测注入 + tf-peek 结果 + 动态上下文 + 失败结构化错误
 *                 —— 每请求整块重建，允许整块丢弃
 *
 * 前缀校验器（README 优化点 O6，fail-closed）：
 * - assertPrefixStable(prev, next)：逐消息逐字节比较，违反抛 PrefixBrokenError，不做静默修复；
 * - 只允许整块丢弃尾部（显式调用 truncateAppendTail，内部逐字节验证"只有尾部被丢弃"）；
 * - "压缩历史"请求 → 拒绝 + 降级为尾部截断 + 记录（红线 4：禁止智能压缩/摘要——
 *   0.5.0 P3 起压缩走 kernel/compaction.ts 的确定性摘要 + dropAppendHead 合法通道）；
 * - render() 内置 preflight：发送前对上一请求的稳定段做逐字节断言，违反直接抛错拒绝发送；
 * - 0.5.0（§8.3 K8）：前缀非单调按三类分别处置，新增**计划性换基**（planned-rebase）
 *   合法通道——整块压缩（dropAppendHead）/ 段边界 / 通道切换产生的前缀断裂走 rebase()，重置基线
 *   + 记账 + 模型侧可见（[tf-stream:context-rebased]），不采用"报错/重发"二分。
 *
 * 内核层纪律：零框架依赖、无 IO（时钟注入）。
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// 基础类型
// ---------------------------------------------------------------------------

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

/** v0.4.2：assistant 消息的宿主来源元数据（宿主 LlmRuntime.forAdapter 无防护读
 *  message.source.replayState——缺失 = TypeError → 流 error → 回合中断；
 *  真机 session-8f22c7a0 seq 121 实证；GitHub master 同源）。replayState 可选。 */
export interface RenderMessageSource {
  kind: 'model';
  provider: string;
  model: string;
  replayState?: unknown;
}

/** 宿主用户消息里的非文本内容块（图片/文件）。content 只是文本镜像；这些块必须原样送到
 *  ctx.llm.stream，宿主 LlmRuntime 会按模型模态投影图片或把文件转为句柄文本。 */
export interface RenderMediaBlock {
  type: 'image' | 'file';
  attachment: unknown;
  offloaded?: true;
}

export interface RenderMessage {
  role: MessageRole;
  content: string;
  /** 仅 assistant 消息需要；user/system 消息宿主不读 source。 */
  source?: RenderMessageSource;
  /** Opaque turn-local key plus additional wire cost. Never serialized to the archive. */
  exchange?: { tokens: number };
  /** 0.8.2：随用户消息携带的图片/文件块（与 content 文本一起组装为线格式 content 数组）。 */
  media?: readonly RenderMediaBlock[];
}

/** 与 03 号分派 obs.ts 的 directoryDelta(sinceSeq) 返回结构兼容（结构化类型，不 import）。 */
export interface HandleDirectoryDelta {
  added: HandleDeltaEntry[];
  changed: HandleDeltaEntry[];
  stale: HandleDeltaEntry[];
}

export interface HandleDeltaEntry {
  /** 句柄标识，形如 file:src/app.ts@v3。 */
  handle: string;
  note?: string;
}

export type DynamicPlacement = 'volatile-tail' | 'turn-freeze';

/** 策略事件记录（红线：不许静默）。compress-history-request = 违规拒绝（accepted:false）；
 *  segment-drop = F7 显式段边界（accepted:true——整块丢弃、前缀基线重置并记录）；
 *  planned-rebase = 0.5.0 计划性换基（§8.3：dropAppendHead / 段边界 / 通道切换
 *  产生的合法换基——重置基线、记账、模型侧可见，accepted:true）。 */
export interface PolicyViolationRecord {
  at: number;
  kind: 'compress-history-request' | 'segment-drop' | 'planned-rebase';
  request: string;
  accepted: boolean;
  degradedTo: 'tail-truncation' | 'none';
  droppedBlocks: number;
  detail: string;
}

export interface RenderClock {
  now(): number;
}

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

/** v0.4.3（P0-6③）：前缀破坏的三类成因 + 0.5.0 计划性换基（§8.3 判定表）。
 *  判定式：error.index < error.stablePrefixLen → 'stable-drift'（稳定段漂移——装配被改写，
 *  最严重）；否则 'append-drift'（追加区/转正块漂移——转正纪律被破坏）；长度收缩不匹配
 *  时为 'shrink'（历史被销毁且未走段边界通道）。
 *  'planned-rebase' 永不作为断言失败抛出——计划性换基（整块压缩 / 段边界 /
 *  通道切换）走 ContextRenderer.rebase() 显式通道：重置基线 + 记账 + 模型侧可见
 *  （§8.3 K8：不采用"报错/重发"二分；压缩走整块丢弃，未使用 surfaceOp:replace）。 */
export type PrefixBrokenCause = 'stable-drift' | 'append-drift' | 'shrink' | 'planned-rebase';

/** 0.5.0（§8.6 实现要求 1）：换基后的模型可见一行。 */
export function contextRebasedLine(reason: string): string {
  return `[tf-stream:context-rebased] 本请求上下文已重建（原因：${reason}），缓存已重置，行为不变。`;
}

export class PrefixBrokenError extends Error {
  readonly index: number;
  readonly expected: string;
  readonly actual: string;
  /** v0.4.3（P0-6③）：成因分类与上一请求稳定段长度（判定依据；缺省按稳定漂移处理）。 */
  readonly prefixCause: PrefixBrokenCause;
  readonly stablePrefixLen: number;
  constructor(
    index: number,
    expected: string,
    actual: string,
    why: string,
    opts: { prefixCause?: PrefixBrokenCause; stablePrefixLen?: number } = {},
  ) {
    super(
      `前缀校验失败（fail-closed，拒绝发送不做静默修复）：第 ${index} 条消息${why}。` +
        ` 期望: ${truncate(expected)} 实际: ${truncate(actual)}`,
    );
    this.name = 'PrefixBrokenError';
    this.index = index;
    this.expected = expected;
    this.actual = actual;
    this.prefixCause = opts.prefixCause ?? 'stable-drift';
    this.stablePrefixLen = opts.stablePrefixLen ?? index;
  }
}

export class DynamicInPrefixError extends Error {
  constructor(key: string) {
    super(
      `动态字段 "${key}" 不允许进入稳定前缀（O4）：请用 freezeDynamics 归入易变尾或回合冻结`,
    );
    this.name = 'DynamicInPrefixError';
  }
}

/**
 * O4 判定：动态值是否真的以独立词元出现在稳定前缀里。
 * 裸 includes 会把短值（`en`、`1`、`a`）在正常英文/中文提示中误判为"泄漏"。
 * 规则：值与上下文至少 4 字符；出现位置的左右边界不属于同一个"词"（字母/数字/下划线）。
 */
function appearsAsDynamicToken(haystack: string, needle: string): boolean {
  if (needle.length < 4) return false;
  const word = (c: string): boolean => /[A-Za-z0-9_]/.test(c);
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    const before = at === 0 ? '' : haystack[at - 1]!;
    const after = haystack[at + needle.length] ?? '';
    const leftOk = before === '' || !word(before) || !word(needle[0]!);
    const rightOk = after === '' || !word(after) || !word(needle[needle.length - 1]!);
    if (leftOk && rightOk) return true;
    at = haystack.indexOf(needle, at + 1);
  }
  return false;
}

function truncate(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function bytesEqual(a: string, b: string): boolean {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')) === 0;
}

// ---------------------------------------------------------------------------
// assertPrefixStable / renderHash（可独立使用，08 号实测用它算 prefix_hash 序列）
// ---------------------------------------------------------------------------

/**
 * 逐消息逐字节比较：next 的前 prev.length 条消息必须与 prev 完全一致。
 * - 中间任何一条不一致 → PrefixBrokenError（不做静默修复）；
 * - next 比 prev 长：允许（追加区只追加）；
 * - next 比 prev 短：默认抛错（稳定段收缩=历史被销毁）；仅在显式 allowTailDrop 下允许，
 *   且此时必须逐字节证明 next 是 prev 的严格前缀（即只发生了整块尾部丢弃）。
 */
function mediaEqual(a: readonly RenderMediaBlock[] | undefined, b: readonly RenderMediaBlock[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

export function assertPrefixStable(
  prev: readonly RenderMessage[],
  next: readonly RenderMessage[],
  opts: { allowTailDrop?: boolean } = {},
): { prefixLength: number } {
  const n = Math.min(prev.length, next.length);
  for (let i = 0; i < n; i++) {
    const p = prev[i];
    const q = next[i];
    if (p.role !== q.role || !bytesEqual(p.content, q.content) || !mediaEqual(p.media, q.media)) {
      throw new PrefixBrokenError(
        i,
        `${p.role}: ${p.content}`,
        `${q.role}: ${q.content}`,
        p.role !== q.role ? 'role 不一致' : '内容逐字节不一致',
        // v0.4.3：稳定段断言的比较范围全部在稳定段内——任何断点都是 stable-drift
        { prefixCause: 'stable-drift', stablePrefixLen: prev.length },
      );
    }
  }
  if (next.length < prev.length) {
    if (!opts.allowTailDrop) {
      throw new PrefixBrokenError(
        next.length,
        `共 ${prev.length} 条`,
        `只剩 ${next.length} 条`,
        '：稳定段收缩（尾部被丢弃但未声明 allowTailDrop）',
        { prefixCause: 'shrink', stablePrefixLen: prev.length },
      );
    }
    // allowTailDrop：走到这里说明前 n 条逐字节相等，即只发生了整块尾部丢弃
  }
  return { prefixLength: next.length };
}

// ---------------------------------------------------------------------------
// v0.4.3（P0-6①②）：wire 边界承诺前缀断言（上一请求收尾后的 stable vs 本次请求）
// ---------------------------------------------------------------------------

/** wire 断言的基线（v0.4.3.1 修正，核查 §2.5）：
 *  - promised：**上一请求收尾后的稳定段**（#commitDeliveredTail 转正之后的 stableMessages()
 *    逐字节快照）——转正纪律保证它必须逐字节出现在下一请求头部；transient 尾块
 *    （nudge/error/degraded）不转正、不在承诺里，与易变尾的块序完全解耦。
 *  - stableLen：上一请求**装配时**的稳定段长度（转正前）——分类锚点。 */
export interface RequestBaseline {
  promised: readonly RenderMessage[];
  stableLen: number;
}

/**
 * v0.4.3（P0-6②）：wire 边界承诺前缀断言——修复旧断言的两个盲区（升级清单 §2.7）：
 *  ① 转正块与已发文本是否逐字节一致（旧断言只比 stable，从不覆盖）；
 *  ② 追加区被代码改写（旧断言只保护它被调用那一刻的 stable，不保护"上一请求"这个外部事实）。
 * 比较"next 的前 promised.length 条"与 promised；按断点位置分类（P0-6③）：
 *  - index < stableLen → 'stable-drift'（稳定段被改写——0 重发，fail-closed）；
 *  - stableLen ≤ index < promised.length → 'append-drift'（转正块/追加区漂移——预算内放行一次）；
 *  - next 比 promised 短 → 'shrink'（承诺前缀收缩；仅 allowTailDrop 且 next 是 promised 的
 *    严格字节前缀时合法——段边界必须走 dropAppendHead 通道并重置基线，不走本断言）。
 * v0.4.3.1：基线从"上一请求前 N 条（horizon）"改为"转正后的 stable"。旧 horizon 公式
 * 隐含"durable 尾块连续排在易变尾最前"——混合尾（error 在 observation 前，核查 §2 的
 * 反例）会误报 append-drift；promised 与尾序解耦后该误判不可能发生。
 */
export function assertRequestPrefix(
  prev: RequestBaseline,
  next: readonly RenderMessage[],
  opts: { allowTailDrop?: boolean } = {},
): { prefixLength: number } {
  const stableLen = Math.min(prev.stableLen, prev.promised.length);
  const n = Math.min(prev.promised.length, next.length);
  for (let i = 0; i < n; i++) {
    const p = prev.promised[i]!;
    const q = next[i]!;
    if (p.role !== q.role || !bytesEqual(p.content, q.content) || !mediaEqual(p.media, q.media)) {
      throw new PrefixBrokenError(
        i,
        `${p.role}: ${p.content}`,
        `${q.role}: ${q.content}`,
        p.role !== q.role ? 'role 不一致' : '内容逐字节不一致',
        {
          prefixCause: i < stableLen ? 'stable-drift' : 'append-drift',
          stablePrefixLen: stableLen,
        },
      );
    }
  }
  if (next.length < prev.promised.length) {
    if (opts.allowTailDrop === true) {
      // 允许整块尾部丢弃：必须逐字节证明 next 是 promised 的严格前缀（前 n 条已相等）
      return { prefixLength: next.length };
    }
    throw new PrefixBrokenError(
      next.length,
      `共 ${prev.promised.length} 条（承诺前缀）`,
      `只剩 ${next.length} 条`,
      '：承诺前缀收缩（历史被销毁；段边界必须走 dropAppendHead 通道并重置基线）',
      { prefixCause: 'shrink', stablePrefixLen: stableLen },
    );
  }
  return { prefixLength: prev.promised.length };
}

/** 确定性哈希：同一组消息永远得到同一 hash（供实测对账 / prefix_hash 序列）。 */
export function renderHash(messages: readonly RenderMessage[]): string {
  const canonical = JSON.stringify(
    messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.media === undefined ? {} : { media: m.media }),
    })),
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// ContextRenderer
// ---------------------------------------------------------------------------

type AppendBlockKind = 'history' | 'handle-delta' | 'turn-frozen' | 'runtime-context';

interface AppendBlock {
  readonly kind: AppendBlockKind;
  /** A rewrite replaces this object. Mutable exchange accounting stays turn-local. */
  readonly message: Readonly<RenderMessage>;
}

function appendBlock(kind: AppendBlockKind, msg: RenderMessage): AppendBlock {
  const message = Object.freeze({
    role: msg.role,
    content: msg.content,
    ...(msg.source === undefined ? {} : { source: msg.source }),
    ...(msg.exchange === undefined ? {} : { exchange: msg.exchange }),
    ...(msg.media === undefined ? {} : { media: msg.media }),
  });
  return { kind, message };
}

interface TailBlock {
  role: MessageRole;
  content: string;
}

export interface ContextRendererOptions {
  /** 系统提示。 */
  system: string;
  /** tf-* 单流协议说明（写进系统提示的协议文本）。 */
  protocol: string;
  /** 工具 schema。 */
  toolSchemas: string;
  /** 任务不变量。 */
  invariants: string;
  clock?: RenderClock;
  /** 策略违规的外部记录出口（如 ledger），不提供则只进内部 policyLog。 */
  policySink?: (record: PolicyViolationRecord) => void;
}

export function renderHandleDelta(delta: HandleDirectoryDelta): string | null {
  const lines: string[] = [];
  for (const e of delta.added) {
    lines.push(`+ ${e.handle}${e.note ? ` — ${e.note}` : ''}`);
  }
  for (const e of delta.changed) {
    lines.push(`~ ${e.handle}${e.note ? ` — ${e.note}` : ''}`);
  }
  for (const e of delta.stale) {
    lines.push(`- ${e.handle}（已失效，tf-peek 将拒绝）${e.note ? ` — ${e.note}` : ''}`);
  }
  if (lines.length === 0) return null; // 空增量不产生块（前缀逐字节不变）
  return ['[句柄目录增量 O3：只追加，历史目录见上文]', ...lines].join('\n');
}

export class ContextRenderer {
  // 稳定前缀：构造期冻结。语言层面只读（readonly + Object.freeze），不存在任何写入路径。
  // 0.5.0：唯一的改写入口是 rebase()（计划性换基，§8.3——记账 + 显式，绝非静默）。
  #prefix: readonly RenderMessage[];
  /** 前缀四段（rebase 的缺省来源：未提供的段沿用当前值；rebase 是唯一改写口）。 */
  #prefixParts: { system: string; protocol: string; toolSchemas: string; invariants: string };
  #appendBlocks: AppendBlock[] = [];
  #tailBlocks: TailBlock[] = [];
  /** O4：逐请求变化的动态字段（时间戳等），归易变尾，每请求重建。 */
  #volatileDynamics = new Map<string, string>();
  #lastStable: RenderMessage[] | null = null;
  readonly #clock: RenderClock;
  readonly #policySink?: (record: PolicyViolationRecord) => void;
  readonly #policyLog: PolicyViolationRecord[] = [];

  constructor(opts: ContextRendererOptions) {
    // 稳定前缀内容：四段确定性拼接，构造后字节冻结
    this.#prefixParts = {
      system: opts.system,
      protocol: opts.protocol,
      toolSchemas: opts.toolSchemas,
      invariants: opts.invariants,
    };
    const content = [
      opts.system,
      opts.protocol,
      opts.toolSchemas,
      opts.invariants,
    ].join('\n\n');
    this.#prefix = Object.freeze([
      Object.freeze({ role: 'system' as const, content }),
    ]);
    this.#clock = opts.clock ?? { now: () => Date.now() };
    this.#policySink = opts.policySink;
  }

  /** 稳定前缀（只读）。动态内容有任何路径想进来都过不去——这是 O4 的结构性保证。 */
  get prefixMessages(): readonly RenderMessage[] {
    return this.#prefix;
  }

  /** 策略违规内部台账。 */
  get policyLog(): readonly PolicyViolationRecord[] {
    return this.#policyLog;
  }

  // ------------------------------------------------------------------ 追加区

  /** DSH snapshots supersede earlier ones. Keep the exact position sent on
   * the wire so native assistant turns extend the previous input. Only a
   * renderer-owned block can suppress an update, even after compaction. */
  syncRuntimeContext(snapshot: string): void {
    const latest = this.#appendBlocks.findLast(block => block.kind === 'runtime-context');
    if (!latest && !snapshot) return;
    const content = snapshot || 'The previous runtime-context snapshot is no longer active.';
    if (latest?.message.content === content) return;
    this.#appendBlocks.push(appendBlock('runtime-context', { role: 'user', content }));
  }

  /** 追加历史消息（assistant / user / tool）。system 归稳定前缀所有，此处禁止。 */
  appendHistory(msg: RenderMessage): void {
    if (msg.role === 'system') {
      throw new Error('appendHistory 不接受 system 消息：system 属于稳定前缀');
    }
    // v0.4.2：source 必须保留（assistant 块不带 source = 请求在宿主 forAdapter 崩溃）。
    this.#appendBlocks.push(appendBlock('history', msg));
  }

  /**
   * O3 句柄目录差分注入：obs.ts 的 directoryDelta(sinceSeq) 结果只追加进追加区。
   * 空增量（三列皆空）不产生任何块。返回是否追加了块。
   */
  appendHandleDelta(delta: HandleDirectoryDelta): boolean {
    const content = renderHandleDelta(delta);
    if (content === null) return false;
    this.#appendBlocks.push(appendBlock('handle-delta', { role: 'user', content }));
    return true;
  }

  /**
   * freezeDynamics —— O4 动态上下文冻结的统一入口。
   * - 'volatile-tail'：动态字段归易变尾，每请求重建（推荐给时间戳、目录快照等）；
   * - 'turn-freeze'：按回合冻结为追加区块，本回合取值此后字节不变。
   * 不提供把动态内容写进稳定前缀的选项（结构性禁止）。
   */
  freezeDynamics(
    dynamics: Record<string, string>,
    placement: DynamicPlacement,
  ): void {
    for (const [key, value] of Object.entries(dynamics)) {
      // 0.6.0 复查修复（R1）：空串不可能被"写进"前缀造成漂移，但 ''.includes('') === true
      // 会让任何空值动态字段误抛 DynamicInPrefixError、合法装配中断——跳过空值。
      // 0.6.1 审计 P3：不能只做裸子串判断——短值（如 lang:'en'）几乎必然出现在英文
      // system 提示里，合法调用会被误判。按"词元边界 + 最短长度"判定。
      if (value !== '' && appearsAsDynamicToken(this.#prefix[0].content, value)) {
        throw new DynamicInPrefixError(key);
      }
    }
    if (placement === 'volatile-tail') {
      for (const [key, value] of Object.entries(dynamics)) {
        this.#volatileDynamics.set(key, value);
      }
    } else {
      const keys = Object.keys(dynamics).sort();
      const content = [
        '[回合冻结动态段 O4：取值于本回合，此后字节不变]',
        ...keys.map((k) => `${k}: ${dynamics[k]}`),
      ].join('\n');
      this.#appendBlocks.push(appendBlock('turn-frozen', { role: 'user', content }));
    }
  }

  // ------------------------------------------------------------------ 易变尾

  /** 易变尾整块替换（每请求重建，允许整块丢弃）。 */
  setTail(blocks: Array<{ role?: MessageRole; content: string }>): void {
    this.#tailBlocks = blocks.map((b) => ({
      role: b.role ?? 'user',
      content: b.content,
    }));
  }

  /** 丢弃整个易变尾。 */
  clearTail(): void {
    this.#tailBlocks = [];
  }

  // ------------------------------------------------------------------- 装配

  /** 追加区块数（F7 段边界判定用）。 */
  get appendBlockCount(): number {
    return this.#appendBlocks.length;
  }

  /** 追加区总字符数（段边界只看增长部分；system 前缀恒定不计入）。 */
  get appendChars(): number {
    return this.#appendBlocks.reduce((n, b) => n + b.message.content.length, 0);
  }

  // ------------------------------------------------------------------- 装配

  /** 稳定段 = 稳定前缀 ++ 追加区（不含易变尾）。v0.4.2：assistant 块的 source 随装配
   *  透传（宿主 forAdapter 读 assistant 消息的 source.replayState，缺失即崩）。 */
  stableMessages(): RenderMessage[] {
    // The list is private to the caller. Reusing immutable entries allows
    // cost estimates to skip rescanning old text on each request.
    return [...this.#prefix, ...this.#appendBlocks.map(b => b.message)];
  }

  /** 尚未进入稳定段、但会随下一请求发送的内容。 */
  pendingMessages(): RenderMessage[] {
    return this.renderTail();
  }

  /** 稳定段哈希（O4/O6 单调性证明与 08 号 prefix_hash 序列都用它）。 */
  stableHash(): string {
    return renderHash(this.stableMessages());
  }

  /**
   * 0.6.0（RA-1）：装配投影快照——只读，供 AssemblyPlan 纯函数投影使用。
   * 不改变任何渲染状态（不 render、不推进基线）；返回的是当前四段 + 追加块 + 易变尾的
   * 逐字节副本，调用方可以连续调用 20 次得到完全一致的结果。
   */
  assemblySnapshot(): {
    parts: { system: string; protocol: string; toolSchemas: string; invariants: string };
    append: ReadonlyArray<{ kind: string; role: MessageRole; content: string; source?: RenderMessageSource; media?: readonly RenderMediaBlock[] }>;
    tail: ReadonlyArray<{ role: MessageRole; content: string }>;
  } {
    return {
      parts: { ...this.#prefixParts },
      append: this.#appendBlocks.map(({ kind, message }) => ({
        kind,
        role: message.role,
        content: message.content,
        ...(message.source === undefined ? {} : { source: message.source }),
        ...(message.media === undefined ? {} : { media: message.media }),
      })),
      // 与 renderTail 逐块对齐：易变动态块（每请求重建）排在易变尾最前面。
      tail: [
        ...(this.#volatileDynamics.size === 0
          ? []
          : [{
              role: 'user' as MessageRole,
              content: [
                '[动态上下文（易变尾，每请求重建）]',
                ...[...this.#volatileDynamics.keys()].sort().map((k) => `${k}: ${this.#volatileDynamics.get(k)}`),
              ].join('\n'),
            }]),
        ...this.#tailBlocks.map((b) => ({ role: b.role, content: b.content })),
      ],
    };
  }

  /**
   * 装配一次请求的完整 messages（稳定段 ++ 易变尾）。
   * 内置 O6 preflight（fail-closed）：与上一请求的稳定段做逐字节断言，
   * 违反直接抛 PrefixBrokenError 拒绝发送——宁可任务失败不烧缓存。
   */
  render(): RenderMessage[] {
    const stable = this.stableMessages();
    if (this.#lastStable !== null) {
      assertPrefixStable(this.#lastStable, stable);
    }
    this.#lastStable = stable;
    const tail = this.renderTail();
    return [...stable, ...tail];
  }

  private renderTail(): RenderMessage[] {
    const out: RenderMessage[] = [];
    if (this.#volatileDynamics.size > 0) {
      const keys = [...this.#volatileDynamics.keys()].sort();
      out.push({
        role: 'user',
        content: [
          '[动态上下文（易变尾，每请求重建）]',
          ...keys.map((k) => `${k}: ${this.#volatileDynamics.get(k)}`),
        ].join('\n'),
      });
    }
    for (const b of this.#tailBlocks) out.push({ role: b.role, content: b.content });
    return out;
  }

  // --------------------------------------------------------------- 降级通道

  /**
   * 整块尾部丢弃（唯一被允许的历史收缩方式）。
   * 只从追加区末尾丢弃整块；内部逐字节验证"被保留部分与丢弃前完全一致"，
   * 基线显式推进（有 policyLog 记录，绝非静默修复）。
   */
  truncateAppendTail(dropCount: number): number {
    const before = this.stableMessages();
    const actual = Math.max(0, Math.min(dropCount, this.#appendBlocks.length));
    if (actual === 0) return 0;
    this.#appendBlocks = this.#appendBlocks.slice(
      0,
      this.#appendBlocks.length - actual,
    );
    const after = this.stableMessages();
    // fail-closed：必须逐字节证明 after 是 before 的严格前缀（只有整块尾部被丢弃）
    assertPrefixStable(after, before, { allowTailDrop: true });
    this.#lastStable = after;
    return actual;
  }

  /**
   * F7 段边界：从追加区**头部**整块丢弃 n 个块（只落在完整回合边界上——调用方保证；
   * 块不拆开，工具调用与结果同块进出）。被丢弃内容整块返回，调用方负责句柄化登记
   * （原文可按句柄 tf-peek 回取，绝不做摘要改写）。
   *
   * 这是"整块丢弃"路线的显式缓存重置点：下一请求的稳定段与上一请求不再共享前缀，
   * 因此本方法重置前缀基线（#lastStable = null）并写入 policyLog——未记录的前缀
   * 不一致仍会被 render() preflight fail-closed 拦下，这条通道是唯一合法入口。
   */
  dropAppendHead(dropCount: number, opts: { reason: string; preserveIndices?: ReadonlySet<number> }): { dropped: string[]; record: PolicyViolationRecord } {
    const end = Math.max(0, Math.min(dropCount, this.#appendBlocks.length));
    const prefix = this.#appendBlocks.slice(0, end);
    const preserved = prefix.filter((_block, index) => opts.preserveIndices?.has(index) === true);
    const dropped = prefix.filter((_block, index) => opts.preserveIndices?.has(index) !== true).map(block => block.message.content);
    const n = dropped.length;
    this.#appendBlocks = [...preserved, ...this.#appendBlocks.slice(end)];
    this.#lastStable = null;
    const record: PolicyViolationRecord = {
      at: this.#clock.now(),
      kind: 'segment-drop',
      request: opts.reason,
      accepted: true,
      degradedTo: 'none',
      droppedBlocks: n,
      detail: `F7 段边界：整块丢弃 ${n} 块（${dropped.reduce((s, t) => s + t.length, 0)} 字符），前缀基线重置（显式缓存重置点；被丢弃原文已句柄化，不做摘要改写）`,
    };
    this.#policyLog.push(record);
    if (this.#policySink) this.#policySink(record);
    return { dropped, record };
  }

  /**
   * 0.5.4（P7b）：追加区块内容改写——结果生命周期分层（cold）的**唯一合法入口**。
   *
   * 纪律（不变量 1：前缀单调）：
   *  - 只能在**压缩边界**调用（dropAppendHead / rebase 已把基线重置为 null 之后、
   *    render 之前）。基线在位（已对模型承诺的前缀未被重置）时直接抛错——那等于
   *    在已发送请求的 stable 段上改写，前缀违约，绝不静默放行；
   *  - 改写是**显式记账**的：逐块变更写 policyLog（kind='compress-history-request'、
   *    accepted:true），绝不静默；
   *  - 回调返回 null 或与原文相同的字节 → 块原样保留（不产生变更记录）。
   */
  rewriteAppendContents(
    fn: (block: { kind: string; role: MessageRole; content: string }, index: number) => string | null,
  ): { rewritten: number; savedChars: number } {
    if (this.#lastStable !== null) {
      throw new Error('rewriteAppendContents 只能在压缩边界（前缀基线已重置）调用——在已承诺前缀上改写历史是前缀违约');
    }
    let rewritten = 0;
    let savedChars = 0;
    this.#appendBlocks = this.#appendBlocks.map((b, index) => {
      const { kind, message: { role, content, source } } = b;
      const next = fn({ kind, role, content }, index);
      if (next === null || next === content) return b;
      rewritten += 1;
      savedChars += content.length - next.length;
      // The old native exchange and attachments no longer match rewritten text.
      return appendBlock(kind, { role, content: next, source });
    });
    if (rewritten > 0) {
      const record: PolicyViolationRecord = {
        at: this.#clock.now(),
        kind: 'compress-history-request',
        request: 'result-lifecycle-cold（P7b 压缩边界内的结果生命周期降冷）',
        accepted: true,
        degradedTo: 'none',
        droppedBlocks: 0,
        detail: `P7b 结果生命周期分层：本压缩边界内降冷 ${rewritten} 个结果块（省 ${savedChars} 字符；原文句柄保留，tf-peek 可取回）——显式记账，非静默`,
      };
      this.#policyLog.push(record);
      if (this.#policySink) this.#policySink(record);
    }
    return { rewritten, savedChars };
  }

  /**
   * 模型请求"压缩历史"：0.4.x 一律拒绝（红线 4 禁止智能压缩/摘要/改写中间内容），
   * 降级为整块尾部截断并记录。绝不静默。
   * 0.5.0 P3：合法压缩走 dropAppendHead + kernel/compaction.ts 的确定性摘要——
   * 摘要替换被丢弃块（compression 后追加，原文句柄化），本方法保留为"模型侧主动
   * 请求压缩"的拒绝面（模型不能自己触发换基）。
   */
  requestHistoryCompression(req: {
    request: string;
    /** 拒绝压缩后允许的降级动作：从追加区末尾整块丢弃的块数。缺省则不做任何丢弃。 */
    fallbackTailDrop?: number;
  }): PolicyViolationRecord {
    const dropped =
      req.fallbackTailDrop !== undefined
        ? this.truncateAppendTail(req.fallbackTailDrop)
        : 0;
    const record: PolicyViolationRecord = {
      at: this.#clock.now(),
      kind: 'compress-history-request',
      request: req.request,
      accepted: false,
      degradedTo: dropped > 0 ? 'tail-truncation' : 'none',
      droppedBlocks: dropped,
      detail:
        '压缩历史请求被拒绝（禁止摘要/改写中间历史，会摧毁前缀缓存）' +
        (dropped > 0
          ? `；降级为整块尾部截断 ${dropped} 块`
          : '；未做任何丢弃'),
    };
    this.#policyLog.push(record);
    if (this.#policySink) this.#policySink(record);
    return record;
  }

  // ------------------------------------------------------------- 0.5.0 计划性换基

  /**
   * 0.5.0（§8.3 K8）：计划性换基——前缀非单调的第三类处置（合法路径，不是报错也不是
   * 重发）。适用：整块压缩（dropAppendHead）/ 段边界 / **通道切换**（工具面与协议段同时变化，
   * 必然破前缀；切换在任务边界执行，换基一次）。
   *
   * 行为：
   *  1. 提供了新前缀组件（system/protocol/toolSchemas/invariants 任一）→ 重建稳定前缀
   *     （通道切换 = 协议段变化，新前缀从此请求起生效）；
   *  2. 重置 preflight 基线（#lastStable = null）——下一请求是新时代第一条；
   *  3. policyLog 记 planned-rebase（accepted:true，绝不静默）。
   *
   * 调用方负责：重置 wire 承诺基线（loop #lastRequest = null）、注入
   * [tf-stream:context-rebased]（contextRebasedLine）、cache-reset 台账事件
   * （cause / contextTokens / estimatedColdCost，§8.6 实现要求 2）。
   */
  rebase(req: {
    reason: string;
    system?: string;
    protocol?: string;
    toolSchemas?: string;
    invariants?: string;
    /** 当前上下文 token 估算（记账用） */
    contextTokens?: number;
  }): PolicyViolationRecord {
    const parts = {
      system: req.system ?? this.#prefixParts.system,
      protocol: req.protocol ?? this.#prefixParts.protocol,
      toolSchemas: req.toolSchemas ?? this.#prefixParts.toolSchemas,
      invariants: req.invariants ?? this.#prefixParts.invariants,
    };
    const changed = parts.system !== this.#prefixParts.system
      || parts.protocol !== this.#prefixParts.protocol
      || parts.toolSchemas !== this.#prefixParts.toolSchemas
      || parts.invariants !== this.#prefixParts.invariants;
    if (changed) {
      this.#prefixParts = parts;
      const content = [parts.system, parts.protocol, parts.toolSchemas, parts.invariants].join('\n\n');
      this.#prefix = Object.freeze([Object.freeze({ role: 'system' as const, content })]);
    }
    this.#lastStable = null;
    const record: PolicyViolationRecord = {
      at: this.#clock.now(),
      kind: 'planned-rebase',
      request: req.reason,
      accepted: true,
      degradedTo: 'none',
      droppedBlocks: 0,
      detail: `计划性换基（${req.reason}）：稳定前缀基线重置${changed ? '（前缀组件已更新）' : ''}${req.contextTokens !== undefined ? `，contextTokens≈${req.contextTokens}` : ''}——记账 + 模型侧可见（[tf-stream:context-rebased]），非静默`,
    };
    this.#policyLog.push(record);
    if (this.#policySink) this.#policySink(record);
    return record;
  }
}
