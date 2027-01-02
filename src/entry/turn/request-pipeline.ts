import { hasShellBinding } from './stream-shell.ts';
import { PrefixBrokenError, renderHash, type RenderMessage } from '../../kernel/render.ts';
import type { ContextCompactor } from '../context/context-compactor.ts';
import type { ContextPressure } from '../context/context-pressure.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverReport } from '../driver/report.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { DriverCounters, ConversationState } from '../driver/state.ts';
import type { HistoryArchive } from '../context/history-archive.ts';
import type { ModelStream } from './model-stream.ts';
import type { ObservationDelivery } from './observation-delivery.ts';
import type { RequestAssembly } from '../context/request-assembly.ts';
import { estimatePromptTokens } from '../request-messages.ts';
import { remainingContext, selectBackground } from '../context/on-demand.ts';
import type { RequestRecord, ToolTransport, TurnEndReason } from '../stream-contracts.ts';
import { extractUserMessageContent } from '../session-events.ts';
import { isContextOverflowFinish } from '../stream-recovery.ts';
import type { ToolHints } from '../commands/tool-hints.ts';
import { degradedLine } from '../tool-surface.ts';
import { capText } from '../turn-feedback.ts';
import type { TurnProgress } from './turn-progress.ts';

type RequestPlan =
  | { kind: 'ready'; messages: RenderMessage[]; record: RequestRecord }
  | { kind: 'retry' }
  | { kind: 'stop'; reason: TurnEndReason };

export type StreamOutcome = Awaited<ReturnType<ModelStream['consumeStream']>>;

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly reporter: DriverReport;
  readonly compactor: ContextCompactor;
  readonly pressure: ContextPressure;
  readonly archiveIndex: HistoryArchive;
  readonly progressMeter: TurnProgress;
  readonly assembly: RequestAssembly;
  readonly hints: ToolHints;
  readonly delivery: ObservationDelivery;
}

export class RequestPipeline {
  readonly #deps: Dependencies;
  /** 上一次注入的降级级别（同级别不重复注入；级别变化或恢复时重新注入）。 */
  #lastSurfaceDegraded: 'stale' | 'core' | 'protocol-only' | 'reserved' | 'ok' = 'ok';
  #lastTransport?: ToolTransport;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  async prepare(turn: number, step: number): Promise<RequestPlan> {
    const { env, settings, compactor, archiveIndex, hints } = this.#deps;
    const start = performance.now();
    const messages = env.inbox?.takeClaimed() ?? [];
    await this.#resolveSurface();
    if (env.ports.programStep && (settings.program || settings.currentSurface?.names.includes('run_code'))) {
      try {
        const { provider, model, reasoningEffort } = settings.values;
        const program = await env.ports.programStep(env.agentRef, env.commandSignal(),
          { provider, model, reasoningEffort }, { turn, step, messages });
        settings.setProgram(program);
        for (const addition of program?.additions ?? []) {
          const { text, media } = extractUserMessageContent(addition.content);
          settings.renderer.appendHistory({ role: 'user', content: text, ...(media.length ? { media } : {}) });
        }
      } catch (error) {
        if (env.aborted) return { kind: 'stop', reason: { kind: 'aborted' } };
        this.#deps.journal.warn('DSH 智能体预设解析失败', error);
        return this.#blocked(turn, step, 'DSH 智能体步骤未能进入，请检查当前预设及运行日志。');
      }
    }
    if (settings.shellMarker && !hasShellBinding(settings.program)) {
      return this.#blocked(turn, step, '仅 StreamBash 模式需要 DSH 智能体和当前会话授权的 StreamBash。未发送模型请求。');
    }
    env.diagnostics.surface(performance.now() - start);
    if (env.aborted) return { kind: 'stop', reason: { kind: 'aborted' } };
    if (step === 1) {
      const firstHint = settings.program ? null : hints.toolsHint();
      if (firstHint !== null) settings.renderer.appendHistory({ role: 'user', content: firstHint });
    } else {
      env.ports.continuity?.scan();
    }
    if (settings.values.governance.enabled) await compactor.maybeCompactForInputBudget(turn, step - 1);
    // Compaction may have evicted the last snapshot. Reconcile before render and wire accounting.
    if (settings.program) settings.renderer.syncRuntimeContext(settings.program.context);
    archiveIndex.prepareFunctions();
    if (env.aborted) return { kind: 'stop', reason: { kind: 'aborted' } };
    return this.#render(turn, step);
  }

  account(turn: number, streamOutcome: StreamOutcome, requestRecord: RequestRecord): void {
    const { journal, timeline, reporter, pressure } = this.#deps;
    if (streamOutcome.usage !== null) journal.account(requestRecord, streamOutcome.usage);
    // 0.6.0：吸收模型侧反馈（usage 实测占用率 + 溢出信号）——feedback 模式的水位来源。
    timeline.overflowRetryEstimate = isContextOverflowFinish(streamOutcome.finish)
      ? (requestRecord.prefixTokensEst ?? null)
      : null;
    pressure.observeCompactionFeedback(streamOutcome, requestRecord.prefixTokensEst, turn);
    // 0.5.0（D7）：观测预算——只告警不改行为（严格口径，cacheRead 不按 1:1 计入）。
    reporter.observeBudgetOnce(turn);
  }

  async #resolveSurface(): Promise<void> {
    const { env, journal, settings } = this.#deps;
    const surface = await settings.surface.resolve({
      agent: env.agentRef,
      signal: env.commandSignal(),
      modelSelection: {
        provider: settings.values.provider,
        model: settings.values.model,
        ...(settings.values.reasoningEffort === undefined ? {} : { reasoningEffort: settings.values.reasoningEffort }),
      },
    });
    settings.currentSurface = surface;
    // 降级判定：有宿主服务面且解析失败/缺席才是降级；headless 无服务面 = 稳态
    // protocol-only（0.3.x 行为），不注行不记账（避免对离线路径制造永久噪声）
    const degradedLevel: 'stale' | 'core' | 'protocol-only' | 'reserved' | 'ok' =
      surface?.degraded ?? (surface === undefined && settings.surface.hasService ? 'protocol-only' : 'ok');
    if (degradedLevel !== 'ok' && degradedLevel !== this.#lastSurfaceDegraded) {
      // 降级注入走追加区（前缀单调不破；同级别不重复——只加一次级别转换行）
      settings.renderer.appendHistory({ role: 'user', content: degradedLine(degradedLevel) });
      journal.write('plugin:tf-agent/surface', {
        event: 'degrade',
        level: degradedLevel,
        frozenAt: surface?.frozenAt ?? 0,
      });
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: `surface-${degradedLevel}`,
        detail: `frozenAt=${surface?.frozenAt ?? 0}`,
      });
    } else if (degradedLevel === 'ok' && this.#lastSurfaceDegraded !== 'ok') {
      journal.write('plugin:tf-agent/surface', { event: 'recover', frozenAt: surface?.frozenAt ?? 0 });
    }
    if (surface !== undefined && this.#lastSurfaceDegraded === 'ok' && surface.frozenAt === 1) {
      // 首冻结审计（§8.4：surface:freeze 落 obs 台账，不落 session——E6 红线不变）
      journal.write('plugin:tf-agent/surface', {
        event: 'freeze',
        profile: surface.profile,
        tools: surface.names.length,
        nativeDeclared: surface.schemas.length,
        frozenAt: surface.frozenAt,
      });
    }
    this.#lastSurfaceDegraded = degradedLevel;
  }

  #render(turn: number, step: number): RequestPlan {
    const { journal, settings, timeline, pressure, progressMeter, assembly } = this.#deps;
    let messages: RenderMessage[];
    try {
      messages = settings.renderer.render();
    } catch (error) {
      if (!(error instanceof PrefixBrokenError)) throw error;
      const detail = assembly.prefixFailClosed(error, turn, step, 'render() 内置 preflight');
      return this.#prefixFailure(turn, step, detail);
    }
    let planTailLen = 0;
    let planApplied = false;
    if (!settings.program && settings.values.assemblyPolicy === 'plan') {
      const projection = assembly.projectAssembly(turn, step);
      if (projection.kind === 'budget') {
        return this.#blocked(turn, step, projection.detail);
      }
      if (projection.kind === 'plan') {
        messages = projection.messages;
        planTailLen = projection.tailLen;
        planApplied = true;
      }
    }
    if (settings.values.faultPrefixDrift !== undefined) assembly.faultDriftBaseline(turn);
    // 探针 kind='shrink'：把"下一请求"截掉 1 条尾块再断言——模拟"历史被销毁但未走
    // dropAppendHead 通道"。**离线探针专用**（生产不设置 faultPrefixDrift）：0.6.1 默认
    // 策略下截断副本会被"接受"并发出——探针只用于复演分类，不用于生产行为验证。
    const wireNext =
      settings.values.faultPrefixDrift?.kind === 'shrink'
        ? messages.slice(
            0,
            Math.max(1, Math.min(timeline.lastRequest?.stableLen ?? messages.length - 1, messages.length - 1)),
          )
        : messages;
    const toolChars = planApplied && settings.values.nativeTools
      ? JSON.stringify(timeline.lastPlan?.tools ?? []).length
      : settings.toolChars();
    let wireEstimate = estimatePromptTokens(wireNext, toolChars);
    if (timeline.overflowRetryEstimate !== null && wireEstimate >= timeline.overflowRetryEstimate) {
      const detail = `上下文溢出后没有找到可发送的更小请求（上次估算 ${timeline.overflowRetryEstimate}，当前 ${wireEstimate} tokens）`;
      progressMeter.deliverFallbackFinal(turn, step, detail);
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'context-overflow-no-shrink', detail });
      journal.write('plugin:tf-agent/fault', { fault: 'context-overflow-no-shrink', turn, step, detail });
      pressure.clearOverflowPending();
      return { kind: 'stop', reason: { kind: 'error', error: { code: 'CONTEXT_OVERFLOW', message: detail } } };
    }
    const wire = assembly.assertWirePrefix(wireNext, turn, step);
    if (wire.verdict === 'fail') {
      // 0.6.0（RA-5）：plan 模式的前缀失败先回退 host（装配形态本身有问题，换基只会
      // 掩盖根因）——回退后重新渲染并重发，不消耗续跑预算。
      if (settings.values.assemblyPolicy === 'plan') {
        assembly.assemblyFallback(`前缀断言失败：${capText(wire.detail, 120)}`);
        timeline.lastRequest = null;
        return { kind: 'retry' };
      }
      return this.#prefixFailure(turn, step, wire.detail);
    }
    // The stable prefix has been verified. Select only supplementary data
    // that fits, after tool and user messages, without growing that prefix.
    const { env, archiveIndex } = this.#deps;
    if (env.ports.continuity || (step === 1 && settings.values.governance.history)) {
      const budget = remainingContext(settings, wireEstimate, timeline.overflowRetryEstimate);
      const extra = selectBackground(budget, env.ports.continuity, archiveIndex, turn, step);
      if (extra.messages.length) {
        messages = messages.concat(extra.messages);
        planTailLen += extra.messages.length;
        wireEstimate = estimatePromptTokens(messages, toolChars);
        journal.write('plugin:tf-agent/context', {
          event: 'context-selected', turn, step, sources: extra.sources, reservedTokens: extra.reservedTokens,
        });
      }
    }
    const record = this.#startRequest(turn, step, messages, wireEstimate, planApplied ? planTailLen : null);
    return { kind: 'ready', messages, record };
  }

  #blocked(turn: number, step: number, detail: string, reason = detail): RequestPlan {
    const { journal, progressMeter } = this.#deps;
    progressMeter.deliverFallbackFinal(turn, step, detail);
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'turn-blocked', detail: reason });
    return { kind: 'stop', reason: { kind: 'blocked', detail: reason } };
  }

  #prefixFailure(turn: number, step: number, detail: string): RequestPlan {
    const { assembly } = this.#deps;
    if (assembly.tryPrefixAutoContinue(turn, step, detail)) return { kind: 'retry' };
    return this.#blocked(turn, step, detail, `前缀校验失败（fail-closed，拒绝发送）：${detail}`);
  }

  #startRequest(
    turn: number,
    step: number,
    messages: RenderMessage[],
    wireEstimate: number,
    planTailLen: number | null,
  ): RequestRecord {
    const { env, journal, settings, counters, timeline, reporter, assembly, delivery } = this.#deps;
    const stableLen = settings.renderer.stableMessages().length;
    // v0.4.2：**刚随本请求发出的**易变尾在此转正——落位 = 它在本请求 prompt 里的同一
    // 位置（尾部），下一请求的公共前缀因此覆盖本请求的全部 prompt（无 transient 尾时
    // 缓存读零损失；有 transient 时前缀在该 index 断裂，损失 bounded 一块）。
    // 本步的 digest 在流结束时就地落史（见 consumeStream 之后），时序：转正 → digest。
    assembly.commitDeliveredTail();
    // Do not attribute the previous call's usage to the current prompt.
    counters.lastPromptTokens = null;
    counters.lastWireEstimate = wireEstimate;
    const resolvedContextWindow = settings.contextWindowTokens();
    try {
      env.ports.events?.requestContext?.({
        provider: settings.values.provider,
        model: settings.values.model,
        ...(resolvedContextWindow > 0 ? { contextWindow: resolvedContextWindow } : {}),
      });
    } catch (error) {
      journal.warn('request/context 事件写入失败', error);
    }
    // 0.6.0（RA-1）：plan 模式的承诺前缀 = 实际发送的投影内容（去掉易变尾）；
    // host 模式保持 0.5.x 的"转正后稳定段"，行为逐字节不变。
    // Freeze only the prefix promised by the chosen transport.
    const promised =
      planTailLen === null
        ? settings.renderer.stableMessages()
        : messages.slice(0, Math.max(0, messages.length - planTailLen));
    timeline.lastRequest = { promised, stableLen: planTailLen === null ? stableLen : promised.length };
    const stableHash = settings.renderer.stableHash();
    counters.stableHashes.push(stableHash);
    // 会话级诊断面：只留最近 256 个（长会话不无界增长；完整事实在 request 台账里）。
    if (counters.stableHashes.length > 256) counters.stableHashes.splice(0, counters.stableHashes.length - 256);
    const fullHash = renderHash(messages);
    // v0.4.3（P0-7①）：request 记录携带尺子——prefixTokensEst（本地估算，交叉校验用）、
    // resetSeq/resetCause（重置纪元）、feedbackBytes（反馈字节分类快照，取后清零）。
    // providerInput/cacheRead/cacheWrite/output 在流末由 usage chunk 回填（记录先建、数字后补）。
    const route = settings.toolRoute();
    if (step === 1 || route.transport !== this.#lastTransport) {
      this.#lastTransport = route.transport;
      journal.write('plugin:tf-agent/surface', {
        event: 'tool-transport',
        turn,
        step,
        mode: settings.values.mode ?? null,
        channel: settings.channel,
        tier: settings.values.tier,
        ...route,
      });
    }
    const requestRecord: RequestRecord = {
      ...route,
      seq: nextDriverSeq(),
      kind: 'request',
      turn,
      step,
      provider: settings.values.provider,
      model: settings.values.model,
      level: reporter.budgetLevel(),
      stableHash,
      renderHash: fullHash,
      injectionBlocks: 0,
      // 与压缩触发的估算同口径（含 tools schema）：feedback 校准系数两边必须同基。
      prefixTokensEst: wireEstimate,
      resetSeq: timeline.resetSeq,
      ...(timeline.resetCause === undefined ? {} : { resetCause: timeline.resetCause }),
      feedbackBytes: { ...delivery.feedbackBytes },
    };
    delivery.feedbackBytes = { full: 0, dedup: 0, handle: 0 };
    journal.record(requestRecord);
    return requestRecord;
  }
}
