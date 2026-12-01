// test/v071-tool-result-cap.test.ts —— P1-1：任意工具结果注入上限（对齐 flash 0.3.4 tool-result-pruner）
//
// 口径：非 tf-read 的工具结果（tf-bash / tf-grep / tf-glob / tf-call …）默认 8192 字符注入，
// 头 50% + 尾 12.5%，中段省略并写明省略量；原文仍在观测句柄里（tf-peek 可取回）。
// 与 maxReadChars（读取侧）、nativeResultLimit（原生通道）互不替代。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { capFeedbackText } from '../src/kernel/obs.ts';
import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, LedgerSink, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

test('P1-1/1. 上限内原样返回；0 = 不截断（回退点）', () => {
  const short = 'x'.repeat(100);
  assert.deepEqual(capFeedbackText(short, 8192), { text: short, truncated: false, omitted: 0 });
  const long = 'y'.repeat(50_000);
  assert.equal(capFeedbackText(long, 0).truncated, false);
  assert.equal(capFeedbackText(long, 0).text.length, 50_000);
});

test('P1-1/2. 超限保留头尾、写明省略量，且结果总长 ≤ 上限 + 提示尾巴', () => {
  const text = `${'H'.repeat(6000)}${'M'.repeat(20_000)}${'T'.repeat(6000)}`;
  const capped = capFeedbackText(text, 8192);
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.startsWith('H'), '保留头部');
  assert.ok(capped.text.endsWith('T'), '保留尾部');
  assert.ok(!capped.text.includes('M'.repeat(100)), '中段确实被省略');
  assert.match(capped.text, /中段省略 \d+ 字符/);
  assert.match(capped.text, /tf-peek 取回/);
  assert.ok(capped.omitted > 0);
  assert.ok(capped.text.length < text.length);
});

test('P1-1/3. 驱动层：幂等重发的大输出回灌被截断，台账记 tool-result-capped（site=replay）', async () => {
  const big = `RESULT_HEAD\n${'z'.repeat(30_000)}\nRESULT_TAIL`;
  const requests: StreamRequestOptions[] = [];
  const block = (text: string) => [
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const steps = [
    block('跑一条大输出命令。\n<tf-bash cmd="echo big" id="b1"/>\n'),
    // 同 id 同内容 = 幂等：不重复执行，回灌原结果（effectElision=false → 不走 [applied pN] 折叠）
    block('再取一次同一条命令。\n<tf-bash cmd="echo big" id="b1"/>\n'),
    block('<tf-final id="f1" summary="完成：大输出命令幂等重发，回灌按上限截断，其余走句柄取回。"/>\n'),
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
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: big }], isError: false } })),
    }),
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'm', streamIdleTimeoutMs: 30_000, maxSteps: 8, requireFinal: true,
    effectElision: false,
  });
  const ledger: Array<{ type: string; data: unknown }> = [];
  driver.attachLedger({ record: (type, data) => ledger.push({ type, data }) } as LedgerSink);
  driver.pushUserTask('大输出回灌上限演练。');
  const reason = await driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));

  const replay = requests
    .flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join('')))
    .find((t) => t.includes('[tf-stream:replay'));
  assert.ok(replay !== undefined, '前置条件：回灌块已注入（幂等重发）');
  assert.match(replay!, /中段省略 \d+ 字符/, '回灌块必须带截断提示');
  assert.ok(!replay!.includes('z'.repeat(20_000)), '原文中段不得整段重灌');
  assert.ok(replay!.length < 20_000, `回灌块应显著小于原文（实际 ${replay!.length}）`);
  assert.ok(
    ledger.some((e) => JSON.stringify(e).includes('tool-result-capped') && JSON.stringify(e).includes('replay')),
    '台账必须记 tool-result-capped（site=replay），不静默丢上下文',
  );
});
