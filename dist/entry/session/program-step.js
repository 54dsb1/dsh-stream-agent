                                                               
import { asProgram, projectProgram } from './program-shortcuts.js';
                                                                         
import { getService } from '../cordis-compat.js';
                                                     
                                                                                        
import { acquireHostModule } from './host-modules.js';
                                               

                                    
                                                                                                             
                                                                                                              

// Some desktop loaders resolve packages but not exported subpaths. This is
// the public ToolStep contract: pin exact definition identities per request.
function snapshot(agent         , declarations                       )          {
  const entries = new Set(declarations);
  return { agent, declarations: [...entries], declares: entry => entries.has(entry) };
}

                       
                                               
                                                                                    
                                                                                
    
 

// Workspace instructions and time-context are contributed by scoped DSH
// listeners. The plugin has already admitted the inbox before step/start.
// Append only new host messages, respecting a veto before sending any request.
async function enterProgramStep(host          , agent         , position                 ,
  signal             , modelSelection         )                          {
  const api = await acquireHostModule(host.ctx, '@deepseek-ai/dsh-agent')                           ;
  if (!api?.agentEvents) return [];
  const original = new Set(position.messages);
  const input = { ...position, messages: [...position.messages], signal, modelSelection };
  const decision = await api.agentEvents(host.ctx, agent).waterfall('agent/pre-step', input,
    async () => ({ kind: 'enter', messages: input.messages }));
  signal.throwIfAborted();
  if (decision.kind !== 'enter') throw new Error('DSH 拒绝进入当前步骤');
  if (position.messages.some(message => !decision.messages.includes(message))) {
    throw new Error('DSH 修改了已接收的消息，已停止发送');
  }
  const additions = decision.messages.filter(message => !original.has(message));
  const { session } = agent                                                                                   ;
  for (const message of additions) session.append('user/message', message, { surfaceOp: 'append' });
  return additions;
}

                       
                                                                     
                                                                          
  

// DSH compares rules against the visible session surface and emits only
// deltas on resume. Rebuild that part of the model history once per driver.
// Never re-append stored events, old user tasks, time samples or hidden nodes.
export function retainedInstructions(session                , admitted                         )                 {
  const nodes = session.surface?.nodes;
  if (!nodes || !session.eventAt) return [];
  const skip = new Set(admitted.map(m => m.id));
                                                  
  const rows = new Map                        ();
  const latest = new Map                                                   ();
  for (const seq of nodes) {
    const row = session.eventAt(seq);
    if (row?.type !== 'user/message') continue;
    const message = row.data;
    const source = message.source                                                     ;
    if (source?.kind !== 'agent-instructions' || !Array.isArray(source.changes)) continue;
    const changes = source.changes.filter(c => typeof c?.scope === 'string' &&
      (c.action === 'set' || c.action === 'replace' || c.action === 'remove'));
    for (const change of changes) latest.set(change.scope, { message, action: change.action });
    rows.set(message, changes);
  }
  const retained = new Set              ();
  for (const { message, action } of latest.values()) if (action !== 'remove') retained.add(message);
  // One host message can contain several files. If one of them still
  // applies, include later corrections for its siblings in original order.
  for (const message of retained) {
    for (const change of rows.get(message) ) retained.add(latest.get(change.scope) .message);
  }
  return [...rows.keys()].filter(m => retained.has(m) && !skip.has(m.id));
}

export function desktopProgramStep(host          )                                          {
  const { ctx, tools } = host;
  let restoredGeneration                    ;
  return async (agent, signal, modelSelection, position) => {
    if (!agent || !tools.getAll) return;
    const entries = tools.getAll(agent);
    if (!entries.some(t => t.name === 'run_code')) return;
    const prompt = getService                                                 (ctx, 'systemPrompt');
    if (!prompt?.assemble) {
      if (entries.length === 1) throw new Error('DSH 智能体缺少 systemPrompt 服务');
      return;
    }
    const [pipeline, system] = await Promise.all([
      acquireHostModule(ctx, '@deepseek-ai/dsh-tools/pipeline'),
      acquireHostModule(ctx, '@deepseek-ai/dsh-system-prompt'),
    ])                                                                                     
                                                                                                              ;
    signal.throwIfAborted();
    const step = pipeline?.ToolStep?.capture(tools, agent) ?? snapshot(agent, entries);
    const assembly = await prompt.assemble({ agent, scope: agent, session: (agent                         ).session,
      signal, modelSelection, toolStep: step });
    signal.throwIfAborted();
    const program = assembly.tools?.find(t => t.name === 'run_code');
    const sdk = assembly.sections?.find(s => s.name === 'tools:sdk' && !s.retire && s.text.trim());
    // An ordinary callable named run_code alone does not establish a PTC root.
    if (!sdk && entries.some(t => t.name === 'read' || t.name === 'write')) return;
    if (!program || !sdk) throw new Error('DSH 智能体预设没有提供 run_code 声明及工具说明');
    // Keep host instructions and permissions. Retire only the native PTC
    // interface and SDK when the model cannot call them.
    const shellOnly = host.config?.streamBashOnly === true;
    const visible = shellOnly ? { ...assembly, sections: assembly.sections.filter(
      s => s.name !== 'tools:sdk' && s.name !== 'tools:ptc-only') } : assembly;
    if (shellOnly && !system?.renderPrompt) throw new Error('StreamBash-only requires the DSH prompt renderer');
    const text = system?.renderPrompt?.(visible) ?? sdk.text;
    const context = system?.renderContextSnapshot?.(assembly) ?? '';
    const additions = await enterProgramStep(host, agent, position, signal, modelSelection);
    const session = (agent                                ).session;
    const generation = session?.surface?.contentGeneration ?? 0;
    if (session && generation !== restoredGeneration) {
      additions.unshift(...retainedInstructions(session, [...position.messages, ...additions]));
      restoredGeneration = generation;
    }
    const view              = { step, tools: [program], sdk: sdk.text, prompt: text, context, additions };
    if (!shellOnly && host.config?.programShortcuts === true) {
      const restriction = assembly.sections.find(s => s.name === 'tools:ptc-only' && !s.retire);
      const projected = projectProgram(view, restriction?.text ?? '', host.config?.streamProbes === 'native');
      if (projected) view.projection = { prompt: projected.prompt, tools: projected.tools };
    }
    return view;
  };
}

// Classify rejected batches only. Never put names, arguments or ids in
// diagnostic events. Successful calls do not pay for a second JSON parse.
export function programRejection(calls                 , projected                       = []) {
  const seen = new Set        ();
  for (const call of calls) {
    if (!/^[\w.:-]{1,128}$/.test(call.id) || seen.has(call.id)) return 'invalid-id';
    seen.add(call.id);
    const schema = projected.find(tool => tool.name === call.name)?.parameters;
    if (!schema && call.name !== 'run_code') return 'unknown-tool';
    let input         ;
    try { input = JSON.parse(call.arguments); } catch { return 'invalid-json'; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return 'invalid-shape';
    if (Array.isArray(schema?.required) && schema.required.some(key => !Object.hasOwn(input          ,key))) return 'missing-field';
    const properties = schema?.properties;
    if (properties && Object.keys(input).some(key => !Object.hasOwn(properties,key))) return 'extra-field';
  }
  return 'invalid-arguments';
}

// Preserve the native assistant/tool pairing and raw program bytes. Execution
// still goes through tools.execute with the captured step and original Agent.
export function programCalls(calls                 , projected                       = [],
  shell                   )                        {
  const ids = new Set        ();
  const result                 = [];
  for (const call of calls) {
    if (!call.name || !/^[\w.:-]{1,128}$/.test(call.id) || ids.has(call.id)) return null;
    let body                    ;
    if (call.name === 'run_code') {
      body = call.arguments;
      let input         ;
      try { input = JSON.parse(body); } catch { return null; }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    } else {
      // A projection always serializes a validated object. Only raw programs
      // above need another JSON shape check.
      body = shell?.reuse(call, projected) ?? asProgram(call, projected);
      if (body === undefined) return null;
    }
    ids.add(call.id);
    result.push({ ...call, name: call.name, cmd: {
      id: call.id, seq: result.length + 1, name: 'tf-call', attrs: { name: 'run_code' },
      body, depends_on: result.length ? [result.at(-1) .id] : [],
    } });
  }
  return result;
}
