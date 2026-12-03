/**
 * kernel/transient.ts —— 0.5.4-P8 批次一（H1-④）：瞬时失败重试墙（纯函数半边）
 *
 * 内核层纪律（与 tool-flow.ts / prefetch.ts 同级）：零框架依赖、无 IO、无副作用。
 * IO（真实重试与退避 sleep）由调用方（loop.ts 的派发波内）承担。
 *
 * ## 失败二分（plan §6.6-H1-④）
 *
 * 只把**瞬时类**失败判为可重试：超时、win32 文件锁（EBUSY/EPERM/EACCES——rename/unlink
 * 撞锁的经典形态）、网络抖动类退出码（ETIMEDOUT/ECONNRESET/ECONNREFUSED/EAI_AGAIN/EPIPE）。
 * 其余失败（语义错误、权限拒绝以外的拒绝、协议错误）一律**永久失败**——重试墙不放大它们。
 *
 * ## 幂等面（防副作用翻倍）
 *
 * - 幂等**读族**（tf-read / tf-grep / tf-glob）默认可重试；
 * - **写族 / barrier 不自动重试**（tf-write / tf-edit / tf-append / tf-revert / tf-batch /
 *   tf-call / tf-bash / tf-code / …）——写重试等于副作用翻倍风险，barrier 重试等于
 *   命令被跑两遍；
 * - tf-bash 仅显式声明 `retry="N"` 属性才重试（模型亲自声明该命令幂等，N 仍被
 *   maxRetries 钳制）。
 *
 * ## 波内受限重试（不变量 3 不破）
 *
 * N=2 次 + 退避（200ms / 800ms，TRANSIENT_RETRY_BACKOFF_MS）；只把**持续失败**
 * 送过边界——过边界的是最终失败，注入面与现状逐字节一致。每次重试由调用方落
 * `plugin:tf-agent/dispatch` 台账（phase=retry + attempt + delayMs）。
 *
 * ## 开关
 *
 * `transientRetry: { enabled: true, maxRetries: 2 }` **默认开**（幂等读零副作用，风险极低）；
 * `enabled: false` = 回退点，逐字节现状（零重试路径）。
 */

/** H1-④ 生效常量（normalize 后的形态；loop.ts 只读不写）。 */
export interface TransientRetryOptions {
  /** 总开关（默认 **true**——幂等读零副作用；false = 逐字节现状）。 */
  enabled: boolean;
  /** 波内最大重试次数（默认 2；配置上限 5，超配被钳住）。 */
  maxRetries: number;
}

export const TRANSIENT_RETRY_DEFAULTS: Readonly<TransientRetryOptions> = Object.freeze({
  enabled: true,
  maxRetries: 2,
});

/** 波内重试次数硬上限（配置再大也被钳住——重试墙不许变成无限重试）。 */
export const TRANSIENT_RETRY_MAX_RETRIES_HARD_CAP = 5;

/** 波内退避表（毫秒）：第 i 次重试前等待 BACKOFF_MS[min(i-1, len-1)]。 */
export const TRANSIENT_RETRY_BACKOFF_MS: readonly number[] = Object.freeze([200, 800]);

export interface NormalizedTransientRetry {
  options: TransientRetryOptions;
  warnings: string[];
}

/**
 * H1-④ 配置归一（与 normalizePrefetchOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。
 * 只有显式 `{ enabled: false }` 才关闭；未定义/拼错一律默认开启。
 */
export function normalizeTransientRetryOptions(raw: unknown): NormalizedTransientRetry {
  const warnings: string[] = [];
  const out: TransientRetryOptions = { ...TRANSIENT_RETRY_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) {
      out.enabled = false;
      return { options: out, warnings };
    }
    warnings.push(`transientRetry 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw as Record<string, unknown>;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`transientRetry.enabled 必须是布尔值，实际 ${fmt(src['enabled'])}；已按默认 ${TRANSIENT_RETRY_DEFAULTS.enabled} 处理`);
  }
  if (src['maxRetries'] !== undefined) {
    const v = src['maxRetries'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) {
      if (v > TRANSIENT_RETRY_MAX_RETRIES_HARD_CAP) {
        out.maxRetries = TRANSIENT_RETRY_MAX_RETRIES_HARD_CAP;
        warnings.push(`transientRetry.maxRetries=${v} 超过硬上限 ${TRANSIENT_RETRY_MAX_RETRIES_HARD_CAP}，已钳制（重试墙不许变成无限重试）`);
      } else {
        out.maxRetries = v;
      }
    } else {
      warnings.push(`transientRetry.maxRetries 必须是 ≥ 0 的整数，实际 ${fmt(v)}；已按默认 ${TRANSIENT_RETRY_DEFAULTS.maxRetries} 处理`);
    }
  }
  return { options: out, warnings };
}

// ---------------------------------------------------------------------------
// 瞬时失败分类（失败二分）
// ---------------------------------------------------------------------------

/**
 * 瞬时失败特征（对**错误正文**做保守子串/词匹配）：
 *  - 超时：timeout / ETIMEDOUT；
 *  - 网络抖动：ECONNRESET / ECONNREFUSED / EAI_AGAIN / EPIPE / socket hang up / network；
 *  - win32 文件锁：EBUSY / EPERM / EACCES（rename/unlink 撞锁）+ 常见文案
 *    （"being used by another process" / "resource temporarily unavailable"）。
 * 词边界匹配（\b）避免把 "EPERMISH" 之类的噪声判进去。
 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\btimeout\b/i,
  /\bETIMEDOUT\b/,
  /\bECONNRESET\b/,
  /\bECONNREFUSED\b/,
  /\bEAI_AGAIN\b/,
  /\bEPIPE\b/,
  /socket hang up/i,
  /\bnetwork\b/i,
  /\bEBUSY\b/,
  /\bEPERM\b/,
  /\bEACCES\b/,
  /resource temporarily unavailable/i,
  /being used by another process/i,
];

/** 错误正文是否命中瞬时类特征（纯函数；调用方传脱敏后的 detail 即可）。 */
export function isTransientFailureDetail(detail: string): boolean {
  if (detail === '') return false;
  return TRANSIENT_PATTERNS.some((re) => re.test(detail));
}

// ---------------------------------------------------------------------------
// 重试策略（幂等面）
// ---------------------------------------------------------------------------

/** 幂等读族：默认可重试（零副作用；重复读同一文件结果不变）。 */
const RETRYABLE_BY_DEFAULT: ReadonlySet<string> = new Set(['tf-read', 'tf-grep', 'tf-glob']);

/** 显式 opt-in 才可重试：tf-bash（模型声明 retry="N" = 承诺幂等）。 */
const OPT_IN_ONLY: ReadonlySet<string> = new Set(['tf-bash']);

export interface TransientRetryPlan {
  /** 允许的最大重试次数（初试之外）。 */
  retries: number;
}

/**
 * 失败二分 + 幂等面 → 该命令本次失败允许的重试次数。
 *
 * 返回 null = 不重试（照现状走失败边界）。判定顺序：
 *  1. 开关关 → null（回退点，逐字节现状）；
 *  2. detail 非瞬时类 → null（只重试瞬时失败）；
 *  3. 写族 / tf-call / barrier 族（除显式 opt-in 的 tf-bash）→ null（防副作用翻倍）；
 *  4. tf-bash：无 `retry="N"` 属性 → null；有 → min(N, maxRetries)；
 *  5. 幂等读族 → maxRetries。
 */
export function transientRetryPlan(
  name: string,
  attrs: Readonly<Record<string, string>>,
  detail: string,
  opts: TransientRetryOptions,
): TransientRetryPlan | null {
  if (!opts.enabled || opts.maxRetries <= 0) return null;
  if (!isTransientFailureDetail(detail)) return null;
  const key = name.trim().toLowerCase();
  if (OPT_IN_ONLY.has(key)) {
    const declared = attrs['retry'];
    if (declared === undefined || !/^\d+$/.test(declared) || Number(declared) <= 0) return null;
    return { retries: Math.min(Number(declared), opts.maxRetries) };
  }
  if (RETRYABLE_BY_DEFAULT.has(key)) return { retries: opts.maxRetries };
  // 写族（tf-write/tf-edit/tf-append/tf-revert）、tf-call（幂等性未知）、其余 barrier 族
  // （tf-code/tf-ask/tf-final/tf-plan）与未知命令一律不自动重试。
  return null;
}

function fmt(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
