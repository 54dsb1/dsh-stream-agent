import test from 'node:test';
import assert from 'node:assert/strict';
import { BudgetReplay } from '../scripts/replay-budget.mjs';

const request = (step, output, extra={})=>[
  {type:'step/start',data:{step}},
  {type:'plugin:tf-agent/step',data:{step,request:step,requestUsage:{outputTokens:output},
    finish:'stop',commandCount:0,reasoningChars:0,maxInputTokens:1_000_000,...extra}},
];
const usage = (ts, count)=>({model:'deepseek-v4.1-flash',status:200,ts,completion_tokens:count,reasoning_tokens:count-50});
const prices = {stream:{cost:8},std:{cost:10}};

test('reports measured usage without simulating phase limits',()=>{
  const replay=new BudgetReplay();
  replay.record({},[...request(1,5100),...request(2,7000)],[],[usage(1,5100),usage(2,7000)]);
  const x = replay.summary(prices);
  assert.equal(x.measured.outputTokens,12100);
  assert.deepEqual(x.measured.limits,{provider:2});
  assert.ok(!('simulated' in x));
});
test('replay rejects misaligned proxy usage and never emits captured text',()=>{
  const replay=new BudgetReplay();
  const secret='PRIVATE_SAMPLE'.repeat(800);
  const records=[...request(1,5200,{reasoningChars:secret.length,budgetPhase:'loop',budgetReduced:true,finish:'max-tokens'}),
    {type:'assistant/message',data:{step:1,message:{content:[{type:'reasoning',text:secret}]}}}];
  assert.throws(()=>replay.record({rid:'task'},records,[],[usage(1,400)]),/misaligned/);
  replay.record({rid:'task'},records,[],[usage(1,5200)]);
  const x=replay.summary(prices);
  assert.equal(x.measured.reported,1);
  assert.equal(x.measured.reducedAtLimit,1);
  assert.equal(x.diagnostics.repetitive,1);
  assert.equal(JSON.stringify(x).includes('PRIVATE_SAMPLE'),false);
});
