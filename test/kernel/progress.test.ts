import test from 'node:test';
import assert from 'node:assert/strict';
import { repetitiveReasoning, repetitiveReasoningAcrossSteps, dependencyHints } from '../../src/kernel/progress.ts';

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

test('repetition detector ignores short or distinct samples and retains no previous text', () => {
  assert.equal(repetitiveReasoning('again '.repeat(300)), false);
  const unique = Array.from({length: 2300},(_,i)=>'item_'+i).join(' ');
  assert.equal(repetitiveReasoning(unique),false);
  assert.equal(repetitiveReasoning(unique+unique),true);
  assert.equal(repetitiveReasoning(unique),false);
});

test('cross-step repetition hint detects a long phrase recurring across recent steps', () => {
  const phrase = 'the output cas sheet should contain the aggregated values for each item number and bucket';
  const previous = Array.from({ length: 5 }, (_, i) => `${phrase} step ${i} ` + Array.from({ length: 200 }, (_, j) => `filler_${i}_${j}`).join(' '));
  assert.equal(repetitiveReasoningAcrossSteps(phrase.repeat(50), previous), true);
  const distinct = Array.from({ length: 5 }, (_, i) => Array.from({ length: 600 }, (_, j) => `token_${i}_${j}`).join(' '));
  assert.equal(repetitiveReasoningAcrossSteps(distinct[0]! + ' extra', distinct.slice(1)), false);
});
