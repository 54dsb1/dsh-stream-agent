// test/kernel/result-lifecycle.test.ts —— 0.5.4（P7b）：结果生命周期分层纯函数半边
//
// 覆盖：配置归一（默认 disabled / 非法值告警）、观测块字段提取、冷指针行（指针 +
// tf-peek 取回指引）、降冷龄期判定（首次存活标记 / 龄期累进 / cold 阈值 / 幂等）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  COLD_RESULT_MARKER,
  RESULT_LIFECYCLE_DEFAULTS,
  coldResultLine,
  extractObservationFields,
  isColdResultLine,
  lifecycleColdRewrites,
  normalizeResultLifecycleOptions,
} from '../../src/kernel/result-lifecycle.ts';

const HOT_BLOCK = '[tf-stream:observation handle=obs:read:r1@v1 key=src/app.ts]\nfiller line 1\nfiller line 2\n（细节用 tf-peek handle="obs:read:r1@v1" from_line=.. to_line=.. 取回）';
const STORED_BLOCK = '[tf-stream:observation handle=obs:bash:b1@v1 key=npm test store=.dsh-stream/obs/obs-bash-b1-v1.txt lines=120 bytes=6231]\npreview…\n（按需取回…）';

describe('P7b 结果生命周期：配置归一', () => {
  it('N1. 默认 disabled（默认分层不比 P5 现状更激进；未定义 = 逐字节现状回退点）', () => {
    const a = normalizeResultLifecycleOptions(undefined);
    assert.equal(a.options.enabled, false);
    assert.deepEqual(a.options, { ...RESULT_LIFECYCLE_DEFAULTS });
    assert.deepEqual(a.warnings, []);
    assert.equal(normalizeResultLifecycleOptions(false).options.enabled, false);
  });

  it('N2. 显式开启 + coldAfterCompactions：合法值生效；非法值回默认并告警（不静默）', () => {
    const on = normalizeResultLifecycleOptions({ enabled: true, coldAfterCompactions: 1 });
    assert.deepEqual(on.options, { enabled: true, coldAfterCompactions: 1 });
    assert.deepEqual(on.warnings, []);
    const bad = normalizeResultLifecycleOptions({ enabled: true, coldAfterCompactions: 0 });
    assert.equal(bad.options.coldAfterCompactions, RESULT_LIFECYCLE_DEFAULTS.coldAfterCompactions);
    assert.ok(bad.warnings.length > 0);
    const badType = normalizeResultLifecycleOptions('yes');
    assert.equal(badType.options.enabled, false);
    assert.ok(badType.warnings.length > 0);
  });
});

describe('P7b 结果生命周期：观测块字段提取', () => {
  it('E1. 观测块提取 handle/key；非观测块返回 null', () => {
    assert.deepEqual(extractObservationFields(HOT_BLOCK), { handle: 'obs:read:r1@v1', key: 'src/app.ts' });
    assert.deepEqual(extractObservationFields(STORED_BLOCK), { handle: 'obs:bash:b1@v1', key: 'npm test', store: '.dsh-stream/obs/obs-bash-b1-v1.txt' });
    assert.equal(extractObservationFields('[tf-stream:summary] 已压缩 3 条旧消息…'), null);
    assert.equal(extractObservationFields('[tf-stream:error id=r1 cmd=tf-read] boom'), null);
    assert.equal(extractObservationFields('普通 prose'), null);
  });

  it('E2. 无句柄的观测块不可降冷（tf-peek 无取回地址）→ null', () => {
    assert.equal(extractObservationFields('[tf-stream:observation key=orphan]\n正文'), null);
  });

  it('E3. S3-10：key 值含 `]` 不截断（头界取首行、key 贪婪到最后一个 `]` 再回推尾随属性）', () => {
    // 多行块：key 含 `]`（tf-peek 的 symbol/行段签名形态）
    const bracketed = '[tf-stream:observation handle=obs:read:r1@v1 key=tf-peek a[0] from 1]\n正文行';
    assert.deepEqual(extractObservationFields(bracketed), { handle: 'obs:read:r1@v1', key: 'tf-peek a[0] from 1' });
    // 旧实现（头界=第一个 `]`）会把 key 截成 `tf-peek a[0`——修复后完整保留
  });

  it('E4. S3-10：落盘块与冷行的 key 含 `]`——store/lines/bytes/cold 属性完整回推不丢', () => {
    const stored = '[tf-stream:observation handle=obs:bash:b1@v1 key=npm run build[all] store=.dsh-stream/obs/x.txt lines=3 bytes=9]\n预览';
    assert.deepEqual(
      extractObservationFields(stored),
      { handle: 'obs:bash:b1@v1', key: 'npm run build[all]', store: '.dsh-stream/obs/x.txt' },
    );
    const cold = coldResultLine('obs:bash:b1@v1', 'npm run build[all]', '.dsh-stream/obs/x.txt');
    const fields = extractObservationFields(cold);
    assert.ok(fields !== null);
    assert.equal(fields.handle, 'obs:bash:b1@v1');
    assert.equal(fields.key, 'npm run build[all]');
    assert.equal(fields.store, '.dsh-stream/obs/x.txt');
    // 含 `]` 的 key 参与降冷龄期判定端到端不变形（两次存活 → 冷）
    const marks = new Map<string, number>();
    lifecycleColdRewrites([stored], marks, 1, 2);
    const r = lifecycleColdRewrites([stored], marks, 2, 2);
    assert.ok(r[0] !== null && r[0]!.includes('cold=1'));
    assert.ok(r[0]!.includes('handle=obs:bash:b1@v1'));
  });
});

describe('P7b 结果生命周期：冷指针行', () => {
  it('C1. 冷行只留指针 + tf-peek 取回指引；不保留任何正文', () => {
    const cold = coldResultLine('obs:read:r1@v1', 'src/app.ts');
    assert.ok(cold.startsWith('[tf-stream:observation handle=obs:read:r1@v1 key=src/app.ts cold=1]'));
    assert.ok(cold.includes('tf-peek handle="obs:read:r1@v1"'));
    assert.ok(!cold.includes('filler line'), '冷行不携带正文');
    assert.equal(isColdResultLine(cold), true);
    assert.equal(isColdResultLine(HOT_BLOCK), false);
    assert.ok(cold.includes(COLD_RESULT_MARKER.trim()));
  });
});

describe('P7b 结果生命周期：降冷龄期判定', () => {
  it('L1. 首次存活只标记不降冷；龄期累进到阈值才冷（coldAfterCompactions=2）', () => {
    const marks = new Map<string, number>();
    // 压缩边界 #1：r1 首次存活 → 标记，保持 hot
    let r = lifecycleColdRewrites([HOT_BLOCK], marks, 1, 2);
    assert.equal(r[0], null);
    // 压缩边界 #2：第二次存活 → 龄期 2 ≥ 2 → 冷
    r = lifecycleColdRewrites([HOT_BLOCK], marks, 2, 2);
    assert.ok(r[0] !== null && r[0]!.includes('cold=1'));
    // 压缩边界 #3：冷行幂等（不再二次改写 → 无字节抖动）
    r = lifecycleColdRewrites([r[0]!], marks, 3, 2);
    assert.equal(r[0], null);
  });

  it('L2. coldAfterCompactions=1：首次存活即冷（显式最激进档）', () => {
    const marks = new Map<string, number>();
    const r = lifecycleColdRewrites([HOT_BLOCK], marks, 5, 1);
    assert.ok(r[0] !== null && r[0]!.includes('cold=1'));
  });

  it('L3. 只有观测结果块参与：summary / error / prose 一律原样（null）', () => {
    const marks = new Map<string, number>();
    const contents = [HOT_BLOCK, '[tf-stream:summary] 已压缩 2 条旧消息…', '[tf-stream:error id=x] boom', '普通 prose', STORED_BLOCK];
    const r = lifecycleColdRewrites(contents, marks, 1, 1);
    assert.equal(r[0] !== null, true, '观测块冷');
    assert.equal(r[1], null);
    assert.equal(r[2], null);
    assert.equal(r[3], null);
    assert.equal(r[4] !== null, true, '落盘观测块同样冷（指针行替换，原文在 store 文件里）');
    assert.ok(r[4]!.includes('store='), '冷行丢失 store 字段可接受，但 handle 必须保留');
    assert.ok(r[4]!.includes('handle=obs:bash:b1@v1'));
  });

  it('L4. 多块混合：每个 handle 独立龄期', () => {
    const marks = new Map<string, number>();
    lifecycleColdRewrites([HOT_BLOCK], marks, 1, 2); // r1 龄期 1
    const r = lifecycleColdRewrites([HOT_BLOCK, STORED_BLOCK], marks, 2, 2);
    assert.ok(r[0]!.includes('cold=1'), 'r1 第二次存活 → 冷');
    assert.equal(r[1], null, 'b1 首次存活 → 只标记');
  });
});
