// Public factory and lifecycle of a single host registration.
import { LaunchTimer } from './driver/diagnostics.ts';
import type {
  AgentHandleLike,
  AgentsRegistryLike,
  LaunchRequest,
  SessionsServiceLike,
  StreamAgentFactory,
  StreamAgentFactoryDeps,
} from './session/agent-contracts.ts';
import { AgentLifetimes, type BindScope } from './session/agent-lifetimes.ts';
import { AgentStorage } from './session/agent-storage.ts';
import type { Warn } from './adapter-kit.ts';
import { getService } from './cordis-compat.ts';
import { safeHasEmit } from './host-capabilities.ts';
import { acquireDshScope } from './session/host-modules.ts';
import { debugTrace } from './session-events.ts';
import { attachSessionLedger, collectTfAgentRecords } from './session/session-ledger.ts';
import type { SingleStreamDriver } from './single-stream-driver.ts';
import { StreamLoopAgent } from './stream-agent.ts';

export type {
  AgentHandleLike,
  AgentOptionsLike,
  AgentsRegistryLike,
  AgentStartRequestLike,
  CreateAgentFromDataOptionsLike,
  CreateAgentOptionsLike,
  DshScopeLike,
  ResumeAgentOptionsLike,
  SessionDataLike,
  SessionDataServiceLike,
  SessionPersistenceLike,
  SessionsServiceLike,
  StreamAgentFactoryDeps,
} from './session/agent-contracts.ts';
export { acquireHostModule } from './session/host-modules.ts';
export { attachSessionLedger } from './session/session-ledger.ts';

type Prepared = Awaited<ReturnType<AgentStorage['prepare']>>;

// Cordis binds the event carrier to the agent scope. Prefer that service so
// approvals, desktop projections and the session controller all see events.
function sessionScope(agent: StreamLoopAgent, parent: SessionsServiceLike): SessionsServiceLike {
  try {
    const scoped = (agent.ctx as { sessions?: SessionsServiceLike } | undefined)?.sessions;
    if (typeof scoped?.enter === 'function') return scoped;
  } catch {
    /* Optional injection may be unavailable in the child scope. */
  }
  return parent;
}

class AgentRegistration {
  driver?: SingleStreamDriver;
  agent?: StreamLoopAgent;
  #detachAgent?: () => void;
  #detachSession?: () => void;
  #disposing?: Promise<void>;
  readonly #storage: AgentStorage;
  readonly #warn: Warn;

  constructor(storage: AgentStorage, warn: Warn) {
    this.#storage = storage;
    this.#warn = warn;
  }

  async announce(ctx: unknown, agent: StreamLoopAgent, prepared: Prepared, request: LaunchRequest, signal: AbortSignal): Promise<void> {
    const sessions = sessionScope(agent, prepared.sessions);
    this.#detachSession = sessions.enter?.(prepared.raw);
    await sessions.announce?.(prepared.raw);
    signal.throwIfAborted();
    agent.inbox.restoreInterrupted();

    const setup = (await request.setup?.(agent.ctx, agent)) as { commit?(): unknown } | undefined;
    signal.throwIfAborted();
    if (typeof setup?.commit === 'function') await setup.commit();
    signal.throwIfAborted();

    const agents = getService<AgentsRegistryLike>(ctx, 'agents');
    this.#detachAgent = agents?.enter?.(agent, 'parentAgent' in request ? request.parentAgent : undefined);
    const restoring = request.kind === 'resume' || (request.kind === 'data' && request.mode === 'restore');
    await agents?.announce?.(agent, restoring ? 'resume' : 'startup', signal);
    signal.throwIfAborted();
    debugTrace('agent.announced');
  }

  dispose = (): Promise<void> => (this.#disposing ??= this.#release());

  async #release(): Promise<void> {
    // Before agent construction we own both the driver and its session.
    // After construction the agent closes them in its own shutdown order.
    if (this.agent) {
      try {
        await this.agent.dispose();
      } catch (error) {
        this.#warn('[stream-loop] agent 释放失败', error);
      }
    } else {
      try {
        await this.driver?.dispose();
      } catch (error) {
        this.#warn('[stream-loop] 驱动器回滚失败', error);
      }
      try {
        await this.#storage.close();
      } catch (error) {
        this.#warn('[stream-loop] 持久化句柄回滚关闭失败', error);
      }
    }
    try {
      this.#detachAgent?.();
    } catch (error) {
      this.#warn('[stream-loop] agents.detach 失败', error);
    }
    try {
      this.#detachSession?.();
    } catch (error) {
      this.#warn('[stream-loop] sessions.detach 失败', error);
    }
  }
}

async function launch(
  deps: StreamAgentFactoryDeps,
  ownerCtx: unknown,
  request: LaunchRequest,
  bindScope: BindScope,
): Promise<AgentHandleLike> {
  const warn: Warn = (message, detail) => {
    try {
      deps.onWarning?.(message, detail);
    } catch {
      console.error('[stream-loop] 宿主告警出口不可用', message);
    }
  };
  const timer = new LaunchTimer();
  const storage = new AgentStorage(deps, warn);
  const registration = new AgentRegistration(storage, warn);
  try {
    const prepared = await storage.prepare(request);
    timer.mark('storage');
    const { id, session, seed } = prepared;
    request.signal?.throwIfAborted();
    const scopeModule = await acquireDshScope(deps.ctx);
    timer.mark('scope');
    const options = request.agentOptions ?? {};
    const { driver } = deps.createDriver({ sessionId: id, agentOptions: options, session });
    registration.driver = driver;
    driver.setIdentity(id, id);
    timer.mark('driver');
    const fallback = deps.fallbackLedger?.(id);
    const records = collectTfAgentRecords(seed, fallback?.file, warn);
    if (records.length) debugTrace('ledger.rehydrated', driver.rehydrateRecords(records));
    timer.mark('restore');
    await attachSessionLedger(driver, session, warn, deps.ctx, fallback);
    timer.mark('ledger');

    const scopeCtx = (await deps.resolveScopeCtx?.()) ?? deps.ctx;
    request.signal?.throwIfAborted();
    const emit = (name: string, payload: { agent: unknown }) => {
      const ctx = deps.ctx as { emit(...args: unknown[]): void };
      const target = scopeModule?.scopeTarget?.(payload.agent, payload.agent);
      if (target === undefined) ctx.emit(name, payload);
      else ctx.emit(target, name, payload);
    };
    let rawDispose: (() => unknown) | undefined;
    const agent = new StreamLoopAgent({
      id,
      session,
      driver,
      ctx: ownerCtx,
      scopeCtx,
      scopeModule,
      onScope: scope => { rawDispose = scope.rawDispose; },
      storedHandle: storage,
      options,
      seed,
      modelSelection: {
        provider: options.provider ?? '',
        model: options.model ?? '',
        reasoningEffort: options.reasoningEffort,
      },
      ...(safeHasEmit(deps.ctx)
        ? {
            emitInbox: emit,
            emitStatus: payload => emit('agent/status', payload),
          }
        : {}),
      onWarning: warn,
    });
    registration.agent = agent;
    bindScope(scopeCtx, rawDispose);
    driver.setAgent(agent);
    timer.mark('agent');
    await storage.flushPrepared();
    timer.mark('flush');
    request.signal?.throwIfAborted();
    await agent.runMaintenance(async signal => {
      try {
        const live = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
        await registration.announce(deps.ctx, agent, prepared, request, live);
        timer.mark('announce');
        driver.noteStartup?.(timer.finish(request.kind, deps.pluginSetupMs));
      } catch (error) {
        agent.cancel({ kind: 'disposed' }, { keepInbox: true });
        throw error;
      }
    });
    return { agent, dispose: registration.dispose };
  } catch (error) {
    await registration.dispose();
    try {
      storage.rollbackPreparation();
    } catch (rollbackError) {
      warn('[stream-loop] session preparation 回滚失败', rollbackError);
    }
    throw error;
  }
}

export function createStreamAgentFactory(deps: StreamAgentFactoryDeps): StreamAgentFactory & { dispose(): Promise<void> } {
  const lifetimes = new AgentLifetimes(deps.onWarning);
  const open = (owner: unknown, request: LaunchRequest) =>
    lifetimes.start(owner, request, (admitted, bind) => launch(deps, owner, admitted, bind));
  return {
    dispose: () => lifetimes.dispose(),
    start(owner, request) {
      switch (request.kind) {
        case 'data':
          return open(owner, { ...request, mode: 'create' });
        case 'resume':
          return open(owner, { ...request, resumeSessionId: request.sessionId });
        case 'create':
          return open(owner, request);
      }
    },
    createAgent: (owner, options) => open(owner, { ...options, kind: 'create' }),
    resume: (owner, options) => open(owner, { ...options, kind: 'resume' }),
    createFromData: (owner, data, options) => open(owner, { ...options, kind: 'data', data }),
  };
}
