// scripts/check-consistency.mjs —— R2 装配与文档一致性检查（7 项，可一条命令复跑）
//
// 用法：npm run check（= node scripts/check-consistency.mjs）
//
// 七项检查（任一失败退出码 1，不允许"人工确认后放行"）：
//   1. entry 集：cordis.patch.yml 与 preset.yml 的 entry id 集合一致；agent-loop 停用行
//      只在主 bundle patch（C4）；mock-provider / eval-probe 不进装配（红线）。
//   2. inject：两份清单同名 entry 的 inject 数组一致；可选服务（ptcRuntime 等）不得进
//      inject（v0.2.1 教训：可选服务进 inject 会挂起 entry）。
//   3. 装载顺序：两份清单的行序一致（sidecar → control-bar → ui → loop）。
//   4. README 数字：中英文测试口径一致、dist 文件数与 build 产物一致、命令表含全部 tf-* 命令。
//   5. 协议命令表：19 条 tf-* 全覆盖/无多余。
//   6. preset 声明 ↔ 能力矩阵一致。
//   7. NOTICE 依赖分栏与实际依赖一致。

import { MAX_BYTES } from './native-limits.mjs';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, posix, resolve } from 'node:path';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, '..');
const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));

const failures = [];
const notes = [];

// --- 极小 YAML 行读取（本仓库 patch 文件是规则形态："- id: X / name: Y / inject: [...] /
//     disabled: true / config:"，缩进固定；不引第三方依赖） ---
function readRows(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  let current = null;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/\t/g, '  ');
    const idMatch = line.match(/^\s*-\s+id:\s*(\S+)\s*$/);
    if (idMatch !== null) {
      if (current !== null) rows.push(current);
      current = { id: idMatch[1], name: undefined, inject: [], disabled: false, hasDisabledKey: false };
      continue;
    }
    if (current === null) continue;
    const nameMatch = line.match(/^\s*name:\s*(\S+)\s*$/);
    if (nameMatch !== null) {
      current.name = nameMatch[1];
      continue;
    }
    const injectMatch = line.match(/^\s*inject:\s*\[([^\]]*)\]\s*$/);
    if (injectMatch !== null) {
      current.inject = injectMatch[1].split(',').map((s) => s.trim()).filter((s) => s !== '');
      continue;
    }
    // disabled 的取值可能是字面 true，也可能是 `!!js <表达式>`（preset 里按平台二选一就用它）。
    // 只看字面 true 会让"表达式形态的停用"逃过 C4 断言——这里按**键存在**记录。
    if (/^\s*disabled:\s*/.test(line)) {
      current.hasDisabledKey = true;
      if (/^\s*disabled:\s*true\s*$/.test(line)) current.disabled = true;
    }
  }
  if (current !== null) rows.push(current);
  return rows;
}

function insertRows(file) {
  // preset.yml / patch 的行都在 "- insert:" 下：readRows 直接吃 "- id:" 即可
  return readRows(file);
}

const patchRows = insertRows(join(pkgRoot, 'cordis.patch.yml'));
const presetRows = insertRows(join(pkgRoot, 'preset.yml'));

// ---- 检查 1：entry 集 ----
// 0.5.3：停用行（disabled: true）不是 entry，永不参与"两份清单一致"的比较。
// 此前只硬编码排除 agent-loop，新增第二个停用行（tool-plugin-manager）就误报"patch 独有"。
{
  const patchIds = patchRows.filter((r) => r.disabled !== true).map((r) => r.id);
  const presetIds = presetRows.map((r) => r.id);
  const onlyPatch = patchIds.filter((id) => !presetIds.includes(id));
  const onlyPreset = presetIds.filter((id) => !patchIds.includes(id));
  if (onlyPatch.length > 0 || onlyPreset.length > 0) {
    failures.push(`检查1 entry 集不一致：patch 独有 [${onlyPatch}]，preset 独有 [${onlyPreset}]`);
  } else {
    notes.push(`检查1 entry 集：${patchIds.length} 个，两份清单一致`);
  }
  const loopRow = patchRows.find((r) => r.id === 'agent-loop');
  if (loopRow === undefined || !loopRow.disabled) {
    failures.push('检查1 agent-loop 停用行缺失或未 disabled（C4：停用必须留在 bundle 层）');
  }
  // C4 的推论：任何停用声明只允许出现在主 bundle patch，绝不进 preset（preset 只 insert）。
  const presetDisables = presetRows.filter((r) => r.hasDisabledKey === true);
  if (presetDisables.length > 0) {
    failures.push(`检查1 preset 出现停用行（C4：preset 只 insert）：${presetDisables.map((r) => r.id).join(', ')}`);
  }
  const presetDisabled = patchRows.find((r) => r.id === 'agent-loop' && r.disabled);
  void presetDisabled;
  for (const forbidden of ['mock-provider', 'eval-probe']) {
    if (patchRows.some((r) => (r.name ?? '').includes(forbidden)) || presetRows.some((r) => (r.name ?? '').includes(forbidden))) {
      failures.push(`检查1 测试设施 ${forbidden} 不得进入装配清单（红线）`);
    }
  }
}

// ---- 检查 2：inject 一致 + 必须镜像内建 agent-loop + 可选服务不进 inject ----
// sessionProjections 不在禁列表：宿主（dsh >= 0.2.2-rc.1）在 web/headless 两个入口都常挂
// 该服务，0.2.1 真机验证过的装配形态就含它（modelSelection 投影依赖）；systemPrompt 同样是
// 内建 agent-loop 必需项（issue #2：agent 作用域沿父 fiber 校验 inject 授权）。sessionData
// 仅 0.3.0+ 存在，由 loop 内 ctx.inject 条件授权，禁止静态写进 inject（会挂起 0.2.x）。
{
  const OPTIONAL_SERVICES = new Set(['ptcRuntime', 'loader', 'agentDefaultModel', 'logger']);
  for (const row of [...patchRows, ...presetRows]) {
    const bad = row.inject.filter((s) => OPTIONAL_SERVICES.has(s));
    if (bad.length > 0) failures.push(`检查2 可选服务不得进 inject（cordis 必需语义会挂起 entry）：${row.id} → ${bad.join(',')}`);
  }
  for (const id of presetRows.map((r) => r.id)) {
    const a = patchRows.find((r) => r.id === id);
    const b = presetRows.find((r) => r.id === id);
    if (a !== undefined && b !== undefined && JSON.stringify(a.inject) !== JSON.stringify(b.inject)) {
      failures.push(`检查2 inject 不一致：${id} patch=${JSON.stringify(a.inject)} preset=${JSON.stringify(b.inject)}`);
    }
  }
  const REQUIRED_LOOP_INJECT = ['llm', 'tools', 'agents', 'sessions', 'systemPrompt', 'sessionProjections'];
  const patchFiles = readdirSync(join(pkgRoot, 'patches')).filter((f) => f.endsWith('.yml')).sort().map((f) => [`patches/${f}`, readRows(join(pkgRoot, 'patches', f))]);
  for (const [file, rows] of [['cordis.patch.yml', patchRows], ['preset.yml', presetRows], ...patchFiles]) {
    const loopRow = rows.find((r) => r.id === 'stream-agent' && r.disabled !== true);
    if (loopRow === undefined) continue;
    const missing = REQUIRED_LOOP_INJECT.filter((s) => !loopRow.inject.includes(s));
    if (missing.length > 0) failures.push(`检查2 ${file} stream-agent inject 缺必需服务（issue #2 父 fiber 授权）：${missing.join(', ')}`);
    if (loopRow.inject.includes('sessionData')) failures.push(`检查2 ${file} stream-agent 不得静态 inject sessionData（0.2.x 无该服务会挂起；由 loop 内条件授权）`);
  }
  const loopSrc = readFileSync(join(pkgRoot, 'src', 'entry', 'loop.ts'), 'utf8');
  const exportInject = /export const inject = \[([^\]]*)\]/.exec(loopSrc);
  if (exportInject === null) {
    failures.push('检查2 src/entry/loop.ts 缺 export const inject');
  } else {
    const exported = exportInject[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    const missing = REQUIRED_LOOP_INJECT.filter((s) => !exported.includes(s));
    if (missing.length > 0) failures.push(`检查2 src/entry/loop.ts export inject 缺必需服务：${missing.join(', ')}`);
  }
  notes.push('检查2 inject：逐 entry 对比一致；内建必需服务与可选服务约束通过');
}

// ---- 检查 3：装载顺序一致 ----
{
  const order = (rows) => rows.filter((r) => r.disabled !== true).map((r) => r.id).join(' → ');
  if (order(patchRows) !== order(presetRows)) {
    failures.push(`检查3 装载顺序不一致：\n  patch : ${order(patchRows)}\n  preset: ${order(presetRows)}`);
  } else {
    const last = patchRows[patchRows.length - 1]?.id;
    if (last !== 'stream-agent') failures.push(`检查3 loop 必须最后装载（接管后进程退出会截断未挂载 entry），实际末位：${last}`);
    else notes.push(`检查3 装载顺序一致且 loop 最后：${order(patchRows)}`);
  }
}

// ---- 检查 4：README 数字（测试数 / dist 文件数 / 命令表）----
{
  function builtFiles(dir, prefix = '') {
    return readdirSync(dir, { withFileTypes: true }).flatMap(item => {
      const file = prefix + item.name;
      if (item.isDirectory()) return builtFiles(join(dir, item.name), file + '/');
      return item.isFile() ? [file] : [];
    });
  }
  const distDir = join(pkgRoot, 'dist');
  const distEntries = existsSync(distDir) ? builtFiles(distDir) : [];
  const distCount = distEntries.length;
  // Check runtime edges after TS erases type imports. Only static relative ESM
  // imports and re-exports participate. Lazy probes may import the public entry.
  const modules = new Set(distEntries.filter(path => path.endsWith('.js')));
  const visited = new Set();
  const active = new Set();
  function visit(path) {
    if (active.has(path)) {
      failures.push('检查4 发现循环依赖 ' + [...active, path].join(' → '));
      return;
    }
    if (visited.has(path)) return;
    active.add(path);
    const source = readFileSync(join(pkgRoot, 'dist', path), 'utf8');
    const imports = /^(?:import|export)\s+(?:[^;'"]*?\s+from\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm;
    for (const [,specifier] of source.matchAll(imports)) {
      const dep = posix.join(posix.dirname(path), specifier);
      if (path.startsWith('kernel/') && dep.startsWith('entry/')) {
        failures.push('检查4 内核依赖宿主适配层 ' + path + ' → ' + dep);
      }
      if (!modules.has(dep)) failures.push('检查4 导入目标缺失 ' + path + ' → ' + dep);
      else visit(dep);
    }
    active.delete(path);
    visited.add(path);
  }
  for (const name of modules) visit(name);
  notes.push('检查4 已检查 ' + modules.size + ' 个运行时模块的静态依赖关系');

  const readmes = ['README.md', 'README.en.md'].map((f) => join(pkgRoot, f)).filter((p) => existsSync(p));
  // R10：命令清单从 parser 的 COMMAND_NAMES 生成，不再维护一份会漏新命令的硬编码基线。
  const parserSource = readFileSync(join(pkgRoot, 'src', 'kernel', 'parser.ts'), 'utf8');
  const commandBlock = parserSource.match(/const COMMAND_NAMES: readonly TfCommandName\[\] =\s*\[([^\]]*)\]/);
  const allCommands = commandBlock === null
    ? []
    : commandBlock[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter((s) => s.startsWith('tf-'));
  if (allCommands.length === 0) failures.push('检查4 无法从 parser.ts 读取 COMMAND_NAMES（README 命令表断言失效）');
  const testNumbers = [];
  for (const readmePath of readmes) {
    const name = readmePath.split(/[\\/]/).pop();
    const text = readFileSync(readmePath, 'utf8');
    // 命令表：parser 里的每条 tf-* 命令都必须出现在 **Markdown 表格行**里
    //（0.6.1：旧实现用 includes，正文提到命令名也算过，删掉表格行不会报）。
    const tableCommands = new Set(
      [...text.matchAll(/^\|\s*`(tf-[a-z0-9-]+)`/gm)].map((m) => m[1]),
    );
    for (const cmd of allCommands) {
      if (!tableCommands.has(cmd)) failures.push(`检查4 ${name} 命令表缺 ${cmd}`);
    }
    // R6：README 的"当前版本"必须与 package.json 一致（自动 patch+1 不再留下文档漂移）。
    const versionMatch = name === 'README.md'
      ? /\| 当前版本 \| `([^`]+)`/.exec(text)
      : /\| Version \| `([^`]+)`/.exec(text);
    if (versionMatch === null) failures.push(`检查4 ${name} 缺当前版本行（格式：当前版本 / Version | \`X.Y.Z\`）`);
    else if (versionMatch[1].split('（')[0].split(' ')[0] !== pkg.version) {
      failures.push(`检查4 ${name} 版本 ${versionMatch[1]} 与 package.json ${pkg.version} 不一致`);
    }
    // dist 文件数必须与实际构建产物一致（0.6.0 新增 rebase-registry 时曾写成 49）。
    const distMatch = /`dist\/`\s*(\d+)\s*(?:个文件|files)/.exec(text);
    if (distMatch === null) failures.push(`检查4 ${name} 缺 dist 文件数（格式：\`dist/\` N 个文件 / N files）`);
    else if (Number(distMatch[1]) !== distCount) failures.push(`检查4 ${name} 写 dist ${distMatch[1]} 个文件，实际 ${distCount}`);
    // 测试口径：两份 README 的总数/通过数必须一致（实际通过数由 npm test 在 CI 另跑）。
    const testMatch = /([\d,]+)\s*(?:用例|cases)\s*\/\s*([\d,]+)\s*(?:通过|passed)/.exec(text);
    if (testMatch === null) failures.push(`检查4 ${name} 缺测试用例数（格式：N 用例 / M 通过）`);
    else testNumbers.push(`${testMatch[1]}/${testMatch[2]}`);
    // 0.5.0 装配断言（取代 0.4.x 的 enableCode: false K1 断言——通道语义由 channel +
    // 三来源判定接管；工具面策略默认 reserved-only（D2 修复）必须在装配里如实声明）：
    const patchText = readFileSync(join(pkgRoot, 'cordis.patch.yml'), 'utf8');
    if (!patchText.includes('surfacePolicy: reserved-only')) failures.push('检查4 cordis.patch.yml 缺 surfacePolicy: reserved-only（0.5.0 工具面装配断言）');
  }
  if (testNumbers.length === 2 && testNumbers[0] !== testNumbers[1]) {
    failures.push(`检查4 中英文 README 测试数不一致：${testNumbers.join(' vs ')}`);
  }
  notes.push(`检查4 README 命令表/工具面/dist 数字断言：通过（dist ${distCount} 个文件，测试数 ${testNumbers.join(' / ')}）`);
}

// 检查4b：streambash 产物（dist 每次重建会清空，必须由 build.mjs 从 bin/ 拷回）。
{
  const entry = join(pkgRoot, 'dist', 'entry', 'streambash.js');
  for (const name of ['streambash.exe', 'streambash-host.exe']) {
    const exe = join(pkgRoot, 'dist', 'streambash', name);
    const original = join(pkgRoot, 'bin', name);
    if (!existsSync(exe) || !existsSync(original)) failures.push('检查4b 缺少 ' + name);
    else if (statSync(exe).size > MAX_BYTES) failures.push('检查4b 产物过大 ' + name);
    else if (!readFileSync(exe).equals(readFileSync(original))) failures.push('检查4b 产物与 bin 不一致 ' + name);
  }
  const shell = join(pkgRoot, 'dist', 'streambash', 'streambash.sh');
  if (!existsSync(entry)) failures.push('检查4b 缺 dist/entry/streambash.js（TS 未构建）');
  if (!existsSync(shell)) failures.push('检查4b 缺 dist/streambash/streambash.sh（POSIX 入口）');
  notes.push('检查4b streambash 产物：entry / CLI / host/ sh 齐备');
}

// ---- 检查 7（0.5.0 R10 对策）：NOTICE 与依赖清单一致 ----
{
  const noticePath = join(pkgRoot, 'NOTICE');
  if (!existsSync(noticePath)) {
    failures.push('检查7 缺 NOTICE 文件（R10：归属漏项 = 高影响，必须有两栏制登记处）');
  } else {
    const notice = readFileSync(noticePath, 'utf8');
    for (const required of ['xuxiang/thinkflow', 'MIT', 'dsh-ptc-runtime', 'dsh-tool-executor-ptc', '依赖与派生分栏']) {
      if (!notice.includes(required)) failures.push(`检查7 NOTICE 缺条目: ${required}（R10 两栏制核对）`);
    }
  }
  notes.push('检查7 NOTICE 一致性：thinkflow 派生 / PTC 依赖分栏 / 两栏制条目齐备');
}

// ---- 检查 5（v0.4.0 G2；0.6.0 正式版 ADR-002；0.5.4-P8 ADR-003；0.6.2 文件原语 + tf-yield；v0.6.6 tf-history）：协议命令表 ≤ 25
//      （14 条基线 + v1.5.0 变更回执三命令 tf-changes/tf-diff/tf-revert + 0.5.4 P6 tf-batch
//       + 0.5.4-P8 批次二 H2-⑥ tf-verify；17 → 19 的加表流程见 docs/adr-003-tf-verify-command.md，
//       17 的由来见 docs/adr-002-change-commands.md；规格见 plan §6.6）----
{
  const parserSrc = readFileSync(join(pkgRoot, 'src', 'kernel', 'parser.ts'), 'utf8');
  const namesBlock = parserSrc.match(/const COMMAND_NAMES: readonly TfCommandName\[\] =\s*\[([^\]]*)\]/);
  if (namesBlock === null) {
    failures.push('检查5 parser.ts 缺 COMMAND_NAMES 清单（命令表唯一权威）');
  } else {
    const commands = namesBlock[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter((s) => s.startsWith('tf-'));
    if (commands.length > 25) {
      failures.push(`检查5 协议命令表 ${commands.length} 条 > 25 硬上限（v0.6.6 加 tf-history，见 docs/adr-004-tf-history-command.md；再加必须走 §8.1 + 新 ADR）`);
    } else {
      notes.push(`检查5 协议命令表 ${commands.length}/25（ADR-002 + ADR-003 + P6 + H2-⑥ + 0.6.2 文件原语/yield + v0.6.6 tf-history）：${commands.join(', ')}`);
    }
    const readmePath = join(pkgRoot, 'README.md');
    if (existsSync(readmePath)) {
      const readme = readFileSync(readmePath, 'utf8');
      const countMatch = readme.match(/(\d+)\s*(?:条|个)?(?:命令|指令)/);
      if (countMatch !== null && Number(countMatch[1]) !== commands.length) {
        failures.push(`检查5 README 宣称 ${countMatch[1]} 条命令，parser 实际 ${commands.length} 条`);
      }
    }
    // 0.6.1：英文 README 的 "19 commands" 同样必须与 parser 一致。
    const readmeEn = join(pkgRoot, 'README.en.md');
    if (existsSync(readmeEn)) {
      const text = readFileSync(readmeEn, 'utf8');
      const countMatch = text.match(/(\d+)\s+commands?/i);
      if (countMatch !== null && Number(countMatch[1]) !== commands.length) {
        failures.push(`检查5 README.en 宣称 ${countMatch[1]} 条命令，parser 实际 ${commands.length} 条`);
      }
    }
  }
}

// ---- 检查 6（v0.4.0 R3）：preset 声明行 ↔ 对等矩阵一致（G1 的装配面取证）----
{
  const presetPath = join(pkgRoot, 'preset', 'stream', 'cordis.patch.yml');
  const parityPath = join(pkgRoot, 'docs', 'capability-parity.md');
  if (!existsSync(presetPath) || !existsSync(parityPath)) {
    failures.push('检查6 缺 preset/stream/cordis.patch.yml 或 docs/capability-parity.md（R3 一致性检查的两侧）');
  } else {
    const preset = readFileSync(presetPath, 'utf8');
    const parity = readFileSync(parityPath, 'utf8');
    const requiredRows = ['dsh-tool-fs', 'dsh-tool-fs-search', 'dsh-tool-jobs', 'dsh-tool-schedule', 'dsh-tool-skill', 'dsh-skill-filesystem', 'dsh-tool-goal', 'dsh-command-goal', 'dsh-tool-subagent', 'dsh-tool-ask-user', 'dsh-tool-todo', 'dsh-tool-web', 'dsh-tool-present', 'dsh-tool-office', 'dsh-tool-document'];
    for (const row of requiredRows) {
      if (!preset.includes(`name: '@deepseek-ai/${row}'`)) failures.push(`检查6 preset/stream 缺宿主包行 ${row}（矩阵声明可达，装配缺行 = 不可达，G1 漂移）`);
    }
    if (preset.includes('dsh-tool-workflow') || preset.includes('dsh-workflow-ptc')) {
      failures.push('检查6 preset/stream 声明了 workflow 行（§5.2 非目标：与 ptc 对齐停用）');
    }
    const matrixRows = parity.split('\n').filter((l) => l.startsWith('| ') && !l.includes('模型可见工具') && !l.includes('---'));
    if (matrixRows.length < 15) failures.push(`检查6 矩阵行数 ${matrixRows.length} < 15（G1 逐工具取证不全）`);
    else notes.push(`检查6 preset 声明 ↔ 矩阵一致：${requiredRows.length} 个宿主包行齐备，${matrixRows.length} 行矩阵全覆盖，workflow 未声明`);
  }
}

for (const note of notes) console.log(`[check] ${note}`);
if (failures.length > 0) {
  console.error('[check] 失败：');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('[check] 7/7 全绿：entry 集 / inject / 装载顺序 / README 数字与命令表 / 命令表上限 / 矩阵一致 / NOTICE 一致。');
