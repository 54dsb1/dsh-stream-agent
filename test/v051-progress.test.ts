// test/v051-progress.test.ts —— 0.5.1 真机思考链复核后的三处放大修复验收
//   （产出口径 / 过期 final 复述 / 占位词表）
//
// 真机取证（TF-final-on 17 题，reports/model-transcripts-20261130T155143Z）：
//   720 次 ok 命令里只有 120 次真正改动产物（tf-write 102 / tf-edit 18 / tf-append 0），
//   其余 299 次是只读探测（tf-bash 301 / tf-peek 186 / tf-read 101 / tf-grep 8 / tf-glob 4）。
//   旧口径把这些一律算成"产出"，于是 premature-final 拒绝、缺失 final 的 nudge、停滞预算
//   三把"信息面零增量就收场"的闸被只读命令反复顶开——同一条拒绝事由能多烧十几轮请求。
//   同期 ④ 面"答案已过期"在本流根本没重发 final 时仍每步复述（gcode-to-text 连投 13 次），
//   而 summary="pending"/"pending2"/"probe" 这类占位被当作最终答案交付。
//
// 本文件断言的是收场行为（台账 fault + 请求次数上界 + 回合终态），不看私有字段。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver } from '../src/entry/loop.ts';
import { checkFinalSummary } from '../src/kernel/final.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike, TurnEventWriter } from '../src/entry/loop.ts';

type ChunkGen = AsyncGenerator<StreamChunkLike, void, undefined>;

async function* scriptedStream(chunks: readonly StreamChunkLike[]): ChunkGen {
  for (const chunk of chunks) yield chunk;
}

function textDelta(text: string, index = 1): StreamChunkLike {
  return { type: 'text-delta', index, text } as StreamChunkLike;
}

function finish(): StreamChunkLike {
  return { type: 'finish', reason: { kind: 'stop' } } as StreamChunkLike;
}

interface Harness {
  driver: SingleStreamDriver;
  requests: string[][];
  finalAnswers: string[];
  sandboxDir: string;
  cleanup: () => void;
}

/** 沙箱执行器：write 落盘、read 取盘、其余按命令原文回声（同命令 → 同输出 → 观测去重）。 */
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
        const abs = join(sandboxDir, String(args['file_path'] ?? ''));
        writeFileSync(abs, String(args['content'] ?? ''), 'utf8');
        results.push({ callId: call.id, result: { content: [{ type: 'text', text: `written ${String(args['file_path'] ?? '')}` }], isError: false } });
      } else if (call.name === 'read') {
        try {
          results.push({ callId: call.id, result: { content: [{ type: 'text', text: readFileSync(join(sandboxDir, String(args['file_path'] ?? '')), 'utf8') }], isError: false } });
        } catch (error) {
          results.push({ callId: call.id, result: { content: [{ type: 'text', text: `ENOENT: ${String(error)}` }], isError: true } });
        }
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
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-progress-'));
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
  const driver = new SingleStreamDriver(ports, { provider: 'mock', model: 'mock-progress', ...config });
  driver.pushUserTask(task);
  return { driver, requests, finalAnswers, sandboxDir, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

function faultsOf(harness: Harness): string[] {
  return harness.driver.snapshot().records
    .filter((r) => r.kind === 'fault')
    .map((r) => String((r as { fault?: string }).fault ?? ''));
}

// ---------------------------------------------------------------------------
// 1. 只读打转不再刷新 premature-final 的进度水位
// ---------------------------------------------------------------------------

test('P-1 重复读同一文件 + 反复占位 final → 第二次即如实收场（2 请求）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="a.md" id="r2"/><tf-final id="f2" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="a.md" id="r3"/><tf-final id="f3" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="a.md" id="r4"/><tf-final id="f4" summary="placeholder"/>\n'), finish()],
  ], '读 a.md 并回答首行内容。');
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-LINE\n', 'utf8');
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('premature-final'), `占位 final 必须被拒：${JSON.stringify(faults)}`);
    assert.ok(faults.includes('final-reject-exhausted'), `同一拒绝事由 + 零新增产出必须直接收场：${JSON.stringify(faults)}`);
    assert.equal(harness.requests.length, 2, `只读重复不得把同一拒绝事由续成多轮请求，实际 ${harness.requests.length}`);
    assert.equal(reason.kind, 'blocked', `不把占位答案当交付：${JSON.stringify(reason)}`);
    assert.equal(harness.finalAnswers.length, 1, `只应有一条如实收场说明：${JSON.stringify(harness.finalAnswers)}`);
    assert.ok(harness.finalAnswers[0]!.startsWith('[未完成交付]'), `落盘的必须是"未完成交付"事实说明：${harness.finalAnswers[0]}`);
  } finally {
    harness.cleanup();
  }
});

test('P-2 自写回验的读取不算产出（selfReadFeedback=receipt）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-write path="b.md" id="w1">BODY-1</tf-write><tf-final id="f1" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="b.md" id="r1"/><tf-final id="f2" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="b.md" id="r2"/><tf-final id="f3" summary="placeholder"/>\n'), finish()],
  ], '写 b.md 并交付内容。', { selfReadFeedback: 'receipt' });
  try {
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('final-reject-exhausted'), `读自己刚写的内容不是新事实：${JSON.stringify(faults)}`);
    assert.equal(harness.requests.length, 2, `自写回验不得顶开拒绝闸，实际 ${harness.requests.length}`);
    assert.equal(reason.kind, 'blocked', JSON.stringify(reason));
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. 缺失 final 的 nudge 判定与产出口径一致
// ---------------------------------------------------------------------------

test('P-3 nudge 后只重复同一条命令 → 仅提示一次即撞墙（不复读 nudge）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-bash cmd="ls -la" id="b1"/>\n目录看过了。\n'), finish()],
    [textDelta('<tf-bash cmd="ls -la" id="b2"/>\n再看一次。\n'), finish()],
    [textDelta('<tf-bash cmd="ls -la" id="b3"/>\n还是看一眼。\n'), finish()],
    [textDelta('<tf-bash cmd="ls -la" id="b4"/>\n最后看一眼。\n'), finish()],
  ], '列出目录并回答文件数。', { requireFinal: true });
  try {
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.equal(faults.filter((f) => f === 'missing-final-nudge').length, 1, `重复的只读命令不算推进，nudge 只能给一次：${JSON.stringify(faults)}`);
    assert.ok(faults.includes('closeout-nudge'), `零产出打转必须进收束期：${JSON.stringify(faults)}`);
    assert.equal(reason.kind, 'blocked', `收束用尽仍无 final → 如实收场：${JSON.stringify(reason)}`);
    // 请求链：bash 新观测 → 重复 bash（撞 nudge）→ 重复 bash（撞收束）→ 重复 bash（收场）
    assert.ok(harness.requests.length <= 4, `同一条命令打转不得烧过 4 个请求，实际 ${harness.requests.length}`);
    assert.ok(faults.includes('fallback-final'), 'blocked 收场必须留下未完成交付说明');
    // 真机取证：4 道 FAIL 题从未把产物写到要求的路径，收束提示必须先把"写文件"放在"交 final"之前
    assert.ok(harness.requests.some((r) => r.join('\n').includes('正文不能替代文件')), '收束提示要给出"先落产物文件再 final"的指令');
  } finally {
    harness.cleanup();
  }
});

test('P-4 nudge 后确实新增产出（写入）→ 继续生产、正常收尾', async () => {
  const harness = makeHarness([
    [textDelta('<tf-bash cmd="ls -la" id="b1"/>\n先看目录。\n'), finish()],
    [textDelta('<tf-write path="answer.md" id="w1">答案：3 个文件</tf-write>\n已写入答案。\n'), finish()],
    [textDelta('<tf-final id="f1" summary="answer.md 已写入：答案：3 个文件"/>\n'), finish()],
  ], '统计目录并把答案写入 answer.md。', { requireFinal: true });
  try {
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.equal(reason.kind, 'completed', `有实质推进就不能被砍在半途：${JSON.stringify({ reason, faults })}`);
    assert.ok(!faults.includes('final-reject-exhausted'), 'productive 推进不得触发耗尽收场');
    assert.equal(harness.requests.length, 3, `三步收尾（nudge 后写入再 final），实际 ${harness.requests.length}`);
    assert.ok(readFileSync(join(harness.sandboxDir, 'answer.md'), 'utf8').includes('3 个文件'), '产物必须落盘');
    assert.ok(harness.finalAnswers.some((t) => t.includes('answer.md')), `交付 = tf-final summary：${JSON.stringify(harness.finalAnswers)}`);
  } finally {
    harness.cleanup();
  }
});

test('P-6 tf-peek 取回旧观测不算产出（同一拒绝事由第二次即收场）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="1" id="k1"/><tf-final id="f2" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="1" id="k2"/><tf-final id="f3" summary="placeholder"/>\n'), finish()],
  ], '读 a.md 并回答首行。');
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-LINE\n', 'utf8');
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('final-reject-exhausted'), `取回已有观测不是新产出：${JSON.stringify(faults)}`);
    assert.equal(harness.requests.length, 2, `peek 不得顶开拒绝闸，实际 ${harness.requests.length}`);
    assert.equal(reason.kind, 'blocked', JSON.stringify(reason));
  } finally {
    harness.cleanup();
  }
});

test('P-5 新增真实信息（读另一个文件）仍会重置拒绝水位（不是把闸门焊死）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-read path="b.md" id="r2"/><tf-final id="f2" summary="placeholder"/>\n'), finish()],
    [textDelta('<tf-final id="f3" summary="a.md 首行 FIRST-A，b.md 首行 FIRST-B"/>\n'), finish()],
  ], '读 a.md 与 b.md 并回答首行。');
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-A\n', 'utf8');
    writeFileSync(join(harness.sandboxDir, 'b.md'), 'FIRST-B\n', 'utf8');
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(!faults.includes('final-reject-exhausted'), `模型拿到了新事实就不能判零增量：${JSON.stringify(faults)}`);
    assert.equal(reason.kind, 'completed', `补上有效 final 后应正常交付：${JSON.stringify(reason)}`);
    assert.ok(harness.finalAnswers.some((t) => t.includes('FIRST-A')), `交付内容来自新读到的事实：${JSON.stringify(harness.finalAnswers)}`);
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. ④ 面"答案已过期"的适用范围（真机 gcode-to-text：同一条投诉复述 13 次）
// ---------------------------------------------------------------------------

test('P-7 本流内 final 后又发命令 → 仍然拒收（同流过期语义不变，K2 口径）', async () => {
  const harness = makeHarness([
    [textDelta('<tf-write path="a.md" id="w1">A</tf-write><tf-final id="f1" summary="第一版答案"/><tf-bash cmd="wc -l a.md" id="b1"/>\n'), finish()],
    [textDelta('<tf-final id="f2" summary="最终答案：a.md 已写入 A"/>\n'), finish()],
  ], '写 a.md 并交付内容。');
  try {
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('premature-final'), `同流"final 后又干活"必须拒收：${JSON.stringify(faults)}`);
    assert.ok(harness.requests[1]!.join('\n').includes('答案已过期'), '同流过期仍要注入"本流末尾重发 tf-final"的指令');
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(harness.requests.length, 2, `过期后重发即收敛，实际 ${harness.requests.length}`);
    assert.ok(harness.finalAnswers.some((t) => t.includes('最终答案')), `交付 = 新的 final：${JSON.stringify(harness.finalAnswers)}`);
    assert.ok(!harness.finalAnswers.some((t) => t.includes('第一版答案')), '过期 summary 不得被交付');
  } finally {
    harness.cleanup();
  }
});

test('P-8 后续流只干活不重发 final → 作废过期候选（final-expired），不复述投诉', async () => {
  const harness = makeHarness([
    [textDelta('<tf-final id="f1" summary="旧答案：还没做完"/><tf-write path="x.md" id="w1">X</tf-write>\n'), finish()],
    [textDelta('<tf-write path="y.md" id="w2">Y</tf-write>\n两个文件都写完了：x.md / y.md。\n'), finish()],
    [textDelta('<tf-write path="z.md" id="w3">Z</tf-write>\n不该走到第三步。\n'), finish()],
  ], '写 x.md 与 y.md。');
  try {
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('final-expired'), `本流无 final → 过期候选直接作废：${JSON.stringify(faults)}`);
    assert.equal(faults.filter((f) => f === 'premature-final').length, 1, `"答案已过期"只应出现在本流声明过 final 的那一步：${JSON.stringify(faults)}`);
    // 第 1 次投诉（来自第 1 步的注入）随请求 2 投递一次即可，作废后不再重复
    assert.equal(harness.requests.filter((r) => r.join('\n').includes('答案已过期')).length, 1, '同一条过期投诉不得在多步里重复灌回上下文');
    assert.equal(harness.requests.length, 2, `过期白扔的请求必须省下来，实际 ${harness.requests.length}`);
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(harness.finalAnswers.length, 1, JSON.stringify(harness.finalAnswers));
    assert.ok(harness.finalAnswers[0]!.includes('两个文件都写完了'), '交付 = 流末正文（后续工作的事实）');
    assert.ok(!harness.finalAnswers[0]!.includes('旧答案'), '作废的旧 final 不得出现在交付里');
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. 可选交付文件修改门槛（默认关闭，开启后只读进展不能交付）
// ---------------------------------------------------------------------------

test('P-10 默认关闭：只读拿到新事实 + 有效 final 仍可正常交付', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/>\n'), finish()],
    [textDelta('<tf-final id="f1" summary="a.md 首行 FIRST-A"/>\n'), finish()],
  ], '读 a.md 并回答首行。');
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-A\n', 'utf8');
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(harness.finalAnswers.some((text) => text.includes('FIRST-A')));
  } finally {
    harness.cleanup();
  }
});

test('P-11 开启门槛：只读 final 被拒，重复零修改后如实 blocked', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="a.md 首行 FIRST-A"/>\n'), finish()],
    [textDelta('<tf-read path="a.md" id="r2"/><tf-final id="f2" summary="a.md 首行 FIRST-A"/>\n'), finish()],
  ], '读 a.md，把答案写入 answer.md 并交付。', { requireDeliveryFileMutation: true, requireFinal: true });
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-A\n', 'utf8');
    const reason = await harness.driver.runTurn();
    const faults = faultsOf(harness);
    assert.ok(faults.includes('premature-final'));
    assert.ok(faults.includes('final-reject-exhausted'));
    assert.equal(reason.kind, 'blocked', JSON.stringify(reason));
    assert.equal(harness.requests.length, 2);
    assert.ok(harness.requests[1]!.join('\n').includes('交付门槛要求本回合至少成功修改一次交付文件'), harness.requests[1]!.join('\n').slice(-1200));
    assert.ok(!harness.finalAnswers.some((text) => text.includes('a.md 首行 FIRST-A')));
  } finally {
    harness.cleanup();
  }
});

test('P-12 开启门槛：先读再写文件，最终 final 可交付', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/><tf-final id="f1" summary="尚未写入答案"/>\n'), finish()],
    [textDelta('<tf-write path="answer.md" id="w1">FIRST-A</tf-write>\n'), finish()],
    [textDelta('<tf-final id="f2" summary="answer.md 已写入 FIRST-A"/>\n'), finish()],
  ], '读 a.md，把答案写入 answer.md 并交付。', { requireDeliveryFileMutation: true, requireFinal: true });
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-A\n', 'utf8');
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify({ reason, faults: faultsOf(harness) }));
    assert.equal(readFileSync(join(harness.sandboxDir, 'answer.md'), 'utf8'), 'FIRST-A');
    assert.equal(harness.requests.length, 3);
    assert.ok(harness.finalAnswers.some((text) => text.includes('answer.md 已写入 FIRST-A')));
  } finally {
    harness.cleanup();
  }
});

test('P-13 开启门槛：只读 prose 不触发同轮交付，提示先改文件', async () => {
  const harness = makeHarness([
    [textDelta('<tf-read path="a.md" id="r1"/>\n答案是 FIRST-A，但尚未写入文件。\n'), finish()],
    [textDelta('<tf-write path="answer.md" id="w1">FIRST-A</tf-write><tf-final id="f1" summary="answer.md 已写入 FIRST-A"/>\n'), finish()],
  ], '读 a.md，把答案写入 answer.md 并交付。', { requireDeliveryFileMutation: true });
  try {
    writeFileSync(join(harness.sandboxDir, 'a.md'), 'FIRST-A\n', 'utf8');
    const reason = await harness.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(harness.requests.length, 2);
    assert.ok(harness.requests[1]!.join('\n').includes('交付文件尚未修改'), JSON.stringify(harness.requests[1]));
    assert.ok(!harness.finalAnswers.some((text) => text.includes('但尚未写入文件')));
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. 占位词表（真机取证：pending / pending2 / probe 曾被当答案交付）
// ---------------------------------------------------------------------------

test('P-9 checkFinalSummary 拦住真机出现过的占位词', () => {
  for (const raw of ['pending', 'pending2', 'probe', 'wip', 'WIP', 'scratch', 'sample', 'dummy', 'placeholder', '待补充', 'TODO']) {
    const issue = checkFinalSummary(raw);
    assert.equal(issue?.kind, 'placeholder', `${raw} 必须是占位形态，实际：${JSON.stringify(issue)}`);
  }
  for (const raw of ['', '   ', '……', '---', '???']) {
    const issue = checkFinalSummary(raw);
    assert.ok(issue !== null, `${JSON.stringify(raw)} 不得放行`);
  }
  // 短答案不等于占位（判定权留给协议与人工）
  for (const raw of ['done', '已完成', '42', '/app/out.json', '答案在 answer.md 第 3 行']) {
    assert.equal(checkFinalSummary(raw), null, `${raw} 是合法短答案，不得判死`);
  }
});
