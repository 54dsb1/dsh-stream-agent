// R3 sessions store the host calls, not the original model function arguments.
// Reconstruct *arguments only* and run through the pure parser, without any executor.
// Emits only aggregate counts. No task text or model-generated commands are printed.
import { readFileSync, readdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import assert from 'node:assert/strict';
const [pkg,...archives]=process.argv.slice(2);
if (!archives.length) throw Error('Expected PACKAGE ARCHIVE...');
const load=file=>import(pathToFileURL(resolve(pkg,'dist/kernel',file+'.js')).href);
const {parseFunctions}=await load('function-tools');
const {splitEditBody}=await load('parser');
const rows=buf=>buf.toString('utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/).map(x=>JSON.parse(x));
for(const root of archives){
 const counts={sessions:0,requests:0,wrappers:0,actions:0,roundTrips:0,kinds:{},unexpected:0};
 for(const {rid} of rows(readFileSync(join(root,'results_stream_r0.jsonl')))){
   assert.match(rid,/^[a-f0-9]+$/i);
   const dir=join(root,'_logs',rid,'session');
   const files=readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('session.v4.jsonl.zstd'));
   assert.equal(files.length,1);
   counts.sessions++;
   for(const {type,data} of rows(zstdDecompressSync(readFileSync(join(dir,files[0]))))){
     if(type==='plugin:tf-agent/note'&&data.note==='dsml-wrapper-ignored')counts.wrappers++;
     if(type!=='tool/call')continue;
     counts.actions++;
     counts.kinds[data.name]=(counts.kinds[data.name]??0)+1;
     const a=JSON.parse(data.arguments);
     const {file_path,description,...rest}=a;
     const args=file_path===undefined?rest:{path:file_path,...rest};
     const name={streambash:'shell',read:'read_file',write:'write_file',edit:'edit_file',grep:'grep'}[data.name];
     const c=parseFunctions([{name,id:'offline_'+counts.actions,index:1,arguments:JSON.stringify(args)}])?.[0]?.cmd;
     let ok=false;
     if(c)switch(c.name){
       case 'tf-read':ok=c.attrs.path===file_path && [ 'limit','offset' ].every(k=>String(c.attrs[k])===String(a[k]));break;
       case 'tf-write':ok=c.attrs.path===file_path && c.body===a.content;break;
       case 'tf-edit':{
         const e=splitEditBody(c.body);
         ok=c.attrs.path===file_path && e?.old===a.old_string && e?.new===a.new_string;break;
       }
       case 'tf-bash':ok=c.attrs.cmd===a.command;break;
       case 'tf-grep':ok=c.attrs.pattern===a.pattern && c.attrs.path===a.path;break;
     }
     if(ok)counts.roundTrips++;
     else counts.unexpected++;
   }
 }
 counts.requests=readdirSync(root).filter(f=>/^usage_stream.*jsonl$/.test(f))
   .reduce((n,f)=>n+rows(readFileSync(join(root,f))).length,0);
 console.log(JSON.stringify(counts));
 assert.ok(counts.actions>0);
 assert.equal(counts.unexpected,0);
}
