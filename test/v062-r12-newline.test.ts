// test/v062-r12-newline.test.ts —— 0.6.2 第十二轮：任务要求文本文件以换行符结尾
//
// 真机形态（benchmark long-chain-18-4 round4）：
//   任务原文："规矩 3：所有文本文件以换行符结尾"。
//   模型写 notes/beta_1.txt，正文 render-492（无尾换行）→ 做字节自验、打印 lastbyte=50
//   （0x32 = '2'，不是 LF）→ 误读成"所有文件以 LF 结尾" → 回合 completed；
//   判分 newline_end=false，整题只挂在这一项。
//
// 本文件钉住修复后的不变量：
//   1. 任务要求尾换行 + 本任务写过的文本文件末字节不是 \n → 注入 trailing-newline-nudge
//      并续跑；模型补上 \n 之后允许收尾。
//   2. 文件本来就以 \n 结尾 → 不回执（不得无病呻吟）。
//   3. 任务原文没有该要求 → 即使文件无尾换行也不回执（保守识别，不误伤）。
//   4. 二进制文件（前 4KB 含 NUL）→ 忽略（文本结尾约束不适用）。
//   5. 每回合最多 2 次回执，预算用尽后放行 completed（fail-open，不新增 blocked）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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

const NEWLINE_PROMPT = '任务：写出结果文件。规矩 3：所有文本文件以换行符结尾。';

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r12-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  const dispatched: string[] = [];
  const ledger: { type: string; data: unknown }[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        dispatched.push(c.name);
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'write' || c.name === 'edit' || c.name === 'append') {
          const target = String(args['file_path'] ?? args['path'] ?? '');
          const body = String(args['content'] ?? args['text'] ?? '');
          if (target !== '') {
            mkdirSync(dirname(join(root, target)), { recursive: true });
            writeFileSync(join(root, target), body, 'utf8');
          }
          return {
            callId: c.id,
            result: { content: [{ type: 'text', text: `Wrote ${body.length} bytes to ${target}` }], isError: false },
          };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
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
    model: 'mock-r12',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-r12', 't');
  driver.setAgent({ session: { id: 's-r12', header: { id: 's-r12' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.attachLedger({ record: (type, data) => { ledger.push({ type, data }); } });
  return {
    driver, requests, finalAnswers, root, dispatched, ledger,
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

// ---------------------------------------------------------------- 1. 缺尾换行 → 回执 → 补齐后放行

test('R12-1 任务要求尾换行：写出无 \n 的文本文件 → 回执并续跑，补 \n 后收尾', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="notes/beta_1.txt" id="w1">render-492</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-write path="notes/beta_1.txt" id="w2">render-492\n</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask(NEWLINE_PROMPT);
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const nudges = faults(h, 'trailing-newline-nudge');
    assert.equal(nudges.length, 1, `必须记一条 trailing-newline-nudge（实际 ${nudges.length} 条）`);
    assert.ok(String(nudges[0]!.detail ?? '').includes('notes/beta_1.txt'), '回执必须点名缺尾换行的文件');
    assert.ok(h.requests.length >= 3, `回执必须让回合续跑（实际 ${h.requests.length} 次请求）`);
    const follow = requestText(h.requests[1]!);
    assert.ok(follow.includes('[tf-stream:receipt]'), '回执必须送达模型');
    assert.ok(follow.includes('换行符'), '回执必须说明文本文件要以换行符结尾');
    assert.ok(
      h.ledger.some((e) => e.type === 'plugin:tf-agent/fault'
        && typeof e.data === 'object' && e.data !== null
        && (e.data as { fault?: string }).fault === 'trailing-newline-nudge'),
      '台账必须留下 trailing-newline-nudge 记录',
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 已有尾换行

test('R12-2 文件已以 \\n 结尾 → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="notes/beta_1.txt" id="w1">render-492\n</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask(NEWLINE_PROMPT);
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'trailing-newline-nudge').length, 0, '已以换行符结尾不得回执');
    for (const req of h.requests) {
      assert.ok(!requestText(req).includes('末字节不是换行符'), '不得注入缺尾换行回执');
    }
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 任务没有该要求

test('R12-3 任务原文没有尾换行要求 → 无尾换行也不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="notes/beta_1.txt" id="w1">render-492</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('任务：写出结果文件。把所有结果写入文本文件。');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'trailing-newline-nudge').length, 0, '没有尾换行要求不得回执');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 二进制文件

test('R12-4 二进制文件（前 4KB 含 NUL）→ 忽略，不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="bin/blob.dat" id="w1">bin\u0000data</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask(NEWLINE_PROMPT);
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'trailing-newline-nudge').length, 0, '二进制文件的末字节无意义，不得回执');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 5. 每回合预算

test('R12-5 每回合最多 2 次回执；预算用尽后放行 completed', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="notes/beta_1.txt" id="w1">render-492</tf-write>\n'), stop()];
      // 模型两次零命令收尾都不改文件 → 两次回执后必须放行
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask(NEWLINE_PROMPT);
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', `预算用尽后必须放行 completed：${JSON.stringify(reason)}`);
    assert.equal(faults(h, 'trailing-newline-nudge').length, 2, '每回合最多 2 次缺尾换行回执');
    assert.equal(h.requests.length, 3, `2 次回执 + 收尾放行（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});
