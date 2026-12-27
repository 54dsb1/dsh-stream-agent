import { switchSummaryLine } from '../../kernel/control-bar.ts';
import { THINKFLOW_ALIGNED_LIMITS, mergeLimits, publicLimitCatalog } from '../../kernel/limits.ts';
import {
  publicChannelCatalog,
  publicLegacyModeCatalog,
  publicModeCatalog,
  publicTierCatalog,
} from '../../kernel/modes.ts';
import { VERSION } from '../../version.ts';
import { SingleStreamDriver } from '../single-stream-driver.ts';
import { takeover } from '../takeover-registry.ts';
import type { ControlSnapshot, ControlStateWithSource } from '../control-state.ts';
import type { LoopHost } from '../session/loop-host.ts';
import type { LoopSettings } from '../session/loop-settings.ts';

type Runtime = ReturnType<SingleStreamDriver['runtimeStatus']>;

function statistics(r: Runtime | undefined) {
  if (r === undefined) return null;
  return {
    requests: r.requests,
    rebases: r.rebases,
    redundantPeeks: r.redundantPeeks,
    summaries: r.summaries,
    contextWater: r.governance.water,
    window: {
      maxInput: r.governance.window.maxInput,
      highWaterTokens: r.governance.window.highWaterTokens,
      source: r.governance.window.source,
    },
    compactionLedger: r.governance.ledger,
    reread: r.governance.reread,
  };
}

export function controlStatus(
  host: LoopHost,
  settings: LoopSettings,
  control: ControlStateWithSource,
  persisted: ControlSnapshot,
  currentDriver: SingleStreamDriver | undefined,
  degradedSidecar: boolean,
): Record<string, unknown> {
  const { config } = host;
  const { common: live, codeSourceProbe } = settings;
  const resolved = mergeLimits(
    THINKFLOW_ALIGNED_LIMITS,
    control.limits,
    live.limitsByTier[control.tier],
    live.limitsByChannel[control.channel],
  );
  const inactive = {
    ...resolved,
    maxSteps: config.maxSteps ?? resolved.maxSteps ?? 0,
    maxInputTokens: config.maxInputTokens ?? resolved.maxInputTokens ?? 1_000_000,
    stallReentries:
      config.stallReentries ?? config.maxReentries ?? resolved.stallReentries ?? resolved.maxReentries ?? 0,
  };
  const runtime = currentDriver?.runtimeStatus();
  const automatic = control.channelSource === 'default' && control.tierSource === 'default';
  const params = currentDriver?.effectiveParams();
  const effective = mergeLimits(currentDriver?.limitsSnapshot() ?? inactive, params);
  return {
    version: VERSION,
    takeover: !degradedSidecar,
    takeoverOwner: takeover().owner,
    degradedSidecar,
    channel: control.channel,
    channelSource: control.channelSource,
    channelLocked: control.channelSource === 'config' || control.channelSource === 'env',
    mode: automatic ? (runtime?.mode ?? null) : (control.mode ?? null),
    modes: publicModeCatalog(),
    tier: automatic ? (runtime?.tier ?? control.tier) : control.tier,
    tierSource: control.tierSource,
    tierLocked: control.tierSource === 'config' || control.tierSource === 'env',
    aliased: control.aliased,
    legacyMode: control.legacyMode,
    lang: control.lang,
    langSource: control.langSource,
    langLocked: control.langSource === 'config' || control.langSource === 'env',
    codeSource: codeSourceProbe(),
    takeoverPriority: config.takeoverPriority ?? 100,
    effective: {
      selfReadFeedback: live.selfReadFeedback,
      enableCode: live.enableCode === undefined ? false : live.enableCode,
      persistFallback: live.persistFallback,
      maxParallelToolCalls: live.maxParallelToolCalls,
      maxReentries: live.maxReentries,
      budgetTokens: live.budgetTokens ?? null,
      toolSurface: live.toolSurface,
      ...(runtime?.effective ?? { ...inactive, surfacePolicy: live.surfacePolicy }),
    },
    // 0.6.0（§0 A1/A2/A3）：行为开关与其来源——控制页与 CLI 同源，来源必须可诊断。
    contextFold: control.contextRaw !== true && control.contextFold !== false,
    contextFoldSource: control.contextFoldSource,
    // 0.6.0 正式版：原样档（0.6.1：行为预设字段已移除——limits 一律用户自定义）。
    contextRaw: control.contextRaw === true,
    contextRawSource: control.contextRawSource,
    switchSummary: switchSummaryLine(control, control.lang, params ?? inactive),
    runtime: runtime ?? null,
    stats: statistics(runtime),
    limits: persisted.limits,
    limitsSource: control.limitsSource,
    limitCatalog: publicLimitCatalog(persisted.limits, { defaults: THINKFLOW_ALIGNED_LIMITS, effective }),
    cache: currentDriver?.cacheStats() ?? null,
    channels: publicChannelCatalog(),
    tiers: publicTierCatalog(),
    legacyModes: publicLegacyModeCatalog(),
    updatedAt: persisted.updatedAt ?? null,
    stateFile: control.file,
  };
}
