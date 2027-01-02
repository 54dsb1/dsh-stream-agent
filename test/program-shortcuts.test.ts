import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { projectProgram } from '../src/entry/session/program-shortcuts.ts';
import { programCalls, programRejection } from '../src/entry/session/program-step.ts';
import type { ProgramStep } from '../src/entry/stream-contracts.ts';

const restriction = '\x60run_code\x60 is the only tool you can call directly — a tool call naming any other tool fails. ' +
  'Reach every tool the SDK declares below from inside the program.';
const sdkTool = (name: string) => 'Available \x60run_code\x60 tool \x60' + name + '\x60:\n\nRead only.\n' +
  '\x60\x60\x60ts\ntools.' + name + ': (args: {\n  /** field */\n file_path: string;\n}) => Promise<string>\n\x60\x60\x60';
const sdk = 'declare function inspect(...x: unknown[]): void;\n\n' + ['read','other'].map(sdkTool).join('\n\n');
const root: ProgramStep = { sdk, context: '', step: {},
  prompt: [restriction,'Protect local data.',sdk,'Additional workspace rules.'].join('\n\n'),
  tools:[{name:'run_code', description:'host', parameters:{}}] };

test('PTC projection only advertises scoped SDK bindings and leaves host and third-party text intact',() => {
  const projected = projectProgram(root,restriction)!;
  assert.deepEqual(projected.tools.map(t=>t.name),['read','run_code']);
  assert.match(projected.prompt,/Protect local data/);
  assert.match(projected.prompt,/Additional workspace rules/);
  assert.ok(projected.prompt.includes(sdkTool('other')));
  assert.ok(!projected.prompt.includes(sdkTool('read')));
  assert.ok(!projected.prompt.includes(restriction));
  assert.ok(root.prompt.includes(restriction));
  assert.equal(projectProgram(root,''),undefined);
  assert.equal(projectProgram({...root,sdk:'undeclared'},restriction),undefined);
  assert.equal(projectProgram({...root,prompt:'no SDK'},restriction),undefined);
});

test('validated shortcuts execute as scoped SDK programs with escaped arguments and original wire identity',()=>{
  const projected = projectProgram(root,restriction)!;
  const path = 'a"b\\c.txt';
  const raw = {id:'shortcut1',index:0,name:'read',arguments:JSON.stringify({file_path:path,offset:3,limit:50})};
  const extra = {id:'program2',index:1,name:'run_code',arguments:'{"description":"example","code":"inspect(1)"}'};
  const [read, program] = programCalls([raw,extra],projected.tools)!;
  assert.equal(read!.arguments,raw.arguments);
  assert.equal(read!.name,'read');
  assert.equal(read!.cmd.attrs.name,'run_code');
  assert.equal(JSON.parse(read!.cmd.body!).code,'inspect(await tools.read('+JSON.stringify({file_path:path,offset:3,limit:50})+'))');
  assert.deepEqual(program!.cmd.depends_on,[raw.id]);
  assert.equal(program!.cmd.body,extra.arguments);
  assert.equal(programCalls([raw]),null);
  assert.equal(programCalls([extra,{...raw,name:'shell',arguments:'{"command":"pwd"}'}],projected.tools),null);
  for(const args of [{path:'legacy'},{file_path:'.env'},{file_path:'ok',extra:true},{file_path:'ok',offset:0},{file_path:0}])
    assert.equal(programCalls([extra,{...raw,arguments:JSON.stringify(args)}],projected.tools),null);
});

test('edit shortcuts preserve a host-declared replace_all flag without broadening other tools',()=>{
  const project=(flag:string,native=true)=>{
    const text=sdk.replace(sdkTool('other'),sdkTool('edit').replace('file_path: string;',
      'file_path: string; old_string: string; new_string: string; '+flag));
    return projectProgram({...root,sdk:text,prompt:root.prompt.replace(sdk,text)},restriction,native)!.tools;
  };
  const declared='replace_all?: boolean;';
  const tools=project(declared);
  const edit=(flag:unknown)=>({name:'edit',index:0,id:'e',arguments:JSON.stringify({
    file_path:'test.txt',old_string:'before',new_string:'after',replace_all:flag})});
  for (const value of [true,false]) {
    const call=edit(value);
    const [result]=programCalls([call],tools)!;
    assert.equal(JSON.parse(result!.cmd.body!).code,'inspect(await tools.edit('+call.arguments+'))');
  }
  for(const value of [1,'false',null]) assert.equal(programCalls([edit(value)],tools),null);
  for(const other of [project(declared,false),project(''),project('replace_all?: string;')])
    assert.equal(programCalls([edit(true)],other),null);
  assert.equal(programCalls([{...edit(true),arguments:edit(true).arguments.replace('}',',"replace_all":false}')}],tools),null);
});

test('glob projection requires the scoped declaration and native opt-in',()=>{
  const scoped={...root,sdk:sdk+'\n\n'+sdkTool('glob')};
  scoped.prompt=scoped.prompt.replace(sdk,scoped.sdk);
  assert.deepEqual(projectProgram(scoped,restriction)!.tools.map(x=>x.name),['read','run_code']);
  const names=projectProgram(scoped,restriction,true)!.tools;
  assert.deepEqual(names.map(x=>x.name),['read','glob','run_code']);
  const call={id:'call_one',index:0,name:'glob',arguments:'{"pattern":"*.ts"}'};
  assert.ok(programCalls([call],names));
  for (const args of ['{}','{"pattern":"*","unexpected":0}','{"pattern":1}'])
    assert.equal(programCalls([{...call,arguments:args}],names),null);
});

test('streambash shortcuts preserve declared shell settings and keep permissions on the host path', () => {
  const project = (fields:string, native = true) => {
    const text = sdk.replace(sdkTool('other'),sdkTool('streambash').replace('file_path: string;',fields));
    return projectProgram({...root,sdk:text,prompt:root.prompt.replace(sdk,text)},restriction,native)!.tools;
  };
  const fields = 'command: string; workdir?: string; cwd?: string; timeoutMs?: number; description?: string; sandbox_permissions?: string; justification?: string;';
  const tools = project(fields);
  const args = {command:'echo "a  b"',workdir:'test dir',timeoutMs:4000,description:'example'};
  const shell = (value:object) => ({id:'b',index:0,name:'streambash',arguments:JSON.stringify(value)});
  const [result] = programCalls([shell(args)],tools)!;
  assert.equal(JSON.parse(result!.cmd.body!).code,'inspect(await tools.streambash(' + JSON.stringify(args) + '))');
  assert.ok(programCalls([shell({command:'pwd',cwd:'.'})],tools));
  for (const narrow of [project(fields,false),project('command: string;'),project('command: string; nested?: { workdir?: string; };')]) {
    assert.equal(programCalls([shell(args)],narrow),null);
    assert.ok(programCalls([shell({command:'pwd'})],narrow));
  }
  for (const extra of [{cwd:'.'}, {timeoutMs:0}, {timeoutMs:1.5}, {timeoutMs:'900'}, {workdir:'\0'},
    {description:2}, {sandbox_permissions:'danger-full-access'}, {justification:'explain'}, {x:3}]) {
    assert.equal(programCalls([shell({...args,...extra})],tools),null);
  }
  assert.equal(programRejection([shell({})],tools),'missing-field');
  assert.equal(programRejection([shell({...args,extra:'private'})],tools),'extra-field');
  assert.equal(programRejection([shell(args),shell(args)],tools),'invalid-id');
  assert.equal(programRejection([{...shell(args),arguments:'{'}],tools),'invalid-json');
  assert.equal(programRejection([{...shell(args),name:'private'}],tools),'unknown-tool');
});

test('StreamBash stream type hint tracks the SDK return declaration',()=>{
  function guide(type:string,native=true) {
    const fn=sdkTool('streambash').replace('Promise<string>','Promise<'+type+'>');
    const text=sdk.replace(sdkTool('other'),fn);
    return projectProgram({...root,sdk:text,prompt:root.prompt.replace(sdk,text)},restriction,native)!.prompt;
  }
  const stream='{ exitCode: number; stdout: string; stderr: string; }';
  assert.match(guide(stream),/inspect\(r.stdout, r.stderr, r.exitCode\)/);
  assert.doesNotMatch(guide(stream,false),/returns plain strings/);
  assert.doesNotMatch(guide('string'),/returns plain strings/);
});

test('host descriptions for known tools with custom instructions remain intact',()=>{
  for(const name of ['pwsh','subagent','subagent_fork']) {
    const custom='Host override '+name+' $& and custom rules.';
    const text=sdk.replace(sdkTool('other'),()=>sdkTool(name).replace('Read only.',()=>custom));
    const projected=projectProgram({...root,sdk:text,prompt:root.prompt.replace(sdk,()=>text)},restriction,true)!;
    assert.ok(projected.prompt.includes(custom));
  }
});
