import {
  MAX_DECLARED_TOOLS,
  projectAssembly,
  type AssemblyPlan,
  type AssemblyToolDecl,
} from '../../kernel/assembly.ts';
import type { CompactAggressiveness } from '../../kernel/compaction.ts';
import { observeBudget } from '../../kernel/governor.ts';
import type { LimitValues } from '../../kernel/limits.ts';
import type { AgentMode, ChannelId, TierId } from '../../kernel/modes.ts';
import { resolveRuntimeWindow, type GovernanceMetrics } from '../compaction-runtime.ts';
import { nextDriverSeq, type DriverJournal } from './journal.ts';
import { MAX_PREFIX_AUTO_CONTINUES } from './policy.ts';
import type { DriverSession } from './session.ts';
import type { DriverSettings } from './settings.ts';
import type { TaskState, TurnState, DriverCounters, ConversationState } from './state.ts';
import type { DriverSnapshot } from './types.ts';
import type { PtcRuntimeDescriptor } from '../ptc-bridge.ts';
import type { RequestAssembly } from '../context/request-assembly.ts';
import type { BudgetLevel, ToolTransport, TurnEndReason } from '../stream-contracts.ts';
import { writeFileSync } from 'node:fs';

// Read-only status projections, budget accounting and runtime digest delivery.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly assembly: RequestAssembly;
}

export interface RuntimeStatus {
  diagnostics: import('./diagnostics.ts').RunProfile;
  channel: ChannelId;
  tier: TierId;
  codeSource: 'preset' | 'bridge' | 'none' | undefined;
  mode?: AgentMode;
  transport: ToolTransport;
  transportReason: string;
  channelFallback: string | undefined;
  requestedChannel: ChannelId;
  /** wire 推理/思考诊断面（面板/CLI status 可见）。 */
  reasoning: { strategy: 'provider-required' | 'drop-stale'; thinkingMode: string; reasoningEffort?: string };
  requests: number;
  rebases: number;
  redundantPeeks: { hits: number; total: number };
  summaries: number;
  executor: string;
  surface: string;
  effective: {
    maxSteps: number;
    maxInputTokens: number;
    compactAggressiveness: CompactAggressiveness;
    peekBudgetChars: number;
    peekAnchorEvery: number;
    keepRecent: number;
    maxSummaryChars: number;
    segmentMaxChars: number;
    effectElisionKeepRecent: number;
    surfacePolicy: string;
    maxReadChars: number;
    toolResultChars: number;
    readFeedbackLimit: number;
    codeValueInjectLimit: number;
    nativeResultLimit: number;
    readFeedbackBudgetPerRequest: number;
    stallReentries: number;
    contextFold: boolean;
    contextRaw: boolean;
    spanLedger: boolean;
  };
  /** 0.5.2：用户定义的上限原样投影（未定义的键不出现） */
  limits: LimitValues;
  /** 0.5.2：PTC 运行时描述符（bridge 通道在位时才有；preset 通道 = 宿主自己的执行器） */
  ptc?: PtcRuntimeDescriptor;
  /** 0.6.0（§0 A5）：本回合前缀失败自动续跑的次数与剩余量——状态面必须可读，
   *  否则"还能自动恢复几次"只能从账本反推。 */
  prefixAuto: { attempts: number; max: number; remaining: number; enabled: boolean };
  /** 0.6.0（RA-5）：装配策略与最近投影摘要（plan 模式回退后可诊断）。 */
  assembly: {
    policy: 'host' | 'plan';
    fallbacks: number;
    lastFallback: string | undefined;
    systemHash: string | null;
    estimatedInputTokens: number | null;
  };
  /** 0.6.0：压缩水位现状（feedback 模式的水位是学习值——面板必须能查阅/核对）。 */
  compaction: {
    mode: 'feedback' | 'fixed';
    /** 当前生效高水位（feedback = 学习值/安全网；fixed = 配置值）。 */
    highWater: number;
    lowWater: number;
    /** 本周期连续大请求计数，达到提前压缩阈值后不再递增。 */
    sustainedRequests: number;
    /** 模型侧反馈样本数（usage 实测次数）。 */
    samples: number;
    /** 最近一次实测占用率。 */
    lastRatio: number | null;
    /** 历史最高实测占用率。 */
    maxRatio: number | null;
    /** 模型侧报告溢出次数。 */
    overflows: number;
    /** 溢出待压缩（下一装配立即压）。 */
    overflowPending: boolean;
    /** 学习到的高/低水位（null = 尚无反馈）。 */
    learnedHighWater: number | null;
    learnedLowWater: number | null;
    /** 本次判定依据（上次装配）。 */
    basedOn: 'overflow' | 'feedback' | 'estimate' | null;
  };
  /** v0.7.5：控制页性能/用量补全（宿主隐藏 TPS 与上下文条时的同源展示）。 */
  performance: {
    tps: number | null;
    lastTps: number | null;
    ttftMs: number | null;
    decodeTokens: number;
    decodeMs: number;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
  };
  context: {
    tokens: number | null;
    source: 'provider' | 'estimate' | 'none';
    providerTokens: number | null;
    estimatedTokens: number | null;
    window: number;
    percent: number | null;
  };
  /** v0.6.6（P0-1/P0-6/P1-4/P1-5）：治理指标——平均水位/P95/地板、有效窗口、
   *  压缩决策账、重读率、预热。 */
  governance: GovernanceMetrics & { enabled: boolean };
}

function promptCount(value: unknown): number | null {
  const usage = value as { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | null;
  if (typeof usage?.inputTokens !== 'number') return null;
  const counts = [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const tokens = counts.reduce((total, n) => total + n, 0);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export class DriverReport {
  /** S5 快照贡献端口（apply() 注入 systemPrompt.context；代码通道的状态摘要注入通道）。 */
  #runtimeContextPort: ((text: string) => void) | undefined = undefined;
  /** 最近一次 S5 状态摘要文本（去重：同文本不重发）。 */
  #lastDigestSent: string | null = null;
  /** 最近一次随回灌注入的状态摘要（去重：同文本不重复占请求体积）。 */
  lastDigestInjected: string | null = null;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** v0.4.2：运行时缓存口径快照（控制页/对账用）。口径与 dsh-llm Usage 一致：
   *  计费输入 = 未命中输入 + 缓存读 + 缓存写。适配器从未上报缓存字段（离线 mock /
   *  旧宿主）时 cacheHitRatio 为 null——不把缺数据渲染成 0%。
   *  v0.4.3（P0-7①）：cacheHitRatio 是 **diagnostic-only**（分母随总量压缩收缩，比值
   *  不可跨实验比较——升级清单 §0.5）；对账主口径是聚合三元组 providerInputSum / requests /
   *  resetCount，全部可从 request 记录外部复算（providerInputSum = Σ providerInputTokens，
   *  requests = request 记录数，resetCount = 最后一条记录的 resetSeq）。 */
  cacheStats(): {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    billedInput: number;
    cacheHitRatio: number | null;
    /** v0.4.3 聚合三元组（可外部复算）：ΣproviderInputTokens / request 记录数 / 重置纪元。 */
    providerInputSum: number;
    requests: number;
    resetCount: number;
  } {
    const { journal, counters } = this.#deps;
    // The rolling journal can discard old records. Use the same cumulative
    // counters before and after a trim, including late provider usage.
    return {
      ...counters.usage,
      billedInput: counters.billedInput,
      cacheHitRatio: counters.cacheHitRatio,
      ...journal.requestTotals,
    };
  }

  /** Reuse the loaded session, never reopen the log or replay usage into billing.
   * Older versions put a tool step's usage on assistant/attempt instead of the
   * preceding message. A request/context applies until the next route change. */
  restoreContext(seed: readonly unknown[]): void {
    const { counters, settings } = this.#deps;
    if (counters.requestCount || !seed.length) return;
    let sample: { tokens: number | null; estimate: number | null } | undefined;
    for (let i = seed.length - 1; i >= 0; i--) {
      const row = seed[i] as { type?: string; data?: {
        provider?: string; model?: string; usage?: unknown; requestUsage?: unknown; step?: number;
        estimatedInputTokens?: number;
        stream?: { chunk?: { type?: string; usage?: unknown } }[];
      } } | null;
      const data = row?.data;
      if (!data) continue;
      if (row?.type === 'request/context') {
        if (data.model !== settings.values.model || data.provider !== settings.values.provider) return;
        break;
      }
      if (sample) continue;
      // The end-of-turn totals use the same event name but have steps, not step.
      if (row?.type === 'plugin:tf-agent/step' && Number.isSafeInteger(data.step)) {
        const estimate = data.estimatedInputTokens;
        sample = {
          tokens: promptCount(data.requestUsage),
          estimate: typeof estimate === 'number' && Number.isSafeInteger(estimate) && estimate > 0 ? estimate : null,
        };
      } else if (row?.type === 'assistant/message' || row?.type === 'assistant/attempt') {
        const stream = data.stream;
        const usage = data.usage ?? (Array.isArray(stream)
          ? stream.findLast(frame => frame?.chunk?.type === 'usage')?.chunk?.usage : undefined);
        const tokens = promptCount(usage);
        if (tokens !== null) sample = { tokens, estimate: null };
      }
    }
    if (sample) {
      counters.lastPromptTokens = sample.tokens;
      counters.lastWireEstimate = sample.estimate;
    }
  }

  runtimeStatus(): RuntimeStatus {
    const { settings, memory, round, counters, timeline, assembly } = this.#deps;
    const peek = settings.obs.peekMetrics();
    const executor =
      settings.values.channel === 'code'
        ? settings.codeSource === 'preset'
          ? 'ptc-preset'
          : settings.codeSource === 'bridge'
            ? 'ptc-bridge'
            : 'none'
        : 'native';
    const surface =
      settings.values.channel === 'code'
        ? settings.codeSource === 'preset'
          ? 'preset 原样（不注册不裁剪）'
          : '仅 tf-code'
        : settings.values.surfacePolicy === 'reserved-only'
          ? '透传（tf-* 保留）'
          : 'profile（回退演练）';
    const compaction = this.#compaction();
    const window = resolveRuntimeWindow({
      model: settings.values.model,
      configuredMaxInput: settings.effectiveLimits().maxInputTokens,
      highWater: compaction.highWater,
      governance: settings.values.governance,
    });
    return {
      channel: settings.values.channel,
      tier: settings.values.tier,
      ...(settings.values.mode === undefined ? {} : { mode: settings.values.mode }),
      ...settings.toolRoute(),
      codeSource: settings.values.channel === 'code' ? settings.codeSource : undefined,
      channelFallback: settings.channelFallback,
      requestedChannel: settings.requestedChannel,
      // wire 推理/思考诊断面（面板/CLI status 可见）：
      reasoning: {
        strategy: settings.values.reasoningStrategy,
        thinkingMode: settings.values.thinkingMode,
        ...(settings.values.reasoningEffort === undefined ? {} : { reasoningEffort: settings.values.reasoningEffort }),
      },
      diagnostics: this.#deps.env.diagnostics.snapshot(),
      requests: memory.taskRequestCount,
      rebases: memory.rebasesTask,
      redundantPeeks: {
        hits: Math.max(0, peek.redundantHits - memory.peekMetricsBase.hits),
        total: Math.max(0, peek.peekRequests - memory.peekMetricsBase.total),
      },
      summaries: counters.summaryBlocks,
      executor,
      surface,
      effective: settings.effectiveParams(),
      limits: settings.values.limits,
      ...(settings.ptcDescriptor === undefined ? {} : { ptc: settings.ptcDescriptor }),
      assembly: {
        policy: settings.values.assemblyPolicy,
        fallbacks: assembly.assemblyFallbacks,
        lastFallback: assembly.assemblyFallbackReason,
        systemHash: timeline.lastPlan === null ? null : timeline.lastPlan.system.hash,
        estimatedInputTokens: timeline.lastPlan === null ? null : timeline.lastPlan.budget.estimatedInputTokens,
      },
      prefixAuto: {
        attempts: round.prefixAutoContinues,
        max: MAX_PREFIX_AUTO_CONTINUES,
        remaining: Math.max(0, MAX_PREFIX_AUTO_CONTINUES - round.prefixAutoContinues),
        enabled: settings.values.autoContinueOnPrefixFail === true,
      },
      compaction,
      ...this.#performance(),
      governance: { ...timeline.governance.snapshot(window), enabled: settings.values.governance.enabled },
    };
  }

  #compaction(): RuntimeStatus['compaction'] {
    const { settings, timeline } = this.#deps;
    const mode = settings.values.compaction.mode ?? 'fixed';
    const effective = settings.effectiveWatermarks();
    return {
      mode,
      highWater: effective.highWater,
      lowWater: effective.lowWater,
      sustainedRequests: timeline.compactionFeedback.sustainedRequests,
      samples: timeline.compactionFeedback.samples,
      lastRatio: timeline.compactionFeedback.lastRatio,
      maxRatio: timeline.compactionFeedback.maxRatio,
      overflows: timeline.compactionFeedback.overflows,
      overflowPending: timeline.compactionFeedback.overflowPending,
      learnedHighWater: timeline.compactionFeedback.highWater,
      learnedLowWater: timeline.compactionFeedback.lowWater,
      basedOn: timeline.lastCompactionBasis,
    };
  }

  #performance(): Pick<RuntimeStatus, 'performance' | 'context' | 'usage'> {
    const { settings, counters } = this.#deps;
    const window = settings.contextWindowTokens();
    const providerTokens = counters.lastPromptTokens;
    const estimatedTokens = counters.lastWireEstimate;
    const tokens = providerTokens ?? estimatedTokens;
    const source: 'provider' | 'estimate' | 'none' =
      providerTokens !== null ? 'provider' : estimatedTokens !== null ? 'estimate' : 'none';
    const averageTps =
      counters.speedDecodeMs > 0
        ? Math.round((counters.speedDecodeTokens / (counters.speedDecodeMs / 1000)) * 10) / 10
        : null;
    const billedInput = counters.billedInput;
    return {
      performance: {
        tps: averageTps,
        lastTps: counters.lastTps,
        ttftMs: counters.lastTtftMs,
        decodeTokens: counters.speedDecodeTokens,
        decodeMs: counters.speedDecodeMs,
      },
      usage: {
        ...counters.usage,
        totalTokens: billedInput + counters.usage.outputTokens,
      },
      context: {
        tokens,
        source,
        providerTokens,
        estimatedTokens,
        window,
        percent: tokens !== null && window > 0 ? Math.round((tokens / window) * 1000) / 10 : null,
      },
    };
  }

  /** F7：按句柄取回观测原文（段边界丢弃的旧段原文、命令产出等）；未知句柄返回 null。
   *  只读通道，不进上下文——供排障/回取与评测断言使用。 */
  peekHandle(handle: string, fromLine = 1, toLine = Number.MAX_SAFE_INTEGER): string | null {
    const { settings } = this.#deps;
    return settings.obs.peek(handle, fromLine, toLine);
  }

  /** v0.4.0（P5）：当前冻结工具面的工具名（tf-code 全绑定生成用）。无面 = 空数组（0.3.x 行为）。 */
  surfaceNames(): readonly string[] {
    const { settings } = this.#deps;
    return settings.currentSurface?.names ?? [];
  }

  /** 0.6.0（RA-1）：最近一次成功投影的 AssemblyPlan（dry-run 对账用；null = 尚未投影）。
   *  返回不可变快照语义：调用方只读，不得改写（内部对象不对外暴露写路径）。 */
  lastAssemblyPlan(): AssemblyPlan | null {
    const { timeline } = this.#deps;
    return timeline.lastPlan;
  }

  /** 0.6.0（RA-1）：dry-run —— 用当前状态投影一次但不发送、不改变任何状态。
   *  与真实请求逐字段 diff 用它（同一状态两次投影必须逐字节一致）。 */
  assemblyDryRun(): AssemblyPlan | null {
    const { settings, memory } = this.#deps;
    const snap = settings.renderer.assemblySnapshot();
    const firstRequest = memory.taskRequestCount === 0;
    const surface = settings.currentSurface;
    const decls: AssemblyToolDecl[] | null =
      settings.values.nativeTools && !firstRequest && surface !== undefined && surface.schemas.length > 0
        ? // 0.6.0 复查修复（assembly.ts 契约）：先按名字典序排序、再截断——此前按宿主 schemas
          // 数组顺序截前 N 个，projectToolDecls 内部的第二次截断成为空操作；宿主返回顺序
          // 不稳定时声明面（进而 system 前缀）漂移，触发前缀断言 → plan 模式整体回退。
          [...surface.schemas]
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .slice(0, MAX_DECLARED_TOOLS)
            .map(d => ({ name: d.name, description: d.description, parameters: d.parameters }))
        : null;
    const asRole = (role: string): 'system' | 'user' | 'assistant' =>
      role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user';
    return projectAssembly({
      channel: snap.parts.system,
      protocol: snap.parts.protocol,
      toolsBlock: snap.parts.toolSchemas,
      tools: decls,
      invariants: snap.parts.invariants,
      state: '',
      history: snap.append.map(b => ({
        role: asRole(b.role),
        content: b.content,
        ...(b.source === undefined ? {} : { source: b.source }),
      })),
      tail: snap.tail.map(b => ({ role: asRole(b.role), content: b.content })),
      reasoning: settings.values.reasoningStrategy,
      budgetLimit: settings.effectiveLimits().maxInputTokens,
    });
  }

  /** 0.6.0（RA-3）：工具名可达性（声明面之外的按名调用仍应可用）。 */
  toolReachable(name: string): boolean {
    const { settings } = this.#deps;
    return settings.surface.validateCallName(name) === null;
  }

  snapshot(): DriverSnapshot {
    const { journal, settings, counters } = this.#deps;
    const obs = settings.obs;
    return {
      diagnostics: this.#deps.env.diagnostics.snapshot(),
      records: [...journal.records],
      counters: () => {
        const c = obs.counters();
        return { injected: c.injected, produced: c.produced, peeked: c.peeked, injectedRatio: obs.injectedRatio() };
      },
      usage: { ...counters.usage },
      requestCount: counters.requestCount,
      stableHashes: [...counters.stableHashes],
      channel: () => ({
        channel: settings.values.channel,
        requestedChannel: settings.requestedChannel,
        tier: settings.values.tier,
        codeSource: settings.values.channel === 'code' ? settings.codeSource : undefined,
        channelFallback: settings.channelFallback,
      }),
      peekMetrics: () => obs.peekMetrics(),
      rebaseCounts: () => ({
        planned: journal.records.filter(
          r => r.kind === 'cache-reset' && (r.cause === 'compaction' || r.cause === 'channel-switch'),
        ).length,
        appendDrift: journal.records.filter(r => r.kind === 'fault' && r.fault === 'prefix-reset').length,
        session: counters.rebasesSession,
      }),
    };
  }

  // ------------------------------------------------------------------ 评测 dump（08 号 METRICS.md M3）

  /**
   * env STREAM_LOOP_EVAL_DUMP 门控：turn 结束把 snapshot 落 JSON 文件（<prefix>-turn<N>.json）。
   * injected_ratio 权威口径的取证来源（07 号 §3.2 裁定：驱动器 snapshot 为准）；
   * 写入失败只告警不抛（fail-open，红线 5——记账不毁任务）。未设 env 时零开销直返。
   */
  dumpEval(turn: number, reason: TurnEndReason): void {
    const { env, journal } = this.#deps;
    const prefix = process.env.STREAM_LOOP_EVAL_DUMP;
    if (prefix === undefined || prefix === '') return;
    try {
      const snap = this.snapshot();
      writeFileSync(
        `${prefix}-turn${turn}.json`,
        JSON.stringify(
          {
            sessionId: env.sessionId,
            taskId: env.taskId,
            turn,
            turnEndReason: reason,
            requestCount: snap.requestCount,
            diagnostics: snap.diagnostics,
            usage: snap.usage,
            stableHashes: snap.stableHashes,
            counters: snap.counters(),
            records: snap.records,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      journal.warn('eval dump 写入失败（fail-open）', error);
    }
  }

  // ------------------------------------------------------------------ O5 阶梯（0.5.0：任务级基数）

  /** Compatibility field for request telemetry. */
  budgetLevel(): BudgetLevel {
    return 'normal';
  }

  /** 任务级花费（严格口径：input + output + 注入折算；观测告警与报表用，不含 cacheRead）。 */
  taskSpentTokens(): number {
    const { memory, counters } = this.#deps;
    const input = Math.max(0, counters.usage.inputTokens - memory.usageBase.inputTokens);
    const output = Math.max(0, counters.usage.outputTokens - memory.usageBase.outputTokens);
    const injected = Math.max(0, counters.injectedChars - memory.injectedCharsBase);
    return input + output + Math.ceil(injected / 4);
  }

  /** 0.5.0 观测预算判定（budgetTokens 降为观测项——D7；超阈值 warn + 台账，不改行为）。 */
  observeBudgetOnce(turn: number): void {
    const { journal, settings, memory } = this.#deps;
    const result = observeBudget(this.taskSpentTokens(), settings.values.observeBudgetTokens);
    if (result === null || !result.warn || memory.budgetWarned) return;
    memory.budgetWarned = true;
    const detail =
      `观测预算：本任务花费 ${this.taskSpentTokens()} tokens ≥ 90% × ${settings.values.observeBudgetTokens}` +
      `（观测告警，不改变执行行为；cacheRead 未按 1:1 计入——D7）`;
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'budget-observe', detail });
    journal.write('plugin:tf-agent/fault', {
      fault: 'budget-observe',
      spent: this.taskSpentTokens(),
      threshold: settings.values.observeBudgetTokens,
      ratio: result.ratio,
      turn,
    });
    journal.warn(`[stream-loop] ${detail}`);
  }

  /** S5 快照贡献端口（apply() 注入；代码通道的状态摘要注入通道，U10 探针面）。 */
  setRuntimeContextPort(port: (text: string) => void): void {
    this.#runtimeContextPort = port;
  }

  /** 当前语义状态摘要行（控制页 / S5 贡献共用同一投影；无计划时 null）。 */
  stateDigestLine(): string | null {
    const { settings, memory } = this.#deps;
    if (!settings.values.stateDigest) return null;
    return memory.plan ? '清单 v' + memory.plan.revision + ' · ' + memory.plan.items.size + ' 项' : null;
  }

  // ------------------------------------------------------------------ 账本

  /**
   * 0.5.0 S5 快照贡献（§2.4 接缝 5 / §5.6(2)）：systemPrompt.context 由宿主 loop 渲染成
   * runtime-context 快照消息并 supersede 旧快照——语义自带版本替换，不造成前缀无限增长。
   * 端口缺席（离线/宿主未接）时静默跳过（标准通道的摘要已走回灌通道）；同文本不重发。
   */
  pushRuntimeContext(text: string): void {
    const { journal } = this.#deps;
    if (this.#runtimeContextPort === undefined) return;
    if (this.#lastDigestSent === text) return;
    this.#lastDigestSent = text;
    try {
      this.#runtimeContextPort(text);
      journal.write('plugin:tf-agent/cache', { kind: 's5-context', chars: text.length });
    } catch (error) {
      journal.warn('S5 runtime context 贡献失败（fail-open：标准通道回灌不受影响）', error);
    }
  }
}
