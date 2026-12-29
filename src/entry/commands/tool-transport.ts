// The text, batch and native paths share a host call contract. Match replies
// by wire ID, never zip arrays. Only repair advertisements without a reply.
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { ToolBatchResultLike, ToolCallAdvertisement } from '../stream-contracts.ts';
import { safeToolLog } from '../tool-results.ts';
import { agentScopeState } from '../session/legacy-sessions.ts';

interface Transport {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
}

export type ToolReply = ToolBatchResultLike['results'][number];

// The host can report INACTIVE_EFFECT from either the agent or an internal
// service. Record just the lifetime state, never paths, arguments or output.
function inactiveContext(result: ToolReply['result']): boolean {
  if (!result.isError) return false;
  const body = result.content;
  const text = Array.isArray(body) && body.length === 1 ? body[0]?.text : body;
  return typeof text === 'string' && /^(?:Error: )?cannot create effect on inactive context\s*$/.test(text);
}

function reportInactive({ env, journal }: Transport, turn: number, step: number): void {
  const agentScope = agentScopeState(env.agentRef);
  if (env.observeInactiveScope(step, agentScope === 'inactive')) {
    journal.write('plugin:tf-agent/fault', { fault: 'host-inactive-context', turn, step, agentScope });
  }
}

export function repairCall({ env, journal }: Transport, turn: number, step: number, id: string): void {
  try {
    env.ports.events?.repairToolCall?.(turn, step, id);
  } catch (error) {
    journal.warn('tool-call 生命周期闭合事件写入失败（fail-open）', error);
  }
}

function advertise({ env, journal }: Transport, turn: number, step: number, calls: readonly ToolCallAdvertisement[]) {
  const live = env.live.segment();
  let settlement: { eventType: string; seq?: number } | undefined;
  try {
    settlement = env.ports.events?.advertiseToolCalls?.(turn, step, calls, live);
  } catch (error) {
    journal.warn('tool-call 广告写入失败（fail-open：工具照常派发，但该条会话日志可能不可读）', error);
  }
  if (settlement?.seq !== undefined) env.live.commitSegment(live);
  env.live.endAttempt(settlement);
}

type Options = { kind: 'single' } | { kind: 'batch' } | { kind: 'native'; signal: AbortSignal };

export async function executeHostCalls(
  transport: Transport,
  turn: number,
  step: number,
  calls: readonly ToolCallAdvertisement[],
  options: Options,
): Promise<Map<string, ToolReply>> {
  const { env, settings } = transport;
  const replies = new Map<string, ToolReply>();
  if (calls.length === 0) return replies;
  const signal = options.kind === 'native' ? options.signal : env.commandSignal();
  const ids = new Set(calls.map(c => c.id));
  const parallel = options.kind === 'batch' ? settings.values.maxParallelToolCalls : 1;
  // Native provider calls already appeared in an assistant event.
  if (options.kind !== 'native') advertise(transport, turn, step, calls);
  let closeBatch: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    closeBatch = env.diagnostics.openBatch();
    const output = await env.executeTools({
      calls: calls.map(({ id, name, arguments: args }) => ({ type: 'tool-call', id, name, arguments: args })),
      signal,
      ...(options.kind === 'native' ? {} : { maxParallelToolCalls: parallel }),
      ...(env.agentRef === undefined ? {} : { agent: env.agentRef }),
      ...(settings.values.strictAdmission && settings.currentSurface?.toolSet !== undefined
        ? { toolSet: settings.currentSurface.toolSet }
        : {}),
      log: safeToolLog(env.ports, turn, step),
    });
    const results = output?.results ?? [];
    // Pre-batch adapters sometimes omit the ID on a singleton response.
    // Infer it only for an unambiguous single text call, never for a foreign
    // ID, an assortment of results, or the native/batch wire protocols.
    const only = results.length === 1 ? results[0] : undefined;
    if (options.kind === 'single' && calls.length === 1 && only?.result && only.callId === undefined) {
      const callId = calls[0]!.id;
      replies.set(callId, { ...only, callId });
    } else {
      for (const reply of results) {
        if (!reply?.result || !ids.has(reply.callId) || replies.has(reply.callId)) continue;
        replies.set(reply.callId, reply);
      }
    }
    // Apply the same ID and first-reply rules to the retry decision as to
    // the observations delivered to the model.
    for (const { result } of replies.values()) {
      if (!result.isError) env.observeLiveTool(step);
      else if (inactiveContext(result)) reportInactive(transport, turn, step);
    }
    return replies;
  } catch (error) {
    if ((error as { code?: string })?.code === 'INACTIVE_EFFECT' ||
        (error instanceof Error && error.message === 'cannot create effect on inactive context')) {
      reportInactive(transport, turn, step);
    }
    throw error;
  } finally {
    closeBatch?.();
    // The single path owns retries and closes each attempt under its own ID.
    if (options.kind !== 'single') {
      for (const id of ids) if (!replies.has(id)) repairCall(transport, turn, step, id);
    }
  }
}
