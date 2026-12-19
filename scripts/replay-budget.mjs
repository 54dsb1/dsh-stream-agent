// Offline event replay for scripts/audit-full110.mjs --budget. The next-step
// decision uses only earlier receipts. No commands or prompts are executed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TaskProgress, repetitiveReasoning, failedSuite } from '../dist/kernel/progress.js';

const increment = (histogram, key) => { histogram[key] = (histogram[key] ?? 0) + 1; };
const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const isProgress = c => c.status === 'ok' && (
  /^tf-(write|edit|append|revert|mv|rm|mkdir)$/.test(c.name)
  || (!/^tf-(final|plan|ask|peek|history)$/.test(c.name) && c.infoGain === 'full'));

export class BudgetReplay {
  measured = {requests:0, reported:0, reduced:0, reducedAtLimit:0, repetitive:0, limits:{}, phases:{}, reasons:{}};
  legacy = {atLeast4096:0, withProgress:0, candidates:0, adjacent:0, oneHitWouldClip:0};
  simulated = {phases:{}, reasons:{}, targets:0, reduced:0, clipped:0, clippedOnPassedTasks:0,
    excessTokens:0, excessOnPassedTasks:0, excessReasoningTokens:0, targetReasoningTokens:0, targetOverhang:0, hintsChars:0};
  diagnostics = {differentCommandCounts:0, unmatchedThoughtLengths:0, repetitive:0,
    longStepsWithDifferentCommandCounts:0, noRequestAfterCandidate:0};
  tasks = new Set();

  record(task, records, events, calls) {
    const steps = [];
    let current;
    for (const row of records) {
      if (row.type === 'step/start') {
        current = {index:row.data.step, commands:[], thoughts:[], faults:new Set()};
        steps.push(current);
      }
      if (!current) continue;
      // events.jsonl clips long thinking events around 8k characters.
      if (row.type === 'assistant/message' && row.data.step === current.index) {
        const parts = row.data.message?.content;
        if (Array.isArray(parts)) for (const part of parts) {
          if (part.type === 'reasoning' && typeof part.text === 'string') current.thoughts.push(part.text);
        }
      }
      if (row.type === 'plugin:tf-agent/command') current.commands.push(row.data);
      if (row.type === 'plugin:tf-agent/fault') current.faults.add(row.data.fault);
      if (row.type === 'plugin:tf-agent/step' && row.data.request != null) {
        assert.ok(!current.request, 'duplicate step request');
        current.request = row.data;
      }
    }
    const requests = calls.filter(v=>v.status===200 && Number.isFinite(v.completion_tokens)).sort((a,b)=>a.ts-b.ts);
    const inputs = new Map(events.filter(t=>t.type==='tool_call').map(t=>[t.callId,t.input]));
    const results = new Map(events.filter(t=>t.type==='tool_result').map(t=>[t.callId,t.result]));
    assert.equal(steps.length,requests.length,'request count mismatch');
    const policy = new TaskProgress();
    policy.start('archive',''); // One independent driver per archived run.
    const {measured:m, legacy:l, simulated:s, diagnostics:d} = this;
    let previousCandidate = false, recovering = false;
    for (const [i,q] of steps.entries()) {
      const row = q.request, v = requests[i], tokens = v.completion_tokens;
      assert.equal(q.index,row.step);
      assert.equal(row.requestUsage.outputTokens,tokens,'misaligned usage');
      assert.ok(/(?:^|\/)deepseek-v4\.1-flash$/i.test(v.model),'unexpected model');
      m.requests++;
      increment(m.limits,row.requestedMaxTokens);
      increment(m.phases,row.budgetPhase ?? 'unreported');
      increment(m.reasons,row.budgetReason ?? 'unreported');
      if (row.budgetPhase) m.reported++;
      if (row.budgetReduced) m.reduced++;
      if (row.budgetReduced && row.finish==='max-tokens') m.reducedAtLimit++;
      if (row.reasoningRepetitive) m.repetitive++;
      const plan = policy.decide(24576, recovering ? 'recovery' : '');
      increment(s.phases,plan.phase);
      increment(s.reasons,plan.reason);
      if (plan.hint) s.hintsChars += plan.hint.length;
      if (plan.reasoningTarget) {
        s.targets++;
        s.targetReasoningTokens += v.reasoning_tokens || 0;
        s.targetOverhang += Math.max(0, (v.reasoning_tokens || 0)-plan.reasoningTarget);
      }
      if (plan.maxTokens < plan.base) {
        s.reduced++;
        this.tasks.add(task.rid);
      }
      const excess = Math.max(0, tokens-plan.maxTokens);
      if (excess) {
        s.clipped++;
        s.excessTokens += excess;
        s.excessReasoningTokens += Math.max(0, (v.reasoning_tokens || 0)-plan.maxTokens);
        if (task.pass) { s.clippedOnPassedTasks++; s.excessOnPassedTasks += excess; }
      }
      const progress = row.nativeCalls > 0 || q.commands.some(isProgress);
      const long = tokens >= 4096 && row.finish === 'stop';
      const different = row.commandCount !== q.commands.length;
      if (different) d.differentCommandCounts++;
      if (long && different) d.longStepsWithDifferentCommandCounts++;
      if (long) l.atLeast4096++;
      if (long && progress) l.withProgress++;
      if (previousCandidate && tokens > 16384) l.oneHitWouldClip++;
      if (long && !progress) {
        l.candidates++;
        if (previousCandidate) l.adjacent++;
        if (!steps[i+1]) d.noRequestAfterCandidate++;
      }
      previousCandidate = long && !progress;
      const reasoning = q.thoughts.join('');
      const matched = reasoning.length === row.reasoningChars;
      if (!matched) d.unmatchedThoughtLengths++;
      const repetitive = matched && repetitiveReasoning(reasoning);
      if (repetitive) d.repetitive++;
      const has = key=>q.faults.has(key);
      const evidence = {
        failed: q.commands.some(c=>c.status!=='ok') || has('shell-execution-failed'),
        silent: !!row.reasoningChars && !progress && (has('reasoning-only-continue')
          || (!row.commandCount && (has('fake-write-receipt') || row.proseChars===0 || (has('delivery-file-reminder') && row.proseChars<=4)))),
        observed: !different && progress && !row.nativeCalls && q.commands.length>0
          && q.commands.every(c=>/^(?:tf-bash|tf-read|tf-stat|tf-grep|tf-glob)$/.test(c.name)),
        reasoningChars:row.reasoningChars, repetitive, truncated:has('output-truncated'),
      };
      if (q.commands.some(c=>/^tf-(write|edit|append)$/.test(c.name) && c.status==='ok')) recovering=false;
      if (evidence.truncated) recovering=true;
      // The archive lacks current workspace state. Never infer a verified
      // delivery from a shell exit. Exact duplicate observations are proxies.
      if (q.commands.length === 1 && !different && !row.nativeCalls) {
        const c = q.commands[0], args = inputs.get(c.cmdId), result = results.get(c.cmdId);
        if (args && result && /^tf-(bash|read|grep|glob|stat)$/.test(c.name)) {
          const key = fingerprint([c.name,{...args,description:undefined},result]);
          if (c.status==='failed' || (c.name==='tf-bash' && failedSuite(args.command||'', String(result)))) evidence.failure = key;
          if (!evidence.failed && c.name!=='tf-bash' && c.infoGain==='full') evidence.read = key;
        }
      }
      // A would-be cut protects later calls in this trace. We cannot predict
      // replacement output, regenerated commands, costs of new calls or scores.
      policy.observe(excess ? 'max-tokens' : row.finish, tokens, progress, evidence);
      if (has('deliverable-run-nudge') || has('post-test-mutation-nudge')) policy.focus('verify');
      else if (has('script-run-nudge') || has('delivery-wrapup-reminder') || has('test-file-run-nudge')) policy.focus('run');
    }
  }

  summary(counts) {
    const base=counts.stream.cost, standard=counts.std.cost;
    const rate = 8/1e6;
    const gross = this.simulated.excessTokens*rate;
    const goals = [0.20,0.25].map(discount=>{
      const ceiling = standard*(1-discount);
      return {discount,ceiling,additionalOutputTokensAtFixedInput:Math.ceil((base-ceiling)/rate)};
    });
    return {measured:this.measured, legacy:this.legacy, diagnostics:this.diagnostics,
      simulated:{...this.simulated, affectedTasks:this.tasks.size, grossExcessCost:gross,
        grossDiscountIgnoringRecoveryAndHintCost:1-(base-gross)/standard},
      measuredDiscount:1-base/standard,
      goals, caveat:'Frozen trace only. Full input, output, workspace success and retry costs must be remeasured. Soft targets and hard caps overlap.'};
  }
}
