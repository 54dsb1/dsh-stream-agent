// entry/streambash.ts —— streambash：零依赖原生 POSIX shell（Windows）
//
// v2 与 v1 的区别：
//   · v1 是 Git for Windows 的桥接：探测 usr\bin\bash.exe，每次 spawn 一个 bash。
//     功能全，但依赖用户安装 Git，冷启动 ~230 ms（bash 解释器启动）。
//   · v2 是 src/native 里的自研 shell：无外部依赖、无登录壳、不加载 profile，
//     ls/cat/grep/find/sed/… 全部内建（热路径零子进程），冷启动与 cmd 同级。
//     只有本 shell 未实现的语法才回退 Git Bash（可选，默认开）。
//
// 工具层仍然只做三件事：受控 spawn、进程树超时、头尾截断。结果文本与宿主
// tool-bash 同形（`[stderr]` / `[exit code: N]`），模型不需要学新格式。
//
// 安全边界：
//   · 直接 spawn 子进程，不经过 DSH sandbox；会话策略明确 read-only 时拒绝执行。
//   · 环境默认脱敏：DSH_* 与名字含 KEY/PASSWORD/…/TOKEN 的变量不传给命令。
//
// 本地命令行：bin/streambash.exe -c '...'（同一份二进制）。

import { spawn, spawnSync,                   } from 'node:child_process';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { asPluginEffect, getService } from './cordis-compat.js';
import { makeWarn,                  } from './adapter-kit.js';

export const name = 'stream-agent-streambash';
export const inject = ['tools'];
export const TOOL_NAME = 'streambash';
export const STREAMBASH_VERSION = '2.0.0';

                                   
                                             
                    
                                                                              
                      
                                                   
                    
                                
                     
                                  
                        
                                                      
                          
                          
                     
                                        
                            
                                       
                     
                        
                     
 

export const DEFAULTS = Object.freeze({
  enabled: true,
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  maxOutputBytes: 30_000,
  scrubEnv: true,
  enforceReadOnly: true,
  fallback: true,
});

                               
                               
                   
                   
                                                                            
 

                                 
               
                                                
 

                             
                   
                 
                 
                    
                     
                 
 

// ---------------------------------------------------------------------------
// 原生二进制探测
// ---------------------------------------------------------------------------

function isFile(path        )          {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function here()         {
  try {
    return fileURLToPath(new URL('.', import.meta.url));
  } catch {
    return process.cwd();
  }
}

/** 包内候选：dist/entry → ../streambash/，src/entry → ../../bin/。 */
function packageCandidates()           {
  const dir = here().replace(/[\\/]+$/, '');
  return [
    join(dir, '..', 'streambash', 'streambash.exe'),
    join(dir, '..', '..', 'bin', 'streambash.exe'),
    join(dir, '..', '..', 'dist', 'streambash', 'streambash.exe'),
  ];
}

/** 解析原生 shell；显式配置/环境变量 > 包内产物 > PATH。 */
export function resolveNative(config                   = {})                             {
  const explicit = config.binaryPath !== undefined && config.binaryPath !== '' ? config.binaryPath : process.env['STREAMBASH_BIN'];
  if (explicit !== undefined && explicit !== '') {
    return isFile(explicit) ? { path: resolve(explicit), source: config.binaryPath !== undefined ? 'config' : 'env' } : undefined;
  }
  for (const candidate of packageCandidates()) {
    if (isFile(candidate)) return { path: resolve(candidate), source: 'package' };
  }
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, 'streambash.exe');
    if (isFile(candidate)) return { path: resolve(candidate), source: 'path' };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Git Bash 回退探测（仅在原生二进制缺席或语法不支持时使用）
// ---------------------------------------------------------------------------

function preferRealBash(candidate        )         {
  const normalized = process.platform === 'win32' ? candidate.replace(/\//g, '\\') : candidate;
  if (!isFile(normalized)) return normalized;
  if (/\\bin\\bash\.exe$/i.test(normalized) && !/\\usr\\bin\\bash\.exe$/i.test(normalized)) {
    const alt = normalized.replace(/\\bin\\bash\.exe$/i, '\\usr\\bin\\bash.exe');
    if (isFile(alt)) return alt;
  }
  return normalized;
}

function gitRootOf(bashPath        )                     {
  const real = bashPath.replace(/\//g, '\\');
  if (/\\usr\\bin\\bash\.exe$/i.test(real)) return real.slice(0, -'\\usr\\bin\\bash.exe'.length) || undefined;
  if (/\\bin\\bash\.exe$/i.test(real)) return real.slice(0, -'\\bin\\bash.exe'.length) || undefined;
  return undefined;
}

let registryCache                  = null;
function registryGitRoots()           {
  if (registryCache !== null) return registryCache;
  registryCache = [];
  if (process.platform !== 'win32') return registryCache;
  for (const hive of ['HKLM', 'HKCU']) {
    for (const key of ['SOFTWARE\\GitForWindows', 'SOFTWARE\\WOW6432Node\\GitForWindows']) {
      try {
        const out = spawnSync('reg.exe', ['query', `${hive}\\${key}`, '/v', 'InstallPath'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
        });
        if (out.status !== 0 || typeof out.stdout !== 'string') continue;
        const match = /InstallPath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(out.stdout);
        if (match !== null && match[1] !== undefined) registryCache.push(match[1].trim());
      } catch {
        // 注册表不可读：继续其它路径
      }
    }
  }
  return registryCache;
}

function* shellCandidates()                                                              {
  const env = process.env;
  if (process.platform === 'win32') {
    const roots = [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)'], env['LOCALAPPDATA'], env['USERPROFILE']];
    for (const root of roots) {
      if (root === undefined || root === '') continue;
      yield { path: join(root, 'Git', 'usr', 'bin', 'bash.exe'), source: 'install-dir' };
      yield { path: join(root, 'Git', 'bin', 'bash.exe'), source: 'install-dir' };
      yield { path: join(root, 'scoop', 'apps', 'git', 'current', 'usr', 'bin', 'bash.exe'), source: 'install-dir' };
    }
    for (const root of registryGitRoots()) {
      yield { path: join(root, 'usr', 'bin', 'bash.exe'), source: 'registry' };
      yield { path: join(root, 'bin', 'bash.exe'), source: 'registry' };
    }
    for (const rawDir of (env['PATH'] ?? '').split(';')) {
      const dir = rawDir.replace(/^"|"$/g, '');
      if (dir === '') continue;
      yield { path: join(dir, 'bash.exe'), source: 'path' };
      yield { path: join(dir, 'usr', 'bin', 'bash.exe'), source: 'path' };
      yield { path: join(dir, '..', 'usr', 'bin', 'bash.exe'), source: 'path' };
    }
  } else {
    yield { path: '/bin/bash', source: 'system' };
    yield { path: '/usr/bin/bash', source: 'system' };
    yield { path: '/usr/local/bin/bash', source: 'system' };
    for (const dir of (env['PATH'] ?? '').split(':')) {
      if (dir !== '') yield { path: join(dir, 'bash'), source: 'system' };
    }
  }
}

/** 解析 Git Bash 回退解释器；全部失败返回 undefined。 */
export function resolveBash(config                   = {})                           {
  const explicit = config.bashPath !== undefined && config.bashPath !== '' ? config.bashPath : undefined;
  if (explicit !== undefined) {
    const real = preferRealBash(explicit);
    if (!isFile(real)) return undefined;
    const gitRoot = gitRootOf(real);
    return { bashPath: real, ...(gitRoot === undefined ? {} : { gitRoot }), source: 'config' };
  }
  const fromEnv = process.env['STREAMBASH_BASH'];
  if (fromEnv !== undefined && fromEnv !== '') {
    const real = preferRealBash(fromEnv);
    if (isFile(real)) {
      const gitRoot = gitRootOf(real);
      return { bashPath: real, ...(gitRoot === undefined ? {} : { gitRoot }), source: 'env' };
    }
  }
  for (const candidate of shellCandidates()) {
    const real = preferRealBash(candidate.path);
    if (!isFile(real)) continue;
    if (real.split(String.fromCharCode(92)).join('/').toLowerCase().endsWith('/windows/system32/bash.exe')) continue;
    const gitRoot = gitRootOf(real);
    return { bashPath: real, ...(gitRoot === undefined ? {} : { gitRoot }), source: candidate.source };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 环境与工作目录
// ---------------------------------------------------------------------------

const ENV_STRIP = ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'CDPATH']         ;
const SECRET_ENV = /(KEY|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL)/i;

/** 构造子进程环境：确定性 shell 变量；默认脱敏。原生 shell 自己处理 PATH。 */
export function buildBashEnv(
  base                   ,
  gitRoot                    ,
  scrub = true,
)                    {
  const env                    = { ...base };
  if (scrub) {
    for (const key of Object.keys(env)) {
      if (key.startsWith('DSH_') || SECRET_ENV.test(key)) delete env[key];
    }
  }
  for (const key of ENV_STRIP) delete env[key];
  env['NO_COLOR'] = '1';
  env['TERM'] = 'dumb';
  env['PAGER'] = 'cat';
  env['GIT_PAGER'] = 'cat';
  if (env['LANG'] === undefined || env['LANG'] === '') env['LANG'] = 'en_US.UTF-8';
  if (gitRoot !== undefined) {
    const dirs = [join(gitRoot, 'usr', 'bin'), join(gitRoot, 'mingw64', 'bin'), join(gitRoot, 'cmd')];
    const old = env['PATH'] ?? '';
    env['PATH'] = [...dirs, ...(old === '' ? [] : [old])].join(';');
  }
  return env;
}

function isUncLike(path        )          {
  return /^\\\\/.test(path) || /^\/\//.test(path);
}

/** MSYS 写法 `/d/x`、`/tmp/x` 换成 Windows 路径；相对路径按 base 解析。 */
export function normalizeWorkdir(workdir                    , base        )         {
  const win = process.platform === 'win32';
  let raw = workdir === undefined || workdir === '' ? base : workdir;
  if (win) {
    if (/^\/[a-zA-Z](\/|$)/.test(raw)) raw = raw[1] .toUpperCase() + ':' + (raw.slice(2) === '' ? '\\' : raw.slice(2));
    if (raw === '/tmp' || raw.startsWith('/tmp/')) raw = join(tmpdir(), raw.slice(4));
    if (isUncLike(raw)) {
      const baseUnc = isUncLike(base);
      const rel = baseUnc ? (raw.toLowerCase().startsWith(base.toLowerCase()) ? raw.slice(base.length) : '..') : '..';
      if (rel.startsWith('..')) throw new Error(`streambash: workdir on a network share is not allowed: ${raw}`);
    }
  }
  return isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
}

function cwdOf(agent         )                     {
  const a = agent                                                                                                               ;
  if (a === undefined || a === null) return undefined;
  const candidates = [a.session?.cwd, a.session?.workspace, a.session?.header?.cwd, a.cwd];
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

function assertNotReadOnly(ctx         , exec         )       {
  const policy = getService                                                             (ctx, 'sandboxPolicy');
  // 无策略服务 = 宿主没有声明沙箱语义（既有行为：不介入）。
  if (policy === undefined || typeof policy.resolve !== 'function') return;
  const agent = (exec                                                 )?.agent;
  let mode                    ;
  try {
    // 缺 agent/session 也要问一次策略（按会话默认解析）；解析失败 = 无法判定 → fail-closed。
    mode = policy.resolve({ session: agent?.session })?.mode;
  } catch (error) {
    throw new Error(`streambash: sandbox policy unavailable (${error instanceof Error ? error.message : String(error)}); refusing to run (fail-closed)`);
  }
  if (mode === 'read-only') {
    throw new Error('streambash: the session is read-only; the command was not run (use pwsh for host-sandboxed reads)');
  }
}

// ---------------------------------------------------------------------------
// 输出（头尾保留）
// ---------------------------------------------------------------------------

/** 去掉尾部不完整的 UTF-8 序列（最多 3 字节）。 */
function trimIncompleteTail(buf        )         {
  let cut = buf.length;
  for (let k = 1; k <= 3 && k <= buf.length; k += 1) {
    const b = buf[buf.length - k] ;
    if ((b & 0xc0) !== 0x80) {
      const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : 4;
      if (k < need) cut = buf.length - k;
      break;
    }
  }
  return buf.subarray(0, cut).toString('utf8');
}

/** 去掉头部孤立的续字节（从字符边界开始解码）。 */
function trimContinuationHead(buf        )         {
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start]  & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

class HeadTail {
           #cap        ;
           #headCap        ;
           #tailCap        ;
           #head           = [];
           #tail           = [];
  #headLen = 0;
  #tailLen = 0;
  #total = 0;

  constructor(cap        ) {
    this.#cap = Math.max(1, Math.floor(cap));
    this.#headCap = Math.floor(this.#cap * 0.6);
    this.#tailCap = this.#cap - this.#headCap;
  }

  push(chunk        )       {
    this.#total += chunk.length;
    let rest = chunk;
    if (this.#headLen < this.#headCap) {
      const take = Math.min(rest.length, this.#headCap - this.#headLen);
      if (take > 0) {
        this.#head.push(rest.subarray(0, take));
        this.#headLen += take;
        rest = rest.subarray(take);
      }
    }
    if (rest.length === 0) return;
    if (this.#tailCap === 0) return;
    this.#tail.push(rest);
    this.#tailLen += rest.length;
    while (this.#tailLen > this.#tailCap) {
      const first = this.#tail[0];
      if (first === undefined) break;
      const over = this.#tailLen - this.#tailCap;
      if (first.length <= over) {
        this.#tail.shift();
        this.#tailLen -= first.length;
      } else {
        this.#tail[0] = first.subarray(over);
        this.#tailLen -= over;
      }
    }
  }

  text()         {
    // 截断点回退到 UTF-8 字符边界：按字节硬切会把多字节字符切成 U+FFFD，
    // 甚至拼出"另一个合法汉字"（中文/emoji 输出会制造假证据）。
    return trimIncompleteTail(Buffer.concat(this.#head)) + trimContinuationHead(Buffer.concat(this.#tail));
  }

  get truncated()          {
    return this.#total > this.#cap;
  }

  get total()         {
    return this.#total;
  }
}

function killTree(child              )       {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const fallback = ()       => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } };
      killer.on('error', fallback);
      killer.on('close', fallback);
    } catch {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

                             
                  
              
                    
                         
                       
                     
                              
                                        
                      
                                
                    
                   
                                                        
                     
 

/** 执行一条命令；超时/中止都杀整棵进程树。永不拒绝（spawn 失败也返回结构化结果）。 */
export function runBash(options            )                      {
  const isNative = options.binaryPath !== undefined;
  const exe = isNative ? options.binaryPath  : options.bashPath;
  if (exe === undefined || exe === '') {
    return Promise.resolve({
      exitCode: 127, stdout: '', stderr: '', timedOut: false, truncated: false,
      error: 'streambash: no native binary and no Git Bash fallback found',
    });
  }
  const env = buildBashEnv(options.baseEnv ?? process.env, isNative ? undefined : options.gitRoot, options.scrubEnv !== false);
  const argv = isNative
    ? [exe, '-c', options.command, '--timeout-ms', String(options.timeoutMs), ...(options.fallback === false ? ['--no-fallback'] : [])]
    : [exe, '--noprofile', '--norc', '-c', options.command];

  return new Promise            ((done) => {
    if (options.signal?.aborted === true) {
      done({ exitCode: 130, stdout: '', stderr: '', timedOut: false, truncated: false, error: 'cancelled' });
      return;
    }
    let child              ;
    try {
      child = spawn(argv[0] , argv.slice(1), {
        cwd: options.cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      done({ exitCode: 127, stdout: '', stderr: '', timedOut: false, truncated: false, error: String(error) });
      return;
    }
    const out = new HeadTail(options.maxOutputBytes);
    const err = new HeadTail(options.maxOutputBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError                    ;
    let timer                            ;
    let hardTimer                            ;
    const finish = (exitCode        )       => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      options.signal?.removeEventListener('abort', onAbort);
      try { child.stdout?.destroy(); } catch { /* 已关闭 */ }
      try { child.stderr?.destroy(); } catch { /* 已关闭 */ }
      try { child.unref(); } catch { /* 已退出 */ }
      const result             = {
        exitCode,
        stdout: out.text(),
        stderr: err.text(),
        timedOut,
        truncated: out.truncated || err.truncated,
      };
      const problems           = [];
      if (spawnError !== undefined) problems.push(spawnError);
      else if (aborted) problems.push('cancelled');
      else if (timedOut) problems.push(`timed out after ${options.timeoutMs} ms`);
      if (problems.length > 0) result.error = problems.join('; ');
      done(result);
    };
    const onAbort = ()       => {
      aborted = true;
      killTree(child);
    };
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      hardTimer = setTimeout(() => finish(124), 3_000);
    }, options.timeoutMs);
    if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk        ) => out.push(chunk));
    child.stderr?.on('data', (chunk        ) => err.push(chunk));
    child.on('error', (error) => {
      spawnError = String(error);
      finish(127);
    });
    child.on('close', (code) => {
      if (timedOut) finish(124);
      else if (aborted) finish(130);
      else if (code === 124) { timedOut = true; finish(124); }
      else if (code !== null) finish(code);
      else finish(127);
    });
  });
}

// ---------------------------------------------------------------------------
// 结果修饰（与宿主 tool-bash 同形，只保留模型需要的信息）
// ---------------------------------------------------------------------------

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['exitCode', 'stdout', 'stderr', 'timedOut', 'truncated'],
  properties: {
    exitCode: { type: 'integer' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    timedOut: { type: 'boolean' },
    truncated: { type: 'boolean' },
    error: { type: 'string' },
  },
});

/** 模型可见文本：stdout + [stderr] + 标记行，不做任何包装。 */
export function formatResult(v            )         {
  let body = v.stdout;
  if (v.stderr !== '') {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n';
    body += '[stderr]\n' + v.stderr;
  }
  if (body.length === 0) body = '(no output)';
  const marks           = [];
  if (v.truncated) marks.push('[output truncated (head and tail kept)]');
  if (v.error !== undefined) marks.push(`[error: ${v.error}]`);
  if (v.timedOut) marks.push('[timed out; process tree killed]');
  if (v.exitCode !== 0) marks.push(`[exit code: ${v.exitCode}]`);
  return [body, ...marks].join('\n');
}

const DESCRIPTION = [
  'Run a POSIX shell command or multi-line script.',
  'Backed by streambash: a self-contained shell with built-in ls/cat/grep/find/sed/sort/mkdir/rm/cp/mv/…;',
  'external programs on PATH (git, node, python, …) still run normally. No Git Bash or login shell is involved.',
  'Use POSIX syntax: forward slashes, $VAR, && / ||, pipes; do NOT use PowerShell syntax.',
  'workdir defaults to the session workspace. The whole process tree is killed on timeout.',
].join(' ');

// ---------------------------------------------------------------------------
// Cordis entry
// ---------------------------------------------------------------------------

function logInfo(ctx         , message        )       {
  const logger = getService                                  (ctx, 'logger');
  if (typeof logger?.info === 'function') logger.info(message);
  else console.error(message);
}

function hasTool(tools         , toolName        )          {
  const service = tools     
                                
                                                                       
   ;
  try {
    if (typeof service.get === 'function' && service.get(toolName) !== undefined) return true;
  } catch {
    // 歧义/不可用：继续用 getAll 判定
  }
  try {
    return (service.getAll?.(undefined) ?? []).some((tool) => tool.name === toolName);
  } catch {
    return false;
  }
}

                                   
                   
                                       
                   
                  
                      
 

/** 注册 `streambash` 工具；原生 shell 与 Git Bash 都没有时只告警、不注册。 */
export default function apply(ctx             , config                   = {})                                  {
  const warn = makeWarn(ctx, 'streambash');
  const tools = getService  
                                                               
    (ctx, 'tools');
  let disposed = false;
  const handle                   = {
    toolName: TOOL_NAME,
    bashPath: '',
    native: false,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unregister?.();
    },
  };
  let unregister                          ;

  if (config.enabled === false) {
    return asPluginEffect(handle);
  }
  if (tools === undefined || typeof tools.register !== 'function') {
    warn('tools.register 不可用：streambash 未注册（tf-bash 继续走宿主 shell）');
    return asPluginEffect(handle);
  }
  if (hasTool(tools, TOOL_NAME)) {
    warn(`${TOOL_NAME} 已由其它插件注册：本 entry 让位（不覆盖别人的工具）`);
    return asPluginEffect(handle);
  }
  const native = resolveNative(config);
  const fallbackBash = native === undefined ? resolveBash(config) : undefined;
  if (native === undefined && fallbackBash === undefined) {
    warn(
      '未找到原生 streambash 二进制，也没有可用的 Git Bash：streambash 未注册。'
      + '跑 npm run build:streambash 生成 bin/streambash.exe，或安装 Git for Windows。',
    );
    return asPluginEffect(handle);
  }
  handle.bashPath = native !== undefined ? native.path : fallbackBash .bashPath;
  handle.native = native !== undefined;

  const defaultTimeout = positive(config.timeoutMs, DEFAULTS.timeoutMs);
  const maxTimeout = Math.max(defaultTimeout, positive(config.maxTimeoutMs, DEFAULTS.maxTimeoutMs));
  const maxOutputBytes = positive(config.maxOutputBytes, DEFAULTS.maxOutputBytes);
  const defaultCwd = getService                               (ctx, 'workingDirectory')?.defaultDirectory ?? process.cwd();
  const scrubEnv = config.scrubEnv !== false;
  const enforceReadOnly = config.enforceReadOnly !== false;
  const fallback = config.fallback !== false;

  const definition                          = {
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'POSIX shell command or multi-line script.' },
        workdir: { type: 'string', description: 'Working directory (absolute, or relative to the session workspace). Defaults to the workspace.' },
        cwd: { type: 'string', description: 'Alias of workdir (host verification/run-predicate paths pass cwd).' },
        timeoutMs: { type: 'number', description: `Timeout in ms (default ${defaultTimeout}, max ${maxTimeout}); the whole process tree is killed on expiry.` },
        description: { type: 'string', description: 'Optional short human-readable description.' },
        sandbox_permissions: { type: 'string', description: 'Accepted for host-tool compatibility; streambash runs locally.' },
        justification: { type: 'string', description: 'Accepted for host-tool compatibility.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    timeoutMs: maxTimeout + 10_000,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args         , value            ) => [{ type: 'text', text: formatResult(value) }],
    },
    async execute(args         , exec          = {})                      {
      const a = (args !== null && typeof args === 'object' ? args : {})                           ;
      const known = ['command', 'workdir', 'cwd', 'timeoutMs', 'description', 'sandbox_permissions', 'justification'];
      const extra = Object.keys(a).filter((key) => !known.includes(key));
      if (extra.length > 0) {
        throw new Error(`streambash: unknown argument(s) ${extra.join(', ')}; accepted: ${known.join(', ')}`);
      }
      if (typeof a['command'] !== 'string' || a['command'].trim() === '') {
        throw new Error('streambash: command must be a non-empty string');
      }
      let timeoutMs = a['timeoutMs'] === undefined ? defaultTimeout : a['timeoutMs'];
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error('streambash: timeoutMs must be a positive number');
      }
      timeoutMs = Math.min(timeoutMs, maxTimeout);
      const e = exec                                                            ;
      if (enforceReadOnly) assertNotReadOnly(ctx, exec);
      const base = typeof e.cwd === 'string' && e.cwd !== '' ? e.cwd : (cwdOf(e.agent) ?? defaultCwd);
      const requestedWorkdir = typeof a['workdir'] === 'string' ? a['workdir'] : (typeof a['cwd'] === 'string' ? a['cwd'] : undefined);
      const cwd = normalizeWorkdir(requestedWorkdir, base);
      let dirOk = false;
      try { dirOk = statSync(cwd).isDirectory(); } catch { dirOk = false; }
      if (!dirOk) throw new Error(`streambash: workdir is not an existing directory: ${cwd}`);
      const common             = {
        command: a['command'],
        cwd,
        timeoutMs,
        maxOutputBytes,
        ...(e.signal === undefined ? {} : { signal: e.signal }),
        scrubEnv,
      };
      if (native !== undefined) {
        return runBash({ ...common, binaryPath: native.path, fallback });
      }
      return runBash({
        ...common,
        bashPath: fallbackBash .bashPath,
        ...(fallbackBash .gitRoot === undefined ? {} : { gitRoot: fallbackBash .gitRoot }),
      });
    },
  };

  try {
    unregister = tools.register(definition);
  } catch (error) {
    warn(`streambash 注册失败（工具名冲突或定义不合法）：${String(error)}`);
    return asPluginEffect(handle);
  }
  if (config.announce === true) {
    const detail = native !== undefined
      ? `${native.path}; source=${native.source}`
      : `${fallbackBash .bashPath}; source=${fallbackBash .source} (Git Bash fallback: native binary missing)`;
    logInfo(ctx, `[streambash] registered (${detail})`);
  }
  return asPluginEffect(handle);
}

function positive(value                    , fallback        )         {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
