// Read-only signal audit. Never execute archived commands or print their contents.
import { basename } from 'node:path';
import { sessions } from './archived-sessions.mjs';
import { isTimingProbe, shellTimings, TimingWindow } from '../dist/kernel/progress.js';

function inspect(events, totals) {
  const commands = new Map();
  let window, reasoning, group, profile, changed, notices;
  for (const {type,data} of events) {
    switch (type) {
      case 'turn/start':
        totals.turns++;
        window = new TimingWindow();
        notices = 0;
        commands.clear();
        break;
      case 'step/start':
        reasoning = 0;
        group = null;
        profile = changed = false;
        break;
      case 'plugin:tf-agent/step':
        reasoning = data.reasoningChars ?? 0;
        break;
      case 'tool/call':
        commands.set(data.callId,data);
        break;
      case 'tool/result': {
        const {message,meta} = data;
        const call = commands.get(message.toolCallId);
        commands.delete(message.toolCallId);
        if (!call || message.isError || meta?.exitCode || meta?.timedOut) break;
        if (['write','edit'].includes(call.name)) changed = true;
        if (call.name !== 'streambash') break;
        const {command} = JSON.parse(call.arguments);
        const result = message.content.map(b=>b.text).join('');
        if (typeof command !== 'string') break;
        group ??= shellTimings(command,result);
        profile ||= isTimingProbe(command,result);
        break;
      }
      case 'step/end':
        totals.steps++;
        if (group || profile) totals.timedSteps++;
        if (window?.observe(group,profile,reasoning,changed)) {
          totals.notices++;
          if (notices++ === 0) totals.turnsWithNotices++;
          else totals.afterChange++;
          totals.noticeSteps.push(data.step);
        }
        break;
    }
  }
}

if (process.argv.length < 3) throw Error('Expected one or more run directories');
for (const path of process.argv.slice(2)) {
  const totals = {archive:basename(path),sessions:0,turns:0,steps:0,timedSteps:0,notices:0,
    turnsWithNotices:0,afterChange:0,noticeSteps:[]};
  for (const events of sessions(path)) {
    inspect(events,totals);
    totals.sessions++;
  }
  console.log(JSON.stringify(totals));
}
