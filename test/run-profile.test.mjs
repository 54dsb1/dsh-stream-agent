import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {zstdCompressSync} from 'node:zlib';
import {inspectFile,inspectRun} from '../scripts/profile-run.mjs';

test('profile reader separates runner launch from session and plugin times and emits no session text',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-profile-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const archive=join(dir,'_logs','entry','session','bucket');
  mkdirSync(archive,{recursive:true});
  const file=join(archive,'session.v4.jsonl.zstd');
  const secret='private-marker';
  const diagnostics={turn:2,startup:{agentMs:4,phasesMs:{storage:2}},firstRequestMs:10,
    experiments:{measuredSteps:2,repeatedSteps:1,recent:[{step:3,wall:{low:2,high:5,count:4},cmd:secret}]}};
  const events=[
    {type:'session',createdAt:10050,cwd:secret},
    {type:'turn/start',time:10100,data:{turn:2}},
    {type:'step/start',data:{turn:2,step:1}},
    {type:'plugin:tf-agent/note',data:{turn:2,step:1,note:'stream-backoff'}},
    {type:'step/start',data:{turn:2,step:2}},
    {type:'assistant/message',data:{turn:2,secret}},
    {type:'plugin:tf-agent/step',data:{turn:2,step:2,streamMs:40,reasoningChars:50}},
    {type:'plugin:tf-agent/step',data:{turn:2,steps:2,requests:12,diagnostics}},
  ];
  writeFileSync(file,zstdCompressSync(events.map(e=>JSON.stringify(e)).join('\r\n')));
  const extracted=await inspectFile(file);
  assert.equal(extracted.turns[0].requests,1);
  assert.equal(extracted.turns[0].experiments.recent[0].wall.high,5);
  assert.ok(!JSON.stringify(extracted).includes(secret));
  writeFileSync(join(dir,'attempts_stream_r0.jsonl'),'{"rid":"entry","ts":10}\n{"rid":"absent","ts":13}\n');
  const res=await inspectRun(dir);
  assert.equal(res.sessions,1);
  assert.equal(res.missing,1);
  const m=res.metrics;
  assert.equal(m.launchToSessionMs.median,50);
  assert.equal(m.sessionToFirstTurnMs.median,50);
  assert.equal(m.launchToFirstTurnMs.median,100);
  assert.equal(m.storagePhaseMs.sum,2);
  assert.equal(m.firstRequestMs.sum,10);
  assert.equal(m.measuredSteps.sum,2);
  assert.equal(m.driverSteps.sum,2);
  assert.equal(m.streamBackoffs.sum,1);
  assert.equal(m.requests.sum,1);
  const dump=join(dir,'profile.json');
  writeFileSync(dump,JSON.stringify({records:[secret],diagnostics}));
  assert.deepEqual((await inspectFile(dump)).turns[0].experiments,extracted.turns[0].experiments);
});
