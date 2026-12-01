// test/v072-verify-script.test.ts —— P0-2：工作区验收脚本交付门
//
// 依据 dsh-flash-presets 0.3.4 lib/delivery-gate.js：工作区有验收脚本（verify.sh / verify.ps1）
// 就在**交付时**跑一次，不通过则把尾部输出作为拒绝事由注入、不许交付；最多补 maxRounds 次。
// 本实现刻意不 steer 额外消息，直接复用既有「tf-final 拒绝 + 事由注入」通道。
//
// 0.5.3 修复的时序（本文件锁住）：
//   · 只在出现 final 候选时执行（不是每回合第 1 步）；
//   · **每次交付尝试都复验**——模型改好代码后能通过，而不是被第一次的失败结论一路拒到 blocked；
//   · 达到 maxRounds 后放行并记台账（拦不住的模型不被无限重灌）。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { LedgerSink } from '../src/entry/loop.ts';
import type { DriverPorts, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

const SCRIPT = 'verify.sh';
// 头部用可辨识的唯一串 + 长填充：尾部截断后它绝不该出现
const PREFIX = `HEAD-FILLER-LINE\n${'x'.repeat(1500)}\n`;
const DETAIL = `${PREFIX}FAIL: 3 checks failed\n  sample[0] mismatch\n  sample[1] mismatch\n  sample[2] mismatch\nTAIL-MARKER`;

function block(text: string) {
  return [
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

interface HarnessOpts {
  exists?: boolean;
  /** 每次交付尝试的脚本结果（按序消费；用尽后沿用最后一个） */
  verifySeq: boolean[];
  maxRounds?: number;
  enabled?: boolean;
  /** 传 false 模拟宿主没给 projectFacts（默认装配的常见形态） */
  withProjectFacts?: boolean;
  existsThrows?: boolean;
  /** 前 N 步只干活不发 final */
  workSteps?: number;
}

function makeHarness(opts: HarnessOpts) {
  const requests: StreamRequestOptions[] = [];
  const verifications: Array<{ atRequest: number; cmd: string; purpose: string }> = [];
  const workSteps = opts.workSteps ?? 1;
  const steps = [
    ...Array.from({ length: workSteps }, (_, i) => block(`第 ${i + 1} 步干活。\n<tf-bash cmd="echo work${i}" id="b${i}"/>\n`)),
    block('<tf-final id="f1" summary="完成：任务已做完，答案原文为 42，未验证项无。"/>\n'),
    block('收到拒绝，已修复，重新交付。\n<tf-final id="f2" summary="完成：已按验收反馈修复，答案原文为 42，未验证项无。"/>\n'),
    block('再交付一次。\n<tf-final id="f3" summary="完成：再次交付，答案原文为 42，未验证项无。"/>\n'),
  ];
  let call = 0;
  let verifyCall = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = steps[Math.min(call, steps.length - 1)]!;
      call += 1;
      return normalizeStreamShim((async function* () {
        for (const c of chunks) yield c as never;
      })()) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } })),
    }),
    runVerification: async (commands) => {
      const ok = opts.verifySeq[Math.min(verifyCall, opts.verifySeq.length - 1)] ?? false;
      verifyCall += 1;
      verifications.push({ atRequest: requests.length, cmd: commands[0]!.cmd, purpose: commands[0]!.purpose });
      return { ok, detail: DETAIL };
    },
    ...(opts.withProjectFacts === false
      ? {}
      : {
          projectFacts: {
            cwd: 'C:/proj',
            hasPackageJson: () => false,
            hasNodeModules: () => false,
            runnableScripts: () => [],
            existsFile: (rel: string) => {
              if (opts.existsThrows === true) throw new Error('EACCES');
              return (opts.exists ?? true) && rel === SCRIPT;
            },
          },
        }),
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'm',
    streamIdleTimeoutMs: 30_000,
    maxSteps: 8,
    requireFinal: true,
    verifyScript: { enabled: opts.enabled !== false, maxRounds: opts.maxRounds ?? 2, tailChars: 400 },
  });
  const ledger: Array<{ type: string; data: unknown }> = [];
  driver.attachLedger({ record: (type, data) => ledger.push({ type, data }) } as LedgerSink);
  driver.pushUserTask('验收脚本演练。');
  const texts = () => requests.flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join('')));
  return { driver, requests, verifications, ledger, texts };
}

test('P0-2/1. 模型修好后必须能通过（0.5.3 回归：旧实现只跑第 1 步，修好也被拒到 blocked）', async () => {
  const h = makeHarness({ verifySeq: [false, true] });
  const reason = await h.driver.runTurn();

  assert.equal(reason.kind, 'completed', `修好后应交付成功，实际 ${JSON.stringify(reason)}`);
  assert.equal(h.verifications.length, 2, '每次交付尝试都要复验（第 1 次失败、第 2 次通过）');
  const injected = h.texts().filter((t) => t.includes('tf-final 过早'));
  assert.ok(injected.length > 0, '第一次失败必须注入拒绝事由');
  assert.match(injected.join('\n'), /验收脚本 verify\.sh 未通过/, '事由必须点名脚本');
  assert.ok(
    h.ledger.some((e) => JSON.stringify(e).includes('"ok":true') && JSON.stringify(e).includes('script')),
    '通过时必须留台账',
  );
});

test('P0-2/2. 只在交付尝试时跑，不在干活的步骤上跑', async () => {
  const h = makeHarness({ verifySeq: [true], workSteps: 2 });
  const reason = await h.driver.runTurn();

  assert.equal(reason.kind, 'completed');
  assert.equal(h.verifications.length, 1, '只有 1 次交付尝试 → 只跑 1 次（不是每步都跑）');
  // 第 1、2 步在干活，第 3 个请求（带 final）响应后才校验；旧实现会在第 1 个请求后就跑
  assert.equal(h.verifications[0]!.atRequest, 3, `应在第 3 次请求时校验（实际 ${h.verifications[0]!.atRequest}）`);
  assert.equal(h.verifications[0]!.purpose, 'verify');
  assert.match(h.verifications[0]!.cmd, /verify\.sh/, '命令必须指向工作区脚本');
});

test('P0-2/3. 达 maxRounds 后放行并记 released（拦不住的模型不被无限重灌）', async () => {
  const h = makeHarness({ verifySeq: [false, false, false], maxRounds: 2 });
  const reason = await h.driver.runTurn();

  assert.equal(reason.kind, 'completed', `达上限后应放行，实际 ${JSON.stringify(reason)}`);
  assert.equal(h.verifications.length, 2, '最多跑 maxRounds 次');
  assert.ok(
    h.ledger.some((e) => JSON.stringify(e).includes('"released":true')),
    '放行必须留账（released: true），不能静默放行',
  );
});

test('P0-2/4. 默认关闭 + 脚本不存在 → 都不执行、不拦', async () => {
  const off = makeHarness({ verifySeq: [false], enabled: false });
  await off.driver.runTurn();
  assert.equal(off.verifications.length, 0, '默认关闭：绝不执行工作区脚本');

  const missing = makeHarness({ verifySeq: [false], exists: false });
  const reason = await missing.driver.runTurn();
  assert.equal(reason.kind, 'completed');
  assert.equal(missing.verifications.length, 0, '没有脚本就不跑');
  assert.ok(
    missing.ledger.some((e) => JSON.stringify(e).includes('"script":null')),
    '没有脚本也要留账（script: null + 候选名）',
  );
});

test('P0-2/5. maxRounds=0 → 不跑不拦（显式回退点）', async () => {
  const h = makeHarness({ verifySeq: [false], maxRounds: 0 });
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed');
  assert.equal(h.verifications.length, 0);
});

test('P0-2/6. 门开了却没有 projectFacts 端口 → 不能静默失效（告警 + 台账）', async () => {
  const h = makeHarness({ verifySeq: [false], withProjectFacts: false });
  const reason = await h.driver.runTurn();

  assert.equal(reason.kind, 'completed', '端口缺失时降级放行，不能把回合打成 blocked');
  assert.ok(
    h.ledger.some((e) => JSON.stringify(e).includes('"skipped":"no-project-ports"')),
    '必须留台账说明门没生效（skipped: no-project-ports）',
  );
});

test('P0-2/7. existsFile 抛错 → 降级为「没有脚本」，不得让整回合 driver-error', async () => {
  const h = makeHarness({ verifySeq: [false], existsThrows: true });
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', `不应炸：${JSON.stringify(reason)}`);
  assert.equal(h.verifications.length, 0);
});

test('P0-2/8. 失败事由取**尾部**（tailChars），前言不许挤掉失败断言', async () => {
  const h = makeHarness({ verifySeq: [false], maxRounds: 1, tailChars: 200 });
  await h.driver.runTurn();

  const injected = h.texts().filter((t) => t.includes('tf-final 过早')).join('\n');
  assert.match(injected, /TAIL-MARKER/, '必须带尾部失败断言');
  assert.ok(!injected.includes('HEAD-FILLER-LINE'), '头部前言不该占满事由');
  assert.match(injected, /前 \d+ 字符已省略/, '截断必须写明省略量');
});

test('P0-2/9. 无脚本 + 多次交付尝试 → 不得 TypeError 打死回合（0.5.3r1 回归）', async () => {
  // 第一次交付尝试走 prose 路径（只有失败命令，productiveOkCount=0 故不交付）→ 探测并缓存
  // "没有脚本"；第二次交付尝试（tf-final）若再走 endsWith(null) 就会把整回合打成 driver-error。
  const requests: StreamRequestOptions[] = [];
  const steps = [
    block('这步只有一条失败命令。\n<tf-bash cmd="nope" id="b0"/>\n'),
    block('<tf-final id="f1" summary="完成：没有验收脚本时照常交付，答案原文 42，未验证项无。"/>\n'),
  ];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = steps[Math.min(call, steps.length - 1)]!;
      call += 1;
      return normalizeStreamShim((async function* () {
        for (const c of chunks) yield c as never;
      })()) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: 'boom' }], isError: true } })),
    }),
    runVerification: async () => ({ ok: false, detail: 'unused' }),
    projectFacts: {
      cwd: 'C:/proj',
      hasPackageJson: () => false,
      hasNodeModules: () => false,
      runnableScripts: () => [],
      existsFile: () => false,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'm', streamIdleTimeoutMs: 30_000, maxSteps: 6, requireFinal: true,
    verifyScript: { enabled: true, maxRounds: 2, tailChars: 200 },
  });
  driver.pushUserTask('无脚本演练。');
  const reason = await driver.runTurn();
  assert.notEqual(reason.kind, 'error', `不得以 driver-error 收场：${JSON.stringify(reason)}`);
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
});

test('P0-2/10. 构建失败不得被"验收门放行"顺手吞掉（伪造交付）', async () => {
  const requests: StreamRequestOptions[] = [];
  const steps = [
    block('干活。\n<tf-bash cmd="work" id="b0"/>\n'),
    block('<tf-final id="f1" summary="完成：构建挂了也交付，答案原文 42，未验证项无。"/>\n'),
    block('<tf-final id="f2" summary="完成：再交付一次，答案原文 42，未验证项无。"/>\n'),
  ];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = steps[Math.min(call, steps.length - 1)]!;
      call += 1;
      return normalizeStreamShim((async function* () {
        for (const c of chunks) yield c as never;
      })()) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } })),
    }),
    // 构建与验收都失败：构建失败优先级更高，绝不能被验收门的 released 顺带放行
    runVerification: async () => ({ ok: false, detail: 'TS2304: Cannot find name \'foo\'' }),
    projectFacts: {
      cwd: 'C:/proj',
      hasPackageJson: () => true,
      hasNodeModules: () => true,
      runnableScripts: () => [],
      existsFile: (rel: string) => rel === SCRIPT,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'm', streamIdleTimeoutMs: 30_000, maxSteps: 6, requireFinal: true,
    verifyScript: { enabled: true, maxRounds: 2, tailChars: 400 },
  });
  driver.pushUserTask('构建失败演练。');
  const reason = await driver.runTurn();
  assert.notEqual(reason.kind, 'completed', `构建失败时不得判 completed：${JSON.stringify(reason)}`);
});
