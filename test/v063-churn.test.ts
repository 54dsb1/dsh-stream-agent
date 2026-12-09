// test/v063-churn.test.ts —— v0.6.3（R46 成本轮）整文件重写 churn 提示
//
// 背景（smoke13 code-lcb 真机）：24 个请求 / 81.6k 输出 / ¥0.70（896% lean）。模型把自建
// verify.py 整文件重写 15 版、8 次运行 7 次失败（4 次是同一类自建断言），每版重发整份正文、
// 每轮重新思考。插件侧能做的不是中止（生产性调试不该被打断），而是把 churn 变成可见事实，
// 并给出更省的写法：只改几行用 tf-edit（只发 OLD/NEW 两段）。
//
// 判据：同一路径本任务成功整写 ≥4 次，且点名它的 bash/code 运行失败 ≥2 次 → 每路径一次。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } } as Chunk);
const say = (t: string): readonly Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: `${t}\n` } as Chunk, stop()];

interface Harness {
  driver: SingleStreamDriver;
  wire: string[];
  cleanup: () => void;
}

function makeHarness(streams: Array<Array<unknown>>): Harness {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-churn-'));
  const wire: string[] = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wire.length, streams.length - 1);
      wire.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n===\n'));
      return normalizeStreamShim((async function* () { for (const c of streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const failed = c.name === 'bash' || c.name === 'pwsh' || c.name === 'sh';
        return {
          callId: c.id,
          result: failed
            ? { content: [{ type: 'text', text: '[stderr]\nTraceback (most recent call last):\nAssertionError: (x, 48, 43)\n[exit code: 1]' }], isError: true }
            : { content: [{ type: 'text', text: `Created file ${String((JSON.parse(c.arguments || '{}') as Record<string, unknown>)['path'] ?? '')}` }], isError: false },
        };
      }),
    }),
    onToolSettled: () => {},
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-churn', streamIdleTimeoutMs: 30_000,
    maxSteps: 20, requireFinal: true, projectDir: sandboxDir,
  } as StreamDriverConfig);
  driver.pushUserTask('重写 churn 演练。');
  return { driver, wire, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

const write = (id: string, body: string): readonly Chunk[] => say(`<tf-write path="verify.py" id="${id}">\nimport random\nTAG='${body}'\n</tf-write>`);
const runFail = (id: string): readonly Chunk[] => say(`<tf-bash id="${id}" cmd="python verify.py"/>`);

test('C1. 同路径整写 3 次 + 2 次失败 → 注入一次 churn 事实（含 tf-edit 提示）', async () => {
  const h = makeHarness([
    write('w1', 'v1'),
    write('w2', 'v2'),
    write('w3', 'v3'),
    runFail('b1'),
    runFail('b2'),
    say('<tf-final id="f1" summary="完成：churn 提示已给出，答案原文 42。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const all = h.wire.join('\n');
    assert.ok(all.includes('[tf-stream:churn path="verify.py" writes=3 fails=2]'), `应给出 churn 事实：${all.slice(-800)}`);
    assert.ok(all.includes('tf-edit'), '提示必须给出更省的写法（tf-edit 只发 OLD/NEW）');
    assert.equal(all.split('[tf-stream:churn').length - 1, 1, '每路径只提示一次');
  } finally { h.cleanup(); }
});

test('C2. 整写 2 次（未达阈值）→ 不打扰', async () => {
  const h = makeHarness([
    write('w1', 'v1'),
    write('w2', 'v2'),
    runFail('b1'),
    runFail('b2'),
    say('<tf-final id="f1" summary="完成：未达 churn 阈值，答案原文 42。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.wire.join('\n').includes('[tf-stream:churn'), '未达阈值不得注入');
  } finally { h.cleanup(); }
});

test('C3. 整写 4 次但无失败运行 → 不打扰（单纯分步落盘不是 churn）', async () => {
  const h = makeHarness([
    write('w1', 'v1'),
    write('w2', 'v2'),
    write('w3', 'v3'),
    write('w4', 'v4'),
    say('<tf-final id="f1" summary="完成：无失败运行，答案原文 42。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.wire.join('\n').includes('[tf-stream:churn'), '无失败运行不得注入');
  } finally { h.cleanup(); }
});
