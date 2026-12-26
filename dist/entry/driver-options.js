                                                                             
import { normalizeContentIdentityOptions } from '../kernel/content-identity.js';
import { normalizePrefetchOptions } from '../kernel/prefetch.js';
import { normalizeResultLifecycleOptions } from '../kernel/result-lifecycle.js';
import { normalizeResultStoreOptions } from '../kernel/result-store.js';
import { normalizeProjectionOptions, normalizeToolBatchOptions } from '../kernel/tool-batch.js';
import { normalizeToolIndexOptions } from '../kernel/tool-index.js';
import { normalizeTransientRetryOptions } from '../kernel/transient.js';
import { normalizeGovernanceOptions } from './compaction-runtime.js';
import { normalizeCodeLoopOptions } from './ptc-bridge.js';

                                 
                                      

function resolveNotes(raw         , warn      ) {
  const defaultKeep = 8;
  const scalar = raw === 'auto' || typeof raw === 'boolean' ? raw : undefined;
  const obj = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw                            : undefined;
  if (raw !== undefined && scalar === undefined && obj === undefined) {
    warn(`noteLog 必须是 'auto' | true | false | 对象，实际 ${String(raw)}；已按默认 'auto' 处理`);
  }
  // In auto mode neither capture nor prompt injection starts before the first compaction.
  function axis(value         )           {
    if (value === undefined) return scalar ?? 'auto';
    if (value === 'auto' || typeof value === 'boolean') return value;
    warn(`noteLog 轴取值必须是 'auto' | true | false，实际 ${String(value)}；已按 'auto' 处理`);
    return 'auto';
  }
  const capture = axis(obj?.capture);
  const section = axis(obj?.section);
  const keep = obj?.keepRecent;
  const valid = typeof keep === 'number' && Number.isInteger(keep) && keep >= 1;
  if (keep !== undefined && !valid) {
    warn(`noteLog.keepRecent 必须是 ≥ 1 的整数，实际 ${String(keep)}；已按默认 ${defaultKeep} 处理`);
  }
  return { enabled: scalar !== false && obj?.enabled !== false, capture, section, keepRecent: valid ? keep : defaultKeep };
}

/** Resolve per-driver features once. Each owning module defines its own validation and defaults. */
export function resolveDriverFeatures(config                    , onWarning                           ) {
  const warn       = message => onWarning?.(`[stream-loop] ${message}`);
  function checked   ({ options, warnings }                                             )    {
    for (const message of warnings) warn(message);
    return options;
  }
  return {
    resultStore: checked(normalizeResultStoreOptions(config.resultStore)),
    toolBatch: checked(normalizeToolBatchOptions(config.toolBatch)),
    projection: checked(normalizeProjectionOptions(config.projection)),
    speculativePrefetch: checked(normalizePrefetchOptions(config.speculativePrefetch)),
    resultLifecycle: checked(normalizeResultLifecycleOptions(config.resultLifecycle)),
    transientRetry: checked(normalizeTransientRetryOptions(config.transientRetry)),
    codeLoop: checked(normalizeCodeLoopOptions(config.codeLoop)),
    contentIdentity: checked(normalizeContentIdentityOptions(config.contentIdentity)),
    toolIndexing: checked(normalizeToolIndexOptions(config.toolIndexing)),
    branchPrewrite: { enabled: config.branchPrewrite?.enabled === true },
    noteLog: resolveNotes(config.noteLog, warn),
    governance: checked(normalizeGovernanceOptions(config.compactionGovernance, config.projectDir ?? process.cwd())),
    mergeBatchFeedback: config.mergeBatchFeedback === true,
    cacheAwareAssembly: config.cacheAwareAssembly !== false,
  };
}
