// test/v063-loop-behavior.test.ts —— v0.6.3 四组行为修复的回归
//
// 背景（10 题思考链逐字阅读实测）：
//   A. office-ssb-41-47 第 1 步只输出 11 字「我先检查工作簿的结构。」、零思考零命令，
//      `!expectsFinal` 分支把"零命令 + 非空正文"当 completed；code-lcb-3779 写完文件后
//      正文只有「占位」两字。
//   B. 删除自己写的辅助脚本（tf-rm）被计入 mutation 水位 → 误触发 post-test-mutation-nudge
//      （self-region：878 字符思考 + 579 字符正文）；script-run-nudge 还催跑本回合已删除的脚本。
//   C. 宿主 write 只回 "Created file / Wrote N bytes"，模型为确认字节/末尾换行反复 tf-read、
//      写 2-3 份等价校验脚本（long-lb2 约 16% 输出耗在 BOM/字节/换行自证）。
//   D. office-ssb-55085 第 7 步把 assistant 角色的回执块当模板，续写"第 8/9…步工具回执"
//      与伪造工具输出，单步 57k 字符。
//
// 本文件钉住：不 completed 的浅交付守卫、内容修改口径、落盘摘要、digest 结构隔离与回显前缀。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim, writeDiskSummary } from '../src/entry/loop.ts';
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

const SHALLOW_NUDGE_HEAD = '[tf-stream:continue] 你在流末只给了意图/占位';
const STEP_DIGEST_ACK = '（已执行上一步命令，结果见随后的工具回执。）';

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-v063-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  const dispatched: string[] = [];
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
    model: 'mock-v063',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-v063', 't');
  driver.setAgent({ session: { id: 's-v063', header: { id: 's-v063' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.attachLedger({ record: () => {} });
  return {
    driver, requests, finalAnswers, dispatched, root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
  }
  return '';
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => blockText(m.content)).join('\n');
}

function requestMessages(h: ReturnType<typeof harness>, index: number): { role: string; text: string }[] {
  return h.requests[index]!.messages.map((m) => ({ role: m.role, text: blockText(m.content) }));
}

function faults(h: ReturnType<typeof harness>, name: string) {
  return h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === name);
}

// ---------------------------------------------------------------- A. 空/占位交付守卫

test('A1 零命令 + 点名产物未落地 + 短意图正文 → 注入 continue，不 completed', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('我先检查工作簿的结构。'), stop()];
      return [text('B\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('请把结果保存到 output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, `浅交付必须续跑一次（实际 ${h.requests.length} 次请求）`);
    assert.equal(faults(h, 'shallow-completion-continue').length, 1, '必须记一条 shallow-completion-continue');
    assert.ok(requestText(h.requests[1]!).includes(SHALLOW_NUDGE_HEAD), '下一请求必须带 continue 块');
    assert.deepEqual(h.finalAnswers, ['B'], '交付正文必须是模型的后续输出，而不是第 1 步的意图句');
  } finally {
    h.cleanup();
  }
});

test('A2 点名产物已落地 + 正文 "B" → 正常 completed，不误伤', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="output.txt" id="w1">42</tf-write>\n'), stop()];
      return [text('B\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('请把结果保存到 output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'shallow-completion-continue').length, 0, '产物已落地时短答案不得被当占位');
    assert.deepEqual(h.finalAnswers, ['B']);
  } finally {
    h.cleanup();
  }
});

test('A3 正文只有「占位」→ 注入 continue 且只注入一次', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('占位'), stop()];
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('回答这个问题即可');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, `占位交付必须续跑一次（实际 ${h.requests.length} 次请求）`);
    assert.equal(faults(h, 'shallow-completion-continue').length, 1);
    assert.deepEqual(h.finalAnswers, ['完成']);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- B. 删除文件不算内容修改

test('B1 测试后 tf-rm 辅助脚本 → 不触发 post-test-mutation-nudge', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="helper.py" id="w1">print(1)\n</tf-write>\n'),
          text('<tf-bash cmd="python -m pytest -q" id="b1"/>\n'),
          stop(),
        ];
      }
      if (n === 1) return [text('<tf-rm path="helper.py" id="d1"/>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('写脚本并运行测试');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'post-test-mutation-nudge').length, 0, '删除辅助脚本不是"测试后改脏"');
  } finally {
    h.cleanup();
  }
});

test('B2 写脚本后 tf-rm → 不触发 script-run-nudge', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="output.txt" id="w1">42\n</tf-write>\n'), stop()];
      if (n === 1) {
        return [
          text('<tf-write path="helper.py" id="w2">print(1)\n</tf-write>\n'),
          text('<tf-rm path="helper.py" id="d1"/>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('请把结果保存到 output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'script-run-nudge').length, 0, '本回合已删除的脚本不得再被催跑');
  } finally {
    h.cleanup();
  }
});

test('B3 只删文件不触发写回执（writeOnlyThisStep 用内容口径）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="helper.py" id="w1">print(1)\n</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-rm path="helper.py" id="d1"/>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('写脚本并运行测试');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'write-receipt-reentry').length, 1, '只有真正写入那一步发写回执，tf-rm 不发');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- C. 写命令落盘摘要

test('C0 writeDiskSummary 直接口径', () => {
  assert.equal(writeDiskSummary(''), '（落盘校验：0 字节）');
  assert.equal(
    writeDiskSummary('hello\n'),
    '（落盘校验：6 字节；末字节=0x0A（LF）；文件结尾有换行）',
  );
  assert.equal(
    writeDiskSummary('hello'),
    '（落盘校验：5 字节；末字节=0x6F（非换行）；文件结尾无换行）',
  );
  // CR(0x0D) 按非换行（不是 LF 的等价写法）。
  assert.equal(
    writeDiskSummary('x\r'),
    '（落盘校验：2 字节；末字节=0x0D（非换行）；文件结尾无换行）',
  );
});

test('C1 写命令落盘摘要口径：UTF-8 字节数 + CRLF 末字节是 LF', () => {
  // 字节数按 UTF-8（不是字符串长度）："汉" = 3 字节。
  assert.equal(
    writeDiskSummary('汉\n'),
    '（落盘校验：4 字节；末字节=0x0A（LF）；文件结尾有换行）',
  );
  // CRLF 的末字节是 0x0A——与"文件结尾有换行"一致（CR 只作为前一个字节）。
  assert.equal(
    writeDiskSummary('a\r\n'),
    '（落盘校验：3 字节；末字节=0x0A（LF）；文件结尾有换行）',
  );
});

// ---------------------------------------------------------------- D. digest 结构隔离 + 回显前缀

test('D1 空正文工具步：只落 STEP_DIGEST_ACK assistant，不落回执明细（无模板可续写）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="a.txt" id="w1">x\n</tf-write>\n'), stop()];
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const messages = requestMessages(h, 1);
    const assistant = messages.filter((m) => m.role === 'assistant').map((m) => m.text);
    const all = messages.map((m) => m.text);
    assert.ok(assistant.some((t) => t.includes('（已执行上一步命令')), '空正文步必须落一条中性 assistant 正文');
    assert.ok(!all.some((t) => t.includes('（内部动作记录：第 1 步）')), '空正文步不再重复落回执明细');
    assert.ok(!assistant.some((t) => t.includes('tf-write a.txt → ok')), 'assistant 里不得出现工具回执行');
  } finally {
    h.cleanup();
  }
});

test('D2 旧块头「【系统自动记录」正文仍被识别为 protocol-echo', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [text('【系统自动记录 · 第 5 步工具回执（不是模型输出）】\n- w5 tf-write a.txt → ok\n'), stop()];
      }
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 1);
    assert.deepEqual(h.finalAnswers, ['完成']);
  } finally {
    h.cleanup();
  }
});

test('D3 新块头「（内部动作记录」同样被识别为 protocol-echo', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [text('（内部动作记录：第 5 步）\n- w5 tf-write a.txt → ok\n'), stop()];
      }
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 1, '新块头回显必须纠正');
    assert.deepEqual(h.finalAnswers, ['完成']);
  } finally {
    h.cleanup();
  }
});
