// test/v062-r13-digest-echo.test.ts —— 0.6.2 第十三轮：摘要/伪命令正文被当成最终答案
//
// 真机形态（benchmark round4）：
//   1. 无正文的工具专步会把动作摘要以 assistant 角色挂进历史，块头是
//      「【系统自动记录 · 第 N 步工具回执（不是模型输出）】」（src/entry/loop.ts ~7147）。
//      arc195_b 第 5 步、arc194_c 第 11 步、pov、dot-dsl、grade-school、paasio 六题把这段
//      摘要当自己的流末正文复述；旧 protocolEcho 只认 `[tf-stream:`，回显被接受为交付，
//      回合 completed（arc194_c/arc195_b 还因此截断了待跑的样例测试）。
//   2. 第三种形态（office-ssb-374-31）：流末正文恰好是 `[tf-read path=“process.py” id=“r1”/]`
//      （智能引号让解析器认不出），于是原样成为"最终答案"，回合 completed。
//   3. food-chain：tf-glob 的通配 pattern `**/*.test.js` 被 `#unrunTestFileThisTurn` 当成
//      "读过的测试文件"，回执里出现 `file: "（tf-glob pattern=**/*.test.js）"` —— 假阳性。
//
// 本文件钉住修复后的不变量：
//   1. 摘要块头回显 → 记 protocol-echo、强制重入、不当交付。
//   2. `[tf-stream:receipt]` 回显照旧被识别（第七轮回归）。
//   3. 正文以 `[tf-` 开头的伪命令（智能引号）→ 回显纠正；正文中间提到 tf- 不误伤。
//   4. 纠正预算用尽后按既有语义收束（不再无限纠正）。
//   5. 通配 glob pattern 不作测试文件候选；普通路径仍触发 test-run-nudge。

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

const DIGEST_HEADER = '【系统自动记录 · 第 5 步工具回执（不是模型输出）】';

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r13-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  const ledger: { type: string; data: unknown }[] = [];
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
    model: 'mock-r13',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-r13', 't');
  driver.setAgent({ session: { id: 's-r13', header: { id: 's-r13' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.attachLedger({ record: (type, data) => { ledger.push({ type, data }); } });
  return {
    driver, requests, finalAnswers, root, ledger,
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

// ---------------------------------------------------------------- 1. 摘要块头回显

test('R13-1 摘要块头被当正文复述 → protocol-echo + 重入，不当交付', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text(`${DIGEST_HEADER}\n- w4 tf-write output.py → ok\n`), stop()];
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 1, '必须记一条 protocol-echo fault');
    assert.equal(h.requests.length, 2, `摘要回显必须纠正并重入（实际 ${h.requests.length} 次请求）`);
    const follow = requestText(h.requests[1]!);
    assert.ok(follow.includes('[tf-stream:protocol-error]'), '必须注入回显纠正块');
    assert.ok(follow.includes('【系统自动记录'), '纠正文案必须点名摘要块头');
    assert.ok(!follow.includes('tf-write output.py → ok'), '摘要原文不得作为 assistant 正文落史');
    assert.deepEqual(h.finalAnswers, ['完成'], '交付正文必须是真正的最终答案，不是摘要回显');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. [tf-stream: 回显回归

test('R13-2 [tf-stream:receipt] 回显仍被识别（第七轮回归）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('[tf-stream:receipt] 本步写入已落盘，但回合尚未交付。\n'), stop()];
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 1, '既有 [tf-stream: 回显不得回退');
    assert.equal(h.requests.length, 2, `回显必须纠正并重入（实际 ${h.requests.length} 次请求）`);
    assert.ok(requestText(h.requests[1]!).includes('[tf-stream:protocol-error]'), '必须注入回显纠正块');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 正文里的伪 tf-* 命令

test('R13-3 正文以 [tf- 开头（伪命令 / 智能引号）→ protocol-echo + 重入', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('[tf-read path=“process.py” id=“r1”/]\n'), stop()];
      return [text('完成\n'), stop()];
    },
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 1, '正文里的伪 tf-* 命令必须按回显纠正');
    assert.equal(h.requests.length, 2, `伪命令必须纠正并重入（实际 ${h.requests.length} 次请求）`);
    const follow = requestText(h.requests[1]!);
    assert.ok(follow.includes('[tf-stream:protocol-error]'), '必须注入回显纠正块');
    assert.ok(follow.includes('tf-* 命令'), '纠正文案必须说明正文里不要写命令');
    assert.deepEqual(h.finalAnswers, ['完成'], '交付正文必须是真正的最终答案，不是伪命令');
  } finally {
    h.cleanup();
  }
});

test('R13-4 正常答案里稍后提到 tf- → 不误判（只看前缀）', async () => {
  const h = harness({
    chunks: (n) => [text('已用 tf-write 写入所有文件，完成。\n'), stop()],
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'protocol-echo').length, 0, '正文中间出现 tf- 不得当作回显');
    assert.equal(h.requests.length, 1, '正常正文应当直接交付');
    assert.deepEqual(h.finalAnswers, ['已用 tf-write 写入所有文件，完成。'], '正常正文必须原样交付');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 纠正预算耗尽

test('R13-5 摘要回显用尽纠正预算 → 按既有语义收束，不无限循环', async () => {
  const h = harness({
    chunks: () => [text(`${DIGEST_HEADER}\n- w4 tf-write output.py → ok\n`), stop()],
  });
  try {
    h.driver.pushUserTask('按步骤执行后收尾');
    const reason = await h.driver.runTurn();
    assert.equal(faults(h, 'protocol-echo').length, 4, '纠正预算为 MAX_PROTOCOL_ECHO_NUDGES=4');
    assert.equal(faults(h, 'protocol-echo-exhausted').length, 1, '预算用尽必须如实记账');
    assert.ok(reason.kind === 'blocked' || reason.kind === 'completed', `不得无限循环：${JSON.stringify(reason)}`);
    assert.equal(h.requests.length, 5, `4 次纠正 + 1 次收束（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 5. glob 假阳性修正

test('R13-6 通配 glob pattern 不作测试文件候选；普通路径仍触发 test-run-nudge', async () => {
  const wildcard = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-glob pattern="**/*.test.js" id="g1"/>\n'),
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    wildcard.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await wildcard.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(wildcard, 'test-run-nudge').length, 0, '通配 pattern 不是文件，不得触发回执');
    for (const req of wildcard.requests.slice(1)) {
      assert.ok(!requestText(req).includes('你读过测试文件'), '不得把 glob pattern 当作读过的测试文件点名');
    }
  } finally {
    wildcard.cleanup();
  }

  const literal = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-glob pattern="dot_dsl_test.py" id="g1"/>\n'),
          text('<tf-write path="output.txt" id="w1">done</tf-write>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    literal.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await literal.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const nudges = faults(literal, 'test-run-nudge');
    assert.equal(nudges.length, 1, '普通路径 pattern 仍应触发测试未运行回执');
    assert.ok(String(nudges[0]!.detail ?? '').includes('dot_dsl_test.py'), '回执必须点名普通路径');
  } finally {
    literal.cleanup();
  }
});
