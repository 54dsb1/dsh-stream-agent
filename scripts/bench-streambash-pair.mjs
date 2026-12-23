// Compare two Windows binaries on identical local data. No provider or network.
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {strict as assert} from 'node:assert';
const [before,after='bin/streambash.exe']=process.argv.slice(2);
if (!before) throw Error('Usage: node scripts/bench-streambash-pair.mjs old.exe [new.exe]');
const bins=[resolve(before),resolve(after)];
const cwd=mkdtempSync(join(tmpdir(),'streambash-pair-'));
const input='alpha:12345:match:42:ok\nbeta:00855:other:80:fail\n'.repeat(80000);
function measure(i,cmd) {
  const start=performance.now();
  const result=spawnSync(bins[i],['-c',cmd,'--no-fallback'],{cwd,encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:16000000});
  const ms=performance.now()-start;
  assert.equal(result.status,0,result.error?.message||result.stderr);
  return {ms,stdout:result.stdout};
}
try {
  writeFileSync(join(cwd,'data'),input);
  const commands=['exit 0','grep -c match data','cut -d: -f2,4- data','grep match data | cut -d: -f2 | wc -l','wc -l data'];
  for(const cmd of commands) {
    const expected=measure(0,cmd).stdout;
    assert.equal(measure(1,cmd).stdout===expected,true,cmd);
    const samples=[[],[]];
    for(let n=0;n<5;n++) for(const i of (n%2 ? [1,0] : [0,1])) {
      const r=measure(i,cmd);
      assert.equal(r.stdout===expected,true,cmd);
      samples[i].push(+r.ms.toFixed(2));
    }
    const [oldMs,newMs]=samples.map(v=>v.slice().sort((a,b)=>a-b)[2]);
    console.log(JSON.stringify({cmd,oldMs,newMs,changePct:+((newMs/oldMs-1)*100).toFixed(1),samples}));
  }
} finally {
  rmSync(join(cwd,'data'),{force:true});
  const {rmdirSync}=await import('node:fs');
  rmdirSync(cwd);
}
