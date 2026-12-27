// A lookup has the same semantics before and after the tool queue drains.
// The driver owns command scheduling. Only an absent source may be retried.
import { createHash } from 'node:crypto';
import type { ObservationLedger } from '../kernel/obs.ts';
import { projectOutput, type ProjectionSpec } from '../kernel/tool-batch.ts';

interface Lookup {
  attrs: Readonly<Record<string, string>>;
  fresh: readonly string[];
  request: number;
  cap: number;
  projection: ProjectionSpec | null;
  defaultHead: number;
}

type Result =
  | { status: 'failed'; detail: string; missing?: boolean }
  | { status: 'ok'; detail: string; output: string; handle: string;
      log: Record<string, unknown>; range?: { from: number; to: number } };

function unsigned(raw: string): boolean {
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw));
}

function failed(detail: string, missing = false): Result {
  return { status: 'failed', detail, missing };
}

function queryMiss(obs: ObservationLedger, handles: readonly string[], ref: string, query: string): Result {
  const candidates = handles
    .flatMap(h => obs.queryCandidates(h, query, { limit: 3, maxChars: 2000 }))
    .sort((a, b) => (b.score - a.score) || (a.line - b.line))
    .slice(0, 3);
  const hints = candidates.map(c =>
    `L${c.line} ${c.text}${c.score === 0 ? '（无查询词命中，文件头部行）' : `（命中 ${c.score} 次）`}`);
  let output = `query 未命中：${query}（handle=${ref} 中不存在该字面量）。先按候选行段用 from_line/to_line 取回，或改用 offset=<字符位置> / symbol=<符号名>。`;
  if (hints.length) output += `\n候选行段（按查询词命中数排序，≤3 条）：\n${hints.join('\n')}`;
  if (output.length > 2000) output = `${output.slice(0, 1990)}…（已截断）`;
  return { status: 'ok', output, handle: ref, detail: 'query-not-found',
    log: { detail: 'query-not-found', query, candidates: candidates.map(c => c.line) } };
}

export class PeekRetrieval {
  readonly #obs: ObservationLedger;
  readonly #windows = new Map<string, { hash: string; request: number }>();
  #used = 0;

  constructor(obs: ObservationLedger) {
    this.#obs = obs;
  }

  beginTurn(): void { this.#used = 0; }

  // A hash is evidence of delivery only while the original is still in context.
  invalidate(): void { this.#windows.clear(); }

  #exhausted(handle: string, cap: number): Result {
    const used = this.#used;
    const remaining = Math.max(0, cap - used);
    const output = remaining === 0
      ? `[budget] 本回合取回已达上限：已用 ${used} / 上限 ${cap} 字符，剩余 0。`
        + '本回合无法再取回正文：请下回合继续，或先用 tf-grep/tf-glob 把范围缩到下一次够用的窗口。'
      : `[budget] 本次取回会超预算：已用 ${used} / 上限 ${cap} 字符，剩余 ${remaining}。`
        + `建议：把本次取回窗口缩到 ≤${remaining} 字符（from_line..to_line），或先用 tf-grep/tf-glob 缩小范围，或下回合继续。`;
    return { status: 'ok', output, handle, detail: 'peek-budget-exhausted', log: { status: 'peek-budget', used, cap } };
  }

  lookup(input: Lookup): Result {
    const { attrs, fresh, request, cap } = input;
    const { from_line: lo, to_line: hi, query, symbol, handle: ref = '' } = attrs;
    if ((lo !== undefined && !unsigned(lo)) || (hi !== undefined && !unsigned(hi))) {
      return failed(`invalid-line-range: from_line=${lo ?? '-'} to_line=${hi ?? '-'}（tf-peek 行号须为非负整数）`);
    }
    const offset = attrs.offset_chars ?? attrs.offset;
    const limit = attrs.limit_chars ?? attrs.limit;
    if (offset !== undefined && !unsigned(offset)) {
      return failed(`invalid-offset:${offset}（tf-peek offset/offset_chars 须为非负整数字符位置）`);
    }
    if (limit !== undefined && (!unsigned(limit) || Number(limit) < 1)) {
      return failed(`invalid-limit:${limit}（tf-peek limit/limit_chars 须为正整数字符数）`);
    }

    const remaining = cap > 0 ? Math.max(0, cap - this.#used) : Number.MAX_SAFE_INTEGER;
    const handles = fresh.filter(h => this.#obs.contentOf(h) !== null);
    if (!handles.length) return failed(`unknown-handle:${ref}`, true);
    if (offset !== undefined || query || limit !== undefined) {
      if (!remaining) return this.#exhausted(ref, cap);
      const size = limit === undefined ? remaining : Math.min(remaining, Number(limit));
      for (const handle of handles) {
        const hit = this.#obs.recallText(handle, { offset: Number(offset ?? 0), query, limit: size });
        if (!hit) continue;
        const { text, start, end, continuation } = hit;
        this.#used += text.length;
        return { status: 'ok', handle, detail: `${text.length} chars（offset/query 字符级取回）`,
          output: `chars ${start}-${end}${continuation === null ? '' : `（${continuation}）`}\n${text}`,
          log: { offset, query, chars: text.length } };
      }
      return query ? queryMiss(this.#obs, handles, ref, query) : failed(`offset-out-of-range:${offset}（handle=${ref}）`);
    }
    if (symbol) {
      for (const handle of handles) {
        const hit = this.#obs.peekBySymbol(handle, symbol, request);
        if (!hit) continue;
        if (hit.text.length > remaining) return this.#exhausted(handle, cap);
        this.#used += hit.text.length;
        return { status: 'ok', handle, detail: `${hit.text.length} chars（symbol=${symbol} → L${hit.line}）`,
          output: `L${hit.from}-${hit.to}（符号 ${symbol} 定义于 L${hit.line}，±40 行窗口）\n${hit.text}`,
          log: { symbol, line: hit.line, chars: hit.text.length } };
      }
      return failed(`unknown-symbol:${symbol}（handle=${ref}）——用 tf-grep 先定位符号所在文件，或核对 handle`);
    }
    return this.#lines(input, handles[0]!, Number(lo ?? 1), Number(hi ?? Number.MAX_SAFE_INTEGER), remaining);
  }

  #lines(input: Lookup, handle: string, from: number, to: number, remaining: number): Result {
    const { request, projection, defaultHead, cap } = input;
    // A selector must run on the requested lines, not just the missing fragments.
    const span = this.#obs.peekWithLedger(handle, from, to, request, { ignoreDelivered: projection !== null });
    if (!span) return failed(`unknown-handle:${handle}`, true);
    const range = { from, to };
    if (span.kind === 'unchanged') {
      return { status: 'ok', handle, range, output: span.line, detail: `${span.line.length} chars（span 命中：不重发正文）`,
        log: { spanKind: span.kind, chars: span.line.length } };
    }
    const projected = projection && projectOutput(span.text, projection, defaultHead);
    if (projected && 'error' in projected) return failed(String(projected.error));
    const output = projected?.text ?? span.text;
    // With span tracking disabled, deduplicate identical full windows. Never
    // use a filtered preview or a partial response as proof of full delivery.
    if (!this.#obs.spanLedgerEnabled && !projected && span.kind === 'content' && span.from <= span.to) {
      const key = `${span.handle}|L${from}-${to}`;
      const hash = createHash('sha256').update(output).digest('hex').slice(0, 16);
      const seen = this.#windows.get(key);
      if (seen?.hash === hash) {
        return { status: 'ok', handle, range, detail: 'unchanged（同区间重复 peek）',
          output: `[unchanged] ${handle} L${from}-${to}（与 req#${seen.request} 投递内容一致，未变化）。`
            + '要找别的内容：先 tf-grep 定位行号，或用 tf-peek offset=<字符位置>（offset_chars 不是行号）。',
          log: { kind: 'peek-unchanged', from, to } };
      }
      if (output.length <= remaining) this.#windows.set(key, { hash, request });
    }
    if (output.length > remaining) return this.#exhausted(handle, cap);
    if (!projected) this.#obs.recordDelivered(span.handle, span.from, span.to, request);
    this.#used += output.length;
    return { status: 'ok', handle, range, output,
      detail: `${output.length} chars${span.kind === 'partial' ? `（${span.note}）` : ''}`,
      log: { chars: output.length, bodyChars: span.text.length, spanKind: span.kind } };
  }
}
