// test/streambash.test.ts —— streambash（原生零依赖 shell + Git Bash 回退）回归
//
// 覆盖：
//   · 原生二进制探测（包内产物、显式配置、STREAMBASH_BIN）
//   · Git Bash 回退探测（显式路径、bin\bash.exe → usr\bin\bash.exe）
//   · 环境构造（剥离 profile 钩子、NO_COLOR、凭据脱敏）
//   · workdir 归一（MSYS /d/x、相对路径、/tmp）
//   · 执行（stdout/stderr、非零退出、超时、abort、输出头尾截断、spawn 失败）
//   · Cordis 注册（重复让位、无执行器降级、read-only 拒执行、dispose）

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import applyStreambash, {
  DEFAULTS,
  TOOL_NAME,
  buildBashEnv,
  formatResult,
  normalizeWorkdir,
  resolveBash,
  resolveNative,
  runBash,
  type BashLocation,
  type NativeLocation,
} from '../src/entry/streambash.ts';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const nativeExe = join(pkgRoot, 'bin', 'streambash.exe');
const hasNative = process.platform === 'win32' && existsSync(nativeExe);
const locatedBash: BashLocation | undefined = resolveBash();
const hasBash = locatedBash !== undefined;
const win = process.platform === 'win32';

function requireNative(t: { skip(message: string): void }): NativeLocation {
  if (!hasNative) {
    t.skip('本机没有构建 bin/streambash.exe（先跑 npm run build:streambash）');
    throw new Error('unreachable');
  }
  return resolveNative()!;
}

function requireBash(t: { skip(message: string): void }): BashLocation {
  if (locatedBash === undefined) {
    t.skip('本机没有可用的 Git Bash（回退路径不可测）');
    throw new Error('unreachable');
  }
  return locatedBash;
}

// ---------------------------------------------------------------------------
// 探测
// ---------------------------------------------------------------------------

test('resolveNative：优先用无控制台版，显式配置仍可指定命令行版', (t) => {
  const loc = requireNative(t);
  assert.equal(loc.source, 'package');
  assert.equal(loc.path.toLowerCase(), join(pkgRoot, 'bin', 'streambash-host.exe').toLowerCase());

  const explicit = resolveNative({ binaryPath: nativeExe });
  assert.equal(explicit!.source, 'config');
  assert.equal(explicit!.path, nativeExe);
  assert.equal(resolveNative({ binaryPath: join(pkgRoot, 'bin', 'does-not-exist.exe') }), undefined);
});

test('resolveBash：显式路径优先，bin\\bash.exe 自动换成真解释器 usr\\bin\\bash.exe', (t) => {
  const loc = requireBash(t);
  const explicit = resolveBash({ bashPath: loc.bashPath });
  assert.ok(explicit !== undefined);
  assert.equal(explicit!.bashPath, loc.bashPath);
  assert.equal(explicit!.source, 'config');

  if (win) {
    const forward = loc.bashPath.replace(/\\/g, '/');
    assert.equal(resolveBash({ bashPath: forward })!.bashPath, loc.bashPath);
    const wrapper = loc.bashPath.replace(/\\usr\\bin\\bash\.exe$/i, '\\bin\\bash.exe');
    if (existsSync(wrapper) && wrapper !== loc.bashPath) {
      const normalized = resolveBash({ bashPath: wrapper });
      assert.match(normalized!.bashPath, /\\usr\\bin\\bash\.exe$/i);
      assert.ok(normalized!.gitRoot !== undefined);
    }
  }
});

test('resolveBash：显式路径不存在时返回 undefined（不静默换路径）', () => {
  assert.equal(resolveBash({ bashPath: join(tmpdir(), 'no-such-bash.exe') }), undefined);
});

// ---------------------------------------------------------------------------
// 环境 / 路径 / 结果格式
// ---------------------------------------------------------------------------

test('buildBashEnv：剥离 profile 钩子，NO_COLOR，默认脱敏；原生模式不注入 Git PATH', () => {
  const env = buildBashEnv({ PATH: 'C:\\x', BASH_ENV: 'x', ENV: 'y', SHELLOPTS: 'z', DSH_X: '1', MY_TOKEN: 't', KEEP: 'k' }, undefined, true);
  assert.equal(env['BASH_ENV'], undefined);
  assert.equal(env['ENV'], undefined);
  assert.equal(env['SHELLOPTS'], undefined);
  assert.equal(env['DSH_X'], undefined);
  assert.equal(env['MY_TOKEN'], undefined);
  assert.equal(env['KEEP'], 'k');
  assert.equal(env['NO_COLOR'], '1');
  assert.equal(env['TERM'], 'dumb');
  assert.equal(env['PATH'], 'C:\\x');
});

test('buildBashEnv：Git Bash 回退前置 usr/bin + mingw64/bin', () => {
  const env = buildBashEnv({ PATH: 'C:\\x' }, 'C:\\Git', false);
  assert.equal(env['PATH']!, [join('C:\\Git', 'usr', 'bin'), join('C:\\Git', 'mingw64', 'bin'), join('C:\\Git', 'cmd'), 'C:\\x'].join(';'));
});

test('normalizeWorkdir：MSYS 盘符、/tmp、相对路径与绝对路径', () => {
  const base = win ? 'D:\\ws' : '/ws';
  if (win) {
    assert.equal(normalizeWorkdir('/d/proj', base), 'D:\\proj');
    assert.equal(normalizeWorkdir('/tmp/x', base), join(tmpdir(), 'x'));
  }
  assert.equal(normalizeWorkdir('sub', base), resolve(base, 'sub'));
  assert.equal(normalizeWorkdir(undefined, base), resolve(base));
});

test('formatResult：与宿主 tool-bash 同形的 stderr / 退出码 / 超时 / 截断标记', () => {
  assert.equal(formatResult({ exitCode: 0, stdout: 'hi\n', stderr: '', timedOut: false, truncated: false }), 'hi\n');
  assert.equal(formatResult({ exitCode: 0, stdout: '', stderr: 'e', timedOut: false, truncated: false }), '[stderr]\ne');
  assert.equal(formatResult({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false }), '(no output)');
  const text = formatResult({ exitCode: 2, stdout: 'o', stderr: '', timedOut: true, truncated: true });
  assert.match(text, /output truncated/);
  assert.match(text, /timed out/);
  assert.match(text, /exit code: 2/);
});

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

test('runBash（原生）：stdout/stderr 分离与非零退出码', async (t) => {
  const bin = requireNative(t);
  const ok = await runBash({ binaryPath: bin.path, command: 'echo out; echo err >&2; exit 3', cwd: pkgRoot, timeoutMs: 30_000, maxOutputBytes: 30_000 });
  assert.equal(ok.exitCode, 3);
  assert.equal(ok.stdout, 'out\n');
  assert.equal(ok.stderr, 'err\n');
  assert.equal(ok.timedOut, false);
});

test('runBash 保留完整 UTF-8，并区分手动退出 124 与超时', async (t) => {
  const bin = requireNative(t);
  if (bin === undefined) return;
  const r = await runBash({ binaryPath: bin.path, command: "printf 'a🙂中'; exit 124", cwd: pkgRoot, timeoutMs: 30_000, maxOutputBytes: 8 });
  assert.equal(r.stdout, 'a🙂中');
  assert.equal(r.truncated, false);
  assert.equal(r.exitCode, 124);
  assert.equal(r.timedOut, false);
});

test('runBash（原生）：内建工具无需外部程序（ls/grep/wc/sed）', async (t) => {
  const bin = requireNative(t);
  const r = await runBash({
    binaryPath: bin.path,
    command: 'printf "b\\na\\n" | sort | grep a | sed "s/a/A/" | wc -l',
    cwd: pkgRoot,
    timeoutMs: 30_000,
    maxOutputBytes: 30_000,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.trim(), '1');
});

test('runBash（原生）：环境脱敏（DSH_* 与密钥变量不传入命令）', async (t) => {
  const bin = requireNative(t);
  const r = await runBash({
    binaryPath: bin.path,
    command: 'echo "[${DSH_X-none}][${MY_SECRET-none}][${KEEP-none}]"',
    cwd: pkgRoot,
    timeoutMs: 30_000,
    maxOutputBytes: 30_000,
    baseEnv: { ...process.env, DSH_X: '1', MY_SECRET: 's', KEEP: 'k' },
  });
  assert.equal(r.stdout.trim(), '[none][none][k]');
});

test('runBash（原生）：超时交给原生 shell，整棵进程树被杀并返回 124', async (t) => {
  const bin = requireNative(t);
  const started = Date.now();
  const r = await runBash({ binaryPath: bin.path, command: 'sleep 5', cwd: pkgRoot, timeoutMs: 300, maxOutputBytes: 30_000 });
  assert.equal(r.exitCode, 124);
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 5000);
});

test('runBash（原生）：abort 取消在途命令返回 130', async (t) => {
  const bin = requireNative(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const r = await runBash({ binaryPath: bin.path, command: 'sleep 5', cwd: pkgRoot, timeoutMs: 30_000, maxOutputBytes: 30_000, signal: controller.signal });
  assert.equal(r.exitCode, 130);
});

test('runBash（原生）：输出按头尾截断（每流上限）', async (t) => {
  const bin = requireNative(t);
  const r = await runBash({
    binaryPath: bin.path,
    command: 'i=0; while [ $i -lt 4000 ]; do echo "line-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; i=$((i+1)); done',
    cwd: pkgRoot,
    timeoutMs: 60_000,
    maxOutputBytes: 400,
  });
  assert.equal(r.exitCode, 0);
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.includes('line-0-'), 'head kept');
  assert.ok(r.stdout.includes('line-3999-'), 'tail kept');
  assert.match(r.stdout, /\n\[…\]\n/);
});

test('runBash（原生）：spawn 失败返回结构化 127，不抛错', async () => {
  const r = await runBash({ binaryPath: join(tmpdir(), 'no-such-streambash.exe'), command: 'echo x', cwd: pkgRoot, timeoutMs: 5000, maxOutputBytes: 1000 });
  assert.equal(r.exitCode, 127);
  assert.ok((r.error ?? '').length > 0);
});

test('runBash（Git Bash 回退）：仍可执行', async (t) => {
  const bash = requireBash(t);
  const r = await runBash({
    bashPath: bash.bashPath,
    ...(bash.gitRoot === undefined ? {} : { gitRoot: bash.gitRoot }),
    command: 'echo fallback',
    cwd: pkgRoot,
    timeoutMs: 30_000,
    maxOutputBytes: 30_000,
  });
  if (win && r.exitCode === 0xc0000142) {
    // STATUS_DLL_INIT_FAILED 可能发生在 MSYS 写出 stderr 之前。只有独立启动也失败才跳过。
    const direct = spawnSync(bash.bashPath, ['--noprofile', '--norc', '-c', 'echo fallback'], {
      cwd: pkgRoot, timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!direct.error && direct.status === r.exitCode) {
      t.skip('Git Bash 独立启动与插件回退都无法初始化 (0xC0000142)');
      return;
    }
  }
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.trim(), 'fallback');
});

// ---------------------------------------------------------------------------
// Cordis entry
// ---------------------------------------------------------------------------

interface Registered {
  definition: Record<string, unknown>;
  disposed: boolean;
}

function makeHost(options: {
  sandboxMode?: string;
  existing?: boolean;
  warnings?: string[];
} = {}): { ctx: Record<string, unknown>; registered: Registered; registerCalls: () => number } {
  let count = 0;
  const state: Registered = { definition: {}, disposed: false };
  const tools = {
    register(definition: Record<string, unknown>) {
      count += 1;
      state.definition = definition;
      return () => { state.disposed = true; };
    },
    get(name: string) {
      return options.existing === true && name === TOOL_NAME ? { name: TOOL_NAME } : undefined;
    },
  };
  const ctx = {
    get(service: string) {
      if (service === 'tools') return tools;
      if (service === 'logger') {
        return { warn: (message: string) => options.warnings?.push(message), info: () => {} };
      }
      if (service === 'sandboxPolicy') {
        return { resolve: () => ({ mode: options.sandboxMode ?? 'danger-full-access', workspaceRoot: process.cwd() }) };
      }
      return undefined;
    },
  };
  return { ctx, registered: state, registerCalls: () => count };
}

test('entry：注册 streambash，execute 走原生 shell，dispose 注销', async (t) => {
  const bin = requireNative(t);
  const host = makeHost();
  const handle = applyStreambash(host.ctx as never, { binaryPath: bin.path, announce: true });
  assert.equal(host.registerCalls(), 1);
  assert.equal(host.registered.definition['name'], TOOL_NAME);
  assert.equal(handle.toolName, TOOL_NAME);
  assert.equal(handle.native, true);
  assert.equal(handle.bashPath, bin.path);

  const execute = host.registered.definition['execute'] as (args: unknown, exec: unknown) => Promise<unknown>;
  const value = await execute({ command: 'echo from-entry' }, { agent: { session: { cwd: process.cwd() } } }) as {
    exitCode: number; stdout: string;
  };
  assert.equal(value.exitCode, 0);
  assert.equal(value.stdout.trim(), 'from-entry');

  handle();
  assert.equal(host.registered.disposed, true);
});

test('entry：cwd 作为 workdir 别名（宿主校验/run 谓词路径传 cwd）', async (t) => {
  const bin = requireNative(t);
  const host = makeHost();
  applyStreambash(host.ctx as never, { binaryPath: bin.path });
  const execute = host.registered.definition['execute'] as (args: unknown, exec: unknown) => Promise<unknown>;
  const value = await execute({ command: 'pwd', cwd: process.cwd() }, {}) as { exitCode: number; stdout: string };
  assert.equal(value.exitCode, 0);
  const norm = (p: string): string => p.split(String.fromCharCode(92)).join('/').toLowerCase();
  assert.equal(norm(value.stdout.trim()), norm(process.cwd()));
});

test('entry：已有同名工具时让位（不覆盖、不报错）', () => {
  const host = makeHost({ existing: true });
  applyStreambash(host.ctx as never, { binaryPath: nativeExe });
  assert.equal(host.registerCalls(), 0);
});

test('entry：原生与 Git Bash 都没有时只告警、不注册', () => {
  const warnings: string[] = [];
  const host = makeHost({ warnings });
  applyStreambash(host.ctx as never, { binaryPath: join(tmpdir(), 'no.exe'), bashPath: join(tmpdir(), 'no-bash.exe') });
  assert.equal(host.registerCalls(), 0);
  assert.ok(warnings.some((w) => w.includes('streambash')));
});

test('entry：缺失宿主沙箱时 read-only 与 workspace-write 都拒绝执行', async (t) => {
  const bin = requireNative(t);
  const ro = makeHost({ sandboxMode: 'read-only' });
  applyStreambash(ro.ctx as never, { binaryPath: bin.path });
  const roExec = ro.registered.definition['execute'] as (args: unknown, exec: unknown) => Promise<unknown>;
  await assert.rejects(() => roExec({ command: 'echo x' }, { agent: { session: {} } }), /read-only/);

  const rw = makeHost({ sandboxMode: 'workspace-write' });
  applyStreambash(rw.ctx as never, { binaryPath: bin.path });
  const rwExec = rw.registered.definition['execute'] as (args: unknown, exec: unknown) => Promise<unknown>;
  await assert.rejects(() => rwExec({ command: 'echo ok' }, { agent: { session: {} } }), /workspace-write/);
});

test('entry：未知参数 / 空命令 / 非法 timeoutMs 快速失败', async (t) => {
  const bin = requireNative(t);
  const host = makeHost();
  applyStreambash(host.ctx as never, { binaryPath: bin.path });
  const execute = host.registered.definition['execute'] as (args: unknown, exec: unknown) => Promise<unknown>;
  await assert.rejects(() => execute({ command: 'echo x', nope: 1 }, {}), /unknown argument/);
  await assert.rejects(() => execute({ command: '   ' }, {}), /non-empty/);
  await assert.rejects(() => execute({ command: 'echo x', timeoutMs: -1 }, {}), /positive number/);
});

test('默认配置：超时与输出上限是有限值（不允许 0 = 无限制）', () => {
  assert.ok(DEFAULTS.timeoutMs > 0);
  assert.ok(DEFAULTS.maxTimeoutMs >= DEFAULTS.timeoutMs);
  assert.ok(DEFAULTS.maxOutputBytes > 0);
});

test('streambash 产物随包：bin/streambash.exe 与 bin/streambash.sh 至少存在其一', () => {
  const exe = join(pkgRoot, 'bin', 'streambash.exe');
  const sh = join(pkgRoot, 'bin', 'streambash.sh');
  assert.ok(existsSync(exe) || existsSync(sh));
});

test('evicted diagnostics survive UTF-8 splits and wraparound within the byte budget', async () => {
  const { HeadTail } = await import('../src/entry/streambash.ts');
  const data = Buffer.from('首行\n' + '正常行\n'.repeat(100) +
    '\x1b[31mAssertionError: 数值不符🙂\x1b[0m\n'.repeat(2) + '完成\n'.repeat(130) + '末行');
  const outputs = new Set<string>();
  for (const width of [1, 7, 91, 255, 512, 677, data.length]) {
    const cap = new HeadTail(512);
    for(let i=0; i<data.length; i+=width) cap.push(data.subarray(i,i+width));
    const text = cap.text(true);
    assert.ok(text.startsWith('首行') && text.endsWith('末行'));
    assert.equal(text.match(/AssertionError: 数值不符🙂/g)?.length,1);
    assert.ok(Buffer.byteLength(text) <= 512);
    assert.doesNotMatch(text, /\uFFFD|\x1b/);
    assert.doesNotMatch(cap.text(), /AssertionError/);
    outputs.add(text);
  }
  assert.equal(outputs.size,1);
});

test('binary and giant lines cannot crowd out a later diagnostic', async () => {
  const { HeadTail } = await import('../src/entry/streambash.ts');
  const cap = new HeadTail(512);
  cap.push(Buffer.from('a'.repeat(700)+'\nERROR: secret\0binary\nERROR: '+ 'w'.repeat(200000)+'\nfatal: missing path\n'+'z'.repeat(800)));
  assert.match(cap.text(true),/fatal: missing path/);
  assert.doesNotMatch(cap.text(true),/ERROR:/);
});

test('failed native shell exposes omitted diagnostic via runBash',async t=>{
  const bin=requireNative(t);
  const x=await runBash({ binaryPath:bin.path, cwd:pkgRoot,timeoutMs:10000,maxOutputBytes:400,
    command:"echo " + 'a'.repeat(500) + "; echo 'error TS2322: mismatch'; echo " + 'z'.repeat(500) + "; exit 2" });
  assert.equal(x.exitCode,2);
  assert.match(x.stdout,/TS2322: mismatch/);
});

test('bulk scanner skips ordinary complete lines without losing split error markers',async()=>{
  const { HeadTail }=await import('../src/entry/streambash.ts');
  for(const n of [1,3,5,8]){
    const cap=new HeadTail(512);
    const plain='ok\n'.repeat(800);
    const marker='TypeError: marker';
    // Tail length is 205. Align the eviction boundary inside the error.
    const all=Buffer.from(plain+marker+'\n'+plain);
    const cut=plain.length+n+205;
    cap.push(all.subarray(0,cut)); cap.push(all.subarray(cut));
    assert.match(cap.text(true),/TypeError: marker/);
  }
});

test('review: both normal and diagnostic output include separators in their byte budgets',async()=>{
  const { HeadTail }=await import('../src/entry/streambash.ts');
  for(const cap of [0,1,2,3,4,5,6,7,8,9,10,11,21,40,128,256,400,512]){
    const bytes=Buffer.from('例🙂abc'.repeat(119)+'\nAssertionError: 错误\n'+'a🙂尾'.repeat(114));
    const normalized=new Set();
    for(const size of [1,13,300,4096]){
      const capture=new HeadTail(cap);
      for(let i=0;i<bytes.length;i+=size)capture.push(bytes.subarray(i,i+size));
      for(const failed of [false,true]){
        const text=capture.text(failed);
        assert.ok(Buffer.byteLength(text)<=cap,'cap '+cap+' size '+size);
        assert.ok(!text.includes('\ufffd'));
      }
      normalized.add(capture.text());
    }
    assert.equal(normalized.size,1,'cap '+cap);
  }
  const cap=new HeadTail(10);
  cap.push(Buffer.alloc(10,255));
  assert.ok(Buffer.byteLength(cap.text())<=10);
  assert.equal(cap.truncated,true);
});

test('review: a configured maximum limits the default and submillisecond timeouts remain bounded',async t=>{
  const bin=requireNative(t);
  const host=makeHost();
  applyStreambash(host.ctx as never,{ binaryPath:bin.path, maxTimeoutMs:200 });
  assert.equal(host.registered.definition.timeoutMs,10200);
  const exec=host.registered.definition.execute as (args:unknown)=>Promise<{exitCode:number;timedOut:boolean}>;
  for (const args of [{},{timeoutMs:0.5},{timeoutMs:1e6}]) {
    const result=await exec({command:'sleep 1',...args});
    assert.equal(result.timedOut,true,JSON.stringify(args));
    assert.equal(result.exitCode,124);
  }
});

test('review: present sandbox policy must return a mode to execute',async t=>{
  const bin=requireNative(t);
  const host=makeHost({sandboxMode:''});
  applyStreambash(host.ctx as never,{binaryPath:bin.path});
  const exec=host.registered.definition.execute as (args:unknown)=>Promise<unknown>;
  await assert.rejects(()=>exec({command:'echo ignored'}),/policy returned no mode/);
});

test('UNC workdir checks compare normalized directory components', { skip: process.platform !== 'win32' }, () => {
  const base = '\\\\server\\share\\job';
  assert.equal(normalizeWorkdir('sub', base), join(base, 'sub'));
  assert.equal(normalizeWorkdir('//server/share/job/sub', base), join(base, 'sub'));
  for (const dir of ['../other', base+'-other', base+'\\..\\elsewhere', '//server/other/job']) {
    assert.throws(() => normalizeWorkdir(dir, base), /network share/);
  }
});

test('reject invalid workdir before executing and trim policy mode', { skip: !hasNative }, async () => {
  for (const mode of ['read-only ', 'workspace-write']) {
    const host = makeHost({sandboxMode: mode});
    applyStreambash(host.ctx as never, {binaryPath: nativeExe});
    const execute = host.registered.definition.execute as (args: unknown) => Promise<unknown>;
    for (const key of ['cwd', 'workdir']) {
      await assert.rejects(() => execute({command: 'echo bad', [key]: 5}), /must be a string/);
    }
    if (mode.trim() === 'read-only') {
      await assert.rejects(() => execute({command: 'echo bad'}), /read-only/);
    }
  }
});
