import { capFeedbackText } from '../../kernel/obs.ts';
import { ProgressAdvice } from '../../kernel/progress.ts';
import type { RenderMessage } from '../../kernel/render.ts';
import { orderTailBlocksForCache } from '../../kernel/tail-order.ts';
import { planToolIndex } from '../../kernel/tool-index.ts';
import type { ContextReplay } from '../context/context-replay.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import { MAX_TRUNCATION_RETRIES, isDurableBlock } from '../driver/policy.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type {
  TaskState,
  TurnState,
  StepState,
  DriverCounters,
  ConversationState,
  CommandState,
} from '../driver/state.ts';
import type { ObservationDelivery } from './observation-delivery.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import type { RequestAssembly } from '../context/request-assembly.ts';
import type { StepFeedback } from './step-feedback.ts';
import { truncationNudge } from '../turn-feedback.ts';
import type { StreamOutcome } from './request-pipeline.ts';

type Injections = ReturnType<StepFeedback['buildInjections']>;

// A preview can be discarded on completion. The commit only runs on continuation.
export interface StepDraft {
  injections: Injections;
  stepProgressed: boolean;
  changed: boolean;
  truncated: boolean;
  retryTruncation: boolean;
  protocolRepair: boolean;
  promotion: { seq: number; block: { role: 'user'; content: string } } | null;
}

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly frame: StepState;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly dispatch: CommandState;
  readonly assembly: RequestAssembly;
  readonly replayLog: ContextReplay;
  readonly prefetcher: ReadPrefetch;
  readonly delivery: ObservationDelivery;
  readonly feedbackBuilder: StepFeedback;
}

export class StepContinuation {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  preview(turn: number, step: number, streamOutcome: StreamOutcome, progress: ProgressAdvice): StepDraft {
    const { journal, round, frame, timeline, dispatch, assembly, feedbackBuilder } = this.#deps;
    const shellHistory = frame.shell?.history();
    if (shellHistory) {
      const { settings } = this.#deps;
      settings.renderer.appendHistory({ role:'assistant', content:shellHistory, source:settings.modelSource() });
    }
    if (frame.functionStep || frame.streamResults?.size) timeline.lastStepDigest = null;
    else assembly.commitStepDigest();
    // A genuine tool call ends a sequence of format errors even if the
    // shell exits nonzero or a peek returns no new data. Those are tool results.
    const stepProgressed =
      frame.stepCommandIds.some(id => {
        if (frame.stepRejected.has(id)) return false;
        const rec = dispatch.commands.get(id);
        return rec?.status === 'ok' || rec?.status === 'failed';
      }) || frame.stepNatives.length > 0;
    if (stepProgressed) {
      round.invokeEchoNudges = 0;
      round.fakeWriteNudges = 0;
      round.protocolEchoNudges = 0;
    }
    const issues = feedbackBuilder.collectIssues();
    const changed = frame.evidence.programChanged || frame.evidence.programWrites.size > 0 || frame.stepWrites.some(rec => rec.status === 'ok');
    if (changed) this.#deps.memory.nativePages.clear();
    const injections = feedbackBuilder.buildInjections(issues);
    let returnedChars = 0;
    if (frame.functionStep && this.#deps.settings.source.streamProbes === 'native' && !issues.length) {
      for (const text of frame.functionStep.step.results.values()) returnedChars += text.length;
      returnedChars = Math.max(returnedChars, frame.evidence.programResultChars);
    }
    const loopId = frame.evidence.processLoopId;
    const interval = loopId ? dispatch.commands.get(loopId)?.nativeInterval : undefined;
    const advice = progress.observe({
      processLoopMs: interval?.end === undefined ? undefined : interval.end - interval.start,
      step, returnedChars,
      native: !!frame.functionStep && this.#deps.settings.source.streamProbes === 'native' && !!this.#deps.settings.program?.projection,
      measuredCommands: frame.evidence.measuredCommands,
      pwshQuoting: frame.evidence.pwshQuoting,
      shellTextMismatch: frame.evidence.shellTextMismatch,
      tableSource: frame.evidence.tableSource,
      tableSave: frame.evidence.tableSave,
      timing: frame.evidence.timing,
      profile: frame.evidence.profile,
      keys: frame.evidence.keys,
      reasoning: streamOutcome.reasoningChars,
      repetitive: streamOutcome.repetitive,
      changed,
      writes: [...frame.evidence.programWrites, ...frame.stepWrites
        .filter(rec => rec.status === 'ok' && rec.cmd.name === 'tf-write')
        .map(({ cmd }) => [cmd.attrs.path ?? '', cmd.id] as const)],
    });
    if (advice) {
      journal.write('plugin:tf-agent/note', { note: advice.note, turn, step });
      if (!frame.functionStep)
        injections.blocks.push({ role: 'user', content: '[tf-stream:reasoning] ' + advice.text });
    }
    if (frame.functionStep) assembly.commitFunctionStep(frame.functionStep, turn, step, advice?.text);
    const { truncated, retryTruncation, protocolRepair } = this.#repairs(turn, injections);
    const promotion = this.#promote(injections);
    return { injections, stepProgressed, changed, truncated, retryTruncation, protocolRepair, promotion };
  }

  #repairs(turn: number, injections: Injections) {
    const { env, journal, memory, round } = this.#deps;
    const truncated = round.truncation !== null;
    const retryTruncation = truncated && round.truncationRetries < MAX_TRUNCATION_RETRIES;
    if (round.truncation !== null && retryTruncation) {
      round.truncationRetries += 1;
      const pending = round.truncation;
      injections.blocks.push({
        role: 'user',
        content:
          pending.reason === 'reasoning-limit'
            ? '[tf-stream:truncated] 上一请求只包含推理，输出已中断。可沿用已有信息继续。'
            : truncationNudge(pending),
      });
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'output-truncated',
        detail: `${round.truncation.reason}（第 ${round.truncationRetries} 次续写）`,
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'output-truncated',
        reason: round.truncation.reason,
        retry: round.truncationRetries,
        turn,
      });
    }
    const protocolRepair = env.repairs.size > 0;
    for (const [kind, content] of env.repairs) {
      injections.blocks.push({ role: 'user', content });
      injections.stage(() => {
        if (env.repairs.get(kind) === content) env.repairs.delete(kind);
        if (kind === 'attribute') memory.attrSyntaxGuided = true;
        if (kind === 'closer') memory.strayCloseGuided = true;
      });
    }
    const shellNudge = env.shell.nudge;
    if (shellNudge !== null) {
      injections.blocks.push({ role: 'user', content: shellNudge });
      injections.stage(() => {
        if (env.shell.nudge === shellNudge) env.shell.nudge = null;
      });
    }
    return { truncated, retryTruncation, protocolRepair };
  }

  #promote(injections: Injections): StepDraft['promotion'] {
    const { settings, dispatch, delivery } = this.#deps;
    const promoted = settings.obs.noteStep(injections.highInjected);
    // 0.5.3r1：升格块此前直接拿骨架全文（实测 200 行 error 的骨架 41081 字符 > 原文），
    // 是 P1-1 之外最后一个整块泄漏口。这里与普通观测走同一个注入上限。
    const promotedText =
      promoted === null
        ? ''
        : capFeedbackText((promoted.payload as { rendered?: string }).rendered ?? '', settings.values.toolResultChars)
            .text;
    const promotedBlock: { role: 'user'; content: string } | null =
      promoted !== null &&
      !dispatch.reportedObservations.has(promoted.seq) &&
      // 延迟写入已有回执，不单独升格。
      !delivery.promotedDelayedSuccess(promoted)
        ? {
            role: 'user',
            content: `[tf-stream:observation handle=${promoted.handle ?? ''} key=starvation-promoted]\n${promotedText}\n（细节用 tf-peek handle="${promoted.handle}" from_line=.. to_line=.. 取回）`,
          }
        : null;
    // 未装配为反馈块时回退内核计数。
    if (promoted !== null && promotedBlock === null) settings.obs.discardInjection();
    return promoted && promotedBlock ? { seq: promoted.seq, block: promotedBlock } : null;
  }

  commit(turn: number, step: number, draft: StepDraft): void {
    const { settings, memory, counters, timeline, dispatch, replayLog, prefetcher, delivery } = this.#deps;
    const { injections, promotion } = draft;
    if (promotion) {
      dispatch.reportedObservations.add(promotion.seq);
      injections.blocks.push(promotion.block);
      delivery.noteFeedback('handle', promotion.block.content);
    }
    injections.commit();

    // ---- INJECTING：O3 句柄目录差分（追加区）+ 易变尾注入，发下一请求 ----
    const delta = settings.obs.directoryDelta(timeline.deltaCursor);
    const maxSeq = [...delta.added, ...delta.changed, ...delta.stale].reduce(
      (m, e) => Math.max(m, e.seq),
      timeline.deltaCursor,
    );
    timeline.deltaCursor = maxSeq;
    settings.renderer.appendHandleDelta(delta);

    // S2-6/S3-9：预取窗口消费只在**实际发请求**的装配路径执行（上面所有收束 break
    // 分支都到不了这里）——不发请求的装配不再白烧一次消费窗口。
    const prefetchBlocks = prefetcher.consumePrefetchWindow();
    // 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开的索引行（nativeTools 通道；默认关）。
    // 同预取指针纪律：只在**实际发请求**的装配路径注入（纯内容函数，无状态消费，
    // 不构成额外重入事由——否则索引块会把每次装配都变成重入，回合永不收敛）。
    const toolIndexBlocks: Array<{ role: 'user'; content: string }> = [];
    // S2-16（P8-r1）：plan 投影模式不注入索引尾块——wire 侧本来就不套索引（见 #toolIndexForWire
    // 调用处的 assemblyPolicy 判定），尾块再声称"其余工具已按需展开"就是假陈述且会虚报账本。
    if (
      settings.values.assemblyPolicy !== 'plan' &&
      settings.values.toolIndexing.enabled &&
      settings.values.nativeTools &&
      settings.currentSurface !== undefined &&
      settings.currentSurface.schemas.length > 0
    ) {
      const plan = planToolIndex(
        settings.currentSurface.schemas,
        [...memory.toolIndexRevealed],
        settings.values.toolIndexing,
      );
      if (plan.mode === 'index') {
        toolIndexBlocks.push({ role: 'user', content: plan.indexLine });
        delivery.noteFeedback('handle', plan.indexLine);
      }
    }
    let tail: RenderMessage[] = [...injections.blocks, ...prefetchBlocks, ...toolIndexBlocks];
    // 上面所有收敛/阻断分支都已 break，不会白记账、也不会白读内容。
    const replays = replayLog.materializeReplays();
    if (replays.length > 0) tail = [...tail, ...replays];
    counters.injectedChars += tail.reduce((n, b) => n + b.content.length, 0);
    // v0.4.0（自 0.3.3 回流）缓存友好排序：durable 块（observation/peek/replay/tool-result/
    // plan/receipt）前置，非 durable 块（error/nudge/closeout）后置。理由在 #commitDeliveredTail：
    // 只有 durable 块会转正进历史，一旦非 durable 块夹在 durable 块**前面**，转正后的历史
    // 就在那一处与上一请求的 prompt 分叉——其后所有 durable 块（一次读注入可达上万字符）
    // 全部退化成未缓存输入。两组内部保持原有相对顺序，durable 子序列单调不破（P0-6 的
    // promised 承诺只覆盖该子序列，排序不影响其逐字节一致性）。
    // 0.5.4（P7d）：cacheAwareAssembly=true（默认）时升级为三层「稳定 → 易变」排序
    // （kernel/tail-order.ts：批次观测/合并块/回执 → 取回/结果面/计划 → 错误/交互块）；
    // 层判定是纯内容函数（块头前缀），会话内恒定——装配顺序一旦确立不在后继请求改变
    // （设计约束，不是副作用）。false = 保留上面这行 v0.4.0 二分现状（逐字节一致的回退点）。
    tail = settings.values.cacheAwareAssembly
      ? orderTailBlocksForCache(tail)
      : [...tail.filter(isDurableBlock), ...tail.filter(b => !isDurableBlock(b))];
    settings.renderer.setTail(tail);
    // v0.3.2：这批尾块会随下一请求发出；发出后由 #commitDeliveredTail 转正为历史。
    timeline.deliveredTail = {
      turn,
      step,
      blocks: tail.map(b => ({ role: (b.role ?? 'user') as RenderMessage['role'], content: b.content })),
    };
  }
}
