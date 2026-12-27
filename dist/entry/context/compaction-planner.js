import { evidenceLines, evidenceSummary } from '../../kernel/attention.js';
import {
  auditRequirementRetention,
  chooseCutStrategy,
  parseObservationHead,
  pinnedRequirementsBlock,
  planObservationMasking,
  planTokenFloor,
                    
                            
} from '../../kernel/compaction-governance.js';
import { planCompactionPrefix } from '../../kernel/compaction.js';
import { dependencyHints,                     } from '../../kernel/progress.js';
import { contextRebasedLine,                    } from '../../kernel/render.js';
                                                             
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                          
                                                            
                                                                                     
                                                       
import {
  contentTokenWeight,
  estimatePromptTokens,
  messageTokenWeight,
  promptContentTokens,
} from '../request-messages.js';
import { WRITE_BODY_COMMANDS } from '../tool-results.js';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
                                                                                   

// Compare the cost of rewriting observation blocks with replacing an older prefix.
// A selected plan is only a proposal. It contains no archive writes or history mutations.
                                                                                 
                                                                      
                                                                      

                        
                              
                                  
                                    
                             
                                       
                                  
                                     
                                  
 

export class CompactionPlanner {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  select(window                  , trigger                   ) {
    const { governance, targetEstimateTokens, highEstimate, underHardPressure } = window;
    const mask = this.#mask(window, trigger);
    const fits =
      mask !== undefined &&
      mask.projected <= Math.min(highEstimate - 1, Math.max(targetEstimateTokens, highEstimate * 0.62));
    if (mask && (mask.projected <= targetEstimateTokens || (fits && governance.cutStrategy === 'tail-retire')))
      return mask;

    const { keepFloor, floorBudgetTokens } = this.#floor(window);
    const droppable = this.#deps.settings.renderer.appendBlockCount - keepFloor;
    const head = droppable > 0 ? this.#head(window, trigger, droppable, floorBudgetTokens) : undefined;
    if (!head || head.kind === 'skip') {
      if (mask && (fits || underHardPressure)) return mask;
      this.#skipped(window, keepFloor, head?.plan);
      return;
    }
    if (mask && this.#preferMask(window, mask, fits, head.deterministicProjection)) return mask;
    return head;
  }

  #preferMask(
    window                  ,
    mask                                              ,
    fits         ,
    projected        ,
  )          {
    const { estimated, highEstimate, underHardPressure, stable, toolsChars, completedSteps } = window;
    if (projected >= highEstimate) return fits || (underHardPressure && mask.projected < projected);
    if (!fits) return false;
    const choice = this.#chooseCut(
      [
        {
          strategy: 'head-drop',
          savedTokens: estimated - projected,
          rewriteTokens: Math.max(0, projected - estimatePromptTokens(stable.slice(0, 1), toolsChars)),
        },
        { strategy: 'tail-retire', savedTokens: estimated - mask.projected, rewriteTokens: mask.rewriteTokens },
      ],
      completedSteps,
    );
    return choice.strategy === 'tail-retire';
  }

  #skipped(window                  , keepFloor        , plan                                           )       {
    const { settings, pressure, journal, timeline } = this.#deps;
    const { turn, estimated, maxInput, decision } = window;
    const totalBlocks = settings.renderer.appendBlockCount;
    pressure.clearOverflowPending();
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'compaction-skipped',
      detail: plan
        ? '压缩候选无法减少完整请求的上下文'
        : `${decision.reason}，但可压缩块为 0（keepFloor=${keepFloor} ≥ 总块数 ${totalBlocks}）——不压缩，照常发送`,
    });
    // No rebase took place. Report once without increasing the no-progress streak.
    if (timeline.compactionNoProgressLogged) return;
    timeline.compactionNoProgressLogged = true;
    journal.write('plugin:tf-agent/fault', {
      fault: 'compaction-no-progress',
      turn,
      estimated,
      ...(plan
        ? {
            reason: 'projection-not-smaller',
            projected: Number.isFinite(plan.projected) ? plan.projected : estimated,
            droppableBlocks: totalBlocks - keepFloor,
            droppedBlocks: plan.dropCount,
          }
        : {
            reason: 'no-droppable-blocks',
            maxInputTokens: maxInput,
            keepFloor,
            totalBlocks,
            highWater: decision.highWater,
            lowWater: decision.lowWater,
            compactionCount: timeline.compactionCount,
          }),
    });
  }

  #head(window                  , trigger                   , droppable        , floorBudgetTokens        ) {
    const { governance, stable, pendingTail, estimated } = window;
    const appendMessages = stable.slice(1);
    const preserveIndices = new Set        ();
    if (governance.enabled) {
      for (const [index, message] of appendMessages.entries()) {
        if (trigger.isPinnedTaskBlock(message, index)) preserveIndices.add(index);
      }
    }
    const rebasedLine = contextRebasedLine('压缩');
    const fixedMessages = [stable[0] , { role: 'user'         , content: rebasedLine }, ...pendingTail];
    const candidates = appendMessages.slice(0, droppable);
    // Governance compares complete requests. The opt-out path predates the
    // net-benefit gate: a marginal cut can age retained observations and
    // retire their bodies at this boundary. Measure actual progress after it.
    const legacyReserve = governance.enabled ? 0 : promptContentTokens(appendMessages.slice(droppable));
    const plan = this.#prefix(
      window,
      trigger,
      candidates,
      preserveIndices,
      [...fixedMessages, ...appendMessages],
      legacyReserve,
    );
    const { dropCount } = plan;
    if (dropCount === 0 || plan.projected >= estimated + legacyReserve) return { kind: 'skip'         , plan };
    const archivedIndices = candidates
      .slice(0, dropCount)
      .flatMap((_, index) => (preserveIndices.has(index) ? [] : [index]));
    const { projectSummary, auditedSummary } = this.#summaryTools(
      window,
      appendMessages,
      fixedMessages,
      preserveIndices,
      archivedIndices,
    );
    const finalSummaryText = auditedSummary(plan.summaryText);
    const deterministicProjection = projectSummary(finalSummaryText);
    return {
      kind: 'head'         ,
      floorBudgetTokens,
      droppable,
      appendMessages,
      preserveIndices,
      rebasedLine,
      plan,
      dropCount,
      archivedIndices,
      projectSummary,
      auditedSummary,
      finalSummaryText,
      deterministicProjection,
    };
  }

  #prefix(
    window                  ,
    trigger                   ,
    candidates                          ,
    preserveIndices                     ,
    all                          ,
    legacyReserve        ,
  ) {
    const { governance, compactOptions, toolsChars, targetEstimateTokens, focus } = window;
    // The total includes the retained floor. A removed native exchange also
    // releases its replay metadata, even if its visible text is very short.
    if (!governance.enabled)
      return planCompactionPrefix({
        items: candidates.map(message => trigger.compactItemFor(message)),
        blocks: candidates.map(m => ({ content: m.content, tokens: messageTokenWeight(m) })),
        preserveIndices,
        options: compactOptions,
        totalTokens: promptContentTokens(all),
        extraTokens: Math.ceil(toolsChars / 4),
        // In the legacy protocol the cut target excludes the protected suffix.
        target: targetEstimateTokens + legacyReserve,
        measure: contentTokenWeight,
      });
    const charCap = compactOptions.maxSummaryChars || 32000;
    const reserve = Math.max(96, Math.min(charCap, Math.floor(targetEstimateTokens * 0.26)));
    let remaining = promptContentTokens(all) + Math.ceil(toolsChars / 4);
    let dropCount = 0;
    const items = [];
    for (const [i, block] of candidates.entries()) {
      if (preserveIndices.has(i)) continue;
      remaining -= messageTokenWeight(block);
      dropCount = i + 1;
      items.push(trigger.compactItemFor(block));
      if (remaining + reserve <= targetEstimateTokens) break;
    }
    const budget = Math.max(96, Math.min(reserve, Math.floor(targetEstimateTokens - remaining + 1e-8)));
    const summaryText = evidenceSummary(items, focus, charCap, budget, contentTokenWeight);
    return { dropCount, summaryText, projected: Math.ceil(remaining + contentTokenWeight(summaryText) - 1e-8) };
  }

  #floor(window                  ) {
    const { settings, timeline } = this.#deps;
    const { governance, stable, targetEstimateTokens, pendingTail, toolsChars, decision, maxInput } = window;
    let keepFloor = Math.max(timeline.segmentKeepFrom, settings.values.keepRecent);
    let floorBudgetTokens = 0;
    if (governance.enabled) {
      // P0-2：地板按 token 预算（不再只按条数）——keepRecent 仍作条数上限；
      // 预算 = clamp(0.5×lowWater×maxInput, floorMin, floorMax)（缺省 8k–32k）。
      const appendMessagesForFloor = stable.slice(1);
      const tailBudget = Math.max(
        0,
        Math.floor((targetEstimateTokens - estimatePromptTokens([stable[0] , ...pendingTail], toolsChars)) * 0.6),
      );
      const floorPlan = planTokenFloor({
        messageTokens: appendMessagesForFloor.map(m => estimatePromptTokens([m])),
        keepRecentMessages: settings.values.keepRecent,
        lowWater: decision.lowWater,
        maxInputTokens: maxInput,
        minFloorTokens: Math.min(tailBudget, governance.floorMinTokens),
        maxFloorTokens: Math.min(tailBudget, governance.floorMaxTokens),
      });
      keepFloor = floorPlan.floorMessages;
      floorBudgetTokens = floorPlan.floorTokens;
    }
    return { keepFloor, floorBudgetTokens };
  }

  #mask(window                  , trigger                   ) {
    const {
      governance,
      stable,
      pendingTail,
      toolsChars,
      estimated,
      targetEstimateTokens,
      focus,
      underHardPressure,
      minGain,
    } = window;
    const appendForMask = stable.slice(1);
    if (
      !governance.enabled ||
      !governance.stage1Mask ||
      governance.cutStrategy === 'head-drop' ||
      !appendForMask.length
    )
      return;
    const proposed = planObservationMasking(
      appendForMask.map((message, index) => ({
        content: trigger.isPinnedTaskBlock(message, index) ? '' : message.content,
        blocksAgo: appendForMask.length - 1 - index,
        referenced: this.#blockWasReferenced(message.content),
      })),
      {
        maskMinTokens: governance.maskMinTokens,
        retireTokens: governance.retireTokens,
        retireAfterBlocks: governance.retireAfterBlocks,
      },
    );
    const marker = contextRebasedLine('Stage-1 掩码（零模型）');
    // Prefer older observations. Keep the most recent result unless the window is full.
    const rewrites                       = Array.from({ length: appendForMask.length }, () => null);
    const maskPlan = { rewrites, maskedBlocks: 0, retiredBlocks: 0, savedChars: 0 };
    let gain = 0;
    const requiredGain = Math.max(minGain, estimated - targetEstimateTokens) + contentTokenWeight(marker);
    // Preserve the most recent result while a cheaper cut exists.
    for (let index = 0; index < rewrites.length - (underHardPressure ? 0 : 1) && gain < requiredGain; index++) {
      let replacement = proposed.rewrites[index];
      if (replacement === null || replacement === undefined) continue;
      const original = appendForMask[index] .content;
      const evidence = evidenceLines(original, focus, 3, 170).filter(
        line => !replacement .includes(line.slice(line.indexOf(' ') + 1)),
      );
      if (evidence.length) replacement += '\n' + evidence.join('\n');
      const saved = messageTokenWeight(appendForMask[index] ) - contentTokenWeight(replacement);
      if (saved <= 0) continue;
      rewrites[index] = replacement;
      gain += saved;
      maskPlan.maskedBlocks += 1;
      maskPlan.retiredBlocks += Number(replacement.startsWith('[retired tool-result'));
      maskPlan.savedChars += original.length - replacement.length;
    }
    if (!maskPlan.maskedBlocks) return;
    const projectedAfterMask = estimatePromptTokens(
      [
        stable[0] ,
        ...appendForMask.map((message, i) =>
          rewrites[i] == null ? message : { role: message.role, content: rewrites[i] },
        ),
        { role: 'user', content: marker },
        ...pendingTail,
      ],
      toolsChars,
    );
    const firstRewrite = rewrites.findIndex(entry => entry !== null);
    const reusedTokens = estimatePromptTokens(stable.slice(0, 1 + firstRewrite), toolsChars);
    const rewriteTokens = Math.max(0, projectedAfterMask - reusedTokens);
    if (estimated - projectedAfterMask < (underHardPressure ? 1 : minGain)) return;
    return { kind: 'mask'         , maskPlan, marker, appendForMask, projected: projectedAfterMask, rewriteTokens };
  }

  #summaryTools(
    window                  ,
    appendMessages                          ,
    fixedMessages                          ,
    preserveIndices             ,
    archivedIndices          ,
  ) {
    const { settings } = this.#deps;
    const { governance, toolsChars, targetEstimateTokens } = window;
    const archivedSet = new Set(archivedIndices);
    const retainedMessages = appendMessages.filter((_, index) => !archivedSet.has(index));
    const projectSummary = (summary        )         =>
      estimatePromptTokens([...fixedMessages, ...retainedMessages, { role: 'user', content: summary }], toolsChars);
    const dependencyIndex =
      governance.enabled && settings.source.dependencyRecall !== false && !settings.values.contextRaw
        ? this.#dependencyIndex()
        : '';
    const auditedSummary = (summary        )         => {
      if (summary && dependencyIndex && projectSummary(summary + '\n' + dependencyIndex) <= targetEstimateTokens) {
        summary += '\n' + dependencyIndex;
      }
      if (!governance.enabled || !governance.requirementAudit || summary === '') return summary;
      const pinnedText = [...preserveIndices].map(index => appendMessages[index] .content);
      const audit = auditRequirementRetention([summary, ...pinnedText].join('\n'), this.#retentionRequirements());
      const pin = pinnedRequirementsBlock(audit.missing, Number.POSITIVE_INFINITY);
      return pin === null ? summary : pin + '\n' + summary;
    };
    return { projectSummary, auditedSummary };
  }

  #blockWasReferenced(content        )          {
    const { timeline } = this.#deps;
    if (timeline.peekedHandles.size === 0) return false;
    const parsed = parseObservationHead(content);
    return parsed !== null && parsed.handle !== '' && timeline.peekedHandles.has(parsed.handle);
  }

  /** P1-1：切点评定（剩余步数 × 省下 token − 重写 token 单价）。 */
  #chooseCut(
    candidates                ,
    completedSteps        ,
  )                                                                      {
    const { settings } = this.#deps;
    const maxSteps = settings.effectiveLimits().maxSteps;
    const remaining = maxSteps > 0 ? Math.max(1, maxSteps - completedSteps) : 10;
    return chooseCutStrategy(candidates, { remainingSteps: remaining });
  }

  #dependencyIndex()         {
    const { env, settings, memory, dispatch, bindings } = this.#deps;
    const files = new Map                        ();
    // Cap failed lookups too. Partial or stale reads must not turn a compaction
    // into an unbounded walk over every earlier file observation.
    let inspected = 0;
    for (const id of [...memory.taskCommandIds].reverse()) {
      if (files.size >= 24 || inspected >= 48) break;
      const rec = dispatch.commands.get(id);
      if (rec?.status !== 'ok' || !rec.handle || (rec.cmd.name !== 'tf-read' && !WRITE_BODY_COMMANDS.has(rec.cmd.name)))
        continue;
      const binding = settings.obs.fileBindingOf(rec.handle);
      if (!binding?.sha16 || binding.size > 262144) continue;
      inspected++;
      const path = relative(env.files.root, binding.path).replaceAll('\\', '/');
      if (files.has(path) || !/\.(?:[cm]?[jt]sx?|py)$/.test(path) || bindings.staleGuard(rec.handle)) continue;
      const text = settings.obs.contentOf(rec.handle);
      if (!text || createHash('sha256').update(text).digest('hex').slice(0, 16) !== binding.sha16) continue;
      files.set(path, { path, text, handle: rec.handle });
    }
    return dependencyHints([...files.values()].reverse());
  }

  /** 只审计清单在压缩后的可见性。 */
  #retentionRequirements()                         {
    const { memory } = this.#deps;
    const out                         = [];
    if (memory.plan !== null) {
      for (const [id, item] of memory.plan.items) {
        out.push({ id, kind: 'plan', text: item.text });
      }
    }
    return out;
  }
}
