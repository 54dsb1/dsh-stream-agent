// test/v062-r5-final-answer.test.ts —— 0.6.2 第五轮：tf-final 拒绝文案不再"教"占位词
//
// 真机现象（TF-FINAL=ON 首轮，次轮 retry 关掉 tf-final 才通过）：
//   回合在 final 闸上反复被拒，最后以
//     [未完成交付] … final 被拒且同一事由反复出现、此后零新增产出
//     （tf-final 无效：summary 是占位内容（"占位"）…）
//   收场。首轮模型交的是 summary="占位"；关掉闸门后同一句话被直接当答案收下。
//
// 根因不是"模型不会写答案"，而是**拒绝文案自己把占位词递回了上下文**：
//   1) `checkFinalSummary` 的 detail 回显模型刚写的原词，并把它命名为"占位内容"；
//   2) premature-final 注入紧接着说"用新 id 重发 tf-final……不得占位"；
//   3) 收束指令把 `placeholder/占位/TODO` 三个词并排列出，还禁止读文件——
//      模型手里没有答案、又被要求立刻收尾，唯一能抄的具体词就是这句禁令里的词。
//   于是第一次 "placeholder" 变成第二次 "占位"，同一 kind 的拒绝 + 零新增产出 →
//   final-reject-exhausted 直接 blocked。关掉 finalCheck 只是让闸门不再检查这句话，
//   并没有产生答案。
//
// 本文件钉住修复的**模型可见面**（硬闸本身不变——占位 final 仍然不交付）：
//   A. 拒绝注入不再回显原词/不再出现"不得占位/重发 tf-final"，并明确"拿不到答案就先继续工作"；
//   B. 稳定前缀（协议/不变量）与收束/缺失 final 提示不再含占位词表；
//   C. 收束期允许一次有针对性的 tf-peek/tf-read 取回答案原文（旧文案绝对禁止读文件）；
//   D. 对照组：占位 final 仍然不会被当成交付。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, DEFAULT_INVARIANTS, DEFAULT_INVARIANTS_NO_FINAL, DEFAULT_SYSTEM_PROMPT } from '../src/entry/loop.ts';
import { composeProtocolText } from '../src/kernel/protocol.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
  TurnEventWriter,
} from '../src/entry/loop.ts';

type ChunkGen = AsyncGenerator<StreamChunkLike, void, undefined>;

async function* scripted(chunks: readonly StreamChunkLike[]): ChunkGen {
  for (const chunk of chunks) yield chunk;
}

const text = (t: string): StreamChunkLike => ({ type: 'text-delta', index: 1, text: t }) as StreamChunkLike;
const finish = (): StreamChunkLike => ({ type: 'finish', reason: { kind: 'stop' } }) as StreamChunkLike;

interface Harness {
  driver: SingleStreamDriver;
  requests: string[];
  finalAnswers: string[];
  cleanup: () => void;
}

function makeHarness(
  responses: ReadonlyArray<readonly StreamChunkLike[]>,
  task: string,
  config?: Partial<StreamDriverConfig>,
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-final-answer-'));
  const requests: string[] = [];
  const finalAnswers: string[] = [];
  let call = 0;
  const events: TurnEventWriter = {
    turnStart: () => {},
    assistantMessage: () => undefined,
    stepStart: () => {},
    stepEnd: () => {},
    turnEnd: () => {},
    toolLog: () => undefined,
    finalAnswer: (_turn: number, _step: number, answer: string) => { finalAnswers.push(answer); },
  };
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options.messages.map((m) => m.content.map((b) => b.text).join('')).join('\n'));
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return { [Symbol.asyncIterator]: () => scripted(chunks) } as AsyncIterable<StreamChunkLike>;
    },
    // 读/写都落沙箱，其余命令回声（同命令 → 同输出 → 观测去重）。
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.arguments || '{}') as Record<string, unknown>; } catch { /* 保持空 */ }
        if (c.name === 'write') {
          const target = String(args['file_path'] ?? args['path'] ?? '');
          const body = String(args['content'] ?? '');
          if (target !== '') writeFileSync(join(root, target), body, 'utf8');
          return { callId: c.id, result: { content: [{ type: 'text', text: `written ${target}` }], isError: false } };
        }
        if (c.name === 'read') {
          const target = String(args['file_path'] ?? args['path'] ?? '');
          return { callId: c.id, result: { content: [{ type: 'text', text: `CONTENT:${target}` }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `echo:${String(args['command'] ?? '')}` }], isError: false } };
      }),
      additionalContexts: [],
      concluded: false,
    }),
    events,
  };
  const driver = new SingleStreamDriver(ports, { provider: 'mock', model: 'mock-final-answer', projectDir: root, ...config });
  driver.pushUserTask(task);
  return { driver, requests, finalAnswers, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** 截取一条 [tf-stream:*] 注入块（到下一个块标记为止，避免把历史/协议算进来）。 */
function streamBlock(request: string, marker: string): string {
  const at = request.indexOf(marker);
  if (at < 0) return '';
  const rest = request.slice(at);
  const next = rest.slice(1).search(/\n\[tf-stream:/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/** 截取某条 [tf-stream:error ... cmd=tf-final] 注入块。 */
function errorBlock(request: string, cmdId: string): string {
  return streamBlock(request, `[tf-stream:error id=${cmdId} cmd=tf-final]`);
}

// ---------------------------------------------------------------- A. 拒绝注入

test('A1. 占位拒绝不回显原词、不写"不得占位/重发 tf-final"，并先要求继续工作', async () => {
  const h = makeHarness([
    [text('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="placeholder"/>\n'), finish()],
    [text('<tf-final id="f2" summary="a.md 首行 FIRST-A"/>\n'), finish()],
  ], '读 a.md 并回答首行。');
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(h.requests.length, 2, '占位 final 必须触发一次重入');
    const block = errorBlock(h.requests[1]!, 'f1');
    assert.ok(block.includes('summary 没有包含最终答案'), `拒绝理由必须可执行：${block}`);
    assert.ok(block.includes('拿不到答案就先继续工作'), '秩序必须是"先继续工作"，不是"先重发 final"');
    assert.ok(!block.includes('placeholder'), `拒绝文案不得回显模型刚写的占位词：${block}`);
    assert.ok(!block.includes('不得占位'), '不得再把禁令里的词递给模型');
    assert.ok(!block.includes('重发 tf-final'), '不得把"重发 final"作为第一步指令');
    assert.ok(!block.includes('占位'), '拒绝文案本身不得出现占位词表');
    assert.ok(h.finalAnswers.some((t) => t.includes('FIRST-A')), `交付必须是真答案：${JSON.stringify(h.finalAnswers)}`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- B. 稳定前缀

test('B1. 协议三档 + 不变量不再包含占位词表（改成正面说明该写什么）', () => {
  for (const level of ['full', 'lean', 'minimal'] as const) {
    const text = composeProtocolText({ level });
    assert.ok(!text.includes('占位'), `${level} 协议不得出现"占位"`);
    assert.ok(!text.includes('placeholder'), `${level} 协议不得出现 placeholder`);
  }
  const full = composeProtocolText();
  assert.ok(full.includes('问答/计算类'), '必须说明问答类 summary 写什么');
  assert.ok(full.includes('文件类'), '必须说明文件类 summary 写什么');
  assert.ok(full.includes('产物路径 + 关键校验结果'), '文件类给的是可执行口径，不是禁词');
  assert.ok(full.includes('不能只写完成状态'), '状态描述仍被排除');

  for (const invariants of [DEFAULT_INVARIANTS, DEFAULT_INVARIANTS_NO_FINAL]) {
    assert.ok(!invariants.includes('占位'), '不变量不得出现占位词');
  }
  assert.ok(DEFAULT_INVARIANTS.includes('summary 写答案本身'), '收尾要求必须绑定"答案本身"');
  assert.ok(DEFAULT_SYSTEM_PROMPT.includes('If the answer or artifact is not ready, keep working'), '首轮 system 提示也要给出"没答案先干活"的秩序');
});

// ---------------------------------------------------------------- C. 收束期可取回

test('C1. 收束指令不再绝对禁止读文件，允许一次有针对性的取回且不含占位词表', async () => {
  const h = makeHarness([
    [text('<tf-bash cmd="ls -la" id="b1"/>\n目录看过了。\n'), finish()],
    [text('<tf-bash cmd="ls -la" id="b2"/>\n再看一次。\n'), finish()],
    [text('<tf-bash cmd="ls -la" id="b3"/>\n还是看一眼。\n'), finish()],
    [text('<tf-bash cmd="ls -la" id="b4"/>\n最后看一眼。\n'), finish()],
  ], '列出目录并回答文件数。', { requireFinal: true });
  try {
    await h.driver.runTurn();
    const closeoutRequest = h.requests.find((r) => r.includes('[tf-stream:closeout')) ?? '';
    assert.notEqual(closeoutRequest, '', '必须真的进入收束期（否则本测没覆盖到）');
    const closeout = streamBlock(closeoutRequest, '[tf-stream:closeout');
    assert.ok(closeout.includes('tf-peek/tf-read 取回'), '答案不在上下文时必须允许一次针对性取回');
    assert.ok(closeout.includes('不写完成状态'), 'summary 纪律要在收束提示里说明');
    assert.ok(!closeout.includes('占位'), '收束提示不得出现占位词');
    assert.ok(!closeout.includes('placeholder'), '收束提示不得出现 placeholder');
    assert.ok(!closeout.includes('TODO'), '收束提示不得出现 TODO');

    const nudgeRequest = h.requests.find((r) => r.includes('[tf-stream:nudge')) ?? '';
    assert.notEqual(nudgeRequest, '', '必须出现缺失 final 的 nudge');
    const nudge = streamBlock(nudgeRequest, '[tf-stream:nudge');
    assert.ok(!nudge.includes('占位') && !nudge.includes('placeholder'), 'nudge 同样不得教占位词');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- D. 硬闸对照

test('D1. 对照组：占位 final 仍然不会被当交付（同因重复 + 零产出 → blocked 事实说明）', async () => {
  const h = makeHarness([
    [text('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="占位"/>\n'), finish()],
    [text('<tf-read path="a.md" id="r2"/><tf-final id="f2" summary="占位"/>\n'), finish()],
  ], '读 a.md 并回答首行。');
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'blocked', `不得把占位当交付：${JSON.stringify(reason)}`);
    assert.equal(h.requests.length, 2, '同一事由 + 零新增产出 → 不再白烧请求');
    assert.equal(h.finalAnswers.length, 1);
    assert.ok(h.finalAnswers[0]!.startsWith('[未完成交付]'), `落盘必须是未完成交付事实：${h.finalAnswers[0]}`);
    assert.ok(!h.finalAnswers[0]!.includes('占位'), '兜底交付不得把占位词当成答案');
  } finally {
    h.cleanup();
  }
});
