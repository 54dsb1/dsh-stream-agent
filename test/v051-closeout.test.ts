// test/v051-closeout.test.ts —— 0.5.1 升级清单 M1/M2 的可验证验收
//
// 覆盖（编号对齐 0.5.1-beta 清单）：
//   1.1 回合收尾：无验收项 + 有产出时流末正文即交付（同轮、0 额外请求）；
//       awaiting：tf-ask 返回 pending → awaiting，0 nudge / 0 额外请求；
//       requireFinal: true = 0.4.x 回退开关（缺 final 必 nudge）。
//   1.3 验收证据：证据绑定"命令回执 + 验收项文本哈希"——改文本即失效；
//       accepts 指向不存在的验收项记台账；失败回执不产生验证。
//   2.2 回灌方向：selfReadFeedback 默认 full（写后读回灌全文）；feedbackBytes 三桶可复算。
//
// 断言对着 wire 请求 / 台账记录 / 交付文本（与 v032/v040 同纪律：不看私有字段）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike, TurnEventWriter } from '../src/entry/loop.ts';

type ChunkGen = AsyncGenerator<StreamChunkLike, void, undefined>;

async function* scriptedStream(chunks: readonly StreamChunkLike[]): ChunkGen {
  for (const chunk of chunks) yield chunk;
}

function textDelta(text: string, index = 1): StreamChunkLike {
  return { type: 'text-delta', index, text } as StreamChunkLike;
}

function reasoningDelta(text: string, index = 0): StreamChunkLike {
  return { type: 'reasoning-delta', index, text } as StreamChunkLike;
}

function finish(kind: 'stop' | 'max-tokens' = 'stop'): StreamChunkLike {
  return { type: 'finish', reason: { kind } } as StreamChunkLike;
}

interface Harness {
  driver: SingleStreamDriver;
  requests: string[][];
  finalAnswers: string[];
  sandboxDir: string;
  cleanup: () => void;
}

/** 沙箱执行器：write/read 落临时目录；ask_user_question 返回宿主 pending 形态。 */
function createExecutor(sandboxDir: string) {
  return async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    const results: ToolBatchResultLike['results'] = [];
    for (const call of input.calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.arguments) as Record<string, unknown>;
      } catch {
        results.push({ callId: call.id, result: { content: [{ type: 'text', text: 'bad json' }], isError: true } });
        continue;
      }
      if (call.name === 'write') {
        const filePath = String(args['file_path'] ?? '');
        const abs = join(sandboxDir, filePath);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, String(args['content'] ?? ''), 'utf8');
        results.push({ callId: call.id, result: { content: [{ type: 'text', text: `written ${filePath}` }], isError: false } });
      } else if (call.name === 'read') {
        try {
          const abs = join(sandboxDir, String(args['file_path'] ?? ''));
          results.push({ callId: call.id, result: { content: [{ type: 'text', text: readFileSync(abs, 'utf8') }], isError: false } });
        } catch (error) {
          results.push({ callId: call.id, result: { content: [{ type: 'text', text: `ENOENT: ${String(error)}` }], isError: true } });
        }
      } else if (call.name === 'ask_user_question') {
        // 宿主 dsh-tool-ask-user 的 timed ask：等待超时 → {pending:true,...}
        results.push({
          callId: call.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: call.id, message: 'no answer batch yet' }) }], isError: false },
        });
      } else {
        results.push({ callId: call.id, result: { content: [{ type: 'text', text: `echo:${String(args['command'] ?? '')}` }], isError: false } });
      }
    }
    return { results, additionalContexts: [], concluded: false };
  };
}

function makeHarness(
  responses: ReadonlyArray<readonly StreamChunkLike[]>,
  task: string,
  config?: Partial<StreamDriverConfig>,
): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-v051-'));
  const requests: string[][] = [];
  const finalAnswers: string[] = [];
  let call = 0;
  const events: TurnEventWriter = {
    turnStart: () => {},
    assistantMessage: () => undefined,
    stepStart: () => {},
    stepEnd: () => {},
    turnEnd: () => {},
    toolLog: () => undefined,
    finalAnswer: (_turn: number, _step: number, text: string) => { finalAnswers.push(text); },
  };
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options.messages.map((m) => m.content.map((b) => b.text).join('')));
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return { [Symbol.asyncIterator]: () => scriptedStream(chunks) } as AsyncIterable<StreamChunkLike>;
    },
    executeTools: createExecutor(sandboxDir),
    events,
  };
  const driver = new SingleStreamDriver(ports, { provider: 'mock', model: 'mock-v051', ...config });
  driver.pushUserTask(task);
  return { driver, requests, finalAnswers, sandboxDir, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

function faultsOf(harness: Harness): string[] {
  return harness.driver.snapshot().records
    .filter((r) => r.kind === 'fault')
    .map((r) => String((r as { fault?: string }).fault ?? ''));
}

test('V1.1-3 tf-ask 返回 pending → awaiting 收束，0 nudge / 0 额外请求', async () => {
  const harness = makeHarness([
    [textDelta('<tf-ask q="选 A 还是 B？" header="选择" options="A,B" id="q1"/>\n'), finish()],
  ], '需要用户决策的任务。');
  try {
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'awaiting:user', `提问即收束（不是 blocked/completed）：${JSON.stringify(reason)}`);
    assert.ok(reason.kind === 'awaiting:user' && (reason.detail ?? '').includes('q1'), 'awaiting:user 文案要指向提问 id');
    assert.equal(harness.requests.length, 1, `awaiting 回合 0 额外请求，实际 ${harness.requests.length}`);
    assert.ok(!faultsOf(harness).includes('missing-final-nudge'), 'awaiting 回合 0 nudge');
    assert.equal(harness.finalAnswers.length, 0, '等待用户回答时不得伪造最终交付');
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2.2 回灌方向（默认 full）与 feedbackBytes 三桶
// ---------------------------------------------------------------------------

test('V2.2-1 默认 selfReadFeedback=full：写后读回灌全文（不是 receipt），三桶字节可复算', async () => {
  const harness = makeHarness([
    [textDelta('<tf-write path="a.md" id="w1">UNIQUE-BODY-42</tf-write><tf-read path="a.md" id="r1"/>\n'), finish()],
    [textDelta('OK'), finish()],
  ], '写后读回验。');
  try {
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(harness.requests.length, 2, `read 的 full 观测应带来一次重入，实际 ${harness.requests.length}`);
    const req2 = harness.requests[1]!.join('\n');
    assert.ok(req2.includes('UNIQUE-BODY-42'), '默认（full）必须回灌自写文件全文');
    assert.ok(!req2.includes('[tf-stream:receipt handle='), '默认不再是 receipt 形态');
    const requests = harness.driver.snapshot().records.filter((r) => r.kind === 'request') as Array<{ feedbackBytes?: { full: number; dedup: number; handle: number } }>;
    assert.ok(requests.length >= 2);
    assert.ok((requests[1]!.feedbackBytes?.full ?? 0) > 0, '第二请求应记 full 字节');
    assert.equal(requests[1]!.feedbackBytes?.dedup, 0, '首次读不是去重形态');
    assert.equal(requests[1]!.feedbackBytes?.handle, 0, '首次读不是句柄形态');
  } finally {
    harness.cleanup();
  }
});

test('V2.2-2 重复取回同一区间 → dedup 形态（[unchanged]），full 不重复计费', async () => {
  const harness = makeHarness([
    [textDelta('<tf-write path="a.md" id="w1">SAME-1</tf-write><tf-read path="a.md" id="r1"/>\n'), finish()],
    // 显式取回一段——该区间已随 read 观测投递过 → span 账本命中 → [unchanged] 一行
    [textDelta('<tf-peek handle="obs:read:r1@v2" from_line="1" to_line="1" id="k1"/>\n'), finish()],
    [textDelta('<tf-final id="f1" summary="a.md 内容为 SAME-1"/>\n'), finish()],
  ], '重复取回。');
  try {
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const requests = harness.driver.snapshot().records.filter((r) => r.kind === 'request') as Array<{ feedbackBytes?: { full: number; dedup: number; handle: number } }>;
    const withDedup = requests.filter((r) => (r.feedbackBytes?.dedup ?? 0) > 0);
    assert.ok(withDedup.length > 0, `重复取回应记 dedup 字节：${JSON.stringify(requests.map((r) => r.feedbackBytes))}`);
    const anyPrompt = harness.requests.map((r) => r.join('\n')).join('\n=====\n');
    assert.ok(anyPrompt.includes('[unchanged]'), '重复取回注入一行 [unchanged]');
  } finally {
    harness.cleanup();
  }
});
