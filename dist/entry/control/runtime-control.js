import { mergeLimits,                  } from '../../kernel/limits.js';
import { getAgentMode, isLegacyModeId, resolveLegacyMode } from '../../kernel/modes.js';
import { readPersistedControl, resolveControlState } from '../control-state.js';
import { detailString } from '../host-capabilities.js';
import { SingleStreamDriver } from '../single-stream-driver.js';
import { markTakeover } from '../takeover-registry.js';
import { LocalConflictError } from '../storage/local-files.js';
import {                       patchControlState, updatePersistedControl } from '../control-state.js';
import {                                                 parseControlEdit } from './control-edit.js';
import { controlStatus } from './control-status.js';
                                                        
                                                                
                                                                   

             
           
     
               
                         
                             
                         
                        
      

function stale()          {
  return { ok: false, code: 'stale', persisted: false, detail: '状态已被其他窗口或 CLI 修改，请刷新后重试' };
}

function prepareDriver(
  driver                                ,
  edit           ,
  host          ,
  settings              ,
)                                            {
  const { patch, budget } = edit;
  if (budget && !driver) return { ok: false, code: 'no-driver', detail: '当前没有活动会话驱动器' };
  const legacy = isLegacyModeId(patch.mode) ? resolveLegacyMode(patch.mode) : undefined;
  // Modern profiles include the transport and prompt. They apply to new sessions.
  // Explicit channel/tier edits keep their existing next-task boundary.
  const channel = patch.channel ?? legacy?.channel;
  const tier = patch.tier ?? legacy?.tier;
  const plan = channel && driver?.prepareChannel(channel);
  if (plan && !plan.ok) return plan;
  const requested = channel ?? getAgentMode(patch.mode)?.channel;
  const forced = host.config.codeChannelSource;
  if (!plan && requested === 'code' && forced !== 'preset' && forced !== 'bridge' && !settings.codeSourceProbe()) {
    return { ok: false, code: 'code-unavailable', detail: '未检测到 PTC 预设或 ptcRuntime' };
  }
  return {
    ok: true,
    apply() {
      if (!driver) return;
      plan?.apply();
      if (tier) driver.setTier(tier);
      if (patch.limits || budget) {
        driver.setLimits(mergeLimits(budget, patch.limits), { replace: patch.limitsReplace });
      }
    },
  };
}

/** A read obtains one revision for both the displayed fields and updatedAt.
 * In-memory edits are a last resort for an unavailable local backend. */
export function runtimeControl(host          , settings              , drivers                ) {
  const { stateRoot, warning } = host;
  let volatile                             ;
  let degradedSidecar = false;
  let first = true;
  function read() {
    const warn = first ? warning : undefined;
    first = false;
    const persisted = readPersistedControl(stateRoot, warn);
    const snapshot = volatile && volatile.updatedAt === persisted.updatedAt ? volatile : persisted;
    const control = resolveControlState(settings.explicit, stateRoot, warn, snapshot);
    return { persisted, control };
  }

  function applyControlPatch(input             , options                                        = {})         {
    const { control, persisted } = read();
    const { expectedUpdatedAt } = options;
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (persisted.updatedAt ?? null)) return stale();
    const edit = parseControlEdit(input, control);
    if (!edit.ok) return edit;
    const plan = prepareDriver(drivers.current, edit, host, settings);
    if (!plan.ok) return plan;

    const { patch } = edit;
    let saved = persisted;
    if (Object.keys(patch).length) {
      try {
        // Recheck the revision under the OS lock. No driver change has been queued.
        saved = updatePersistedControl(patch, { stateDir: stateRoot, expectedUpdatedAt });
        volatile = undefined;
      } catch (error) {
        if (error instanceof LocalConflictError) return stale();
        if (error instanceof RangeError) return { ok: false, code: 'invalid-limit', detail: error.message };
        warning(`控制栏写入失败：${persisted.file}`, error);
        // A conditional write may never fall back to an unverified mutation.
        if (expectedUpdatedAt !== undefined) return { ok: false, code: 'write-failed', detail: detailString(error) };
        const state = patchControlState(volatile?.state ?? persisted.state, patch);
        volatile = saved = { ...persisted, found: true, state, limits: state.limits ?? {} };
      }
    }
    plan.apply();
    if (edit.legacy) warning(`setMode("${patch.mode}") 已映射为 ${saved.state.channel}/${saved.state.tier}`);
    if (!degradedSidecar && (patch.channel || patch.tier || patch.mode)) {
      const current = resolveControlState(settings.explicit, stateRoot, undefined, saved);
      markTakeover(`${current.channel}/${current.tier}`, 'stream-agent');
    }
    return {
      ok: true,
      persisted: saved !== volatile,
      ...(edit.legacy ? { aliased: true } : {}),
      ...(patch.limits ? { accepted: saved.limits, ignored: [] } : {}),
    };
  }

  const service = {
    status() {
      const { control, persisted } = read();
      const status = controlStatus(host, settings, control, persisted, drivers.current, degradedSidecar);
      if (!drivers.current && drivers.lastContext) status.lastContext = drivers.lastContext;
      return status;
    },
    applyControlPatch,
    setChannel: (channel        ) => applyControlPatch({ channel }),
    setTier: (tier        ) => applyControlPatch({ tier }),
    setMode: (mode        ) => applyControlPatch({ mode }),
    setLang: (lang        ) => applyControlPatch({ lang }),
    setBudget: (budget                       ) => applyControlPatch({ budget }),
    setSwitches: ({ contextFold, contextRaw }             ) => applyControlPatch({ contextFold, contextRaw }),
    setLimits(limits         , options                        = {}) {
      const result = applyControlPatch({ limits, limitsReplace: options.replace });
      return result.ok ? result : { ...result, accepted: {}, ignored: result.ignored ?? [], persisted: false };
    },
  };

  return {
    service,
    current: () => read().control,
    setSidecar: (degraded         ) => {
      degradedSidecar = degraded;
    },
  };
}
