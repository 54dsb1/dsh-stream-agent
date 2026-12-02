// test/kernel/projection-attrs.test.ts —— 0.5.4（P7c）：单命令投影的纯函数半边
//
// 覆盖（plan §3-P7c）：
//   1. normalizeProjectionOptions：默认开 / 显式关（false 简写与 enabled:false）/
//      非法值回默认 + 告警（与 normalizeToolBatchOptions 同纪律）；
//   2. projectionSpecFromAttrs：四属性归一（select 字面 / re: 正则校验 / head / lines / count）、
//      无属性 = null（行为逐字节现状）、开关关 = 属性忽略；
//   3. 对照组纪律：非法 `re:` 正则必须结构化报错（bad-select-regex），不得静默忽略。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeProjectionOptions,
  projectionSpecFromAttrs,
  PROJECTION_DEFAULTS,
} from '../../src/kernel/tool-batch.ts';

describe('normalizeProjectionOptions：配置归一', () => {
  it('undefined = 默认开启，零告警', () => {
    const r = normalizeProjectionOptions(undefined);
    assert.deepEqual(r.options, PROJECTION_DEFAULTS);
    assert.deepEqual(r.warnings, []);
  });

  it('false 简写 = 显式关断（回退点）', () => {
    const r = normalizeProjectionOptions(false);
    assert.equal(r.options.enabled, false);
    assert.deepEqual(r.warnings, []);
  });

  it('{ enabled: false } 与 { enabled: true }', () => {
    assert.equal(normalizeProjectionOptions({ enabled: false }).options.enabled, false);
    assert.equal(normalizeProjectionOptions({ enabled: true }).options.enabled, true);
  });

  it('非法值：回默认 + 告警（不静默改语义，也不拒载）', () => {
    for (const bad of [null, 42, 'off', []]) {
      const r = normalizeProjectionOptions(bad);
      assert.equal(r.options.enabled, true, `非法值 ${String(bad)} 回默认`);
      assert.ok(r.warnings.length >= 1, `非法值 ${String(bad)} 必须告警`);
    }
    const r = normalizeProjectionOptions({ enabled: 'yes' });
    assert.equal(r.options.enabled, true);
    assert.ok(r.warnings[0]!.includes('projection.enabled'));
  });
});

describe('projectionSpecFromAttrs：属性 → 投影规格', () => {
  it('无投影属性 = null（行为与现状逐字节一致）', () => {
    assert.equal(projectionSpecFromAttrs({ path: 'a.ts' }, true).spec, null);
    assert.equal(projectionSpecFromAttrs({ path: 'a.ts', offset: '2', limit: '10' }, true).spec, null);
  });

  it('开关关 = 属性忽略（即使属性齐备也返回 null）', () => {
    const r = projectionSpecFromAttrs({ select: 'ERROR', head: '20', count: 'true', lines: '1-5' }, false);
    assert.equal(r.spec, null);
    assert.equal(r.error, null);
  });

  it('select 字面子串原样进入规格', () => {
    const r = projectionSpecFromAttrs({ select: 'ERROR' }, true);
    assert.deepEqual(r.spec, { select: 'ERROR' });
  });

  it('select re: 合法正则进入规格；非法正则结构化报错（对照组：不得静默忽略）', () => {
    const ok = projectionSpecFromAttrs({ select: 're:^ERROR\\s+' }, true);
    assert.deepEqual(ok.spec, { select: 're:^ERROR\\s+' });
    const bad = projectionSpecFromAttrs({ select: 're:[' }, true);
    assert.equal(bad.spec, null);
    assert.ok(bad.error !== null && bad.error.startsWith('bad-select-regex'), '非法 re: 必须 error，不得静默');
  });

  it('head：正整数字符串归一；非法值忽略', () => {
    assert.deepEqual(projectionSpecFromAttrs({ head: '20' }, true).spec, { head: 20 });
    assert.equal(projectionSpecFromAttrs({ head: '0' }, true).spec, null, '0/负数 = 忽略');
    assert.equal(projectionSpecFromAttrs({ head: 'abc' }, true).spec, null, '非数字 = 忽略');
    assert.equal(projectionSpecFromAttrs({ head: '-3' }, true).spec, null);
    assert.equal(projectionSpecFromAttrs({ head: '2.5' }, true).spec, null);
  });

  it('lines："a-b" 归一；非法格式忽略', () => {
    assert.deepEqual(projectionSpecFromAttrs({ lines: '3-40' }, true).spec, { lines: '3-40' });
    assert.deepEqual(projectionSpecFromAttrs({ lines: '3 - 40' }, true).spec, { lines: '3 - 40' });
    assert.deepEqual(projectionSpecFromAttrs({ lines: '40-3' }, true).spec, { lines: '40-3' }, '逆序区间格式合法（projectOutput 内按空行段处理）');
    assert.equal(projectionSpecFromAttrs({ lines: 'abc' }, true).spec, null);
  });

  it('count：仅字面 "true" 生效', () => {
    assert.deepEqual(projectionSpecFromAttrs({ count: 'true' }, true).spec, { count: true });
    assert.equal(projectionSpecFromAttrs({ count: 'false' }, true).spec, null);
    assert.equal(projectionSpecFromAttrs({ count: '1' }, true).spec, null);
  });

  it('组合属性全部归一；空串 select 不算声明', () => {
    const r = projectionSpecFromAttrs({ select: 'ERROR', head: '5', lines: '1-10', count: 'true' }, true);
    assert.deepEqual(r.spec, { select: 'ERROR', head: 5, lines: '1-10', count: true });
    assert.equal(projectionSpecFromAttrs({ select: '' }, true).spec, null);
  });
});
