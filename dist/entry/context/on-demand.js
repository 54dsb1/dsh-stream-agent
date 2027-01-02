                                                            
import { resolveRuntimeWindow } from '../compaction-runtime.js';
                                                                       
                                                            
import { contentTokenWeight } from '../request-messages.js';
                                                           

// Optional evidence is scoped to the current wire request. It must not be
// committed by the renderer, compacted into a summary or stored in the WAL.
export function remainingContext(settings                , used        , previousOverflow               )         {
  const { maxInput, highWaterTokens } = resolveRuntimeWindow({
    model: settings.values.model,
    configuredMaxInput: settings.effectiveLimits().maxInputTokens,
    highWater: settings.effectiveWatermarks().highWater,
    governance: settings.values.governance,
  });
  const ceiling = maxInput > 0 ? Math.min(highWaterTokens, maxInput) : Infinity;
  return Math.max(0, Math.min(1200, ceiling - used, (previousOverflow ?? Infinity) - used - 1));
}

export function selectBackground(
  budget        ,
  continuity                                                                  ,
  history                                        ,
  turn        ,
  step        ,
) {
  const messages                  = [];
  const sources           = [];
  let remaining = budget;
  function take(source        , variants                   , cap = remaining) {
    for (const content of variants) {
      if (!content) continue;
      const cost = Math.ceil(contentTokenWeight(content)) + 16;
      if (cost > Math.min(remaining, cap)) continue;
      messages.push({ role: 'user', content });
      sources.push(source);
      remaining -= cost;
      break;
    }
  }

  if (remaining > 16 && continuity) {
    const { changes, compactChanges, recovery, compactRecovery } = continuity.background();
    take('changes', [changes, compactChanges], 360);
    take('checkpoint', step === 1 ? [recovery, compactRecovery] : [compactRecovery], 720);
  }
  if (step === 1 && remaining >= 112) {
    const evidence = history.focusedHistory(turn, Math.min(240, remaining - 16));
    if (evidence) take('history', [evidence]);
  }
  if (remaining > 48 && continuity) take('memory', continuity.memoryOptions(), 480);
  return { messages, sources, reservedTokens: budget - remaining };
}
