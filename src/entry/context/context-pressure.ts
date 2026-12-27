import { feedbackCalibration, observeCompactionUsage } from '../../kernel/governor.ts';
import { resolveRuntimeWindow } from '../compaction-runtime.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { ConversationState } from '../driver/state.ts';
import { estimatePromptTokens } from '../request-messages.ts';
import { finishCode, isContextOverflowFinish, type FinishReasonLike } from '../stream-recovery.ts';

// Provider usage feedback and window estimates for the next request.

interface Dependencies {
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly timeline: ConversationState;
}

export class ContextPressure {
  /** P0-1：水位台账节流计数（每 10 个样本落一条，不刷屏）。 */
  #waterSamples = 0;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** 0.6.0：本次溢出已被"尝试过压缩"消费（跳过/无块/限流也算消费，避免永久 pending）。 */
  clearOverflowPending(): void {
    const { timeline } = this.#deps;
    if (timeline.compactionFeedback.overflowPending) {
      timeline.compactionFeedback = { ...timeline.compactionFeedback, overflowPending: false };
    }
  }

  /**
   * 0.6.0：吸收一次模型侧反馈。只在 feedback 模式且配置了 maxInputTokens 时有意义
   * （fixed 模式的水位是用户写死的，反馈不参与判定——但仍然记账，便于对照）。
   *
   * 数据源：
   *  - usage：provider reported 的 input + cacheRead + cacheWrite（与 request 记录
   *    providerInputTokens 同一口径）；适配器未上报 = null（不臆造 0）。
   *  - prefixTokensEst：本次请求发出前的本地估算（校准系数 = 实测 / 估算）。
   *  - finish：模型/供应商明确报告的上下文溢出（硬信号）。
   */
  observeCompactionFeedback(
    outcome: {
      finish: FinishReasonLike;
      usage: null | { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    },
    estimatedTokens: number | undefined,
    turn: number,
  ): void {
    const { journal, settings, timeline } = this.#deps;
    const configuredMaxInput = settings.effectiveLimits().maxInputTokens;
    const window = settings.values.governance.enabled
      ? resolveRuntimeWindow({
          model: settings.values.model,
          configuredMaxInput,
          highWater: settings.effectiveWatermarks().highWater,
          governance: settings.values.governance,
        })
      : null;
    const maxInput = window?.maxInput ?? configuredMaxInput;
    const promptTokens =
      outcome.usage === null
        ? null
        : outcome.usage.inputTokens + outcome.usage.cacheReadTokens + outcome.usage.cacheWriteTokens;
    // P0-1：逐请求水位样本（provider 回报口径；未上报 = null，不臆造 0）。
    // **水位是纯观测面**：不压缩（maxInput=0）或 surfaceCompaction=false 时同样采样——
    // 否则"任一 run 都能复算 mean/P95/地板"的验收在默认配置下永远拿不到数。
    // 每 10 个样本落一条 `plugin:tf-agent/context`（mean/P95/地板 + 有效窗口 + 重读率）。
    if (window !== null) {
      timeline.governance.recordRequest(promptTokens);
      if (promptTokens !== null) {
        this.#waterSamples += 1;
        if (this.#waterSamples % 10 === 0) {
          const water = timeline.governance.waterSnapshot();
          journal.write('plugin:tf-agent/context', {
            event: 'water',
            turn,
            samples: water.samples,
            mean: water.mean,
            p95: water.p95,
            floor: water.floor,
            last: water.last,
            maxInput,
            highWaterTokens: window.highWaterTokens,
            modelWindow: window.window,
            windowSource: window.source,
            reread: timeline.governance.snapshot(window).reread,
          });
        }
      }
    }
    // 压缩已关闭（contextFold=off / contextRaw）或没有 C 上限：反馈没有消费者，
    // 不累计 overflowPending（否则状态面会永远显示"待压缩"、每次溢出都刷台账）。
    if (!settings.values.surfaceCompaction) return;
    if (configuredMaxInput <= 0 || maxInput <= 0) return;
    const overflow = isContextOverflowFinish(outcome.finish);
    if (!overflow && (outcome.finish.kind === 'error' || outcome.finish.kind === 'aborted')) {
      // 失败/中止的请求不构成“连续高占用成功请求”：清零连续计数，避免跨失败请求误触发提前压缩。
      if (timeline.compactionFeedback.sustainedRequests !== 0) {
        timeline.compactionFeedback = { ...timeline.compactionFeedback, sustainedRequests: 0 };
      }
      return;
    }
    const before = timeline.compactionFeedback;
    const previousHigh = settings.effectiveWatermarks().highWater;
    timeline.compactionFeedback = observeCompactionUsage(timeline.compactionFeedback, {
      promptTokens,
      estimatedTokens: estimatedTokens ?? null,
      maxInputTokens: maxInput,
      watermarks: settings.values.compaction,
      overflow,
    });
    const after = timeline.compactionFeedback;
    if (overflow) {
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'context-overflow-feedback',
        detail: `模型侧报告上下文溢出（第 ${after.overflows} 次）→ 高水位回退至 ${after.highWater ?? '未知'}，下次装配立即压缩`,
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'context-overflow-feedback',
        turn,
        code: finishCode(outcome.finish),
        promptTokens,
        highWater: after.highWater,
        lowWater: after.lowWater,
        overflows: after.overflows,
      });
    }
    // 只在**数值真的变化**时落一条校准台账：每请求都写会把账本刷成噪声
    // （samples 每次 +1，不能拿它当变化判据）。
    const effective = settings.effectiveWatermarks();
    const material =
      effective.highWater !== previousHigh ||
      after.samples === 1 ||
      after.highWater !== before.highWater ||
      after.lowWater !== before.lowWater ||
      (after.lastRatio !== null && (before.lastRatio === null || Math.abs(after.lastRatio - before.lastRatio) >= 0.05));
    if (material && (after.lastRatio !== null || effective.highWater !== previousHigh)) {
      journal.write('plugin:tf-agent/compaction', {
        event: 'usage-feedback',
        turn,
        mode: settings.values.compaction.mode ?? 'fixed',
        samples: after.samples,
        promptTokens,
        estimatedTokens: estimatedTokens ?? null,
        ratio: after.lastRatio,
        highWater: after.highWater,
        lowWater: after.lowWater,
        effectiveHighWater: effective.highWater,
        sustainedRequests: after.sustainedRequests,
        calibration: feedbackCalibration(after),
        ...(after.awaitingPostCompaction ? { awaitingPostCompaction: true } : {}),
      });
    }
  }

  /**
   * P8-r3（结构件 A）：压缩后的 prompt 估算（与压缩前同一口径：稳定段 + 易变尾 + tools schema）。
   * 只用于台账比值，不参与判定。
   */
  estimateAfterCompaction(): number {
    const { settings, timeline } = this.#deps;
    try {
      const stable = settings.renderer.stableMessages();
      const pendingTail = settings.values.governance.enabled
        ? settings.renderer.pendingMessages()
        : (timeline.deliveredTail?.blocks ?? []);
      const toolsChars = settings.toolChars();
      return estimatePromptTokens([...stable, ...pendingTail], toolsChars);
    } catch {
      return 0;
    }
  }
}
