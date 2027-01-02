import { evidenceLines, focusWords, foldRuns } from '../../kernel/attention.ts';
import { compactObservationEvidence } from '../../kernel/compaction-governance.ts';
import { capFeedbackText, classifyTool, renderReadIndex } from '../../kernel/obs.ts';
import { projectToolResult } from '../../kernel/projection.ts';
import { redactSecrets } from '../../kernel/security.ts';
import { projectOutput } from '../../kernel/tool-batch.ts';
import { resolveRuntimeWindow } from '../compaction-runtime.ts';
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, StepState, DriverCounters, CommandState } from '../driver/state.ts';
import type { ObservationEntry } from '../driver/types.ts';
import type { ObservationDelivery } from './observation-delivery.ts';
import { contentTokenWeight } from '../request-messages.ts';
import {
  READ_PREVIEW_CHARS,
  RECEIPT_TABLE_MAX,
  contentFingerprint,
  normalizeTaskPath,
  observationKey,
  observationToolName,
  readFeedbackBody,
  readPreviewBody,
} from '../tool-results.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { ObservationResult } from '../../kernel/obs.ts';
import type { FeedbackBatch } from './step-feedback.ts';

type Body = { body: string; feedbackClass: ObservationEntry['kind']; incomplete?: boolean };
type ReadWindow = { remaining: number; readInputLimit: number; receiptSeq: number };

interface Dependencies {
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly frame: StepState;
  readonly counters: DriverCounters;
  readonly dispatch: CommandState;
  readonly delivery: ObservationDelivery;
}

export class ObservationFeedback {
  readonly #deps: Dependencies;
  #receiptSeq = 0;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  append(batch: FeedbackBatch): void {
    const { settings, frame, dispatch, delivery } = this.#deps;
    const { blocks, stage } = batch;
    const readBudget =
      settings.values.readFeedbackBudgetPerRequest > 0
        ? settings.values.readFeedbackBudgetPerRequest
        : Number.POSITIVE_INFINITY;
    const configuredInput = settings.effectiveLimits().maxInputTokens;
    const readInputLimit =
      configuredInput > 0 && settings.values.governance.enabled && settings.values.surfaceCompaction
        ? resolveRuntimeWindow({
            model: settings.values.model,
            configuredMaxInput: configuredInput,
            highWater: settings.effectiveWatermarks().highWater,
            governance: settings.values.governance,
          }).maxInput
        : 0;
    // 0.5.4（P2）：先收集、后发块——关闭合批时逐条原样发（逐字节 = P1）。
    const entries: ObservationEntry[] = [];
    const window: ReadWindow = { remaining: readBudget, readInputLimit, receiptSeq: this.#receiptSeq };
    for (const rec of dispatch.pendingFeedback) {
      const obs = rec.observation;
      if (rec.status !== 'ok' || obs?.info_gain !== 'full' || obs.payload.kind !== 'skeleton') continue;
      if (delivery.silentDelayedSuccess(rec) || dispatch.reportedObservations.has(obs.seq)) continue;
      stage(() => dispatch.reportedObservations.add(obs.seq));
      const result =
        rec.cmd.name === 'tf-read'
          ? this.#read(rec, obs, obs.payload.rendered, batch, window)
          : this.#tool(rec, obs, obs.payload.rendered, batch);
      entries.push('body' in result ? this.#render(rec, obs, result, batch) : result);
    }
    batch.highInjected = entries.length > 0;
    const noteFeedback = (kind: 'full' | 'dedup' | 'handle', content: string): void => {
      stage(() => delivery.noteFeedback(kind, content));
    };
    const remaining = entries.filter(entry => {
      if (!entry.cmdId || !(frame.streamResults?.take(entry.cmdId, entry.content) ||
          frame.functionStep?.take(entry.cmdId, entry.content))) return true;
      noteFeedback(entry.kind, entry.content);
      return false;
    });
    delivery.emitObservationEntries(blocks, remaining, noteFeedback);
  }

  #receipt(
    rec: CommandRecord,
    obs: ObservationResult,
    full: string | null,
    batch: FeedbackBatch,
    window: ReadWindow,
  ): ObservationEntry {
    const { journal, dispatch } = this.#deps;
    const lines = full === null ? 'unknown' : String(full.split('\n').length);
    const fp = full === null ? 'unavailable' : contentFingerprint(full);
    const receiptNo = ++window.receiptSeq;
    const receiptContent =
      `[tf-stream:receipt handle=${obs.handle ?? ''} path=${rec.cmd.attrs['path']} lines=${lines} sha256=${fp} receipt=${receiptNo}]` +
      `\n该路径由你本任务的 tf-write 写入，写入成功（写失败会有 [tf-stream:error]；没有错误注入即写成功）。` +
      `本次 tf-read 不回灌正文（装配策略 selfReadFeedback="receipt"）——你当前上下文里未必有原文。` +
      `需要原文时：tf-peek handle="${obs.handle}" 取回（句柄正文 = 落盘后的文件内容，可按行段取）；` +
      `或把 selfReadFeedback 切回 "full" 后 tf-read 将与其他文件一样回灌全文。需要复读本回执用 tf-peek handle="receipt:${receiptNo}"。`;
    batch.stage(() => {
      this.#receiptSeq = receiptNo;
      dispatch.receipts.set(receiptNo, receiptContent);
      // S3-E（R3）：回执表有界——超限淘汰最旧（插入序），台账可见。
      while (dispatch.receipts.size > RECEIPT_TABLE_MAX) {
        const oldest = dispatch.receipts.keys().next().value;
        if (oldest === undefined) break;
        dispatch.receipts.delete(oldest);
        journal.write('plugin:tf-agent/cache', {
          cause: 'receipt-table-trimmed',
          receipt: oldest,
          kept: RECEIPT_TABLE_MAX,
        });
      }
    });
    return { cmdId: rec.cmd.id, content: receiptContent, kind: 'handle' };
  }

  #read(
    rec: CommandRecord,
    obs: ObservationResult,
    rendered: string,
    batch: FeedbackBatch,
    window: ReadWindow,
  ): Body | ObservationEntry {
    const { journal, settings, memory, frame, counters, delivery } = this.#deps;
    const readHandle = obs.handle ?? '';
    const spanView =
      settings.values.spanLedger && readHandle !== ''
        ? settings.obs.peekWithLedger(readHandle, 1, Number.MAX_SAFE_INTEGER, counters.requestCount, {
            countRequest: false,
          })
        : null;
    const full =
      spanView !== null
        ? spanView.kind === 'unchanged'
          ? null
          : spanView.text
        : settings.obs.peek(readHandle, 1, Number.MAX_SAFE_INTEGER);
    const selfWritten =
      settings.values.selfReadFeedback !== 'full' &&
      typeof rec.cmd.attrs['path'] === 'string' &&
      memory.writtenPaths.has(normalizeTaskPath(rec.cmd.attrs['path']));
    if (selfWritten) return this.#receipt(rec, obs, full, batch, window);
    const { stage } = batch;
    if (spanView !== null && spanView.kind === 'unchanged') {
      const unchanged =
        frame.functionStep?.observation(rec.cmd.id, null, spanView.line) ??
        `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${spanView.line}` +
          `\n（这段正文已在你上文，不要重复整读同一范围；定位用 tf-grep pattern=.. path=..，` +
          `要具体行段用 tf-peek handle="${obs.handle ?? ''}" from_line=.. to_line=..）`;
      return { cmdId: rec.cmd.id, content: unchanged, kind: 'dedup' };
    }
    if (spanView !== null && spanView.kind === 'partial') {
      // 部分重叠：只补新增区间（span 账本剪掉已投递部分），原文按句柄仍可取回
      const partialBody = `${spanView.text}\n（${spanView.note}）`;
      const partialContent =
        frame.functionStep?.observation(rec.cmd.id, obs.handle, partialBody) ??
        `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${partialBody}\n（细节用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 取回）`;
      if (obs.handle !== null) {
        stage(() => settings.obs.recordDelivered(obs.handle!, spanView.from, spanView.to, counters.requestCount));
      }
      return { cmdId: rec.cmd.id, content: partialContent, kind: 'dedup' };
    }
    const projSpec = delivery.projectionSpecFor(rec.cmd);
    const projAttempt =
      projSpec !== null && full !== null ? projectOutput(full, projSpec, settings.values.toolBatch.defaultHead) : null;
    const projected = projAttempt !== null && !('error' in projAttempt);
    const effectiveFull = projAttempt !== null && !('error' in projAttempt) ? projAttempt.text : full;
    const readRepeat =
      full === null || projected ? null : delivery.repeatObservationNotice(full, obs.handle, batch.seen);
    if (readRepeat !== null) return { body: readRepeat, feedbackClass: 'dedup' };
    if (
      settings.values.peekIndex &&
      settings.values.maxReadChars > 0 &&
      effectiveFull !== null &&
      effectiveFull.length > settings.values.maxReadChars
    ) {
      const spans = settings.obs.deliveredSpanList(obs.handle ?? '').map(s => ({ from: s.from, to: s.to }));
      const indexText = renderReadIndex(effectiveFull, {
        delivered: spans,
        anchorEvery: settings.values.peekAnchorEvery,
      });
      const indexTextWithHint = `${indexText}\n（正文超过读取上限 ${settings.values.maxReadChars} 字符：只投索引；用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 按窗口取回）`;
      return { body: indexTextWithHint, feedbackClass: 'handle' };
    }
    const { readInputLimit } = window;
    const readLimit = settings.values.readFeedbackLimit;
    let body =
      effectiveFull !== null && readLimit > 0
        ? readFeedbackBody(effectiveFull, rendered, readLimit)
        : (effectiveFull ?? rendered);
    // v0.4.0（自 0.3.3 回流）单请求读注入预算：一次读多文件时不再把每个文件的全文都
    // 塞进同一请求（真机 13 步会话 step 3：单请求 5916 个未缓存 token，占全会话未缓存
    // 输入的 47%）。预算内给全文，超出给"头 800 字符 + 句柄"，下一请求用 tf-peek 精确
    // 补全——把大块新内容摊平到多个请求，每个请求只新增它这一步真正要看的那份。
    let previewed = false;
    if (body.length > window.remaining) {
      body = readPreviewBody(effectiveFull, rendered, READ_PREVIEW_CHARS);
      previewed = true;
    }
    const overWindow =
      !previewed && obs.handle !== null && readInputLimit > 0 && contentTokenWeight(body) > readInputLimit * 0.8;
    if (overWindow) {
      const beforeChars = body.length;
      const evidence = compactObservationEvidence(`observation\n${body}`);
      const preview = capFeedbackText(body, Math.max(2, Math.min(8_000, Math.floor(readInputLimit * 0.45)))).text;
      body = `${preview}\n${evidence}\n（原文超出单次上下文预算；用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 分段取回）`;
      previewed = true;
      journal.write('plugin:tf-agent/cache', {
        cause: 'oversized-read-preview',
        cmdId: rec.cmd.id,
        beforeChars,
        afterChars: body.length,
        readInputLimit,
      });
    }
    window.remaining = Math.max(0, window.remaining - body.length);
    // v0.4.3（P0-7①）：与 readFeedbackBody 同分支的分类——全文 ≤ 上限且未因预算降级
    // = full；取不到原文（骨架）、超限截断或预算降级 = handle（指针 + 句柄）。
    // P7c：投影形态恒为 handle（进入上下文的是声明形状，不是原文——不虚报 full）。
    const feedbackClass = projected
      ? 'handle'
      : !previewed && effectiveFull !== null && (readLimit <= 0 || effectiveFull.length <= readLimit)
        ? 'full'
        : 'handle';
    const fitsObservation =
      settings.values.observationMaxChars <= 0 || body.length <= settings.values.observationMaxChars;
    if (
      fitsObservation &&
      !projected &&
      effectiveFull !== null &&
      obs.handle !== null &&
      !previewed &&
      (readLimit <= 0 || effectiveFull.length <= readLimit)
    ) {
      const handle1 = obs.handle;
      const toLine = effectiveFull.split('\n').length;
      stage(() => settings.obs.recordDelivered(handle1, 1, toLine, counters.requestCount));
    } else if (
      fitsObservation &&
      !projected &&
      effectiveFull !== null &&
      obs.handle !== null &&
      previewed &&
      !overWindow
    ) {
      const deliveredLines = effectiveFull.slice(0, READ_PREVIEW_CHARS).split('\n').length - 1;
      if (deliveredLines > 0) {
        const handle2 = obs.handle;
        stage(() => settings.obs.recordDelivered(handle2, 1, deliveredLines, counters.requestCount));
      }
    }
    if (fitsObservation && full !== null && feedbackClass === 'full') {
      delivery.markObservationDelivered(full, obs.handle, batch.seen);
    }
    return { body, feedbackClass };
  }

  #tool(rec: CommandRecord, obs: ObservationResult, rendered: string, batch: FeedbackBatch): Body | ObservationEntry {
    const { journal, settings, memory, delivery } = this.#deps;
    if (rec.cmd.name === 'tf-code' && rec.output !== undefined) {
      return { body: redactSecrets(rec.output), feedbackClass: 'full' };
    }
    const stored = delivery.storeResultIfLarge(rec, obs, batch.stage);
    if (stored !== null) return { cmdId: rec.cmd.id, content: stored, kind: 'handle' };
    const rawForProjection = obs.handle !== null ? (settings.obs.contentOf(obs.handle) ?? rendered) : rendered;
    // 只对「测试/命令/搜索」类结果做确定性投影；office/tf-call 等结构化结果
    // 保持既有裁剪面（head/tail 投影会破坏其字段结构）。
    const projectable =
      rec.cmd.name === 'tf-bash' ||
      rec.cmd.name === 'tf-code' ||
      rec.cmd.name === 'tf-grep' ||
      rec.cmd.name === 'tf-glob';
    let projection = projectable
      ? projectToolResult({
          tool: rec.cmd.name,
          ok: rec.status === 'ok',
          text: rawForProjection,
          handle: obs.handle ?? '',
          policy: settings.values.resultProjection,
        })
      : { projected: false as const, text: rawForProjection, reason: 'not-projectable', savedChars: 0 };
    if (
      projectable &&
      settings.values.resultProjection.enabled &&
      obs.handle &&
      rawForProjection.length >= settings.values.resultProjection.thresholdChars
    ) {
      const folded = foldRuns(rawForProjection);
      const cap = settings.values.toolResultChars || Infinity;
      if (folded && folded.length + 96 < cap && (!projection.projected || folded.length < projection.text.length)) {
        const text = '[tf-stream:projection handle=' + obs.handle + ' runs]\n' + folded;
        projection = { projected: true, text, reason: 'run-length', savedChars: rawForProjection.length - text.length };
      } else if (projection.projected) {
        const terms = focusWords([...memory.activeSteerBlocks, memory.taskPromptText].join('\n'));
        const extra = evidenceLines(rawForProjection, terms, 4).filter(
          row => !projection.text.includes(row.slice(row.indexOf(' ') + 1)),
        );
        const text = [projection.text, ...extra].join('\n');
        if (text.length <= cap && text.length < rawForProjection.length * 0.8)
          projection = { ...projection, text, savedChars: rawForProjection.length - text.length };
      }
    }
    if (projection.projected) {
      journal.write('plugin:tf-agent/cache', {
        cause: 'result-projection',
        cmdId: rec.cmd.id,
        tool: rec.cmd.name,
        reason: projection.reason,
        savedChars: projection.savedChars,
        beforeChars: rawForProjection.length,
        afterChars: projection.text.length,
      });
      return { body: projection.text, feedbackClass: 'handle', incomplete: true };
    }
    const capped = capFeedbackText(rawForProjection, settings.values.toolResultChars);
    if (capped.truncated) {
      journal.write('plugin:tf-agent/cache', {
        cause: 'tool-result-capped',
        cmdId: rec.cmd.id,
        tool: rec.cmd.name,
        omittedChars: capped.omitted,
        cap: settings.values.toolResultChars,
      });
    }
    return { body: capped.text, feedbackClass: 'handle', incomplete: capped.truncated };
  }

  #render(rec: CommandRecord, obs: ObservationResult, value: Body, batch: FeedbackBatch): ObservationEntry {
    const { journal, settings, frame, delivery } = this.#deps;
    let { body, feedbackClass, incomplete } = value;
    const obsCap = settings.values.observationMaxChars;
    if (obsCap > 0 && body.length > obsCap) {
      const hardCapped = capFeedbackText(body, obsCap);
      if (hardCapped.truncated) {
        incomplete = true;
        body = hardCapped.text;
        journal.write('plugin:tf-agent/cache', {
          cause: 'observation-capped',
          cmdId: rec.cmd.id,
          tool: rec.cmd.name,
          omittedChars: hardCapped.omitted,
          cap: obsCap,
        });
      }
    }
    if (rec.cmd.name === 'tf-grep' && /^no matches\b/i.test(body.trim())) {
      const pat = rec.cmd.attrs['pattern'] ?? '';
      const p = rec.cmd.attrs['path'] ?? '';
      body = `未命中：pattern="${pat}"${p !== '' ? ` path="${p}"` : ''}（整份目标已扫描；默认区分大小写，忽略大小写用 (?i)）\n${body}`;
    } else if (rec.cmd.name === 'tf-grep' || rec.cmd.name === 'tf-glob') {
      // v0.6.3（成本轮）：命中结果同样回显 pattern/path，模型不必凭记忆把结果对上调用
      //（lb2 的十次盲 grep 主因；key 已绑定 pattern，这里再给出人类可读的一行）。
      const pat = rec.cmd.attrs['pattern'] ?? rec.cmd.attrs['query'] ?? '';
      const p = rec.cmd.attrs['path'] ?? rec.cmd.attrs['include'] ?? '';
      body = `pattern="${pat}"${p !== '' ? ` path="${p}"` : ''}\n${body}`;
    }
    if (!incomplete && rec.cmd.name !== 'tf-read' && rec.cmd.name !== 'tf-peek' && rec.cmd.name !== 'tf-history') {
      const repeat = delivery.repeatObservationNotice(body, obs.handle, batch.seen);
      if (repeat !== null) {
        body = repeat;
        feedbackClass = 'dedup';
      } else {
        delivery.markObservationDelivered(body, obs.handle, batch.seen);
      }
    }
    const observationContent = frame.streamResults?.owns(rec.cmd.id) ? body :
      frame.functionStep?.observation(rec.cmd.id, obs.handle, body) ??
      `[tf-stream:observation handle=${obs.handle ?? ''} key=${observationKey(rec.cmd)}]\n${body}` +
        (feedbackClass === 'dedup' ? '' : `\n（细节用 tf-peek handle="${obs.handle}" from_line=.. to_line=.. 取回）`);
    return {
      cmdId: rec.cmd.id,
      content: observationContent,
      kind: feedbackClass,
      ...(rec.batchId === undefined
        ? {}
        : {
            merge: {
              batchId: rec.batchId,
              family: classifyTool(observationToolName(rec.cmd)),
              handle: obs.handle ?? '',
              key: observationKey(rec.cmd),
              body,
            },
          }),
    };
  }
}
