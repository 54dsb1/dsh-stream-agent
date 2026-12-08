// test/v062-r10-command-continue.test.ts —— 0.6.2 第十轮：命令步不得自动收束
//
// 真机形态（round3）：
//   long-chain-12-1 / 14-2 / 16-3：任务有多步，模型写完/跑完一步后 turn_end=completed；
//   office-ssb-374-31 / 414-20：命令步被当成回合终点，预算耗在中间步后 blocked。
// 根因：`!expectsFinal` 的 completed 分支只看"本步无重入事由"，不看"本步是否执行过命令"。
// 原生 loop 每次工具调用后都会继续。
//
// 本文件钉住修复后的四条不变量：
//   1. 有命令、产物已满足、无 final/prose → 静默续接（不 completed）；
//   2. 同一步零命令且 prose 非空 → 正常 completed；
//   3. finalSeen → completed（不受命令步续接影响）；
//   4. 连续命令步超过每回合上限 → blocked。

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
  const root = mkdtempSync(join(tmpdir(), 'tf-r10-'));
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
      finalAnswer: (_turn, _step, answer) => { finalAnswers.push(answer); },
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r10',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 8,
    ...opts.config,
  });
  driver.setIdentity('s-r10', 't');
  driver.setAgent({ session: { id: 's-r10', header: { id: 's-r10' }, append() { return { seq: 1 }; } }, id: 'a' });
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

// ---------------------------------------------------------------- 1. 命令步静默续接

test('R10-1 有命令 + 产物已满足 + 无 final/prose → 静默续接，不 completed', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, `命令步必须续接一次（实际 ${h.requests.length} 次请求）`);
    const follow = requestText(h.requests[1]!);
    assert.ok(!follow.includes('[tf-stream:receipt]'), '命令步续接必须是静默的（不注回执）');
    assert.ok(!follow.includes('[tf-stream:delivery-check]'), '产物已满足，不应注交付提醒');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 零命令 prose 正常收束

test('R10-2 同一步零命令且 prose 非空 → 正常 completed', async () => {
  const h = harness({
    chunks: () => [text('最终答案是 42。\n'), stop()],
  });
  try {
    h.driver.pushUserTask('Return the final answer.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 1, `零命令收尾步应一次收束（实际 ${h.requests.length} 次请求）`);
    assert.deepEqual(h.finalAnswers, ['最终答案是 42。'], 'prose 必须作为最终答案交付');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. finalSeen 优先

test('R10-3 finalSeen → completed（不因命令步续接规则续跑）', async () => {
  const h = harness({
    chunks: () => [text('<tf-final id="f1" summary="真正答案"/>\n'), stop()],
  });
  try {
    h.driver.pushUserTask('Return the final answer.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 1, `finalSeen 应一次收束（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 命令步续接上限

test('R10-4 连续命令步超过每回合上限 → blocked（不得 completed）', async () => {
  const h = harness({
    config: { maxSteps: 0, maxReentries: 80 },
    chunks: (n) => {
      if (n < 41) return [text(`<tf-write path="f${n}.txt" id="w${n}">step ${n}</tf-write>\n`), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Run the requested steps.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'blocked', `命令步超过上限必须 blocked：${JSON.stringify(reason)}`);
    assert.equal(h.requests.length, 41, `上限 40 次续接 + 第 41 次收束（实际 ${h.requests.length} 次请求）`);
    assert.ok(String(reason.detail ?? '').includes('命令步静默续接达到上限'), '收束事由必须说明命令步上限');
  } finally {
    h.cleanup();
  }
});
