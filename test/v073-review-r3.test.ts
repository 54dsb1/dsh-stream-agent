// test/v073-review-r3.test.ts —— 第三轮独立审查的跨模块修复回归
//
// 三条不变量：
//  1. 模型可见输出一律脱敏（交付校验的 build/verify 输出此前漏了）；
//  2. 回合边界清易变尾（非 durable 块不得跨回合复活、durable 块不得重复注入）；
//  3. 历史收缩（压缩/段边界）后投递账本失效（不得再回 [unchanged] 谎报"还在上下文"）。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ObservationLedger } from '../src/kernel/obs.ts';
import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, LedgerSink, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

const SECRET = 'sk-live-SECRET1234567890';

function block(text: string) {
  return [
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

function makeDriver(steps: string[][], opts: {
  toolText?: string;
  toolError?: boolean;
  runVerification?: (cmds: ReadonlyArray<{ cmd: string; purpose: string }>) => Promise<{ ok: boolean; detail: string }>;
  config?: Record<string, unknown>;
} = {}) {
  const requests: StreamRequestOptions[] = [];
  const ledger: Array<{ type: string; data: unknown }> = [];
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
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text', text: opts.toolText ?? 'ok' }], isError: opts.toolError === true },
      })),
    }),
    ...(opts.runVerification === undefined ? {} : { runVerification: opts.runVerification }),
    projectFacts: {
      cwd: 'C:/proj',
      hasPackageJson: () => false,
      hasNodeModules: () => false,
      runnableScripts: () => [],
      existsFile: (rel: string) => rel === 'verify.sh',
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'm', streamIdleTimeoutMs: 30_000, maxSteps: 8, requireFinal: true,
    ...opts.config,
  } as never);
  driver.attachLedger({ record: (type, data) => ledger.push({ type, data }) } as LedgerSink);
  return { driver, requests, ledger };
}

const allText = (requests: StreamRequestOptions[]): string =>
  requests.flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join(''))).join('\n');

test('R3/1. 交付校验输出必须脱敏（密钥不得进请求，也不得进台账）', async () => {
  const h = makeDriver([
    block('干活。\n<tf-bash cmd="w" id="b0"/>\n'),
    block('<tf-final id="f1" summary="完成：验收挂了，答案原文 42，未验证项无。"/>\n'),
    block('<tf-final id="f2" summary="完成：再交付，答案原文 42，未验证项无。"/>\n'),
  ], {
    runVerification: async () => ({ ok: false, detail: `FAIL: auth rejected (API_KEY=${SECRET})` }),
    config: { verifyScript: { enabled: true, maxRounds: 1, tailChars: 400 } },
  });
  h.driver.pushUserTask('脱敏演练。');
  await h.driver.runTurn();

  const texts = allText(h.requests);
  assert.ok(texts.includes('验收脚本 verify.sh 未通过'), '前置条件：验收失败已注入');
  assert.ok(!texts.includes(SECRET), '密钥不得进入发往模型的请求');
  assert.ok(!JSON.stringify(h.ledger).includes(SECRET), '密钥不得进入台账');
});

test('R3/2. 回合边界清易变尾：转正过的观测不得在下一回合被重复注入', async () => {
  // 回合在"刚准备好下一请求尾块"的那一步收场（maxSteps=1）：finally 把 durable 块转正进
  // 历史，但它们仍留在易变尾里。不清的话下一回合首个请求会拿到两份（历史一份 + 尾一份）。
  const h = makeDriver([
    block('读一个文件。\n<tf-read path="a.txt" id="r1"/>\n'),
  ], { toolText: 'READ-CONTENT-MARKER', config: { maxSteps: 1 } });

  h.driver.pushUserTask('第一回合：读文件。');
  await h.driver.runTurn();
  const afterFirst = h.requests.length;

  h.driver.pushUserTask('第二回合：换个话题。');
  await h.driver.runTurn();

  // 只看下一回合的**首个**请求：多条请求会各自带上完整历史，求和会把正常累积算成重复。
  const second = allText(h.requests.slice(afterFirst, afterFirst + 1));
  const occurrences = second.split('READ-CONTENT-MARKER').length - 1;
  assert.ok(occurrences >= 1, '转正的观测必须仍在历史里（不能丢上下文）');
  assert.equal(occurrences, 1, `同一观测不得重复注入（实际 ${occurrences} 份）`);
});

test('R3/3. 历史收缩后投递账本失效：tf-peek 不得再回 [unchanged]', () => {
  const obs = new ObservationLedger();
  const r = obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join('\n'), callId: 'c1' });
  const handle = r.handle!;
  obs.recordDelivered(handle, 1, 10, 1);
  const before = obs.peekWithLedger(handle, 1, 10, 2);
  assert.equal(before?.kind, 'unchanged', '前置条件：未收缩时命中 [unchanged]');

  const dropped = obs.invalidateDelivered('compaction');
  assert.equal(dropped, 1, '失效要报出清掉的区间数（不静默）');

  const after = obs.peekWithLedger(handle, 1, 10, 3);
  assert.equal(after?.kind, 'content', '收缩后必须重新给正文');
  assert.ok((after as { text: string }).text.includes('L10'));
});

test('R3/4. dedup 观测不计 injected（装配器从不注入该块，计数必须与 wire 一致）', () => {
  const obs = new ObservationLedger();
  obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'same', callId: 'c1' });
  const before = obs.counters().injected;
  obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'same', callId: 'c2' });
  assert.equal(obs.counters().injected, before, 'dedup 不产生注入块，不得计 injected');
});

test('R3/5. 失效后 dedup 记忆同步清空：重读同一文件不得被判为 dedup（零反馈）', () => {
  const obs = new ObservationLedger();
  const first = obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'same-content', callId: 'c1' });
  assert.equal(first.info_gain, 'full');
  const dup = obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'same-content', callId: 'c2' });
  assert.equal(dup.info_gain, 'dedup', '前置条件：未失效时判 dedup');

  obs.invalidateDelivered('compaction');
  const again = obs.observe({ tool: 'tf-read', ok: true, key: 'k', content: 'same-content', callId: 'c3' });
  assert.equal(again.info_gain, 'full', '失效后必须重新完整投递（上下文里已经没有它了）');
  assert.equal(again.payload.kind, 'skeleton');
});
