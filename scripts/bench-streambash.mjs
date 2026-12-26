// scripts/bench-streambash.mjs —— 启动与热路径开销对比（同一台机器、同一热身次数）
//
// 用法：npm run bench:streambash [-- --runs 9]
//
// 对比：
//   · cmd /c exit                    —— Windows 命令行冷启动基线
//   · streambash -c 'exit 0'         —— 插件工具调用的等价成本（一次进程启动）
//   · streambash -c 'cat|grep|wc'    —— 全内建管道（各段由独立子 Shell 执行）
//   · bash --noprofile --norc -c …   —— Git Bash 桥接的等价成本
//   · PowerShell 5.1 -NoProfile      —— 原 pwsh 方案
//
// 注意：绝对值受磁盘、杀软、首跑缓存影响极大。新编译的未签名 exe 首次运行可能被杀软
// 扫描数十秒；务必先热身，只做同机相对比较。

import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runsArg = process.argv.indexOf('--runs');
const runs = runsArg === -1 ? 7 : Math.max(1, Number(process.argv[runsArg + 1]) || 7);

let native;
let bash;
try {
  const module = await import(new URL('../src/entry/streambash.ts', import.meta.url).href);
  native = module.resolveNative();
  bash = module.resolveBash();
} catch {
  native = undefined;
  bash = undefined;
}
const exe = resolve(pkgRoot, 'bin', 'streambash.exe');
if (native === undefined && existsSync(exe)) native = { path: exe };
if (native === undefined) {
  console.error('[bench] 未找到原生 streambash（先跑 npm run build:streambash）');
  process.exit(1);
}

const win = process.platform === 'win32';
const cases = [];
if (win) cases.push(['cmd /c exit', 'C:/Windows/System32/cmd.exe', ['/d', '/s', '/c', 'exit 0']]);
cases.push(['streambash exit', native.path, ['-c', 'exit 0']]);
cases.push([
  'streambash builtins',
  native.path,
  ['-c', 'cat package.json | grep name | wc -l'],
]);
if (bash !== undefined) {
  cases.push(['bash direct', bash.bashPath, ['--noprofile', '--norc', '-c', 'exit 0']]);
  cases.push(['bash builtins', bash.bashPath, ['--noprofile', '--norc', '-c', 'cat package.json | grep name | wc -l']]);
}
if (win) {
  const ps = existsSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
    ? 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
    : 'pwsh.exe';
  cases.push(['powershell', ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0']]);
}

function timeOnce(cmd, args, cwd) {
  const started = performance.now();
  const result = spawnSync(cmd, args, { cwd, stdio: 'ignore', windowsHide: true, timeout: 120_000 });
  return { ms: performance.now() - started, status: result.status, error: result.error?.code };
}

console.log(`[bench] streambash = ${native.path}`);
if (bash !== undefined) console.log(`[bench] git bash   = ${bash.bashPath}`);
console.log(`[bench] runs = ${runs}（首跑不计入）\n`);
for (const [name, cmd, args] of cases) {
  timeOnce(cmd, args, pkgRoot); // 热身
  const samples = [];
  let error;
  for (let i = 0; i < runs; i++) {
    const one = timeOnce(cmd, args, pkgRoot);
    if (one.error !== undefined) { error = one.error; break; }
    samples.push(one.ms);
  }
  if (error !== undefined) {
    console.log(`${name.padEnd(20)} unavailable (${error})`);
    continue;
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  console.log(
    `${name.padEnd(20)} median ${median.toFixed(0).padStart(6)} ms   min ${samples[0].toFixed(0).padStart(6)} ms   max ${samples.at(-1).toFixed(0).padStart(6)} ms`,
  );
}
console.log('\n[bench] 提示：新 exe 首跑可能被杀软扫描；"streambash builtins" 不应比 exit 慢多少（内建工具零子进程）。');
