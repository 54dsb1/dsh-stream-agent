import { useFunctions } from '../../kernel/function-tools.ts';
import { mergeLimits, sanitizeLimitPatch, type LimitValues } from '../../kernel/limits.ts';
import { CHANNELS, TIERS, getAgentMode, type ChannelId, type TierId } from '../../kernel/modes.ts';
import type { ToolFlowMode } from '../../kernel/tool-flow.ts';
import type { StreamAgentFactoryDeps } from './agent-contracts.ts';
import {
  asSurfaceProfile,
  resolveProtocolLevel,
  sanitizeProtocolSections,
  type LoopEntryConfig,
} from '../loop-config.ts';
import { lastRecordedTurn } from '../session-events.ts';
import type { StreamDriverConfig } from '../stream-contracts.ts';
import { DEFAULT_TOOL_MAPPING } from '../tool-mapping.ts';
import type { SurfacePolicy } from '../tool-surface.ts';
import { codeSource } from './session-ptc.ts';
import type { ControlStateWithSource } from '../control-state.ts';
import type { LoopHost } from './loop-host.ts';

// Only explicitly supported entry options can flow into a session. Host ports,
// private test hooks and options resolved below never come from a config spread.
const FORWARDED = [
  'dependencyRecall',
  'maxSteps',
  'maxInputTokens',
  'compactAggressiveness',
  'compaction',
  'compactionGovernance',
  'resultProjection',
  'review',
  'compactionHighWater',
  'compactionLowWater',
  'compactionMode',
  'keepRecent',
  'maxSummaryChars',
  'peekBudgetChars',
  'effectElision',
  'effectElisionKeepRecent',
  'stateDigest',
  'surfaceCompaction',
  'spanLedger',
  'mergeBatchFeedback',
  'toolBatch',
  'projection',
  'cacheAwareAssembly',
  'speculativePrefetch',
  'resultLifecycle',
  'transientRetry',
  'codeLoop',
  'contentIdentity',
  'toolIndexing',
  'branchPrewrite',
  'noteLog',
  'peekIndex',
  'maxReadChars',
  'readFeedbackLimit',
  'prefixPolicy',
  'rebaseBudgetRatio',
  'maxRebasesPerTurn',
  'maxRebasesPerSession',
  'codeChannelSource',
  'observeBudgetTokens',
  'stallReentries',
  'toolsHint',
  'streamIdleTimeoutMs',
  'streamFirstTokenTimeoutMs',
  'codeTimeoutMs',
  'codeQuota',
  'codeValueInjectLimit',
  'nativeResultLimit',
  'toolResultChars',
  'observationMaxChars',
  'resultStore',
  'enablePlan',
  'autoContinueOnPrefixFail',
  'allowSensitivePaths',
  'redactOutput',
  'changeReceipts',
  'segmentMaxChars',
  'nativeToolSchemas',
  'systemPrompt',
  'protocolText',
  'invariants',
  'protocolAppend',
  'functionTools',
  'streamProbes',
  'streamBashOnly',
] as const satisfies readonly (keyof LoopEntryConfig & keyof StreamDriverConfig)[];

function forwarding(config: LoopEntryConfig) {
  type Selection = Pick<LoopEntryConfig, (typeof FORWARDED)[number]>;
  return Object.fromEntries(FORWARDED.map(key => [key, config[key]])) as Selection;
}

/** Normalize static options once per plugin, never on a status poll. */
export function loopSettings(host: LoopHost) {
  const { config, warning, defaultSelection, streambashAvailable } = host;
  const ns = config.streamAgent ?? {};
  const explicit = {
    channel: config.channel ?? ns.channel,
    tier: config.tier ?? ns.tier,
    lang: config.lang ?? ns.lang,
    mode: config.mode ?? ns.mode,
    limits: config.limits,
    contextFold: config.contextFold,
    contextRaw: config.contextRaw,
  };
  const surfacePolicyRaw = config.surfacePolicy ?? 'reserved-only';
  const surfacePolicy: SurfacePolicy = surfacePolicyRaw === 'profile' ? 'profile' : 'reserved-only';
  if (surfacePolicyRaw !== 'reserved-only' && surfacePolicyRaw !== 'profile') {
    warning(
      `[stream-loop] surfacePolicy 未知值 "${surfacePolicyRaw}"，归一 reserved-only（可用: reserved-only|profile）`,
    );
  }
  if (surfacePolicy === 'profile') {
    warning(
      '[stream-loop] surfacePolicy=profile 是 0.4.x 过滤行为（已弃用，仅回退演练 §12.4；默认 reserved-only 对第三方工具零影响）',
    );
  }
  // 0.5.2：三层上限（全局 / 通道 / 档位）——全部来自用户；插件不补默认值。
  const sanitizeLayer = (input: unknown, label: string): LimitValues => {
    const parsed = sanitizeLimitPatch(input, label);
    for (const message of parsed.warnings) warning(`[stream-loop] ${message}`);
    return parsed.values;
  };
  const byChannel: Partial<Record<ChannelId, LimitValues>> = {};
  for (const channel of CHANNELS) {
    const raw = config.limitsByChannel?.[channel];
    if (raw !== undefined) byChannel[channel] = sanitizeLayer(raw, `config.limitsByChannel.${channel}`);
  }
  const byTier: Partial<Record<TierId, LimitValues>> = {};
  for (const tier of TIERS) {
    const raw = config.limitsByTier?.[tier];
    if (raw !== undefined) byTier[tier] = sanitizeLayer(raw, `config.limitsByTier.${tier}`);
  }
  const toolFlowRaw = config.toolFlow ?? 'auto';
  if (toolFlowRaw !== 'auto' && toolFlowRaw !== 'barrier-all') {
    warning(`[stream-loop] toolFlow 未知值 "${toolFlowRaw}"，归一 auto（可用: auto|barrier-all）`);
  }
  const toolFlow: ToolFlowMode = toolFlowRaw === 'barrier-all' ? 'barrier-all' : 'auto';

  const reasoningStrategy =
    config.reasoningStrategy === 'drop-stale' || config.reasoningStrategy === 'provider-required'
      ? config.reasoningStrategy
      : undefined;
  if (config.reasoningStrategy && !reasoningStrategy) {
    warning(`reasoningStrategy="${config.reasoningStrategy}" 未识别，按默认 provider-required 处理`);
  }
  const thinkingMode = typeof config.thinkingMode === 'string' ? config.thinkingMode.trim() : undefined;
  const common = {
    selfReadFeedback: config.selfReadFeedback ?? 'full',
    enableCode: config.enableCode,
    persistFallback: config.persistFallback ?? true,
    maxParallelToolCalls: config.maxParallelToolCalls,
    maxReentries: config.maxReentries,
    budgetTokens: config.budgetTokens,
    assemblyLimits: sanitizeLimitPatch(config.limits).values,
    limitsByChannel: byChannel,
    limitsByTier: byTier,
    surfacePolicy,
    toolSurface: asSurfaceProfile(config.toolSurface),
  };
  const shared: Partial<StreamDriverConfig> = {
    ...forwarding(config),
    ...common,
    toolFlow,
    shellTool:
      config.toolMapping !== undefined ? 'custom' : (config.shellTool ?? (streambashAvailable ? 'streambash' : 'auto')),
    toolMapping: config.toolMapping ?? DEFAULT_TOOL_MAPPING,
    ...(reasoningStrategy ? { reasoningStrategy } : {}),
    ...(thinkingMode ? { thinkingMode } : {}),
    ...(config.taskBudget == null ? {} : { taskBudget: config.taskBudget }),
    protocolLevel: resolveProtocolLevel(config.protocolLevel, warning),
    protocolSections: sanitizeProtocolSections(config.protocolSections, warning),
    nativeTools: config.nativeTools === true,
    callCommand: config.callCommand !== false,
    strictAdmission: config.strictAdmission === true,
  };
  const codeSourceProbe = () => codeSource(host);
  const initial = codeSourceProbe();
  warning(
    initial === null
      ? '代码通道来源判定 = none（装载期未检测到 PTC 预设或 ptcRuntime），会话创建和切换时会重新探测'
      : `代码通道来源判定 = ${initial}`,
  );

  function driverConfig(
    { agentOptions, session }: SessionInput,
    projectDir: string | undefined,
    control: ControlStateWithSource,
  ): StreamDriverConfig {
    const source = codeSourceProbe();
    const cfg: StreamDriverConfig = {
      ...shared,
      initialTurn: lastRecordedTurn(session),
      projectDir,
      provider: agentOptions.provider || config.provider || defaultSelection.provider || '',
      model: agentOptions.model || config.model || defaultSelection.model || '',
      reasoningEffort: agentOptions.reasoningEffort ?? config.reasoningEffort ?? defaultSelection.reasoningEffort,
      channel: control.channel,
      tier: control.tier,
      mode: control.mode,
      contextRaw: control.contextRaw,
      contextFold: control.contextFold,
      limits: mergeLimits(
        Number.isSafeInteger(agentOptions.maxTokens) && agentOptions.maxTokens! >= 0
          ? { maxTokens: agentOptions.maxTokens }
          : undefined,
        control.limits,
      ),
      ...(source ? { codeSource: source } : {}),
      codeSourceProbe,
    };
    // Default only for a native, compatible model with no explicit profile.
    if (
      control.channelSource === 'default' &&
      control.tierSource === 'default' &&
      (config.mode ?? ns.mode) === undefined &&
      config.review === undefined &&
      config.protocolLevel === undefined &&
      config.enablePlan === undefined &&
      useFunctions({ ...cfg, mode: 'a' }, 'standard')
    ) {
      cfg.mode = 'a';
      cfg.tier = getAgentMode('a')!.tier;
    }
    return cfg;
  }

  return { explicit, common, driverConfig, codeSourceProbe };
}

export type SessionInput = Parameters<StreamAgentFactoryDeps['createDriver']>[0];
export type LoopSettings = ReturnType<typeof loopSettings>;
