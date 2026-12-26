// Compare the cost of the same tools under different native feedback policies.
// Runs a synthetic shell-only conversation per task. Never execute an archived
// command, load provider credentials, send network requests or print model text.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { sessions as archivedSessions } from './archived-sessions.mjs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const [archive, ...packages] = process.argv.slice(2);
if (!archive || !packages.length) throw Error('Expected RUN_DIRECTORY PACKAGE_DIRECTORY ...');
function actions(events) {
  // A command can complete successfully at the host layer with a nonzero process exit.
  // The compressed session has the original exitCode and timeout metadata.
  const outputs = new Map(events.filter(e=>e.type==='tool/result').map(e=>[e.data.message.toolCallId,e.data]));
  return events.filter(e=>e.type==='tool/call' && e.data.name==='streambash').map(({data})=>{
    const {command} = JSON.parse(data.arguments);
    const {message,meta} = outputs.get(data.callId);
    assert.equal(typeof command,'string');
    const content = message.content.map(b=>b.text).join('');
    return {id:data.callId, command, content, isError:message.isError, meta};
  });
}
const sessions = Array.from(archivedSessions(archive),actions).filter(items=>items.length);
assert.ok(sessions.length);
for (const path of packages) {
  const load = name => import(pathToFileURL(resolve(path, 'dist/entry', name+'.js')).href);
  const { SingleStreamDriver } = await load('loop');
  const { contentTokenWeight } = await load('request-messages');
  const report = {archive:basename(archive),sessions:sessions.length,actions:0,errors:0,feedbackChars:0,
    feedbackEstimate:0,cumulativeInputChars:0,cumulativeInputEstimate:0,networkCalls:0,executedCommands:0};
  for (const actions of sessions) {
    const dir = mkdtempSync(join(tmpdir(),'dsh-feedback-'));
    const byId = new Map(actions.map(a=>[a.id,a]));
    const seen = new Set();
    let index = 0;
    const driver = new SingleStreamDriver({
      async *stream(request) {
        const payload = JSON.stringify({tools:request.tools,messages:request.messages});
        report.cumulativeInputChars += payload.length;
        report.cumulativeInputEstimate += contentTokenWeight(payload);
        for (const msg of request.messages) {
          if (msg.role !== 'tool' || seen.has(msg.toolCallId)) continue;
          assert.ok(byId.has(msg.toolCallId));
          seen.add(msg.toolCallId);
          const text = msg.content.map(b=>b.text).join('');
          report.feedbackChars += text.length;
          report.feedbackEstimate += contentTokenWeight(text);
          report.errors += Number(msg.isError);
        }
        const item = actions[index++];
        if (item) {
          const block = {type:'tool-call',id:item.id,name:'shell',arguments:JSON.stringify({command:item.command})};
          yield {type:'block-end',index:0,block};
          yield {type:'finish',reason:{kind:'tool-calls'}};
        } else {
          yield {type:'text-delta',index:0,text:'OK'};
          yield {type:'finish',reason:{kind:'stop'}};
        }
      },
      async executeTools({calls}) {
        return {results:calls.map(({id,name})=>{
          assert.equal(name,'streambash');
          const {content,isError,meta} = byId.get(id);
          return {callId:id,result:{content,isError,meta}};
        })};
      },
    },{provider:'offline',model:'deepseek-v4.1-flash',mode:'a',shellTool:'streambash',reasoningEffort:'high',
      maxInputTokens:1_000_000,observationMaxChars:8000,projectDir:dir,compactionMode:'fixed',
      compactionHighWater:0.35,compactionLowWater:0.2,maxSteps:actions.length+1});
    try {
      driver.pushUserTask('offline observation replay');
      assert.equal((await driver.runTurn()).kind,'completed');
      assert.equal(index,actions.length+1);
      assert.equal(seen.size,actions.length);
      report.actions += seen.size;
    } finally {
      await driver.dispose();
      rmSync(dir,{recursive:true,force:true});
    }
  }
  for (const key of ['feedbackEstimate','cumulativeInputEstimate']) report[key]=Math.round(report[key]);
  console.log(JSON.stringify(report));
}
