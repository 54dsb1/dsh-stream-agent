import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskProgress, repetitiveReasoning, passedSuite, suiteReceipt, dependencyHints } from '../../src/kernel/progress.ts';

test('expensive stalls lower one request, progress and truncation restore headroom',()=>{
  const p=new TaskProgress();
  p.start('a','code.py');
  p.observe('stop',5000,false);
  assert.equal(p.next(24576),24576);
  p.observe('stop',6000,true);
  p.observe('stop',5000,false);
  assert.equal(p.next(24576),24576);
  p.observe('stop',5000,false);
  assert.equal(p.next(24576),16384);
  p.observe('max-tokens',16384,false);
  p.observe('stop',5000,false); p.observe('stop',5000,false);
  assert.equal(p.next(24576),24576);
});

test('history is per family and route, ignores duplicate settlement and protects failed tasks',()=>{
  const p=new TaskProgress();
  for(let i=0;i<3;i++){
    p.start('a','main.ts');
    p.observe('stop',5000,false); p.observe('stop',5000,false);
    p.finish(true); p.finish(false);
  }
  p.start('b','main.ts'); assert.equal(p.strategy,'normal');
  p.start('a','book.xlsx'); assert.equal(p.strategy,'normal');
  p.start('a','other.py'); assert.equal(p.strategy,'early');
  p.observe('stop',4200,false); assert.equal(p.next(24576),16384);
  p.finish(false); p.start('a','other.py'); p.finish(false);
  p.start('a','other.py'); assert.equal(p.strategy,'protect');
});

test('only clear passing test summaries allow wrap-up hints',()=>{
  assert.ok(passedSuite('pytest -q','14 passed in 1.0s'));
  assert.ok(passedSuite('python .tf-tmp/check_dot.py','ALL OK'));
  assert.ok(passedSuite('python3 -u .tf-tmp/tf_test.py','SAME'));
  assert.ok(passedSuite('node node_modules/jest/bin/jest.js','Tests: 3 passed, 3 total'));
  assert.ok(!passedSuite('python .tf-tmp/check_dot.py','Traceback (most recent call last):\nAssertionError\nALL OK'));
  assert.ok(!passedSuite('python .tf-tmp/check_dot.py','python -c "print(1)"'));
  assert.ok(!passedSuite('echo .tf-tmp/check_dot.py','ALL OK'));
  assert.ok(passedSuite('node --test','ℹ pass 20\nℹ fail 0\nℹ skipped 0'));
  assert.ok(!passedSuite('echo pytest','2 passed'));
  assert.ok(!passedSuite('pytest || true','3 passed'));
  assert.ok(!passedSuite('pytest','2 passed, 1 failed'));
  assert.ok(!passedSuite('pytest','2 passed, 1 skipped'));
  assert.ok(!passedSuite('pytest','0 passed'));
  assert.ok(!passedSuite('pytest','[output truncated] 12 passed'));
});

test('dependency hints use observed imports, avoid ambiguous, external and unobserved files',()=>{
 const f=(path,text='')=>({path,text,handle:'obs:read:r1@v1'});
 const index=dependencyHints([f('lib/a.ts',"import { b } from './b';\nimport z from 'external';\nimport './c';"),
   f('lib/b.ts'),f('lib/c.js'),f('lib/c.ts'),f('external.ts'),f('pkg/api.py','from .core import x'),f('pkg/core.py')]);
 assert.match(index,/lib\/a.ts → lib\/b.ts/);
 assert.match(index,/pkg\/api.py → pkg\/core.py/);
 assert.doesNotMatch(index,/external|lib\/c|import x/);
 const rooted=dependencyHints([f('lib/a.py','import util'),f('lib/util.py'),f('util.py')]);
 assert.match(rooted,/lib\/a.py → util.py/);
 assert.equal(dependencyHints([f('lib/a.py','import util'),f('lib/util.py')]),'');
 assert.match(dependencyHints([f('a.ts',"import './b.js'"),f('b.ts')]),/a.ts → b.ts/);
 assert.equal(dependencyHints([f('a.ts',"import './b.js'"),f('b.ts'),f('b.js')]),'');
 assert.equal(dependencyHints([f('../x.js',"import './b'"),f('b.js')]),'');
});

test('phase scheduling reserves output for work and gives only one short follow-up', () => {
  const p = new TaskProgress();
  p.start('a','main.ts');
  p.observe('stop', 9300, true, {reasoningChars: 23111, repetitive: true});
  assert.equal(p.preview(24576).phase, 'focus');
  assert.equal(p.preview(24576).maxTokens, 24576);
  p.focus('verify');
  assert.equal(p.preview(24576).reasoningTarget, 512);
  assert.equal(p.next(24576), 5120);
  assert.equal(p.next(24576), 24576);
  p.observe('stop', 450, true);
  p.focus('run');
  assert.equal(p.decide(24576, 'explicit-thinking').maxTokens, 24576);
  p.observe('stop', 400, true);
  p.focus('run');
  assert.equal(p.next(24576), 8192);
  p.observe('stop', 4000, false, {silent:true});
  p.focus('verify');
  assert.equal(p.decide(24576).reason,'cooldown');
  p.observe('stop', 7000, true);
  p.focus('run');
  assert.equal(p.next(12000), 12000);
});

test('loop recognition needs a silent stall and respects progress, stops and missing usage', () => {
  const p = new TaskProgress();
  p.start('a','task');
  p.observe('stop', 8500, true, {repetitive:true});
  assert.equal(p.next(24576),24576);
  p.observe('stop', 8500, false, {silent:true});
  assert.equal(p.decide(24576).phase,'loop');
  p.observe('stop', 8500, false, {silent:true});
  assert.equal(p.next(24576),24576);
  for(const n of [2300,2100,2000]) p.observe('stop', n, false, {silent:true});
  assert.equal(p.next(24576),8192);
  p.observe('error', 8500, false, {silent:true});
  assert.equal(p.next(24576),24576);
  p.observe('stop', undefined, false, {silent:true});
  assert.equal(p.next(24576),24576);
  p.observe('stop', undefined, false, {silent:true,repetitive:true});
  assert.equal(p.next(24576),8192);
  p.observe('max-tokens', 8192, false);
  p.observe('stop', 1000, true);
  p.focus('verify');
  assert.equal(p.decide(24576).reason,'truncated');
});

test('identical receipts are consecutive, task-local and never suppress a failed repair', () => {
  const p = new TaskProgress();
  p.start('a','main.ts');
  const use = e => { p.observe('stop', 500, true, e); return p.decide(24576); };
  assert.equal(use({pass:'x'}).maxTokens,4096);
  assert.equal(use({pass:'x'}).maxTokens,3072);
  assert.equal(use({pass:'x'}).reason,'already-reminded');
  assert.equal(use({}).maxTokens,24576);
  assert.equal(use({pass:'x'}).phase,'verified');
  assert.equal(use({pass:'y'}).phase,'verified');
  assert.equal(use({failure:'a'}).phase,'repair');
  const retry=use({failure:'a'});
  assert.equal(retry.phase,'repeat-failure');
  assert.equal(retry.maxTokens,24576);
  assert.match(retry.hint,/更改输入/);
  assert.equal(use({read:'x'}).maxTokens,24576);
  assert.equal(use({read:'x'}).phase,'repeat-read');
  p.start('b','main.ts');
  assert.equal(use({read:'x'}).phase,'work');
  p.observe('stop', 4000, true, {truncated:true});
  p.focus('verify');
  assert.equal(p.decide(24576).reason,'recovery');
});

test('repetition detector ignores short or distinct samples and retains no previous text', () => {
  assert.equal(repetitiveReasoning('again '.repeat(300)), false);
  const unique = Array.from({length: 2300},(_,i)=>'item_'+i).join(' ');
  assert.equal(repetitiveReasoning(unique),false);
  assert.equal(repetitiveReasoning(unique+unique),true);
  assert.equal(repetitiveReasoning(unique),false);
});

test('only test runtime is normalized and incomplete or failed runs cannot wrap up', () => {
  assert.ok(passedSuite('cargo test','test result: ok. 8 passed; 0 failed; 0 ignored; 0 filtered out; finished in 0.1s'));
  assert.ok(passedSuite('pytest','=== 12 passed in 1.0s ==='));
  assert.ok(!passedSuite('pytest','1 failed\n'+'a'.repeat(3500)+'\n12 passed in 1.0s'));
  assert.ok(!passedSuite('pytest','12 passed, 1 deselected'));
  assert.ok(!passedSuite('pytest','12 passed\n[exit code: 1]'));
  assert.ok(!passedSuite('pytest --collect-only','12 passed'));
  assert.ok(!passedSuite('pytest','example output: 12 passed'));
  assert.equal(suiteReceipt('12 passed in 1.10s'),suiteReceipt('12 passed in 3s'));
  assert.notEqual(suiteReceipt('12 passed in 1.10s'),suiteReceipt('13 passed in 1.10s'));
});
test('new evidence gets a soft target at most twice, preserving normal and protected ceilings',()=>{
  const p=new TaskProgress();
  p.start('a','main.ts');
  for(let i=0;i<14;i++){
    p.observe('stop',1000,true,{observed:true});
    const plan=p.decide(24576);
    assert.equal(plan.reasoningTarget,[0,5].includes(i)?1536:undefined);
    assert.equal(plan.maxTokens,24576);
  }
  p.start('a','main.ts');
  p.observe('stop',1250,false,{silent:true,reasoningChars:2600});
  assert.equal(p.decide(24576).phase,'loop');
  p.observe('stop',500,true,{failed:true,repetitive:true});
  assert.equal(p.preview(24576).maxTokens,24576);
  assert.match(p.preview(24576).hint,/重复推演/);
  assert.equal(p.decide(24576,'explicit-output').hint,undefined);
});

test('review: a partial success before a failed or omitted check cannot trigger verification closeout',()=>{
  const cmd='python .tf-tmp/check_test.py';
  for(const output of ['OK\nnot ok 2 - invalid','OK\nwrong answer','ALL OK\n1 mismatch','OK\nstill running','[…]\n2 passed','OK\n[exit code: 2]']) {
    assert.equal(passedSuite(cmd,output),false,output);
  }
  assert.ok(passedSuite(cmd,'all done\nALL OK\n[exit code: 0]'));
  assert.equal(passedSuite('pytest','AssertionError: mismatch\n1 passed'),false);
});
