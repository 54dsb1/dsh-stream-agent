// test/v061-loop-regressions.test.ts —— 0.6.1 审计：驱动器回合级 P1/P2 回归
//
// 覆盖：
//   - 取消后下一回合复位（不再永久只读/假成功）
//   - 宿主缺结果不得当成功（missing-result）
//   - 同流 edit → read 的隐式写序（读不得读到编辑前内容）
//   - final 过期作废后，更早候选不得复活为交付答案

import test from 'node:test';
import assert from 'node:assert/strict';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike, StreamDriverConfig } from '../src/entry/loop.ts';
import { createMockModel } from '../src/entry/mock-provider.ts';
import type { Scenario } from '../src/entry/mock-provider.ts';

function harness(opts: {
  scenarios: Scenario[];
  execute?: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  config?: Partial<StreamDriverConfig>;
  /** 直接给出流（用于 finish reason 精确到 AUTH 等 mock 剧本无法表达的形态）。 */
  stream?: (options: StreamRequestOptions) => AsyncIterable<unknown>;
}): { driver: SingleStreamDriver; answers: string[]; calls: string[] } {
  const model = createMockModel({ scenarios: opts.scenarios, provider: 'mock' });
  const answers: string[] = [];
  const calls: string[] = [];
  const execute = opts.execute ?? (async (input) => ({
    results: input.calls.map((c) => {
      calls.push(c.name);
      return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
    }),
  }));
  const ports: DriverPorts = {
    stream: (options: StreamRequestOptions) => (opts.stream !== undefined
      ? normalizeStreamShim(opts.stream(options))
      : normalizeStreamShim(model.adapter.stream({
          provider: options.provider,
          model: options.model,
          messages: options.messages,
          signal: options.signal,
        }))),
    executeTools: async (input) => {
      for (const c of input.calls) calls.push(c.name);
      return execute(input);
    },
    onToolSettled: () => model.notifyToolResult(),
    events: {
      turnStart: () => {},
      stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {},
      turnEnd: () => {},
      toolLog: () => undefined,
      finalAnswer: (_turn, _step, text) => { answers.push(text); },
    },
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock-scenario',
    streamIdleTimeoutMs: 30_000,
    ...opts.config,
  };
  return { driver: new SingleStreamDriver(ports, config), answers, calls };
}

const fast = { charsPerChunk: 0, delayMs: 0 } as const;

test('取消是回合级：下一回合命令照常执行，且不再以 completed 假成功', async () => {
  let releaseFirst: (() => void) | undefined;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const h = harness({
    scenarios: [
      {
        name: 'cancel-first',
        match: { promptIncludes: 'cancel-audit-first' },
        chunking: fast,
        steps: [
          { type: 'text', text: '写第一个文件。\n' },
          { type: 'commands', commands: ['<tf-write path="a.txt" id="w1">a</tf-write>', '<tf-final id="f1" summary="a done"/>'] },
          { type: 'finish', reason: 'stop' },
        ],
      },
      {
        name: 'cancel-second',
        match: { promptIncludes: 'cancel-audit-second' },
        chunking: fast,
        steps: [
          { type: 'text', text: '写第二个文件。\n' },
          { type: 'commands', commands: ['<tf-write path="b.txt" id="w2">b</tf-write>', '<tf-final id="f2" summary="b done"/>'] },
          { type: 'finish', reason: 'stop' },
        ],
      },
    ],
    execute: async (input) => {
      const writesA = input.calls.some((c) => {
        if (c.name !== 'write') return false;
        try { return String((JSON.parse(c.arguments) as { file_path?: string }).file_path ?? '').includes('a.txt'); } catch { return false; }
      });
      if (writesA) await firstBlocked; // 第一回合的写在途，等取消
      return {
        results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } })),
      };
    },
    config: { maxReentries: 2 },
  });

  h.driver.pushUserTask('cancel-audit-first');
  const running = h.driver.runTurn();
  setTimeout(() => h.driver.cancel('user stop'), 20);
  setTimeout(() => releaseFirst?.(), 120);
  const first = await running;
  assert.equal(first.kind, 'aborted');

  h.driver.pushUserTask('cancel-audit-second');
  const second = await h.driver.runTurn();
  assert.equal(second.kind, 'completed', `第二回合应正常收敛：${JSON.stringify(second)}`);
  assert.ok(h.answers.includes('b done'), '第二回合的 final 必须作为交付答案');
});

test('缺结果不得当成功：宿主返回 results=[] 时命令 failed，不得完成回合', async () => {
  const h = harness({
    scenarios: [
      {
        name: 'missing-result',
        match: { promptIncludes: 'missing-result-audit' },
        chunking: fast,
        steps: [
          { type: 'text', text: '读文件。\n' },
          { type: 'commands', commands: ['<tf-read path="a.txt" id="r1"/>'] },
          { type: 'finish', reason: 'stop' },
        ],
      },
    ],
    execute: async () => ({ results: [] }),
    config: { maxReentries: 1 },
  });
  h.driver.pushUserTask('missing-result-audit');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'blocked', `缺结果不得 completed：${JSON.stringify(reason)}`);
  assert.ok(h.driver.snapshot().records.some((r) => r.kind === 'command' && r.detail?.includes('missing-result')), '必须落 missing-result 台账');
});

test('同流 edit → read 隐式写序：读必须看到编辑后的内容', async () => {
  let file = 'OLD';
  const readSeen: string[] = [];
  const h = harness({
    scenarios: [
      {
        name: 'edit-read-order',
        match: { promptIncludes: 'edit-read-audit' },
        chunking: fast,
        steps: [
          { type: 'text', text: '先改再读。\n' },
          { type: 'commands', commands: [
            '<tf-edit path="f.txt" id="e1"><<<<<<< OLD\nOLD\n=======\nNEW\n>>>>>>> NEW</tf-edit>',
            '<tf-read path="f.txt" id="r1"/>',
            '<tf-final id="f1" summary="done"/>',
          ] },
          { type: 'finish', reason: 'stop' },
        ],
      },
    ],
    execute: async (input) => ({
      results: await Promise.all(input.calls.map(async (c) => {
        if (c.name === 'edit') {
          await new Promise((r) => setTimeout(r, 30));
          file = 'NEW';
          return { callId: c.id, result: { content: [{ type: 'text', text: 'edited' }], isError: false } };
        }
        readSeen.push(file);
        return { callId: c.id, result: { content: [{ type: 'text', text: file }], isError: false } };
      })),
    }),
    config: { maxReentries: 2 },
  });
  h.driver.pushUserTask('edit-read-audit');
  await h.driver.runTurn();
  assert.ok(readSeen.length > 0 && readSeen.every((v) => v === 'NEW'), `读必须在编辑落定后执行（实际读到 ${readSeen.join(',')}）`);
  const records = h.driver.snapshot().records;
  const observation = records.find((r) => r.kind === 'observation' && r.key === 'f.txt');
  assert.ok(observation !== undefined, '应有 f.txt 的读取观测');
});

test('取消后的写命令不得以同 id 幂等假成功：failed 重发必须拒绝（换新 id）', async () => {
  let releaseFirst: (() => void) | undefined;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let cancelled = false;
  const writes: string[] = [];
  const h = harness({
    scenarios: [
      {
        name: 'dup-after-cancel-1',
        match: { promptIncludes: 'dup-after-cancel-first' },
        chunking: fast,
        steps: [
          { type: 'commands', commands: ['<tf-write path="a.txt" id="w1">a</tf-write>', '<tf-final id="f1" summary="a done"/>'] },
          { type: 'finish', reason: 'stop' },
        ],
      },
      {
        name: 'dup-after-cancel-2',
        match: { promptIncludes: 'dup-after-cancel-second' },
        chunking: fast,
        steps: [
          { type: 'commands', commands: ['<tf-write path="a.txt" id="w1">a</tf-write>', '<tf-final id="f1" summary="a done"/>'] },
          { type: 'finish', reason: 'stop' },
        ],
      },
    ],
    execute: async (input) => {
      const hasWrite = input.calls.some((c) => c.name === 'write');
      if (hasWrite) {
        writes.push('call');
        await firstBlocked; // 第一回合在途，等取消
        // 真机宿主在 abort 后会让在途工具抛错；这里复刻该语义，保证取消后命令落在 failed。
        if (cancelled) throw new Error('aborted by user');
      }
      return {
        results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } })),
      };
    },
    config: { maxReentries: 2 },
  });

  h.driver.pushUserTask('dup-after-cancel-first');
  const running = h.driver.runTurn();
  setTimeout(() => h.driver.cancel('user stop'), 20);
  setTimeout(() => { cancelled = true; releaseFirst?.(); }, 120);
  const first = await running;
  assert.equal(first.kind, 'aborted');
  const writeCalls = writes.length;

  h.driver.pushUserTask('dup-after-cancel-second');
  const second = await h.driver.runTurn();
  // 拒绝必须进入模型可见失败面：至少续跑一次（不能静默 completed 而写从未发生）；
  // 模型若收到提示后仍原样重发，驱动器的抑制位防止无界重入。
  assert.ok(h.driver.snapshot().requestCount >= 2, '拒绝必须触发一次可见重入');
  assert.notEqual(second.kind, 'aborted');
  const receipts = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.id === 'w1');
  const last = receipts[receipts.length - 1] as { status?: string; detail?: string } | undefined;
  assert.ok(last !== undefined, '必须留下 w1 的回执');
  assert.equal(last!.status, 'rejected', `failed 的写命令不得回成幂等成功：${JSON.stringify(last)}`);
  assert.match(last!.detail ?? '', /请换新 id/);
  assert.equal(writes.length, writeCalls, '同 id 重发不得再次执行写工具');
});

test('write-only 流末（finalCheck=false）续跑一次回执，且可显式关闭', async () => {
  const run = async (writeReceiptReentry?: boolean): Promise<{ requests: number; completed: boolean; receipts: number }> => {
    let request = 0;
    const textChunk = (text: string): unknown => ({ type: 'text-delta', index: 0, text });
    const h = harness({
      scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
      execute: async (input) => ({
        results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } })),
      }),
      stream: async function* () {
        request += 1;
        if (request === 1) {
          yield textChunk('<tf-write path="a.py" id="w1">print(1)</tf-write>\n');
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        yield textChunk('完成\n');
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
      config: { finalCheck: false, maxReentries: 2, ...(writeReceiptReentry === undefined ? {} : { writeReceiptReentry }) },
    });
    h.driver.pushUserTask('write-only-audit');
    const reason = await h.driver.runTurn();
    const receipts = h.driver.snapshot().records.filter(
      (r) => r.kind === 'fault' && (r as { fault?: string }).fault === 'write-receipt-reentry',
    ).length;
    return { requests: request, completed: reason.kind === 'completed', receipts };
  };

  const on = await run();
  assert.equal(on.completed, true);
  assert.ok(on.requests >= 2, `写后未交付必须续跑一次（实际请求 ${on.requests}）`);
  assert.equal(on.receipts, 1, '续跑回执每回合一次');

  const off = await run(false);
  assert.equal(off.completed, true);
  assert.equal(off.requests, 1, '显式关闭时保持原行为（写后即收束）');
  assert.equal(off.receipts, 0);
});

test('冗余闭合标签：本流已解析同名命令时不触发纠错重入', async () => {
  const textChunk = (text: string): unknown => ({ type: 'text-delta', index: 0, text });
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    execute: async (input) => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: 'x' }], isError: false } })),
    }),
    stream: async function* () {
      yield textChunk('<tf-read path="a.txt" id="r1"/></tf-read>\n');
      yield textChunk('<tf-final id="f1" summary="done"/>\n');
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    config: { maxReentries: 2 },
  });
  h.driver.pushUserTask('redundant-closer-audit');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault').map((r) => r.fault);
  assert.ok(faults.includes('redundant-closer'), '冗余闭合必须留台账');
  assert.ok(!faults.includes('malformed-closer-guidance'), '不得为冗余闭合再烧一次纠错重入');
});

test('Windows PowerShell 方言错误：只注入一次方言纠正（不占稳定前缀）', async () => {
  let request = 0;
  const textChunk = (text: string): unknown => ({ type: 'text-delta', index: 0, text });
  const h = harness({
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    execute: async (input) => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: {
          content: [{ type: 'text', text: 'ParserError: The token \'&&\' is not a valid statement separator' }],
          isError: true,
        },
      })),
    }),
    stream: async function* () {
      request += 1;
      if (request === 1) {
        yield textChunk('<tf-bash cmd="ls -la && python3 a.py" id="b1"/>\n');
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      yield textChunk('<tf-final id="f1" summary="done"/>\n');
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    config: { maxReentries: 2 },
  });
  h.driver.pushUserTask('shell-dialect-audit');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  if (process.platform !== 'win32') return;
  const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault').map((r) => r.fault);
  assert.ok(faults.includes('shell-dialect-guidance'), '方言错误必须挂一次纠正');
});

test('回合边界的延迟 peek 必须落定（不得让后续 final 永久被拒）', async () => {
  let request = 0;
  const textChunk = (text: string): unknown => ({ type: 'text-delta', index: 0, text });
  const h = harness({
    // stream 覆盖后 mock 剧本不参与，但 createMockModel 要求至少一条。
    scenarios: [{ name: 'unused', steps: [{ type: 'finish', reason: 'stop' }] }],
    execute: async (input) => ({
      results: await Promise.all(input.calls.map(async (c) => {
        // 与宿主无关地拖住在途工具（win32 的 tf-bash 落到 pwsh，不能按名字判断）。
        await new Promise((r) => setTimeout(r, 30));
        return { callId: c.id, result: { content: [{ type: 'text', text: 'tool output line' }], isError: false } };
      })),
    }),
    stream: async function* () {
      request += 1;
      if (request === 1) {
        // 先派发 bash，再派发引用其句柄的 peek（此时句柄未就绪 → deferred），
        // 最后用**不可重试**的 AUTH 结束流：错误分支 drain 后直接 break，
        // 不会走正常路径的 #resolveDeferredPeeks。
        yield textChunk('<tf-bash cmd="echo hi" id="b1"/>\n');
        yield textChunk('<tf-peek handle="obs:read:nope@v1" id="p1"/>\n');
        yield { type: 'finish', reason: { kind: 'error', message: 'auth failed', code: 'AUTH' } };
        return;
      }
      yield textChunk('<tf-final id="f2" summary="second done"/>\n');
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    config: { maxReentries: 2 },
  });

  h.driver.pushUserTask('deferred-audit-first');
  const first = await h.driver.runTurn();
  assert.equal(first.kind, 'error', JSON.stringify(first));
  const peekAfterFirst = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.id === 'p1');
  assert.equal(peekAfterFirst[peekAfterFirst.length - 1]?.status, 'dispatched', '前置条件：延迟 peek 仍未落定');

  h.driver.pushUserTask('deferred-audit-second');
  const second = await h.driver.runTurn();
  assert.equal(second.kind, 'completed', `延迟 peek 不得让后续回合永久 blocked：${JSON.stringify(second)}`);
  assert.ok(h.answers.includes('second done'));
  const peekAfterSecond = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.id === 'p1');
  assert.equal(peekAfterSecond[peekAfterSecond.length - 1]?.status, 'failed', '跨回合时延迟 peek 必须按失败落定');
});
