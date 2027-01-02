import { getService } from '../cordis-compat.js';
                                                  

              
                
                   
                       
                      
                        
  

// Cordis 4.3 renamed the lifecycle assertion and its error. Tools may
// serialize the error to a single line, losing the original error code.
export function inactiveScopeError(error         )          {
  const code = (error                             )?.code;
  if (code === 'NOT_LIVE' || code === 'INACTIVE_EFFECT') return true;
  const message = typeof error === 'string' ? error : (error                                )?.message;
  return typeof message === 'string' &&
    /^(?:(?:FiberError|Error): )?(?:fiber is not live|cannot create effect on inactive context)\s*$/.test(message);
}

export function agentScopeState(agent         )                                    {
  try {
    const fiber = (agent                                           )?.ctx?.fiber;
    if (!fiber) return 'unknown';
    if (typeof fiber.isLive === 'boolean') return fiber.isLive ? 'active' : 'inactive';
    const check = fiber.assertLive ?? fiber.assertActive;
    if (typeof check !== 'function') return 'unknown';
    try {
      check.call(fiber);
      return 'active';
    } catch (error) {
      return inactiveScopeError(error) ? 'inactive' : 'unknown';
    }
  } catch { return 'unknown'; }
}

// Before 0.8.6 the desktop controller retained the Agent but the old loop
// lost both enter() disposers on unload. Its live lookup wins over resume().
// Limit the compatibility path to the exact DSH 0.4 registration objects.
                      
             
              
                              
 
                    
             
                      
                        
                                 
                
                 
                            
                           
 
                                                                                                         
                                                                                                                                
                         
                     
                                        
                                  
                                          
 
                           
                                          
                                                   
                                                
 

function isRetired(agent          )          {
  return agent?.constructor?.name === 'StreamLoopAgent' &&
    agent.inbox?.constructor?.name === 'AgentInbox' && agent.model?.constructor?.name === 'AgentModel' &&
    (agent.ctx?.fiber?.isDisposed ?? (agent.ctx?.fiber?.uid === null)) &&
    agentScopeState(agent) === 'inactive';
}

async function release(
  agents               , sessions                 , agent          , active               ,
)                {
  // The marketplace may still hold runMaintenance(). Never make mounting
  // the new loop wait for the operation that is itself mounting the loop.
  await agent.whenIdle();
  if (!active() || !isRetired(agent)) return;
  const { id, session } = agent;
  if (agent.status !== 'idle' || agent.inbox.hasPending || session?.id !== id) return;
  const a = agents.store?.get(id);
  if (!a || a.agent !== agent || !a.announced || a.announcing || a.detachRequested) return;
  if (agents.get(id) !== agent || sessions.get(id) !== session) return;
  const s = sessions.liveEntryFor?.(session);
  if (!s || s.session !== session || s.announcement !== 'complete' || s.appending || s.detachRequested) return;
  if (!session.data?.handle || typeof agents.detachEntered !== 'function' ||
      typeof s.detach !== 'function' || typeof sessions.flush !== 'function') {
    throw new Error('DSH 无法安全重新打开旧会话，请重启一次 DSH。');
  }
  // Only the live store can flush here. SessionData.flush() would append
  // already persisted events again. Do not retire memory-only sessions.
  const seq = session.seq;
  if (!await sessions.flush(session)) throw new Error('旧会话缺少持久化监听器');
  // Maintenance started during the flush also reports an idle status.
  if (!active()) return;
  await agent.whenIdle();
  if (!active() || !isRetired(agent) || agent.status !== 'idle' || agent.inbox.hasPending ||
      session.seq !== seq || s.appending || s.detachRequested || a.detachRequested ||
      agents.store?.get(id) !== a || sessions.get(id) !== session || sessions.liveEntryFor?.(session) !== s) return;
  await agent.dispose();
  // Do not delete from host maps. Use the paired, identity-checked DSH
  // disposal paths so observers receive both lifecycle notifications.
  if (agents.store?.get(id) === a && sessions.get(id) === session && sessions.liveEntryFor?.(session) === s) {
    try { agents.detachEntered(a); }
    finally { s.detach(); }
  }
}

export function retireLegacySessions(ctx         , active               , warn             )       {
  const failed = (error         ) => warn('旧版会话无法自动恢复，请重启一次 DSH 后重新打开。', error);
  try {
    const agents = getService               (ctx, 'agents');
    const sessions = getService                 (ctx, 'sessions');
    if (!agents?.list || !sessions?.get) return;
    for (const agent of agents.list()) {
      if (isRetired(agent)) void release(agents, sessions, agent, active).catch(failed);
    }
  } catch (error) { failed(error); }
}
