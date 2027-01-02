import { acquireHostModule } from './host-modules.ts';
import { getService } from '../cordis-compat.ts';
import { resolveSessionDirectory, safeHasEmit, type WorkingDirectoryLike } from '../host-capabilities.ts';
import { createSessionEventWriter } from '../session-events.ts';
import { SingleStreamDriver } from '../single-stream-driver.ts';
import { createFsRevisionFacts } from '../tool-results.ts';
import type { DriverPorts } from '../stream-contracts.ts';
import type { LoopHost } from './loop-host.ts';
import type { LoopSettings, SessionInput } from './loop-settings.ts';
import type { ControlStateWithSource } from '../control-state.ts';
import { sessionJournal } from './session-journal.ts';
import { openContinuity } from '../continuity/task-continuity.ts';
import { desktopProgramStep } from './program-step.ts';
import { sessionPtc } from './session-ptc.ts';

function sandboxResolver(host: LoopHost, session: unknown): DriverPorts['resolveSandboxPolicy'] {
  if (host.config.resolveSandboxPolicy) return host.config.resolveSandboxPolicy;
  type Sandbox = { resolve?(req: { session?: unknown; mode?: string }): unknown };
  const sandbox = getService<Sandbox>(host.ctx, 'sandboxPolicy');
  if (typeof sandbox?.resolve !== 'function') return;
  const resolve = sandbox.resolve.bind(sandbox);
  return mode => {
    try {
      const policy = resolve(mode === undefined ? { session } : { session, mode });
      if (policy !== undefined && policy !== null) return policy;
      host.warning(`sandboxPolicy.resolve(${mode ?? '常驻'}) 返回空策略，保留宿主默认策略`);
    } catch (error) {
      host.warning(`sandboxPolicy.resolve(${mode ?? '常驻'}) 失败，保留宿主默认策略`, error);
    }
    return undefined;
  };
}

function escalation(host: LoopHost): DriverPorts['approveEscalation'] {
  if (host.config.approveEscalation) return host.config.approveEscalation;
  const { ctx } = host;
  return async (request, context) => {
    const mod = (await acquireHostModule(ctx, '@deepseek-ai/dsh-sandbox')) as
      | {
          approveEscalation?: (req: unknown, approval: unknown) => Promise<string>;
        }
      | undefined;
    const approve = mod?.approveEscalation;
    if (typeof approve !== 'function') throw new Error('宿主未导出 approveEscalation（@deepseek-ai/dsh-sandbox）');
    const approver = getService<unknown>(ctx, 'approval');
    return await approve(request, {
      ...(approver === undefined ? {} : { approver }),
      ...(context.agent === undefined ? {} : { agent: context.agent }),
      callId: context.callId,
      toolName: context.toolName,
      signal: context.signal,
    });
  };
}

function contextPort(ctx: LoopHost['ctx'], driver: SingleStreamDriver): void {
  const prompt = getService<{ context?(contribution: unknown): unknown }>(ctx, 'systemPrompt');
  if (typeof prompt?.context !== 'function') return;
  driver.setRuntimeContextPort(text => prompt.context?.({ name: 'streamAgent.state', text }));
}

export class SessionDrivers {
  readonly #active = new Set<SingleStreamDriver>();
  #current: SingleStreamDriver | undefined;
  lastContext?: ReturnType<SingleStreamDriver['runtimeStatus']>['context'];

  get current(): SingleStreamDriver | undefined {
    return this.#current;
  }

  #detach(driver: SingleStreamDriver | undefined): void {
    if (!driver || !this.#active.delete(driver)) return;
    if (driver !== this.#current) return;
    this.#current = Array.from(this.#active).at(-1);
    // Retain just the meter, never a disposed driver, its messages or handles.
    if (!this.#current) {
      const context = driver.runtimeStatus().context;
      this.lastContext = context.tokens === null ? undefined : context;
    }
  }

  create(host: LoopHost, settings: LoopSettings, control: ControlStateWithSource, input: SessionInput) {
    const { ctx, config, llm, tools, warning } = host;
    const { session, sessionId } = input;
    const cwd = resolveSessionDirectory(session, getService<WorkingDirectoryLike>(ctx, 'workingDirectory'));
    const projectDir = config.projectDir || cwd;
    const journal = sessionJournal(host, sessionId);
    const cfg = settings.driverConfig(input, projectDir, control);
    let owner: SingleStreamDriver | undefined;
    const ptc = sessionPtc(host, () => owner);
    const ports: DriverPorts = {
      stream: options => {
        // The last created driver may be idle while an older tab is working.
        if (owner && this.#current !== owner && this.#active.delete(owner)) {
          this.#active.add(owner);
          this.#current = owner;
        }
        return llm.stream(options);
      },
      executeTools: batch => tools.execute(batch),
      toolsService: tools,
      programStep: desktopProgramStep(host),
      ...ptc,
      ...journal.ports,
      continuity: (config.continuity ?? config.persistFallback ?? true)
        ? openContinuity(host.stateRoot, projectDir, sessionId, warning)
        : undefined,
      resolveSandboxPolicy: sandboxResolver(host, session),
      approveEscalation: escalation(host),
      revisionFacts:
        config.revisionFacts ?? (config.revisionGuard === false ? undefined : createFsRevisionFacts(projectDir)),
      events: createSessionEventWriter(session, () => owner?.modelSource()),
      onDispose: () => this.#detach(owner),
      onWarning: warning,
    };
    if (safeHasEmit(ctx)) {
      ports.emitHostEvent = (event, payload) => {
        (ctx as { emit(name: string, data: unknown): void }).emit(event, payload);
      };
    }
    const driver = new SingleStreamDriver(ports, cfg);
    owner = driver;
    driver.setSessionCwd(cwd);
    if (ptc.ptcDescriptor !== undefined) driver.setPtcDescriptor(ptc.ptcDescriptor);
    contextPort(ctx, driver);
    journal.restore(driver);
    this.#active.add(driver);
    this.#current = driver;
    return { driver };
  }
}
