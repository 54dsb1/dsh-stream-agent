// test/v062-r9-delivery-budget.test.ts —— 0.6.2 第九轮：辅助脚本过载与收束预算
//
// 真机形态 office-ssb-41-47（high，0/1，no output file）：
//   11 步里 8 次 write-receipt-reentry，模型依次写了 inspect1..6 / analyze1..3 共 9 个
//   探查脚本，始终没写 output.xlsx；第 8 次回执后 MAX_PROGRESS_CONTINUATIONS 用尽，
//   下一步纯写直接 turn_end=completed。
//
// 本文件钉住修复后的四条不变量：
//   1. 已写 ≥4 个辅助/探查脚本而点名产物未落地 → 即使本步有命令也发一次硬提醒；
//   2. 纯写步骤连续超过 8 次（第 9/10 次）仍续接（上限已提到 16）；
//   3. 续接预算耗尽 + 产物未落地 → blocked + delivery-missing，不得 completed；
//   4. 第 1 步（文件数 <4）不触发硬提醒。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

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
  const root = mkdtempSync(join(tmpdir(), 'tf-r9-'));
  const requests: StreamRequestOptions[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        // R54-C：写路径要真实落盘——过载提醒按"仍在磁盘的文件"计数。
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        const target = String(args['file_path'] ?? args['path'] ?? '');
        if (target !== '') {
          const abs = isAbsolute(target) ? target : join(root, target);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, String(args['content'] ?? ''), 'utf8');
        }
        return {
          callId: c.id,
          result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false },
        };
      }),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: () => undefined,
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r9',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-r9', 't');
  driver.setAgent({ session: { id: 's-r9', header: { id: 's-r9' }, append() { return { seq: 1 }; } }, id: 'a' });
  return {
    driver, requests, root,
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

// ---------------------------------------------------------------- 1. 辅助脚本过载硬提醒

test('R9-1 已写 4 个辅助脚本仍未交付 → 有命令的步也触发一次硬提醒', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="a.py" id="w0">print(0)</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-write path="b.py" id="w1">print(1)</tf-write>\n'), stop()];
      if (n === 2) return [text('<tf-write path="c.py" id="w2">print(2)</tf-write>\n'), stop()];
      if (n === 3) {
        return [
          text('<tf-write path="d.py" id="w3">print(3)</tf-write>\n'),
          text('<tf-bash cmd="echo probe" id="b1"/>\n'),
          stop(),
        ];
      }
      return [text('<tf-write path="output.txt" id="w4">done</tf-write>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const reminders = faults(h, 'delivery-file-reminder');
    assert.equal(reminders.length, 1, `第 4 个文件 + 有命令的步必须硬提醒一次（实际 ${reminders.length}）`);
    assert.ok(String(reminders[0]!.detail ?? '').includes('辅助脚本过载 4'), '回执必须报告过载文件数');
    const follow = requestText(h.requests[4]!);
    assert.ok(follow.includes('你已经写了 4 个辅助/探查脚本'), '硬提醒文案必须点名文件数');
    assert.ok(follow.includes('output.txt'), '硬提醒文案必须点名未落地产物');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 长纯写序列不再 8 次腰斩

test('R9-2 纯写步骤连续 10 次仍续接（第 9/10 次不被 completed 腰斩）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n < 10) return [text(`<tf-write path="s${n}.py" id="w${n}">print(${n})</tf-write>\n`), stop()];
      return [text('<tf-write path="output.txt" id="wf">done</tf-write>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'write-receipt-reentry').length, 10, '10 次纯写步骤都应续接');
    assert.equal(h.requests.length, 12, `第 9/10 次纯写仍须续接 + 产物写入命令步静默续接（实际 ${h.requests.length} 次请求）`);
    assert.ok(requestText(h.requests[10]!).includes('[tf-stream:receipt]'), '第 10 次纯写的回执必须送达');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 预算耗尽必须 blocked

test('R9-3 续接预算耗尽 + 产物未落地 → finalCheck=false 正常收束 + delivery-missing', async () => {
  const h = harness({
    chunks: (n) => {
      if (n < 17) return [text(`<tf-write path="e${n}.py" id="w${n}">print(${n})</tf-write>\n`), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', `评测形态不得 blocked/exit1：${JSON.stringify(reason)}`);
    assert.equal(faults(h, 'delivery-missing').length, 1, '必须记 delivery-missing fault');
    assert.equal(faults(h, 'delivery-missing-eval-complete').length, 1, '应记为评测形态正常收束');
    assert.equal(faults(h, 'write-receipt-reentry').length, 16, '回执上限为 16 次，不得无限续跑');
    assert.equal(h.requests.length, 17, `16 次续接 + 第 17 次收束（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 第一步不触发硬提醒

test('R9-4 第 1 步文件数不足 4 → 不触发硬提醒', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="probe.py" id="w0">print(0)</tf-write>\n'),
          text('<tf-bash cmd="echo probe" id="b1"/>\n'),
          stop(),
        ];
      }
      return [text('<tf-write path="output.txt" id="w1">done</tf-write>\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'delivery-file-reminder').length, 0, '第 1 步不得触发辅助脚本过载提醒');
    assert.equal(h.requests.length, 3, `纯写回执续接 + 产物写入命令步静默续接（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

test('R9-5. 工作区外的中转脚本不计入过载（$TMP 脚本是用完即弃的执行载体）', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'tf-r9-outside-'));
  const h = harness({
    chunks: (call) => {
      if (call === 0) return [
        text('<tf-write path="a.py" id="w1">print(1)</tf-write>\n'),
        text('<tf-write path="b.py" id="w2">print(2)</tf-write>\n'),
        text('<tf-write path="c.py" id="w3">print(3)</tf-write>\n'),
        text(`<tf-write path="${join(outside, 's1.py').split('\\').join('/')}" id="w4">print(4)</tf-write>\n`),
        text(`<tf-write path="${join(outside, 's2.py').split('\\').join('/')}" id="w5">print(5)</tf-write>\n`),
        text('<tf-bash cmd="echo probe" id="b1"/>\n'),
        stop(),
      ];
      return [text('<tf-final id="f1" summary="done"/>\n'), stop()];
    },
  });
  try {
    await h.driver.runTurn();
    assert.equal(faults(h, 'delivery-file-reminder').length, 0, '工作区外脚本不得触发过载提醒');
  } finally {
    h.cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});
