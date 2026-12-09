// test/v062-r4-selfread.test.ts —— 0.6.2 第四轮：自写文件可读回（105 题反馈 §3.2④ / P0-5）
//
// 真机现象（FEEDBACK-OPENCODE §3.2④，code-lcb-3779）：
//   "tf-read on self-written file returns receipt (line count + fingerprint)… earlier writes
//    aren't shown in this context… Alternatively just write the whole solution.py again."
//   模型据此**凭记忆整文件重写**——reasoning 与输出双膨胀。
//
// 复核结论：
//   1. 行为层：0.5.2 起 `selfReadFeedback` 默认就是 'full'（自写路径同样回灌全文），
//      "只回执"是回退点；但**模型可见文案**（协议 `## 回验纪律` + 不变量段）仍写着
//      "只会得到回执、不回灌全文"——模型照抄这句话，于是不去读、直接重写。文案即 bug。
//   2. 回退点自身的恢复路径也不成立：receipt 分支指引"用 tf-peek handle=写句柄取回原文"，
//      而写句柄登记的是宿主回包（"Wrote N bytes"），不是文件内容。
//   3. 压缩后没有"我写过哪些文件"的索引：task-state 只列读过的文件。
//
// 本文件钉住三条修复：
//   A. 协议/不变量文案与默认策略一致（说"回灌全文"，不再谎称只回执）；
//   B. 写命令的观测正文 = 落盘后的文件内容 → tf-peek 写句柄真能取回原文；
//   C. task-state 列出自写文件 + 句柄（压缩后模型的恢复入口）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, DEFAULT_INVARIANTS, DEFAULT_INVARIANTS_NO_FINAL, normalizeStreamShim } from '../src/entry/loop.ts';
import { composeProtocolText } from '../src/kernel/protocol.ts';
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
  const root = mkdtempSync(join(tmpdir(), 'tf-selfread-'));
  const wire: StreamRequestOptions[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      wire.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    // 宿主 write 只回 "Wrote N bytes"（不带动文件正文）——正是真机形态。
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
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
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined, finalAnswer: () => {},
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-selfread', projectDir: root,
    finalCheck: false, writeReceiptReentry: false,
    ...opts.config,
  });
  driver.setIdentity('s-selfread', 't');
  driver.setAgent({ session: { id: 's-selfread', header: { id: 's-selfread' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.pushUserTask('按步骤执行后收尾');
  return {
    driver, wire, root,
    requestText: (i: number) => wire[i]!.messages.map((m) => m.content.map((b) => b.text).join('')).join('\n'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// ---------------------------------------------------------------- A. 文案与默认策略一致

test('A1. 协议/不变量不再谎称"自写文件只回执"（默认 selfReadFeedback=full 回灌全文）', () => {
  const protocol = composeProtocolText();
  assert.ok(protocol.includes('回灌全文'), '协议应说明自写路径同样回灌全文');
  assert.ok(!protocol.includes('只会得到回执'), '旧文案（只回执/不回灌全文）不得残留');
  assert.ok(protocol.includes('不要凭记忆整文件重写'), '必须明确禁止凭记忆整文件重写');

  for (const invariants of [DEFAULT_INVARIANTS, DEFAULT_INVARIANTS_NO_FINAL]) {
    assert.ok(invariants.includes('回灌全文'), '不变量应说明自写路径同样回灌全文');
    assert.ok(!invariants.includes('只会得到回执'), '不变量不得再断言只回执');
    assert.ok(invariants.includes('selfReadFeedback'), '回退点必须显式标注（receipt 才只回执）');
  }
});

// ---------------------------------------------------------------- B/C. 写句柄可取回 + task-state 索引

test('B1. tf-peek 写句柄返回落盘后的文件正文（不是宿主回包），task-state 列出写过的文件', async () => {
  const BODY = 'HELLO-BODY-FROM-WRITE';
  const h = harness({
    chunks: (call) => {
      // 同一流内 write → peek（peek 自动延迟到写落定）；peek 结果制造重入。
      if (call === 0) return [
        text(`<tf-write path="a.txt" id="w1">${BODY}</tf-write>\n<tf-peek handle="obs:write:w1@v1" id="p1"/>\n`),
        stop(),
      ];
      return [text('<tf-final id="f1" summary="done"/>\n'), stop()];
    },
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    assert.equal(readFileSync(join(h.root, 'a.txt'), 'utf8'), BODY, '前置：文件已落盘');
    assert.ok(h.wire.length >= 2, 'peek 结果必须制造一次重入（否则没有下一请求可观察）');
    const req2 = h.requestText(1);
    // C：task-state 必须列出该文件 + 写句柄（压缩后的恢复入口）
    assert.match(req2, /\[tf-stream:task-state\]/);
    assert.match(req2, /a\.txt[^\n]*handle=obs:write:w1@v1/, 'task-state 必须给出写句柄');
    // B：同一请求里的 peek 结果是文件正文，不是 "Wrote N bytes"
    assert.ok(req2.includes(BODY), 'tf-peek 写句柄必须取回落盘后的文件正文');
    assert.ok(!req2.includes(`Wrote ${BODY.length} bytes`), '不得把宿主回包当正文');
  } finally {
    h.cleanup();
  }
});

test('B2. 对照组：写句柄登记的是文件内容——task-state 的句柄与磁盘 sha 同源', async () => {
  const BODY = 'SECOND-BODY\nline2';
  const h = harness({
    chunks: (call) => (call === 0
      ? [text(`<tf-write path="notes/b.txt" id="w2">${BODY}</tf-write>\n<tf-peek handle="obs:write:w2@v1" id="p2"/>\n`), stop()]
      : [text('<tf-final id="f1" summary="done"/>\n'), stop()]),
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    const req2 = h.requestText(1);
    const taskLine = req2.split('\n').find((l) => l.includes('文件:') && l.includes('b.txt')) ?? '';
    assert.ok(taskLine.includes('handle=obs:write:w2@v1'), `task-state 行：${taskLine}`);
    assert.ok(/sha=[0-9a-f]{16}/.test(taskLine), `task-state 行必须带磁盘 sha：${taskLine}`);
  } finally {
    h.cleanup();
  }
});

test('B3. 读后写同一路径 → task-state 用写句柄覆盖写前读句柄（R56-A）', async () => {
  // code-lcb 真机：solution.py 第 1 步 read、第 2 步 write；task-state 却给出
  // "新 sha + 写前读句柄"，模型花 ~900 字符对账，差点按旧句柄把 5 行 stub 恢复回去。
  const h = harness({
    // 写后必须再发一次请求才能观察 task-state：写回合的续接开着。
    config: { writeReceiptReentry: true },
    chunks: (call) => {
      if (call === 0) return [text('<tf-read path="a.txt" id="r1"/>\n'), stop()];
      if (call === 1) return [text('<tf-write path="a.txt" id="w2">NEW-BODY</tf-write>\n'), stop()];
      return [text('<tf-final id="f1" summary="done"/>\n'), stop()];
    },
  });
  try {
    writeFileSync(join(h.root, 'a.txt'), 'OLD-BODY', 'utf8');
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    const req3 = h.requestText(2);
    const line = req3.split('\n').find((l) => l.includes('文件:') && l.includes('a.txt')) ?? '';
    assert.ok(line.includes('handle=obs:write:w2@'), `task-state 必须用写句柄：${line}`);
    assert.ok(!line.includes('obs:read:'), `不得再给写前读句柄：${line}`);
    assert.ok(/sha=[0-9a-f]{16}/.test(line), `sha 仍需保留：${line}`);
  } finally { h.cleanup(); }
});
