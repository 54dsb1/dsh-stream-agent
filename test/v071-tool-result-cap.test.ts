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

/** 起一个最小驱动：steps 脚本化，工具结果由 toolResult 决定。 */
async function runScripted(steps: string[], toolResult: string, config: Record<string, unknown> = {}) {
  const requests: StreamRequestOptions[] = [];
  const block = (text: string) => [
    { type: 'block-start', index: 0 },
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = block(steps[Math.min(call, steps.length - 1)]!);
      call += 1;
      return normalizeStreamShim((async function* () {
        for (const c of chunks) yield c as never;
      })()) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: toolResult }], isError: false } })),
    }),
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'm', streamIdleTimeoutMs: 30_000, maxSteps: 8, requireFinal: true,
    ...config,
  } as never);
  driver.pushUserTask('脚本化演练。');
  const reason = await driver.runTurn();
  const texts = requests.flatMap((r) => r.messages.map((m) => m.content.map((b) => b.text ?? '').join('')));
  return { driver, reason, texts };
}

test('P1-1/4. 非 read 的工具结果（骨架）确实被 8192 上限截断（旧实现是死分支）', async () => {
  // 400 行全命中 error → 骨架的 keyLines 把每行全文带上，渲染结果远大于原文上限
  const noisy = Array.from({ length: 400 }, (_, i) => `line ${i}: ERROR something failed badly here`).join('\n');
  const { texts } = await runScripted([
    '跑一条超大输出。\n<tf-bash cmd="noisy" id="b1"/>\n',
    '<tf-final id="f1" summary="完成：超大输出按上限截断，其余走句柄取回，答案原文 42。"/>\n',
  ], noisy);

  const obs = texts.find((t) => t.startsWith('[tf-stream:observation') && t.includes('line 0:'));
  assert.ok(obs !== undefined, '前置条件：观测块已注入');
  assert.match(obs!, /…（省略 \d+ 行）…/, '骨架必须被截断并写明省略行数');
  assert.ok(obs!.length < 12_000, `注入块必须受限（实际 ${obs!.length} 字符 / 原文 ${noisy.length}）`);
});

test('P1-1/5. tf-read 的幂等回灌不受 8192 影响（读取面有自己的双旋钮）', async () => {
  const file = `${'HEAD\n'}${'q'.repeat(24_000)}\nTAIL-END`;
  const { texts } = await runScripted([
    '读文件。\n<tf-read path="big.txt" id="r1"/>\n',
    '再读一遍同一条。\n<tf-read path="big.txt" id="r1"/>\n',
    '<tf-final id="f1" summary="完成：大文件重读回灌完整，答案原文 42，未验证项无。"/>\n',
  ], file);

  const replay = texts.find((t) => t.includes('[tf-stream:replay') && t.includes('tf-read'));
  assert.ok(replay !== undefined, '前置条件：tf-read 回灌块已注入');
  assert.ok(!/中段省略/.test(replay!), 'tf-read 回灌不该被工具结果上限截断（口径 = 非 tf-read）');
  // v0.6.3（R45）：内容级重复观测去重生效后，回灌有两种合法形态——原文（整段）或一行指针
  //（"同一段正文已在 req#N 投递过"）。两者都不是 8192 片段；指针形态下模型按 handle 走 tf-peek。
  const isPointer = replay!.includes('同一段正文已在 req#');
  const isFullText = replay!.includes('TAIL-END') && replay!.includes('q'.repeat(1_000));
  assert.ok(isPointer || isFullText, '回灌必须是原文或去重指针，不能是 8192 片段');
});
