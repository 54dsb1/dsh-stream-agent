#!/usr/bin/env node
/**
 * 一键发布：构建 → 测试 → 门禁 → 版本 → npm → GitHub（commit/tag；Release 由 workflow 创建）。
 *
 *   node scripts/release.mjs                  # 版本已手动改过就沿用，否则 patch+1
 *   node scripts/release.mjs --minor          # 需要新特性时
 *   node scripts/release.mjs --set 0.2.0-rc.1 # 显式指定（预发布自动发 alpha dist-tag）
 *   node scripts/release.mjs --dry-run        # 只演练，不提交不推送不发布
 *
 * 常用开关：--no-npm  --no-github  --skip-tests  --message "..."  --yes  --force-tag
 *
 * 设计约束（踩过的坑，别改）：
 * - 版本沿用规则：package.json 的 version 比最近 tag 新 → 认为已手动 bump，不再加一。
 * - tag 必须与 package.json 一致，否则中止（CI/Release 链接会错位）。
 * - 构建后校验 dist 与 src 同步：dist 是入库产物且被 patch 直接引用，忘了重建会静默落后。
 * - 任何一步失败立即中止，绝不"继续发布后半段"。
 */
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const NPM = WIN ? 'npm.cmd' : 'npm';
const DRY = has('dry-run');
const YES = has('yes');

/* ── 输出 ─────────────────────────────────────────────── */
const C = process.stdout.isTTY
  ? { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m', b: '\x1b[1m', x: '\x1b[0m' }
  : { g: '', r: '', y: '', d: '', b: '', x: '' };
const step = (n, s) => console.log(`\n${C.b}[${n}]${C.x} ${s}`);
const ok = (s) => console.log(`  ${C.g}✓${C.x} ${s}`);
const warn = (s) => console.log(`  ${C.y}!${C.x} ${s}`);
const info = (s) => console.log(`  ${C.d}${s}${C.x}`);
function die(s, detail) {
  console.error(`\n  ${C.r}✗ ${s}${C.x}`);
  if (detail) console.error(`  ${C.d}${String(detail).trim().split('\n').slice(0, 12).join('\n  ')}${C.x}`);
  process.exit(1);
}

function has(name) {
  return process.argv.includes(`--${name}`);
}
function opt(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function sh(cmd, argv = [], { inherit = false, input } = {}) {
  return execFileSync(cmd, argv, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    input,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}
/**
 * npm 在 Windows 上是 npm.cmd，execFileSync 直接调会 ENOENT，必须过 shell；
 * 这里参数都是固定标识符（--access public 之类），拼接无注入风险。
 */
function npmRun(argv, { inherit = false, input } = {}) {
  const line = [NPM, ...argv].join(' ');
  return execSync(line, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    input,
    env: { ...process.env, NO_COLOR: '1' },
  });
}
function shOk(cmd, argv = []) {
  try {
    sh(cmd, argv);
    return true;
  } catch {
    return false;
  }
}
const gitOut = (argv) => sh('git', argv).trim();

/* ── 版本工具 ─────────────────────────────────────────── */
const parseVer = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) throw new Error(`版本号不合法：${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || '' };
};
const fmtVer = (v) => `${v.major}.${v.minor}.${v.patch}${v.pre ? '-' + v.pre : ''}`;
function bump(v, kind) {
  const n = { ...v, pre: '' };
  if (kind === 'major') return { ...n, major: n.major + 1, minor: 0, patch: 0 };
  if (kind === 'minor') return { ...n, minor: n.minor + 1, patch: 0 };
  return { ...n, patch: n.patch + 1 };
}
const cmp = (a, b) => {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) return core;
  // 同 core：正式版 > 预发布版；两个预发布按字典序比较（足够本仓 v*-beta.N 的用法）。
  if (a.pre === b.pre) return 0;
  if (a.pre === '') return 1;
  if (b.pre === '') return -1;
  return a.pre < b.pre ? -1 : 1;
};

/* ════════════════════════════════════════════════════════ */
console.log(`${C.b}dsh-stream-agent${C.x} · 一键发布${DRY ? `  ${C.y}(dry-run)${C.x}` : ''}`);
console.log(`${C.d}${ROOT}${C.x}`);

/* ── 0. 前置检查 ──────────────────────────────────────── */
step(0, '前置检查');

if (!shOk('git', ['rev-parse', '--is-inside-work-tree'])) die('当前目录不在 git 仓库内');

const branch = gitOut(['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main' && !has('force-branch')) die(`当前分支是 ${branch}，发布只允许在 main（--force-branch 可跳过）`);
ok(`分支 ${branch}`);

if (!shOk('git', ['remote', 'get-url', 'origin'])) die('未配置 origin 远端');
const remote = gitOut(['remote', 'get-url', 'origin']);
ok(`远端 ${remote.replace(/\/\/[^@]*@/, '//***@')}`);

const pkgPath = path.join(ROOT, 'package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
ok(`包名 ${pkg.name} · 当前版本 ${pkg.version}`);

const npmUser = (() => {
  try {
    return npmRun(['whoami']).trim();
  } catch {
    return '';
  }
})();
if (!has('no-npm') && !DRY) {
  if (!npmUser) die('npm 未登录', '先在终端执行：npm login --auth-type=web');
  ok(`npm 已登录：${npmUser}`);
  const scope = pkg.name.startsWith('@') ? pkg.name.split('/')[0].slice(1) : '';
  if (scope && scope !== npmUser) {
    // scoped 包也可由组织成员发布（账号名 ≠ scope）。whoami 不能作为唯一判据——
    // 用 npm org ls 确认成员关系；确认不了仍按“可能不可发布”中止（fail-closed 提示明确）。
    let inOrg = false;
    try {
      const orgs = JSON.parse(npmRun(['org', 'ls', `@${scope}`, '--json']));
      inOrg = Object.prototype.hasOwnProperty.call(orgs, npmUser);
    } catch {
      inOrg = false;
    }
    if (!inOrg) {
      die(
        `包名 scope 是 @${scope}，当前 npm 账号 ${npmUser} 既不是同名账号也未确认属于该组织`,
        `确认账号有 @${scope} 发布权限（npm org ls @${scope}），或改 package.json 的 name`,
      );
    }
    info(`账号 ${npmUser} 是 @${scope} 组织成员 ✓`);
  } else if (scope === npmUser) {
    info(`scope @${scope} 与账号一致 ✓`);
  }
} else if (DRY && !has('no-npm')) {
  info('dry-run：跳过 npm 登录/scope 校验');
}

/* ── 1. 计算目标版本 ──────────────────────────────────── */
step(1, '确定版本');

let lastTag = '';
try {
  lastTag = gitOut(['describe', '--tags', '--abbrev=0', '--match', 'v*']);
} catch {
  warn('仓库还没有任何 v* 标签，视为首次发布');
}
const lastVer = lastTag ? parseVer(lastTag.replace(/^v/, '')) : parseVer('0.0.0');
const curVer = parseVer(pkg.version);
/** npm 上是否已存在该精确版本（no-npm/网络失败 → false：宁可重试同版本也不静默跳版）。 */
const npmHasVersion = (v) => {
  if (has('no-npm')) return false;
  try {
    return npmRun(['view', `${pkg.name}@${v}`, 'version']).trim() === v;
  } catch {
    return false;
  }
};
const explicit = opt('set');
const kind = has('major') ? 'major' : has('minor') ? 'minor' : 'patch';

let target;
if (explicit) {
  target = explicit.replace(/^v/, '');
  ok(`显式指定版本 ${target}`);
} else if (has('keep')) {
  target = pkg.version;
  ok(`沿用 package.json 版本 ${target}（--keep）`);
} else if (lastTag && cmp(curVer, lastVer) === 0 && !npmHasVersion(pkg.version)) {
  // tag 已建但 npm 发布失败后的重跑：版本与最近 tag 相同且 npm 上没有 → 沿用重试，
  // 不能默认 patch+1（否则 0.6.0 永远没发、直接跳到 0.6.1）。
  target = pkg.version;
  warn(`版本 ${target} 与最近 tag 相同且 npm 上不存在——按“上次发布未完成”沿用重试`);
} else if (lastTag && cmp(curVer, lastVer) > 0) {
  target = pkg.version;
  ok(`沿用 package.json 已 bump 的版本 ${target}（上一 tag ${lastTag}）`);
} else {
  target = fmtVer(bump(lastVer, kind));
  ok(`按 ${kind} 递增：${lastTag || '(无)'} → ${target}`);
}
const targetVer = parseVer(target);
const tagName = `v${target}`;

if (existsTag(tagName) && !has('force-tag')) {
  const pointsAt = gitOut(['rev-list', '-n', '1', tagName]);
  const head = gitOut(['rev-parse', 'HEAD']);
  if (pointsAt !== head) die(`标签 ${tagName} 已存在且不指向当前 HEAD`, '确需覆盖请加 --force-tag');
  warn(`标签 ${tagName} 已存在并指向 HEAD，将跳过打标签`);
}

function existsTag(name) {
  return shOk('git', ['rev-parse', '-q', '--verify', `refs/tags/${name}`]);
}

/* ── 2. 构建 + 测试 ───────────────────────────────────── */
if (!has('skip-tests')) {
  step(2, '构建（dist 与 src 必须同步）');
  try {
    npmRun(['run', 'build'], { inherit: true });
  } catch (e) {
    die('构建失败', e.stdout || e.message);
  }
  // 判定方式：连跑两次构建，若 dist 相对 HEAD 的变化集合在第二次仍相同，说明构建幂等、
  // dist 已与 src 对齐。不能用 `git diff --exit-code -- dist` —— 本次要提交的 dist 改动
  // 本来就会显示为 diff，那样会把正常发布误判成"dist 过期"。
  const dirty1 = gitOut(['status', '--porcelain', '--', 'dist']);
  try {
    npmRun(['run', 'build']);
  } catch (e) {
    die('二次构建失败（构建不确定）', e.stdout || e.message);
  }
  const dirty2 = gitOut(['status', '--porcelain', '--', 'dist']);
  if (dirty1 !== dirty2) die('构建结果不稳定：连续两次构建产出不同的 dist');
  if (dirty2) warn('dist 相对 HEAD 有变化，将随本次提交一并入库');
  ok('dist 与 src 同步（构建幂等）');

  step(3, '测试');
  try {
    npmRun(['test'], { inherit: true });
  } catch (e) {
    die('测试未通过，已中止发布', e.stdout || e.message);
  }
} else {
  warn('已跳过构建与测试（--skip-tests）');
}

// 发布门禁：一致性检查必跑；非 dry-run 必须过非离线 gate（G4/G5/G6 真机项未回填时
// 会失败——这是发布闸的本意，不允许脚本绕过）。
step('3b', '发布门禁');
try {
  npmRun(['run', 'check'], { inherit: true });
} catch (e) {
  die('一致性检查未通过，已中止发布', e.stdout || e.message);
}
if (DRY) {
  warn('dry-run：跳过硬门禁（npm run gate）；正式发布会强制执行 G1–G6');
} else {
  try {
    npmRun(['run', 'gate'], { inherit: true });
  } catch (e) {
    die('发布门禁未通过（G4/G5/G6 需真机/eval 回填，见 eval/GATE-<version>.md）', e.stdout || e.message);
  }
}

/* ── 4. 写入版本号 ────────────────────────────────────── */
step(4, `写入版本 ${target}`);
if (pkg.version !== target) {
  if (DRY) {
    warn(`dry-run：本应把 package.json 从 ${pkg.version} 改为 ${target}`);
  } else {
    pkg.version = target;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    ok(`package.json → ${target}`);
    // 版本常量必须同步（activation 测试断言两者相等；dist/version.js 也要重建，
    // 否则发布出的 CLI/--json 仍报旧版本）。
    const versionTs = path.join(ROOT, 'src', 'version.ts');
    const versionSrc = readFileSync(versionTs, 'utf8');
    writeFileSync(versionTs, versionSrc.replace(/export const VERSION = '[^']+';/, `export const VERSION = '${target}';`));
    ok(`src/version.ts → ${target}`);
    npmRun(['run', 'build'], { inherit: true });
    ok('dist 已按新版本重建');
  }
} else {
  ok('package.json 已是目标版本');
}

// CHANGELOG 必须有一条对应小节，否则 Release 说明是空的
const changelogPath = path.join(ROOT, 'CHANGELOG.md');
const changelog = readFileSync(changelogPath, 'utf8');
const hasSection = new RegExp(`^## \\[${target.replace(/\./g, '\\.')}\\]`, 'm').test(changelog);
if (!hasSection) {
  warn(`CHANGELOG.md 缺少「## [${target}]」小节——Release 说明将退回 git log`);
}

/* ── 5. 提交 ──────────────────────────────────────────── */
step(5, '提交改动');
const dirty = gitOut(['status', '--porcelain', '--untracked-files=all']) !== '';
let commitMsg = opt('message', '');
if (dirty) {
  const files = gitOut(['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .map((l) => l.slice(3))
    .filter(Boolean);
  info(`待提交 ${files.length} 个文件`);
  if (!commitMsg) {
    commitMsg = `chore(release): ${tagName}\n\n${files.slice(0, 20).map((f) => `- ${f}`).join('\n')}${
      files.length > 20 ? `\n- …共 ${files.length} 个` : ''
    }`;
  }
  if (DRY) {
    warn('dry-run：跳过 git add/commit');
  } else {
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-q', '-F', '-'], { input: commitMsg });
    ok(`已提交 ${gitOut(['rev-parse', '--short', 'HEAD'])}`);
  }
} else {
  ok('工作区干净，无需提交');
}

/* ── 6. npm 发布 ──────────────────────────────────────── */
if (!has('no-npm')) {
  step(6, `发布 npm ${pkg.name}@${target}`);
  const exists = (() => {
    try {
      return npmRun(['view', `${pkg.name}@${target}`, 'version']).trim() === target;
    } catch {
      return false;
    }
  })();
  if (exists) {
    // 重跑/部分成功后 npm 已有同版本：不中止（tag/Release 可能还没完成），
    // 继续走后续标签与推送；版本不可复用由下次递增保证。
    warn(`${pkg.name}@${target} 已存在于 npm，跳过 publish（继续核对 tag/Release）`);
  } else {
    const distTag = targetVer.pre ? 'alpha' : 'latest';
    const pubArgs = ['publish', '--access', 'public', '--tag', distTag];
    if (DRY) {
      warn(`dry-run：本节将执行 npm ${pubArgs.join(' ')}`);
      try {
        npmRun(['pack', '--dry-run'], { inherit: true });
      } catch {
        /* 演练失败不算错 */
      }
    } else {
      try {
        npmRun(pubArgs, { inherit: true });
      } catch (e) {
        const out = String(e.stdout || '') + String(e.stderr || '');
        if (/E403|403/.test(out) && /two-factor|2fa/i.test(out)) {
          die(
            'npm 拒绝了发布：账号要求 2FA，网页登录的会话 token 不能直接发布',
            [
              '两个办法（推荐第一个，配一次以后就不用管）：',
              '  1. 建 Granular Access Token 并勾选 “Bypass two-factor authentication”',
              '     https://www.npmjs.com/settings/<你的用户名>/tokens → Generate New Token',
              '     权限 Read and write、scopes 选 @' + (pkg.name.split('/')[0].slice(1) || '') + '，然后写入：',
              '     npm config set //registry.npmjs.org/:_authToken=npm_xxx',
              '  2. 临时用验证码：npm publish --otp=123456',
            ].join('\n'),
          );
        }
        die('npm publish 失败', e.stdout || e.message);
      }
      ok(`已发布 ${pkg.name}@${target}（dist-tag: ${distTag}）`);
    }
  }
}

/* ── 7. 打标签 ────────────────────────────────────────── */
step(7, `标签 ${tagName}`);
if (existsTag(tagName)) {
  ok('标签已存在，跳过');
} else if (DRY) {
  warn(`dry-run：本应创建 ${tagName}`);
} else {
  sh('git', ['tag', '-a', tagName, '-m', `${tagName} —— ${pkg.description || pkg.name}`]);
  ok(`已创建注解标签 ${tagName}`);
}

/* ── 8. 推 GitHub ─────────────────────────────────────── */
if (!has('no-github')) {
  step(8, '推送 GitHub');
  if (DRY) {
    warn('dry-run：跳过 git push');
  } else {
    let pushed = false;
    // 先试直连（无代理时更快），失败再走环境代理
    for (const attempt of [1, 2]) {
      try {
        sh('git', ['push', 'origin', branch, '--follow-tags'], { inherit: true, timeout: 180000 });
        pushed = true;
        break;
      } catch {
        if (attempt === 1) warn('推送失败，用环境代理重试…');
      }
    }
    if (!pushed) die('git push 失败（网络/代理问题）', '确认代理可用后重试；本地提交与标签都已就绪');
    ok('main 与标签已推送');
    // GitHub Release 只由 .github/workflows/release.yml 创建（tag push 触发）——
    // 脚本不再调用 Releases API，避免双创建/“有 Release 无 npm 包”的错位。
    info('Release 由 release.yml 在 tag push 后创建（gh release create 幂等）');
  }
}

/* ── 收尾 ─────────────────────────────────────────────── */
if (DRY) {
  console.log(`\n${C.y}${C.b}dry-run 结束${C.x}  目标 ${pkg.name}@${target}（未提交、未推送、未发布）`);
  process.exit(0);
}
console.log(`\n${C.g}${C.b}发布完成${C.x}  ${pkg.name}@${target}`);
console.log(`  安装：dsh plugin add ${pkg.name} --profile stream`);
console.log(`  npm ：https://www.npmjs.com/package/${pkg.name}`);
console.log(`  仓库：https://github.com/${repoSlug()}/releases/tag/${tagName}`);

/* ── 辅助 ─────────────────────────────────────────────── */
function repoSlug() {
  const url = gitOut(['remote', 'get-url', 'origin']);
  const m = /github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : 'unknown/unknown';
}
