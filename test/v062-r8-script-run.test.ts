// test/v062-r8-script-run.test.ts —— 0.6.2 第八轮：产物已落地，但脚本/测试没跑
//
// 真机形态（finalCheck=false 的评测臂）：
//   code-poly-python-dot-dsl：edit dot_dsl.py → write _selfcheck.py → turn_end completed。
//   _selfcheck.py 从未执行，题面自带的 dot_dsl_test.py 也没跑。旧 writeOnlyThisStep 被
//   `!deliverableSatisfied()` 挡住（产物已落地），"你刚写的文件尚未被执行"的回执不发。
//
// 本文件钉住修复后的不变量：
//   1. 产物已存在 + 本步写 check.py + 从未执行 → 注入回执并续跑。
//   2. 同样场景但本回合跑过 `python check.py` → 不回执。
//   3. 写非脚本产物（.md）且产物已落地 → 不回执。
//   4. 同一脚本第二次步骤不重复提醒；每回合上限 2。
//   5. 产物未落地的原有纯写续接不回退（仍由 write-receipt-reentry 接手）。
//   6. 读过测试文件且此后没跑测试命令 → 回执点名该文件（dot-dsl / bottle-song 形态）。
//   7. 读过测试文件且跑过 pytest → 不回执。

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
  const root = mkdtempSync(join(tmpdir(), 'tf-r8-'));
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
    model: 'mock-r8',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 8,
    ...opts.config,
  });
  driver.setIdentity('s-r8', 't');
  driver.setAgent({ session: { id: 's-r8', header: { id: 's-r8' }, append() { return { seq: 1 }; } }, id: 'a' });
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

// ---------------------------------------------------------------- 1. 脚本写了没跑

test('R8-1 产物已落地 + 本步写 check.py 从未执行 → 注入回执并续跑', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          text('<tf-write path="check.py" id="w2">print(1)</tf-write>\n'),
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
    assert.equal(h.requests.length, 2, `脚本没跑必须续接一次（实际 ${h.requests.length} 次请求）`);
    const nudges = faults(h, 'script-run-nudge');
    assert.equal(nudges.length, 1, '必须记一条 script-run-nudge');
    assert.ok(String(nudges[0]!.detail ?? '').includes('check.py'), '回执必须点名刚写的脚本');
    assert.ok(requestText(h.requests[1]!).includes('[tf-stream:receipt]'), '回执必须送达模型');
    assert.ok(requestText(h.requests[1]!).includes('check.py'), '回执必须点名 check.py');
  } finally {
    h.cleanup();
  }
});

test('R8-2 同样场景但本回合跑过 python check.py → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          text('<tf-write path="check.py" id="w2">print(1)</tf-write>\n'),
          text('<tf-bash cmd="python check.py" id="b1"/>\n'),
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
    assert.equal(faults(h, 'script-run-nudge').length, 0, '已运行的脚本不得触发回执');
    const follow = h.requests[1] === undefined ? '' : requestText(h.requests[1]);
    assert.ok(!follow.includes('本步写了脚本'), '不得注入脚本未执行回执（bash 观测本身的续接不算）');
  } finally {
    h.cleanup();
  }
});

test('R8-3 写非脚本产物（.md）且产物已落地 → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="result.md" id="w1">answer</tf-write>\n'),
          text('<tf-write path="notes.md" id="w2">notes</tf-write>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Write the report and save it to result.md');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, '非脚本产物不得触发执行回执；写入命令步本身静默续接一次');
    assert.equal(faults(h, 'script-run-nudge').length, 0, '.md 不得被当成脚本');
  } finally {
    h.cleanup();
  }
});

test('R8-4 同一脚本第二次步骤不重复提醒；每回合上限 2', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          text('<tf-write path="a.py" id="w2">print(1)</tf-write>\n'),
          stop(),
        ];
      }
      if (n === 1) {
        return [
          text('<tf-write path="a.py" id="w3">print(2)</tf-write>\n'),
          text('<tf-write path="b.py" id="w4">print(3)</tf-write>\n'),
          stop(),
        ];
      }
      if (n === 2) {
        return [
          text('<tf-write path="c.py" id="w5">print(4)</tf-write>\n'),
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
    const nudges = faults(h, 'script-run-nudge');
    assert.equal(nudges.length, 2, `每回合最多 2 次脚本回执（实际 ${nudges.length} 次）`);
    assert.deepEqual(nudges.map((r) => String(r.detail ?? '')), ['a.py', 'b.py'], '同一脚本第二次不重复提醒');
    assert.equal(h.requests.length, 4, `2 次回执 + 最后一次写入命令步静默续接后完成（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 原有纯写续接不回退

test('R8-5 产物未落地时原有纯写续接不回退', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="s1.py" id="w1">print(1)</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-write path="s2.py" id="w2">print(2)</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Run the requested steps');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 3, `纯写步骤仍应续接（实际 ${h.requests.length} 次请求）`);
    assert.equal(faults(h, 'write-receipt-reentry').length, 2, '原有纯写回执不得被新分支取代');
    assert.equal(faults(h, 'script-run-nudge').length, 0, '产物未落地时由原回执接手，不叠加脚本回执');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 测试文件读过没跑

test('R8-6 读过测试文件且此后没跑测试 → 回执点名该测试文件', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-read path="dot_dsl_test.py" id="r1"/>\n'),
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
    assert.equal(h.requests.length, 2, `读过测试没运行必须续接一次（实际 ${h.requests.length} 次请求）`);
    const nudges = faults(h, 'test-run-nudge');
    assert.equal(nudges.length, 1, '必须记一条 test-run-nudge');
    assert.ok(String(nudges[0]!.detail ?? '').includes('dot_dsl_test.py'), '回执必须点名测试文件');
    assert.ok(requestText(h.requests[1]!).includes('dot_dsl_test.py'), '回执文本必须点名测试文件');
  } finally {
    h.cleanup();
  }
});

test('R8-7 读过测试文件但跑过 pytest → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-read path="dot_dsl_test.py" id="r1"/>\n'),
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          text('<tf-bash cmd="python -m pytest dot_dsl_test.py -q" id="b1"/>\n'),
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
    assert.equal(faults(h, 'test-run-nudge').length, 0, '已运行的测试不得触发回执');
    const follow = h.requests[1] === undefined ? '' : requestText(h.requests[1]);
    assert.ok(!follow.includes('你读过测试文件'), '不得注入测试文件未运行回执（bash 观测本身的续接不算）');
  } finally {
    h.cleanup();
  }
});

test('R8-8 tf-glob 通配 pattern 不是具体文件 → 不触发 test-run-nudge（0.6.2 第十三轮修正）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-glob pattern="**/*_test.py" id="g1"/>\n'),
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
    assert.equal(faults(h, 'test-run-nudge').length, 0, '通配 pattern 不是文件，不得触发测试未运行回执');
    for (const req of h.requests.slice(1)) {
      assert.ok(!requestText(req).includes('你读过测试文件'), '不得把 glob pattern 当作读过的测试文件点名');
    }
  } finally {
    h.cleanup();
  }
});

test('R8-9 交付物本身是脚本不触发回执；同一步的辅助脚本仍未跑 → 仍触发', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="dot_dsl.py" id="w1">class Dsl: pass</tf-write>\n'),
          text('<tf-write path="check.py" id="w2">print(1)</tf-write>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the solution to dot_dsl.py');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'write-receipt-reentry').length, 0, '产物已落地，不回归纯写回执');
    const nudges = faults(h, 'script-run-nudge');
    assert.equal(nudges.length, 1, '辅助脚本没跑仍应提醒一次');
    assert.equal(String(nudges[0]!.detail ?? ''), 'check.py', '提醒必须落在辅助脚本，而不是交付物 dot_dsl.py');
    assert.ok(requestText(h.requests[1]!).includes('本步写了脚本 check.py'), '回执必须点名辅助脚本');
    assert.ok(!requestText(h.requests[1]!).includes('本步写了脚本 dot_dsl.py'), '交付物本身不得被当成待运行脚本');
  } finally {
    h.cleanup();
  }
});
