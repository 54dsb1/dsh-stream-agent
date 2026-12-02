// test/kernel/prefetch.test.ts —— 0.5.4（P7a）：投机预取纯函数半边
//
// 覆盖：配置归一（默认 disabled / 硬上限钳制 / 非法值告警）、import 提取（相对/`@/`
// 别名收、裸包名不收）、候选解析（扩展名试探 / 相对源目录 / 归一）、指针块渲染
// （<200 字符预算 / 块头与取回指引不省略）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PREFETCH_DEFAULTS,
  PREFETCH_MAX_FILES_HARD_CAP,
  PREFETCH_POINTER_BUDGET,
  extractImportSpecifiers,
  isPrefetchableSpecifier,
  normalizePrefetchKey,
  normalizePrefetchOptions,
  renderPrefetchPointer,
  resolvePrefetchCandidates,
} from '../../src/kernel/prefetch.ts';

describe('P7a 投机预取：配置归一', () => {
  it('N1. 默认 disabled（实验特性必须显式 opt-in；未定义 = 零代码路径的回退点）', () => {
    const a = normalizePrefetchOptions(undefined);
    assert.equal(a.options.enabled, false);
    assert.deepEqual(a.options, { ...PREFETCH_DEFAULTS });
    assert.deepEqual(a.warnings, []);
    const b = normalizePrefetchOptions(false);
    assert.equal(b.options.enabled, false);
    assert.deepEqual(b.warnings, []);
  });

  it('N2. 只有显式 { enabled: true } 才开启；非法形态回默认并告警（不静默）', () => {
    assert.equal(normalizePrefetchOptions({ enabled: true }).options.enabled, true);
    const bad = normalizePrefetchOptions('yes');
    assert.equal(bad.options.enabled, false);
    assert.ok(bad.warnings.length > 0, '非法形态必须告警');
    const badEnabled = normalizePrefetchOptions({ enabled: 'true' });
    assert.equal(badEnabled.options.enabled, false);
    assert.ok(badEnabled.warnings.length > 0);
  });

  it('N3. maxFiles 硬上限 4：超配被钳制并告警（plan 承诺 ≤4 文件/批次）', () => {
    const clamped = normalizePrefetchOptions({ enabled: true, maxFiles: 99 });
    assert.equal(clamped.options.maxFiles, PREFETCH_MAX_FILES_HARD_CAP);
    assert.equal(clamped.options.maxFiles, 4);
    assert.ok(clamped.warnings.some((w) => w.includes('4')), '钳制必须告警');
    assert.equal(normalizePrefetchOptions({ enabled: true, maxFiles: 2 }).options.maxFiles, 2);
    const bad = normalizePrefetchOptions({ maxFiles: 0 });
    assert.equal(bad.options.maxFiles, PREFETCH_DEFAULTS.maxFiles);
    assert.ok(bad.warnings.length > 0);
  });

  it('N4. maxCharsPerFile：合法值生效；非法值回默认（resultStore 预览量级 2000）', () => {
    assert.equal(normalizePrefetchOptions({ maxCharsPerFile: 500 }).options.maxCharsPerFile, 500);
    const bad = normalizePrefetchOptions({ maxCharsPerFile: -1 });
    assert.equal(bad.options.maxCharsPerFile, 2000);
    assert.ok(bad.warnings.length > 0);
  });
});

describe('P7a 投机预取：import 提取与候选解析', () => {
  it('E1. 相对路径与 @/ 别名可提取；裸包名与 node: 协议不收（不强求）', () => {
    const source = [
      "import { helper } from './helper';",
      "import defaults, { named } from '../lib/util.js';",
      "import '@/styles/main.css';",
      "const m = await import('./dyn.ts');",
      "const legacy = require('../legacy/old');",
      "import fs from 'node:fs';",
      "import _ from 'lodash';",
      "export { x } from './re-export';",
    ].join('\n');
    const specs = extractImportSpecifiers(source);
    assert.deepEqual([...specs].sort(), ['../legacy/old', '../lib/util.js', './dyn.ts', './helper', './re-export', '@/styles/main.css'].sort(),
      '相对路径与 @/ 别名全收（保序集合相等）');
    assert.ok(!specs.includes('node:fs') && !specs.includes('lodash'), '裸包名与 node: 协议不收');
  });

  it('E2. isPrefetchableSpecifier：只有 ./ ../ @/ 可预取', () => {
    assert.equal(isPrefetchableSpecifier('./a'), true);
    assert.equal(isPrefetchableSpecifier('../a'), true);
    assert.equal(isPrefetchableSpecifier('@/a'), true);
    assert.equal(isPrefetchableSpecifier('lodash'), false);
    assert.equal(isPrefetchableSpecifier('node:fs'), false);
    assert.equal(isPrefetchableSpecifier('#internal'), false);
  });

  it('E3. 候选解析：相对源文件目录 + 扩展名/目录索引试探 + posix 归一', () => {
    const cands = resolvePrefetchCandidates('./util', 'src/a.ts');
    assert.equal(cands[0], 'src/util');
    assert.ok(cands.includes('src/util.ts'));
    assert.ok(cands.includes('src/util/index.ts'));
    // 全部候选都在 projectDir 相对空间内（无 .. / 绝对段）
    for (const c of cands) {
      assert.ok(!c.startsWith('..') && !c.startsWith('/') && !c.includes('\\'), c);
    }
    const alias = resolvePrefetchCandidates('@/x/y', 'src/deep/a.ts');
    assert.ok(alias.includes('x/y.ts'), '别名按 projectDir 根解析');
    const up = resolvePrefetchCandidates('../shared/b', 'src/a.ts');
    assert.ok(up.includes('shared/b.ts'), '.. 段正确收敛');
    const back = resolvePrefetchCandidates('../../outside', 'src/a.ts');
    for (const c of back) assert.ok(!c.startsWith('..'), '逃逸出 projectDir 的候选不产出');
  });

  it('E4. 源路径未知 → 无法解析相对目标：返回空（解析不到就放弃，不强求）', () => {
    assert.deepEqual(resolvePrefetchCandidates('./util', ''), []);
  });

  it('E5. 缓存键归一：反斜杠 / 头部 ./ 收敛', () => {
    assert.equal(normalizePrefetchKey('src/helper.ts'), 'src/helper.ts');
    assert.equal(normalizePrefetchKey('./src/helper.ts'), 'src/helper.ts');
    assert.equal(normalizePrefetchKey('src\\helper.ts'), 'src/helper.ts');
  });
});

describe('P7a 投机预取：指针块渲染', () => {
  it('P1. 门控命中形态：块头对齐 [tf-stream:* 风格、含路径、含 tf-peek 取回指引，<200 字符', () => {
    const block = renderPrefetchPointer(['src/helper.ts']);
    assert.ok(block.startsWith('[tf-stream:prefetch hits=1]'), block);
    assert.ok(block.includes('src/helper.ts'));
    assert.ok(block.includes('tf-peek'));
    assert.ok(block.length < 200, `指针块预算 ${PREFETCH_POINTER_BUDGET} 字符，实测 ${block.length}`);
  });

  it('P2. 多文件：全列仍 <200；超预算时收缩为省略形态但块头与指引永不省略', () => {
    const long = Array.from({ length: 4 }, (_, i) => `src/very/deeply/nested/directory/structure/module-file-number-${i}.ts`);
    const block = renderPrefetchPointer(long);
    assert.ok(block.length < 200, `实测 ${block.length}`);
    assert.ok(block.includes('tf-peek'), '取回指引永不省略');
    assert.ok(block.includes('hits=4'), '命中计数保留');
    const extreme = renderPrefetchPointer(['x'.repeat(500)]);
    assert.ok(extreme.length < 200, `极端长路径仍 <200，实测 ${extreme.length}`);
    assert.ok(extreme.includes('tf-peek'));
  });

  it('P3. 确定性：同输入同字节', () => {
    assert.equal(renderPrefetchPointer(['a.ts', 'b.ts']), renderPrefetchPointer(['a.ts', 'b.ts']));
  });
});
