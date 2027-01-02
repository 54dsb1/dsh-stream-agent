import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressAdvice, repetitiveReasoning, dependencyHints } from '../../src/kernel/progress.ts';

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


test('large observation hint is turn-local, rare and resets across writes',()=>{
 const progress = new ProgressAdvice(true);
 const sample=(step:number,returnedChars:number,changed=false)=>
   progress.observe({step,returnedChars,changed,timing:null,profile:false,reasoning:0,writes:[]});
 assert.equal(sample(1,8192),undefined);
 assert.equal(sample(2,10000,true),undefined);
 assert.equal(sample(3,10001),undefined);
 assert.equal(sample(4,8191),undefined);
 assert.equal(sample(8,9100),undefined);
 assert.equal(sample(9,12000)?.note,'large-observation-context');
 assert.equal(sample(10,12000),undefined);
});
