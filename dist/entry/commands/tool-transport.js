// The text, batch and native paths share a host call contract. Match replies
// by wire ID, never zip arrays. Only repair advertisements without a reply.
                                                          
                                                          
                                                            
                                                                                         
import { safeToolLog } from '../tool-results.js';
import { agentScopeState, inactiveScopeError } from '../session/legacy-sessions.js';
import { CONFLICT, fileOperation } from '../continuity/task-continuity.js';

                     
                              
                                  
                                    
 

                                                               

// The host can report INACTIVE_EFFECT from either the agent or an internal
// service. Record just the lifetime state, never paths, arguments or output.
function inactiveContext(result                     )          {
  if (!result.isError) return false;
  const body = result.content;
  const text = Array.isArray(body) && body.length === 1 ? body[0]?.text : body;
  return inactiveScopeError(text);
}

function reportInactive({ env, journal }           , turn        , step        )       {
  const agentScope = agentScopeState(env.agentRef);
  if (env.observeInactiveScope(step, agentScope === 'inactive')) {
    journal.write('plugin:tf-agent/fault', { fault: 'host-inactive-context', turn, step, agentScope });
  }
}

export function repairCall({ env, journal }           , turn        , step        , id        )       {
  try {
    env.ports.events?.repairToolCall?.(turn, step, id);
  } catch (error) {
    journal.warn('tool-call 生命周期闭合事件写入失败（fail-open）', error);
  }
}

function advertise({ env, journal }           , turn        , step        , calls                                  ) {
  const live = env.live.segment();
  let settlement                                                 ;
  try {
    settlement = env.ports.events?.advertiseToolCalls?.(turn, step, calls, live);
  } catch (error) {
    journal.warn('tool-call 广告写入失败（fail-open：工具照常派发，但该条会话日志可能不可读）', error);
  }
  if (settlement?.seq !== undefined) env.live.commitSegment(live);
  env.live.endAttempt(settlement);
}

                                                                                                                       

export async function executeHostCalls(
  transport           ,
  turn        ,
  step        ,
  calls                                  ,
  options         ,
)                                  {
  const { env, settings } = transport;
  const replies = new Map                   ();
  if (calls.length === 0) return replies;
  const signal = options.kind === 'native' ? options.signal : env.commandSignal();
  const ids = new Set(calls.map(c => c.id));
  const parallel = options.kind === 'batch' ? settings.values.maxParallelToolCalls : 1;
  // Native provider calls already appeared in an assistant event.
  if (options.kind !== 'native') advertise(transport, turn, step, calls);
  let closeBatch                          ;
  try {
    signal.throwIfAborted();
    const files = options.kind === 'single' && options.fileChecked ? undefined : env.ports.continuity?.files;
    // Cover tf-call and raw provider calls too. Reject the entire request
    // before dispatch, so a failed precondition cannot partially run a batch.
    const operations = files ? calls.map(fileOperation) : [];
    if (files && operations.some(op => op && !op.read && files.conflict(op.path))) throw new Error(CONFLICT);
    const reads = operations.map(op => op?.read ? files?.sample(op.path) : undefined);
    closeBatch = env.diagnostics.openBatch();
    const output = await env.executeTools({
      calls: calls.map(({ id, name, arguments: args }) => ({ type: 'tool-call', id, name, arguments: args })),
      signal,
      ...(settings.program ? { toolStep: settings.program.step } : {}),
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
      const callId = calls[0] .id;
      replies.set(callId, { ...only, callId });
    } else {
      for (const reply of results) {
        if (!reply?.result || !ids.has(reply.callId) || replies.has(reply.callId)) continue;
        replies.set(reply.callId, reply);
      }
    }
    if (files) {
      for (const [i, op] of operations.entries()) {
        const reply = replies.get(calls[i] .id);
        if (!op || !reply || reply.result.isError) continue;
        if (files.changedDuringRead(reads[i])) {
          replies.set(reply.callId, { ...reply, result: { isError: true, content: [
            { type: 'text', text: 'revision_conflict: 读取期间文件发生变化，请重新读取。' },
          ] } });
        } else files.observe(op.path);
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
    if (inactiveScopeError(error)) {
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
