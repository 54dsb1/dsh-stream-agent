import { ProgressAdvice } from '../../kernel/progress.js';
                                                                       
                                                                        
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                          
                                                            
                                                                                                        
                                                     
                                                                 
                                                                
import { extractUserMessageContent } from '../session-events.js';
import { agentScopeState } from '../session/legacy-sessions.js';
                                                            
import { StreamRecovery } from '../stream-recovery.js';
                                                       
                                                             
                                                       
                                                                          

// A request only reaches continuation.commit after model output, command settlement and the stop decision.
                        
                              
                                  
                                    
                             
                            
                            
                                    
                                  
                                       
                                       
                                 
                                       
                                    
                               
                                     
                                  
                                          
 

function isHostContext(message         )          {
  const kind = (message                                              )?.source?.kind;
  return kind === 'agent-instructions' || kind === 'time-context' || kind === 'runtime-context';
}

export class StepRunner {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  async turnLoop(turn        )                         {
    const { env, journal, settings, compactor, upstream, requests, decision, continuation } = this.#deps;
    settings.functionHistory.clear();
    this.#deps.memory.nativePages.clear();
    if (settings.functionFallback) {
      settings.functionFallback = false;
      settings.syncFunctionProtocol(false);
    }
    let step = 0;
    const recovery = new StreamRecovery();
    const progress = new ProgressAdvice(settings.values.mode === 'a', env.diagnostics.experiments);
    let reason               ;

    for (;;) {
      if (!settings.values.governance.enabled) await compactor.maybeCompactForInputBudget(turn, step);
      if (env.aborted) {
        reason = { kind: 'aborted' };
        break;
      }
      settings.applyPendingSelection();
      this.#applySteers(turn);
      step++;
      let draft           ;
      try {
        try {
          env.ports.events?.stepStart(turn, step);
        } catch (error) {
          journal.warn('step/start 事件写入失败', error);
        }

        if (agentScopeState(env.agentRef) === 'inactive') {
          reason = decision.stopForInactiveHost(turn, step);
          break;
        }
        const preparing = performance.now();
        const plan = await requests.prepare(turn, step);
        env.diagnostics.prepare(performance.now() - preparing);
        if (plan.kind === 'retry') continue;
        if (plan.kind === 'stop') {
          reason = plan.reason;
          break;
        }
        const response = await upstream.consumeStream(turn, step, plan.messages);
        requests.account(turn, response, plan.record);
        const settling = performance.now();
        await this.#settleCommands(turn, step);
        if (response.nativeWindow) {
          const { read, streamEnd } = response.nativeWindow;
          const { dispatch, frame } = this.#deps;
          // Late results may arrive after a malformed or interrupted batch.
          // Drop them only after settlement and before building any feedback.
          if (!frame.functionStep) for (const id of read.ids) {
            const record = dispatch.commands.get(id);
            if (record) dispatch.pendingFeedback.delete(record);
          }
          const data = read.summary(streamEnd, dispatch.commands);
          if (data) journal.write('plugin:tf-agent/note', { note: 'native-read', turn, step, ...data });
        }
        env.ports.continuity?.settle(step, this.#deps.frame.stepCommandIds, this.#deps.dispatch.commands,
          this.#deps.memory.plan?.items);
        env.diagnostics.settle(performance.now() - settling);
        draft = continuation.preview(turn, step, response, progress);
        const end = await decision.decide(turn, step, response, draft, recovery);
        if (end) {
          reason = end;
          break;
        }
      } finally {
        try {
          env.ports.events?.stepEnd(turn, step);
        } catch (error) {
          journal.warn('step/end 事件写入失败', error);
        }
      }
      continuation.commit(turn, step, draft);
      env.ports.continuity?.checkpoint();
    }
    return this.#finish(turn, step, reason);
  }

  #applySteers(turn        )       {
    const { env, settings, memory, round } = this.#deps;
    if (env.pendingSteers.length || env.inbox?.stepCount) {
      const steers = env.pendingSteers.splice(0);
      if (env.inbox) steers.push(...env.inbox.claimSteers(turn));
      const userSteers = steers.filter(s => !isHostContext(s.message));
      if (userSteers.length) {
        round.askPending = null;
        env.ports.continuity?.steer(userSteers.map(s => s.text).join('\n'));
      }
      for (const s of steers) {
        // A tool touch can enqueue scoped workspace instructions between
        // steps. Keep their source distinct from an explicit user redirect.
        if (isHostContext(s.message)) {
          settings.renderer.appendHistory({ role: 'user', content: s.text });
          continue;
        }
        const content = `[tf-stream:steer]\n${s.text}\n（用户在回合进行中插入的指令；与本回合后续工作冲突时，以本指令为准）`;
        memory.activeSteerBlocks.add(content);
        const steerMedia = extractUserMessageContent((s.message                                     )?.content).media;
        settings.renderer.appendHistory({
          role: 'user',
          content,
          ...(steerMedia.length > 0 ? { media: steerMedia } : {}),
        });
      }
    }
  }

  async #settleCommands(turn        , step        )                {
    const { env, dispatch, dispatcher, peeks } = this.#deps;
    for (;;) {
      await dispatcher.drain(step);
      if (env.aborted) return;
      if (dispatch.deferredPeeks.length) peeks.resolveDeferredPeeks();
      else if (!dispatcher.resolveBlocked()) return;
      dispatcher.dispatchReady(turn, step, 'drain');
    }
  }

  #finish(turn        , step        , reason               )                {
    const { env, journal, memory, counters, progressMeter, prefetcher } = this.#deps;
    env.diagnostics.end();
    prefetcher.dropPrefetchAtTurnEnd();
    journal.record({ seq: nextDriverSeq(), kind: 'turn-end', reason });
    // v0.4.2：回合台账带缓存口径（hit 比 = cacheRead / 计费输入；适配器未上报时省略——
    // 不把缺数据写成 0%）。缓存命中是 O6 前缀单调性的直接收益，必须可观测可对账。
    const cacheHitRatio = counters.billedInput > 0 ? (counters.cacheHitRatio ?? 0) : undefined;
    journal.write('plugin:tf-agent/step', {
      turn,
      steps: step,
      requests: counters.requestCount,
      taskRequests: memory.taskRequestCount,
      taskUsage: {
        inputTokens: counters.usage.inputTokens - memory.usageBase.inputTokens,
        outputTokens: counters.usage.outputTokens - memory.usageBase.outputTokens,
        cacheReadTokens: counters.usage.cacheReadTokens - memory.usageBase.cacheReadTokens,
        cacheWriteTokens: counters.usage.cacheWriteTokens - memory.usageBase.cacheWriteTokens,
      },
      usage: { ...counters.usage },
      ...(cacheHitRatio === undefined ? {} : { cacheHitRatio }),
      reason: reason.kind,
      progress: progressMeter.turnProgress(),
      diagnostics: env.diagnostics.snapshot(),
    });
    return reason;
  }
}
