import { limitOf } from '../../kernel/limits.ts';
import { isSecretPath } from '../../kernel/security.ts';
import { getService } from '../cordis-compat.ts';
import { detectCodeChannelSource } from '../host-capabilities.ts';
import {
  HOST_DEFAULT_MAX_PARALLEL_BINDINGS,
  createCodeExecutor,
  defaultBindingLane,
  describePtcRuntime,
  looksLikePtcRuntime,
} from '../ptc-bridge.ts';
import { SingleStreamDriver, dispatchTargetOf } from '../single-stream-driver.ts';
import type { ToolBatchInputLike } from '../stream-contracts.ts';
import type { PtcRuntimeLike } from '../ptc-bridge.ts';
import type { LoopHost } from './loop-host.ts';
import type { DriverPorts } from '../stream-contracts.ts';

// An executor belongs to the session that created it. The desktop's current
// driver can change between a streamed call and its final tool result.
function compatible(runtime: unknown): runtime is PtcRuntimeLike {
  return (
    looksLikePtcRuntime(runtime) && (!runtime.language || /^(typescript|javascript|ts|js)$/i.test(runtime.language))
  );
}

export function codeSource(host: LoopHost) {
  const runtime = getService(host.ctx, 'ptcRuntime');
  const tools = getService<LoopHost['tools']>(host.ctx, 'tools') ?? host.tools;
  return detectCodeChannelSource(tools, compatible(runtime) ? runtime : undefined);
}

export function sessionPtc(host: LoopHost, current: () => SingleStreamDriver | undefined): Partial<DriverPorts> {
  const { ctx, config, warning, tools } = host;
  const runtime = getService<PtcRuntimeLike>(ctx, 'ptcRuntime');
  const ptcRuntimeRelease = config.ptcRuntimeRelease ?? runtime?.release?.bind(runtime);
  if (!compatible(runtime)) {
    if (runtime != null) {
      warning('ptcRuntime 缺少 resolve/run 或使用了不支持的语言，本会话不启用内置 PTC 桥接');
    }
    return { ptcRuntimeRelease };
  }
  const executeCode = createCodeExecutor(runtime, {
    executeTools: input => tools.execute(input as ToolBatchInputLike),
    onDispatch: (event, agent) => dispatchTargetOf(agent)?.writeDispatchLedger(event),
    surfaceToolNames: () => current()?.surfaceNames() ?? [],
    codeLoop: () => current()?.codeLoopConfig(),
    isSecretPath,
    allowSensitivePaths: () => current()?.codeLoopSecurity().allowSensitivePaths === true,
    onCodeLoopPolicy: event => current()?.writeCodeLoopPolicy(event),
    maxParallelBindings: () => {
      const explicit = limitOf(current()?.limitsSnapshot(), 'maxParallelBindings');
      return explicit > 0 ? explicit : HOST_DEFAULT_MAX_PARALLEL_BINDINGS;
    },
    classifyBinding(name, args, agent) {
      try {
        const tool = tools.get?.(name, agent);
        if (typeof tool?.isConcurrencySafe === 'function') {
          return tool.isConcurrencySafe(args) === true ? 'parallel' : 'exclusive';
        }
      } catch {
        // Registry introspection is optional on older hosts.
      }
      return defaultBindingLane(name);
    },
  });
  return { executeCode, ptcDescriptor: describePtcRuntime(runtime), ptcRuntimeRelease };
}
