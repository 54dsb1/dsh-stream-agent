import type { CompactAggressiveness } from '../../kernel/compaction.ts';
import { normalizeCompactionWatermarks, type CompactionWatermarks } from '../../kernel/governor.ts';
import { limitOf, type LimitValues } from '../../kernel/limits.ts';
import {
  DEFAULT_BUDGET_TOKENS_OBSERVE,
  DEFAULT_CHANNEL,
  DEFAULT_TIER,
  getAgentMode,
  getTier,
  normalizeAgentMode,
  type AgentMode,
  type ChannelId,
  type TierId,
} from '../../kernel/modes.ts';
import type { SpeculativePrefetchOptions } from '../../kernel/prefetch.ts';
import type { ResultProjectionPolicy } from '../../kernel/projection.ts';
import type { ResultLifecycleOptions } from '../../kernel/result-lifecycle.ts';
import type { ResultStoreOptions } from '../../kernel/result-store.ts';
import type { ProjectionOptions, ToolBatchOptions } from '../../kernel/tool-batch.ts';
import type { ToolFlowMode } from '../../kernel/tool-flow.ts';
import type { ToolIndexOptions } from '../../kernel/tool-index.ts';
import type { TransientRetryOptions } from '../../kernel/transient.ts';
import type { CompactionGovernanceOptions } from '../compaction-runtime.ts';
import { resolveDriverFeatures } from '../driver-options.ts';
import { DEFAULT_PEEK_ANCHOR_EVERY } from './policy.ts';
import { DEFAULT_CODE_QUOTA, type CodeLoopOptions, type CodeQuota } from '../ptc-bridge.ts';
import type { StreamDriverConfig } from '../stream-contracts.ts';
import { DEFAULT_TOOL_MAPPING, type ToolMapping } from '../tool-mapping.ts';
import { normalizeResultProjection } from '../tool-results.ts';
import type { SurfacePolicy } from '../tool-surface.ts';
import type { DriverPorts } from '../stream-contracts.ts';

type ConfigPorts = Pick<DriverPorts, 'onWarning' | 'executeCode' | 'toolsService'>;

// Configuration precedence is resolved once here for both construction and live updates.
export interface DriverValues {
  provider: string;
  model: string;
  reasoningEffort?: string;
  limits: LimitValues;
  maxParallelToolCalls: number;
  stallReentries: number;
  maxSteps: number;
  maxInputTokens: number;
  compactAggressiveness: CompactAggressiveness;
  compaction: CompactionWatermarks;
  keepRecent: number;
  maxSummaryChars: number;
  peekBudgetChars: number;
  peekAnchorEvery: number;
  effectElision: boolean;
  effectElisionKeepRecent: number;
  stateDigest: boolean;
  surfaceCompaction: boolean;
  contextFold: boolean;
  contextRaw: boolean;
  autoContinueOnPrefixFail: boolean;
  spanLedger: boolean;
  toolFlow: ToolFlowMode;
  mergeBatchFeedback: boolean;
  toolBatch: ToolBatchOptions;
  projection: ProjectionOptions;
  cacheAwareAssembly: boolean;
  speculativePrefetch: SpeculativePrefetchOptions;
  resultLifecycle: ResultLifecycleOptions;
  governance: CompactionGovernanceOptions;
  transientRetry: TransientRetryOptions;
  codeLoop: Required<CodeLoopOptions>;
  contentIdentity: { enabled: boolean };
  toolIndexing: ToolIndexOptions;
  branchPrewrite: { enabled: boolean };
  noteLog: { enabled: boolean; capture: boolean | 'auto'; section: boolean | 'auto'; keepRecent: number };
  peekIndex: boolean;
  maxReadChars: number;
  toolResultChars: number;
  observationMaxChars: number;
  resultStore: ResultStoreOptions;
  prefixPolicy: 'auto' | 'rebase' | 'fail';
  rebaseBudgetRatio: number;
  maxRebasesPerTurn: number;
  maxRebasesPerSession: number;
  surfacePolicy: SurfacePolicy;
  channel: ChannelId;
  tier: TierId;
  mode?: AgentMode;
  observeBudgetTokens: number;
  readFeedbackBudgetPerRequest: number;
  streamIdleTimeoutMs: number;
  streamFirstTokenTimeoutMs: number;
  readFeedbackLimit: number;
  selfReadFeedback: 'receipt' | 'full';
  codeEnabled: boolean;
  codeTimeoutMs?: number;
  codeQuota: Required<CodeQuota>;
  codeValueInjectLimit: number;
  nativeResultLimit: number;
  nativeToolSchemasEnabled: boolean;
  enablePlan: boolean;
  review: boolean;
  shellTool: 'auto' | 'bash' | 'pwsh' | 'cmd' | 'streambash' | 'custom';
  shellSandbox: 'inherit' | 'off';
  toolsHint: boolean;
  resultProjection: ResultProjectionPolicy;
  segmentMaxChars: number;
  toolMapping: ToolMapping;
  nativeTools: boolean;
  callCommand: boolean;
  assemblyPolicy: 'host' | 'plan';
  assemblyFaultInject?: { project?: boolean };
  strictAdmission: boolean;
  faultPrefixDrift?: { kind: 'append' | 'stable' | 'shrink'; oncePerTurn?: boolean; rearm?: boolean };
  reasoningStrategy: 'provider-required' | 'drop-stale';
  thinkingMode: string;
}

export function withModeDefaults(config: StreamDriverConfig): StreamDriverConfig {
  const modeSpec = getAgentMode(config.mode);
  if (modeSpec !== undefined) {
    config = {
      ...config,
      channel: modeSpec.channel,
      tier: modeSpec.tier,
      review: modeSpec.review,
      protocolLevel: modeSpec.protocolLevel,
      enablePlan: config.enablePlan ?? modeSpec.enablePlan,
    };
  }
  return config;
}

export function resolveInitialChannel(config: StreamDriverConfig, ports: Pick<ConfigPorts, 'onWarning'>) {
  let channelFallback: string | undefined;
  let requestedChannel: ChannelId = config.channel ?? DEFAULT_CHANNEL;
  let codeSource: 'preset' | 'bridge' | 'none' | undefined;
  if (requestedChannel === 'code') {
    if (config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge') {
      codeSource = config.codeChannelSource;
    } else if (config.codeSource !== undefined) {
      codeSource = config.codeSource;
    } else {
      const live = config.codeSourceProbe?.() ?? null;
      if (live !== null) {
        codeSource = live;
        (ports.onWarning ?? (() => {}))(
          `[stream-loop] 代码通道来源惰性探针命中 = ${live}（装载期探测为空——PTC 预设/ptcRuntime 后到，0.6.1）`,
        );
      } else {
        codeSource = 'none';
      }
    }
    if (codeSource === 'none') {
      // §5.2 第三分支：拒绝进入代码通道，回退标准通道（warn + 台账 + 控制栏状态，
      // 绝不静默降级）。控制状态由 takeover/控制页读取 runtimeChannel 看到回退事实。
      const reason = 'PTC兼容模式不可用：未检测到 PTC 预设或 ptcRuntime（来源判定 none）——回退标准通道';
      (ports.onWarning ?? (() => {}))(`[stream-loop] ${reason}`);
      channelFallback = reason;
      requestedChannel = DEFAULT_CHANNEL;
      codeSource = undefined;
    }
  }
  const availableCodeSource =
    config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge'
      ? config.codeChannelSource
      : config.codeSource === 'preset' || config.codeSource === 'bridge'
        ? config.codeSource
        : codeSource === 'preset' || codeSource === 'bridge'
          ? codeSource
          : null;
  return { channel: requestedChannel, codeSource, channelFallback, availableCodeSource };
}

export function resolveCompaction(
  config: StreamDriverConfig,
  activeLimits: LimitValues,
  ports: Pick<ConfigPorts, 'onWarning'>,
): CompactionWatermarks {
  const compactionHighPercent =
    activeLimits.compactionHighPercent !== undefined ? limitOf(activeLimits, 'compactionHighPercent') : undefined;
  const compactionLowPercent =
    activeLimits.compactionLowPercent !== undefined ? limitOf(activeLimits, 'compactionLowPercent') : undefined;
  const compactionHigh =
    config.compactionHighWater ?? (compactionHighPercent === undefined ? undefined : compactionHighPercent / 100);
  const compactionLow =
    config.compactionLowWater ?? (compactionLowPercent === undefined ? undefined : compactionLowPercent / 100);
  const compactionInput =
    compactionHigh !== undefined || compactionLow !== undefined || config.compactionMode !== undefined
      ? {
          ...(config.compaction ?? {}),
          ...(config.compactionMode === undefined ? {} : { mode: config.compactionMode }),
          ...(compactionHigh === undefined ? {} : { highWater: compactionHigh }),
          ...(compactionLow === undefined ? {} : { lowWater: compactionLow }),
        }
      : (config.compaction ?? getAgentMode(config.mode)?.compaction);
  const compactionOptions = normalizeCompactionWatermarks(compactionInput);
  for (const message of compactionOptions.warnings) ports.onWarning?.(`[stream-loop] ${message}`);
  return compactionOptions.options;
}

// Only limits can change while a task is active. Derive a complete replacement
// so removing a key also removes the old effective value.
export function resolveLimitValues(config: StreamDriverConfig, values: LimitValues) {
  const contextRaw = config.contextRaw === true;
  const contextFold = !contextRaw && config.contextFold !== false;
  const pick = (explicit: number | undefined, key: Parameters<typeof limitOf>[1]): number =>
    explicit ?? (values[key] !== undefined ? limitOf(values, key) : 0);
  const inputLimit = pick(config.maxInputTokens, 'maxInputTokens');
  return {
    limits: values,
    stallReentries: config.stallReentries ?? config.maxReentries ?? values.stallReentries ?? values.maxReentries ?? 0,
    maxSteps: config.maxSteps ?? config.maxRequests ?? limitOf(values, 'maxSteps'),
    maxInputTokens: inputLimit,
    keepRecent: pick(config.keepRecent, 'keepRecent'),
    maxSummaryChars: pick(config.maxSummaryChars, 'maxSummaryChars'),
    peekBudgetChars: pick(config.peekBudgetChars, 'peekBudgetChars'),
    peekAnchorEvery: pick(config.peekAnchorEvery, 'peekAnchorEvery') || DEFAULT_PEEK_ANCHOR_EVERY,
    maxParallelToolCalls: pick(config.maxParallelToolCalls, 'maxParallelToolCalls') || 3,
    effectElisionKeepRecent: contextFold ? pick(config.effectElisionKeepRecent, 'effectElisionKeepRecent') : 0,
    maxReadChars: contextRaw ? 0 : pick(config.maxReadChars, 'maxReadChars'),
    toolResultChars: contextRaw ? 0 : pick(config.toolResultChars, 'toolResultChars'),
    segmentMaxChars: contextFold ? pick(config.segmentMaxChars, 'segmentMaxChars') : 0,
    maxRebasesPerTurn:
      config.maxRebasesPerTurn ?? (values.maxRebasesPerTurn !== undefined ? limitOf(values, 'maxRebasesPerTurn') : -1),
    maxRebasesPerSession:
      config.maxRebasesPerSession ??
      (values.maxRebasesPerSession !== undefined ? limitOf(values, 'maxRebasesPerSession') : -1),
    observeBudgetTokens:
      config.observeBudgetTokens ??
      config.budgetTokens ??
      (values.observeBudgetTokens !== undefined
        ? limitOf(values, 'observeBudgetTokens')
        : DEFAULT_BUDGET_TOKENS_OBSERVE),
    readFeedbackBudgetPerRequest:
      config.readFeedbackBudgetPerRequest ?? limitOf(values, 'readFeedbackBudgetPerRequest'),
    readFeedbackLimit: contextRaw ? 0 : (config.readFeedbackLimit ?? limitOf(values, 'readFeedbackLimit')),
    codeValueInjectLimit: contextRaw ? 0 : pick(config.codeValueInjectLimit, 'codeValueInjectLimit'),
    nativeResultLimit: contextRaw ? 0 : pick(config.nativeResultLimit, 'nativeResultLimit'),
    codeQuota: {
      ...DEFAULT_CODE_QUOTA,
      ...(config.codeQuota ?? {}),
      maxSubcalls: config.codeQuota?.maxSubcalls ?? limitOf(values, 'codeMaxSubcalls'),
      maxOutputBytes: config.codeQuota?.maxOutputBytes ?? limitOf(values, 'codeMaxOutputBytes'),
      maxWallMs: config.codeQuota?.maxWallMs ?? limitOf(values, 'codeMaxWallMs'),
    },
  };
}

export function initialDriverValues(
  config: StreamDriverConfig,
  ports: ConfigPorts,
  activeLimits: LimitValues,
  requestedChannel: ChannelId,
  codeSource: DriverValuesSource,
): DriverValues {
  const modeSpec = getAgentMode(config.mode);
  const agentMode = normalizeAgentMode(config.mode);
  const tv = getTier(config.tier ?? DEFAULT_TIER).values;
  const codeChannel = requestedChannel === 'code';
  const contextRaw = config.contextRaw === true;
  const contextFold = !contextRaw && config.contextFold !== false;
  return {
    provider: config.provider,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    ...resolveLimitValues(config, activeLimits),
    compactAggressiveness: config.compactAggressiveness ?? tv.compactAggressiveness,
    compaction: resolveCompaction(config, activeLimits, ports),
    effectElision: !contextRaw && config.effectElision !== false,
    stateDigest: config.stateDigest !== false,
    surfaceCompaction: contextFold && config.surfaceCompaction !== false,
    contextFold,
    contextRaw,
    autoContinueOnPrefixFail: config.autoContinueOnPrefixFail !== false,
    spanLedger: !contextRaw && config.spanLedger !== false,
    toolFlow: config.toolFlow === 'barrier-all' ? 'barrier-all' : 'auto',
    ...resolveDriverFeatures(config, ports.onWarning),
    peekIndex: config.peekIndex !== false,
    observationMaxChars: config.observationMaxChars ?? 0,
    prefixPolicy: config.prefixPolicy ?? 'auto',
    reasoningStrategy: config.reasoningStrategy === 'drop-stale' ? 'drop-stale' : 'provider-required',
    thinkingMode:
      typeof config.thinkingMode === 'string' && config.thinkingMode.trim() !== ''
        ? config.thinkingMode.trim()
        : 'disabled',
    rebaseBudgetRatio: config.rebaseBudgetRatio ?? 1.5,
    surfacePolicy: config.surfacePolicy ?? 'reserved-only',
    channel: requestedChannel,
    tier: config.tier ?? DEFAULT_TIER,
    mode: agentMode,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? 60_000,
    streamFirstTokenTimeoutMs:
      config.streamFirstTokenTimeoutMs ??
      ((config.streamIdleTimeoutMs ?? 60_000) <= 0 ? 0 : Math.max(120_000, config.streamIdleTimeoutMs ?? 0)),
    selfReadFeedback: config.selfReadFeedback ?? 'full',
    codeEnabled:
      ((codeChannel && codeSource === 'bridge') || config.enableCode === true) && ports.executeCode !== undefined,
    codeTimeoutMs: config.codeTimeoutMs,
    nativeToolSchemasEnabled: config.nativeToolSchemas !== undefined,
    enablePlan: config.enablePlan ?? true,
    review: config.review !== false,
    shellTool: config.shellTool ?? 'auto',
    shellSandbox: process.env.DSH_SANDBOX === 'off' || config.shellSandbox === 'off' ? 'off' : 'inherit',
    toolsHint: config.toolsHint === true || (config.toolsHint !== false && modeSpec !== undefined),
    resultProjection: normalizeResultProjection(contextRaw ? false : config.resultProjection, true),
    toolMapping: config.toolMapping ?? DEFAULT_TOOL_MAPPING,
    nativeTools: config.nativeTools === true,
    callCommand: config.callCommand !== false && ports.toolsService !== undefined,
    assemblyPolicy: config.assemblyPolicy === 'plan' ? 'plan' : 'host',
    ...(config.assemblyFaultInject === undefined ? {} : { assemblyFaultInject: config.assemblyFaultInject }),
    strictAdmission: config.strictAdmission === true,
    ...(config.faultPrefixDrift === undefined ? {} : { faultPrefixDrift: config.faultPrefixDrift }),
  };
}

type DriverValuesSource = 'preset' | 'bridge' | 'none' | undefined;
