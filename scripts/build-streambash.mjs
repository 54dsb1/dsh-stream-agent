// scripts/build-streambash.mjs —— 增量编译原生 streambash（Windows x64）
//
// 为什么增量：本机安全软件会对每个新产出的 .o/.exe 做扫描，全量编译一次可达数分钟。
// 按源码、共享头文件和编译参数缓存 bin/.obj/*.o，最多四个文件同时编译。
//
// 用法：
//   npm run build:streambash              # 增量编译 + 冒烟
//   npm run build:streambash -- --force   # 全量重编
//   npm run build:streambash -- --check   # 只校验现有 exe（CI/无 gcc 环境）
//
// 产物上限 512 KB（零依赖、无 MinGW DLL）。

import { existsSync, statSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(pkgRoot, 'src', 'native');
const objDir = join(pkgRoot, 'bin', '.obj');
const targets = ['streambash.exe', 'streambash-host.exe'].map((name, i) => ({
  output: join(pkgRoot, 'bin', name),
  staged: join(objDir, name.slice(0, -4) + '-' + process.pid + '.exe'),
  subsystem: i ? '-mwindows' : '-mconsole',
}));
import { MAX_BYTES } from './native-limits.mjs';
const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');

const SOURCES = [
  'util.c', 'lex.c', 'parse.c', 'expand.c', 'exec.c',
  'glob.c', 'extglob.c', 'options.c', 'read.c', 'textio.c', 'grep.c', 'find.c', 'sed.c', 'xargs.c', 'textsort.c',
  'bytes.c', 'declare.c', 'dirs.c', 'builtins.c', 'regex.c', 'utils.c', 'win.c', 'main.c',
];

function findGcc() {
  const candidates = [
    process.env.CC,
    'gcc',
    'C:/msys64/mingw64/bin/gcc.exe',
    'C:/mingw64/bin/gcc.exe',
    'C:/Program Files/mingw64/bin/gcc.exe',
    'D:/$Tools/w64devkit/bin/gcc.exe',
  ].filter((value) => typeof value === 'string' && value !== '');
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

function report(output) {
  if (!existsSync(output)) {
    console.error(`[streambash] 缺少产物：${output}（先跑 npm run build:streambash）`);
    return false;
  }
  const size = statSync(output).size;
  const hash = createHash('sha256').update(readFileSync(output)).digest('hex').slice(0, 16);
  console.log(`[streambash] ${output} ${(size / 1024).toFixed(1)} KB sha256:${hash}…`);
  if (size > MAX_BYTES) {
    console.error(`[streambash] 产物过大：${size} > ${MAX_BYTES}`);
    return false;
  }
  const smoke = spawnSync(output, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const expected = readFileSync(join(srcDir, 'sb.h'), 'utf8').match(/^#define SB_VERSION "([^"]+)"/m)?.[1];
  if (!expected || smoke.status !== 0 || smoke.stdout?.trim() !== 'streambash ' + expected) {
    console.error(`[streambash] --version 冒烟失败：status=${smoke.status} stderr=${smoke.stderr}`);
    return false;
  }
  return true;
}

if (checkOnly) {
  process.exit(targets.every(t => report(t.output)) ? 0 : 1);
}
if (process.platform !== 'win32') {
  console.log('[streambash] 非 Windows：跳过原生构建（bin/streambash.sh 提供 POSIX 入口）');
  process.exit(0);
}

const gcc = findGcc();
if (gcc === undefined) {
  console.error('[streambash] 未找到 gcc：安装 MinGW-w64（w64devkit 即可），或用 --check 校验现有产物');
  process.exit(1);
}
mkdirSync(objDir, { recursive: true });

const version = spawnSync(gcc, ['-dumpfullversion'], { encoding: 'utf8', windowsHide: true }).stdout?.trim();
const opt = Number.parseInt(version, 10) >= 12 ? '-Oz' : '-Os';
const flags = ['-std=c11', opt, '-fno-ident', '-Werror=implicit-function-declaration', '-Isrc/native'];
const common = createHash('sha256').update(JSON.stringify([gcc, version, flags]));
for (const name of ['sb.h', 'tools.h']) common.update(readFileSync(join(srcDir, name)));
const objects = SOURCES.map(name => join(objDir, name.replace(/\.c$/, '.o')));
const queue = SOURCES.map((name, i) => ({ name, obj: objects[i] }));

async function compile() {
  while (queue.length) {
    const { name, obj } = queue.shift();
    const src = join(srcDir, name);
    const stamp = obj + '.sha256';
    const signature = common.copy().update(readFileSync(src)).digest('hex');
    if (!force && existsSync(obj) && existsSync(stamp) && readFileSync(stamp, 'utf8') === signature) continue;
    console.log('[streambash] cc ' + name);
    const staged = obj + '.' + process.pid;
    await new Promise((resolve, reject) => {
      const cc = spawn(gcc, [...flags, '-c', src, '-o', staged], {
        cwd: pkgRoot, stdio: 'inherit', windowsHide: true,
      });
      cc.once('error', reject);
      cc.once('close', code => code === 0 ? resolve() : reject(new Error(name + ' exit ' + code)));
    });
    renameSync(staged, obj);
    writeFileSync(stamp, signature);
  }
}
await Promise.all(Array.from({ length: 4 }, compile));

console.log('[streambash] link');
// Same wmain, parser and tools. Only the CLI needs a console from Windows.
for (const { staged, subsystem } of targets) {
  const link = spawnSync(gcc, [
    opt, '-s', '-static-libgcc', '-municode', subsystem, '-Wl,--no-insert-timestamp',
    '-o', staged, ...objects, '-ladvapi32',
  ], { cwd: pkgRoot, stdio: 'inherit', windowsHide: true });
  if (link.status !== 0) throw link.error ?? new Error('link exit ' + link.status);
  if (!report(staged)) process.exit(1);
}
for (const { staged, output } of targets) {
  renameSync(staged, output);
  console.log('[streambash] 已更新 ' + output);
}
