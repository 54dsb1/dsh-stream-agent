import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveShellBoundary } from '../src/entry/streambash-sandbox.ts';
import apply, { formatResult, type BashResult } from '../src/entry/streambash.ts';

const workspaceRoot = process.cwd();
const policy = { mode: 'workspace-write', workspaceRoot, sessionId: 'fixture', additionalWritableRoots: ['one'] };
const ok = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
const services = (entries: Record<string, unknown>) => ({ get: (name: string) => entries[name] });
const resolver = { resolve: () => policy };
const failure = { code: 'SANDBOX_UNAVAILABLE' };

test('DSH confines the exact native or Git Bash arguments before spawning, even with legacy enforceReadOnly disabled', async () => {
  for (const native of [true, false]) {
    const calls: string[][] = [];
    let tool: any;
    const ctx = services({
      tools: { register(t: unknown) { tool=t; return () => {}; } },
      sandboxPolicy: resolver,
      sandbox: { async confine(argv: string[]) {
        calls.push(argv);
        return { argv: [process.execPath, '-e', 'process.stdout.write("wrapped")'], enforcement: 'partial' };
      } },
    });
    const handle = apply(ctx as never, {
      binaryPath: native ? process.execPath : process.execPath + '.missing',
      bashPath: process.execPath, enforceReadOnly: false,
    });
    try {
      const command = 'echo "quoted value"\n# fixture';
      const result = await tool.execute({ command });
      assert.equal(result.stdout, 'wrapped');
      assert.deepEqual(result.sandbox, { mode: 'workspace-write', denied: false, enforcement: 'partial' });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].slice(-2), ['-c', command]);
      assert.equal(calls[0][1], native ? '--timeout-ms' : '--noprofile');
    } finally { handle(); }
  }
});

test('policy is resolved per session and parent, read-only runs confined and a workdir cannot replace grants', async () => {
  const agent = { session: {} }, parent = { token: {} }, controller = new AbortController();
  const signal = controller.signal;
  let mode = 'read-only';
  const ctx = services({
    sandboxPolicy: { resolve(input: unknown) {
      assert.deepEqual(input, {session:agent.session,parent:parent.token});
      return {...policy, mode};
    } },
    sandbox: { async confine(argv: string[], received: unknown, cancel: unknown) {
      assert.deepEqual(received, {...policy,mode});
      assert.equal(cancel,signal);
      return { argv: ['wrapper', ...argv], enforcement:'full', denialSignatures:['permission denied'] };
    } },
  });
  for (mode of ['read-only', 'workspace-write']) {
    const boundary = await resolveShellBoundary(ctx, {agent, parent, signal}, {workdir:'..'});
    const result = await boundary.run(['shell'], async argv => {
      assert.deepEqual(argv, ['wrapper','shell']);
      return {...ok,exitCode:1,stderr:'Permission denied'};
    });
    assert.equal(result.sandbox?.denied, true);
    assert.ok(formatResult(result).includes('denied under '+mode));
  }
});

test('missing policy, missing provider, unsafe wrappers, unsupported remote target and aborted preparation cannot start a child', async () => {
  const no = async (): Promise<BashResult> => { throw Error('must never execute'); };
  for (const ctx of [services({}),services({sandboxPolicy:resolver}),
    services({sandboxPolicy:{resolve:()=>({...policy, mode:'unknown'})}})]) {
    await assert.rejects(resolveShellBoundary(ctx, {}, {}), failure);
  }
  for (const confine of [async () => ({argv:[]}), async (argv: string[]) => ({argv})]) {
    const ctx=services({ sandboxPolicy:resolver, sandbox:{confine} });
    const boundary=await resolveShellBoundary(ctx,{},{});
    await assert.rejects(boundary.run(['shell'],no),failure);
    await assert.rejects(resolveShellBoundary(ctx,{host:{}},{}),failure);
  }
  const stopped = new AbortController();
  const ctx = services({sandboxPolicy:resolver,sandbox:{async confine() {
    stopped.abort(); return {argv:['wrapper']};
  }}});
  const aborted=await resolveShellBoundary(ctx,{signal:stopped.signal},{});
  await assert.rejects(aborted.run(['shell'],no),{name:'AbortError'});
  const refused=await resolveShellBoundary(services({sandboxPolicy:resolver,sandbox:{
    async confine(){throw Error('grant refused');},
  }}),{},{});
  await assert.rejects(refused.run(['shell'],no),/grant refused/);
});

test('runner failures differ from access denials, informational notices and command status', async () => {
  const sandbox={ async confine(){return {
    argv:['wrapper'],denialSignatures:['denied'],
    runnerFailureRules:[{allowedExitCodes:[125],fatalSignatures:['runner:'],informationalLines:['runner: notice']}],
  };}};
  const boundary=await resolveShellBoundary(services({sandboxPolicy:resolver,sandbox}),{},{});
  const run=(exitCode:number,stderr:string)=>boundary.run(['shell'],async()=>({...ok,exitCode,stderr}));
  await assert.rejects(run(125,'runner: failed'),failure);
  assert.equal((await run(125,'runner: notice')).sandbox?.denied,false);
  assert.equal((await run(2,'runner: returned 2')).exitCode,2);
  assert.equal((await run(0,'Denied')).sandbox?.denied,false);
});

test('wider permissions require a paired justification and one DSH approval, then expire', async () => {
  let approvals=0,wraps=0;
  const agent = {session:{}},exec={agent,callId:'demo-1'};
  const sandbox={async confine(){wraps++;return {argv:['wrapped']};}};
  const loader={async import(id:string) {
    assert.equal(id,'@deepseek-ai/dsh-sandbox');
    return { async approveEscalation(request:any,input:any) {
      assert.equal(input.callId,exec.callId);
      assert.equal(input.agent,agent);
      assert.equal(input.toolName,'streambash');
      assert.equal(request.effectiveMode,'workspace-write');
      approvals++;
      if(approvals===1)throw Error('denied');
      return request.requestedMode;
    }};
  }};
  const ctx=services({sandboxPolicy:resolver,sandbox,loader});
  const args={sandbox_permissions:'danger-full-access', justification:'fixture'};
  await assert.rejects(resolveShellBoundary(ctx,exec,{sandbox_permissions:'danger-full-access'}),/justification/);
  await assert.rejects(resolveShellBoundary(ctx,exec,args),/denied/);
  const once=await resolveShellBoundary(ctx,exec,args);
  const call=(b:typeof once)=>b.run(['shell'],async argv=>({...ok,stdout:argv[0]}));
  assert.equal((await call(once)).stdout,'shell');
  assert.equal((await call(await resolveShellBoundary(ctx,exec,{}))).stdout,'wrapped');
  assert.equal(approvals,2);
  assert.equal(wraps,1);
});
