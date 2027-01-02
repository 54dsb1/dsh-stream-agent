// Host agent lifecycle and user message delivery.
                                                                                   
import { debugTrace, extractUserMessageContent } from './session-events.js';
                                                                    
import { AgentModel } from './session/agent-model.js';
import { AgentInbox,                                     } from './session/agent-inbox.js';

// Only a host replacement/projection changes this generation. A normal
// append must not invalidate in-flight tool results or rehydrate old prompts.
function projectionVersion(session         )                     {
  const host = session                                                                                      ;
  return typeof host?.deriveMessages === 'function' ? host.surface?.contentGeneration : undefined;
}

               
                                         
                                                                                                 

                                      
                             
                            
                                                                                                                
             
                                                                                 
                             
                                                               
                                                         
                                                                      
                                                                                 
                                                           
                                                                       
                                                                 
                
                                                         
                                                                           
                                                                           
                                                                     
                             
                                                                 
                                                         
                                                                            
                                                                         
                                                                         
                                                                    
                     
                                                                   
                                                                      
                                                                     
                                          
                                 
                                                                                 
                                                          
 

/**
 * StreamLoopAgent：headless 消费的最小运行面（dsh-headless/lib/index.js:336-376 实测）：
 *   .id / .session / .status / .model / .whenIdle() / .followup(message) /
 *   .cancel(cause, options?) / .ctx（工具管线用）。
 * 不是 Cordis Service（本地插件无 cordis 副本可用，见文件头）；生命周期由工厂的 dispose 承担。
 */
export class StreamLoopAgent {
           id        ;
           session         ;
           ctx         ;
           #driver                    ;
           #storedHandle                              ;
           #warning                                             ;
           options                  ;
           inbox            ;
  #activity                      ;
           model            ;
  #stopRequested = false;
  #disposing                ;
  #disposeScope                                   ;
  #disposed = false;
  /** v0.4.1-beta.2：agent/status 发射出口（宿主事件总线；缺省 = 不发）。 */
  #emitStatus                                                                                  = undefined;

  constructor(deps                     ) {
    this.id = deps.id;
    this.session = deps.session;
    this.#driver = deps.driver;
    this.#storedHandle = deps.storedHandle;
    this.#warning = deps.onWarning ?? (() => {});
    this.#emitStatus = deps.emitStatus;
    this.options = deps.options ?? deps.modelSelection ?? {};
    const seed = deps.seed ?? [];
    this.model = new AgentModel(
      this.options, seed,
      selection => this.#driver.applySelection({ ...selection, reasoningEffort: selection.reasoningEffort }),
      selection => this.#appendSessionEvent('model/selection', selection),
    );
    if (seed.length) this.#driver.restoreContext?.(seed, this.session);
    this.inbox = new AgentInbox(
      splice => this.#appendSessionEvent('agent/inbox/spliced', splice),
      message => this.#appendSessionEvent('user/message', message, { surfaceOp: 'append' }),
      (event, message, turn) => {
        try {
          deps.emitInbox?.('agent/inbox/' + event, { agent: this, message, ...(turn === undefined ? {} : { turn }) });
        } catch (error) {
          this.#warning('agent/inbox 事件发送失败', error);
        }
      },
      seed,
    );
    this.#driver.bindInbox?.(this.inbox);
    // 作用域 key = agent 实例本身（镜像内建 createScope(loopCtx, this)）。宿主工具执行器
    // selectExecutor(input.agent) 与守卫 chainLayers(exec.agent) 都按 scopeChainOf(agent)
    // 选层（dsh-tools / dsh-tools-guards rc.3）：key 用别的对象时永远解析到根层——
    // desktop/web 组合的根层没有 fs/shell 工具（standard.patch.yml 挪进了 preset 层）。
    // ownerCtx may belong to a short-lived UI request. The working directory
    // service checks agent.ctx.fiber on every read, long after that request.
    const parent = deps.scopeCtx ?? deps.ctx;
    if (deps.scopeModule && parent != null) {
      // A host with scoped tools must complete setup in its own scope. If it
      // fails, let the factory roll back before registering a broken agent.
      const scope = deps.scopeModule.createScope(parent, this);
      this.ctx = scope.ctx;
      this.#disposeScope = () => scope.dispose();
      deps.onScope?.(scope);
      debugTrace('agent.scope.minted', { id: this.id });
    } else {
      this.ctx = parent;
    }
  }

  get status()                     {
    return this.#activity?.kind === 'turn' ? 'running' : 'idle';
  }

  followup(message              )       { this.send(message, 'next-turn', true); }
  steer(message              )       { this.send(message, 'next-step', true); }
  inject(message              )       { this.send(message, 'next-step', false); }

  send(message              , target             , wakeup         )       {
    const action = !wakeup ? 'inject' : target === 'next-turn' ? 'followup' : 'steer';
    if (this.#disposed) throw new Error(`agent "${this.id}": ${action} after dispose`);
    const { text, media } = extractUserMessageContent(message.content);
    // Desktop continuation is an identified empty followup admitted inside
    // runMaintenance after the controller checks the previous failed turn.
    const retry = target === 'next-turn' && message.content.length === 0 && message.id &&
      this.#activity?.kind === 'maintenance';
    if (!text.trim() && !media.length && !retry) {
      if (!wakeup) return;
      throw new Error(`agent "${this.id}": ${action} 消息没有文本或附件内容`);
    }
    debugTrace(action, { id: this.id, chars: text.length, running: this.status === 'running' });
    const afterAbort = this.#stopRequested ||
      (this.#activity?.kind === 'maintenance' && this.#activity.abort.signal.aborted);
    this.inbox.append(wakeup && afterAbort ? 'next-turn' : target, message);
    if (wakeup) this.wake();
  }

  wake()       {
    if (this.#disposed || !this.inbox.hasPending) return;
    if (this.#activity?.kind === 'maintenance') {
      this.#activity.wakeRequested = true;
      return;
    }
    this.#stopRequested = false;
    if (!this.#activity) this.#startNextTurn();
  }

  // Claim synchronously: dshmarket distinguishes a busy agent (throw) from
  // a claimed one (Promise). Maintenance keeps the public status idle.
  runMaintenance                                (
    operation                                                        ,
    external              ,
    ...args      
  )             {
    if (this.#disposed) throw new Error(`agent "${this.id}" disposed`);
    if (this.#activity) throw new Error(`agent "${this.id}" already has active work`);
    const generation = projectionVersion(this.session);
    const abort = new AbortController();
    const signal = external === undefined ? abort.signal : AbortSignal.any([abort.signal, external]);
    const done = Promise.withResolvers      ();
    const maintenance           = { kind: 'maintenance', abort, done: done.promise, wakeRequested: false };
    this.#setActivity(maintenance);
    return (async () => {
      try {
        return await operation(signal, ...args);
      } finally {
        try {
          if (!this.#disposed && generation !== undefined && projectionVersion(this.session) !== generation) {
            this.#driver.refreshConversation(this.session);
          }
        } catch {
          this.#warning('宿主维护后无法刷新可见对话，请重新打开会话');
        }
        this.#setActivity(undefined);
        if (maintenance.wakeRequested && signal.reason?.kind !== 'disposed') this.wake();
        done.resolve();
      }
    })();
  }

  async whenIdle()                {
    let observed                      ;
    do {
      observed = this.#activity;
      await observed?.done;
    } while (this.#activity && this.#activity !== observed);
  }

  cancel(cause         , options                          )       {
    const keepInbox = options?.keepInbox ?? false;
    const activity = this.#activity;
    try {
      if (!keepInbox) this.inbox.clear();
    } finally {
      if (activity?.kind === 'maintenance') {
        if (!keepInbox) activity.wakeRequested = false;
        activity.abort.abort(cause);
      } else if (activity?.kind === 'turn') {
        this.#stopRequested = true;
        this.#driver.cancel(cause, { keepInbox });
      }
    }
  }

  dispose()                {
    if (!this.#disposing) {
      // An abort listener may synchronously re-enter dispose().
      const done = Promise.withResolvers      ();
      this.#disposing = done.promise;
      this.#disposed = true;
      void this.#dispose().then(done.resolve, done.reject);
    }
    return this.#disposing;
  }

  async #dispose()                {
    if (!this.#stopRequested) this.cancel({ kind: 'disposed' }, { keepInbox: true });
    try {
      await this.whenIdle();
    } catch (error) {
      this.#warning(`agent "${this.id}": 回合协程退出异常（dispose 吸收并告警，不静默）`, error);
    }
    try {
      await this.#storedHandle?.close?.();
    } catch (error) {
      this.#warning(`agent "${this.id}": 持久化句柄关闭失败`, error);
    }
    try {
      await this.#disposeScope?.();
    } catch (error) {
      this.#warning(`agent "${this.id}": agent scope 释放失败（不阻断 dispose）`, error);
    }
    // 0.5.2（审计 M12）：释放该会话在宿主侧保留的 PTC 状态域（#codeStateOwners 此前只增不减）。
    try {
      const result = await this.#driver.dispose();
      if (result.failed.length > 0) {
        this.#warning(`agent "${this.id}": ${result.failed.length} 个 tf-code 状态域释放失败（宿主保留态可能泄漏）: ${result.failed.map((f) => `${f.state}(${f.detail})`).join(', ')}`);
      }
    } catch (error) {
      this.#warning(`agent "${this.id}": tf-code 状态域释放失败（不阻断 dispose）`, error);
    }
  }

  #setActivity(next                      )       {
    const previous = this.status;
    this.#activity = next;
    if (previous === this.status) return;
    try {
      this.#emitStatus?.({ agent: this, status: this.status });
    } catch (error) {
      this.#warning('agent/status 事件发送失败', error);
    }
  }

  #startNextTurn()       {
    const done = Promise.withResolvers      ();
    // Status-only clients may never call whenIdle. Observe errors here while
    // preserving the rejection on the original promise for active waiters.
    void done.promise.catch(() => {});
    this.#setActivity({ kind: 'turn', done: done.promise });
    void this.#drainInbox().then(done.resolve, done.reject);
  }

  async #drainInbox()                {
    let failure                                ;
    let first = true;
    try {
      while (!this.#disposed && !this.#stopRequested && (first || this.inbox.turnCount)) {
        first = false;
        const next = this.inbox.claimTask(this.#driver.nextTurnNumber ?? 1);
        if (!next) break;
        try {
          const text = extractUserMessageContent(next.content).text;
          this.#driver.pushUserTask(text, next);
          await this.#driver.runTurn();
        } catch (error) {
          this.#warning(`agent "${this.id}": 回合异常上抛`, error);
          if (!this.#stopRequested) failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    } finally {
      this.#stopRequested = false;
      this.#setActivity(undefined);
    }
  }

  #appendSessionEvent(type        , data         , opts                           )       {
    const session = this.session                                                                            ;
    if (typeof session?.append !== 'function') return;
    const appended = session.append(type, data, opts);
    debugTrace('session.append', { type, seq: (appended                                )?.seq });
  }
}
