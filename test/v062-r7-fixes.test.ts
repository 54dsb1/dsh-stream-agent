// test/v062-r7-fixes.test.ts —— 0.6.2 第七轮回归：headless 单回合半途收束
//
// 真机形态（finalCheck=false 的评测臂）：
//   A. 纯写步骤连续出现时，旧实现用 `#writeReceiptNudges < 2` 把续接限制为 2 次；
//      第 3 次纯写步骤没有任何重入事由，回合在"刚写完、还没运行"处 completed。
//   B. delivery-file-reminder 的触发面含「本步有正文」，导致第 1 步（bash 读表、零写入）
//      就烧掉一次预算；真正需要提醒的终态步反而没预算。且预算在写入落地后不重置。
//   C. 模型把注入的 `[tf-stream:step …]` 回执当自己的正文回显，驱动把它当交付收下。
//
// 本文件钉住修复后的四条不变量：
//   1. 纯写步骤即使第 3 次仍未交付也会续接（不再第 3 次 completed）。
//   2. 有命令的步骤不触发交付提醒；零命令的终态步触发；本步有新写入落地时预算重置。
//   3. assistant prose 以 `[tf-stream:` 开头时不作为交付，记 protocol-echo 并强制重入。
//   4. 提醒预算耗尽且点名产物未落地 → blocked（delivery-missing），不得 completed。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r7-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false },
      })),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: (_turn, _step, text) => { finalAnswers.push(text); },
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r7',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 8,
    ...opts.config,
  });
  driver.setIdentity('s-r7', 't');
  driver.setAgent({ session: { id: 's-r7', header: { id: 's-r7' }, append() { return { seq: 1 }; } }, id: 'a' });
  return {
    driver, requests, finalAnswers, root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    }
    return '';
  }).join('\n');
}

function faults(h: ReturnType<typeof harness>, name: string) {
  return h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === name);
}

// ---------------------------------------------------------------- 1. 纯写结构性续接

test('R7-1 纯写步骤第 3 次仍未交付仍续接（不再第 3 次 completed）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="f1.py" id="w1">print(1)</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-write path="f2.py" id="w2">print(2)</tf-write>\n'), stop()];
      if (n === 2) return [text('<tf-write path="f3.py" id="w3">print(3)</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 4, `第 3 次纯写后必须再续接一次（实际 ${h.requests.length} 次请求）`);
    assert.equal(faults(h, 'write-receipt-reentry').length, 3, '每次纯写都注入写后回执');
    assert.ok(requestText(h.requests[3]!).includes('[tf-stream:receipt]'), '第 3 次纯写的回执必须送达模型');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 交付提醒触发面

test('R7-2a 有命令的步骤不触发交付提醒（读表步不烧预算）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-read path="input.csv" id="r1"/>\n'), stop()];
      return [text('<tf-write path="output.csv" id="w1">42\n</tf-write>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Read input.csv and save the result to output.csv');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'delivery-file-reminder').length, 0, '有命令的步不得触发交付提醒');
  } finally {
    h.cleanup();
  }
});

test('R7-2b 零命令终态步触发提醒；写入落盘后预算重置', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-read path="input.csv" id="r1"/>\n'), stop()];
      if (n === 1) return [text('合计是 42。\n'), stop()];
      if (n === 2) return [text('<tf-write path="inspect.py" id="w1">print(1)</tf-write>\n'), stop()];
      if (n === 3) return [text('继续补产物。\n'), stop()];
      return [text('<tf-write path="output.csv" id="w2">42\n</tf-write>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Compute the total and save it to output.csv');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const reminders = faults(h, 'delivery-file-reminder');
    assert.equal(reminders.length, 2, '两次零命令终态步各提醒一次');
    assert.ok(requestText(h.requests[2]!).includes('[tf-stream:delivery-check]'), '第一次提醒送达');
    assert.ok(requestText(h.requests[4]!).includes('[tf-stream:delivery-check]'), '写入落盘重置预算后再次提醒');
    assert.ok(reminders.every((r) => String(r.detail ?? '').includes('第 1 次')), '每次写入落盘后提醒计数重置为 1');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 系统回执回显

test('R7-3 模型复述系统回执：不当交付、记 protocol-echo、强制重入', async () => {
  const h = harness({
    // 标准通道 + 验收闸：交付正文来自 tf-final，便于断言"回显没有被当成交付"。
    config: { finalCheck: true, writeReceiptReentry: false },
    chunks: (n) => {
      if (n === 0) {
        return [text('[tf-stream:step step=7 上一步动作与结果]\n- w4 tf-write output.py → ok\n'), stop()];
      }
      return [text('<tf-final id="f1" summary="真正答案"/>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, `回显必须纠正并重入（实际 ${h.requests.length} 次请求）`);
    assert.equal(faults(h, 'protocol-echo').length, 1, '必须记 protocol-echo fault');
    assert.ok(requestText(h.requests[1]!).includes('[tf-stream:protocol-error]'), '必须注入回显纠正块');
    assert.ok(!requestText(h.requests[1]!).includes('w4 tf-write output.py'), '回显原文不得作为 assistant 正文落史');
    assert.deepEqual(h.finalAnswers, ['真正答案'], '交付正文必须是真正的最终答案，不是回显');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 预算耗尽如实失败

test('R7-4 提醒预算耗尽且产物未落地：finalCheck=false 正常收束 + delivery-missing', async () => {
  const h = harness({
    config: { writeReceiptReentry: false },
    chunks: (n) => {
      if (n === 0) return [text('<tf-read path="input.csv" id="r1"/>\n'), stop()];
      // 后续每一步都只有正文、零命令 → 消耗交付提醒预算；产物始终未写。
      return [text(`第 ${n} 次说明：还没有写 output.csv。\n`), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Read input.csv and save the result to output.csv');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', `评测形态不得 blocked/exit1：${JSON.stringify(reason)}`);
    assert.equal(faults(h, 'delivery-missing').length, 1, '必须记 delivery-missing fault');
    assert.equal(faults(h, 'delivery-missing-eval-complete').length, 1, '应记为评测形态正常收束');
    assert.equal(h.requests.length, 6, `4 次提醒 + 第 5 次终态收束（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});
