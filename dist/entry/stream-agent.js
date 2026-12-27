// Host agent lifecycle and user message delivery.
                                                                 
import { debugTrace, extractUserMessageContent } from './session-events.js';
                                                                    

// ---------------------------------------------------------------------------
// ③ StreamLoopAgent —— duck-typed Agent（dsh-agent/lib/types/runtime-types.d.ts 的运行面）
// ---------------------------------------------------------------------------
                                      
             
                                                                                 
                             
                                                               
                                                         
                                                                      
                                                                                 
                                                                        
                                                                       
                                                                 
                
                                                         
                                                                           
                                                                           
                                                                     
                             
                                                         
                                                                            
                                                                         
                                                                         
                                                                    
                     
                                                                   
                                                                      
                                                                     
                                          
                                 
                                                                                 
                                                          
 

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
           #inbox                                            = [];
  #status                     = 'idle';
  #running                           ;
  #stopRequested = false;
  #disposing                ;
  #selection                                                               ;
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
    this.#selection = deps.modelSelection ?? { provider: '', model: '' };
    // 作用域 key = agent 实例本身（镜像内建 createScope(loopCtx, this)）。宿主工具执行器
    // selectExecutor(input.agent) 与守卫 chainLayers(exec.agent) 都按 scopeChainOf(agent)
    // 选层（dsh-tools / dsh-tools-guards rc.3）：key 用别的对象时永远解析到根层——
    // desktop/web 组合的根层没有 fs/shell 工具（standard.patch.yml 挪进了 preset 层）。
    if (deps.scopeModule !== undefined && deps.ctx !== undefined && deps.ctx !== null) {
      try {
        const scope = deps.scopeModule.createScope(deps.scopeCtx ?? deps.ctx, this);
        this.ctx = scope.ctx;
        this.#disposeScope = () => scope.dispose();
        debugTrace('agent.scope.minted', { id: this.id });
      } catch (error) {
        this.ctx = deps.ctx;
        this.#warning(`agent "${this.id}": dsh-scope.createScope 失败：回退 ownerCtx（桌面端 preset 绑定/工具解析可能失败）`, error);
      }
    } else {
      this.ctx = deps.ctx;
    }
  }

  get status()                     {
    return this.#status;
  }

  /** dsh-agent runtime-types.d.ts:46-64 Model 面。 */
  get model()   
                                                                                                   
                                                                                           
    {
    return {
      current: () => (this.#selection.provider === '' ? undefined : { ...this.#selection }),
      select: (selection) => {
        this.#selection = { ...selection };
        this.#driver.applySelection(selection);
        // model/selection 是 known-event 类型（dsh-session known-event-types.js）；shape = ModelSelection
        this.#appendSessionEvent('model/selection', { ...selection });
      },
    };
  }

  /** 提交一条用户消息（headless:361 的入口）。语义：入队 → 空闲时开新回合。 */
  followup(message                                                                                                                             )       {
    if (this.#disposed) throw new Error(`agent "${this.id}": followup after dispose`);
    const { text, media } = extractUserMessageContent(message.content);
    if (text.trim() === '' && media.length === 0) throw new Error(`agent "${this.id}": followup 消息没有文本或附件内容`);
    debugTrace('followup', { id: this.id, chars: text.length });
    // 会话落盘（user/message 是 surface 事件，须 surfaceOp:'append'；镜像内建 :865）
    this.#appendSessionEvent('user/message', message, { surfaceOp: 'append' });
    this.#inbox.push({ text, message });
    // Input arriving after a cancellation is a new request to run.
    this.#stopRequested = false;
    if (this.#status === 'idle') this.#startNextTurn();
  }

  /** 桌面端 prompt(mode:'steer') 入口（dsh-api-session-controller prompt:38770）。
   *  修复限制 2（对齐内建语义）：回合运行中 → 注入运行中回合的下一步（下一请求装配时
   *  进追加区，[tf-stream:steer] 用户块）；单流"流内不打断"前提不变——不掐当前流。
   *  空闲 → 与内建一致按新回合任务处理（插队队首）。 */
  steer(message                                                                                                                             )       {
    if (this.#disposed) throw new Error(`agent "${this.id}": steer after dispose`);
    const { text, media } = extractUserMessageContent(message.content);
    if (text.trim() === '' && media.length === 0) throw new Error(`agent "${this.id}": steer 消息没有文本或附件内容`);
    debugTrace('steer', { id: this.id, chars: text.length, running: this.#status === 'running' });
    this.#appendSessionEvent('user/message', message, { surfaceOp: 'append' });
    if (this.#status === 'running' && !this.#stopRequested) {
      this.#driver.pushSteer(text, message);
      return;
    }
    this.#inbox.unshift({ text, message });
    this.#stopRequested = false;
    if (this.#status === 'idle') this.#startNextTurn();
  }

  /** v0.4.1-beta.2：桌面端命令路径的通知注入（dsh-user-approval setPolicy:127 实测调用
   *  `agent.inject(...)`——0.4.1-beta.1 缺这个方法，改审批策略的命令以
   *  "agent.inject is not a function" 报错收场）。镜像内建 send(input,'next-step',false)：
   *  落盘 + 并入"下一步"装配，但**不唤醒空闲 agent**（通知型注入不该自己开回合）。
   *  pendingSteers 在 runTurn 的每次请求前消费（含下一回合首请求）——无论运行中还是
   *  空闲都走同一通道，下一请求必然可见；steer/inject 的区别只在唤醒，与内建一致。 */
  inject(message                                                                                                                             )       {
    if (this.#disposed) throw new Error(`agent "${this.id}": inject after dispose`);
    const { text, media } = extractUserMessageContent(message.content);
    debugTrace('inject', { id: this.id, chars: text.length, running: this.#status === 'running' });
    this.#appendSessionEvent('user/message', message, { surfaceOp: 'append' });
    if (text.trim() === '' && media.length === 0) return;
    this.#driver.pushSteer(text, message);
  }

  /** Return snapshots. The host can inspect paused input without mutating our queue. */
  get inbox()                                               {
    return { nextTurn: this.#inbox.map(item => item.message), nextStep: [...this.#driver.pendingSteerMessages] };
  }

  /** 桌面端维护包裹（prompt/agent 生命周期路径）。无独立维护面 → 直通透传。
   *  必须转发宿主传入的参数（尤其是 AbortSignal）：dshmarket barrier 等调用方会按契约读取
   *  signal.aborted，丢弃参数会让其同步抛 TypeError 并永远无法取得 agent。 */
  runMaintenance   (operation                                          , ...rest           )                 {
    return (operation                                          )(...rest);
  }

  /** dsh-agent runtime-types.d.ts:191 whenIdle：回合与队列全部落定后 resolve。 */
  whenIdle()                {
    if (this.#running !== undefined) return this.#running;
    return Promise.resolve();
  }

  /** dsh-agent runtime-types.d.ts:184 cancel。keepInbox 缺省 true（保留待处理输入）。 */
  cancel(cause         , options                          )       {
    const keepInbox = options?.keepInbox ?? true;
    this.#stopRequested = this.#status === 'running';
    this.#driver.cancel(cause, { keepInbox });
    if (!keepInbox) this.#inbox.length = 0;
  }

  /** 取消并释放（工厂 dispose 的内部路径）。 */
  dispose()                {
    return this.#disposing ??= this.#dispose();
  }

  async #dispose()                {
    this.#disposed = true;
    if (!this.#stopRequested) this.cancel(new Error(`agent "${this.id}" lifecycle disposed`), { keepInbox: true });
    try {
      await this.#running;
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

  /** v0.4.1-beta.2：运行态转换统一出口（只在真正变化时发 agent/status，镜像内建 setPhase 语义）。
   *  发射失败不阻断回合（fail-open，告警不静默）。 */
  #setStatus(next                    )       {
    if (this.#status === next) return;
    this.#status = next;
    try {
      this.#emitStatus?.({ agent: this, status: next });
    } catch (error) {
      this.#warning(`agent "${this.id}": agent/status 发射失败（不阻断回合）`, error);
    }
  }

  /** Publish one completion promise before notifying listeners. A followup
   * submitted while the driver runs belongs to this same serial drain. */
  #startNextTurn()       {
    if (this.#running || !this.#inbox.length || this.#disposed) return;
    let resolve             ;
    let reject                           ;
    const completion = new Promise      ((ok, fail) => { resolve = ok; reject = fail; });
    this.#running = completion;
    // The host may only listen for status events. Keep the original rejected
    // promise for whenIdle callers, even when nobody awaits a particular run.
    void completion.catch(() => {});
    this.#setStatus('running');
    void this.#drainInbox().then(resolve, reject);
  }

  async #drainInbox()                {
    let failure                                ;
    try {
      while (!this.#disposed && !this.#stopRequested) {
        const next = this.#inbox.shift();
        if (!next) break;
        try {
          this.#driver.pushUserTask(next.text, next.message);
          await this.#driver.runTurn();
        } catch (error) {
          this.#warning(`agent "${this.id}": 回合异常上抛`, error);
          if (!this.#stopRequested) failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    } finally {
      this.#running = undefined;
      this.#stopRequested = false;
      this.#setStatus('idle');
    }
  }

  #appendSessionEvent(type        , data         , opts                           )       {
    const session = this.session                                                                            ;
    if (session === undefined || typeof session.append !== 'function') return;
    try {
      const appended = session.append(type, data, opts);
      debugTrace('session.append', { type, seq: (appended                                )?.seq });
    } catch (error) {
      this.#warning(`agent "${this.id}": 会话事件 ${type} 写入失败（fail-open 继续，事实见内存台账）`, error);
    }
  }
}
