import { focusWords } from '../../kernel/attention.ts';
import {
  compactObservationEvidence,
  detectCompactionOwner,
  parseObservationHead,
  planObservationMasking,
  stripReasoning,
  type WindowResolution,
} from '../../kernel/compaction-governance.ts';
import type { CompactItem } from '../../kernel/compaction.ts';
import {
  compactionArmed,
  compactionArmedRatio,
  feedbackCalibration,
  feedbackFillRatio,
  shouldCompact,
  shouldCompactByFeedback,
} from '../../kernel/governor.ts';
import type { RenderMessage } from '../../kernel/render.ts';
import { archiveCompactionBlocks, resolveRuntimeWindow, sha256Text } from '../compaction-runtime.ts';
import type { ContextPressure } from './context-pressure.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState, DriverCounters, ConversationState } from '../driver/state.ts';
import type { HistoryArchive } from './history-archive.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import { contentTokenWeight, estimatePromptTokens } from '../request-messages.ts';

// Resolve the real model window and apply hysteresis before planning any rebase.
export type CompactionWindow = NonNullable<ReturnType<CompactionTrigger['evaluate']>>;

interface MeasuredHistory {
  readonly stable: RenderMessage[];
  readonly pendingTail: readonly RenderMessage[];
  readonly toolsChars: number;
  readonly estimated: number;
}

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly pressure: ContextPressure;
  readonly archiveIndex: HistoryArchive;
  readonly delivery: ObservationDelivery;
}

export class CompactionTrigger {
  readonly #deps: Dependencies;
  /** P2-5：所有者冲突只记一次台账（避免每请求刷）。 */
  #compactionOwnerLogged = false;
  /** P0-6：窗口收敛告警只记一次（避免每请求刷台账）。 */
  #windowWarned = false;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  evaluate(turn: number, completedSteps: number) {
    const { settings, timeline, memory } = this.#deps;
    if (!settings.values.surfaceCompaction || !this.#ownsCompaction(turn)) return;
    const resolved = this.#resolveWindow(turn);
    if (!resolved) return;
    const { windowResolution, effectiveWatermarks } = resolved;
    const { maxInput } = windowResolution;
    const governance = settings.values.governance;
    // Include pending observations and tools in the size of the next request.
    const stable = settings.renderer.stableMessages();
    const pendingTail = governance.enabled
      ? settings.renderer.pendingMessages()
      : (timeline.deliveredTail?.blocks ?? []);
    const toolsChars = settings.toolChars();
    const estimated = estimatePromptTokens([...stable, ...pendingTail], toolsChars);
    const demand = this.#demand(stable, estimated, maxInput);
    if (!demand || this.#defer(turn, completedSteps, windowResolution, estimated)) return;
    const measured = this.#reduceTail(turn, { stable, pendingTail, toolsChars, estimated }, demand);
    if (!measured || !this.#hasQuota()) return;
    const focus = focusWords([...memory.activeSteerBlocks, memory.taskPromptText].join('\n'));
    const minGain =
      governance.enabled && governance.netBenefitGate ? Math.min(256, Math.max(1, Math.floor(maxInput * 0.01))) : 1;
    return { turn, completedSteps, governance, ...measured, effectiveWatermarks, maxInput, ...demand, focus, minGain };
  }

  #ownsCompaction(turn: number): boolean {
    const { journal, settings } = this.#deps;
    const governance = settings.values.governance;
    if (governance.enabled) {
      const owner = detectCompactionOwner(governance.owner);
      if (owner.refuse) {
        if (!this.#compactionOwnerLogged) {
          this.#compactionOwnerLogged = true;
          journal.record({
            seq: nextDriverSeq(),
            kind: 'fault',
            fault: 'compaction-owner-conflict',
            detail: owner.detail,
          });
          journal.write('plugin:tf-agent/fault', {
            fault: 'compaction-owner-conflict',
            turn,
            owner: owner.owner,
            detail: owner.detail,
          });
        }
        return false;
      }
    }
    return true;
  }

  #resolveWindow(turn: number) {
    const { settings, journal } = this.#deps;
    const governance = settings.values.governance;
    const maxInputConfigured = settings.effectiveLimits().maxInputTokens;
    if (maxInputConfigured <= 0) return;
    const effectiveWatermarks = settings.effectiveWatermarks();
    // P0-6：provider/model → 有效窗口。配置值高于模型窗口时收敛并显式告警（不静默）。
    const windowResolution: WindowResolution = governance.enabled
      ? resolveRuntimeWindow({
          model: settings.values.model,
          configuredMaxInput: maxInputConfigured,
          highWater: effectiveWatermarks.highWater,
          governance,
        })
      : {
          window: 0,
          maxInput: maxInputConfigured,
          highWaterTokens: Math.floor(maxInputConfigured * effectiveWatermarks.highWater),
          source: 'config',
        };
    const maxInput = windowResolution.maxInput;
    if (maxInput <= 0) return;
    if (governance.enabled && windowResolution.warning !== undefined && !this.#windowWarned) {
      this.#windowWarned = true;
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'compaction-window-clamped',
        detail: windowResolution.warning,
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'compaction-window-clamped',
        turn,
        detail: windowResolution.warning,
        configuredMaxInput: maxInputConfigured,
        modelWindow: windowResolution.window,
        effectiveMaxInput: maxInput,
      });
    }
    return { windowResolution, effectiveWatermarks };
  }

  #demand(stable: readonly RenderMessage[], estimated: number, maxInput: number) {
    const { settings, timeline } = this.#deps;
    const { compaction: watermarks, governance, compactAggressiveness: aggressiveness } = settings.values;
    const feedbackMode = watermarks.mode === 'feedback';
    const overflow = timeline.compactionFeedback.overflowPending;
    if (!this.#armed(overflow, feedbackMode, estimated, maxInput)) return;
    const limits = {
      maxInputTokens: maxInput,
      maxSteps: settings.effectiveLimits().maxSteps,
      aggressiveness,
      compaction: watermarks,
    };
    const decision =
      feedbackMode || overflow
        ? shouldCompactByFeedback(
            timeline.compactionFeedback,
            estimated,
            feedbackMode ? limits : { ...limits, compaction: { ...watermarks, mode: 'feedback' } },
          )
        : shouldCompact(estimated, limits);
    timeline.lastCompactionBasis = feedbackMode || overflow ? (decision.basedOn ?? null) : null;
    const compactOptions = {
      keepRecent: 0,
      maxSummaryChars: settings.values.maxSummaryChars,
      aggressiveness: settings.values.compactAggressiveness,
    };
    const fill = feedbackMode
      ? feedbackFillRatio(timeline.compactionFeedback, estimated, maxInput)
      : estimated / maxInput;
    if (!decision.compact) {
      if (governance.enabled && governance.prewarm && fill >= decision.highWater * 0.9) {
        const preview = stable
          .slice(1, 65)
          .flatMap((message, index) => (this.isPinnedTaskBlock(message, index) ? [] : [this.compactItemFor(message)]));
        timeline.governance.prewarm(preview, compactOptions);
      }
      return;
    }
    // 0.6.0：实测/估算校准——目标水位是"实际 token"，扫描用的投影是"估算 token"，
    // 有校准系数时先把目标换算到估算口径（避免估算系统性偏高/偏低导致丢多/丢少）。
    const calibration = feedbackMode ? feedbackCalibration(timeline.compactionFeedback) : null;
    const targetEstimateTokens =
      calibration === null ? decision.targetTokens : Math.max(1, Math.floor(decision.targetTokens / calibration));
    const highEstimate = Math.floor((decision.highWater * maxInput) / (calibration ?? 1));
    return {
      watermarks,
      feedbackMode,
      decision,
      compactOptions,
      calibration,
      targetEstimateTokens,
      highEstimate,
      underHardPressure: fill >= 1 || overflow,
    };
  }

  #defer(turn: number, completedSteps: number, windowResolution: WindowResolution, estimated: number): boolean {
    const { timeline, journal } = this.#deps;
    const { maxInput } = windowResolution;
    const overflow = timeline.compactionFeedback.overflowPending;
    // 思考中间不压缩：上一请求只有思考/被截断续写时，下一请求先让思考收束；只有硬溢出
    // 或已到模型窗口上限才放行，避免把正在进行的推理/续写上下文压掉。
    if (timeline.deferCompactionForReasoning && !overflow && estimated < maxInput) {
      if (!timeline.compactionDeferredLogged) {
        timeline.compactionDeferredLogged = true;
        journal.write('plugin:tf-agent/compaction', {
          event: 'deferred-reasoning',
          turn,
          completedSteps,
          estimated,
          maxInput,
          highWaterTokens: windowResolution.highWaterTokens,
        });
      }
      return true;
    }
    return false;
  }

  #reduceTail(
    turn: number,
    history: MeasuredHistory,
    demand: { underHardPressure: boolean; targetEstimateTokens: number; highEstimate: number },
  ): MeasuredHistory | undefined {
    const { settings, timeline, journal, pressure } = this.#deps;
    const { governance } = settings.values;
    if (
      !governance.enabled ||
      !governance.stage1Mask ||
      governance.cutStrategy === 'head-drop' ||
      !demand.underHardPressure
    )
      return history;
    const requiredGain = Math.max(1, history.estimated - demand.targetEstimateTokens);
    if (!this.#maskPendingObservations(turn, requiredGain)) return history;
    const pendingTail = settings.renderer.pendingMessages();
    const estimated = estimatePromptTokens([...history.stable, ...pendingTail], history.toolsChars);
    journal.write('plugin:tf-agent/compaction', {
      event: 'pending-observation-mask',
      turn,
      estimatedBefore: history.estimated,
      estimatedAfter: estimated,
    });
    if (
      estimated >= demand.highEstimate ||
      (timeline.overflowRetryEstimate !== null && estimated >= timeline.overflowRetryEstimate)
    ) {
      return { ...history, pendingTail, estimated };
    }
    timeline.compactionArmed = true;
    timeline.compactionNoProgressStreak = 0;
    pressure.clearOverflowPending();
    return;
  }

  #hasQuota(): boolean {
    const { settings, round, counters, journal, pressure } = this.#deps;
    if (
      (settings.values.maxRebasesPerTurn >= 0 && round.rebasesTurn >= settings.values.maxRebasesPerTurn) ||
      (settings.values.maxRebasesPerSession >= 0 && counters.rebasesSession >= settings.values.maxRebasesPerSession)
    ) {
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'compaction-skipped',
        detail: `换基限流（turn ${round.rebasesTurn}/${settings.values.maxRebasesPerTurn}，session ${counters.rebasesSession}/${settings.values.maxRebasesPerSession}）——跳过压缩`,
      });
      pressure.clearOverflowPending();
      return false;
    }
    return true;
  }

  #armed(overflow: boolean, feedbackMode: boolean, estimated: number, maxInput: number): boolean {
    const { settings, timeline } = this.#deps;
    const effectiveWatermarks = settings.effectiveWatermarks();
    if (timeline.compactionNoProgressStreak >= 2) {
      if (!overflow) return false;
      timeline.compactionNoProgressStreak = 0;
    }
    if (!timeline.compactionArmed) {
      // 硬信号优先：供应商已报上下文溢出 → 迟滞带不阻挡本次压缩（否则可能连发溢出）。
      if (overflow) {
        timeline.compactionArmed = true;
      } else if (feedbackMode) {
        // feedback 模式：预计占用 = 估算 × 校准系数（水位本身由模型反馈学习）。
        const ratio = feedbackFillRatio(timeline.compactionFeedback, estimated, maxInput);
        if (!compactionArmedRatio(ratio, effectiveWatermarks)) return false;
        timeline.compactionArmed = true;
      } else if (!compactionArmed(estimated, maxInput, effectiveWatermarks)) {
        return false;
      } else {
        timeline.compactionArmed = true;
      }
    }
    return true;
  }

  isPinnedTaskBlock(message: RenderMessage, index: number): boolean {
    const { memory, timeline } = this.#deps;
    if (message.role !== 'user' || index < timeline.segmentKeepFrom) return false;
    return (
      (index === timeline.segmentKeepFrom && message.content === memory.taskPromptText) ||
      memory.activeSteerBlocks.has(message.content)
    );
  }

  compactItemFor(message: RenderMessage): CompactItem {
    const { settings, delivery } = this.#deps;
    const role = message.role === 'assistant' || message.role === 'tool' ? message.role : 'user';
    const effect = delivery.elidableEffectLineForBlock(message.content);
    const isolate = settings.values.governance.enabled && settings.values.governance.reasoningIsolation;
    const content = isolate && role === 'assistant' ? stripReasoning(message.content) : message.content;
    // 笔记和文件状态在换基后单独回放，避免摘要再次携带过期副本。
    if (role === 'user' && /^\[tf-stream:(?:content-state|notes)\]/.test(content)) {
      return { role, content, extractedLines: [] };
    }
    if (settings.values.governance.enabled && role === 'user') {
      const observation = effect === null ? parseObservationHead(content) : null;
      if (observation?.handle) {
        return {
          role: 'tool',
          content,
          meta: {
            tool: `tf-${observation.handle.split(':')[1] ?? 'tool'}`,
            target: observation.key,
            handle: observation.handle,
            bytes: observation.bytes || undefined,
            evidence: compactObservationEvidence(content),
          },
        };
      }
      if (
        content.startsWith('[tf-stream:context-rebased]') ||
        content.startsWith('[句柄目录增量 O3：') ||
        content.startsWith('[tf-stream:history-evidence]')
      ) {
        return { role, content, extractedLines: [] };
      }
      if (/^\[tf-stream:(?:summary|pinned|semantic|activity)\]/.test(content)) {
        const lines = content.split('\n');
        const header = lines.findIndex(line => line.startsWith('[tf-stream:summary]'));
        const entries =
          header < 0 ? [] : lines.slice(header + 1).filter(line => /^- (?:user|assistant|tool)\b/.test(line));
        return { role, content, extractedLines: entries };
      }
    }
    return { role, content: effect ?? content };
  }

  #maskPendingObservations(turn: number, requiredGain: number): boolean {
    const { env, journal, settings, timeline, archiveIndex, delivery } = this.#deps;
    const tail = timeline.deliveredTail;
    if (tail === null) return false;
    const governance = settings.values.governance;
    const plan = planObservationMasking(
      tail.blocks.map(block => ({ content: block.content, blocksAgo: 1 })),
      {
        maskMinTokens: governance.maskMinTokens,
        retireTokens: governance.retireTokens,
        retireAfterBlocks: governance.retireAfterBlocks,
      },
    );
    const candidates = plan.rewrites
      .flatMap((content, index) => {
        if (content === null) return [];
        const gain = contentTokenWeight(tail.blocks[index]!.content) - contentTokenWeight(content);
        return gain <= 0 ? [] : [{ index, content, gain }];
      })
      .sort((a, b) => b.gain - a.gain || a.index - b.index);
    if (candidates.length === 0) return false;
    const replacements = new Map<number, string>();
    const indices: number[] = [];
    for (const { index, content, gain } of candidates) {
      replacements.set(index, content);
      indices.push(index);
      requiredGain -= gain;
      if (requiredGain <= 0) break;
    }
    indices.sort((a, b) => a - b);
    let archivePath = '';
    if (governance.wal) {
      const archive = archiveCompactionBlocks({
        projectDir: env.files.root,
        dir: governance.archiveDir,
        sessionId: env.sessionId,
        turn,
        entries: indices.map(index => tail.blocks[index]!),
        summaryHash: sha256Text(JSON.stringify([...replacements])),
        pageSize: governance.archivePageSize,
        resumable: governance.resumable,
        label: 'pending',
      });
      if (!archive.ok) {
        journal.write('plugin:tf-agent/fault', {
          fault: 'compaction-wal-failed',
          turn,
          phase: 'pending-observation-mask',
          error: archive.error,
        });
        return false;
      }
      archivePath = archive.path;
      timeline.lastArchiveCheckpoint = archive.checkpointPath;
    }
    if (governance.history) archiveIndex.indexArchivedBlocks(tail.blocks, indices, turn, archivePath);
    const blocks = tail.blocks.map((block, index) => ({ ...block, content: replacements.get(index) ?? block.content }));
    timeline.deliveredTail = { ...tail, blocks };
    settings.renderer.setTail(blocks);
    delivery.invalidateDeliveries('pending-observation-mask');
    return true;
  }
}
