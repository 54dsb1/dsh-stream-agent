// DSH owns the policy, grants and runner. StreamBash only supplies argv,
// consumes the returned wrapper and reports the resulting sandbox facts.
import { isAbsolute } from 'node:path';
import { getService } from './cordis-compat.ts';
import { acquireHostModule } from './session/host-modules.ts';
import type { BashResult } from './streambash.ts';

type Mode = 'read-only' | 'workspace-write' | 'danger-full-access';
type Policy = { mode: Mode; workspaceRoot: string; sessionId?: string; additionalWritableRoots?: string[] };
type FailureRule = { allowedExitCodes?: number[]; informationalLines?: string[]; fatalSignatures: string[] };
interface Wrap {
  argv: string[];
  enforcement?: 'full' | 'partial';
  denialSignatures?: string[];
  runnerFailureRules?: FailureRule[];
}
interface Provider {
  confine(argv: string[], policy: Policy, signal?: AbortSignal): Promise<Wrap>;
}
export interface ShellExecution {
  agent?: { session?: unknown };
  signal?: AbortSignal;
  cwd?: string;
  parent?: { token?: unknown };
  callId?: string;
  host?: unknown;
}
export interface SandboxFacts {
  mode: Mode;
  enforcement?: Wrap['enforcement'];
  denied: boolean;
}
export interface ShellBoundary {
  directory: string;
  run(argv: string[], execute: (wrapped: string[]) => Promise<BashResult>): Promise<BashResult>;
}

function unavailable(reason: string): never {
  throw Object.assign(new Error('streambash: ' + reason + '; refusing to run unconfined'), {
    name: 'SandboxUnavailableError', code: 'SANDBOX_UNAVAILABLE',
  });
}

function modeOf(mode: unknown): Mode {
  const name = typeof mode === 'string' ? mode.trim() : '';
  if (name === 'read-only' || name === 'workspace-write' || name === 'danger-full-access') return name;
  return unavailable(name ? 'unsupported sandbox mode' : 'sandbox policy returned no mode');
}

async function approve(
  ctx: unknown, exec: ShellExecution, args: Record<string, unknown>, effectiveMode: Mode,
): Promise<Mode> {
  const { sandbox_permissions: requestedMode, justification } = args;
  if (requestedMode === undefined && justification === undefined) return effectiveMode;
  if ((requestedMode !== 'workspace-write' && requestedMode !== 'danger-full-access') ||
      typeof justification !== 'string' || !justification.trim()) {
    throw new Error('streambash: sandbox_permissions requires a supported target and a non-empty justification');
  }
  const api = await acquireHostModule(ctx, '@deepseek-ai/dsh-sandbox') as {
    approveEscalation?(request: unknown, approval: unknown): Promise<unknown>;
  } | undefined;
  if (typeof api?.approveEscalation !== 'function') return unavailable('DSH escalation service unavailable');
  const granted = await api.approveEscalation(
    { requestedMode, effectiveMode, justification, subject: 'command' },
    { approver: getService(ctx, 'approval'), agent: exec.agent, callId: exec.callId, toolName: 'streambash', signal: exec.signal },
  );
  if (granted !== requestedMode && granted !== effectiveMode) return unavailable('invalid escalation response');
  return modeOf(granted);
}

// Match the runner-specific rules supplied by DSH. Runner startup failures
// must not look like a shell exit and must never trigger a local retry.
function classify(result: BashResult, wrap: Wrap): boolean {
  if (!result.exitCode || result.timedOut || result.error === 'cancelled') return false;
  if (result.exitCode === 127 && result.error) unavailable('sandbox runner failed to start: ' + result.error);
  const stderr = result.stderr.toLowerCase();
  for (const rule of wrap.runnerFailureRules ?? []) {
    if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(result.exitCode)) continue;
    const info = new Set(rule.informationalLines?.map(line => line.toLowerCase()));
    const fatal = rule.fatalSignatures.filter(s => s.trim()).map(s => s.toLowerCase());
    if (stderr.split(/\r?\n/).some(line => !info.has(line) && fatal.some(s => line.includes(s)))) {
      unavailable('DSH sandbox runner failed under ' + (wrap.enforcement ?? 'unknown') + ' enforcement');
    }
  }
  return (wrap.denialSignatures ?? []).some(s => s.trim() && stderr.includes(s.toLowerCase()));
}

export async function resolveShellBoundary(
  ctx: unknown, exec: ShellExecution, args: Record<string, unknown>,
): Promise<ShellBoundary> {
  const { agent, signal } = exec;
  signal?.throwIfAborted();
  if (exec.host != null) return unavailable('remote execution is not supported by this local shell');
  const resolver = getService<{ resolve(request: unknown): Policy }>(ctx, 'sandboxPolicy');
  if (typeof resolver?.resolve !== 'function') return unavailable('DSH sandbox policy unavailable');
  const standing = resolver.resolve({
    ...(agent?.session === undefined ? {} : { session: agent.session }),
    ...(exec.parent === undefined ? {} : { parent: exec.parent.token }),
  });
  const effective = modeOf(standing?.mode);
  if (typeof standing.workspaceRoot !== 'string' || !isAbsolute(standing.workspaceRoot) || standing.workspaceRoot.includes('\0')) {
    return unavailable('invalid ' + effective + ' workspace root');
  }
  const mode = await approve(ctx, exec, args, effective);
  signal?.throwIfAborted();
  const provider = getService<Provider>(ctx, 'sandbox');
  if (mode !== 'danger-full-access' && typeof provider?.confine !== 'function') {
    return unavailable('DSH sandbox backend unavailable for ' + mode);
  }
  const working = getService<{ ensure?(agent: unknown, signal?: AbortSignal): Promise<string> }>(ctx, 'workingDirectory');
  const directory = exec.cwd || (agent && await working?.ensure?.(agent, signal)) || standing.workspaceRoot;
  signal?.throwIfAborted();
  return {
    directory,
    async run(argv, execute) {
      signal?.throwIfAborted();
      if (mode === 'danger-full-access') {
        return { ...await execute(argv), sandbox: { mode, denied: false } };
      }
      // Never derive writable roots from a model-supplied workdir. Resolve and
      // confine per call so a session mode switch or expiring grant takes effect.
      const wrap = await provider!.confine([...argv], { ...standing, mode }, signal);
      signal?.throwIfAborted();
      const outer = wrap?.argv;
      if (!Array.isArray(outer) || !outer[0] || outer.some(s => typeof s !== 'string' || s.includes('\0')) ||
          (outer.length === argv.length && outer.every((value, i) => value === argv[i]))) {
        return unavailable('DSH did not return a confined invocation');
      }
      const result = await execute(outer);
      return { ...result, sandbox: { mode, denied: classify(result, wrap),
        ...(wrap.enforcement === undefined ? {} : { enforcement: wrap.enforcement }) } };
    },
  };
}
