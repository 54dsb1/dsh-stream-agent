import {test} from 'node:test';
import assert from 'node:assert/strict';
import {splitUsage} from '../eval/tools/cache-breakdown.mjs';

const bill = (ts, prompt_tokens, prompt_cache_hit_tokens) =>
  ({ts, status:200, prompt_tokens, prompt_cache_hit_tokens, completion_tokens:10});

test('cache accounting allows reuse beyond the preceding prompt and shrinking inputs', () => {
  const result = splitUsage([bill(2,170,105),bill(1,100,60),{status:429},bill(3,90,80)]);
  assert.deepEqual(result, {requests:3,non200:1,firstInput:100,firstMiss:40,growth:-10,
    shortfall:90,beyond:5,beyondCount:1,residual:85,input:360,hit:245,miss:115,output:30});
});

test('missing receipts and invalid counters cannot become zero cost', () => {
  for (const batch of [[], [{status:502}], [bill(1,10,undefined)], [bill(1,10,11)], [bill(1,-1,0)]])
    assert.throws(() => splitUsage(batch));
  assert.equal(splitUsage([bill(1,12,0)]).miss,12);
});
