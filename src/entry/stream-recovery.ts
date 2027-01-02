// Stream termination, overflow and bounded recovery policy.

// ---------------------------------------------------------------------------
// ① 流契约镜像（dsh-llm/lib/types/types.d.ts 与 dsh-tools/lib/types/executor.d.ts，rc.1 npm）
// ---------------------------------------------------------------------------

/**
 * 镜像 types.d.ts:138-156 FinishReasonMap。
 * 真实宿主的 error finish 把失败事实放在 `failure`（rc.3 实测：
 * {kind:'error', failure:{message, code}}）；mock 05 号用的是平铺 {message, code}。
 * 两种形状都接受，读取统一走 finishCode/finishMessage。
 */
export type FinishReasonLike =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'aborted'; message?: string; code?: string }
  | {
      kind: 'error';
      message?: string;
      code?: string;
      status?: number;
      providerRetryAfterMs?: number;
      failure?: { message: string; code: string; status?: number; providerRetryAfterMs?: number };
    };

/** error finish 的机器码（宿主形状 failure.code 优先，mock 平铺形状 code 兜底）。 */
export function finishCode(finish: FinishReasonLike): string {
  if (finish.kind !== 'error') return finish.kind;
  return finish.failure?.code ?? finish.code ?? 'UNKNOWN';
}

/**
 * 0.6.0：模型/供应商是否明确报告"上下文溢出"（压缩的硬反馈信号）。
 * 覆盖常见供应商的 code / message 形态；只认明确措辞，避免把普通 400 误判成溢出
 * （误判会触发一次无收益的 rebase）。
 */
const CONTEXT_OVERFLOW_PATTERN = /(context[_ -]?length[_ -]?exceeded|context[_ -]?window|maximum context length|prompt is too long|input is too long|too many tokens|exceeds? the (?:model'?s )?(?:maximum )?context|reduce the length of the (?:messages|prompt)|request too large)/i;

export function isContextOverflowFinish(finish: FinishReasonLike): boolean {
  if (finish.kind !== 'error') return false;
  const code = finishCode(finish);
  const message = finishMessage(finish);
  return CONTEXT_OVERFLOW_PATTERN.test(code) || CONTEXT_OVERFLOW_PATTERN.test(message);
}

/** error/aborted finish 的可读消息。 */
export function finishMessage(finish: FinishReasonLike): string {
  if (finish.kind === 'error') return finish.failure?.message ?? finish.message ?? 'error';
  if (finish.kind === 'aborted') return finish.message ?? 'aborted';
  return finish.kind;
}

/**
 * 不可重试的流错误码（LLM 配置/凭据层故障）：重入必然重演，fail-fast 终止回合，
 * 不烧重入预算（探针 A 实测 MISSING_CREDENTIAL 即此层错误）。
 */
const NON_RETRYABLE_STREAM_CODES: ReadonlySet<string> = new Set([
  'AUTH', 'MISSING_CREDENTIAL', 'NO_ADAPTER', 'INVALID_REQUEST', 'INVALID_PREPARED_CALL', 'NOT_FOUND', 'FORBIDDEN',
  // 0.6.2：模型/供应商不支持请求里的能力（如未声明 reasoningEfforts 的模型收到
  // reasoning_effort）——同一请求重试必然重演，不能进重入循环空转。
  'UNSUPPORTED_REASONING_EFFORT',
]);

/** 0.6.2：`UNSUPPORTED_*` / `*_UNSUPPORTED` 同属能力/配置不匹配（供应商会按具体
 *  参数给出不同拼法，如 UNSUPPORTED_REASONING_EFFORT / reasoning_effort_unsupported）。 */
function isNonRetryableStreamCode(code: string): boolean {
  return NON_RETRYABLE_STREAM_CODES.has(code) || /(?:^|[_-])UNSUPPORTED(?:[_-]|$)/i.test(code);
}

function finishDetail(finish: FinishReasonLike): string {
  if (finish.kind === 'error') return `${finishCode(finish)}: ${finishMessage(finish)}`;
  return finishMessage(finish);
}

const TRANSIENT = new Set(['RATE_LIMIT', 'SERVER', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', '429', '502', '503', '504']);
const TOOL_REJECTIONS = new Set([
  'UNSUPPORTED_TOOLS', 'UNSUPPORTED_TOOL_CHOICE', 'TOOLS_UNSUPPORTED', 'TOOL_CHOICE_UNSUPPORTED',
]);

// DSH sometimes reports only {code:'SERVER',message:'502: ...'}.
// Match only an HTTP status at the start, never numbers in an arbitrary error body.
function httpStatus(finish: FinishReasonLike): number | undefined {
  if (finish.kind !== 'error') return;
  const explicit = finish.failure?.status ?? finish.status;
  if (explicit !== undefined) return explicit;
  if (/^[45]\d{2}$/.test(finishCode(finish))) return Number(finishCode(finish));
  const match = /^(?:(?:SERVER|HTTP(?:\/\d(?:\.\d)?)?)[: ]+)?([45]\d\d)(?=[:\s]|$)/i.exec(finishMessage(finish).trimStart());
  return match ? Number(match[1]) : undefined;
}

const MAX_GATEWAY_WAIT = 120_000;

/** Keep the one recovery attempt out of a burst of simultaneous gateway errors.
 * A provider's explicit delay takes precedence over locally generated jitter.
 */
export function recoveryDelay(baseMs: number, status?: number, hint?: number, random = Math.random): number {
  if (hint !== undefined && Number.isFinite(hint) && hint >= 0) return Math.ceil(hint);
  if (baseMs <= 0) return 0;
  if (status !== 429 && status !== 502 && status !== 503 && status !== 504) return baseMs;
  return Math.min(MAX_GATEWAY_WAIT, Math.ceil(baseMs * (8 + 4 * random())));
}

/** One general recovery per turn. Projected pre-content setup errors share
 * the configured turn limit. A throttle and a gateway disconnect may both
 * occur during one setup, but the same class cannot loop. Only successful
 * tool progress starts a new setup. No extra retries for partial responses.
 */
export class StreamRecovery {
  #used = false;
  #setupAttempts = 0;
  readonly #setupFailures = new Set<'gateway' | 'throttle'>();

  toolRoundTrip(): void {
    this.#setupFailures.clear();
  }

  interrupt(finish: FinishReasonLike, usingFunctions: boolean, setupLimit?: number) {
    const code = finishCode(finish);
    const detail = finishDetail(finish);
    const status = httpStatus(finish);
    const retryAfter = finish.kind === 'error' ? finish.failure?.providerRetryAfterMs ?? finish.providerRetryAfterMs : undefined;
    const overflow = isContextOverflowFinish(finish);
    const temporary = TRANSIENT.has(code) || (retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0) || status === 429 || (status !== undefined && status >= 500 && status < 600);
    const rejectedTools = usingFunctions && !temporary && !overflow &&
      (TOOL_REJECTIONS.has(code) || (['INVALID_REQUEST', 'UNSUPPORTED_OPTION'].includes(code)
      && /\btools?\b|tool_choice|function calling/i.test(detail)));
    const fatal = status === 401 || status === 403 || (!rejectedTools && isNonRetryableStreamCode(code) && !overflow);
    const cause = status === 429 ? 'throttle'
      : status === 502 || status === 503 || status === 504 ? 'gateway' : undefined;
    const setup = setupLimit !== undefined && cause !== undefined;
    const allowed = setup
      ? (!this.#used || this.#setupAttempts > 0) && this.#setupAttempts < setupLimit && !this.#setupFailures.has(cause)
      : !this.#used;
    const fault = fatal ? 'stream-fatal' : !allowed ? 'stream-error-exhausted' : 'stream-' + finish.kind;
    // Do not retry sooner than instructed, or block a turn for an unbounded interval.
    const excessiveWait = retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > MAX_GATEWAY_WAIT;
    const retry = !fatal && allowed && !excessiveWait;
    if (retry) {
      this.#used = true;
      if (setup) {
        this.#setupFailures.add(cause);
        this.#setupAttempts++;
      }
    }
    return { code, detail, fault, retry, rejectedTools, temporary, status, retryAfter };
  }
}
