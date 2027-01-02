import { createStreamAgentFactory } from './agent-factory.ts';
import { asPluginEffect } from './cordis-compat.ts';
import { detailString } from './host-capabilities.ts';
import type { LoopEntryConfig } from './loop-config.ts';
import { clearTakeover, markDegrade, markTakeover } from './takeover-registry.ts';
import { bindLoopHost, registerHostProjections, type LoopContext } from './session/loop-host.ts';
import { loopSettings } from './session/loop-settings.ts';
import { SessionDrivers } from './session/session-driver.ts';
import { retireLegacySessions } from './session/legacy-sessions.ts';
import { fallbackStorage } from './session/session-journal.ts';
import { runtimeControl } from './control/runtime-control.ts';

// Public compatibility surface. Internal entry modules import their owners
// directly, so importing a type or helper never instantiates another loop.
export { type FinishReasonLike, finishCode, isContextOverflowFinish, finishMessage } from './stream-recovery.ts';
export {
  type StreamChunkLike,
  type StreamWireContentBlock,
  type StreamRequestOptions,
  type ToolBatchInputLike,
  type ToolBatchResultLike,
  type StreamDriverConfig,
  type DriverPorts,
  type ToolCallAdvertisement,
  type TurnEventWriter,
  type GatePort,
  type TurnEndReason,
  type RequestRecord,
  type DriverRecord,
  type TfAgentRecordType,
  type LedgerSink,
  type BudgetLevel,
} from './stream-contracts.ts';
export { HOST_SHELL_TOOL, type ToolMapping, DEFAULT_TOOL_MAPPING, repairPythonArg } from './tool-mapping.ts';
export {
  DEFAULT_SEGMENT_MAX_CHARS,
  DEFAULT_STALL_GUARD,
  STEP_PROSE_COMMIT_LIMIT,
  MAX_TRUNCATION_RETRIES,
  DSML_RUNAWAY_ABORT_CHARS,
  DSML_RUNAWAY_NUDGE,
  MAX_PREFIX_AUTO_CONTINUES,
  DEFAULT_PEEK_ANCHOR_EVERY,
  DURABLE_TAIL_PREFIXES,
  parsePlanItems,
  planActiveDuplicates,
  type DriverSnapshot,
  dispatchTargetOf,
  SingleStreamDriver,
} from './single-stream-driver.ts';
export {
  isPluginDigestProse,
  isActionIntentProse,
  visibleAssistantProse,
  normalizeProse,
  malformedCloserNudge,
} from './turn-feedback.ts';
export {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT_NO_FINAL,
  SHELL_DIALECT_PWSH_NOTE,
  SHELL_DIALECT_POSIX_NOTE,
  SHELL_DIALECT_CMD_NOTE,
  DEFAULT_PROTOCOL_TEXT,
  DEFAULT_INVARIANTS,
  DEFAULT_INVARIANTS_NO_FINAL,
  DEFAULT_CODE_PROTOCOL_SECTION,
  DEFAULT_CALL_PROTOCOL_SECTION,
  DEFAULT_MAX_READ_CHARS,
  DEFAULT_CODE_CHANNEL_SYSTEM_PROMPT,
  DEFAULT_CODE_BRIDGE_PROTOCOL_SECTION,
  DEFAULT_CODE_VALUE_INJECT_LIMIT,
  DEFAULT_NATIVE_RESULT_LIMIT,
  DEFAULT_CODE_LOOP_PROTOCOL_SECTION,
} from './stream-prompts.ts';
export {
  joinCodeOutput,
  codeLogsBody,
  writeDiskSummary,
  writeDiskBrief,
  type TaskBudgetDirective,
  DEFAULT_READ_FEEDBACK_LIMIT,
  DEFAULT_READ_FEEDBACK_BUDGET_PER_REQUEST,
  observationKey,
  decodeUtf16TextFile,
  normalizeSandboxMode,
} from './tool-results.ts';
export { estimatePromptTokens, toWireMessages, normalizeStreamShim } from './request-messages.ts';
export {
  type ModelSourceInfo,
  lastRecordedTurn,
  createSessionEventWriter,
  extractUserMessageContent,
  debugTrace,
} from './session-events.ts';
export { type StreamLoopAgentDeps, StreamLoopAgent } from './stream-agent.ts';
export {
  type SessionsServiceLike,
  type SessionDataLike,
  type SessionDataServiceLike,
  type AgentsRegistryLike,
  type AgentOptionsLike,
  type SessionPersistenceLike,
  type StreamAgentFactoryDeps,
  type CreateAgentOptionsLike,
  type ResumeAgentOptionsLike,
  type CreateAgentFromDataOptionsLike,
  type AgentStartRequestLike,
  type AgentHandleLike,
  type DshScopeLike,
  createStreamAgentFactory,
  attachSessionLedger,
} from './agent-factory.ts';
export {
  type LoopEntryConfig,
  asSurfaceProfile,
  asSurfacePolicy,
  sanitizeProtocolSections,
  resolveProtocolLevel,
} from './loop-config.ts';
export {
  detectCodeChannelSource,
  type ConcurrencyHooks,
  installReadOnlyConcurrency,
  authorizeSessionDataScope,
  type WorkingDirectoryLike,
  resolveSessionDirectory,
} from './host-capabilities.ts';

export const name = 'stream-agent';
export const inject = ['llm', 'tools', 'agents', 'sessions', 'systemPrompt', 'sessionProjections'];

export default function apply(ctx: LoopContext, config: LoopEntryConfig = {}) {
  const setupStart = performance.now();
  const host = bindLoopHost(ctx, config);
  const settings = loopSettings(host);
  const drivers = new SessionDrivers();
  const runtime = runtimeControl(host, settings, drivers);
  const control = runtime.current();
  const factory = createStreamAgentFactory({
    ctx,
    resolveScopeCtx: host.resolveScopeCtx,
    pluginSetupMs: performance.now() - setupStart,
    ...fallbackStorage(host),
    createDriver: input => drivers.create(host, settings, runtime.current(), input),
    onWarning: host.warning,
  });

  const profile = resolveProfileName(ctx);
  let detachFactory: (() => void) | undefined;
  let degraded = false;
  try {
    detachFactory = host.setFactory(factory);
  } catch (error) {
    if (config.takeoverOnConflict === 'refuse') throw doubleLoopError(error, profile);
    const owner = resolveFactoryOwner(error, profile);
    degraded = true;
    runtime.setSidecar(true);
    markDegrade(owner);
    host.warning(
      `loop 接管失败（takeoverOnConflict=degrade）：转 sidecar 模式，仅保留控制栏和诊断。占位者=${owner}`,
      error,
    );
  }
  if (!degraded) markTakeover(`${control.channel}/${control.tier}`, name);

  let disposed = false;
  const dispose = () => {
    if (disposed) return factory.dispose();
    disposed = true;
    try {
      detachFactory?.();
    } catch (error) {
      host.warning('factory 卸载失败', error);
    } finally {
      clearTakeover();
    }
    return factory.dispose();
  };

  try {
    ctx.provide?.('streamAgentRuntime', runtime.service);
  } catch (error) {
    host.warning('streamAgentRuntime 服务注册失败，控制页将使用本地状态文件', error);
  }
  if (config.announceTakeover === true) {
    const status = degraded
      ? 'TAKEOVER-DEGRADED: sidecar mode'
      : `TAKEOVER-ACTIVE: agent factory registered channel=${control.channel} source=${settings.codeSourceProbe() ?? '-'} tier=${control.tier}`;
    console.error(`[stream-loop] ${status}`);
  }
  registerHostProjections(host, () => !disposed, !degraded);
  try {
    ctx.effect?.(() => dispose, 'streamAgent.setFactory()');
  } catch (error) {
    dispose();
    throw error;
  }
  if (!degraded) retireLegacySessions(ctx, () => !disposed, host.warning);
  return asPluginEffect({ factory, dispose });
}

function resolveProfileName(ctx: unknown): string {
  const dir = (ctx as { get?: (name: string) => unknown }).get?.('profileContext') as { dir?: unknown } | undefined;
  const raw =
    typeof (dir as { dir?: unknown } | undefined)?.dir === 'string' ? (dir as { dir: string }).dir : undefined;
  if (raw !== undefined && raw !== '') {
    const parts = raw
      .replace(/\\/g, '/')
      .split('/')
      .filter(p => p !== '');
    const last = parts[parts.length - 1];
    if (last !== undefined && last !== '') return last;
  }
  const env = typeof process !== 'undefined' ? process.env['DSH_PROFILE'] : undefined;
  return env !== undefined && env !== '' ? env : 'unknown';
}

function doubleLoopError(original: unknown, profile: string): Error {
  const detail = original instanceof Error ? original.message : String(original);
  const error = new Error(
    `[E_DOUBLE_LOOP] 双 loop 冲突，接管失败：profile=${profile} 已注册了另一个 agent factory` +
      `（来源通常为内建 @deepseek-ai/dsh-agent-loop 或另一个 stream 实例）；entry=stream-agent。` +
      ` 原始错误：${detail}` +
      ` 处置建议：不要把本插件装进已有内建 loop 的 profile（web/desktop 等）；` +
      `在专用 profile（如 profiles/stream 模板）中安装，或确认该 profile 的 bundle/patch 已停用` +
      ` @deepseek-ai/dsh-agent-loop（"- id: agent-loop" + "disabled: true"）。`,
  );
  error.name = 'E_DOUBLE_LOOP';
  return error;
}

function resolveFactoryOwner(error: unknown, profile: string): string {
  const text = detailString(error);
  for (const candidate of ['dsh-agent-loop', 'agent-loop', 'dsh-stream-agent', 'stream-agent'] as const) {
    if (text.toLowerCase().includes(candidate)) return candidate;
  }
  return profile !== '' && profile !== 'unknown' ? `profile:${profile}` : 'unknown';
}
