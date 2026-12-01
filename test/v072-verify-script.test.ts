// test/v072-verify-script.test.ts —— P0-2：工作区验收脚本交付门
//
// 依据 dsh-flash-presets 0.3.4 lib/delivery-gate.js：工作区有验收脚本（verify.sh / verify.ps1）
// 就跑一次，不通过则把尾部输出作为拒绝事由注入、不许交付；最多补 maxRounds 次。
// 本实现刻意不 steer 额外消息，直接复用既有「tf-final 拒绝 + 事由注入」通道。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { LedgerSink } from '../src/entry/loop.ts';
import type { DriverPorts, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

const SCRIPT = 'verify.sh';
const DETAIL = 'FAIL: 3 checks failed\n  sample[0] mismatch\n  sample[1] mismatch\n  sample[2] mismatch\nTAIL-MARKER';

function block(text: string) {
  return [
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

interface HarnessOpts {
  exists: boolean;
  verifyOk: boolean;
  maxRounds?: number;
  enabled?: boolean;
}

function makeHarness(opts: HarnessOpts) {
  const requests: StreamRequestOptions[] = [];
  const verifications: Array<ReadonlyArray<{ name: string; cmd: string; purpose: string }>> = [];
  const steps = [
    block('先做点活。\n<tf-bash cmd="echo work" id="b1"/>\n'),
    block('<tf-final id="f1" summary="完成：任务已做完，答案原文为 42，未验证项无。"/>\n'),
    block('收到拒绝，说明已完成。\n<tf-final id="f2" summary="完成：任务已做完，答案原文为 42，未验证项无。"/>\n'),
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
    runVerification: async (commands) => {
      verifications.push(commands.map((c) => ({ name: c.name, cmd: c.cmd, purpose: c.purpose })));
      return { ok: opts.verifyOk, detail: DETAIL };
    },
    projectFacts: {
      cwd: 'C:/proj',
      hasPackageJson: () => false,
      hasNodeModules: () => false,
      runnableScripts: () => [],
      existsFile: (rel: string) => opts.exists && rel === SCRIPT,
    },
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
  return { driver, requests, verifications, ledger };
}

test('P0-2/1. 脚本不通过 → tf-final 被拒，事由带脚本名与尾部输出；命令经 purpose=verify 派发', async () => {
  const h = makeHarness({ exists: true, verifyOk: false });
  const reason = await h.driver.runTurn();
  // 门禁生效时回合以 blocked 收场（不是 completed）：交付被拒、没有可交付答案。
  assert.equal(reason.kind, 'blocked', JSON.stringify(reason));
  assert.match(JSON.stringify(reason), /验收脚本 verify\.sh 未通过/);

  assert.equal(h.verifications.length, 1, '只跑一次（每回合一次）');
  assert.equal(h.verifications[0]![0]!.purpose, 'verify');
  assert.match(h.verifications[0]![0]!.cmd, /verify\.sh/, '命令必须指向工作区脚本');

  const injected = h.requests
    .flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join('')))
    .filter((t) => t.includes('tf-final 过早'));
  assert.ok(injected.length > 0, '必须注入拒绝事由');
  assert.match(injected.join('\n'), /验收脚本 verify\.sh 未通过/, '事由必须点名脚本');
  assert.match(injected.join('\n'), /TAIL-MARKER/, '事由必须带尾部输出（模型要知道哪里失败）');
  assert.ok(
    h.ledger.some((e) => JSON.stringify(e).includes('"verification":"script"')),
    '台账记 verification: script',
  );
});

test('P0-2/2. 脚本通过 → 不拦交付，台账 ok=true', async () => {
  const h = makeHarness({ exists: true, verifyOk: true });
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed');
  assert.equal(h.verifications.length, 1);
  assert.ok(
    !h.requests.flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join(''))).join('\n').includes('验收脚本 verify.sh 未通过'),
    '通过时不得注入拒绝事由',
  );
  assert.ok(h.ledger.some((e) => JSON.stringify(e).includes('"ok":true') && JSON.stringify(e).includes('script')));
});

test('P0-2/3. 默认关闭 + 脚本不存在 → 都不执行、不拦', async () => {
  const off = makeHarness({ exists: true, verifyOk: false, enabled: false });
  await off.driver.runTurn();
  assert.equal(off.verifications.length, 0, '默认关闭：绝不执行工作区脚本');

  const missing = makeHarness({ exists: false, verifyOk: false });
  const reason = await missing.driver.runTurn();
  assert.equal(reason.kind, 'completed');
  assert.equal(missing.verifications.length, 0, '没有脚本就不跑');
});

test('P0-2/4. maxRounds=0 → 不跑不拦（显式回退点）', async () => {
  const h = makeHarness({ exists: true, verifyOk: false, maxRounds: 0 });
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed');
  assert.equal(h.verifications.length, 0);
});
