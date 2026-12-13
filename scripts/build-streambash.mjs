// scripts/build-streambash.mjs —— 增量编译原生 streambash（Windows x64）
//
// 为什么增量：本机安全软件会对每个新产出的 .o/.exe 做扫描，全量编译一次可达数分钟。
// 这里按源文件 mtime 缓存 bin/.obj/*.o，只重编改过的文件；sb.h 变更时全量重编。
//
// 用法：
//   npm run build:streambash              # 增量编译 + 冒烟
//   npm run build:streambash -- --force   # 全量重编
//   npm run build:streambash -- --check   # 只校验现有 exe（CI/无 gcc 环境）
//
// 产物上限 200 KB（零依赖、无 MinGW DLL）。

import { existsSync, statSync, readFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(pkgRoot, 'src', 'native');
const objDir = join(pkgRoot, 'bin', '.obj');
const output = join(pkgRoot, 'bin', 'streambash.exe');
const MAX_BYTES = 200 * 1024;
const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');

const SOURCES = [
  'util.c', 'lex.c', 'parse.c', 'expand.c', 'exec.c',
  'builtins.c', 'regex.c', 'utils.c', 'win.c', 'main.c',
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

function report() {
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
  if (smoke.status !== 0 || !String(smoke.stdout).startsWith('streambash ')) {
    console.error(`[streambash] --version 冒烟失败：status=${smoke.status} stderr=${smoke.stderr}`);
    return false;
  }
  return true;
}

if (checkOnly) {
  process.exit(report() ? 0 : 1);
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

const header = join(srcDir, 'sb.h');
const headerMtime = statSync(header).mtimeMs;
const objects = [];
for (const name of SOURCES) {
  const src = join(srcDir, name);
  const obj = join(objDir, name.replace(/\.c$/, '.o'));
  objects.push(obj);
  const stale = force || !existsSync(obj) ||
    statSync(src).mtimeMs > statSync(obj).mtimeMs ||
    headerMtime > statSync(obj).mtimeMs;
  if (!stale) continue;
  console.log(`[streambash] cc ${name}`);
  const cc = spawnSync(gcc, ['-std=c11', '-Os', '-Isrc/native', '-c', src, '-o', obj], {
    cwd: pkgRoot, stdio: 'inherit', windowsHide: true,
  });
  if (cc.status !== 0) {
    console.error(`[streambash] 编译失败：${name} (exit ${cc.status})`);
    process.exit(1);
  }
}

console.log('[streambash] link');
const link = spawnSync(gcc, [
  '-Os', '-s', '-static-libgcc', '-o', output, ...objects, '-ladvapi32', '-lshell32',
], { cwd: pkgRoot, stdio: 'inherit', windowsHide: true });
if (link.status !== 0) {
  console.error(`[streambash] 链接失败：exit ${link.status}`);
  process.exit(1);
}
if (!report()) process.exit(1);
console.log('[streambash] 完成：热路径由插件直接 spawn 本 exe。');
