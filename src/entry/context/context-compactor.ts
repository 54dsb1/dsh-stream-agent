import {
  mergeCheckpointWithLedger,
  parseSemanticCheckpoint,
  renderTwoLayerSummary,
} from '../../kernel/compaction-governance.ts';
import {
  compactionArmed,
  compactionArmedRatio,
  feedbackFillRatio,
  markCompactionPerformed,
} from '../../kernel/governor.ts';
import type { RenderMessage } from '../../kernel/render.ts';
import { archiveCompactionBlocks, sha256Text } from '../compaction-runtime.ts';
import type { ContextPressure } from './context-pressure.ts';
import type { ContextReplay } from './context-replay.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState, DriverCounters, ConversationState, CommandState } from '../driver/state.ts';
import type { FileBindings } from './file-bindings.ts';
import type { HistoryArchive } from './history-archive.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import { markPlannedRebase } from '../rebase-registry.ts';
import { contentTokenWeight, estimatePromptTokens } from '../request-messages.ts';
import { capText } from '../turn-feedback.ts';
import { CompactionTrigger, type CompactionWindow } from './compaction-trigger.ts';
import { CompactionPlanner, type CompactionHead, type CompactionMask } from './compaction-planner.ts';
import { ResultRetirement } from './result-retirement.ts';

// Commit one selected plan. Both paths archive original text before mutating history.
interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly dispatch: CommandState;
  readonly pressure: ContextPressure;
  readonly archiveIndex: HistoryArchive;
  readonly bindings: FileBindings;
  readonly replayLog: ContextReplay;
  readonly delivery: ObservationDelivery;
}

export class ContextCompactor {
  readonly #deps: Dependencies;
  readonly #trigger: CompactionTrigger;
  readonly #planner: CompactionPlanner;
  readonly #retirement: ResultRetirement;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#trigger = new CompactionTrigger(deps);
    this.#planner = new CompactionPlanner(deps);
    this.#retirement = new ResultRetirement(deps);
  }

  isPinnedTaskBlock(message: RenderMessage, index: number): boolean {
    return this.#trigger.isPinnedTaskBlock(message, index);
  }

  applyResultLifecycleCold(): void {
    this.#retirement.applyResultLifecycleCold();
  }

  async maybeCompactForInputBudget(turn: number, completedSteps: number): Promise<void> {
    const window = this.#trigger.evaluate(turn, completedSteps);
    if (!window) return;
    const plan = this.#planner.select(window, this.#trigger);
    if (!plan) return;
    if (plan.kind === 'mask') return this.#commitMask(window, plan);
    const summary = await this.#summary(window, plan);
    if (summary === undefined || this.#deps.env.aborted) return;
    this.#commitHead(window, plan, summary);
  }

  async #summary(window: CompactionWindow, head: CompactionHead): Promise<string | undefined> {
    const { env, journal, settings, memory, timeline, pressure } = this.#deps;
    const { governance, turn, estimated, decision, targetEstimateTokens, underHardPressure, minGain } = window;
    const { plan, projectSummary, auditedSummary, deterministicProjection, archivedIndices } = head;
    let { finalSummaryText } = head;
    if (
      governance.enabled &&
      governance.semanticCheckpoint &&
      env.ports.semanticCheckpoint !== undefined &&
      timeline.compactionCount % 3 === 0 &&
      timeline.semanticAttemptAtCompaction !== timeline.compactionCount &&
      estimated - deterministicProjection >= (underHardPressure ? 1 : minGain)
    ) {
      timeline.semanticAttemptAtCompaction = timeline.compactionCount;
      try {
        const openItems = [...(memory.plan?.items.keys() ?? [])];
        const evidence = capText(plan.summaryText, 6_000);
        const raw = await this.#requestSemanticCheckpoint(decision.reason, openItems, evidence);
        timeline.semanticCheckpoint = null;
        if (raw !== null) {
          const parsed = parseSemanticCheckpoint(raw);
          if (parsed.checkpoint !== null) {
            const merged = mergeCheckpointWithLedger(parsed.checkpoint, { openPlanIds: openItems });
            // Only literal facts from archived evidence or pinned user context may survive.
            if (merged.accepted) {
              const normalized = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
              const source = normalized([evidence, memory.taskPromptText, ...memory.activeSteerBlocks].join('\n'));
              const supported = (items: readonly string[]): string[] =>
                items.filter(item => item.trim() && source.includes(normalized(item)));
              timeline.semanticCheckpoint = {
                ...merged.checkpoint,
                facts: supported(merged.checkpoint.facts),
                decisions: supported(merged.checkpoint.decisions),
                invariants: supported(merged.checkpoint.invariants),
                failed_attempts: supported(merged.checkpoint.failed_attempts),
                open_items: openItems,
              };
              const kept = timeline.semanticCheckpoint;
              if (
                !kept.facts.length &&
                !kept.decisions.length &&
                !kept.invariants.length &&
                !kept.failed_attempts.length
              ) {
                timeline.semanticCheckpoint = null;
              }
            }
            journal.write('plugin:tf-agent/compaction', {
              event: 'semantic-checkpoint',
              turn,
              accepted: timeline.semanticCheckpoint !== null,
              ...(merged.conflict === undefined ? {} : { conflict: merged.conflict }),
              supplemented: merged.supplemented,
            });
          } else {
            timeline.semanticCheckpoint = null;
            journal.write('plugin:tf-agent/fault', {
              fault: 'semantic-checkpoint-invalid',
              turn,
              error: parsed.error ?? 'schema',
            });
          }
        }
      } catch (error) {
        timeline.semanticCheckpoint = null;
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'semantic-checkpoint-failed',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (
      governance.enabled &&
      governance.semanticCheckpoint &&
      timeline.semanticCheckpoint !== null &&
      plan.summaryText !== ''
    ) {
      const layered = auditedSummary(
        renderTwoLayerSummary({
          semantic: timeline.semanticCheckpoint,
          activityLines: plan.summaryText.split('\n'),
          maxSummaryChars: settings.values.maxSummaryChars,
          maxSemanticChars: governance.maxSemanticChars,
        }),
      );
      const layeredProjection = projectSummary(layered);
      if (
        estimated - layeredProjection >= (underHardPressure ? 1 : minGain) &&
        (deterministicProjection > targetEstimateTokens || layeredProjection <= targetEstimateTokens)
      ) {
        finalSummaryText = layered;
      }
    }
    const projected = projectSummary(finalSummaryText);
    if (governance.enabled && estimated - projected < (underHardPressure ? 1 : minGain)) {
      if (!timeline.compactionNoProgressLogged) {
        timeline.compactionNoProgressLogged = true;
        journal.write('plugin:tf-agent/fault', {
          fault: 'compaction-no-progress',
          turn,
          reason: 'insufficient-gain',
          estimated,
          projected,
          droppedBlocks: archivedIndices.length,
        });
      }
      pressure.clearOverflowPending();
      return;
    }
    return finalSummaryText;
  }

  async #requestSemanticCheckpoint(
    reason: string,
    openItems: readonly string[],
    evidence: string,
  ): Promise<string | null> {
    const { env } = this.#deps;
    const timeout = new AbortController();
    const signal = AbortSignal.any([env.commandSignal(), timeout.signal]);
    signal.throwIfAborted();
    let cancel: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    const timer = setTimeout(() => timeout.abort(new Error('语义检查点超过 2 秒')), 2_000);
    try {
      return await Promise.race([
        env.ports.semanticCheckpoint!({
          reason,
          facts: [],
          openItems,
          evidence,
          signal,
        }),
        interrupted,
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  #archive(
    window: CompactionWindow,
    entries: readonly RenderMessage[],
    summary: string,
    dropped?: number,
  ): string | undefined {
    const { env, journal, timeline, pressure } = this.#deps;
    const { governance, turn } = window;
    if (!governance.enabled || !governance.wal) return '';
    const archive = archiveCompactionBlocks({
      projectDir: env.files.root,
      dir: governance.archiveDir,
      sessionId: env.sessionId,
      turn,
      entries,
      summaryHash: sha256Text(summary),
      pageSize: governance.archivePageSize,
      resumable: governance.resumable,
    });
    if (!archive.ok) {
      const error = archive.error ?? 'unknown';
      const label = dropped === undefined ? 'Stage-1 掩码归档失败' : '压缩归档失败';
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'compaction-wal-failed',
        detail: `${label}：${error}——保留原历史，不压缩`,
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'compaction-wal-failed',
        turn,
        error,
        ...(dropped === undefined ? { strategy: 'stage1-mask' } : { droppedBlocks: dropped }),
      });
      pressure.clearOverflowPending();
      return;
    }
    timeline.lastArchiveCheckpoint = archive.checkpointPath;
    return archive.path;
  }

  #commitMask(window: CompactionWindow, proposal: CompactionMask): void {
    const { env, journal, settings, timeline, archiveIndex, delivery } = this.#deps;
    const { governance, turn, estimated } = window;
    const { appendForMask, maskPlan, marker, rewriteTokens } = proposal;
    const maskedIndices = maskPlan.rewrites.flatMap((text, i) => (text === null ? [] : [i]));
    const archivePath = this.#archive(
      window,
      maskedIndices.map(i => appendForMask[i]!),
      maskPlan.rewrites.filter((x): x is string => x !== null).join('\n'),
    );
    if (archivePath === undefined) return;
    if (governance.history) archiveIndex.indexArchivedBlocks(appendForMask, maskedIndices, turn, archivePath);
    settings.renderer.dropAppendHead(0, { reason: 'Stage-1 掩码（零模型；不生成摘要、不丢块）' });
    const rewrite = settings.renderer.rewriteAppendContents((_block, index) => maskPlan.rewrites[index] ?? null);
    timeline.compactionCount += 1;
    settings.renderer.rebase({ reason: 'Stage-1 掩码（零模型）', contextTokens: estimated });
    markPlannedRebase(env.sessionId);
    settings.renderer.appendHistory({ role: 'user', content: marker });
    delivery.invalidateDeliveries('compaction');
    const estimatedAfter = this.#recordRebase(window);
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'compaction',
      detail: `Stage-1 掩码（零模型）：${maskPlan.maskedBlocks} 块（退役 ${maskPlan.retiredBlocks}）省 ${maskPlan.savedChars} 字符；estimated ${estimated}→${estimatedAfter}；不生成摘要、不丢块`,
    });
    journal.write('plugin:tf-agent/compaction', {
      event: 'stage1-mask',
      turn,
      strategy: 'tail-retire',
      maskedBlocks: maskPlan.maskedBlocks,
      retiredBlocks: maskPlan.retiredBlocks,
      savedChars: maskPlan.savedChars,
      rewriteBlocks: rewrite.rewritten,
      ...this.#decisionMetrics(window, estimatedAfter),
      archivePath,
      checkpoint: timeline.lastArchiveCheckpoint,
    });
    timeline.governance.recordCompaction({
      strategy: 'stage1-mask',
      estimatedBefore: estimated,
      estimatedAfter,
      savedTokens: estimated - estimatedAfter,
      rewriteTokens,
      summaryTokens: 0,
      floorTokens: estimatedAfter,
      cacheHitDelta: null,
      reason: '阶段一掩码',
      at: new Date().toISOString(),
    });
  }

  // Both strategies must expose the actual trigger, including learned watermarks.
  #decisionMetrics(window: CompactionWindow, estimatedAfter: number) {
    const { timeline } = this.#deps;
    const { estimated, decision, calibration } = window;
    return {
      targetTokens: decision.targetTokens,
      estimated,
      triggerRatio: decision.triggerRatio,
      mode: decision.mode,
      basedOn: decision.basedOn,
      highWater: decision.highWater,
      lowWater: decision.lowWater,
      feedbackSamples: timeline.compactionFeedback.samples,
      feedbackLastRatio: timeline.compactionFeedback.lastRatio,
      feedbackOverflows: timeline.compactionFeedback.overflows,
      calibration,
      compactionCount: timeline.compactionCount,
      estimatedBefore: estimated,
      estimatedAfter,
      estimateRatio: estimated > 0 ? Number((estimatedAfter / estimated).toFixed(3)) : 0,
      armedAfter: timeline.compactionArmed,
    };
  }

  #recordRebase(window: CompactionWindow): number {
    const { settings, memory, round, counters, timeline, pressure } = this.#deps;
    const { estimated, maxInput, watermarks, feedbackMode, effectiveWatermarks } = window;
    timeline.lastRequest = null;
    timeline.resetSeq += 1;
    timeline.resetCause = 'compaction';
    round.rebasesTurn += 1;
    counters.rebasesSession += 1;
    memory.rebasesTask += 1;
    settings.noteCacheReset('compaction', estimated);
    const estimatedAfter = pressure.estimateAfterCompaction();
    // 压缩已发生：清溢出旗标（fixed 模式也要清——否则一次溢出会把状态面永久钉在
    // "待压缩"）；feedback 模式同时等下一次 usage 学"压缩后低水位"。
    timeline.compactionFeedback = markCompactionPerformed(timeline.compactionFeedback);
    // 护栏①：迟滞武装位——压到 ≤lowWater 才算"达到目标"（下次涨到 highWater 才再压）；
    // 未压到低水位 → 解除武装，同一迟滞带内不再二次压缩。
    timeline.compactionArmed = feedbackMode
      ? compactionArmedRatio(
          feedbackFillRatio(timeline.compactionFeedback, estimatedAfter, maxInput),
          effectiveWatermarks,
        )
      : compactionArmed(estimatedAfter, maxInput, watermarks);
    return estimatedAfter;
  }

  #commitHead(window: CompactionWindow, head: CompactionHead, finalSummaryText: string): void {
    const { env, journal, settings, counters, timeline, archiveIndex, replayLog, delivery } = this.#deps;
    const { governance, turn, estimated, decision } = window;
    const { dropCount, appendMessages, archivedIndices, preserveIndices, rebasedLine } = head;
    const archivePath = this.#archive(
      window,
      archivedIndices.map(i => appendMessages[i]!),
      finalSummaryText,
      dropCount,
    );
    if (archivePath === undefined) return;
    const { dropped } = settings.renderer.dropAppendHead(dropCount, {
      preserveIndices,
      reason: `${decision.mode === 'feedback' ? '模型反馈触发压缩' : 'maxInputTokens 触顶压缩'}（${decision.reason}；estimated≈${estimated} tokens；target≤${decision.targetTokens}；turn ${turn} 装配前）`,
    });
    timeline.segmentKeepFrom -= archivedIndices.filter(index => index < timeline.segmentKeepFrom).length;
    // P8-r1（S2-2 补强）：上次重放块若被这次压缩丢出上下文，指纹必须作废（否则下一轮
    // "内容未变 → 跳过" 会让状态块彻底消失）。
    replayLog.forgetDurableReplayIfDropped(dropped);
    // 0.5.3r3：被压缩掉的正文已不在上下文里——投递账本必须失效，否则 tf-read/tf-peek
    // 会回 `[unchanged] 与 req#N 投递内容一致`（谎报"还在"），模型据此不再取回。
    if (dropped.length > 0) {
      const invalidated = delivery.invalidateDeliveries('compaction');
      journal.write('plugin:tf-agent/fault', {
        fault: 'delivered-invalidated',
        cause: 'compaction',
        spans: invalidated,
      });
    }
    // 原文句柄化（§7.6：原文去向 = OutputStore + handle）+ request:N 别名登记
    const archivedHandles: Array<string | null> = [];
    for (const [i, text] of dropped.entries()) {
      const observation = settings.obs.observe({
        tool: 'tf-read',
        ok: true,
        key: `compact:turn${turn}:${timeline.compactionCount}:${i}`,
        content: text,
        callId: `cmp-t${turn}-${timeline.compactionCount}-${i}`,
      });
      archivedHandles.push(observation.handle);
      if (observation.handle !== null) settings.obs.registerRequestHandle(turn, observation.handle);
      journal.record({
        seq: nextDriverSeq(),
        kind: 'observation',
        handle: observation.handle,
        key: `compact:turn${turn}:${timeline.compactionCount}:${i}`,
        infoGain: 'handle',
        reason: 'compaction-handleized',
      });
    }
    if (governance.enabled && governance.history)
      archiveIndex.indexArchivedBlocks(appendMessages, archivedIndices, turn, archivePath, archivedHandles);
    // 摘要落追加区（压缩产物；确定性，同输入同字节；P0-5 Pin / P2-2 两层在 finalSummaryText）
    if (finalSummaryText !== '') {
      settings.renderer.appendHistory({ role: 'user', content: finalSummaryText });
      counters.summaryBlocks += 1;
    }
    // 0.5.4（P7b）：结果生命周期分层——冷结果只留指针（默认关 = 本调用零改写）。
    // 只在**本压缩边界**内改写存活块（dropAppendHead 已重置基线、rebase 尚未 render——
    // 前缀不变量的唯一合法重写点）；未压缩请求的历史逐字节不变。
    this.applyResultLifecycleCold();
    // The chosen cut already accounts for the protected tail. Do not mask it a second time.
    // P8-r3（结构件 A）：压缩边界**无条件**推进压缩计数（不受 resultLifecycle 开关影响）——
    // L1 auto（首次压缩后才开协议段）与"压缩后估算比值"都以它为时钟。
    // 0.5.4 调整批次：计数先推进，`#noteSectionAutoProtocol()` 才能在首次边界把 notes 段
    // 并入本次 rebase（唯一的稳定前缀改写口，不产生第二次换基）。
    timeline.compactionCount += 1;
    const noteProtocol = settings.noteSectionAutoProtocol();
    // 计划性换基（§8.3）：基线重置 + 模型可见一行 + 记账
    settings.renderer.rebase({
      reason: '上下文压缩（maxInputTokens 触顶）',
      contextTokens: estimated,
      ...(noteProtocol === undefined ? {} : { protocol: noteProtocol }),
    });
    markPlannedRebase(env.sessionId);
    settings.renderer.appendHistory({ role: 'user', content: rebasedLine });
    // 0.5.4-P8 批次二（H2-⑥c + H2-⑨）：压缩边界 durable 重放——内容状态块 + 最近笔记块
    //（rebase 之后、下一请求 render 之前；空条目不产生块 = 前缀逐字节不变）。
    replayLog.appendDurableReplayBlocks();
    const estimatedAfter = this.#recordRebase(window);
    this.#reportHead(window, head, finalSummaryText, archivePath, estimatedAfter, dropped.length);
  }

  #reportHead(
    window: CompactionWindow,
    head: CompactionHead,
    finalSummaryText: string,
    archivePath: string,
    estimatedAfter: number,
    droppedBlocks: number,
  ): void {
    const { journal, timeline } = this.#deps;
    const { governance, turn, stable, toolsChars, estimated, maxInput, decision } = window;
    const { floorBudgetTokens, droppable } = head;
    // 0.5.4 调整批次（护栏②）：压缩后估算**未下降**（droppable>0 但摘要/底座吃掉了收益）
    // → `compaction-no-progress` 台账 + 连续计数 +1；**连续 ≥ 2 次**才停本任务后续压缩尝试
    // （防每请求 rebase、缓存反复重置）。单次不停：摘要+换基开销 ≈ 被丢块体积的临界情形
    // （ratio≈1.0x）属噪声级，下一请求被丢池往往已含大块（如早期大观测跌出 keepFloor），
    // 一压即有真实收益——一刀切停摆会让上下文在触顶后永远得不到压缩。
    const noProgress = estimatedAfter >= estimated;
    if (noProgress) timeline.compactionNoProgressStreak += 1;
    else timeline.compactionNoProgressStreak = 0;
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'compaction',
      detail: `${decision.reason} → 丢弃 ${droppedBlocks}/${droppable} 个可压缩块（target≤${decision.targetTokens} tokens = ${decision.lowWater}×${maxInput}；原文句柄化 obs:read:cmp-t${turn}-*，可 tf-peek/request:${turn} 取回）；摘要 ${finalSummaryText.length} 字符；换基记账 planned-rebase`,
    });
    journal.write('plugin:tf-agent/cache', {
      cause: 'compaction',
      turn,
      droppedBlocks: droppedBlocks,
      droppableBlocks: droppable,
      summaryChars: finalSummaryText.length,
      ...this.#decisionMetrics(window, estimatedAfter),
      // v0.6.6（P0-1/P0-2/P1-5）：治理决策账——地板预算、净收益、归档/检查点、切点策略。
      governance: governance.enabled,
      strategy: 'head-drop',
      floorBudgetTokens,
      savedTokens: estimated - estimatedAfter,
      archivePath,
      checkpoint: timeline.lastArchiveCheckpoint,
    });
    if (governance.enabled) {
      timeline.governance.recordCompaction({
        strategy: 'head-drop',
        estimatedBefore: estimated,
        estimatedAfter,
        savedTokens: Math.max(0, estimated - estimatedAfter),
        rewriteTokens: Math.max(0, estimatedAfter - estimatePromptTokens(stable.slice(0, 1), toolsChars)),
        summaryTokens: Math.ceil(contentTokenWeight(finalSummaryText)),
        floorTokens: estimatedAfter,
        cacheHitDelta: null,
        reason: decision.reason,
        at: new Date().toISOString(),
      });
    }
    if (noProgress) {
      journal.write('plugin:tf-agent/fault', {
        fault: 'compaction-no-progress',
        turn,
        reason: 'estimate-not-reduced',
        estimatedBefore: estimated,
        estimatedAfter,
        highWater: decision.highWater,
        lowWater: decision.lowWater,
        compactionCount: timeline.compactionCount,
      });
    }
  }
}
