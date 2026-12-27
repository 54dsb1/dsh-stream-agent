// Host agent lifecycle and user message delivery.
import type { DshScopeLike } from './session/agent-contracts.ts';
import { debugTrace, extractUserMessageContent } from './session-events.ts';
import type { SingleStreamDriver } from './single-stream-driver.ts';

// ---------------------------------------------------------------------------
// ③ StreamLoopAgent —— duck-typed Agent（dsh-agent/lib/types/runtime-types.d.ts 的运行面）
// ---------------------------------------------------------------------------
export interface StreamLoopAgentDeps {
  id: string;
  session: unknown; // 真实宿主 = dsh-session Session（duck-type：.id / .append / .seq）
  driver: SingleStreamDriver;
  /** 持久化句柄（真实宿主 createStoredSession/resume 的产物；dispose 时关闭） */
  storedHandle?: { close?(): Promise<void> } | undefined;
  /** AgentOptions 的模型路由（headless 传入 agentOptions = {...selection}） */
  modelSelection?: { provider: string; model: string; reasoningEffort?: string };
  /** 宿主 ctx（ownerCtx，cordis 上下文）：宿主工具管线读 agent.ctx.fiber.assertActive()
   * 与 agent.ctx 服务面（dsh-working-directory/lib/index.js:97 实证）。缺省 = 工具批
   * 不带 agent（独立执行），fs 工具的 session 解析会失败——2026-11-15 真连 W1 教训。 */
  ctx?: unknown;
  /** 宿主同源 dsh-scope 模块（桌面端）：构造时以 agent 实例本身为 key 铸造作用域——
   *  镜像内建 createScope(loopCtx, this)；宿主工具执行器 selectExecutor(input.agent) 与
   *  守卫 chainLayers(exec.agent) 都按 scopeChainOf(agent) 选层，key 不是 agent 实例时
   *  preset 层工具（write/edit/pwsh）永远解析不到。缺省（headless/fake host）不铸造。 */
  scopeModule?: DshScopeLike;
  /** 0.3.0-rc.2：铸造 agent 作用域的父上下文（loopCtx = 插件自身 ctx）。宿主
   *  dsh-session-store 的 session/event 投递按 scope 过滤（dsh-scope.scopeTarget）：
   *  只有以 agent.ctx 调用 sessions.enter/announce 才会把 carrier key 绑到本 agent，
   *  绑定到无 scope 的 loopCtx 时 agent.ctx 上的监听者（headless outcome、API session
   *  controller、按 agent 绑定的投影/审批监听）收不到任何 session/event。缺省回退 ctx。 */
  scopeCtx?: unknown;
  /** v0.4.1-beta.2（UI 卡住修复，与 0.3.2 同一套）：宿主事件总线出口（cordis ctx.emit）。
   *  运行态转换时发 `agent/status`（镜像内建 dsh-agent-loop setPhase：只在状态真正变化时发）。
   *  桌面端 dsh-api-session-controller 监听它转发 `api-session/status`——不发的话
   *  客户端永远停在"运行中"（回合早已结束，UI 仍在转圈，用户只能强杀）。
   *  缺省 = 不发（headless/离线无总线）。 */
  emitStatus?: (payload: { agent: unknown; status: 'idle' | 'running' }) => void;
  onWarning?: (message: string, detail?: unknown) => void;
}

/**
 * StreamLoopAgent：headless 消费的最小运行面（dsh-headless/lib/index.js:336-376 实测）：
 *   .id / .session / .status / .model / .whenIdle() / .followup(message) /
 *   .cancel(cause, options?) / .ctx（工具管线用）。
 * 不是 Cordis Service（本地插件无 cordis 副本可用，见文件头）；生命周期由工厂的 dispose 承担。
 */
export class StreamLoopAgent {
  readonly id: string;
  readonly session: unknown;
  readonly ctx: unknown;
  readonly #driver: SingleStreamDriver;
  readonly #storedHandle?: { close?(): Promise<void> };
  readonly #warning: (message: string, detail?: unknown) => void;
  readonly #inbox: Array<{ text: string; message: unknown }> = [];
  #status: 'idle' | 'running' = 'idle';
  #running: Promise<void> | undefined;
  #stopRequested = false;
  #disposing?: Promise<void>;
  #selection: { provider: string; model: string; reasoningEffort?: string };
  #disposeScope: (() => Promise<void>) | undefined;
  #disposed = false;
  /** v0.4.1-beta.2：agent/status 发射出口（宿主事件总线；缺省 = 不发）。 */
  #emitStatus: ((payload: { agent: unknown; status: 'idle' | 'running' }) => void) | undefined = undefined;

  constructor(deps: StreamLoopAgentDeps) {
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

  get status(): 'idle' | 'running' {
    return this.#status;
  }

  /** dsh-agent runtime-types.d.ts:46-64 Model 面。 */
  get model(): {
    current(): Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined;
    select(selection: { provider: string; model: string; reasoningEffort?: string }): void;
  } {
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
  followup(message: { content: readonly { type: string; text?: string; attachment?: unknown }[]; source?: unknown; id?: string; role?: string }): void {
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
  steer(message: { content: readonly { type: string; text?: string; attachment?: unknown }[]; source?: unknown; id?: string; role?: string }): void {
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
  inject(message: { content: readonly { type: string; text?: string; attachment?: unknown }[]; source?: unknown; id?: string; role?: string }): void {
    if (this.#disposed) throw new Error(`agent "${this.id}": inject after dispose`);
    const { text, media } = extractUserMessageContent(message.content);
    debugTrace('inject', { id: this.id, chars: text.length, running: this.#status === 'running' });
    this.#appendSessionEvent('user/message', message, { surfaceOp: 'append' });
    if (text.trim() === '' && media.length === 0) return;
    this.#driver.pushSteer(text, message);
  }

  /** Return snapshots. The host can inspect paused input without mutating our queue. */
  get inbox(): { nextTurn: unknown[]; nextStep: unknown[] } {
    return { nextTurn: this.#inbox.map(item => item.message), nextStep: [...this.#driver.pendingSteerMessages] };
  }

  /** 桌面端维护包裹（prompt/agent 生命周期路径）。无独立维护面 → 直通透传。
   *  必须转发宿主传入的参数（尤其是 AbortSignal）：dshmarket barrier 等调用方会按契约读取
   *  signal.aborted，丢弃参数会让其同步抛 TypeError 并永远无法取得 agent。 */
  runMaintenance<T>(operation: (signal?: AbortSignal) => T | Promise<T>, ...rest: unknown[]): T | Promise<T> {
    return (operation as (...args: unknown[]) => T | Promise<T>)(...rest);
  }

  /** dsh-agent runtime-types.d.ts:191 whenIdle：回合与队列全部落定后 resolve。 */
  whenIdle(): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    return Promise.resolve();
  }

  /** dsh-agent runtime-types.d.ts:184 cancel。keepInbox 缺省 true（保留待处理输入）。 */
  cancel(cause: unknown, options?: { keepInbox?: boolean }): void {
    const keepInbox = options?.keepInbox ?? true;
    this.#stopRequested = this.#status === 'running';
    this.#driver.cancel(cause, { keepInbox });
    if (!keepInbox) this.#inbox.length = 0;
  }

  /** 取消并释放（工厂 dispose 的内部路径）。 */
  dispose(): Promise<void> {
    return this.#disposing ??= this.#dispose();
  }

  async #dispose(): Promise<void> {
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
  #setStatus(next: 'idle' | 'running'): void {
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
  #startNextTurn(): void {
    if (this.#running || !this.#inbox.length || this.#disposed) return;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    this.#running = completion;
    // The host may only listen for status events. Keep the original rejected
    // promise for whenIdle callers, even when nobody awaits a particular run.
    void completion.catch(() => {});
    this.#setStatus('running');
    void this.#drainInbox().then(resolve, reject);
  }

  async #drainInbox(): Promise<void> {
    let failure: { error: unknown } | undefined;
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

  #appendSessionEvent(type: string, data: unknown, opts?: { surfaceOp?: 'append' }): void {
    const session = this.session as { append?: (t: string, d: unknown, o?: unknown) => unknown } | undefined;
    if (session === undefined || typeof session.append !== 'function') return;
    try {
      const appended = session.append(type, data, opts);
      debugTrace('session.append', { type, seq: (appended as { seq?: number } | undefined)?.seq });
    } catch (error) {
      this.#warning(`agent "${this.id}": 会话事件 ${type} 写入失败（fail-open 继续，事实见内存台账）`, error);
    }
  }
}
