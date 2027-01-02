import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeResultPages, type PageEvent } from '../src/entry/native-result-pages.ts';
import { renderStoredResult } from '../src/kernel/result-store.ts';
import { ExperimentBook, StepEvidence } from '../src/kernel/experiments.ts';
import { recordProgram } from '../src/entry/commands/program-evidence.ts';
import { ProgressAdvice } from '../src/kernel/progress.ts';
import { TaskState } from '../src/entry/driver/state.ts';

const lines = Array.from({length:120}, (_,i) => 'row-' + (i+1) + ' ' + 'v'.repeat(100));
function readFile(data:string[]) {
  return ['<path>dump.txt</path>', '<type>file</type>', '<content>',
    ...data.map((s,i) => (i+1) + ': ' + s), '', '(End of file - total '+data.length+' lines)', '</content>', ''].join('\n');
}
const base = { handle:'obs:code:original@v1', key:'cmd', store:'.dsh-stream/obs/large.txt',
  native:true, text:lines.join('\r\n') + '\r\n\n', previewLines:40, previewChars:2000 };
function render(pages: NativeResultPages, patch:Partial<typeof base>, read=false, ranged=false) {
  const events:PageEvent[] = [], pending:(()=>void)[]=[];
  const text = pages.render({...base,...patch},8192,{read,ranged,stage:f=>pending.push(f),note:n=>events.push(n)});
  return { text, events, commit:()=>pending.splice(0).forEach(f=>f()) };
}

test('large native results suggest a bounded read, including the first line not yet visible',()=>{
  const first=render(new NativeResultPages(),{});
  assert.ok(first.text.includes('file_path="'+base.store+'"'));
  const [,offset,limit]=first.text.match(/offset=(\d+) limit=(\d+)/)!;
  assert.equal(first.events.length,0);
  first.commit();
  const {last}=first.events[0]!;
  assert.equal(last+1,Number(offset));
  assert.ok(!first.text.includes(lines[last]!));
  assert.ok(first.text.includes(lines[last-1]!));
  assert.ok(readFile(lines.slice(last,last+Number(limit))).length<8192);
});

test('full read of copied stdout advances only committed rows, preserving the new observation and handle',()=>{
  const p = new NativeResultPages();
  const first=render(p,{});
  const read={handle:'copy',text:readFile(lines),store:'new-result.txt'};
  assert.doesNotMatch(render(p,read,true).text,/Continuing/);
  first.commit();
  const second=render(p,read,true);
  assert.match(second.text,/Continuing preview/);
  assert.match(second.text,/store=new-result.txt/);
  assert.ok(second.text.includes(lines[first.events[0]!.last]!));
  assert.ok(!second.text.includes(lines[0]!));
  second.commit();
  assert.equal(second.events[0]!.first,first.events[0]!.last+4); // path, type, content
  const archiveRead=render(p,{...read,handle:'file',text:readFile([...lines,''])},true);
  assert.match(archiveRead.text,/Continuing preview/);
  assert.doesNotMatch(render(p,read,true,true).text,/Continuing/);
  p.clear();
  assert.doesNotMatch(render(p,read,true).text,/Continuing/);
});

test('changed, partial, malformed and explicitly ranged read envelopes start from their own requested data',()=>{
  const p = new NativeResultPages();
  render(p,{}).commit();
  const full = readFile(lines);
  for(const text of [full.replace('row-90 ','changed '),full.replace('120 lines','121 lines'),
      full.replace('3: row-3','2: row-3'),full.replace('End of file','Showing lines 1-120')]) {
    const r=render(p,{handle:'copy',text},true);
    assert.doesNotMatch(r.text,/Continuing/);
    assert.ok(r.text.includes('row-1 '));
  }
  assert.doesNotMatch(render(p,{handle:'copy',text:full},true,true).text,/Continuing/);
  assert.doesNotMatch(render(p,{handle:'copy',text:full},false).text,/Continuing/);
});

test('long lines, errors and upstream spill notices stay visible without advancing over a partial line',()=>{
  const p=new NativeResultPages();
  const text='a'.repeat(1999)+'🚀'+'z'.repeat(10000)+'\n[exit code: 1]\nFull output saved to spill.txt\n';
  const one=render(p,{text});
  one.commit();
  assert.match(one.text,/partial/);
  assert.match(one.text,/spill\.txt/);
  assert.match(one.text,/\[exit code: 1\]/);
  assert.ok(one.text.isWellFormed());
  assert.doesNotMatch(render(p,{handle:'another',text}).text,/Continuing/);
  const classic={...base,native:false};
  assert.equal(render(p,classic).text,renderStoredResult(classic));
});

test('native result scope resets with task state, and old cursor entries expire',()=>{
  const state=new TaskState();
  render(state.nativePages,{}).commit();
  state.begin('next',{usage:{},injectedChars:0} as never,{hits:0,total:0});
  assert.doesNotMatch(render(state.nativePages,{handle:'other'}).text,/Continuing/);
  for(let i=0;i<26;i++) render(state.nativePages,{handle:'obs'+i,text:i+base.text}).commit();
  assert.doesNotMatch(render(state.nativePages,{handle:'retry',text:'0'+base.text}).text,/Continuing/);
});

function action(book:ExperimentBook,command:string,output:string,step:number,change=false, name='streambash'){
  const e = new StepEvidence();
  recordProgram({id:'sample',code:'inspect(tool)',output, failed:false,evidence:e,book,
    actions:[{name,failed:false,args:{command}}],invalidate(){}});
  return {step,changed:change,profile:e.profile,timing:e.timing,measuredCommands:e.measuredCommands, native:true,
    tableSource:e.tableSource,tableSave:e.tableSave,returnedChars:e.programResultChars,
    pwshQuoting:e.pwshQuoting,reasoning:5200,writes:[]};
}

test('timer ledger separates identical invocations from equal values, forgets writes and retains no commands',()=>{
  const book = new ExperimentBook();
  const cmd = 'python -c "import time; print(time.time()-time.time())"';
  assert.equal(book.observe(action(book,cmd,'0.123',1)),undefined);
  const match=book.observe(action(book,cmd,'0.254',2));
  assert.equal(match?.note,'repeated-timing-context');
  assert.match(match!.text,/also run in step 1/);
  assert.equal(book.snapshot().recent.at(-1)?.sameCommandAt,1);
  assert.equal(book.observe(action(book,cmd,'0.258',3,true)),undefined);
  assert.equal(book.observe(action(book,cmd,'0.247',4)),undefined);
  assert.equal(book.snapshot().recent.at(-1)?.sameCommandAt,undefined);
  assert.doesNotMatch(JSON.stringify(book.snapshot()),/time\.time|[a-f0-9]{64}/);
});

test('an edit splits native timing windows even if no earlier reminder fired',()=>{
  const book=new ExperimentBook(), cmd='python -m timeit run';
  book.observe(action(book,cmd,'1.003',1));
  book.observe(action(book,'echo ok','ok',2,true));
  assert.equal(book.observe(action(book,cmd,'0.654',3)),undefined);
  const b=book.observe(action(book,cmd+'2','0.545',4));
  assert.match(b!.text,/3, 4/);
  assert.doesNotMatch(b!.text,/also run/);
});

test('pwsh here-doc correction depends on a scoped Windows parser error, appears once and never reruns anything',()=>{
  const b=new ExperimentBook(), advice=new ProgressAdvice(true,b);
  const error='[stderr]\nParserError: missing filename\n[exit code: 1]';
  const cmd="python - <<'PY'\nprint(1)\nPY";
  assert.equal(advice.observe(action(b,cmd,error,1)),undefined);
  assert.equal(advice.observe(action(b,cmd,'ok',2,false,'pwsh')),undefined);
  assert.equal(advice.observe(action(b,cmd,error,3,false,'pwsh'))?.note,'pwsh-python-quoting');
  assert.equal(advice.observe(action(b,cmd,error,4,false,'pwsh')),undefined);
});

test('a slow subprocess loop reports the outer interval once without estimating loop counts',()=>{
  const book = new ExperimentBook(), events=new StepEvidence();
  const example="python - <<'PY'\nfor row in samples:\n    subprocess.run(['python','helper.py'])\nPY";
  const options={id:'batch',code:'inspect(tool)',output:'ok', failed:false,evidence:events,book,
    actions:[{name:'streambash',failed:false,args:{command:example}}],invalidate(){}};
  recordProgram({...options,actions:[{...options.actions[0]!,failed:true}]});
  assert.equal(events.processLoopId,undefined);
  recordProgram({...options,actions:[{name:'write',failed:false,args:{file_path:'foo.py',content:example}}]});
  assert.equal(events.processLoopId,undefined);
  recordProgram(options);
  assert.equal(events.processLoopId,'batch');
  const advice=new ProgressAdvice(true,book);
  const step={timing:null,profile:false,reasoning:0,writes:[],native:true,changed:false};
  for(const duration of [undefined,Number.NaN,-1,4999]) assert.equal(advice.observe({...step,processLoopMs:duration}),undefined);
  assert.equal(advice.observe({...step,native:false,processLoopMs:19000}),undefined);
  const hint=advice.observe({...step,processLoopMs:12480});
  assert.equal(hint?.note,'process-loop-context');
  assert.match(hint!.text,/12\.5 s including host overhead/);
  assert.equal(advice.observe({...step,processLoopMs:23000}),undefined);
});

test('repeated table reads compare observed sources only, with a bounded, single advisory',()=>{
  const book = new ExperimentBook();
  const table = (step:number,path='sensitive-name.xlsx',out='abc'.repeat(650),extra='') =>
    action(book,"python - <<'PY'\nwb = lib.load_workbook('"+path+"',data_only=True)\nprint(wb["+step+"])\n"+extra+"\nPY",out,step);
  const advice = new ProgressAdvice(true);
  assert.equal(table(1).tableSource?.includes('sensitive'),false);
  assert.equal(table(1,undefined,undefined,"f = lib.load_workbook('sensitive-name.xlsx', data_only=False)").tableSource,table(1).tableSource);
  const highVolume = new ProgressAdvice(true);
  assert.equal(highVolume.observe(table(1,undefined,'x'.repeat(5200))),undefined);
  assert.equal(highVolume.observe(table(2,undefined,'y'.repeat(3000)))?.note,'repeated-table-context');
  assert.equal(highVolume.observe(table(3,undefined,'z'.repeat(9000))),undefined);
  assert.equal(table(1,undefined,'Traceback (most recent call last):').tableSource,undefined);
  assert.equal(table(1,undefined,undefined,"wb.save('out.xlsx')").tableSave,true);
  assert.equal(table(1,undefined,undefined,"b = lib.read_excel('next.xlsx')").tableSource,undefined);
  for(const record of [table(1),table(1),table(2,'other.csv'),table(3)])assert.equal(advice.observe(record),undefined);
  const hint=advice.observe(table(4));
  assert.equal(hint?.note,'repeated-table-context');
  assert.doesNotMatch(JSON.stringify(hint),/sensitive|xlsx|python|wb/);
  for(let i=5;i<12;i++)assert.equal(advice.observe(table(i)),undefined);
  for(const reset of [{changed:true},{tableSave:true}]) {
    const fresh=new ProgressAdvice(true);
    for(const row of [table(1),table(2),{...table(3),...reset},table(4),table(5)])assert.equal(fresh.observe(row),undefined);
    assert.equal(fresh.observe(table(6))?.note,'repeated-table-context');
  }
  for(const native of [true,false]){
    const fresh=new ProgressAdvice(true);
    for(let i=1;i<8;i++)assert.equal(fresh.observe({...table(i,undefined,native?'small':'x'.repeat(2000)),native}),undefined);
  }
});

test('only a confirmed StreamBash dispatch with a missing stream property gets one type hint',()=>{
  const book=new ExperimentBook();
  const raw='const r=await tools.streambash({command:"pwd"}); inspect(r.stdout.text,r.stderr.text)';
  function observe(output:string, name='streambash', code=raw, failed=false){
    const e=new StepEvidence();
    recordProgram({id:'shape',code,output,failed:false,evidence:e,book,
      request:{name:'run_code',index:0,arguments:'{}',id:'shape'},
      actions:[{name,failed,args:{command:'pwd'}}],invalidate(){}});
    return e.shellTextMismatch;
  }
  assert.ok(observe('undefined undefined\n'));
  assert.ok(observe('0 undefined undefined'));
  assert.ok(!observe('undefined','pwsh'));
  assert.ok(!observe('undefined','streambash',raw,true));
  assert.ok(!observe('undefined','streambash','inspect(await tools.streambash({command:"pwd"}))'));
  assert.ok(!observe('meaningful data: undefined'));
  const step={...action(book,'pwd','undefined',1),shellTextMismatch:true};
  const advice=new ProgressAdvice(true);
  assert.equal(advice.observe({...step,native:false}),undefined);
  const hint=advice.observe(step);
  assert.equal(hint?.note,'streambash-result-shape');
  assert.doesNotMatch(hint!.text,/pwd|stdout\.text/);
  assert.equal(advice.observe({...step,step:2}),undefined);
});
