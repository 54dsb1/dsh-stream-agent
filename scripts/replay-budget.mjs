// Aggregate recorded usage only. Offline replay never executes commands or predicts token caps.
import assert from 'node:assert/strict';
import { repetitiveReasoning } from '../dist/kernel/progress.js';

const increment = (histogram, key) => { histogram[key] = (histogram[key] ?? 0) + 1; };

export class BudgetReplay {
  measured = {requests:0, reported:0, reduced:0, reducedAtLimit:0, repetitive:0, limits:{}, outputTokens:0};
  diagnostics = {repetitive:0};

  record(_task, records, _events, calls) {
    const steps = [];
    let current;
    for (const row of records) {
      if (row.type === 'step/start') {
        current = {index:row.data.step, thoughts:[]};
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
      if (row.type === 'plugin:tf-agent/step' && row.data.request != null) {
        assert.ok(!current.request, 'duplicate step request');
        current.request = row.data;
      }
    }
    const requests = calls.filter(v=>v.status===200 && Number.isFinite(v.completion_tokens)).sort((a,b)=>a.ts-b.ts);
    assert.equal(steps.length,requests.length,'request count mismatch');
    const m = this.measured;
    for (const [i,q] of steps.entries()) {
      const row = q.request, v = requests[i], tokens = v.completion_tokens;
      assert.equal(q.index,row.step);
      assert.equal(row.requestUsage.outputTokens,tokens,'misaligned usage');
      m.requests++;
      increment(m.limits, row.requestedMaxTokens || 'provider');
      m.outputTokens += tokens;
      if (row.budgetPhase) m.reported++;
      if (row.budgetReduced) m.reduced++;
      if (row.budgetReduced && row.finish==='max-tokens') m.reducedAtLimit++;
      if (row.reasoningRepetitive) m.repetitive++;
      if (repetitiveReasoning(q.thoughts.join(''))) this.diagnostics.repetitive++;
    }
  }

  summary(counts) {
    const base=counts.stream.cost, standard=counts.std.cost;
    return {measured:this.measured, diagnostics:this.diagnostics,
      measuredDiscount: standard > 0 ? 1 - base / standard : null};
  }
}
