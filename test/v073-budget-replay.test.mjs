import test from 'node:test';
import assert from 'node:assert/strict';
import { BudgetReplay } from '../scripts/replay-budget.mjs';

const request = (step, output, extra={})=>[
  {type:'step/start',data:{step}},
  {type:'plugin:tf-agent/step',data:{step,request:step,requestUsage:{outputTokens:output},
    finish:'stop',commandCount:0,reasoningChars:0,requestedMaxTokens:24576,...extra}},
];
const usage = (ts, count)=>({model:'deepseek-v4.1-flash',status:200,ts,completion_tokens:count,reasoning_tokens:count-50});
const prices = {stream:{cost:8},std:{cost:10}};

test('replay separates recorded limits from causal next-step decisions and protects after a would-be clip',()=>{
  const replay=new BudgetReplay();
  const records=[
    ...request(1,5100,{commandCount:1}),
    {type:'plugin:tf-agent/command',data:{name:'tf-write',status:'ok'}},
    {type:'plugin:tf-agent/fault',data:{fault:'deliverable-run-nudge'}},
    ...request(2,7000),
    {type:'plugin:tf-agent/fault',data:{fault:'script-run-nudge'}},
    ...request(3,9500),
  ];
  replay.record({rid:'task',pass:true},records,[],[usage(2,7000),usage(3,9500),usage(1,5100)]);
  const x=replay.summary(prices);
  assert.equal(x.measured.requests,3);
  assert.equal(x.measured.reduced,0);
  assert.equal(x.legacy.adjacent,1);
  assert.equal(x.simulated.reduced,1);
  assert.equal(x.simulated.excessTokens,1880);
  assert.equal(x.simulated.excessReasoningTokens,1830);
  assert.equal(x.simulated.clippedOnPassedTasks,1);
  assert.equal(x.simulated.reasons.truncated,1);
  assert.equal(x.goals[0].additionalOutputTokensAtFixedInput,0);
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
