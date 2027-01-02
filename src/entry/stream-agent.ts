// Host agent lifecycle and user message delivery.
import type { AgentOptionsLike, DshScopeLike } from './session/agent-contracts.ts';
import { debugTrace, extractUserMessageContent } from './session-events.ts';
import type { SingleStreamDriver } from './single-stream-driver.ts';
import { AgentModel } from './session/agent-model.ts';
import { AgentInbox, type AgentMessage, type InboxTarget } from './session/agent-inbox.ts';

// Only a host replacement/projection changes this generation. A normal
// append must not invalidate in-flight tool results or rehydrate old prompts.
function projectionVersion(session: unknown): number | undefined {
  const host = session as { surface?: { contentGeneration?: number }; deriveMessages?: unknown } | undefined;
  return typeof host?.deriveMessages === 'function' ? host.surface?.contentGeneration : undefined;
}

type Activity =
  | { kind: 'turn'; done: Promise<void> }
  | { kind: 'maintenance'; done: Promise<void>; abort: AbortController; wakeRequested: boolean };

export interface StreamLoopAgentDeps {
  options?: AgentOptionsLike;
  seed?: readonly unknown[];
  emitInbox?: (name: string, payload: { agent: StreamLoopAgent; message: AgentMessage; turn?: number }) => void;
  id: string;
  session: unknown; // 真实宿主 = dsh-session Session（duck-type：.id / .append / .seq）
  driver: SingleStreamDriver;
  /** 持久化句柄（真实宿主 createStoredSession/resume 的产物；dispose 时关闭） */
  storedHandle?: { close?(): Promise<void> } | undefined;
  /** AgentOptions 的模型路由（headless 传入 agentOptions = {...selection}） */
  modelSelection?: { provider: string; model: string; reasoningEffort?: string };
  /** 启动请求上下文（仅在没有会话父上下文时使用）：宿主工具管线检查 agent.ctx.fiber 的活动状态
   * 与 agent.ctx 服务面（dsh-working-directory/lib/index.js:97 实证）。缺省 = 工具批
   * 不带 agent（独立执行），fs 工具的 session 解析会失败——2026-11-15 真连 W1 教训。 */
  ctx?: unknown;
  /** 宿主同源 dsh-scope 模块（桌面端）：构造时以 agent 实例本身为 key 铸造作用域——
   *  镜像内建 createScope(loopCtx, this)；宿主工具执行器 selectExecutor(input.agent) 与
   *  守卫 chainLayers(exec.agent) 都按 scopeChainOf(agent) 选层，key 不是 agent 实例时
   *  preset 层工具（write/edit/pwsh）永远解析不到。缺省（headless/fake host）不铸造。 */
  scopeModule?: DshScopeLike;
  onScope?(scope: ReturnType<DshScopeLike['createScope']>): void;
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
  readonly options: AgentOptionsLike;
  readonly inbox: AgentInbox;
  #activity: Activity | undefined;
  readonly model: AgentModel;
  #stopRequested = false;
  #disposing?: Promise<void>;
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

  get status(): 'idle' | 'running' {
    return this.#activity?.kind === 'turn' ? 'running' : 'idle';
  }

  followup(message: AgentMessage): void { this.send(message, 'next-turn', true); }
  steer(message: AgentMessage): void { this.send(message, 'next-step', true); }
  inject(message: AgentMessage): void { this.send(message, 'next-step', false); }

  send(message: AgentMessage, target: InboxTarget, wakeup: boolean): void {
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

  wake(): void {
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
  runMaintenance<T, Args extends unknown[] = []>(
    operation: (signal: AbortSignal, ...args: Args) => T | Promise<T>,
    external?: AbortSignal,
    ...args: Args
  ): Promise<T> {
    if (this.#disposed) throw new Error(`agent "${this.id}" disposed`);
    if (this.#activity) throw new Error(`agent "${this.id}" already has active work`);
    const generation = projectionVersion(this.session);
    const abort = new AbortController();
    const signal = external === undefined ? abort.signal : AbortSignal.any([abort.signal, external]);
    const done = Promise.withResolvers<void>();
    const maintenance: Activity = { kind: 'maintenance', abort, done: done.promise, wakeRequested: false };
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

  async whenIdle(): Promise<void> {
    let observed: Activity | undefined;
    do {
      observed = this.#activity;
      await observed?.done;
    } while (this.#activity && this.#activity !== observed);
  }

  cancel(cause: unknown, options?: { keepInbox?: boolean }): void {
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

  dispose(): Promise<void> {
    if (!this.#disposing) {
      // An abort listener may synchronously re-enter dispose().
      const done = Promise.withResolvers<void>();
      this.#disposing = done.promise;
      this.#disposed = true;
      void this.#dispose().then(done.resolve, done.reject);
    }
    return this.#disposing;
  }

  async #dispose(): Promise<void> {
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

  #setActivity(next: Activity | undefined): void {
    const previous = this.status;
    this.#activity = next;
    if (previous === this.status) return;
    try {
      this.#emitStatus?.({ agent: this, status: this.status });
    } catch (error) {
      this.#warning('agent/status 事件发送失败', error);
    }
  }

  #startNextTurn(): void {
    const done = Promise.withResolvers<void>();
    // Status-only clients may never call whenIdle. Observe errors here while
    // preserving the rejection on the original promise for active waiters.
    void done.promise.catch(() => {});
    this.#setActivity({ kind: 'turn', done: done.promise });
    void this.#drainInbox().then(done.resolve, done.reject);
  }

  async #drainInbox(): Promise<void> {
    let failure: { error: unknown } | undefined;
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

  #appendSessionEvent(type: string, data: unknown, opts?: { surfaceOp?: 'append' }): void {
    const session = this.session as { append?: (t: string, d: unknown, o?: unknown) => unknown } | undefined;
    if (typeof session?.append !== 'function') return;
    const appended = session.append(type, data, opts);
    debugTrace('session.append', { type, seq: (appended as { seq?: number } | undefined)?.seq });
  }
}
