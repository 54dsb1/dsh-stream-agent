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
  parseAcceptancePredicate,
  describePredicate,
  isRunCommandWhitelisted,
  appendExitMarker,
  parseExitMarker,
  normalizePropheticFinalOptions,
  DEFAULT_RUN_COMMAND_WHITELIST,
} from '../../src/kernel/delivery.ts';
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
// H1-③：run 类运行谓词
// ---------------------------------------------------------------------------

describe('P8 H1-③：run 类运行谓词解析（extended 门控）', () => {
  it('R1. extended=true 解析 run / run_output_contains（exit 缺省 0）', () => {
    const a = parseAcceptancePredicate('全部测试通过 :: run(npm test, exit=0)', { extended: true });
    assert.deepEqual(a.predicate, { kind: 'run', cmd: 'npm test', exit: 0 });
    const b = parseAcceptancePredicate('全部测试通过 :: run(npm test)', { extended: true });
    assert.deepEqual(b.predicate, { kind: 'run', cmd: 'npm test', exit: 0 });
    const c = parseAcceptancePredicate('日志含 ERROR :: run_output_contains(npm test, "0 failures", exit=0)', { extended: true });
    // P8-r2（S3-4）：参数剥引号（与 where 的 unquote 同口径）——引号留在 needle 里会让
    // 子串匹配永远不命中（模型写法正确却被判失败）。
    assert.deepEqual(c.predicate, { kind: 'run-output', cmd: 'npm test', needle: '0 failures', exit: 0 });
    const cq = parseAcceptancePredicate('测试通过 :: run("npm test", exit=0)', { extended: true });
    assert.deepEqual(cq.predicate, { kind: 'run', cmd: 'npm test', exit: 0 });
    // exit 以外的数字后缀不是 exit（cmd 内含逗号拼回）
    const d = parseAcceptancePredicate('构建通过 :: run(npm run build, --silent)', { extended: true });
    assert.deepEqual(d.predicate, { kind: 'run', cmd: 'npm run build, --silent', exit: 0 });
    // 期望退出码非 0（幂等探针类声明）
    const e = parseAcceptancePredicate('探针 :: run(npm test, exit=2)', { extended: true });
    assert.deepEqual(e.predicate, { kind: 'run', cmd: 'npm test', exit: 2 });
    // 后缀被剥离：textHash 基准 = 剥离后的文本
    assert.equal(a.text, '全部测试通过');
  });

  it('R2. extended 缺省（现状）不解析 run 类——后缀不剥离，谓词 null', () => {
    const a = parseAcceptancePredicate('全部测试通过 :: run(npm test, exit=0)');
    assert.equal(a.predicate, null);
    assert.equal(a.text, '全部测试通过 :: run(npm test, exit=0)');
    // 既有四类谓词不受影响（逐字节现状）
    const b = parseAcceptancePredicate('文件存在 :: exists(dist/x.js)');
    assert.deepEqual(b.predicate, { kind: 'exists', path: 'dist/x.js' });
    assert.equal(b.text, '文件存在');
  });

  it('R3. describePredicate 覆盖 run 类', () => {
    assert.equal(describePredicate({ kind: 'run', cmd: 'npm test', exit: 0 }), 'run(npm test, exit=0)');
    assert.equal(
      describePredicate({ kind: 'run-output', cmd: 'npm test', needle: 'ok', exit: 0 }),
      'run_output_contains(npm test, "ok", exit=0)',
    );
  });
});

describe('P8 H1-③：run 命令白名单（幂等面，fail-closed）', () => {
  it('W1. 白名单幂等命令放行（S2-13：固定参数形态，整条精确匹配）', () => {
    assert.equal(isRunCommandWhitelisted('npm test').ok, true);
    assert.equal(isRunCommandWhitelisted('npm run build').ok, true);
    assert.equal(isRunCommandWhitelisted('node --test').ok, true);
    assert.equal(isRunCommandWhitelisted('npx tsc --noEmit').ok, true);
    assert.equal(isRunCommandWhitelisted('npx vitest run').ok, true);
    // S2-13：模型不得自选 target/附加参数（`npx vitest run --reporter=dot` / `pytest -q`
    // / `node --test evil.js` 都会执行模型指定的目标——任意代码执行面）。
    assert.equal(isRunCommandWhitelisted('npx vitest run --reporter=dot').ok, false, '附加参数不再放行');
    assert.equal(isRunCommandWhitelisted('pytest -q').ok, false, '附加参数不再放行');
    assert.equal(isRunCommandWhitelisted('node --test evil.js').ok, false, '不得自选 target（任意代码执行）');
    assert.equal(isRunCommandWhitelisted('npx tsc src/whatever.ts').ok, false, 'tsc 收窄为 --noEmit 固定形态');
    assert.equal(isRunCommandWhitelisted('make deploy').ok, false, 'make 已移除（任意 target）');
  });

  it('W2. 写命令 / 组合 / 管道 / 重定向 / 注入面拒绝', () => {
    assert.equal(isRunCommandWhitelisted('rm -rf dist').ok, false, '删除命令不在白名单');
    assert.equal(isRunCommandWhitelisted('npm install').ok, false, 'install 不在白名单（副作用）');
    assert.equal(isRunCommandWhitelisted('npm test && npm run build').ok, false, '组合命令');
    assert.equal(isRunCommandWhitelisted('npm test; rm x').ok, false, '分号组合');
    assert.equal(isRunCommandWhitelisted('npm test > out.log').ok, false, '重定向可写文件');
    assert.equal(isRunCommandWhitelisted('echo `rm x`').ok, false, '反引号注入面');
    assert.equal(isRunCommandWhitelisted('npm test | tee x').ok, false, '管道可写');
    assert.equal(isRunCommandWhitelisted('').ok, false, '空命令');
    // 白名单可注入覆盖（默认表不可变）
    assert.ok(DEFAULT_RUN_COMMAND_WHITELIST.length > 0);
  });
});

describe('P8 H1-③：退出码标记（双方言）与 propheticFinal 归一', () => {
  it('X1. appendExitMarker + parseExitMarker（pwsh / sh）', () => {
    const sh = appendExitMarker('npm test', 'sh');
    assert.equal(sh, 'npm test; echo "__TF_EXIT=$?"');
    const pwsh = appendExitMarker('npm test', 'pwsh');
    assert.equal(pwsh, 'npm test; Write-Output "__TF_EXIT=$LASTEXITCODE"');
    assert.equal(parseExitMarker('out1\n__TF_EXIT=0'), 0);
    assert.equal(parseExitMarker('__TF_EXIT=1\n__TF_EXIT=0'), 0, '取最后一个标记');
    assert.equal(parseExitMarker('__TF_EXIT=3'), 3);
    assert.equal(parseExitMarker('no marker here'), null);
    assert.equal(parseExitMarker('__TF_EXIT=$?'), null, '未展开的 shell 变量不算标记');
  });

  it('X2. normalizePropheticFinalOptions：默认关；只有显式 enabled:true 才开', () => {
    assert.deepEqual(normalizePropheticFinalOptions(undefined).options, { enabled: false, timeoutMs: 60_000 });
    assert.deepEqual(normalizePropheticFinalOptions(false).options, { enabled: false, timeoutMs: 60_000 });
    assert.deepEqual(normalizePropheticFinalOptions({ enabled: true }).options, { enabled: true, timeoutMs: 60_000 });
    const clamped = normalizePropheticFinalOptions({ enabled: true, timeoutMs: -5 });
    assert.equal(clamped.options.timeoutMs, 60_000, '非法 timeout 回默认 + 告警');
    assert.ok(clamped.warnings.length === 1);
  });
});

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
