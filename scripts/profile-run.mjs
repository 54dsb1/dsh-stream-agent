// Read-only execution diagnostics. No model calls, workspace replay, session text,
// tool arguments or file contents in the output. Node 22.18+.
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

const finite = n => Number.isFinite(n) && n >= 0;
const diff = (end,start) => finite(end) && finite(start) && end >= start ? Math.round(end-start) : null;
const pick = (obj,keys) => Object.fromEntries(keys.split(' ').map(k => [k,finite(obj?.[k]) ? obj[k] : null]));

function cleanProfile(d) {
  if (!d) return null;
  const startup = d.startup, book = d.experiments;
  const recent = Array.isArray(book?.recent) ? book.recent.slice(-24) : [];
  return {
    ...pick(d,'turn intakeMs firstRequestMs firstContentMs surfaceMs prepareMs streamMs settleMs toolBatches toolActiveMs wallMs'),
    ...(startup && {startup:{
      ...(['create','resume','data'].includes(startup.kind) && {kind:startup.kind}),
      ...pick(startup,'pluginSetupMs agentMs processAgeAtLaunchMs'),
      phasesMs:pick(startup.phasesMs,'storage scope driver restore ledger agent flush announce'),
    }}),
    ...(book && {experiments:{
      ...pick(book,'measuredSteps repeatedSteps omitted'),
      recent:recent.map(r=>({
        ...pick(r,'step writeEpoch reasoningChars'),
        ...(r?.profile === true && {profile:true}),
        ...(r?.wall && {wall:pick(r.wall,'count low high')}),
        ...(finite(r?.repeatedFrom) && {repeatedFrom:r.repeatedFrom}),
      })),
    }}),
  };
}

export async function inspectFile(file, launchedAtMs) {
  if (file.endsWith('.json')) {
    const dump = JSON.parse(await readFile(file,'utf8'));
    if (!dump.diagnostics) throw new Error('Expected a v0.8.5+ evaluation dump');
    return {turns:[cleanProfile(dump.diagnostics)]};
  }
  const input = createReadStream(file);
  const stream = file.endsWith('.zstd') ? input.pipe(createZstdDecompress()) : input;
  if (stream !== input) input.on('error', e => stream.destroy(e));
  let created,firstTurn,current,turns=[];
  try {
    for await (const line of createInterface({input:stream,crlfDelay:Infinity})) {
      if (!line.trim()) continue;
      const {type,data,time,createdAt} = JSON.parse(line);
      if (type==='session') created=createdAt;
      if (type==='turn/start') {
        firstTurn ??= time;
        current = {turn:finite(data.turn)?data.turn:null, requests:0, streamMs:0, reasoningChars:0, timingHints:0, streamBackoffs:0};
        turns.push(current);
      }
      if (!current || data?.turn!==current.turn) continue;
      // A retry or failed preparation may have a step but no stream report.
      // data.requests is session-wide and must not be added across turns.
      if (type==='step/start') current.driverSteps=(current.driverSteps??0)+1;
      if (type==='plugin:tf-agent/note' && data.note==='stream-backoff') current.streamBackoffs++;
      if (type==='plugin:tf-agent/step') {
        if (finite(data.steps)) current.driverSteps=data.steps;
        if (finite(data.step)) {
          current.requests++;
          if (finite(data.streamMs)) current.streamMs+=data.streamMs;
          if (finite(data.reasoningChars)) current.reasoningChars+=data.reasoningChars;
        }
        if (data.diagnostics) {
          const profile=cleanProfile(data.diagnostics);
          Object.assign(current,profile,{streamMs:profile.streamMs??current.streamMs});
        }
      }
      if (type==='plugin:tf-agent/note' && data.note==='repeated-timing-context') current.timingHints++;
    }
  } finally {stream.destroy(); input.destroy();}
  return {
    launchToSessionMs:diff(created,launchedAtMs),
    sessionToFirstTurnMs:diff(firstTurn,created),
    launchToFirstTurnMs:diff(firstTurn,launchedAtMs),
    turns,
  };
}

function stats(values) {
  const x = values.filter(finite).sort((a,b)=>a-b);
  if (!x.length) return null;
  const q = p=>x[Math.ceil(p*x.length)-1];
  return {count:x.length,median:q(.5),p95:q(.95),max:x.at(-1),sum:Math.round(x.reduce((a,b)=>a+b,0)*10)/10};
}

// A benchmark directory uses runner launch timestamps, never the earlier
// scheduling timestamps in _map.jsonl. Elapsed time before turn/start may
// include the host, queue, process startup, and human idle time.
export async function inspectRun(dir) {
  const files=(await readdir(dir)).filter(n=>/^attempts_[\w-]+\.jsonl$/.test(n)).sort();
  if (!files.length) throw new Error('No attempts_*.jsonl in the run directory');
  const results=[];
  let missing=0;
  for (const file of files) {
    for(const line of (await readFile(join(dir,file),'utf8')).split(/\r?\n/)){
      if(!line.trim())continue;
      const {rid,ts}=JSON.parse(line);
      if(typeof rid!=='string' || !/^[a-zA-Z0-9_-]+$/.test(rid)) {missing++;continue;}
      const root=join(dir,'_logs',rid,'session');
      const logs=await readdir(root,{recursive:true}).catch(()=>[]);
      const sessions=logs.filter(f=>/session\.v4\.jsonl(?:\.zstd)?$/.test(f));
      if (sessions.length!==1) {missing++;continue;}
      const result=await inspectFile(join(root,sessions[0]),finite(ts)?ts*1000:undefined);
      if(!result.turns.length) {missing++;continue;}
      results.push(result);
    }
  }
  const turns=results.flatMap(r=>r.turns);
  const metrics={};
  const add=(name,values)=>{const s=stats(values);if(s)metrics[name]=s;};
  for(const key of ['launchToSessionMs','sessionToFirstTurnMs','launchToFirstTurnMs'])
    add(key,results.map(r=>r[key]));
  for(const key of ['pluginSetupMs','agentMs'])
    add(key,results.map(r=>r.turns[0].startup?.[key]));
  for(const key of ['storage','scope','driver','restore','ledger','agent','flush','announce'])
    add(key+'PhaseMs',results.map(r=>r.turns[0].startup?.phasesMs?.[key]));
  for(const key of ['firstRequestMs','firstContentMs','streamMs','toolActiveMs','wallMs','reasoningChars','requests','driverSteps','streamBackoffs','timingHints'])
    add(key,turns.map(r=>r[key]));
  for(const key of ['measuredSteps','repeatedSteps'])
    add(key,turns.map(r=>r.experiments?.[key]));
  return {sessions:results.length,turns:turns.length,missing,metrics};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file=process.argv[2];
  if (!file || file==='--help') {
    console.log('node scripts/profile-run.mjs <benchmark directory | session.v4.jsonl[.zstd] | eval dump.json>');
    if (!file) process.exitCode=2;
  } else {
    try {
      const result=(await stat(file)).isDirectory()?await inspectRun(file):await inspectFile(file);
      console.log(JSON.stringify(result,null,2));
    } catch (e) {
      // Syntax errors can include the original JSON. Keep message bodies private.
      console.error('Cannot inspect input. Verify the file format and local permissions.',e.code??'');
      process.exitCode=1;
    }
  }
}
