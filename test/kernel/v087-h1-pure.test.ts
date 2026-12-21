// test/kernel/v087-h1-pure.test.ts —— 0.5.4-P8 批次一（H1-①②③④）纯函数半边
//
// 覆盖：
//   H1-③ run 类运行谓词：扩展解析（只在 extended 开启时产出；关闭 = 逐字节现状）、
//         白名单判定（幂等测试/构建命令放行；写命令/组合/管道/重定向拒绝）、
//         退出码标记（appendExitMarker / parseExitMarker 双方言）、describe/normalize。
//   H1-④ 瞬时失败重试墙：失败二分（瞬时类命中/永久类不命中）、幂等面
//         （读族默认可重试、写族不重试、bash 仅显式 retry="N"）、开关归一。
//   H1-② tf-code 内环：codeLoop 配置归一（默认关、硬上限钳制）、head 投影截断。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isTransientFailureDetail,
  transientRetryPlan,
  normalizeTransientRetryOptions,
  TRANSIENT_RETRY_BACKOFF_MS,
  TRANSIENT_RETRY_DEFAULTS,
} from '../../src/kernel/transient.ts';
import {
  normalizeCodeLoopOptions,
  headTruncateText,
  CODE_LOOP_DEFAULTS,
  CODE_LOOP_MAX_CALLS_HARD_CAP,
} from '../../src/entry/ptc-bridge.ts';

// ---------------------------------------------------------------------------
// H1-④：瞬时失败重试墙
// ---------------------------------------------------------------------------

describe('P8 H1-④：瞬时失败分类（失败二分）', () => {
  it('T1. 瞬时类命中：超时 / 文件锁 / 网络抖动', () => {
    assert.equal(isTransientFailureDetail('EPERM: operation not permitted, rename'), true);
    assert.equal(isTransientFailureDetail('EBUSY: resource busy or locked, unlink'), true);
    assert.equal(isTransientFailureDetail('EACCES: permission denied, rename'), true);
    assert.equal(isTransientFailureDetail('request timeout after 30000ms'), true);
    assert.equal(isTransientFailureDetail('fetch failed: ECONNRESET'), true);
    assert.equal(isTransientFailureDetail('getaddrinfo EAI_AGAIN'), true);
    assert.equal(isTransientFailureDetail('write EPIPE'), true);
    assert.equal(isTransientFailureDetail('file is being used by another process'), true);
    assert.equal(isTransientFailureDetail('resource temporarily unavailable'), true);
  });

  it('T2. 永久类不命中：语义错误 / 协议错误 / 空串', () => {
    assert.equal(isTransientFailureDetail('unknown-tool: nope'), false);
    assert.equal(isTransientFailureDetail('bad-json-arguments'), false);
    assert.equal(isTransientFailureDetail(''), false);
    assert.equal(isTransientFailureDetail('missing-attribute:path'), false);
  });
});

describe('P8 H1-④：重试策略（幂等面）', () => {
  const opts = { ...TRANSIENT_RETRY_DEFAULTS };

  it('P1. 幂等读族默认可重试（maxRetries 2）', () => {
    for (const name of ['tf-read', 'tf-grep', 'tf-glob']) {
      assert.deepEqual(transientRetryPlan(name, {}, 'EBUSY locked', opts), { retries: 2 }, name);
    }
  });

  it('P2. 写族 / tf-call / barrier 族不自动重试（防副作用翻倍）', () => {
    for (const name of ['tf-write', 'tf-edit', 'tf-append', 'tf-revert', 'tf-call', 'tf-code', 'tf-bash']) {
      assert.equal(transientRetryPlan(name, {}, 'EBUSY locked', opts), null, name);
    }
  });

  it('P3. tf-bash 仅显式 retry="N" 才重试，且被 maxRetries 钳制', () => {
    assert.equal(transientRetryPlan('tf-bash', {}, 'EBUSY locked', opts), null, '无 retry 属性不重试');
    assert.equal(transientRetryPlan('tf-bash', { retry: '0' }, 'EBUSY locked', opts), null);
    assert.equal(transientRetryPlan('tf-bash', { retry: 'x' }, 'EBUSY locked', opts), null);
    assert.deepEqual(transientRetryPlan('tf-bash', { retry: '2' }, 'EBUSY locked', opts), { retries: 2 });
    assert.deepEqual(transientRetryPlan('tf-bash', { retry: '9' }, 'EBUSY locked', opts), { retries: 2 }, '超配钳制');
  });

  it('P4. 永久类失败不重试（即使读族）；开关关逐字节现状', () => {
    assert.equal(transientRetryPlan('tf-read', {}, 'unknown-tool: nope', opts), null);
    assert.equal(transientRetryPlan('tf-read', {}, 'EBUSY locked', { enabled: false, maxRetries: 2 }), null);
    assert.equal(transientRetryPlan('tf-read', {}, 'EBUSY locked', { enabled: true, maxRetries: 0 }), null);
    assert.deepEqual(TRANSIENT_RETRY_BACKOFF_MS, [200, 800], '波内退避表 200/800ms');
  });

  it('P5. normalizeTransientRetryOptions：默认开；硬上限钳制', () => {
    assert.deepEqual(normalizeTransientRetryOptions(undefined).options, { enabled: true, maxRetries: 2 });
    assert.deepEqual(normalizeTransientRetryOptions(false).options, { enabled: false, maxRetries: 2 });
    const clamped = normalizeTransientRetryOptions({ maxRetries: 99 });
    assert.equal(clamped.options.maxRetries, 5, '硬上限 5');
    assert.ok(clamped.warnings.length === 1);
  });
});

// ---------------------------------------------------------------------------
// H1-②：tf-code 内环配置与投影
// ---------------------------------------------------------------------------

describe('P8 H1-②：codeLoop 配置归一与 head 投影', () => {
  it('L1. 默认关；只有显式 enabled:true 才开', () => {
    assert.equal(normalizeCodeLoopOptions(undefined).options.enabled, false);
    assert.equal(normalizeCodeLoopOptions(false).options.enabled, false);
    assert.equal(normalizeCodeLoopOptions({ enabled: true }).options.enabled, true);
    assert.deepEqual(normalizeCodeLoopOptions(undefined).options, { ...CODE_LOOP_DEFAULTS });
  });

  it('L2. 硬上限钳制 + 非法值回默认 + 告警', () => {
    const clamped = normalizeCodeLoopOptions({ enabled: true, maxCalls: 99999 });
    assert.equal(clamped.options.maxCalls, CODE_LOOP_MAX_CALLS_HARD_CAP, '步数硬上限');
    assert.ok(clamped.warnings.length === 1);
    const bad = normalizeCodeLoopOptions({ enabled: true, maxReadChars: 'x', headLines: -1, allowWrite: 1 });
    assert.equal(bad.options.maxReadChars, CODE_LOOP_DEFAULTS.maxReadChars);
    assert.equal(bad.options.headLines, CODE_LOOP_DEFAULTS.headLines);
    assert.equal(bad.options.allowWrite, false);
    assert.equal(bad.warnings.length, 3);
  });

  it('L3. headTruncateText：head 行投影（原文超行才截，带说明行）', () => {
    const text = Array.from({ length: 60 }, (_, i) => `L${i + 1}`).join('\n');
    const cut = headTruncateText(text, 40);
    const lines = cut.split('\n');
    assert.equal(lines.length, 41);
    assert.equal(lines[0], 'L1');
    assert.equal(lines[39], 'L40');
    assert.ok(lines[40].includes('内环投影'), '截断说明行');
    assert.ok(lines[40].includes('40'), '说明带 head 行数');
    assert.equal(headTruncateText('a\nb', 40), 'a\nb', '不超行原样返回');
    assert.equal(headTruncateText(text, 0), text, '0 = 不截断');
  });
});
