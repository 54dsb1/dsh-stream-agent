import { acquireHostModule } from './host-modules.js';
import { getService } from '../cordis-compat.js';
import { resolveSessionDirectory, safeHasEmit,                           } from '../host-capabilities.js';
import { createSessionEventWriter } from '../session-events.js';
import { SingleStreamDriver } from '../single-stream-driver.js';
import { createFsRevisionFacts } from '../tool-results.js';
                                                          
                                               
                                                                     
                                                                  
import { sessionJournal } from './session-journal.js';
import { openContinuity } from '../continuity/task-continuity.js';
import { desktopProgramStep } from './program-step.js';
import { sessionPtc } from './session-ptc.js';

function sandboxResolver(host          , session         )                                      {
  if (host.config.resolveSandboxPolicy) return host.config.resolveSandboxPolicy;
                                                                                  
  const sandbox = getService         (host.ctx, 'sandboxPolicy');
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

function escalation(host          )                                   {
  if (host.config.approveEscalation) return host.config.approveEscalation;
  const { ctx } = host;
  return async (request, context) => {
    const mod = (await acquireHostModule(ctx, '@deepseek-ai/dsh-sandbox'))   
         
                                                                                   
         
                 ;
    const approve = mod?.approveEscalation;
    if (typeof approve !== 'function') throw new Error('宿主未导出 approveEscalation（@deepseek-ai/dsh-sandbox）');
    const approver = getService         (ctx, 'approval');
    return await approve(request, {
      ...(approver === undefined ? {} : { approver }),
      ...(context.agent === undefined ? {} : { agent: context.agent }),
      callId: context.callId,
      toolName: context.toolName,
      signal: context.signal,
    });
  };
}

function contextPort(ctx                 , driver                    )       {
  const prompt = getService                                              (ctx, 'systemPrompt');
  if (typeof prompt?.context !== 'function') return;
  driver.setRuntimeContextPort(text => prompt.context?.({ name: 'streamAgent.state', text }));
}

export class SessionDrivers {
           #active = new Set                    ();
  #current                                ;
  lastContext                                                             ;

  get current()                                 {
    return this.#current;
  }

  #detach(driver                                )       {
    if (!driver || !this.#active.delete(driver)) return;
    if (driver !== this.#current) return;
    this.#current = Array.from(this.#active).at(-1);
    // Retain just the meter, never a disposed driver, its messages or handles.
    if (!this.#current) {
      const context = driver.runtimeStatus().context;
      this.lastContext = context.tokens === null ? undefined : context;
    }
  }

  create(host          , settings              , control                        , input              ) {
    const { ctx, config, llm, tools, warning } = host;
    const { session, sessionId } = input;
    const cwd = resolveSessionDirectory(session, getService                      (ctx, 'workingDirectory'));
    const projectDir = config.projectDir || cwd;
    const journal = sessionJournal(host, sessionId);
    const cfg = settings.driverConfig(input, projectDir, control);
    let owner                                ;
    const ptc = sessionPtc(host, () => owner);
    const ports              = {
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
        (ctx                                               ).emit(event, payload);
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
